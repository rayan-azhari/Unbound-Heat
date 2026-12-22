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
  constructor({ getConfig, fetchImpl = globalThis.fetch, env = process.env } = {}) {
    super();
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.timer = null;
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
    const pollMs = Math.max(5000, Number(cfg.pollIntervalSec ?? 15) * 1000);
    this.poll().catch(() => {});
    this.timer = setInterval(() => this.poll().catch(() => {}), pollMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.connected = false;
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
      openWindows: [...this.openContactEntities],
      anyWindowOpen: this.openContactEntities.size > 0,
      persons: Object.fromEntries(this.personHomeStates.entries()),
      externalSensors: [...this.externalSensors.values()],
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
    };
  }
}
