/**
 * Unbound Heat v3.0.0 (Pillar 4): Home Assistant Ecosystem Bridge
 *
 * Zero-dependency integration using SUPERVISOR_TOKEN (when running as HA Add-on) or user-supplied
 * local HA URL + Long-Lived Access Token (guarded by RFC 1918/loopback local-only default).
 *
 * Bridges user-mapped HA entities directly into Unbound Heat:
 *  - `binary_sensor.*` (window/door contacts) -> 0-second deterministic Open Window shutoff!
 *  - `person.*` / `device_tracker.*` (BLE / companion app) -> live presence signal!
 *  - `sensor.*` (external room temperature/humidity) -> live external sensor cache!
 */

import dns from "node:dns";
import net from "node:net";
import { EventEmitter } from "node:events";
import { isLocalLanIp, isLocalLanHost, resolvePinnedLocalHost, pinnedLocalHttpRequest } from "./mqtt-client.mjs";

const HA_MAX_STALE_MS = 60 * 60 * 1000;
const HA_IDENT_RE = /^[a-z0-9_]+$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_DISCOVERY_DOMAINS = ["climate", "sensor", "number", "binary_sensor", "person"];

const SANITIZED_ATTR_ALLOWLIST = {
  climate: [
    "friendly_name", "current_temperature", "temperature", "target_temp_high", "target_temp_low",
    "hvac_action", "hvac_modes", "current_humidity", "min_temp", "max_temp", "target_temp_step",
    "temperature_unit", "unit_of_measurement", "preset_mode", "preset_modes", "pi_heating_demand",
  ],
  sensor: ["friendly_name", "device_class", "state_class", "unit_of_measurement"],
  number: ["friendly_name", "min", "max", "step", "unit_of_measurement", "device_class"],
  binary_sensor: ["friendly_name", "device_class"],
  person: ["friendly_name", "source"],
  device_tracker: ["friendly_name", "source_type"],
};

function sanitizeServiceData(data) {
  if (data === null || data === undefined) return {};
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Home Assistant serviceData must be a plain object");
  }
  const clean = {};
  for (const [k, v] of Object.entries(data)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    clean[k] = v;
  }
  return clean;
}

function sanitizeDiscoveryAttributes(domain, rawAttrs) {
  if (!rawAttrs || typeof rawAttrs !== "object" || Array.isArray(rawAttrs)) return {};
  const keys = SANITIZED_ATTR_ALLOWLIST[domain] || ["friendly_name", "device_class", "unit_of_measurement"];
  const out = {};
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(rawAttrs, k)) continue;
    const v = rawAttrs[k];
    if (v === null || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else if (typeof v === "string") {
      out[k] = v.slice(0, 128);
    } else if (Array.isArray(v)) {
      out[k] = v
        .slice(0, 24)
        .filter((item) => typeof item === "string" || typeof item === "number")
        .map((item) => (typeof item === "string" ? item.slice(0, 64) : item));
    }
  }
  return out;
}

export class HomeAssistantBridge extends EventEmitter {
  constructor({
    getConfig,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    lookupImpl = dns.promises.lookup,
    env = process.env,
  } = {}) {
    super();
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl || null;
    this.lookupImpl = lookupImpl;
    this.env = env;
    this.timer = null;
    this.ws = null;
    this._wsGen = 0;
    this.wsConnected = false;
    this.wsReconnectTimer = null;
    this.wsReconnectAttempt = 0;
    this.stopped = true;
    this.connected = false;
    this.lastPollAt = null;
    this.lastHealthyAt = null;
    this.staleExpiredWarned = false;
    this.lastError = null;
    this.openContactEntities = new Set();
    this.personHomeStates = new Map();
    this.externalSensors = new Map(); // entityId -> { value, unit, updatedAt }
    this.subscribedEntities = new Map(); // namespace -> Set<entityId>
    this.entityStates = new Map(); // entityId -> { entityId, state, attributes, updatedAt }
    this.temperatureUnit = null; // "°C" | "°F" from HA /api/config when available
    this._triedSysConfig = false;
    this._pollInFlight = null;
  }

  _cfg() {
    return this.getConfig?.()?.bridges?.ha || {};
  }

  _isActive() {
    return Boolean(this._cfg().enabled) || this.getSubscribedEntities().size > 0;
  }

  _setConnected(next) {
    const val = Boolean(next);
    if (this.connected === val) return;
    this.connected = val;
    this.emit(val ? "connected" : "disconnected", { ts: Date.now() });
  }

  setSubscribedEntities(namespace, entityIds = []) {
    const ns = String(namespace || "").trim();
    if (!ns) return;
    const clean = new Set(
      (Array.isArray(entityIds) ? entityIds : [])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter(Boolean)
    );
    if (clean.size === 0) {
      this.subscribedEntities.delete(ns);
    } else {
      this.subscribedEntities.set(ns, clean);
    }
    const active = this.getSubscribedEntities();
    for (const id of [...this.entityStates.keys()]) {
      if (!active.has(id)) this.entityStates.delete(id);
    }
  }

  getSubscribedEntities() {
    const all = new Set();
    for (const set of this.subscribedEntities.values()) {
      for (const id of set) all.add(id);
    }
    return all;
  }

  isDynamicSubscribed(entityId) {
    const norm = String(entityId || "").trim().toLowerCase();
    for (const set of this.subscribedEntities.values()) {
      if (set.has(norm)) return true;
    }
    return false;
  }

  getEntityState(entityId) {
    return this.entityStates.get(String(entityId || "").trim().toLowerCase()) || null;
  }

  _resolveEndpoint() {
    const cfg = this._cfg();
    const rawBase = String(cfg.baseUrl || "").trim().replace(/\/+$/, "");
    // Strictly scope SUPERVISOR_TOKEN to http://supervisor/core — never leak it to custom URLs!
    if (this.env?.SUPERVISOR_TOKEN && (!rawBase || rawBase === "http://supervisor/core")) {
      return { baseUrl: "http://supervisor/core", token: String(this.env.SUPERVISOR_TOKEN).trim(), isSupervisor: true };
    }
    const baseUrl = rawBase;
    const token = String(cfg.token || "").trim();
    if (!baseUrl || !token) return null;

    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error("Invalid Home Assistant URL");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Home Assistant URL must use http or https");
    }
    if (!cfg.allowRemote && !isLocalLanHost(parsed.hostname)) {
      throw new Error(`Blocked non-local Home Assistant host "${parsed.hostname}"`);
    }
    return { baseUrl, token, isSupervisor: false };
  }

  async _httpRequest(url, token, { method = "GET", body = null, timeoutMs = 5000, maxBytes = undefined } = {}) {
    const cfg = this._cfg();
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body != null) headers["Content-Type"] = "application/json";
    if (this.fetchImpl && this.fetchImpl !== globalThis.fetch) {
      const init = { method, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
      if (body != null) init.body = typeof body === "string" ? body : JSON.stringify(body);
      return this.fetchImpl(url, init);
    }
    return pinnedLocalHttpRequest(url, {
      method,
      headers,
      body,
      timeoutMs,
      ...(maxBytes != null ? { maxBytes } : {}),
      allowRemote: Boolean(cfg.allowRemote),
      lookupImpl: this.lookupImpl,
    });
  }

  async _httpGet(url, token) {
    return this._httpRequest(url, token, { method: "GET", timeoutMs: 5000 });
  }

  async _refreshSystemUnit(ep) {
    if (this._triedSysConfig || !ep) return;
    this._triedSysConfig = true;
    try {
      const res = await this._httpRequest(`${ep.baseUrl}/api/config`, ep.token, { method: "GET", timeoutMs: 3000 });
      if (!res?.ok) return;
      const json = await res.json();
      const rawUnit = json?.unit_system?.temperature;
      if (typeof rawUnit === "string" && rawUnit.trim()) {
        this.temperatureUnit = rawUnit.trim();
      }
    } catch {
      // Optional endpoint; gracefully fall back to entity attributes / heuristic
    }
  }

  async callService(domain, service, serviceData = {}) {
    const dom = String(domain || "").trim();
    const svc = String(service || "").trim();
    if (!HA_IDENT_RE.test(dom)) {
      throw new Error(`Invalid Home Assistant service domain "${dom}"`);
    }
    if (!HA_IDENT_RE.test(svc)) {
      throw new Error(`Invalid Home Assistant service name "${svc}"`);
    }
    const cleanData = sanitizeServiceData(serviceData);
    const ep = this._resolveEndpoint();
    if (!ep) {
      throw new Error("Home Assistant URL or token not configured");
    }
    const res = await this._httpRequest(`${ep.baseUrl}/api/services/${dom}/${svc}`, ep.token, {
      method: "POST",
      body: cleanData,
      timeoutMs: 8000,
    });
    if (!res.ok) {
      throw new Error(`HA service ${dom}.${svc} failed (HTTP ${res.status})`);
    }
    this.lastHealthyAt = Date.now();
    this.staleExpiredWarned = false;
    this.lastError = null;
    this._setConnected(true);
    try {
      const text = typeof res.text === "function" ? await res.text() : "";
      return text ? JSON.parse(text) : { ok: true };
    } catch {
      return { ok: true };
    }
  }

  async listEntities(domains = DEFAULT_DISCOVERY_DOMAINS) {
    const rawDomains = Array.isArray(domains) && domains.length > 0 ? domains : DEFAULT_DISCOVERY_DOMAINS;
    const allowedDomains = new Set();
    for (const d of rawDomains) {
      const clean = String(d || "").trim().toLowerCase();
      if (!HA_IDENT_RE.test(clean)) {
        throw new Error(`Invalid Home Assistant entity domain "${d}"`);
      }
      allowedDomains.add(clean);
    }
    const ep = this._resolveEndpoint();
    if (!ep) {
      throw new Error("Home Assistant URL or token not configured");
    }
    const res = await this._httpRequest(`${ep.baseUrl}/api/states`, ep.token, {
      method: "GET",
      timeoutMs: 8000,
      maxBytes: 16 * 1024 * 1024,
    });
    if (!res.ok) {
      throw new Error(`HA HTTP ${res.status} listing entities`);
    }
    const rawList = await res.json();
    if (!Array.isArray(rawList)) return [];
    const out = [];
    for (const st of rawList) {
      if (!st || typeof st !== "object" || typeof st.entity_id !== "string") continue;
      const entityId = st.entity_id.trim();
      const dotIdx = entityId.indexOf(".");
      if (dotIdx <= 0) continue;
      const domain = entityId.slice(0, dotIdx).toLowerCase();
      if (!allowedDomains.has(domain)) continue;
      const attrs = st.attributes && typeof st.attributes === "object" ? st.attributes : {};
      out.push({
        entityId,
        domain,
        name: String(attrs.friendly_name || entityId).trim().slice(0, 96),
        state: st.state != null ? String(st.state).slice(0, 64) : null,
        unit: attrs.unit_of_measurement != null ? String(attrs.unit_of_measurement).slice(0, 24) : "",
        attributes: sanitizeDiscoveryAttributes(domain, attrs),
      });
    }
    out.sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name) || a.entityId.localeCompare(b.entityId));
    return out;
  }

  pruneConfiguredEntities() {
    const cfg = this._cfg();
    if (!cfg.enabled) {
      this.openContactEntities.clear();
      this.personHomeStates.clear();
      this.externalSensors.clear();
      return;
    }
    const winSet = new Set(Array.isArray(cfg.windowContactEntities) ? cfg.windowContactEntities : []);
    const perSet = new Set(Array.isArray(cfg.personEntities) ? cfg.personEntities : []);
    const senSet = new Set(Array.isArray(cfg.externalSensorEntities) ? cfg.externalSensorEntities : []);
    for (const id of [...this.openContactEntities]) {
      if (!winSet.has(id)) this.openContactEntities.delete(id);
    }
    for (const id of [...this.personHomeStates.keys()]) {
      if (!perSet.has(id)) this.personHomeStates.delete(id);
    }
    for (const id of [...this.externalSensors.keys()]) {
      if (!senSet.has(id)) this.externalSensors.delete(id);
    }
  }

  _scheduleWsReconnect() {
    if (this.stopped || this.wsReconnectTimer) return;
    const delayMs = Math.min(60000, 2000 * Math.pow(2, Math.min(5, this.wsReconnectAttempt++)));
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this._connectWebSocket();
    }, delayMs);
    this.wsReconnectTimer.unref?.();
  }

  _expireIfStaleUnreachable(now = Date.now(), maxStaleMs = HA_MAX_STALE_MS) {
    this.pruneConfiguredEntities();
    if (this.connected) return false;
    if (!Number.isFinite(this.lastHealthyAt) || !Number.isFinite(now)) return false;
    if (now - this.lastHealthyAt <= maxStaleMs) return false;
    if (this.wsConnected) {
      // Half-open zombie WebSocket: HTTP polling is down and zero WS events/pongs arrived for >maxStaleMs
      this.wsConnected = false;
      this._wsAwaitingPong = false;
      if (this.ws) {
        try { this.ws.close(); } catch {}
        this.ws = null;
      }
      this._scheduleWsReconnect();
    }
    const hadOverrides = this.openContactEntities.size > 0 || this.personHomeStates.size > 0;
    if (hadOverrides) {
      this.openContactEntities.clear();
      this.personHomeStates.clear();
      if (!this.staleExpiredWarned) {
        this.staleExpiredWarned = true;
        const detail = `Home Assistant unreachable for >${Math.round(maxStaleMs / 60000)}m; auto-released stale open-window and presence states.`;
        this.emit("stale_expired", { ts: now, lastHealthyAt: this.lastHealthyAt, detail });
      }
    }
    if (this.entityStates.size > 0) {
      const staleIds = [...this.entityStates.keys()];
      this.entityStates.clear();
      for (const entityId of staleIds) {
        this.emit("entity_state", { entityId, state: "unavailable", missing: true, attributes: {}, ts: now });
      }
    }
    return true;
  }

  start() {
    this.stop();
    const cfg = this._cfg();
    if (!this._isActive()) return;
    this.stopped = false;
    this.pruneConfiguredEntities();
    const pollMs = Math.max(5000, Number(cfg.pollIntervalSec ?? 15) * 1000);
    this.poll().catch(() => {});
    this.timer = setInterval(() => this.poll().catch(() => {}), pollMs);
    this.timer.unref?.();
    this._connectWebSocket();
  }

  stop() {
    this.stopped = true;
    this._wsGen++;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.wsConnected = false;
    this._setConnected(false);
    this.openContactEntities.clear();
    this.personHomeStates.clear();
    this.externalSensors.clear();
    this.entityStates.clear();
    this.temperatureUnit = null;
    this._triedSysConfig = false;
    this.staleExpiredWarned = false;
  }

  /**
   * Native WebSocket subscription to Home Assistant `/api/websocket` `state_changed` events
   * for true 0-second binary window contact shutoff & instant presence updates (falls back gracefully to HTTP poll).
   */
  _connectWebSocket() {
    if (this.stopped || !this.WebSocketImpl) return;
    let ep;
    try {
      ep = this._resolveEndpoint();
    } catch (err) {
      this.lastError = err.message;
      return;
    }
    if (!ep) return;
    const cfg = this._cfg();
    const wsGen = ++this._wsGen;
    const wsUrl = ep.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:") + "/api/websocket";

    const openWs = () => {
      if (this.stopped || this._wsGen !== wsGen) return;
      let ws;
      try {
        ws = new this.WebSocketImpl(wsUrl);
      } catch {
        this._scheduleWsReconnect();
        return;
      }
      this.ws = ws;
      this._wsAwaitingPong = false;
      ws.addEventListener?.("message", (ev) => {
        if (this.ws !== ws) return;
        let msg;
        try { msg = JSON.parse(String(ev.data || "")); } catch { return; }
        if (msg.type === "auth_required") {
          try { ws.send(JSON.stringify({ type: "auth", access_token: ep.token })); } catch {}
        } else if (msg.type === "auth_ok") {
          this.wsConnected = true;
          this._setConnected(true);
          this.wsReconnectAttempt = 0;
          this._wsAwaitingPong = false;
          this.lastHealthyAt = Date.now();
          this.staleExpiredWarned = false;
          this.lastError = null;
          try { ws.send(JSON.stringify({ id: 1, type: "subscribe_events", event_type: "state_changed" })); } catch {}
          this.poll().catch(() => {});
        } else if (msg.type === "pong") {
          this._wsAwaitingPong = false;
          this.lastHealthyAt = Date.now();
          this.staleExpiredWarned = false;
        } else if (msg.type === "auth_invalid") {
          this.lastError = msg.message || "HA WebSocket auth failed";
          try { ws.close(); } catch {}
        } else if (msg.type === "event" && msg.event?.data?.new_state) {
          this._wsAwaitingPong = false;
          this.ingestEntityState(msg.event.data.new_state, Date.now());
        }
      });
      ws.addEventListener?.("close", () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.wsConnected = false;
        this._wsAwaitingPong = false;
        this._scheduleWsReconnect();
      });
      ws.addEventListener?.("error", () => {});
    };

    const rawHostname = new URL(ep.baseUrl).hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(rawHostname)) {
      if (!cfg.allowRemote && !isLocalLanIp(rawHostname)) {
        this.lastError = `Blocked non-local bridge IP "${rawHostname}"`;
        return;
      }
      openWs();
      return;
    }

    resolvePinnedLocalHost(rawHostname, {
      allowRemote: Boolean(cfg.allowRemote),
      lookupImpl: this.lookupImpl,
    }).then(
      () => openWs(),
      (err) => {
        if (this.stopped || this._wsGen !== wsGen) return;
        this.lastError = err.message;
        this.wsConnected = false;
        if (this.listenerCount("error") > 0) this.emit("error", err);
        this._scheduleWsReconnect();
      }
    );
  }

  isAnyoneHomeFromHa(now = Date.now(), maxStaleMs = HA_MAX_STALE_MS) {
    this._expireIfStaleUnreachable(now, maxStaleMs);
    if (this.personHomeStates.size === 0) return null;
    return [...this.personHomeStates.values()].some(Boolean);
  }

  /**
   * Process a single Home Assistant state object (`{ entity_id, state, attributes }`).
   */
  ingestEntityState(st, now = Date.now(), { fetchedAt = null } = {}) {
    if (!st || !st.entity_id) return;
    const cfg = this._cfg();
    const id = String(st.entity_id).trim();
    const idLower = id.toLowerCase();
    const val = String(st.state ?? "").toLowerCase();

    const windowContacts = Array.isArray(cfg.windowContactEntities) ? cfg.windowContactEntities : [];
    const personEntities = Array.isArray(cfg.personEntities) ? cfg.personEntities : [];
    const sensorEntities = Array.isArray(cfg.externalSensorEntities) ? cfg.externalSensorEntities : [];
    let matched = false;

    if (windowContacts.includes(id)) {
      matched = true;
      const wasOpen = this.openContactEntities.has(id);
      const isOpen = val === "on" || val === "open";
      if (isOpen) this.openContactEntities.add(id);
      else this.openContactEntities.delete(id);
      if (isOpen !== wasOpen) {
        this.emit("window_contact", {
          entityId: id,
          open: isOpen,
          anyOpen: this.openContactEntities.size > 0,
          ts: now,
        });
      }
    }

    if (personEntities.includes(id)) {
      matched = true;
      const prev = this.personHomeStates.get(id);
      const isHome = val === "home";
      this.personHomeStates.set(id, isHome);
      if (prev !== isHome) {
        this.emit("presence_change", {
          entityId: id,
          isHome,
          anyoneHome: [...this.personHomeStates.values()].some(Boolean),
          ts: now,
        });
      }
    }

    if (sensorEntities.includes(id)) {
      matched = true;
      const num = Number(st.state);
      if (Number.isFinite(num)) {
        this.externalSensors.set(id, {
          entityId: id,
          value: num,
          unit: st.attributes?.unit_of_measurement || "",
          friendlyName: st.attributes?.friendly_name || id,
          updatedAt: now,
        });
      }
    }

    if (this.isDynamicSubscribed(idLower)) {
      matched = true;
      const attrs = st.attributes && typeof st.attributes === "object" ? st.attributes : {};
      const payload = {
        entityId: idLower,
        state: st.state,
        attributes: attrs,
        lastChanged: st.last_changed || null,
        lastUpdated: st.last_updated || null,
        fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : null,
        ts: now,
      };
      this.entityStates.set(idLower, payload);
      this.emit("entity_state", payload);
    }

    if (matched) {
      this.lastHealthyAt = now;
      this.staleExpiredWarned = false;
    }
  }

  async poll() {
    if (this._pollInFlight) return this._pollInFlight;
    const p = this._runPoll();
    this._pollInFlight = p;
    try {
      return await p;
    } finally {
      if (this._pollInFlight === p) this._pollInFlight = null;
    }
  }

  async _runPoll() {
    const cfg = this._cfg();
    this.pruneConfiguredEntities();
    if (!this._isActive()) return false;
    let ep;
    try {
      ep = this._resolveEndpoint();
    } catch (err) {
      this.lastError = err.message;
      this._setConnected(false);
      return false;
    }
    if (!ep) {
      this.lastError = "Home Assistant URL or token not configured";
      this._setConnected(false);
      return false;
    }

    const dynamicEntities = this.getSubscribedEntities();
    if (dynamicEntities.size > 0 && !this._triedSysConfig) {
      await this._refreshSystemUnit(ep);
    }

    const wanted = new Set([
      ...(cfg.enabled && Array.isArray(cfg.windowContactEntities) ? cfg.windowContactEntities : []),
      ...(cfg.enabled && Array.isArray(cfg.personEntities) ? cfg.personEntities : []),
      ...(cfg.enabled && Array.isArray(cfg.externalSensorEntities) ? cfg.externalSensorEntities : []),
      ...dynamicEntities,
    ]);
    if (wanted.size === 0) {
      const now = Date.now();
      this._setConnected(true);
      this.lastPollAt = now;
      this.lastHealthyAt = now;
      this.staleExpiredWarned = false;
      return true;
    }

    try {
      const now = Date.now();
      let anyOk = false;
      const warnings = [];
      for (const entityId of wanted) {
        const fetchedAt = Date.now();
        const res = await this._httpGet(`${ep.baseUrl}/api/states/${encodeURIComponent(entityId)}`, ep.token);
        if (res.status === 404) {
          const wasOpen = this.openContactEntities.delete(entityId);
          const wasHome = this.personHomeStates.get(entityId) === true;
          this.personHomeStates.delete(entityId);
          this.externalSensors.delete(entityId);
          if (this.isDynamicSubscribed(entityId)) {
            const normId = String(entityId).trim().toLowerCase();
            this.entityStates.delete(normId);
            this.emit("entity_state", { entityId: normId, state: "unavailable", missing: true, attributes: {}, fetchedAt, ts: Date.now() });
          }
          if (wasOpen) {
            this.emit("window_contact", { entityId, open: false, anyOpen: this.openContactEntities.size > 0, ts: now });
          }
          if (wasHome) {
            this.emit("presence_change", { entityId, isHome: false, anyoneHome: [...this.personHomeStates.values()].some(Boolean), ts: now });
          }
          warnings.push(`HA entity not found (404): ${entityId}`);
          anyOk = true;
          continue;
        }
        if (!res.ok) throw new Error(`HA HTTP ${res.status} for ${entityId}`);
        const json = await res.json();
        this.ingestEntityState(json, Date.now(), { fetchedAt });
        anyOk = true;
      }
      this._setConnected(anyOk);
      this.lastPollAt = Date.now();
      if (anyOk || this.wsConnected) {
        this.lastHealthyAt = this.lastPollAt;
        this.staleExpiredWarned = false;
      }
      this.lastError = warnings.length > 0 ? warnings.join("; ") : null;
      return anyOk;
    } catch (err) {
      this._setConnected(false);
      this.lastError = err.message;
      if (this.wsConnected && this.ws) {
        if (this._wsAwaitingPong) {
          try { this.ws.close(); } catch {}
          this.ws = null;
          this.wsConnected = false;
          this._wsAwaitingPong = false;
          this._scheduleWsReconnect();
        } else {
          this._wsAwaitingPong = true;
          this._wsPingSeq = (this._wsPingSeq || 100) + 1;
          try {
            this.ws.send(JSON.stringify({ id: this._wsPingSeq, type: "ping" }));
          } catch {
            try { this.ws.close(); } catch {}
            this.ws = null;
            this.wsConnected = false;
            this._wsAwaitingPong = false;
            this._scheduleWsReconnect();
          }
        }
      }
      return false;
    }
  }

  isAnyWindowContactOpen(now = Date.now(), maxStaleMs = HA_MAX_STALE_MS) {
    this._expireIfStaleUnreachable(now, maxStaleMs);
    return this.openContactEntities.size > 0;
  }

  getStatus(now = Date.now()) {
    const cfg = this._cfg();
    this._expireIfStaleUnreachable(now);
    return {
      enabled: Boolean(cfg.enabled),
      connected: this.connected,
      wsConnected: this.wsConnected,
      temperatureUnit: this.temperatureUnit,
      openWindows: [...this.openContactEntities],
      anyWindowOpen: this.openContactEntities.size > 0,
      persons: Object.fromEntries(this.personHomeStates.entries()),
      externalSensors: [...this.externalSensors.values()],
      subscribedEntityCount: this.getSubscribedEntities().size,
      lastPollAt: this.lastPollAt,
      lastHealthyAt: this.lastHealthyAt,
      lastError: this.lastError,
    };
  }
}
