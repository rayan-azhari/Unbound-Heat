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

import { EventEmitter } from "node:events";
import { isLocalLanHost, pinnedLocalHttpRequest } from "./mqtt-client.mjs";

export class HomeAssistantBridge extends EventEmitter {
  constructor({ getConfig, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, env = process.env } = {}) {
    super();
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl || null;
    this.env = env;
    this.timer = null;
    this.ws = null;
    this.wsConnected = false;
    this.wsReconnectTimer = null;
    this.wsReconnectAttempt = 0;
    this.stopped = true;
    this.connected = false;
    this.lastPollAt = null;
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
    });
  }

  start() {
    this.stop();
    const cfg = this._cfg();
    if (!cfg.enabled) return;
    this.stopped = false;
    const pollMs = Math.max(5000, Number(cfg.pollIntervalSec ?? 15) * 1000);
    this.poll().catch(() => {});
    this.timer = setInterval(() => this.poll().catch(() => {}), pollMs);
    this.timer.unref?.();
    this._connectWebSocket();
  }

  stop() {
    this.stopped = true;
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
    } catch {
      return;
    }
    if (!ep) return;
    const wsUrl = ep.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:") + "/api/websocket";
    let ws;
    try {
      ws = new this.WebSocketImpl(wsUrl);
    } catch {
      return;
    }
    this.ws = ws;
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
        this.lastError = null;
        try { ws.send(JSON.stringify({ id: 1, type: "subscribe_events", event_type: "state_changed" })); } catch {}
      } else if (msg.type === "auth_invalid") {
        this.lastError = msg.message || "HA WebSocket auth failed";
        try { ws.close(); } catch {}
      } else if (msg.type === "event" && msg.event?.data?.new_state) {
        this.ingestEntityState(msg.event.data.new_state, Date.now());
      }
    });
    ws.addEventListener?.("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.wsConnected = false;
      if (!this.stopped && !this.wsReconnectTimer) {
        const delayMs = Math.min(60000, 2000 * Math.pow(2, Math.min(5, this.wsReconnectAttempt++)));
        this.wsReconnectTimer = setTimeout(() => {
          this.wsReconnectTimer = null;
          this._connectWebSocket();
        }, delayMs);
        this.wsReconnectTimer.unref?.();
      }
    });
    ws.addEventListener?.("error", () => {});
  }

  isAnyoneHomeFromHa() {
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

    if (windowContacts.includes(id)) {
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
  }

  async poll() {
    const cfg = this._cfg();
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
      this.connected = true;
      this.lastPollAt = Date.now();
      return true;
    }

    try {
      const now = Date.now();
      for (const entityId of wanted) {
        const res = await this._httpGet(`${ep.baseUrl}/api/states/${encodeURIComponent(entityId)}`, ep.token);
        if (!res.ok) throw new Error(`HA HTTP ${res.status} for ${entityId}`);
        const json = await res.json();
        this.ingestEntityState(json, now);
      }
      this.connected = true;
      this.lastPollAt = now;
      this.lastError = null;
      return true;
    } catch (err) {
      this.connected = false;
      this.lastError = err.message;
      return false;
    }
  }

  isAnyWindowContactOpen() {
    return this.openContactEntities.size > 0;
  }

  getStatus() {
    const cfg = this._cfg();
    return {
      enabled: Boolean(cfg.enabled),
      connected: this.connected,
      wsConnected: this.wsConnected,
      openWindows: [...this.openContactEntities],
      anyWindowOpen: this.openContactEntities.size > 0,
      persons: Object.fromEntries(this.personHomeStates.entries()),
      externalSensors: [...this.externalSensors.values()],
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
    };
  }
}
