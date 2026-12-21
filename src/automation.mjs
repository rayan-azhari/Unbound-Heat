import { EventEmitter } from "node:events";
import { deepMerge, validateConfigPatch, redactConfigSecrets } from "./config.mjs";
import {
  computeAirHealth,
  EnergyCostService,
  computeBoilerCondensingEfficiency,
  resolveBoilerSpecs,
  deriveHomeThermalParams,
} from "./energy.mjs";
import { computeGridShift } from "./grid.mjs";
import {
  computeScheduleSuggestions,
  applyScheduleSuggestion,
  computeMaintenanceStatus,
  computeHddPerformance,
  computeTariffReplay,
  computeOverheatingAdvisor,
  computeHydraulicBalance,
} from "./insights.mjs";
import { computeForecastWindowWeather } from "./weather.mjs";
import { SmartMeterService } from "./smart-meter.mjs";
import { learnEnvelopeDynamics, runRecursiveCalibration } from "./physics-learner.mjs";

function roundHalf(c) {
  return Math.round(c * 2) / 2;
}

function getLocalNow(timezone = "Europe/London", dateObj = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(dateObj);
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(dateObj);
  }

  const year = parts.find((p) => p.type === "year")?.value || "2026";
  const month = parts.find((p) => p.type === "month")?.value || "01";
  const day = parts.find((p) => p.type === "day")?.value || "01";
  const weekday = parts.find((p) => p.type === "weekday")?.value || "Mon";
  const hour = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value || 0);
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  return {
    dateStr: `${year}-${month}-${day}`,
    weekday,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    isWeekend,
  };
}

function parseHHMM(str) {
  const [h, m] = String(str || "00:00").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export class HeatingAutomationEngine extends EventEmitter {
  constructor({ db, matter, weather, presence, notifications = null, energy = null, grid = null, smartMeter = null }) {
    super();
    this.db = db;
    this.matter = matter;
    this.weather = weather;
    this.presence = presence;
    this.notifications = notifications;
    this.grid = grid;

    this.config = this.db.getConfig();
    this.energy = energy || new EnergyCostService(() => this.config);
    this.smartMeter = smartMeter || new SmartMeterService({
      getConfig: () => this.config,
      saveConfig: (patch) => this.saveSmartMeterPatch(patch),
      db: this.db,
      energyService: this.energy,
    });
    this.timer = null;
    this.logTimer = null;

    // Per-room timed overrides restored from SQLite across restarts
    const savedRuntime = this.db.getRuntimeState();
    const now = Date.now();
    this.roomOverrides = {};
    this.lastDigestWeek = savedRuntime.lastDigestWeek || null;
    this.preArrival = savedRuntime.preArrival && savedRuntime.preArrival.expiresAt > now ? savedRuntime.preArrival : null;

    if (savedRuntime.rooms && typeof savedRuntime.rooms === "object") {
      for (const [idStr, ov] of Object.entries(savedRuntime.rooms)) {
        this.roomOverrides[idStr] = {
          boost: ov.boost && ov.boost.expiresAt > now ? ov.boost : null,
          manualHold: ov.manualHold && ov.manualHold.expiresAt > now ? ov.manualHold : null,
          openWindow: ov.openWindow && ov.openWindow.expiresAt > now ? ov.openWindow : null,
        };
      }
    } else {
      // Backwards-compatible migration from single-room runtime snapshot
      const pid = String(this.getPrimaryNodeId());
      this.roomOverrides[pid] = {
        boost: savedRuntime.boost && savedRuntime.boost.expiresAt > now ? savedRuntime.boost : null,
        manualHold: savedRuntime.manualHold && savedRuntime.manualHold.expiresAt > now ? savedRuntime.manualHold : null,
        openWindow: savedRuntime.openWindow && savedRuntime.openWindow.expiresAt > now ? savedRuntime.openWindow : null,
      };
    }

    this.evalChain = Promise.resolve();

    // Per-room rolling temperature buffers, decisions & watchdog trackers
    this.tempBuffers = new Map();
    this.roomDecisions = new Map();
    this.heatingWatch = new Map();
    this.offlineSince = new Map();
    this.frostGuardActive = new Map();
    this.preheatLatch = new Map();
    this.coastInLatch = new Map();
    this.openWindowClearedAt = new Map();
    this.followMeLastComp = new Map();
    this.valveExercise = new Map();
    this.thermalTracker = null;
    this.overshootTracker = null;
    this.lastHeatupInfo = null;
    this.dbIntegrity = { ok: true, detail: "pending", checkedAt: null };
    this.lastIntegrityCheckAt = 0;

    this.lastDecision = {
      desiredMode: "heat",
      desiredTargetC: 21.0,
      reasonCode: "init",
      reasonText: "Initialising controller...",
      details: {},
      evaluatedAt: Date.now(),
    };

    this.bindEvents();
  }

  getPrimaryNodeId() {
    return Number(this.matter.nodeId || this.config.matter?.nodeId || 1);
  }

  getRoomIds() {
    if (typeof this.matter.getAllNodes === "function") {
      const nodes = this.matter.getAllNodes();
      if (nodes.length > 0) return nodes.map((n) => n.nodeId);
    }
    return [this.getPrimaryNodeId()];
  }

  getRoomState(nodeId) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    if (typeof this.matter.getState === "function") {
      return this.matter.getState(id);
    }
    return {};
  }

  getRoomConfig(nodeId) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const saved = this.config.rooms?.[String(id)] || {};
    const isPrimary = id === this.getPrimaryNodeId();
    return {
      nodeId: id,
      name: saved.name || (isPrimary ? (this.config.flatProfile?.roomName || "Living Room") : `Room ${id}`),
      offsetC: Number(saved.offsetC || 0),
    };
  }

  getRoomOverrides(nodeId) {
    const key = String(Number(nodeId ?? this.getPrimaryNodeId()));
    if (!this.roomOverrides[key]) {
      this.roomOverrides[key] = { boost: null, manualHold: null, openWindow: null };
    }
    return this.roomOverrides[key];
  }

  getTempBuffer(nodeId) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    if (!this.tempBuffers.has(id)) this.tempBuffers.set(id, []);
    return this.tempBuffers.get(id);
  }

  // Primary-room property accessors for backwards compatibility
  get boost() { return this.getRoomOverrides(this.getPrimaryNodeId()).boost; }
  set boost(v) { this.getRoomOverrides(this.getPrimaryNodeId()).boost = v; }
  get manualHold() { return this.getRoomOverrides(this.getPrimaryNodeId()).manualHold; }
  set manualHold(v) { this.getRoomOverrides(this.getPrimaryNodeId()).manualHold = v; }
  get openWindow() { return this.getRoomOverrides(this.getPrimaryNodeId()).openWindow; }
  set openWindow(v) { this.getRoomOverrides(this.getPrimaryNodeId()).openWindow = v; }
  get tempBuffer() { return this.getTempBuffer(this.getPrimaryNodeId()); }
  set tempBuffer(v) { this.tempBuffers.set(this.getPrimaryNodeId(), v); }

  persistRuntime() {
    const primary = this.getRoomOverrides(this.getPrimaryNodeId());
    this.db.saveRuntimeState({
      boost: primary.boost,
      manualHold: primary.manualHold,
      openWindow: primary.openWindow,
      rooms: this.roomOverrides,
      lastDigestWeek: this.lastDigestWeek,
      preArrival: this.preArrival,
    });
  }

  bindEvents() {
    this.matter.on("ready", () => {
      this.seedTempBuffersFromDb(Date.now(), { onlyEmpty: true });
      for (const id of this.getRoomIds()) {
        this.recordTempSample(this.getRoomState(id), id);
      }
      this.evaluateAndApply("matter_ready");
    });

    this.matter.on("node_state", ({ nodeId, state }) => {
      this.recordTempSample(state, nodeId);
      this.checkOpenWindow(state, nodeId);
      if (nodeId === this.getPrimaryNodeId()) {
        this.updateThermalLearning(state);
      }
      this.emit("update");
    });

    // Support mock clients that only emit "state"
    this.matter.on("state", (state) => {
      const pid = this.getPrimaryNodeId();
      if (typeof this.matter.getAllNodes !== "function") {
        this.recordTempSample(state, pid);
        this.checkOpenWindow(state, pid);
        this.updateThermalLearning(state);
      }
      this.emit("update");
    });

    this.matter.on("nodes_changed", () => {
      this.seedTempBuffersFromDb(Date.now(), { onlyEmpty: true });
      this.evaluateAndApply("nodes_changed");
    });

    this.matter.on("sensor_state", () => {
      this.evaluateAndApply("sensor_state");
    });

    this.grid?.on?.("update", () => {
      this.evaluateAndApply("grid_update");
    });

    this.matter.on("external_override", (evt) => {
      const nodeId = Number(evt.nodeId ?? this.getPrimaryNodeId());
      const holdMin = this.config.mode?.manualHoldMinutes ?? 120;
      const mState = this.getRoomState(nodeId);
      const room = this.getRoomConfig(nodeId);
      const ov = this.getRoomOverrides(nodeId);

      ov.boost = null;
      ov.manualHold = {
        targetC: mState.targetC,
        mode: mState.mode,
        startedAt: Date.now(),
        expiresAt: Date.now() + holdMin * 60 * 1000,
        source: "Wall thermostat / vendor app",
      };
      this.persistRuntime();
      this.db.logEvent(
        "override",
        `${room.name}: Manual adjustment (${mState.mode === "off" ? "Off" : `${mState.targetC}°C`})`,
        `Holding for ${holdMin} min (changed externally from ${evt.prev} to ${evt.value})`
      );
      this.evaluateAndApply("external_override");
    });

    this.presence.on("changed", (pState) => {
      const detail = pState.isHome
        ? "Phone detected on Wi-Fi: resuming home heating"
        : `All tracked phones left Wi-Fi: dropping to ${this.config.temperatures.awayC}°C`;
      this.db.logEvent("presence", pState.isHome ? "Presence: Home" : "Presence: Away", detail);
      this.notifications?.notify({
        eventType: "awayHome",
        title: pState.isHome ? "Presence: Home" : "Presence: Auto-Away",
        message: detail,
        severity: "info",
        dedupeKey: `presence:${pState.isHome ? "home" : "away"}`,
        cooldownMinutes: 10,
      });
      if (pState.isHome && this.preArrival) {
        this.preArrival = null;
        this.persistRuntime();
      }
      if (!pState.isHome) {
        let cleared = false;
        for (const ov of Object.values(this.roomOverrides)) {
          if (ov.manualHold || ov.boost) {
            ov.manualHold = null;
            ov.boost = null;
            cleared = true;
          }
        }
        if (cleared) this.persistRuntime();
      }
      this.evaluateAndApply("presence_changed");
    });

    this.weather.on("update", () => {
      this.evaluateAndApply("weather_update");
    });
  }

  seedTempBuffersFromDb(now = Date.now(), { onlyEmpty = false } = {}) {
    const sinceMs = now - 30 * 60 * 1000;
    for (const id of this.getRoomIds()) {
      if (onlyEmpty && (this.tempBuffers.get(id)?.length || 0) > 0) continue;
      const rows = this.db.getReadingsSince(sinceMs, 100, id);
      if (!rows || rows.length === 0) continue;
      const seeded = rows
        .filter((r) => r.indoor_c != null)
        .map((r) => ({
          ts: r.ts,
          tempC: r.indoor_c,
          humidityPct: r.humidity_pct ?? null,
          targetC: r.target_c ?? null,
          mode: r.mode ?? null,
        }));
      if (seeded.length > 0) {
        this.tempBuffers.set(id, seeded);
      }
    }
  }

  runDbIntegrityCheck() {
    if (typeof this.db.runIntegrityCheck !== "function") return this.dbIntegrity;
    const res = this.db.runIntegrityCheck();
    this.dbIntegrity = res;
    this.lastIntegrityCheckAt = res.checkedAt || Date.now();
    if (!res.ok) {
      this.db.logEvent("alert", "SQLite integrity check failed", res.detail || "Unknown database error");
      this.notifications?.notify({
        eventType: "boilerFault",
        title: "Database Integrity Warning",
        message: `SQLite quick_check reported an issue: ${res.detail}. Export a backup immediately.`,
        severity: "critical",
        dedupeKey: "db_integrity",
        cooldownMinutes: 720,
      });
    }
    return res;
  }

  start() {
    this.seedTempBuffersFromDb();
    this.timer = setInterval(() => this.evaluateAndApply("tick"), 30 * 1000);
    this.logTimer = setInterval(() => this.logTelemetrySnapshot(), 2 * 60 * 1000);
    // Unlimited data retention: checkpoint WAL daily, refresh adaptive physics, and run weekly integrity check
    this.pruneTimer = setInterval(() => {
      this.db.checkpoint?.();
      if (this.config.smartMeter?.autoCalibrateBoilerKw !== false) {
        try {
          this.runPhysicsCalibration();
        } catch {}
      }
      if (Date.now() - this.lastIntegrityCheckAt >= 7 * 24 * 60 * 60 * 1000) {
        this.runDbIntegrityCheck();
      }
    }, 24 * 60 * 60 * 1000);

    this.startupTimer = setTimeout(() => {
      this.evaluateAndApply("startup");
      this.logTelemetrySnapshot();
    }, 3000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.logTimer) clearInterval(this.logTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
  }

  getConfig() {
    return this.config;
  }

  getPublicConfig() {
    return redactConfigSecrets(this.config, { includeFlags: true });
  }

  saveSmartMeterPatch(patch) {
    this.config = this.db.saveConfig(deepMerge(this.config, patch));
    this.emit("update");
    return this.config;
  }

  getEffectiveFlatProfile() {
    const fp = this.config.flatProfile || {};
    const learnedSens = this.config.energy?.learned?.windSensitivity;
    if (learnedSens != null && Number.isFinite(Number(learnedSens)) && Number(learnedSens) >= 0.02 && Number(learnedSens) <= 0.35) {
      return { ...fp, windLossSensitivity: Number(learnedSens) };
    }
    return fp;
  }

  runPhysicsCalibration({ now = Date.now() } = {}) {
    const thermal = this.getEffectiveThermalRates();
    if (this.smartMeter?.runPhysicsCalibration) {
      return this.smartMeter.runPhysicsCalibration({
        nowMs: now,
        nodeId: this.getPrimaryNodeId(),
        thermal,
      });
    }
    const nid = this.getPrimaryNodeId();
    const since14d = now - 14 * 86400 * 1000;
    const since60d = now - 60 * 86400 * 1000;
    const latestPublishedTs = this.db.getLatestNonZeroMeterTs?.() ?? null;
    const rawGas14d = this.db.getMeterReadingsSince?.("gas", since14d) || [];
    const gas14d = latestPublishedTs != null ? rawGas14d.filter((r) => r.ts <= latestPublishedTs) : rawGas14d;
    const th14d = this.db.getReadingsSince?.(since14d, 12000, nid) || [];
    const thermalSamples = this.db.getThermalSamplesSince?.(since60d) || [];

    const calRes = runRecursiveCalibration({
      gasMeterReadings: gas14d,
      thermostatReadings: th14d,
      thermalSamples,
      flatProfile: this.config.flatProfile,
      energyCfg: this.config.energy,
      thermal,
      timezone: this.config.location?.timezone || "Europe/London",
      now,
    });
    const hasEvidence = calRes.diagnostics.evaluatedSlots >= 6 || calRes.diagnostics.envelope.settledSamples >= 6;
    if (calRes.changed || hasEvidence) {
      this.saveSmartMeterPatch({ energy: calRes.energyPatch });
    }
    if (calRes.changed && calRes.summaryNotes.length > 0) {
      const accTag = calRes.diagnostics.accuracyPct != null
        ? ` · slot accuracy ${calRes.diagnostics.accuracyPct}% (MAE ${calRes.diagnostics.maeKwhPerSlot} kWh)`
        : "";
      this.db.logEvent("system", "Adaptive physics model updated", `${calRes.summaryNotes.join(" · ")}${accTag}`);
    }
    return {
      ok: true,
      changed: calRes.changed,
      calibratedKw: calRes.energyPatch.boilerOutputKw ?? null,
      learned: calRes.energyPatch.learned,
      diagnostics: calRes.diagnostics,
      summaryNotes: calRes.summaryNotes,
    };
  }

  updateConfig(patch) {
    const cleanPatch = validateConfigPatch(patch, { currentConfig: this.config, allowWsUrl: false });
    const smPatch = cleanPatch.smartMeter;
    let credentialsChanged = false;
    if (smPatch && typeof smPatch === "object") {
      const prevSm = this.config.smartMeter || {};
      const clearPw = Boolean(smPatch.clearPassword);
      delete smPatch.clearPassword;
      if (clearPw) {
        smPatch.password = "";
        credentialsChanged = true;
      } else if (smPatch.password === "" || smPatch.password == null) {
        smPatch.password = prevSm.password || "";
      } else if (smPatch.password !== prevSm.password) {
        credentialsChanged = true;
      }
      if (smPatch.username != null && smPatch.username !== prevSm.username) {
        credentialsChanged = true;
        // Clear cached resource IDs if switching Bright accounts
        if (!smPatch.gasResourceId) smPatch.gasResourceId = "";
        if (!smPatch.elecResourceId) smPatch.elecResourceId = "";
      }
    }

    // Preserve or explicitly clear presence webhook secret when redacted UI echoes empty string
    if (cleanPatch.presence && typeof cleanPatch.presence === "object") {
      const prevP = this.config.presence || {};
      const clearSecret = Boolean(cleanPatch.presence.clearArrivalWebhookSecret);
      delete cleanPatch.presence.clearArrivalWebhookSecret;
      if (clearSecret) {
        cleanPatch.presence.arrivalWebhookSecret = "";
      } else if ("arrivalWebhookSecret" in cleanPatch.presence && (cleanPatch.presence.arrivalWebhookSecret === "" || cleanPatch.presence.arrivalWebhookSecret == null)) {
        cleanPatch.presence.arrivalWebhookSecret = prevP.arrivalWebhookSecret || "";
      }
    }

    // Preserve or explicitly clear notification secrets
    if (cleanPatch.notifications && typeof cleanPatch.notifications === "object") {
      const prevN = this.config.notifications || {};
      if (cleanPatch.notifications.ntfy && typeof cleanPatch.notifications.ntfy === "object") {
        const sec = cleanPatch.notifications.ntfy;
        const clr = Boolean(sec.clearToken);
        delete sec.clearToken;
        if (clr) {
          sec.token = "";
        } else if ("token" in sec && (sec.token === "" || sec.token == null)) {
          sec.token = prevN.ntfy?.token || "";
        }
      }
      if (cleanPatch.notifications.telegram && typeof cleanPatch.notifications.telegram === "object") {
        const sec = cleanPatch.notifications.telegram;
        const clr = Boolean(sec.clearBotToken);
        delete sec.clearBotToken;
        if (clr) {
          sec.botToken = "";
        } else if ("botToken" in sec && (sec.botToken === "" || sec.botToken == null)) {
          sec.botToken = prevN.telegram?.botToken || "";
        }
      }
      if (cleanPatch.notifications.webhook && typeof cleanPatch.notifications.webhook === "object") {
        const sec = cleanPatch.notifications.webhook;
        const clr = Boolean(sec.clearUrl);
        delete sec.clearUrl;
        if (clr) {
          sec.url = "";
        } else if ("url" in sec && (sec.url === "" || sec.url == null)) {
          sec.url = prevN.webhook?.url || "";
        }
      }
    }

    this.config = this.db.saveConfig(deepMerge(this.config, cleanPatch));
    this.db.logEvent("config", "Settings updated", "Configuration saved from dashboard");
    this.weather.refresh();
    this.presence.poll();
    this.energy?.refreshTariff?.();
    this.grid?.refresh?.();
    if (credentialsChanged) {
      this.smartMeter?.invalidateToken?.();
    }
    if (smPatch && this.config.smartMeter?.enabled && this.config.smartMeter.username && this.config.smartMeter.password) {
      this.smartMeter?.syncNow?.().catch(() => {});
    }
    this.evaluateAndApply("config_update");
    return this.config;
  }

  restoreBackup(payload) {
    const run = async () => {
      const counts = this.db.importBackup(payload);
      this.config = this.db.getConfig();
      const savedRuntime = this.db.getRuntimeState();
      const now = Date.now();
      this.roomOverrides = {};
      this.lastDigestWeek = savedRuntime.lastDigestWeek || null;
      this.preArrival = savedRuntime.preArrival && savedRuntime.preArrival.expiresAt > now ? savedRuntime.preArrival : null;
      if (savedRuntime.rooms && typeof savedRuntime.rooms === "object") {
        for (const [idStr, ov] of Object.entries(savedRuntime.rooms)) {
          this.roomOverrides[idStr] = {
            boost: ov.boost && ov.boost.expiresAt > now ? ov.boost : null,
            manualHold: ov.manualHold && ov.manualHold.expiresAt > now ? ov.manualHold : null,
            openWindow: ov.openWindow && ov.openWindow.expiresAt > now ? ov.openWindow : null,
          };
        }
      }
      this.tempBuffers.clear();
      this.roomDecisions.clear();
      this.heatingWatch.clear();
      this.offlineSince.clear();
      this.frostGuardActive.clear();
      this.preheatLatch.clear();
      this.coastInLatch.clear();
      this.openWindowClearedAt.clear();
      this.followMeLastComp.clear();
      this.thermalTracker = null;
      this.overshootTracker = null;
      this.lastHeatupInfo = null;
      this.smartMeter?.invalidateToken?.();
      this.seedTempBuffersFromDb(now);

      this.db.logEvent(
        "config",
        "Backup restored",
        `Imported ${counts.readings} readings, ${counts.events} events, and ${counts.thermalSamples} thermal samples`
      );
      this.weather.refresh();
      this.presence.poll();
      this.energy?.refreshTariff?.();
      this.grid?.refresh?.();
      await this._runEvaluateAndApply("backup_restore");
      return counts;
    };

    const next = this.evalChain.then(run, run);
    this.evalChain = next.catch(() => {});
    return next;
  }

  async updateRoomConfig(nodeId, { name, offsetC }) {
    const id = Number(nodeId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid room nodeId");
    const key = String(id);
    const prev = this.getRoomConfig(id);
    const cleanName = name != null && String(name).trim() ? String(name).trim().slice(0, 64) : prev.name;
    const nextRoom = {
      name: cleanName,
      offsetC: offsetC != null && !Number.isNaN(Number(offsetC))
        ? Math.max(-5, Math.min(5, roundHalf(Number(offsetC))))
        : prev.offsetC,
    };

    const patch = { rooms: { [key]: nextRoom } };
    if (id === this.getPrimaryNodeId() && name != null && String(name).trim()) {
      patch.flatProfile = { roomName: nextRoom.name };
    }
    this.config = this.db.saveConfig(deepMerge(this.config, patch));
    this.db.logEvent("config", `Updated ${nextRoom.name}`, `Offset ${nextRoom.offsetC >= 0 ? "+" : ""}${nextRoom.offsetC}°C`);
    await this.evaluateAndApply("room_config_update");
    return nextRoom;
  }

  async commissionRoom(code, roomName = "") {
    if (typeof this.matter.commissionWithCode !== "function") {
      throw new Error("Matter commissioning not supported by client");
    }
    const state = await this.matter.commissionWithCode(code, { networkOnly: true });
    if (state?.nodeId != null && roomName && String(roomName).trim()) {
      await this.updateRoomConfig(state.nodeId, { name: String(roomName).trim() });
    }
    this.db.logEvent(
      "config",
      `Paired Matter thermostat (Node ${state?.nodeId ?? "?"})`,
      `${state?.vendor || "Matter"} ${state?.model || "Thermostat"}`
    );
    await this.evaluateAndApply("node_commissioned");
    return state;
  }

  async removeRoom(nodeId) {
    if (typeof this.matter.removeNode !== "function") {
      throw new Error("Node removal not supported by client");
    }
    const id = Number(nodeId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid room nodeId");
    const res = await this.matter.removeNode(id);
    delete this.roomOverrides[String(id)];
    this.tempBuffers.delete(id);
    this.roomDecisions.delete(id);
    this.heatingWatch.delete(id);
    this.offlineSince.delete(id);
    this.frostGuardActive.delete(id);
    this.preheatLatch.delete(id);
    this.coastInLatch.delete(id);
    this.openWindowClearedAt.delete(id);
    this.followMeLastComp.delete(id);

    const nextCfg = structuredClone(this.config);
    if (nextCfg.rooms && typeof nextCfg.rooms === "object") {
      delete nextCfg.rooms[String(id)];
    }
    if (nextCfg.sensorControl && typeof nextCfg.sensorControl === "object") {
      if (Array.isArray(nextCfg.sensorControl.daySensorIds)) {
        nextCfg.sensorControl.daySensorIds = nextCfg.sensorControl.daySensorIds.filter((x) => Number(x) !== id);
      }
      if (Array.isArray(nextCfg.sensorControl.nightSensorIds)) {
        nextCfg.sensorControl.nightSensorIds = nextCfg.sensorControl.nightSensorIds.filter((x) => Number(x) !== id);
      }
    }
    this.config = this.db.saveConfig(nextCfg);

    this.persistRuntime();
    this.db.logEvent("config", `Unpaired Matter node ${id}`, "Removed from local Matter fabric");
    await this.evaluateAndApply("node_removed");
    return res;
  }

  // --- User Actions from Dashboard ---

  async setManualTarget(targetC, holdMinutes = null, nodeId = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid room nodeId");
    const rawMins = holdMinutes ?? this.config.mode?.manualHoldMinutes ?? 120;
    const mins = Math.max(5, Math.min(1440, Math.round(Number(rawMins) || 120)));
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const clamped = Math.max(frostC, Math.min(30.0, Math.round(targetC * 2) / 2));
    const ov = this.getRoomOverrides(id);
    const room = this.getRoomConfig(id);

    ov.boost = null;
    ov.openWindow = null;
    if (this.config.mode.activeMode === "off") {
      this.config = this.db.saveConfig(deepMerge(this.config, { mode: { activeMode: "auto" } }));
    }
    ov.manualHold = {
      targetC: clamped,
      mode: "heat",
      startedAt: Date.now(),
      expiresAt: Date.now() + mins * 60 * 1000,
      source: "Dashboard",
    };
    this.persistRuntime();
    this.db.logEvent("manual", `${room.name}: Target set to ${clamped.toFixed(1)}°C`, `Holding for ${mins} min`);
    await this.evaluateAndApply("dashboard_manual");
  }

  async startBoost({ deltaC = null, targetC = null, minutes = 30, nodeId = null }) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const mState = this.getRoomState(id);
    const room = this.getRoomConfig(id);
    const base = mState.targetC ?? this.config.temperatures.dayC;
    const desired = targetC != null ? targetC : base + (deltaC ?? 1.5);
    const clamped = Math.max(10.0, Math.min(26.0, roundHalf(desired)));

    const ov = this.getRoomOverrides(id);
    ov.openWindow = null;
    ov.manualHold = null;
    if (this.config.mode.activeMode === "off") {
      this.config = this.db.saveConfig(deepMerge(this.config, { mode: { activeMode: "auto" } }));
    }
    ov.boost = {
      targetC: clamped,
      startedAt: Date.now(),
      expiresAt: Date.now() + minutes * 60 * 1000,
      label: `${clamped.toFixed(1)}°C for ${minutes}m`,
    };
    this.persistRuntime();
    this.db.logEvent("boost", `${room.name}: Boost ${clamped.toFixed(1)}°C`, `Duration: ${minutes} minutes`);
    await this.evaluateAndApply("boost_start");
  }

  async cancelOverrides(nodeId = null) {
    const ids = nodeId != null ? [Number(nodeId)] : this.getRoomIds();
    const now = Date.now();
    for (const id of ids) {
      const ov = this.getRoomOverrides(id);
      if (ov.openWindow) this.openWindowClearedAt.set(id, now);
      ov.boost = null;
      ov.manualHold = null;
      ov.openWindow = null;
    }
    this.persistRuntime();
    this.db.logEvent("auto", "Resumed automatic schedule", "Cleared manual hold / boost / window pause");
    await this.evaluateAndApply("cancel_overrides");
  }

  async setActiveMode(modeName) {
    const allowed = ["auto", "eco", "holiday", "off"];
    if (!allowed.includes(modeName)) throw new Error(`Invalid mode: ${modeName}`);
    this.config = this.db.saveConfig(deepMerge(this.config, { mode: { activeMode: modeName } }));
    if (modeName !== "auto") {
      for (const ov of Object.values(this.roomOverrides)) {
        ov.boost = null;
        ov.manualHold = null;
      }
      this.persistRuntime();
    }
    this.db.logEvent("mode", `Mode switched to ${modeName.toUpperCase()}`, "");
    await this.evaluateAndApply("mode_change");
  }

  async setWfhToday(enabled) {
    const tz = this.config.location?.timezone || "Europe/London";
    const todayStr = getLocalNow(tz).dateStr;
    this.config = this.db.saveConfig(
      deepMerge(this.config, {
        mode: {
          wfhToday: Boolean(enabled),
          wfhDate: enabled ? todayStr : null,
        },
      })
    );
    this.db.logEvent("schedule", enabled ? "WFH schedule enabled (today)" : "WFH schedule disabled", "");
    await this.evaluateAndApply("wfh_toggle");
  }

  async setTomorrowOverride(scheduleKey = null) {
    const clean = scheduleKey == null || scheduleKey === "" ? null : String(scheduleKey).toLowerCase();
    if (clean !== null && !["weekday", "weekend", "wfh"].includes(clean)) {
      throw new Error(`Invalid tomorrow schedule: ${scheduleKey}`);
    }
    const tz = this.config.location?.timezone || "Europe/London";
    const tomorrowStr = getLocalNow(tz, new Date(Date.now() + 86400 * 1000)).dateStr;
    this.config = this.db.saveConfig(
      deepMerge(this.config, {
        mode: {
          tomorrowSchedule: clean,
          tomorrowDate: clean ? tomorrowStr : null,
        },
      })
    );
    this.db.logEvent(
      "schedule",
      clean ? `Tomorrow set to ${clean.toUpperCase()} schedule` : "Tomorrow schedule override cleared",
      clean ? `Applies automatically on ${tomorrowStr}` : ""
    );
    await this.evaluateAndApply("tomorrow_override");
    return this.config.mode;
  }

  async setPresenceOverride(forceState) {
    const val = forceState === "home" || forceState === "away" ? forceState : null;
    this.config = this.db.saveConfig(deepMerge(this.config, { presence: { forceState: val } }));
    await this.presence.poll();
    this.db.logEvent("presence", val ? `Presence forced: ${val.toUpperCase()}` : "Presence returned to Auto Wi-Fi", "");
    await this.evaluateAndApply("presence_override");
  }

  async setHolidayReturn(returnAt = null) {
    let iso = null;
    if (returnAt) {
      const ms = typeof returnAt === "number" ? returnAt : Date.parse(String(returnAt));
      if (!Number.isFinite(ms)) throw new Error("Invalid holiday return date/time");
      iso = new Date(ms).toISOString();
    }
    const patch = { mode: { holidayReturnAt: iso } };
    if (iso) patch.mode.activeMode = "holiday";
    this.config = this.db.saveConfig(deepMerge(this.config, patch));
    this.db.logEvent(
      "mode",
      iso ? `Holiday return scheduled (${iso.slice(0, 16).replace("T", " ")})` : "Holiday return date cleared",
      iso ? "Adaptive return pre-heating will warm the home ahead of arrival" : ""
    );
    await this.evaluateAndApply("holiday_return");
    return this.config.mode;
  }

  async triggerPreArrival({ minutesAway = 20, holdMinutes = null, person = "Household" } = {}) {
    const mins = Math.max(10, Math.min(180, Number(holdMinutes ?? this.config.presence?.arrivalHoldMinutes ?? 45)));
    const awayMin = Math.max(0, Math.min(180, Number(minutesAway ?? 20)));
    const who = String(person || "Household").trim().slice(0, 40) || "Household";
    const now = Date.now();
    this.preArrival = {
      startedAt: now,
      expiresAt: now + mins * 60 * 1000,
      minutesAway: awayMin,
      person: who,
    };
    this.persistRuntime();
    const detail = `${who} ~${awayMin}m away: pre-warming home for up to ${mins}m until Wi-Fi joins`;
    this.db.logEvent("presence", "Pre-arrival warm-up triggered", detail);
    this.notifications?.notify({
      eventType: "arrival",
      title: "Pre-Arrival Warm-Up Started",
      message: detail,
      severity: "info",
      dedupeKey: "pre_arrival",
      cooldownMinutes: 15,
    });
    await this.evaluateAndApply("pre_arrival");
    return this.preArrival;
  }

  getScheduleSuggestions() {
    const sinceMs = Date.now() - 21 * 86400 * 1000;
    const events = this.db.getEventsSince(sinceMs, ["manual", "boost", "override"]);
    return computeScheduleSuggestions({
      events,
      schedules: this.config.schedules,
      dismissedIds: this.config.dismissedSuggestions || [],
      timezone: this.config.location?.timezone || "Europe/London",
    });
  }

  async applySuggestion(id) {
    const list = this.getScheduleSuggestions();
    const found = list.find((s) => s.id === id);
    if (!found) throw new Error("Schedule suggestion not found or already applied");
    const nextSchedules = applyScheduleSuggestion(this.config.schedules, found, {
      frostMinC: this.config.temperatures?.frostMinC ?? 8,
    });
    this.config = this.db.saveConfig(deepMerge(this.config, { schedules: nextSchedules }));
    this.db.logEvent(
      "schedule",
      `Applied suggestion: ${found.scheduleKey} ${found.startHHMM} → ${found.suggestedTargetC.toFixed(1)}°C`,
      found.reason
    );
    await this.evaluateAndApply("suggestion_applied");
    return found;
  }

  dismissSuggestion(id) {
    const clean = String(id || "").trim();
    if (!clean) throw new Error("Suggestion id required");
    const existing = Array.isArray(this.config.dismissedSuggestions) ? this.config.dismissedSuggestions : [];
    if (!existing.includes(clean)) {
      this.config = this.db.saveConfig(deepMerge(this.config, { dismissedSuggestions: [...existing, clean].slice(-40) }));
    }
    this.emit("update");
    return { ok: true, id: clean };
  }

  getMaintenanceStatus(now = Date.now()) {
    const primaryId = this.getPrimaryNodeId();
    const totalHeatingHours = this.db.getTotalHeatingHours(primaryId);
    const lastHeatingTs = typeof this.db.getLastHeatingTs === "function"
      ? this.db.getLastHeatingTs(primaryId)
      : null;
    return computeMaintenanceStatus({
      maintenanceCfg: this.config.maintenance || {},
      totalHeatingHours,
      lastHeatingTs,
      now,
    });
  }

  markRadiatorsChecked() {
    const totalHeatingHours = this.db.getTotalHeatingHours(this.getPrimaryNodeId());
    this.config = this.db.saveConfig(
      deepMerge(this.config, { maintenance: { lastBleedHours: totalHeatingHours } })
    );
    this.db.logEvent("config", "Boiler pressure & radiator check logged", `Reset counter at ${totalHeatingHours.toFixed(1)}h runtime`);
    this.emit("update");
    return this.getMaintenanceStatus();
  }

  getFollowMeCompensation(nodeId, dateObj = new Date()) {
    const primaryId = this.getPrimaryNodeId();
    const sc = this.config.sensorControl || { mode: "primary" };
    const mState = this.getRoomState(nodeId);
    if (Number(nodeId) !== primaryId || !sc.mode || sc.mode === "primary" || mState.temperatureC == null) {
      return { active: false, mode: sc.mode || "primary", compensationC: 0, controlTempC: mState.temperatureC, activeSensors: [] };
    }

    const allSensors = typeof this.matter.getAllSensors === "function"
      ? this.matter.getAllSensors()
      : (typeof this.matter.getAllNodes === "function" ? this.matter.getAllNodes() : []);
    const available = allSensors.filter((s) => s.available && Number.isFinite(s.temperatureC));
    if (available.length <= 1) {
      return { active: false, mode: sc.mode, compensationC: 0, controlTempC: mState.temperatureC, activeSensors: [] };
    }

    const tz = this.config.location?.timezone || "Europe/London";
    const nowLocal = getLocalNow(tz, dateObj);
    let chosenIds = [];
    let period = "all";

    if (sc.mode === "schedule") {
      const startM = parseHHMM(sc.nightStart || "22:00");
      const endM = parseHHMM(sc.nightEnd || "07:00");
      const isNight = startM > endM
        ? (nowLocal.minutesOfDay >= startM || nowLocal.minutesOfDay < endM)
        : (nowLocal.minutesOfDay >= startM && nowLocal.minutesOfDay < endM);
      period = isNight ? "night" : "day";
      chosenIds = (isNight ? sc.nightSensorIds : sc.daySensorIds) || [];
    } else if (sc.mode === "average") {
      chosenIds = (sc.daySensorIds && sc.daySensorIds.length) ? sc.daySensorIds : available.map((s) => s.nodeId);
    }

    const chosenSet = new Set(chosenIds.map(Number));
    const activeSensors = chosenSet.size > 0
      ? available.filter((s) => chosenSet.has(Number(s.nodeId)))
      : available;

    if (activeSensors.length === 0) {
      return { active: false, mode: sc.mode, period, compensationC: 0, controlTempC: mState.temperatureC, activeSensors: [] };
    }

    const controlTempC = Number(
      (activeSensors.reduce((sum, s) => sum + s.temperatureC, 0) / activeSensors.length).toFixed(2)
    );
    const rawDelta = mState.temperatureC - controlTempC;
    const prevComp = this.followMeLastComp.get(Number(nodeId)) ?? 0;
    let compensationC;
    if (Math.abs(rawDelta) < 0.2) {
      compensationC = 0;
    } else if (prevComp === 0 && Math.abs(rawDelta) < 0.3) {
      compensationC = 0;
    } else if (prevComp !== 0 && Math.abs(rawDelta - prevComp) < 0.35) {
      compensationC = prevComp;
    } else {
      compensationC = Math.max(-3.0, Math.min(3.0, roundHalf(rawDelta)));
    }
    this.followMeLastComp.set(Number(nodeId), compensationC);

    return {
      active: Math.abs(rawDelta) >= 0.15 || activeSensors.some((s) => s.nodeId !== primaryId),
      mode: sc.mode,
      period,
      controlTempC,
      compensationC,
      activeSensors: activeSensors.map((s) => ({
        nodeId: s.nodeId,
        name: this.getRoomConfig(s.nodeId).name,
        temperatureC: s.temperatureC,
      })),
    };
  }

  getRecentRiseRateCPerHr(nodeId, now = Date.now()) {
    const allBuf = this.getTempBuffer(nodeId);
    const shortBuf = allBuf.filter((s) => now - s.ts <= 8 * 60 * 1000);
    let buf = shortBuf;
    if (shortBuf.length < 2 || (shortBuf[shortBuf.length - 1].ts - shortBuf[0].ts) / 3600000 < 0.05) {
      buf = allBuf.filter((s) => now - s.ts <= 15 * 60 * 1000);
    }
    if (buf.length < 2) return 0;
    const oldest = buf[0];
    const newest = buf[buf.length - 1];
    const dtHr = (newest.ts - oldest.ts) / 3600000;
    if (dtHr < 0.05) return 0; // Need at least 3 minutes
    return Number(((newest.tempC - oldest.tempC) / dtHr).toFixed(2));
  }

  // --- Open Window Detection (Per Room) ---

  recordTempSample(state, nodeId = null) {
    if (!state || state.temperatureC == null) return;
    const id = Number(nodeId ?? state.nodeId ?? this.getPrimaryNodeId());
    const buf = this.getTempBuffer(id);
    const now = Date.now();
    buf.push({
      ts: now,
      tempC: state.temperatureC,
      humidityPct: state.humidityPct,
      targetC: state.targetC,
      mode: state.mode,
    });
    const cutoff = now - 45 * 60 * 1000;
    this.tempBuffers.set(id, buf.filter((s) => s.ts >= cutoff));
  }

  checkOpenWindow(state, nodeId = null) {
    const owCfg = this.config.openWindow;
    if (!owCfg?.enabled || !state || state.temperatureC == null) return;
    if (this.config.mode?.activeMode === "off" || state.mode === "off") return;
    const id = Number(nodeId ?? state.nodeId ?? this.getPrimaryNodeId());
    const ov = this.getRoomOverrides(id);
    const room = this.getRoomConfig(id);
    const now = Date.now();

    if (ov.openWindow) {
      if (state.temperatureC < ov.openWindow.minTempSeenC) {
        ov.openWindow.minTempSeenC = state.temperatureC;
      }
      const elapsedMin = (now - ov.openWindow.detectedAt) / 60000;
      const risenC = state.temperatureC - ov.openWindow.minTempSeenC;
      if (elapsedMin >= 5 && risenC >= (owCfg.minResumeRiseC ?? 0.15)) {
        ov.openWindow = null;
        this.openWindowClearedAt.set(id, now);
        this.persistRuntime();
        this.db.logEvent(
          "window",
          `${room.name}: Open window closed`,
          `Indoor temp stabilised & rose +${risenC.toFixed(2)}°C`
        );
        this.evaluateAndApply("window_closed_early");
      }
      return;
    }

    const w = this.weather.getData();
    const outdoorC = w?.current?.tempC;
    if (outdoorC != null && state.temperatureC - outdoorC < 2.5) return;

    const clearedAt = this.openWindowClearedAt.get(id) || 0;
    const windowMs = (owCfg.windowMinutes ?? 6) * 60 * 1000;
    const recent = this.getTempBuffer(id).filter((s) => now - s.ts <= windowMs && s.ts > clearedAt);
    if (recent.length < 2) return;

    let peakTemp = -Infinity;
    let peakTs = now;
    let peakHum = null;
    for (const s of recent) {
      if (s.tempC > peakTemp) {
        peakTemp = s.tempC;
        peakTs = s.ts;
        peakHum = s.humidityPct ?? null;
      }
    }

    const dropC = Number((peakTemp - state.temperatureC).toFixed(2));
    const dtMin = (now - peakTs) / 60000;

    // Temperature + Humidity sensor fusion (detects draughts faster than temp alone)
    let humidityDeltaPct = null;
    if (state.humidityPct != null) {
      let bestDelta = 0;
      for (const s of recent) {
        if (s.humidityPct == null) continue;
        if ((now - s.ts) / 60000 < 0.5) continue;
        const delta = state.humidityPct - s.humidityPct;
        if (Math.abs(delta) > Math.abs(bestDelta)) {
          bestDelta = delta;
        }
      }
      if (bestDelta === 0 && peakHum != null) {
        bestDelta = state.humidityPct - peakHum;
      }
      humidityDeltaPct = Number(bestDelta.toFixed(1));
    }

    const tempThresh = owCfg.dropThresholdC ?? 0.6;
    const fusionTempThresh = Math.min(tempThresh, owCfg.humidityDropTempC ?? 0.35);
    const fusionHumThresh = owCfg.humidityShiftPct ?? 2.5;

    // Reject positive RH spikes (showers/cooking) unless outdoor dew point is explicitly much higher
    const airCheck = computeAirHealth({
      indoorC: state.temperatureC,
      humidityPct: state.humidityPct,
      outdoorC,
      outdoorHumidityPct: w?.current?.humidityPct ?? null,
      isTopFloor: Boolean(this.config.flatProfile?.isTopFloor),
      wallConstruction: this.config.flatProfile?.wallConstruction || "insulated",
    });
    const outdoorMuchMoreHumid = Boolean(
      airCheck?.outdoorDewPointC != null && airCheck.outdoorDewPointC >= airCheck.dewPointC + 1.5
    );
    const rhShiftQualifies = humidityDeltaPct != null && (
      humidityDeltaPct <= -fusionHumThresh ||
      (outdoorMuchMoreHumid && humidityDeltaPct >= fusionHumThresh)
    );

    const tempOnlyTrigger = dtMin >= 0.5 && dropC >= tempThresh;
    const fusionTrigger = Boolean(
      dtMin >= 0.5 &&
      dropC >= fusionTempThresh &&
      rhShiftQualifies
    );

    if (tempOnlyTrigger || fusionTrigger) {
      const pauseMin = owCfg.pauseMinutes ?? 20;
      const triggerType = tempOnlyTrigger ? "temp_only" : "temp_humidity";
      const rhTag = fusionTrigger && humidityDeltaPct != null
        ? `, RH ${humidityDeltaPct > 0 ? "+" : ""}${humidityDeltaPct.toFixed(1)}%`
        : "";
      ov.openWindow = {
        detectedAt: now,
        expiresAt: now + pauseMin * 60 * 1000,
        dropC,
        humidityDeltaPct,
        triggerType,
        triggerTempC: state.temperatureC,
        minTempSeenC: state.temperatureC,
      };
      this.persistRuntime();
      this.db.logEvent(
        "window",
        `${room.name}: Open window detected (-${dropC.toFixed(2)}°C${rhTag} in ${Math.max(1, Math.round(dtMin))}m)`,
        `Pausing heating for ${pauseMin} minutes`
      );
      this.notifications?.notify({
        eventType: "openWindow",
        title: `${room.name}: Open window detected`,
        message: `Temperature dropped -${dropC.toFixed(2)}°C${rhTag} in ${Math.max(1, Math.round(dtMin))}m. Heating paused for ${pauseMin} minutes.`,
        severity: "warning",
        dedupeKey: `open_window:${id}`,
        cooldownMinutes: 15,
      });
      this.evaluateAndApply("open_window_detected");
    }
  }

  // --- Thermal Rate Learner (Primary Zone) ---

  updateThermalLearning(state) {
    if (!state || state.temperatureC == null || state.targetC == null || this.openWindow) return;
    const now = Date.now();
    const gap = state.targetC - state.temperatureC;

    const desiredKind =
      state.mode === "heat" && gap >= 0.8
        ? "heatup"
        : state.mode === "off" || gap <= -0.8
          ? "cooldown"
          : null;

    // Track post-heating thermal-inertia overshoot for 20 minutes after approaching target
    if (desiredKind === "heatup") {
      this.lastHeatupInfo = { ts: now, targetC: state.targetC };
    }
    if (this.overshootTracker) {
      if (state.temperatureC > this.overshootTracker.peakTempC) {
        this.overshootTracker.peakTempC = state.temperatureC;
      }
      const elapsedMin = (now - this.overshootTracker.startedAt) / 60000;
      if (elapsedMin >= 20) {
        const coastC = Number((this.overshootTracker.peakTempC - this.overshootTracker.baseTempC).toFixed(2));
        if (coastC >= 0.1 && coastC <= 1.8) {
          this.db.addThermalSample("overshoot", coastC, 0, null, null, this.config.flatProfile?.boilerFlowTempC ?? null);
        }
        this.overshootTracker = null;
      }
    } else if (
      this.lastHeatupInfo &&
      now - this.lastHeatupInfo.ts <= 25 * 60 * 1000 &&
      gap <= 0.15 &&
      gap >= -0.3
    ) {
      this.overshootTracker = { startedAt: now, baseTempC: state.temperatureC, peakTempC: state.temperatureC };
      this.lastHeatupInfo = null;
    }

    if (!desiredKind) {
      this.thermalTracker = null;
      return;
    }

    if (!this.thermalTracker || this.thermalTracker.kind !== desiredKind) {
      this.thermalTracker = { kind: desiredKind, startTs: now, startTempC: state.temperatureC };
      return;
    }

    const elapsedHr = (now - this.thermalTracker.startTs) / 3600000;
    const deltaTemp = state.temperatureC - this.thermalTracker.startTempC;

    const flowC = this.config.flatProfile?.boilerFlowTempC ?? null;
    if (desiredKind === "heatup" && elapsedHr >= 0.4 && deltaTemp >= 0.4) {
      const rate = Number((deltaTemp / elapsedHr).toFixed(2));
      if (rate >= 0.3 && rate <= 5.0) {
        const w = this.weather.getData();
        const deltaT = w?.current?.tempC != null ? state.temperatureC - w.current.tempC : 13;
        this.db.addThermalSample("heatup", rate, Number(deltaT.toFixed(1)), w?.current?.windKmh, w?.current?.directWm2, flowC);
        this.thermalTracker = { kind: desiredKind, startTs: now, startTempC: state.temperatureC };
      }
    } else if (desiredKind === "cooldown" && elapsedHr >= 0.6 && deltaTemp <= -0.25) {
      const rate = Number((Math.abs(deltaTemp) / elapsedHr).toFixed(2));
      if (rate >= 0.08 && rate <= 2.5) {
        const w = this.weather.getData();
        const deltaT = w?.current?.tempC != null ? state.temperatureC - w.current.tempC : 13;
        this.db.addThermalSample("cooldown", rate, Number(deltaT.toFixed(1)), w?.current?.windKmh, w?.current?.directWm2, flowC);
        this.thermalTracker = { kind: desiredKind, startTs: now, startTempC: state.temperatureC };
      }
    }
  }

  getEffectiveThermalRates() {
    const fp = this.config.flatProfile || {};
    const flowC = fp.boilerFlowTempC ?? 58;
    const areaM2 = fp.floorAreaM2 ?? 60;
    const stats = this.db.getThermalStats(flowC);

    // BS EN 442 logarithmic mean water-to-air temperature difference (ΔT_ln)
    // Assumes a mid-range 14°C radiator drop (between 11°C legacy UK and 20°C condensing design) at 20°C room air
    const calcEn442DeltaT = (tFlow) => {
      const tRet = Math.max(24, tFlow - 14);
      const dFlow = Math.max(2, tFlow - 20);
      const dRet = Math.max(1, tRet - 20);
      if (Math.abs(dFlow - dRet) < 0.2) return (dFlow + dRet) / 2;
      return (dFlow - dRet) / Math.log(dFlow / dRet);
    };
    const dtActual = calcEn442DeltaT(flowC);
    const dtRef60 = calcEn442DeltaT(60);
    const flowFactor = Math.pow(Math.max(0.3, dtActual / dtRef60), 1.3);
    const areaFactor = Math.max(0.7, Math.min(1.3, 60 / Math.max(25, areaM2)));
    const priorHeat = (fp.heatUpRateCPerHour ?? 1.8) * flowFactor * areaFactor;
    const priorCool = fp.coolDownRateCPerHour ?? 0.48;

    const heatWeight = Math.min(0.8, stats.heatupSamples / 10);
    const coolWeight = Math.min(0.8, stats.cooldownSamples / 10);

    const heatUpRate = stats.heatupAvgRate
      ? priorHeat * (1 - heatWeight) + stats.heatupAvgRate * heatWeight
      : priorHeat;
    const coolDownRate = stats.cooldownAvgRate
      ? priorCool * (1 - coolWeight) + stats.cooldownAvgRate * coolWeight
      : priorCool;

    // Baseline outdoor ΔT and wind multiplier already baked into learned winter heat-up samples,
    // preventing pre-heat from double-counting cold/wind penalties on learned rates.
    const coolSamples = this.db.getThermalSamplesSince?.(Date.now() - 60 * 86400 * 1000, "cooldown") || [];
    const envDyn = learnEnvelopeDynamics({ thermalSamples: coolSamples, flatProfile: fp });
    const learnedCfg = this.config.energy?.learned || {};
    const learnedDeltaT = stats.heatupAvgDeltaT != null ? Math.max(6, Math.min(22, stats.heatupAvgDeltaT)) : 13;
    const heatupRefDeltaT = Number((13 * (1 - heatWeight) + learnedDeltaT * heatWeight).toFixed(1));
    const effectiveWindSens = learnedCfg.windSensitivity != null
      ? Number(learnedCfg.windSensitivity)
      : (envDyn.windConfidence >= 0.25 && envDyn.learnedWindSensitivity != null
        ? envDyn.learnedWindSensitivity
        : (fp.windLossSensitivity ?? 0.14));
    const learnedWindMult = stats.heatupAvgWindKmh != null
      ? Math.max(1.0, Math.min(1.4, 1 + (Math.max(0, stats.heatupAvgWindKmh) / 10) * effectiveWindSens * 0.65))
      : 1.0;
    const heatupRefWindMult = Number((1.0 * (1 - heatWeight) + learnedWindMult * heatWeight).toFixed(2));

    const estReturnC = Math.round(flowC - 14);
    const condensingStatus =
      estReturnC <= 45 ? "High efficiency (deep condensing)" :
      estReturnC <= 53 ? "Good (condensing)" :
      "Non-condensing (flow temp high)";

    // Smooth Gross (HHV) boiler operating efficiency curve calibrated to Nesta / Salford Energy House (2022)
    // and CIBSE condensing data: ~84% at 70°C flow (56°C return), ~88% at 60°C, ~91% at 58°C, ~92% at 55°C, up to ~94% <=49°C
    const estimatedEfficiencyPct = Math.round(computeBoilerCondensingEfficiency(flowC));
    // Exact space-heating fuel reduction vs 70°C non-condensing baseline (84% HHV): 1 - (84 / eff)
    const estimatedSavingsPct = Math.max(0, Number((((estimatedEfficiencyPct - 84) / estimatedEfficiencyPct) * 100).toFixed(1)));

    const w = this.weather.getData();
    const outC = w?.current?.tempC ?? 8;
    const windMult = w?.exposure?.windHeatLossMultiplier ?? 1.0;
    const effOutC = outC - (windMult - 1) * 6;
    const recommendedFlowC =
      effOutC <= 0 ? 63 :
      effOutC <= 5 ? 60 :
      effOutC <= 10 ? 57 :
      55;

    const boilerSpecs = resolveBoilerSpecs(this.config.energy);
    const rcParams = deriveHomeThermalParams({
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      thermal: {
        heatUpRateCPerHour: heatUpRate,
        coolDownRateCPerHour: coolDownRate,
        heatupRefDeltaT,
        estimatedEfficiencyPct,
        heatupSamples: stats.heatupSamples,
        cooldownSamples: stats.cooldownSamples,
      },
    });

    const adaptiveConfidence = learnedCfg.confidence && learnedCfg.confidence !== "prior"
      ? learnedCfg.confidence
      : (envDyn.settledSamples >= 6 ? "learning" : "prior");

    return {
      heatUpRateCPerHour: Number(heatUpRate.toFixed(2)),
      coolDownRateCPerHour: Number(coolDownRate.toFixed(2)),
      initialCoolRateCPerHr: envDyn.initialCoolRateCPerHr,
      envelopeCoolRateCPerHr: envDyn.envelopeCoolRateCPerHr,
      tauEnvelopeHours: envDyn.tauEnvelopeHours,
      learnedWindSensitivity: learnedCfg.windSensitivity ?? (envDyn.windConfidence >= 0.2 ? envDyn.learnedWindSensitivity : null),
      windConfidence: envDyn.windConfidence,
      cooldownEpisodes: envDyn.episodes,
      settledCooldownSamples: envDyn.settledSamples,
      heatupRefDeltaT,
      heatupRefWindMult,
      floorAreaM2: areaM2,
      boilerFlowTempC: flowC,
      estReturnC,
      condensingStatus,
      estimatedEfficiencyPct,
      estimatedSavingsPct,
      recommendedFlowC,
      derivedHtcWPerK: rcParams.htcWPerK,
      thermalCapKwhPerK: rcParams.thermalCapKwhPerK,
      htcSource: rcParams.htcSource,
      wallConstruction: rcParams.wallConstruction,
      wallLabel: rcParams.wallLabel,
      adaptiveModel: {
        confidence: adaptiveConfidence,
        accuracyPct: learnedCfg.accuracyPct ?? null,
        maeKwhPerSlot: learnedCfg.maeKwhPerSlot ?? null,
        biasPct: learnedCfg.biasPct ?? null,
        evaluatedSlots: Number(learnedCfg.evaluatedSlots || 0),
        calibrationCount: Number(learnedCfg.calibrationCount || 0),
        lastCalibratedAt: learnedCfg.lastCalibratedAt ?? null,
        residualGain: boilerSpecs.residualGain,
        rampMultiplier: boilerSpecs.rampMultiplier,
        rampLearned: learnedCfg.rampMultiplier != null,
        tpiBandwidthC: boilerSpecs.tpiBandwidthC,
        tpiLearned: learnedCfg.tpiBandwidthC != null,
        nonHeatingKwhPerDay: boilerSpecs.nonHeatingBaseKwhPerDay,
        nonHeatingWeekdayKwhPerDay: boilerSpecs.nonHeatingWeekdayKwhPerDay,
        nonHeatingWeekendKwhPerDay: boilerSpecs.nonHeatingWeekendKwhPerDay,
        nonHeatingLearned: learnedCfg.nonHeatingKwhPerDay != null,
        windSensitivity: Number(effectiveWindSens.toFixed(3)),
        windLearned: learnedCfg.windSensitivity != null,
        calibratedHtcWPerK: boilerSpecs.calibratedHtcWPerK,
        boilerOutputKw: boilerSpecs.warmupGasKw,
      },
      boilerSpecs: {
        preset: boilerSpecs.preset,
        label: boilerSpecs.label,
        controlType: boilerSpecs.controlType,
        minChKw: boilerSpecs.minChKw,
        maxChKw: boilerSpecs.maxChKw,
        modulationRatio: boilerSpecs.modulationRatio,
      },
      ...stats,
    };
  }

  // --- Schedule & Decision Engine (Per Room) ---

  getScheduleEvaluation(dateObj = new Date()) {
    const tz = this.config.location?.timezone || "Europe/London";
    const nowLocal = getLocalNow(tz, dateObj);

    // Automatically reset WFH flag when calendar date rolls past midnight
    if (this.config.mode?.wfhToday && this.config.mode?.wfhDate && this.config.mode.wfhDate !== nowLocal.dateStr) {
      this.config = this.db.saveConfig(
        deepMerge(this.config, { mode: { wfhToday: false, wfhDate: null } })
      );
      this.db.logEvent("schedule", "WFH schedule auto-reset at midnight", "");
    }

    // Automatically clear expired Tomorrow Override after its target date passes
    if (this.config.mode?.tomorrowDate && nowLocal.dateStr > this.config.mode.tomorrowDate) {
      this.config = this.db.saveConfig(
        deepMerge(this.config, { mode: { tomorrowSchedule: null, tomorrowDate: null } })
      );
      this.db.logEvent("schedule", "Tomorrow schedule override cleared after date passed", "");
    }

    const tomorrowActive = Boolean(
      this.config.mode?.tomorrowSchedule &&
      this.config.mode?.tomorrowDate === nowLocal.dateStr
    );

    const schedName = this.config.mode?.wfhToday
      ? "wfh"
      : tomorrowActive
        ? this.config.mode.tomorrowSchedule
        : nowLocal.isWeekend
          ? "weekend"
          : "weekday";

    const rawBlocks = this.config.schedules?.[schedName] || this.config.schedules.weekday || [];
    const blocks = [...rawBlocks]
      .filter((b) => b && typeof b.start === "string" && Number.isFinite(Number(b.targetC)))
      .map((b) => ({ ...b, targetC: Number(b.targetC), mins: parseHHMM(b.start) }))
      .sort((a, b) => a.mins - b.mins);

    if (blocks.length === 0) {
      const fallback = { start: "00:00", targetC: this.config.temperatures.dayC, label: "Day", mins: 0 };
      return {
        scheduleName: schedName,
        localTime: `${String(nowLocal.hour).padStart(2, "0")}:${String(nowLocal.minute).padStart(2, "0")}`,
        weekday: nowLocal.weekday,
        currentBlock: fallback,
        nextBlock: fallback,
        minutesUntilNext: 1440,
      };
    }

    // Wrap around to the final block of the previous evening if before the first block of today
    let activeIdx = blocks.length - 1;
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].mins <= nowLocal.minutesOfDay) activeIdx = i;
    }

    const currentBlock = blocks[activeIdx];
    const nextIdx = (activeIdx + 1) % blocks.length;
    const nextBlock = blocks[nextIdx];
    let minutesUntilNext = nextBlock.mins - nowLocal.minutesOfDay;
    if (minutesUntilNext <= 0) minutesUntilNext += 24 * 60;

    return {
      scheduleName: schedName,
      localTime: `${String(nowLocal.hour).padStart(2, "0")}:${String(nowLocal.minute).padStart(2, "0")}`,
      weekday: nowLocal.weekday,
      currentBlock,
      nextBlock,
      minutesUntilNext,
    };
  }

  buildExplainSteps(decision, room, pState) {
    const d = decision.details || {};
    const rc = decision.reasonCode;
    const sched = d.sched;
    const fm = d.followMe;
    const activeMode = this.config.mode?.activeMode || "auto";
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const steps = [];

    steps.push({
      step: "Frost Guard",
      active: rc === "frost_guard",
      impact: rc === "frost_guard" ? `Floor ${frostC.toFixed(1)}°C` : "Standby",
      detail: rc === "frost_guard"
        ? `Indoor temperature dropped to or below ${frostC.toFixed(1)}°C safety floor.`
        : `Safety floor armed at ${frostC.toFixed(1)}°C (overrides Off mode).`,
    });

    steps.push({
      step: "Operating Mode",
      active: activeMode !== "auto",
      impact: activeMode.toUpperCase(),
      detail: activeMode === "auto"
        ? "Following automatic schedule and smart optimisations."
        : `Manual system mode set to ${activeMode.toUpperCase()}.`,
    });

    steps.push({
      step: "Open Window",
      active: rc === "open_window",
      impact: rc === "open_window" ? "Paused (Off)" : "Clear",
      detail: d.openWindow
        ? `Rapid drop (-${d.openWindow.dropC}°C) paused heating.`
        : "No draught or open window detected.",
    });

    steps.push({
      step: "Boost / Manual Hold",
      active: rc === "boost" || rc === "manual_hold",
      impact: rc === "boost" ? `${decision.desiredTargetC.toFixed(1)}°C` : rc === "manual_hold" ? `${decision.desiredTargetC.toFixed(1)}°C` : "None",
      detail: d.boost
        ? `Quick boost active: ${d.boost.label || `${d.boost.targetC}°C`}.`
        : d.manualHold
          ? `Manual hold from ${d.manualHold.source || "user"}.`
          : "No active manual override.",
    });

    steps.push({
      step: "Presence / Pre-Arrival",
      active: rc === "away" || Boolean(d.preArrivalActive),
      impact: rc === "away" ? "Away setback" : d.preArrivalActive ? "Pre-warming" : (pState?.isHome ? "Home" : "Ignored"),
      detail: d.preArrivalActive
        ? "Pre-arrival warm-up overriding Auto-Away."
        : rc === "away"
          ? "No tracked phones on Wi-Fi beyond grace window."
          : pState?.isHome ? "Household detected at home." : "Presence automation disabled or overridden.",
    });

    if (sched?.currentBlock) {
      const offTag = room.offsetC !== 0 ? ` (${room.offsetC > 0 ? "+" : ""}${room.offsetC}°C room offset)` : "";
      steps.push({
        step: "Base Schedule",
        active: rc === "schedule" || rc === "preheat" || rc === "optimal_stop" || rc === "solar_trim" || rc === "coast_in" || rc === "grid_preheat" || rc === "grid_coast",
        impact: `${sched.currentBlock.targetC.toFixed(1)}°C`,
        detail: `${sched.scheduleName.toUpperCase()} · ${sched.currentBlock.label} (${sched.currentBlock.start})${offTag}.`,
      });
    }

    steps.push({
      step: "Pre-Heat / Optimal Stop",
      active: rc === "preheat" || rc === "optimal_stop",
      impact: rc === "preheat" ? `${d.preheatInfo?.nextTargetC?.toFixed?.(1) ?? decision.desiredTargetC.toFixed(1)}°C` : rc === "optimal_stop" ? "Coasting" : "Idle",
      detail: rc === "preheat" && d.preheatInfo
        ? `Warming ${d.preheatInfo.requiredLeadMin}m ahead for ${d.preheatInfo.nextStart} (${d.preheatInfo.weatherSource} ${d.preheatInfo.forecastTempC}°C).`
        : rc === "optimal_stop"
          ? "Coasting early into upcoming lower setback."
          : d.preheatInfo
            ? `Next block ${d.preheatInfo.nextStart} needs ~${d.preheatInfo.requiredLeadMin}m lead.`
            : "No transition trigger active right now.",
    });

    steps.push({
      step: "West Solar Trim",
      active: Boolean(d.solarTrimmed),
      impact: d.solarTrimmed ? "Trimmed" : "None",
      detail: d.solarTrimmed ? "Afternoon direct solar gain trimmed target to prevent overheating." : "No solar trim applied.",
    });

    steps.push({
      step: "Grid / ToU Shift",
      active: Boolean(d.gridShift && d.gridShift.deltaC !== 0),
      impact: d.gridShift?.deltaC ? `${d.gridShift.deltaC > 0 ? "+" : ""}${d.gridShift.deltaC}°C` : "Neutral",
      detail: d.gridShift?.reason || "Grid carbon / tariff shifting inactive or neutral.",
    });

    steps.push({
      step: "Coast-In Anti-Overshoot",
      active: Boolean(d.coastInActive),
      impact: d.coastInActive ? "-0.5°C" : "Idle",
      detail: d.coastInActive ? "Rising briskly near target; trimming early to damp thermal inertia." : "Not approaching target rapidly.",
    });

    steps.push({
      step: "Follow-Me Sensor",
      active: Boolean(fm?.active && fm.compensationC !== 0),
      impact: fm?.active && fm.compensationC ? `${fm.compensationC > 0 ? "+" : ""}${fm.compensationC.toFixed(1)}°C` : "Off",
      detail: fm?.active
        ? `Steering toward ${(fm.activeSensors || []).map((s) => s.name).join(" + ")} (${fm.controlTempC?.toFixed?.(1)}°C).`
        : "Using primary thermostat sensor directly.",
    });

    return steps;
  }

  computeDecision(nodeId = null, nowOverride = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const room = this.getRoomConfig(id);
    const pState = this.presence.getState();
    const dec = this._computeDecisionCore(id, nowOverride, room, pState);
    dec.details = {
      ...(dec.details || {}),
      explainSteps: this.buildExplainSteps(dec, room, pState),
    };
    return dec;
  }

  _computeDecisionCore(id, nowOverride, room, pState) {
    const now = nowOverride ?? Date.now();
    const dateObj = new Date(now);
    const mState = this.getRoomState(id);
    const ov = this.getRoomOverrides(id);
    const wData = this.weather.getData();
    const thermal = this.getEffectiveThermalRates();
    const sched = this.getScheduleEvaluation(dateObj);
    const followMe = this.getFollowMeCompensation(id, dateObj);

    let runtimeChanged = false;
    if (this.preArrival && now >= this.preArrival.expiresAt) {
      this.preArrival = null;
      runtimeChanged = true;
      this.db.logEvent("presence", "Pre-arrival window expired", "No phone joined Wi-Fi: returning to Away control");
    }
    if (ov.openWindow && now >= ov.openWindow.expiresAt) {
      ov.openWindow = null;
      this.openWindowClearedAt.set(id, now);
      runtimeChanged = true;
      this.db.logEvent("window", `${room.name}: Open window pause ended`, "Resuming normal heating control");
    }
    if (ov.boost && now >= ov.boost.expiresAt) {
      ov.boost = null;
      runtimeChanged = true;
      this.db.logEvent("boost", `${room.name}: Boost timer finished`, "Returning to automatic control");
    }
    if (ov.manualHold && now >= ov.manualHold.expiresAt) {
      ov.manualHold = null;
      runtimeChanged = true;
      this.db.logEvent("auto", `${room.name}: Manual hold expired`, "Returning to automatic control");
    }
    if (runtimeChanged) this.persistRuntime();

    // 0. Safety Frost Guard (always active, even in System Off / Open Window / Away / Holiday)
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    if (mState.temperatureC != null) {
      if (mState.temperatureC <= frostC) {
        if (!this.frostGuardActive.get(id)) {
          this.frostGuardActive.set(id, true);
          this.db.logEvent("alert", `${room.name}: Frost guard activated`, `Indoor temp ${mState.temperatureC.toFixed(1)}°C <= ${frostC.toFixed(1)}°C floor`);
        }
      } else if (this.frostGuardActive.get(id) && mState.temperatureC >= frostC + 0.5) {
        this.frostGuardActive.delete(id);
        this.db.logEvent("alert", `${room.name}: Frost guard cleared`, `Indoor temp recovered to ${mState.temperatureC.toFixed(1)}°C`);
      }
    }
    if (this.frostGuardActive.get(id)) {
      return {
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: frostC,
        reasonCode: "frost_guard",
        reasonText: `Frost protection active (${frostC.toFixed(1)}°C floor)`,
        details: { sched, thermal, followMe, frostMinC: frostC },
        evaluatedAt: now,
      };
    }

    // 1. System Off
    if (this.config.mode?.activeMode === "off") {
      this.preheatLatch.delete(id);
      this.coastInLatch.delete(id);
      return {
        nodeId: id,
        desiredMode: "off",
        desiredTargetC: frostC,
        reasonCode: "system_off",
        reasonText: "Heating turned Off",
        details: { sched, thermal, followMe },
        evaluatedAt: now,
      };
    }

    // 2. Open Window Pause
    if (ov.openWindow) {
      this.preheatLatch.delete(id);
      this.coastInLatch.delete(id);
      const remMin = Math.max(1, Math.ceil((ov.openWindow.expiresAt - now) / 60000));
      return {
        nodeId: id,
        desiredMode: "off",
        desiredTargetC: mState.targetC ?? this.config.temperatures.awayC,
        reasonCode: "open_window",
        reasonText: `Open window pause (-${ov.openWindow.dropC}°C drop) · ${remMin}m left`,
        details: { openWindow: ov.openWindow, sched, thermal, followMe },
        evaluatedAt: now,
      };
    }

    // 3. Boost
    if (ov.boost) {
      this.preheatLatch.delete(id);
      this.coastInLatch.delete(id);
      const remMin = Math.max(1, Math.ceil((ov.boost.expiresAt - now) / 60000));
      return {
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: ov.boost.targetC,
        reasonCode: "boost",
        reasonText: `Boost active (${ov.boost.targetC.toFixed(1)}°C) · ${remMin}m left`,
        details: { boost: ov.boost, sched, thermal, followMe },
        evaluatedAt: now,
      };
    }

    // 4. Manual Hold
    if (ov.manualHold) {
      this.preheatLatch.delete(id);
      this.coastInLatch.delete(id);
      const remMin = Math.max(1, Math.ceil((ov.manualHold.expiresAt - now) / 60000));
      return {
        nodeId: id,
        desiredMode: ov.manualHold.mode || "heat",
        desiredTargetC: ov.manualHold.targetC ?? this.config.temperatures.dayC,
        reasonCode: "manual_hold",
        reasonText: `Manual hold (${ov.manualHold.source}) · ${remMin}m left`,
        details: { manualHold: ov.manualHold, sched, thermal, followMe },
        evaluatedAt: now,
      };
    }

    const exposure = wData?.exposure;
    const outdoorC = wData?.current?.tempC ?? 10;
    const indoorC = followMe.controlTempC ?? mState.temperatureC ?? this.config.temperatures.dayC;

    // 4b. Opt-in Summer TRV Valve Anti-Seize Exercise (3-minute stroke after N idle days)
    const activeValveEx = this.valveExercise.get(id);
    if (activeValveEx && now >= activeValveEx.expiresAt) {
      this.valveExercise.delete(id);
    } else if (activeValveEx && now < activeValveEx.expiresAt) {
      const remMin = Math.max(1, Math.ceil((activeValveEx.expiresAt - now) / 60000));
      return {
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: activeValveEx.targetC,
        reasonCode: "valve_exercise",
        reasonText: `TRV anti-seize valve exercise (${remMin}m left)`,
        details: { sched, thermal, followMe, valveExercise: activeValveEx },
        evaluatedAt: now,
      };
    } else if (this.config.maintenance?.enabled !== false && this.config.maintenance?.valveExerciseEnabled) {
      const maint = this.getMaintenanceStatus(now);
      if (maint.valveExerciseDue) {
        const exTargetC = Math.min(28, Math.max(24, roundHalf(indoorC + 3)));
        const ex = { startedAt: now, expiresAt: now + 3 * 60 * 1000, targetC: exTargetC };
        for (const rId of this.getRoomIds()) {
          this.valveExercise.set(rId, ex);
        }
        this.config = this.db.saveConfig(deepMerge(this.config, { maintenance: { lastValveExerciseAt: now } }));
        this.db.logEvent(
          "maintenance",
          "Summer TRV anti-seize valve exercise started",
          `Exercising radiator valves for 3 min after ${maint.daysSinceLastHeating}d idle`
        );
        return {
          nodeId: id,
          desiredMode: "heat",
          desiredTargetC: exTargetC,
          reasonCode: "valve_exercise",
          reasonText: "TRV anti-seize valve exercise (3m left)",
          details: { sched, thermal, followMe, valveExercise: ex },
          evaluatedAt: now,
        };
      }
    }

    // 5. Holiday (with automatic dated return pre-heating)
    if (this.config.mode?.activeMode === "holiday") {
      const retRaw = this.config.mode?.holidayReturnAt;
      const retMs = retRaw ? Date.parse(String(retRaw)) : NaN;
      if (Number.isFinite(retMs)) {
        if (now >= retMs) {
          this.config = this.db.saveConfig(
            deepMerge(this.config, { mode: { activeMode: "auto", holidayReturnAt: null } })
          );
          this.db.logEvent("mode", "Holiday ended: resumed Auto schedule", "Welcome home");
        } else {
          const minsUntilReturn = Math.ceil((retMs - now) / 60000);
          const returnTargetC = Math.max(8, Math.min(26, roundHalf(this.config.temperatures.dayC + room.offsetC)));
          const neededRiseC = Math.max(0, returnTargetC - indoorC);
          const holWeather = computeForecastWindowWeather(wData, this.config.flatProfile, {
            minutesUntilTarget: minsUntilReturn,
            windowMinutes: 180,
          });
          const deltaT = Math.max(4, returnTargetC - holWeather.tempC);
          const refDeltaT = Math.max(6, thermal.heatupRefDeltaT ?? 13);
          const refWindMult = Math.max(1.0, thermal.heatupRefWindMult ?? 1.0);
          const coldPenalty = Math.max(0.75, Math.min(1.45, deltaT / refDeltaT));
          const windMult = holWeather.windHeatLossMultiplier;
          const relWindPenalty = Math.max(0.85, Math.min(1.35, Math.sqrt(windMult / refWindMult)));
          const effRate = Math.max(0.45, thermal.heatUpRateCPerHour / (coldPenalty * relWindPenalty));
          const requiredLeadMin = Math.min(240, Math.ceil((neededRiseC / effRate) * 60 + 10));

          if (neededRiseC > 0.2 && minsUntilReturn <= requiredLeadMin) {
            let holTargetC = returnTargetC;
            let holReasonText = `Holiday return pre-heating to ${returnTargetC.toFixed(1)}°C (arriving in ${minsUntilReturn}m · ${holWeather.source === "forecast" ? "forecast" : "out"} ${holWeather.tempC.toFixed(1)}°C)`;
            if (followMe.active && followMe.compensationC !== 0) {
              holTargetC = Math.max(frostC, Math.min(26, roundHalf(holTargetC + followMe.compensationC)));
              const names = followMe.activeSensors.map((s) => s.name).join(" + ");
              holReasonText += ` · Follow-Me (${names}: ${followMe.controlTempC.toFixed(1)}°C)`;
            }
            return {
              nodeId: id,
              desiredMode: "heat",
              desiredTargetC: holTargetC,
              reasonCode: "holiday_preheat",
              reasonText: holReasonText,
              details: { sched, thermal, holidayReturnAt: retRaw, requiredLeadMin, forecastWeather: holWeather, followMe },
              evaluatedAt: now,
            };
          }
          this.preheatLatch.delete(id);
          this.coastInLatch.delete(id);
          return {
            nodeId: id,
            desiredMode: "heat",
            desiredTargetC: Math.max(frostC, this.config.temperatures.holidayC),
            reasonCode: "holiday",
            reasonText: `Holiday frost-guard (${Math.max(frostC, this.config.temperatures.holidayC)}°C) · return pre-heat scheduled`,
            details: { sched, thermal, holidayReturnAt: retRaw, requiredLeadMin, followMe },
            evaluatedAt: now,
          };
        }
      } else {
        this.preheatLatch.delete(id);
        this.coastInLatch.delete(id);
        return {
          nodeId: id,
          desiredMode: "heat",
          desiredTargetC: Math.max(frostC, this.config.temperatures.holidayC),
          reasonCode: "holiday",
          reasonText: `Holiday frost-guard mode (${Math.max(frostC, this.config.temperatures.holidayC)}°C)`,
          details: { sched, thermal, followMe },
          evaluatedAt: now,
        };
      }
    }

    // 6. Presence Away (overridden gracefully by Pre-Arrival GPS warm-up)
    const preArrivalActive = Boolean(this.preArrival && now < this.preArrival.expiresAt);
    if (this.config.presence?.enabled && !pState.isHome && !preArrivalActive) {
      this.preheatLatch.delete(id);
      this.coastInLatch.delete(id);
      const awayT = Math.max(frostC, this.config.temperatures.awayC);
      return {
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: awayT,
        reasonCode: "away",
        reasonText: `Auto-Away (no phones on Wi-Fi) · ${awayT}°C`,
        details: { sched, thermal, followMe },
        evaluatedAt: now,
      };
    }

    // 7. Eco Mode (with room offset and Follow-Me compensation)
    if (this.config.mode?.activeMode === "eco") {
      this.preheatLatch.delete(id);
      this.coastInLatch.delete(id);
      let ecoT = Math.max(frostC, Math.min(26, roundHalf(this.config.temperatures.ecoC + room.offsetC)));
      let ecoText = `Eco mode active (${ecoT.toFixed(1)}°C)`;
      if (followMe.active && followMe.compensationC !== 0) {
        ecoT = Math.max(frostC, Math.min(26, roundHalf(ecoT + followMe.compensationC)));
        const names = followMe.activeSensors.map((s) => s.name).join(" + ");
        ecoText += ` · Follow-Me (${names}: ${followMe.controlTempC.toFixed(1)}°C)`;
      }
      return {
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: ecoT,
        reasonCode: "eco",
        reasonText: ecoText,
        details: { sched, thermal, followMe },
        evaluatedAt: now,
      };
    }

    // 8. Auto Schedule + Pre-Arrival + Adaptive Pre-Heating + Solar Trim + Grid Shift + Coast-In + Follow-Me
    let targetC = Math.max(frostC, Math.min(26, roundHalf(sched.currentBlock.targetC + room.offsetC)));
    const nextBlockTargetC = Math.max(frostC, Math.min(26, roundHalf(sched.nextBlock.targetC + room.offsetC)));
    let reasonCode = preArrivalActive ? "pre_arrival" : "schedule";
    const offTag = room.offsetC !== 0 ? ` (${room.offsetC > 0 ? "+" : ""}${room.offsetC}° room offset)` : "";
    let reasonText = preArrivalActive
      ? `Pre-arrival warm-up (${this.preArrival.person}) · heating to ${targetC.toFixed(1)}°C`
      : `${sched.scheduleName.toUpperCase()} schedule · ${sched.currentBlock.label} (${targetC.toFixed(1)}°C)${offTag}`;

    const weatherCompOn = this.config.flatProfile?.weatherCompEnabled !== false;

    // Clear pre-heat latch once we reach the target schedule block
    const existingPreLatch = this.preheatLatch.get(id);
    if (existingPreLatch && sched.currentBlock.start === existingPreLatch.nextStart) {
      this.preheatLatch.delete(id);
    }

    let preheatInfo = null;
    if (weatherCompOn && nextBlockTargetC > targetC + 0.4) {
      const maxLead = this.config.flatProfile?.maxPreheatMinutes ?? 90;
      const fcWeather = computeForecastWindowWeather(wData, this.getEffectiveFlatProfile(), {
        minutesUntilTarget: sched.minutesUntilNext,
        windowMinutes: maxLead,
      });
      const deltaT = Math.max(4, nextBlockTargetC - fcWeather.tempC);
      const refDeltaT = Math.max(6, thermal.heatupRefDeltaT ?? 13);
      const refWindMult = Math.max(1.0, thermal.heatupRefWindMult ?? 1.0);
      const coldPenalty = Math.max(0.75, Math.min(1.45, deltaT / refDeltaT));
      const windMult = fcWeather.windHeatLossMultiplier;
      const relWindPenalty = Math.max(0.85, Math.min(1.35, Math.sqrt(windMult / refWindMult)));
      const effectiveRate = Math.max(0.45, thermal.heatUpRateCPerHour / (coldPenalty * relWindPenalty));
      const neededRiseC = Math.max(0, nextBlockTargetC - indoorC);
      const requiredLeadMin = Math.min(maxLead, Math.ceil((neededRiseC / effectiveRate) * 60 + 8));

      const latchedMatch = Boolean(
        existingPreLatch &&
        existingPreLatch.nextStart === sched.nextBlock.start &&
        Math.abs(existingPreLatch.nextTargetC - nextBlockTargetC) < 0.05 &&
        sched.minutesUntilNext <= maxLead &&
        indoorC < nextBlockTargetC + 0.2
      );

      if (neededRiseC > 0.2 || latchedMatch) {
        preheatInfo = {
          nextTargetC: nextBlockTargetC,
          nextLabel: sched.nextBlock.label,
          nextStart: sched.nextBlock.start,
          minutesUntilNext: sched.minutesUntilNext,
          requiredLeadMin,
          effectiveRateCPerHr: Number(effectiveRate.toFixed(2)),
          forecastTempC: fcWeather.tempC,
          forecastWindMult: windMult,
          weatherSource: fcWeather.source,
          hoursUsed: fcWeather.hoursUsed,
          latched: latchedMatch,
        };

        if (latchedMatch || sched.minutesUntilNext <= requiredLeadMin) {
          this.preheatLatch.set(id, {
            nextStart: sched.nextBlock.start,
            nextTargetC: nextBlockTargetC,
            latchedAt: existingPreLatch?.latchedAt || now,
          });
          targetC = nextBlockTargetC;
          reasonCode = "preheat";
          const wTag = fcWeather.source === "forecast" ? "forecast" : "out";
          reasonText = `Adaptive pre-heating to ${targetC.toFixed(1)}°C for ${sched.nextBlock.start} (${wTag} ${fcWeather.tempC.toFixed(1)}°C, wind ×${windMult})`;
        }
      }
    } else if (existingPreLatch && existingPreLatch.nextStart !== sched.nextBlock.start) {
      this.preheatLatch.delete(id);
    }

    // Optimal Stop: coast gently into a downward setback (e.g. Night) before the scheduled transition
    if (
      this.config.flatProfile?.optimalStopEnabled !== false &&
      reasonCode === "schedule" &&
      nextBlockTargetC < targetC - 0.9
    ) {
      const deltaT = Math.max(4, indoorC - outdoorC);
      const windMult = exposure?.windHeatLossMultiplier ?? 1.0;
      const baseCoolRate = thermal.initialCoolRateCPerHr ?? thermal.coolDownRateCPerHour;
      const effCoolRate = Math.max(
        0.15,
        baseCoolRate * Math.max(0.5, Math.min(2.0, deltaT / 13)) * Math.sqrt(windMult)
      );
      const maxOptMin = Math.max(5, Math.min(90, Number(this.config.flatProfile?.maxOptimalStopMinutes ?? 30)));
      const leadMin = Math.min(maxOptMin, Math.max(5, Math.floor((0.4 / effCoolRate) * 60)));
      if (sched.minutesUntilNext <= leadMin && indoorC >= targetC - 0.35) {
        targetC = Math.max(frostC, nextBlockTargetC);
        reasonCode = "optimal_stop";
        reasonText = `Optimal stop: coasting into ${sched.nextBlock.label} (${sched.minutesUntilNext}m early)`;
      }
    }

    let solarTrimmed = false;
    if (
      weatherCompOn &&
      reasonCode === "schedule" &&
      exposure?.solarGainActive &&
      indoorC >= targetC - 0.6 &&
      targetC >= 19.0
    ) {
      const trim = this.config.flatProfile?.westSolarTrimC ?? 0.5;
      targetC = roundHalf(targetC - trim);
      solarTrimmed = true;
      reasonCode = "solar_trim";
      reasonText = `West-wall solar gain (${exposure.currentDirectWm2} W/m²) · trimmed -${trim}°C to avoid overshoot`;
    }

    // Optional Dynamic UK Grid Carbon / Octopus Agile-Cosy thermal-mass shift
    let gridShift = { deltaC: 0, state: "disabled", reason: "" };
    if (reasonCode === "schedule" && targetC >= 18.5) {
      const tz = this.config.location?.timezone || "Europe/London";
      const localHour = getLocalNow(tz, dateObj).hour;
      gridShift = computeGridShift({
        gridData: this.grid?.getData?.() || null,
        gridCfg: this.config.gridOpt,
        energyTariff: this.energy?.getActiveUnitRatePence?.() || null,
        localHour,
      });
      if (gridShift.deltaC !== 0) {
        targetC = Math.max(15.0, Math.min(25.0, roundHalf(targetC + gridShift.deltaC)));
        reasonCode = gridShift.state === "preheat" ? "grid_preheat" : "grid_coast";
        reasonText = gridShift.reason;
      }
    }

    // Thermal-inertia Anti-Overshoot (Coast-In) with hysteresis latch
    let coastInActive = false;
    if (
      this.config.flatProfile?.antiOvershootEnabled !== false &&
      (reasonCode === "schedule" || reasonCode === "preheat") &&
      mState.mode === "heat" &&
      targetC >= 18.0
    ) {
      const learnedCoast = thermal.overshootSamples >= 3 && thermal.overshootAvgC
        ? Math.max(0.2, Math.min(0.6, thermal.overshootAvgC * 0.8))
        : (this.config.flatProfile?.coastMarginC ?? 0.3);
      const riseRate = this.getRecentRiseRateCPerHr(id, now);
      const gap = targetC - indoorC;
      const latch = this.coastInLatch.get(id);
      const latchActive = Boolean(
        latch &&
        Math.abs(latch.targetC - targetC) < 0.05 &&
        now - latch.engagedAt <= 12 * 60 * 1000 &&
        indoorC < targetC &&
        gap <= learnedCoast + 0.2 &&
        riseRate >= 0.2
      );
      const shouldEngage = riseRate >= 0.8 && gap >= 0.05 && gap <= learnedCoast;

      if (shouldEngage || latchActive) {
        if (!latchActive) {
          this.coastInLatch.set(id, { targetC, engagedAt: now });
        }
        targetC = roundHalf(targetC - 0.5);
        coastInActive = true;
        reasonCode = "coast_in";
        reasonText = `Thermal-inertia coast-in (-0.5°C, rising +${riseRate}°C/h) to prevent overshoot`;
      } else if (latch) {
        this.coastInLatch.delete(id);
      }
    } else {
      this.coastInLatch.delete(id);
    }

    // Follow-Me Active Sensor Compensation (bounded ±3.0°C for master boiler thermostat)
    if (followMe.active && followMe.compensationC !== 0) {
      targetC = Math.max(8.0, Math.min(26.0, roundHalf(targetC + followMe.compensationC)));
      const names = followMe.activeSensors.map((s) => s.name).join(" + ");
      reasonText += ` · Follow-Me (${names}: ${followMe.controlTempC.toFixed(1)}°C)`;
    }

    return {
      nodeId: id,
      desiredMode: "heat",
      desiredTargetC: roundHalf(targetC),
      reasonCode,
      reasonText,
      details: { sched, thermal, preheatInfo, solarTrimmed, gridShift, coastInActive, followMe, preArrivalActive },
      evaluatedAt: now,
    };
  }

  async _runEvaluateAndApply(trigger = "tick") {
    const ids = this.getRoomIds();
    const primaryId = this.getPrimaryNodeId();
    let primaryDecision = null;

    for (const id of ids) {
      const decision = this.computeDecision(id);
      this.roomDecisions.set(id, decision);
      if (id === primaryId) {
        this.lastDecision = decision;
        primaryDecision = decision;
      }

      const mState = this.getRoomState(id);
      if (!mState.connected || !mState.available) continue;
      const room = this.getRoomConfig(id);
      const prefix = ids.length > 1 ? `${room.name}: ` : "";

      try {
        if (mState.mode !== decision.desiredMode) {
          const res = await this.matter.setSystemMode(decision.desiredMode, { nodeId: id, source: `auto:${trigger}` });
          if (!res?.skipped) {
            this.db.logEvent("action", `${prefix}Thermostat mode → ${decision.desiredMode.toUpperCase()}`, decision.reasonText);
          }
        }

        if (
          decision.desiredMode === "heat" &&
          (mState.targetC == null || Math.abs(mState.targetC - decision.desiredTargetC) >= 0.1)
        ) {
          const res = await this.matter.setTargetTemperature(decision.desiredTargetC, { nodeId: id, source: `auto:${trigger}` });
          if (!res?.skipped) {
            this.db.logEvent("action", `${prefix}Target → ${decision.desiredTargetC.toFixed(1)}°C`, decision.reasonText);
          }
        }
      } catch (err) {
        this.db.logEvent("error", `${prefix}Matter command failed`, err.message);
      }
    }

    this.evaluateWatchdogs();
    this.emit("update");
    return primaryDecision || this.lastDecision;
  }

  evaluateAndApply(trigger = "tick") {
    const run = () => this._runEvaluateAndApply(trigger);
    const next = this.evalChain.then(run, run);
    this.evalChain = next.catch(() => {});
    return next;
  }

  // --- Boiler Fault Watchdog, Offline/Battery Monitor, Air Health & Weekly Digest ---

  evaluateWatchdogs(now = Date.now()) {
    const wdCfg = this.config.watchdog || {};
    const wdEnabled = wdCfg.enabled !== false;
    const checkMin = Math.max(10, Number(wdCfg.heatingCheckMinutes ?? 45));
    const minRiseC = Math.max(0.05, Number(wdCfg.minExpectedRiseC ?? 0.15));
    const offlineMin = Math.max(5, Number(wdCfg.offlineAlertMinutes ?? 15));

    const wData = this.weather.getData();
    const outdoorC = wData?.current?.tempC ?? null;
    const isTopFloor = Boolean(this.config.flatProfile?.isTopFloor);

    const matterNodes = typeof this.matter.getAllNodes === "function"
      ? this.matter.getAllNodes()
      : [{ ...this.getRoomState(this.getPrimaryNodeId()), nodeId: this.getPrimaryNodeId() }];

    if (wdEnabled) {
      for (const mState of matterNodes) {
        const id = mState.nodeId;
        const room = this.getRoomConfig(id);
        const ov = this.getRoomOverrides(id);

        // 1. Thermostat offline watchdog
        if (!mState.available) {
          if (!this.offlineSince.has(id)) {
            this.offlineSince.set(id, { sinceTs: now, alerted: false });
          } else {
            const entry = this.offlineSince.get(id);
            const downMin = (now - entry.sinceTs) / 60000;
            if (!entry.alerted && downMin >= offlineMin) {
              entry.alerted = true;
              const msg = `${room.name} has been unreachable over Matter/Thread for ${Math.round(downMin)} minutes.`;
              this.db.logEvent("alert", `${room.name}: Thermostat offline`, msg);
              this.notifications?.notify({
                eventType: "thermostatOffline",
                title: `Thermostat Offline (${room.name})`,
                message: msg,
                severity: "warning",
                dedupeKey: `offline:${id}`,
                cooldownMinutes: 180,
              });
            }
          }
          // Do not false-trigger boiler fault while sensor is unreachable
          this.heatingWatch.delete(id);
          continue;
        } else if (this.offlineSince.has(id)) {
          const prev = this.offlineSince.get(id);
          this.offlineSince.delete(id);
          if (prev.alerted) {
            this.db.logEvent("alert", `${room.name}: Thermostat back online`, "Matter/Thread connectivity restored.");
            this.notifications?.notify({
              eventType: "thermostatOffline",
              title: `Thermostat Restored (${room.name})`,
              message: `${room.name} is back online over Matter/Thread.`,
              severity: "info",
              dedupeKey: `online:${id}`,
              cooldownMinutes: 30,
            });
          }
        }

        // 2. Low battery alert (Matter attribute 0/47/14)
        if (mState.batteryLevel === "warning" || mState.batteryLevel === "critical") {
          const sev = mState.batteryLevel === "critical" ? "critical" : "warning";
          this.notifications?.notify({
            eventType: "thermostatOffline",
            title: `Low Thermostat Battery (${room.name})`,
            message: `${room.name} battery status is ${mState.batteryLevel}. Replace batteries soon to avoid losing heating control.`,
            severity: sev,
            dedupeKey: `battery:${id}:${mState.batteryLevel}`,
            cooldownMinutes: 720,
          });
        }

        // 3. Boiler Fault Watchdog (tracks Follow-Me control sensor for primary zone when active)
        const primaryId = this.getPrimaryNodeId();
        const followMe = id === primaryId ? this.getFollowMeCompensation(id, new Date(now)) : null;
        const effectiveTempC = followMe?.active && Number.isFinite(followMe.controlTempC)
          ? followMe.controlTempC
          : mState.temperatureC;

        const callingForHeat =
          mState.mode === "heat" &&
          effectiveTempC != null &&
          mState.targetC != null &&
          mState.targetC - effectiveTempC >= 0.8 &&
          !ov.openWindow;

        if (!callingForHeat) {
          const prev = this.heatingWatch.get(id);
          if (prev?.faultActive) {
            this.db.logEvent("alert", `${room.name}: Boiler watchdog cleared`, "Heating demand ended or target reached.");
          }
          this.heatingWatch.delete(id);
        } else {
          const existing = this.heatingWatch.get(id);
          if (!existing) {
            this.heatingWatch.set(id, {
              startTs: now,
              startTempC: effectiveTempC,
              faultActive: false,
              alertedAt: null,
            });
          } else {
            const riseC = Number((effectiveTempC - existing.startTempC).toFixed(2));
            const elapsedMin = (now - existing.startTs) / 60000;
            if (riseC >= minRiseC) {
              if (existing.faultActive) {
                this.db.logEvent("alert", `${room.name}: Boiler heating recovered`, `Room temperature rose +${riseC.toFixed(2)}°C.`);
              }
              this.heatingWatch.set(id, {
                startTs: now,
                startTempC: effectiveTempC,
                faultActive: false,
                alertedAt: null,
              });
            } else if (elapsedMin >= checkMin && !existing.faultActive) {
              existing.faultActive = true;
              existing.alertedAt = now;
              const msg = `Calling for heat (${effectiveTempC.toFixed(1)}°C toward ${mState.targetC.toFixed(1)}°C) for ${Math.round(elapsedMin)}m with only ${riseC >= 0 ? "+" : ""}${riseC.toFixed(2)}°C change. Check boiler pressure, pilot, or power.`;
              this.db.logEvent("alert", `${room.name}: Boiler fault suspected`, msg);
              this.notifications?.notify({
                eventType: "boilerFault",
                title: `Boiler Fault Watchdog (${room.name})`,
                message: msg,
                severity: "critical",
                dedupeKey: `boiler_fault:${id}`,
                cooldownMinutes: 120,
              });
            }
          }
        }
      }
    } else {
      this.heatingWatch.clear();
      this.offlineSince.clear();
    }

    // 4. Primary room Dew-Point / Condensation Risk notification
    const primaryState = this.getRoomState(this.getPrimaryNodeId());
    const airHealth = computeAirHealth({
      indoorC: primaryState.temperatureC,
      humidityPct: primaryState.humidityPct,
      outdoorC,
      outdoorHumidityPct: wData?.current?.humidityPct ?? null,
      isTopFloor,
      wallConstruction: this.config.flatProfile?.wallConstruction || "insulated",
    });
    if (airHealth?.riskLevel === "high") {
      this.notifications?.notify({
        eventType: "condensationRisk",
        title: "High Condensation / Mould Risk",
        message: `Indoor humidity ${Math.round(primaryState.humidityPct)}%, dew point ${airHealth.dewPointC}°C, cold wall ~${airHealth.estWallTempC}°C (${airHealth.wallRhPct}% surface RH). ${airHealth.advice}`,
        severity: "warning",
        dedupeKey: "condensation_risk",
        cooldownMinutes: 360,
      });
    }

    // 5. Sunday Evening Weekly Digest (19:00-20:59 local time, once per Sunday)
    if (this.notifications && this.notifications.isEventEnabled("weeklyDigest")) {
      const tz = this.config.location?.timezone || "Europe/London";
      const local = getLocalNow(tz, new Date(now));
      if (local.weekday === "Sun" && local.hour >= 19 && local.hour < 21 && this.lastDigestWeek !== local.dateStr) {
        const energy7d = this.getEnergySummary(168, this.getPrimaryNodeId());
        const sum7d = this.db.getDailySummary(now - 7 * 24 * 3600 * 1000, this.getPrimaryNodeId());
        const hrs = (sum7d.heatingMinutes / 60).toFixed(1);
        const cur = energy7d.currency;
        const msg = `Last 7 days: ${hrs}h heating (~${energy7d.estKwh} kWh, est. ${cur}${energy7d.estCost.toFixed(2)}). Estimated savings: ${cur}${energy7d.totalSavedGbp.toFixed(2)} (${cur}${energy7d.condensingSavedGbp.toFixed(2)} condensing + ${cur}${energy7d.automationSavedGbp.toFixed(2)} Away/Window). Comfort score: ${sum7d.comfortScore ?? "--"}/100.`;
        this.lastDigestWeek = local.dateStr;
        this.persistRuntime();
        this.notifications.notify({
          eventType: "weeklyDigest",
          title: "Unbound Heat Weekly Digest",
          message: msg,
          severity: "info",
          dedupeKey: `weekly_digest:${local.dateStr}`,
          cooldownMinutes: 1440,
        });
      }
    }

    // 6. Annual Boiler Service & Runtime Radiator-Bleed / Pressure Check Reminder (30-day cooldown)
    const maint = this.getMaintenanceStatus(now);
    if (maint.enabled && (maint.serviceDue || maint.bleedCheckDue)) {
      this.notifications?.notify({
        eventType: "maintenance",
        title: maint.serviceDue ? "Boiler Service Reminder" : "Radiator & Boiler Pressure Check",
        message: maint.summary,
        severity: maint.serviceOverdue ? "warning" : "info",
        dedupeKey: maint.serviceDue ? `service:${maint.nextServiceDate}` : `bleed:${maint.bleedIntervalHours}`,
        cooldownMinutes: 30 * 24 * 60,
      });
    }
  }

  getWatchdogStatus(now = Date.now()) {
    const boilerFaults = [];
    for (const [id, w] of this.heatingWatch.entries()) {
      if (!w.faultActive) continue;
      const room = this.getRoomConfig(id);
      const st = this.getRoomState(id);
      const riseC = st.temperatureC != null ? Number((st.temperatureC - w.startTempC).toFixed(2)) : 0;
      boilerFaults.push({
        nodeId: id,
        roomName: room.name,
        elapsedMinutes: Math.round((now - w.startTs) / 60000),
        startTempC: w.startTempC,
        currentTempC: st.temperatureC,
        targetC: st.targetC,
        riseC,
        alertedAt: w.alertedAt,
      });
    }

    const offlineNodes = [];
    for (const [id, entry] of this.offlineSince.entries()) {
      if (!entry.alerted) continue;
      const room = this.getRoomConfig(id);
      offlineNodes.push({
        nodeId: id,
        roomName: room.name,
        offlineMinutes: Math.round((now - entry.sinceTs) / 60000),
        sinceTs: entry.sinceTs,
      });
    }

    const lowBatteryNodes = [];
    const nodes = typeof this.matter.getAllNodes === "function" ? this.matter.getAllNodes() : [];
    for (const n of nodes) {
      if (n.batteryLevel === "warning" || n.batteryLevel === "critical") {
        lowBatteryNodes.push({
          nodeId: n.nodeId,
          roomName: this.getRoomConfig(n.nodeId).name,
          batteryLevel: n.batteryLevel,
        });
      }
    }

    return {
      enabled: this.config.watchdog?.enabled !== false,
      hasActiveAlert: boilerFaults.length > 0 || offlineNodes.length > 0 || lowBatteryNodes.length > 0 || !this.dbIntegrity.ok,
      boilerFaults,
      offlineNodes,
      lowBatteryNodes,
      dbIntegrity: this.dbIntegrity,
    };
  }

  getEnergySummary(hours = 24, nodeId = null, precomputed = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const sinceMs = Date.now() - hours * 3600 * 1000;
    const summary = precomputed?.summary || this.db.getDailySummary(sinceMs, id);
    const readings = precomputed?.readings || this.db.getReadingsSince(sinceMs, 2500, id);
    const thermal = this.getEffectiveThermalRates();
    return this.energy.computeEnergySummary({ summary, readings, thermal, hours });
  }

  getBoilerModulationState(mState, nodeId = null, thermal = null) {
    const specs = resolveBoilerSpecs(this.config.energy);
    if (!mState || mState.mode !== "heat" || mState.temperatureC == null || mState.targetC == null) {
      return {
        regime: "off",
        regimeLabel: "Idle",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }
    const id = Number(nodeId ?? mState.nodeId ?? this.getPrimaryNodeId());
    const ov = this.getRoomOverrides(id);
    if (ov.openWindow || this.config.mode?.activeMode === "off") {
      return {
        regime: "off",
        regimeLabel: "Paused",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }
    const gap = mState.targetC - mState.temperatureC;
    if (gap <= -0.35) {
      return {
        regime: "off",
        regimeLabel: "Coasting above target",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }

    const th = thermal || this.getEffectiveThermalRates();
    const rc = deriveHomeThermalParams({
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      thermal: th,
    });
    const wData = this.weather.getData();
    const outC = wData?.current?.tempC ?? (mState.temperatureC - 12);
    const windMult = wData?.exposure?.windHeatLossMultiplier ?? 1.08;
    const solarKw = Math.max(0, Number(wData?.current?.directWm2 || 0) * 0.0012);
    const riseRate = this.getRecentRiseRateCPerHr(id);
    const qLossKw = Math.max(0, (rc.htcWPerK / 1000) * Math.max(0, mState.temperatureC - outC) * windMult - solarKw);
    const qReqKw = Math.max(0, qLossKw + rc.thermalCapKwhPerK * Math.max(-0.65, Math.min(0.35, riseRate)));
    const flowC = this.config.flatProfile?.boilerFlowTempC ?? 58;

    let netKw = 0;
    let regime = "tpi_maintenance";
    let regimeLabel = specs.controlType === "relay_tpi" ? "TPI maintenance" : "Low modulation";
    if (gap > 0.15) {
      const alpha = Math.max(0, Math.min(1, (gap - 0.15) / Math.max(0.25, specs.tpiBandwidthC - 0.15)));
      netKw = Math.min(specs.maxChKw, (1 - alpha) * qReqKw + alpha * rc.warmupNetKw);
      if (alpha >= 0.35) {
        regime = "modulated_heatup";
        regimeLabel = "Modulated warm-up";
      }
    } else {
      netKw = Math.min(specs.maxChKw, qReqKw);
    }

    if (netKw <= 0.05) {
      return {
        regime: "off",
        regimeLabel: "Satisfied",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }

    const loadRatio = Math.min(1, netKw / specs.minChKw);
    const eff = computeBoilerCondensingEfficiency(flowC, {
      controlType: specs.controlType,
      regime: netKw < specs.minChKw ? "tpi_maintenance" : "nominal",
      loadRatio,
    }) / 100;
    const gasKw = (netKw / eff) * specs.residualGain;
    const demandPct = Math.min(100, Math.round((netKw / rc.warmupNetKw) * 100));

    return {
      regime,
      regimeLabel,
      demandPct,
      estimatedNetKw: Number(netKw.toFixed(2)),
      estimatedGasKw: Number(gasKw.toFixed(2)),
    };
  }

  isHeatingInferred(mState, nodeId = null) {
    if (!mState || mState.mode !== "heat" || mState.temperatureC == null || mState.targetC == null) {
      return false;
    }
    if (mState.temperatureC <= mState.targetC - 0.15) return true;
    const id = nodeId ?? mState.nodeId ?? this.getPrimaryNodeId();
    const buf = this.getTempBuffer(id);
    if (mState.temperatureC <= mState.targetC + 0.15 && buf.length >= 2) {
      const prev = buf[Math.max(0, buf.length - 3)];
      if (mState.temperatureC - prev.tempC > 0.05) return true;
      if (this.getRecentRiseRateCPerHr(id) >= 0.3) return true;
    }
    return false;
  }

  logTelemetrySnapshot() {
    const wData = this.weather.getData();
    const pState = this.presence.getState();
    const now = Date.now();

    for (const id of this.getRoomIds()) {
      const mState = this.getRoomState(id);
      if (mState.temperatureC == null) continue;
      const dec = this.roomDecisions.get(id) || this.lastDecision;
      this.db.insertReading({
        ts: now,
        node_id: id,
        indoor_c: mState.temperatureC,
        target_c: mState.targetC,
        humidity_pct: mState.humidityPct,
        mode: mState.mode,
        heating_inferred: this.isHeatingInferred(mState, id),
        outdoor_c: wData?.current?.tempC ?? null,
        apparent_c: wData?.current?.apparentC ?? null,
        wind_kmh: wData?.current?.windKmh ?? null,
        wind_dir: wData?.current?.windDir ?? null,
        solar_wm2: wData?.current?.directWm2 ?? null,
        presence_home: pState.isHome,
        reason: dec?.reasonCode || null,
      });
    }
  }

  getFullStatus() {
    const now = Date.now();
    const primaryId = this.getPrimaryNodeId();
    const mState = this.getRoomState(primaryId);
    const wData = this.weather.getData();
    const pState = this.presence.getState();
    const summary24h = this.db.getDailySummary(now - 24 * 60 * 60 * 1000, primaryId);
    const thermal = this.getEffectiveThermalRates();
    const outdoorC = wData?.current?.tempC ?? null;
    const outdoorHumidityPct = wData?.current?.humidityPct ?? null;
    const isTopFloor = Boolean(this.config.flatProfile?.isTopFloor);
    const wallConstruction = this.config.flatProfile?.wallConstruction || "insulated";

    const airHealth = computeAirHealth({
      indoorC: mState.temperatureC,
      humidityPct: mState.humidityPct,
      outdoorC,
      outdoorHumidityPct,
      isTopFloor,
      wallConstruction,
    });
    const watchdog = this.getWatchdogStatus(now);
    const energy24h = this.getEnergySummary(24, primaryId, { summary: summary24h });
    const summary7d = this.db.getDailySummary(now - 168 * 60 * 60 * 1000, primaryId);
    const energy7d = this.getEnergySummary(168, primaryId, { summary: summary7d });
    const smartMeter24h = this.smartMeter?.getMeteredSummary?.({
      sinceMs: now - 24 * 60 * 60 * 1000,
      hours: 24,
      nodeId: primaryId,
      thermal,
    }) || null;
    const smartMeter7d = this.smartMeter?.getMeteredSummary?.({
      sinceMs: now - 168 * 60 * 60 * 1000,
      hours: 168,
      nodeId: primaryId,
      thermal,
    }) || null;
    const hddPerformance = computeHddPerformance({
      summary: summary7d,
      gasKwh: smartMeter7d?.gas?.intervals > 0 ? smartMeter7d.gas.kwh : null,
      estKwh: energy7d?.estKwh ?? 0,
      floorAreaM2: this.config.flatProfile?.floorAreaM2 ?? 60,
    });
    const elec7d = smartMeter7d?.electricity?.intervals > 0
      ? this.db.getMeterReadingsSince("electricity", now - 168 * 60 * 60 * 1000)
      : [];
    const tariffReplay = computeTariffReplay({
      gasKwh: smartMeter7d?.gas?.intervals > 0 ? smartMeter7d.gas.kwh : 0,
      gasDays: 7,
      elecReadings: elec7d,
      elecDays: 7,
      energyCfg: { ...(this.config.energy || {}), timezone: this.config.location?.timezone || "Europe/London" },
      energyService: this.energy,
    });
    const overheatingAdvisor = computeOverheatingAdvisor({
      indoorC: mState.temperatureC,
      outdoorC,
      weather: wData,
      flatProfile: this.config.flatProfile || {},
      activeMode: this.config.mode?.activeMode || "auto",
    });
    const followMe = this.getFollowMeCompensation(primaryId, new Date(now));
    const sensors = typeof this.matter.getAllSensors === "function"
      ? this.matter.getAllSensors().map((s) => ({
          ...s,
          name: this.getRoomConfig(s.nodeId).name,
        }))
      : [];
    const grid = this.grid?.getData?.() || null;
    const electricityBand = this.energy?.getActiveElectricityBand?.(new Date(now)) || null;
    const suggestions = this.getScheduleSuggestions();
    const maintenance = this.getMaintenanceStatus(now);

    const matterNodes = typeof this.matter.getAllNodes === "function"
      ? this.matter.getAllNodes()
      : (mState.temperatureC != null || mState.available ? [{ ...mState, nodeId: primaryId }] : []);

    const rooms = matterNodes.map((n) => {
      const rCfg = this.getRoomConfig(n.nodeId);
      const ov = this.getRoomOverrides(n.nodeId);
      const dec = this.roomDecisions.get(n.nodeId) || this.computeDecision(n.nodeId);
      return {
        nodeId: n.nodeId,
        name: rCfg.name,
        offsetC: rCfg.offsetC,
        isPrimary: n.nodeId === primaryId,
        thermostat: {
          ...n,
          heatingInferred: this.isHeatingInferred(n, n.nodeId),
          modulation: this.getBoilerModulationState(n, n.nodeId, thermal),
        },
        airHealth: computeAirHealth({
          indoorC: n.temperatureC,
          humidityPct: n.humidityPct,
          outdoorC,
          outdoorHumidityPct,
          isTopFloor,
          wallConstruction,
        }),
        decision: dec,
        boost: ov.boost,
        manualHold: ov.manualHold,
        openWindow: ov.openWindow,
      };
    });

    const riseRatesByNode = new Map();
    for (const r of rooms) {
      riseRatesByNode.set(r.nodeId, this.getRecentRiseRateCPerHr(r.nodeId, now));
    }
    const hydraulicBalance = computeHydraulicBalance({ rooms, riseRatesByNode });

    return {
      now,
      needsSetup: matterNodes.length === 0,
      primaryNodeId: primaryId,
      thermostat: {
        ...mState,
        heatingInferred: this.isHeatingInferred(mState, primaryId),
        modulation: this.getBoilerModulationState(mState, primaryId, thermal),
      },
      decision: this.lastDecision,
      boost: this.boost,
      manualHold: this.manualHold,
      openWindow: this.openWindow,
      preArrival: this.preArrival && this.preArrival.expiresAt > now ? this.preArrival : null,
      rooms,
      sensors,
      followMe,
      presence: pState,
      weather: wData,
      grid,
      electricityBand,
      thermal,
      airHealth,
      overheatingAdvisor,
      hydraulicBalance,
      watchdog,
      energy24h,
      energy7d,
      hddPerformance,
      tariffReplay,
      smartMeter24h,
      smartMeter7d,
      suggestions,
      maintenance,
      summary24h,
      config: this.getPublicConfig(),
    };
  }
}
