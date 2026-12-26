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
  }

  _cfg() {
    return this.getConfig?.()?.bridges?.ha || {};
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

  async _httpGet(url, token) {
    const cfg = this._cfg();
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (this.fetchImpl && this.fetchImpl !== globalThis.fetch) {
      return this.fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
    }
    return pinnedLocalHttpRequest(url, {
      method: "GET",
      headers,
      timeoutMs: 5000,
      allowRemote: Boolean(cfg.allowRemote),
      lookupImpl: this.lookupImpl,
    });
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
    return true;
  }

  start() {
    this.stop();
    const cfg = this._cfg();
    if (!cfg.enabled) return;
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
    this.connected = false;
    this.openContactEntities.clear();
    this.personHomeStates.clear();
    this.externalSensors.clear();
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
          this.connected = true;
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
  ingestEntityState(st, now = Date.now()) {
    if (!st || !st.entity_id) return;
    const cfg = this._cfg();
    const id = String(st.entity_id);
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

    if (matched) {
      this.lastHealthyAt = now;
      this.staleExpiredWarned = false;
    }
  }

  async poll() {
    const cfg = this._cfg();
    this.pruneConfiguredEntities();
    if (!cfg.enabled) return false;
    let ep;
    try {
      ep = this._resolveEndpoint();
    } catch (err) {
      this.lastError = err.message;
      this.connected = false;
      return false;
    }
    if (!ep) {
      this.lastError = "Home Assistant URL or token not configured";
      this.connected = false;
      return false;
    }

    const wanted = new Set([
      ...(Array.isArray(cfg.windowContactEntities) ? cfg.windowContactEntities : []),
      ...(Array.isArray(cfg.personEntities) ? cfg.personEntities : []),
      ...(Array.isArray(cfg.externalSensorEntities) ? cfg.externalSensorEntities : []),
    ]);
    if (wanted.size === 0) {
      const now = Date.now();
      this.connected = true;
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
        const res = await this._httpGet(`${ep.baseUrl}/api/states/${encodeURIComponent(entityId)}`, ep.token);
        if (res.status === 404) {
          const wasOpen = this.openContactEntities.delete(entityId);
          const wasHome = this.personHomeStates.get(entityId) === true;
          this.personHomeStates.delete(entityId);
          this.externalSensors.delete(entityId);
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
        this.ingestEntityState(json, now);
        anyOk = true;
      }
      this.connected = anyOk;
      this.lastPollAt = now;
      if (anyOk || this.wsConnected) {
        this.lastHealthyAt = now;
        this.staleExpiredWarned = false;
      }
      this.lastError = warnings.length > 0 ? warnings.join("; ") : null;
      return anyOk;
    } catch (err) {
      this.connected = false;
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
      openWindows: [...this.openContactEntities],
      anyWindowOpen: this.openContactEntities.size > 0,
      persons: Object.fromEntries(this.personHomeStates.entries()),
      externalSensors: [...this.externalSensors.values()],
      lastPollAt: this.lastPollAt,
      lastHealthyAt: this.lastHealthyAt,
      lastError: this.lastError,
    };
  }
}
