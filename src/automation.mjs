import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";

const __automationDir = path.dirname(fileURLToPath(import.meta.url));
const AUTOMATION_ROOT_DIR = path.resolve(__automationDir, "..");

function readAppVersionMetadata() {
  let appVersion = null;
  let pwaCache = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(AUTOMATION_ROOT_DIR, "package.json"), "utf8"));
    if (pkg?.version) appVersion = String(pkg.version);
  } catch {}
  try {
    const sw = fs.readFileSync(path.join(AUTOMATION_ROOT_DIR, "public", "sw.js"), "utf8");
    const m = sw.match(/const\s+CACHE_NAME\s*=\s*"([^"]+)"/);
    if (m?.[1]) pwaCache = m[1];
  } catch {}
  return { appVersion, pwaCache };
}

const APP_VERSION_META = readAppVersionMetadata();
import { deepMerge, validateConfigPatch, redactConfigSecrets, DEFAULT_LEARNED_PHYSICS } from "./config.mjs";
import { resolveLocale, formatCurrency, formatMinorRate, formatTemp, formatDeltaTemp } from "./units.mjs";
import {
  formatWeeklyDigestNotification,
  formatFrostGuardNotification,
  formatBoilerFaultNotification,
  formatCondensationRiskNotification,
  formatOpenWindowNotification,
} from "./notifications.mjs";
import {
  INTERNAL_GAIN_W_PER_M2,
  calcDewPointC,
  computeAirHealth,
  EnergyCostService,
  computeBoilerCondensingEfficiency,
  computeHeatPumpCop,
  resolveBoilerSpecs,
  deriveRadiatorRatedKwAtDt50,
  deriveHomeThermalParams,
  simulateModulatingBoiler,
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
  computeOptimalSettingsAdvisor,
  downsampleBoilerTelemetry,
  computeBoilerPeriodStats,
  buildDailyEnergySeries,
  buildPressureHistorySeries,
  computeEnergySignature,
  buildEmpcScorecardSeries,
  buildDiurnalElectricityProfile,
} from "./insights.mjs";
import {
  computeForecastWindowWeather,
  computeMultiFacadeVerticalIrradiance,
  parseExposedWalls,
} from "./weather.mjs";
import {
  SmartMeterService,
  resolveFuelWatermarkBounds,
  filterPublishedMeterRows,
  mergeMultiRoomTelemetry,
} from "./smart-meter.mjs";
import { learnEnvelopeDynamics, runRecursiveCalibration } from "./physics-learner.mjs";
import {
  DEFAULT_DISTURBANCE_TAU_HOURS,
  warmStartEkfParams,
  ekfParamsToPhysicalMetrics,
  createEkfState,
  stepEkf2R2C,
  estimateNetHeatingPowerKw,
  replayHistoryIntoEkf,
  identifyEkf2R2C,
  predictTrajectory2R2C,
  learnDiurnalElecHeatProfile,
  computeScheduledInternalGainKw,
  resolveDisturbanceBounds,
} from "./ekf-2r2c.mjs";
import {
  computeDynamicWallSurfaceTemp,
  computeDynamicPlanarWallSurfaceTemp,
  computeSurfaceRhPct,
  stepVttMouldIndex,
  computeOperativeComfort,
  evaluateHygrothermalState,
} from "./hygrothermal.mjs";
import {
  solveRecedingHorizonEmpc,
  shouldFallbackToPriorityRules,
  batchMultiZoneDemand,
  roundToStep,
  EMPC_PRESETS,
} from "./empc.mjs";
import { allocateStableNodeId } from "./thermostat-hub.mjs";
import {
  disaggregateMultiFuelUsage,
  evaluateCusumFdd,
} from "./fdd.mjs";
import {
  buildOccupancyHistograms,
  evaluatePredictiveArrival,
} from "./occupancy-learner.mjs";
import { MqttClient } from "./mqtt-client.mjs";
import {
  BoilerBusService,
  computeOptimalFlowTempC,
  DEFAULT_HYDRONIC_TAU_HOURS,
  stepHydronicEmitterKw,
  aggregateBoilerTelemetrySlots,
} from "./boiler-bus.mjs";
import { LocalMeterBridgeService, evaluateSolarPvDump, planHeatPumpLegionellaCycle } from "./local-meter.mjs";
import { HomeAssistantBridge } from "./ha-bridge.mjs";

function roundHalf(c) {
  return Math.round(c * 2) / 2;
}

function formatCompactDuration(minutes) {
  const m = Math.max(1, Math.round(Number(minutes) || 0));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

function formatLocalHHMM(epochMs, tz = "Europe/London") {
  const loc = getLocalNow(tz, new Date(epochMs));
  return `${String(loc.hour).padStart(2, "0")}:${String(loc.minute).padStart(2, "0")}`;
}

/**
 * Exact closed-form first-order RC exponential approach lead time:
 *   t = -tau * ln((T_eq - T_target) / (T_eq - T_in))
 * where tau = C_th / H_eff and T_eq = T_out + P_gross / H_eff.
 * Calibrated seamlessly to empirical heatUpRateCPerHr at (refDeltaT, refWindMult).
 */
export function computeRcPreheatLeadMinutes({
  indoorC,
  targetC,
  outdoorC,
  heatUpRateCPerHr = 1.5,
  refDeltaT = 13,
  refWindMult = 1.0,
  forecastWindMult = 1.0,
  htcWPerK = null,
  thermalCapKwhPerK = null,
  maxLeadMin = 90,
  bufferMin = 8,
} = {}) {
  const neededRiseC = Math.max(0, Number(targetC) - Number(indoorC));
  const maxLead = Math.max(15, Math.min(240, Number(maxLeadMin) || 90));
  if (neededRiseC <= 0.05) {
    return {
      requiredLeadMin: Math.min(maxLead, bufferMin),
      effectiveRateCPerHr: Number(Math.max(0.45, Number(heatUpRateCPerHr) || 1.5).toFixed(2)),
      tauHours: null,
      tEqC: null,
    };
  }

  const rHeat = Math.max(0.25, Number(heatUpRateCPerHr) || 1.5);
  const hCalmKwPerK = Number(htcWPerK) > 15 ? Number(htcWPerK) / 1000 : 0.11;
  const cTh = Number(thermalCapKwhPerK) > 0.3 ? Number(thermalCapKwhPerK) : 2.6;
  const wRef = Math.max(0.8, Number(refWindMult) || 1.0);
  const wFc = Math.max(0.8, Number(forecastWindMult) || 1.0);
  const dtRef = Math.max(6, Number(refDeltaT) || 13);

  // Gross net thermal power delivered into the RC node at reference conditions
  const hRefKwPerK = hCalmKwPerK * wRef;
  const pGrossKw = cTh * rHeat + hRefKwPerK * dtRef;
  const hEffKwPerK = hCalmKwPerK * wFc;
  const tauHours = cTh / Math.max(0.015, hEffKwPerK);
  const tEqC = Number(outdoorC) + pGrossKw / Math.max(0.015, hEffKwPerK);

  // If forecast weather is so extreme radiators cannot reach target + 0.5°C, start at maxLead
  if (!Number.isFinite(tEqC) || tEqC <= Number(targetC) + 0.5 || tEqC <= Number(indoorC) + 0.5) {
    return {
      requiredLeadMin: maxLead,
      effectiveRateCPerHr: Number(Math.max(0.25, (neededRiseC / (maxLead / 60))).toFixed(2)),
      tauHours: Number(tauHours.toFixed(1)),
      tEqC: Number.isFinite(tEqC) ? Number(tEqC.toFixed(1)) : null,
    };
  }

  const ratio = (tEqC - Number(targetC)) / (tEqC - Number(indoorC));
  const leadHr = Math.max(0, -tauHours * Math.log(Math.max(1e-6, Math.min(0.9999, ratio))));
  const effectiveRate = Math.max(0.3, neededRiseC / Math.max(1 / 60, leadHr));
  const requiredLeadMin = Math.min(maxLead, Math.ceil(leadHr * 60 + bufferMin));
  return {
    requiredLeadMin,
    effectiveRateCPerHr: Number(effectiveRate.toFixed(2)),
    tauHours: Number(tauHours.toFixed(1)),
    tEqC: Number(tEqC.toFixed(1)),
  };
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
      hourCycle: "h23",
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
      hourCycle: "h23",
    }).formatToParts(dateObj);
  }

  const year = Number(parts.find((p) => p.type === "year")?.value || 2026);
  const month = Number(parts.find((p) => p.type === "month")?.value || 1);
  const day = Number(parts.find((p) => p.type === "day")?.value || 1);
  const weekday = parts.find((p) => p.type === "weekday")?.value || "Mon";
  const hour = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value || 0);
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  const yStr = String(year).padStart(4, "0");
  const mStr = String(month).padStart(2, "0");
  const dStr = String(day).padStart(2, "0");
  return {
    year,
    month,
    day,
    dateStr: `${yStr}-${mStr}-${dStr}`,
    weekday,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    isWeekend,
  };
}

// Pure Gregorian calendar date addition (immune to 23h/25h DST transitions)
export function addCalendarDays(dateStr, deltaDays) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const da = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${da}`;
}

function getWeekdayForCalendarDate(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "Mon";
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return days[dt.getUTCDay()];
}

// Two-pass DST-safe conversion of local wall-clock (YYYY-MM-DD, HH:MM) in `timezone` -> UTC epoch ms
export function resolveLocalDateTimeToEpochMs(dateStr, hhmm = "00:00", timezone = "Europe/London") {
  const dm = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(hhmm || "00:00").match(/^(\d{2}):(\d{2})/);
  if (!dm || !tm) return NaN;
  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const da = Number(dm[3]);
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);

  const targetDayUtc = Date.UTC(y, mo - 1, da);
  const targetMins = hh * 60 + mm;
  let guess = Date.UTC(y, mo - 1, da, hh, mm, 0);

  for (let pass = 0; pass < 3; pass++) {
    const loc = getLocalNow(timezone, new Date(guess));
    const locDayUtc = Date.UTC(loc.year, loc.month - 1, loc.day);
    const dayDiffMin = Math.round((targetDayUtc - locDayUtc) / 60000);
    const diffMin = dayDiffMin + (targetMins - loc.minutesOfDay);
    if (diffMin === 0) break;
    guess += diffMin * 60000;
  }
  return guess;
}

function parseHHMM(str) {
  const [h, m] = String(str || "00:00").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function extractOriginSafe(rawUrl) {
  try {
    return new URL(String(rawUrl || "").trim()).origin;
  } catch {
    return "";
  }
}

export class HeatingAutomationEngine extends EventEmitter {
  constructor({
    db,
    matter,
    weather,
    presence,
    notifications = null,
    energy = null,
    grid = null,
    smartMeter = null,
    haBridge = null,
    haAddonMode = false,
  }) {
    super();
    this.db = db;
    this.matter = matter;
    this.weather = weather;
    this.presence = presence;
    this.notifications = notifications;
    this.grid = grid;
    this.haAddonMode = Boolean(haAddonMode);

    this.config = this.db.getConfig();
    this.configRevision = 1;
    this.energy = energy || new EnergyCostService(() => this.config, this.db);
    this.smartMeter = smartMeter || new SmartMeterService({
      getConfig: () => this.config,
      saveConfig: (patch) => this.saveSmartMeterPatch(patch),
      db: this.db,
      energyService: this.energy,
    });
    this.timer = null;
    this.logTimer = null;
    this.pruneTimer = null;
    this.startupTimer = null;

    // Per-room timed overrides restored from SQLite across restarts
    const savedRuntime = this.db.getRuntimeState();
    const now = Date.now();
    this.roomOverrides = {};
    this.lastDigestWeek = savedRuntime.lastDigestWeek || null;
    this.digestInFlight = false;
    this.preArrival = savedRuntime.preArrival && savedRuntime.preArrival.expiresAt > now ? savedRuntime.preArrival : null;
    this.openWindowClearedAt = new Map();

    if (savedRuntime.openWindowClearedAt && typeof savedRuntime.openWindowClearedAt === "object") {
      for (const [k, ts] of Object.entries(savedRuntime.openWindowClearedAt)) {
        const idNum = Number(k);
        const tsNum = Number(ts);
        if (Number.isInteger(idNum) && idNum > 0 && Number.isFinite(tsNum) && tsNum > 0) {
          this.openWindowClearedAt.set(idNum, tsNum);
        }
      }
    } else if (Number.isFinite(savedRuntime.openWindowClearedAt) && savedRuntime.openWindowClearedAt > 0) {
      this.openWindowClearedAt.set(this.getPrimaryNodeId(), Number(savedRuntime.openWindowClearedAt));
    }

    if (savedRuntime.rooms && typeof savedRuntime.rooms === "object") {
      for (const [idStr, ov] of Object.entries(savedRuntime.rooms)) {
        this.roomOverrides[idStr] = {
          boost: ov.boost && ov.boost.expiresAt > now ? ov.boost : null,
          manualHold: ov.manualHold && ov.manualHold.expiresAt > now ? ov.manualHold : null,
          openWindow: ov.openWindow && ov.openWindow.expiresAt > now ? ov.openWindow : null,
        };
      }
    } else {
      const pid = String(this.getPrimaryNodeId());
      this.roomOverrides[pid] = {
        boost: savedRuntime.boost && savedRuntime.boost.expiresAt > now ? savedRuntime.boost : null,
        manualHold: savedRuntime.manualHold && savedRuntime.manualHold.expiresAt > now ? savedRuntime.manualHold : null,
        openWindow: savedRuntime.openWindow && savedRuntime.openWindow.expiresAt > now ? savedRuntime.openWindow : null,
      };
    }

    // Single-slot coalesced evaluation runner
    this.evalChain = Promise.resolve();
    this.evalRunning = false;
    this.pendingEvalTrigger = null;
    this.pendingEvalWaiters = [];

    // Per-room rolling temperature buffers, decisions, latches & watchdog trackers
    this.tempBuffers = new Map();
    this.roomDecisions = new Map();
    this.heatingWatch = new Map();
    this.offlineSince = new Map();
    this.staleAlerted = new Map();
    this.frostGuardActive = new Map();
    this.preheatLatch = new Map();
    this.optimalStopLatch = new Map();
    this.solarTrimLatch = new Map();
    this.coastInLatch = new Map();
    this.coastInCooldownUntil = new Map();
    this.followMeLastComp = new Map();
    this.followMeStallTracker = new Map(); // nodeId -> { startTs, startPrimaryC, startRemoteC, shed }
    this.ekfStates = new Map(); // nodeId -> v3.0 2R2C EKF + VTT Mould state
    this.ekfLastSavedAt = new Map();
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this.lastEmpcShadowLoggedAt = 0;
    this.lastFddReport = null;
    this.lastFddEvalAt = 0;
    this.lastFddNotifiedAt = 0;
    this.occupancyHistogram = null;
    this.lastOccupancyBuiltAt = 0;
    this.predictivePreArrival = null;
    this.predictiveCancelledUntil = 0;
    this._restoringBackup = false;
    this._glowCadLastCum = new Map();
    this._latestGlowCadElecPower = null; // { watts, ts } from Glow CAD live electricity MQTT
    this._lastAutoFlowCommandAt = 0;
    this._lastAutoFlowC = null;
    this._lastOctopusSyncAt = 0;
    // Online 1st-order hydronic radiator emitter accumulator (smooths 230V TPI burner bursts into room air)
    this._boilerHydronic = { qEmitKw: 0, ts: null, lastBurnerNetKw: 0, energySumKwh: 0, durationHr: 0 };

    // v3.0.0+ opt-in local hardware & ecosystem bridges (disabled by default)
    this.mqttClient = null;
    this.haBridge = haBridge || new HomeAssistantBridge({ getConfig: () => this.config });
    this.boilerBus = new BoilerBusService({
      getConfig: () => this.config,
      db: this.db,
      haBridge: this.haBridge,
      onPersistCommandedFlow: () => this.persistRuntime(),
    });
    this.boilerBus.on("telemetry", (norm) => this._onBoilerBusTelemetry(norm));
    if (Number.isFinite(savedRuntime.boilerBusLastCommandedFlowC)) {
      this.boilerBus.lastCommandedFlowC = savedRuntime.boilerBusLastCommandedFlowC;
      if (!this.config.bridges?.boilerBus?.enabled || !this.config.bridges?.boilerBus?.autoModulateFlow) {
        this.boilerBus.pendingFailSafeReset = true;
      }
    }
    this.boilerBus.on("failsafe", ({ reason, busDisconnected } = {}) => {
      this._lastAutoFlowC = null;
      const isEms = (this.config.bridges?.boilerBus?.protocol || "ems_esp") === "ems_esp";
      const title = busDisconnected
        ? (isEms ? "Boiler EMS Bus Disconnected" : "Heat-Source Bus Disconnected")
        : "Boiler Controller Disconnected";
      const detail = reason || "Direct boiler bus telemetry lost; reverted to safe local baseline.";
      this.db.logEvent("alert", title, detail);
      this.notifications?.notify({
        eventType: "boilerFault",
        title,
        message: detail,
        severity: "warning",
        dedupeKey: "boiler_bus_failsafe",
        cooldownMinutes: 120,
      });
      this.emit("update");
    });
    this.boilerBus.on("recovered", ({ reason } = {}) => {
      const detail = reason || "Direct boiler bus connectivity restored.";
      this.db.logEvent("info", "Boiler bus reconnected", detail);
      this.notifications?.notify({
        eventType: "boilerFault",
        title: "Boiler Controller Reconnected",
        message: detail,
        severity: "info",
        dedupeKey: "boiler_bus_recovered",
        cooldownMinutes: 15,
      });
      this.emit("update");
    });
    this.localMeter = new LocalMeterBridgeService({
      getConfig: () => this.config,
      haBridge: this.haBridge,
    });
    this.energy?.attachHaBridge?.(this.haBridge);
    this.grid?.attachHaBridge?.(this.haBridge);
    this.localMeter.on("reading", (reading) => this._ingestLocalMeterReading(reading));
    this.localMeter.on("solar_export", () => {
      const br = this.config.bridges || {};
      const solarConfigured = Boolean(
        br.solarPv?.enabled ||
        (br.haEnergy?.enabled && (br.haEnergy.solarExportEntityId || br.haEnergy.elecPowerEntityId)) ||
        (br.genericMqttMeter?.enabled && (br.genericMqttMeter.exportTopic || br.genericMqttMeter.elecPowerPath))
      );
      if (solarConfigured && (this.config.energy?.heatingSource || "gas_boiler") !== "gas_boiler") {
        this.evaluateAndApply("solar_pv");
      }
    });
    this.haBridge.on("connected", () => {
      if (
        this.config.bridges?.boilerBus?.protocol === "ha_heat_source" &&
        this.boilerBus.pendingFailSafeReset &&
        this.boilerBus.lastCommandedFlowC != null
      ) {
        this.boilerBus.revertToFailSafeFlow(this.config.flatProfile?.boilerFlowTempC ?? 55, { allowDisabled: true }).catch(() => {});
      }
    });
    this.haBridge.on("window_contact", () => {
      this._invalidateEmpcPlanCache({ resetHistory: true });
      this.thermalTracker = null;
      this.overshootTracker = null;
      this.evaluateAndApply("ha_window_contact");
    });
    this.haBridge.on("presence_change", () => {
      this._invalidateEmpcPlanCache({ resetHistory: true });
      this.evaluateAndApply("ha_presence");
    });
    this.haBridge.on("stale_expired", ({ detail } = {}) => {
      this._invalidateEmpcPlanCache({ resetHistory: true });
      this.db.logEvent(
        "alert",
        "Home Assistant bridge stale states released",
        detail || "Home Assistant unreachable for >60m; auto-released stale open-window and presence states."
      );
      this.evaluateAndApply("ha_stale_expired");
    });
    this.matter?.attachBridges?.({ haBridge: this.haBridge, mqttClient: this.mqttClient });
    this.valveExercise = new Map();
    if (savedRuntime.valveExercise && typeof savedRuntime.valveExercise === "object") {
      for (const [k, v] of Object.entries(savedRuntime.valveExercise)) {
        const nid = Number(k);
        if (Number.isInteger(nid) && nid > 0 && v && Number(v.expiresAt) > now && Number.isFinite(Number(v.targetC))) {
          this.valveExercise.set(nid, v);
        }
      }
    }
    this.snoozedAdvice = {};
    if (savedRuntime.snoozedAdvice && typeof savedRuntime.snoozedAdvice === "object") {
      for (const [k, v] of Object.entries(savedRuntime.snoozedAdvice)) {
        if (v && Number(v.snoozedUntil) > now && typeof v.fingerprint === "string") {
          this.snoozedAdvice[String(k)] = { snoozedUntil: Number(v.snoozedUntil), fingerprint: v.fingerprint };
        }
      }
    }
    this._advisorSnoozeRev = 0;
    this._advisorCache = null;
    this.actuatorLastState = new Map(); // nodeId -> { calling, mode, targetC, changedAtMono, changedAtWall }
    this.thermalTracker = null;
    this.overshootTracker = null;
    this.lastHeatupInfo = null;
    this.dbIntegrity = { ok: true, detail: "pending", checkedAt: null };
    this.lastIntegrityCheckAt = 0;

    // Short TTL cache for heavy 7-day analytics in getFullStatus()
    this._analyticsCache = null;

    this.lastDecision = {
      desiredMode: "heat",
      desiredTargetC: 21.0,
      reasonCode: "init",
      reasonText: "Initialising controller...",
      details: {},
      evaluatedAt: Date.now(),
    };

    this._listeners = [];
    this.bindEvents();
  }

  _invalidateAnalyticsCache() {
    this._analyticsCache = null;
    this._advisorCache = null;
  }

  _invalidateEmpcPlanCache({ resetHistory = false } = {}) {
    this.lastEmpcPlan = null;
    if (resetHistory) {
      this.lastEmpcAction = null;
    }
    this._advisorCache = null;
  }

  isHaWindowContactOpen(now = Date.now()) {
    return Boolean(this.config.bridges?.ha?.enabled && this.haBridge?.isAnyWindowContactOpen?.(now));
  }

  isWindowOpenForRoom(nodeId = null, now = Date.now()) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const ov = this.getRoomOverrides(id);
    const localOpen = Boolean(ov?.openWindow && (!Number.isFinite(ov.openWindow.expiresAt) || now < ov.openWindow.expiresAt));
    return localOpen || this.isHaWindowContactOpen(now);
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
    const binding = (this.config.thermostat?.bindings || []).find((b) => Number(b.nodeId) === id);
    const isPrimary = id === this.getPrimaryNodeId();
    return {
      nodeId: id,
      name: saved.name || binding?.name || (isPrimary ? (this.config.flatProfile?.roomName || "Living Room") : `Room ${id}`),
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
    const clearedObj = {};
    for (const [k, v] of this.openWindowClearedAt.entries()) {
      if (Number.isFinite(v) && v > 0) clearedObj[String(k)] = v;
    }
    const valveObj = {};
    const nowMs = Date.now();
    for (const [k, v] of this.valveExercise.entries()) {
      if (v && Number(v.expiresAt) > nowMs) valveObj[String(k)] = v;
    }
    const snoozedObj = {};
    for (const [k, v] of Object.entries(this.snoozedAdvice || {})) {
      if (v && Number(v.snoozedUntil) > nowMs && typeof v.fingerprint === "string") {
        snoozedObj[k] = v;
      }
    }
    this.snoozedAdvice = snoozedObj;
    this.db.saveRuntimeState({
      boost: primary.boost,
      manualHold: primary.manualHold,
      openWindow: primary.openWindow,
      rooms: this.roomOverrides,
      openWindowClearedAt: clearedObj,
      valveExercise: valveObj,
      snoozedAdvice: snoozedObj,
      lastDigestWeek: this.lastDigestWeek,
      preArrival: this.preArrival,
      boilerBusLastCommandedFlowC: this.boilerBus?.lastCommandedFlowC ?? null,
    });
  }

  _bind(emitter, event, fn) {
    if (!emitter || typeof emitter.on !== "function") return;
    emitter.on(event, fn);
    this._listeners.push({ emitter, event, fn });
  }

  bindEvents() {
    this._bind(this.matter, "ready", () => {
      const readyNow = Date.now();
      this.seedTempBuffersFromDb(readyNow, { onlyEmpty: true });
      for (const id of this.getRoomIds()) {
        const mState = this.getRoomState(id);
        this.recordTempSample(mState, id);
        if (mState?.available !== false && Number.isFinite(mState?.temperatureC)) {
          this.updateEkfAndVtt(mState, id, readyNow);
        }
      }
      this.evaluateAndApply("matter_ready");
    });

    this._bind(this.matter, "node_state", ({ nodeId, state }) => {
      this.recordTempSample(state, nodeId);
      this.checkOpenWindow(state, nodeId);
      this.updateEkfAndVtt(state, nodeId);
      if (nodeId === this.getPrimaryNodeId()) {
        this.updateThermalLearning(state);
      }
      this.emit("update");
    });

    // Support mock clients that only emit "state"
    this._bind(this.matter, "state", (state) => {
      const pid = this.getPrimaryNodeId();
      if (typeof this.matter.getAllNodes !== "function") {
        this.recordTempSample(state, pid);
        this.checkOpenWindow(state, pid);
        this.updateEkfAndVtt(state, pid);
        this.updateThermalLearning(state);
      }
      this.emit("update");
    });

    this._bind(this.matter, "nodes_changed", () => {
      this.seedTempBuffersFromDb(Date.now(), { onlyEmpty: true });
      this.evaluateAndApply("nodes_changed");
    });

    this._bind(this.matter, "sensor_state", (payload) => {
      // Passive Follow-Me sensors also track open-window draughts so an open bedroom window cannot blast the master boiler
      if (payload?.nodeId != null && payload?.state) {
        this.recordTempSample(payload.state, payload.nodeId);
        this.checkOpenWindow(payload.state, payload.nodeId, { isPassiveSensor: true });
      }
      this.evaluateAndApply("sensor_state");
    });

    this._bind(this.grid, "update", () => {
      if ((this.config.energy?.heatingSource || "gas_boiler") !== "gas_boiler") {
        this._invalidateEmpcPlanCache();
      }
      this.evaluateAndApply("grid_update");
    });

    this._bind(this.matter, "external_override", (evt) => {
      const nodeId = Number(evt.nodeId ?? this.getPrimaryNodeId());
      const holdMin = this.config.mode?.manualHoldMinutes ?? 120;
      const mState = this.getRoomState(nodeId);
      const room = this.getRoomConfig(nodeId);
      const ov = this.getRoomOverrides(nodeId);

      ov.boost = null;
      if (ov.openWindow) {
        ov.openWindow = null;
        this.openWindowClearedAt.set(nodeId, Date.now());
      }
      const sourceLabel = evt.driver === "ha_climate"
        ? "Home Assistant / wall thermostat"
        : evt.driver === "mqtt_climate"
          ? "MQTT / wall thermostat"
          : "Wall thermostat / vendor app";
      ov.manualHold = {
        targetC: mState.targetC,
        mode: mState.mode,
        startedAt: Date.now(),
        expiresAt: Date.now() + holdMin * 60 * 1000,
        source: sourceLabel,
      };
      this.persistRuntime();
      this._invalidateEmpcPlanCache({ resetHistory: true });
      this.db.logEvent(
        "override",
        `${room.name}: Manual adjustment (${mState.mode === "off" ? "Off" : `${mState.targetC}°C`})`,
        `Holding for ${holdMin} min (changed externally from ${evt.prev} to ${evt.value})`
      );
      this.evaluateAndApply("external_override");
    });

    this._bind(this.matter, "external_drift", (evt) => {
      const nodeId = Number(evt.nodeId ?? this.getPrimaryNodeId());
      const room = this.getRoomConfig(nodeId);
      const suffix = evt.rateLimited ? " (rate-limited)" : " — re-asserting schedule target";
      this.db.logEvent(
        "info",
        `${room.name}: External change overridden (enforce)`,
        `Detected ${evt.kind || "state"} drift from ${evt.prev} to ${evt.value}${suffix}`
      );
      if (!evt.rateLimited) {
        this.evaluateAndApply("external_drift");
      }
    });

    this._bind(this.presence, "changed", (pState) => {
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
      this._invalidateEmpcPlanCache({ resetHistory: true });
      this.evaluateAndApply("presence_changed");
    });

    this._bind(this.weather, "update", () => {
      this._invalidateEmpcPlanCache();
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

  startBridges() {
    this.stopBridges();
    const br = this.config.bridges || {};
    const thCfg = this.config.thermostat || {};
    const needsMqttThermostat =
      (thCfg.driver === "mqtt_climate" ||
        (thCfg.driver === "hybrid" && (thCfg.bindings || []).some((b) => b.driver === "mqtt_climate"))) &&
      Boolean(String(br.mqtt?.host || "").trim());
    const needsMqttGenericMeter =
      Boolean(br.genericMqttMeter?.enabled) &&
      Boolean(br.genericMqttMeter?.gasTopic || br.genericMqttMeter?.elecTopic || br.genericMqttMeter?.exportTopic) &&
      Boolean(String(br.mqtt?.host || "").trim());

    if (br.mqtt?.enabled || needsMqttThermostat || needsMqttGenericMeter) {
      this.mqttClient = new MqttClient({
        host: br.mqtt.host,
        port: br.mqtt.port,
        tlsEnabled: br.mqtt.tlsEnabled,
        username: br.mqtt.username,
        password: br.mqtt.password,
        allowRemote: br.mqtt.allowRemote,
      });
      this.mqttClient.on("error", () => {});
      this.mqttClient.on("connect", () => {
        const bb = this.config.bridges?.boilerBus;
        if (
          bb?.protocol !== "ha_heat_source" &&
          (bb?.transport || "http") === "mqtt" &&
          this.boilerBus.pendingFailSafeReset &&
          this.boilerBus.lastCommandedFlowC != null
        ) {
          this.boilerBus.revertToFailSafeFlow(this.config.flatProfile?.boilerFlowTempC ?? 55, { allowDisabled: true }).catch(() => {});
        }
      });
      this.boilerBus.mqtt = this.mqttClient;
      this.localMeter.mqtt = this.mqttClient;
      this.matter?.attachBridges?.({ haBridge: this.haBridge, mqttClient: this.mqttClient });
      this.mqttClient.connect();
    } else {
      this.boilerBus.mqtt = null;
      this.localMeter.mqtt = null;
      this.matter?.attachBridges?.({ haBridge: this.haBridge, mqttClient: null });
    }
    this.matter?.reconcileConfig?.(this.config);
    this.boilerBus.haBridge = this.haBridge;
    this.localMeter.haBridge = this.haBridge;
    this.energy?.attachHaBridge?.(this.haBridge);
    this.grid?.attachHaBridge?.(this.haBridge);
    this.energy?.reconcileHaSubscriptions?.();
    this.grid?.reconcileHaSubscriptions?.();
    this.boilerBus.start();
    this.localMeter.start();
    this.haBridge.start();
    const bbUsesMqtt = br.boilerBus?.protocol !== "ha_heat_source" && (br.boilerBus?.transport || "http") === "mqtt";
    if (
      this.boilerBus.pendingFailSafeReset &&
      this.boilerBus.lastCommandedFlowC != null &&
      (!bbUsesMqtt || this.mqttClient?.connected)
    ) {
      this.boilerBus.revertToFailSafeFlow(this.config.flatProfile?.boilerFlowTempC ?? 55, { allowDisabled: true }).catch(() => {});
    }
  }

  stopBridges() {
    this.boilerBus?.stop();
    this.localMeter?.stop();
    this.haBridge?.stop();
    this.matter?.attachBridges?.({ haBridge: this.haBridge, mqttClient: null });
    if (this.mqttClient) {
      this.mqttClient.disconnect();
      this.mqttClient = null;
    }
  }

  _ingestGlowCadReading(reading) {
    return this._ingestLocalMeterReading(reading);
  }

  _ingestLocalMeterReading(reading) {
    if (!reading || !reading.fuel || !Number.isFinite(reading.ts) || this._restoringBackup) return;
    const fuel = reading.fuel;
    const source = String(reading.source || "glow_cad_mqtt").trim() || "glow_cad_mqtt";
    if (fuel === "electricity" && reading.powerWatts != null && Number.isFinite(Number(reading.powerWatts)) && Number(reading.powerWatts) >= 0) {
      this._latestGlowCadElecPower = { watts: Number(reading.powerWatts), ts: Number(reading.ts) };
    }
    const slot = Math.floor(reading.ts / (30 * 60 * 1000)) * (30 * 60 * 1000);

    const writeSlotDelta = (deltaKwh) => {
      try {
        // lint-allow-raw-meter: live local meter slot-delta upsert lookup (write-path)
        const existing = this.db.getMeterReadingsSince?.(fuel, slot) || [];
        const curRow = existing.find((r) => Number(r.ts) === slot);
        const nextKwh = Number(((curRow ? Number(curRow.kwh || 0) : 0) + deltaKwh).toFixed(4));
        this.db.upsertMeterReadings?.(fuel, [{ ts: slot, kwh: nextKwh }], source);
        this._invalidateAnalyticsCache();
      } catch {}
    };

    // Direct per-message delta mode (e.g. Shelly EM energy pulse or generic MQTT delta meter)
    const hasDelta = reading.deltaKwh != null && reading.deltaKwh !== "" && Number.isFinite(Number(reading.deltaKwh)) && Number(reading.deltaKwh) >= 0;
    if (hasDelta) {
      const d = Number(reading.deltaKwh);
      if (d > 20) return; // Reject physically impossible single-message spike
      writeSlotDelta(d);
      return;
    }

    const hasCum = reading.cumulativeKwh != null && reading.cumulativeKwh !== "" && Number.isFinite(Number(reading.cumulativeKwh)) && Number(reading.cumulativeKwh) >= 0;
    const hasDay = reading.dayKwh != null && reading.dayKwh !== "" && Number.isFinite(Number(reading.dayKwh)) && Number(reading.dayKwh) >= 0;
    const mapKey = source === "glow_cad_mqtt" ? fuel : `${source}:${fuel}`;
    const prevMap = this._glowCadLastCum.get(mapKey) || {};
    const useCum = hasCum && (Number(reading.cumulativeKwh) > 0 || (prevMap.cumulative?.val ?? 0) > 0 || !hasDay);
    const counterKind = useCum ? "cumulative" : (hasDay ? "day" : null);
    if (!counterKind) return;
    const val = Number(useCum ? reading.cumulativeKwh : reading.dayKwh);
    const prev = prevMap[counterKind] || null;
    const lastReset = reading.lastReset != null && String(reading.lastReset).trim()
      ? String(reading.lastReset).trim()
      : null;

    const isNewLocalDay = (prevTs, curTs) => {
      try {
        const tz = this.config.location?.timezone || "Europe/London";
        const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
        return fmt.format(new Date(curTs)) !== fmt.format(new Date(prevTs));
      } catch {
        return new Date(curTs).toISOString().slice(0, 10) !== new Date(prevTs).toISOString().slice(0, 10);
      }
    };

    // Explicit HA utility_meter / total_increasing `last_reset` boundary: rebase cleanly without losing post-reset usage
    if (prev && lastReset && prev.lastReset && lastReset !== prev.lastReset && reading.ts > prev.ts) {
      prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
      delete prevMap.pendingReset;
      this._glowCadLastCum.set(mapKey, prevMap);
      if (val === 0) {
        writeSlotDelta(0);
      } else if (val > 0 && val <= 20) {
        writeSlotDelta(val);
      }
      return;
    }

    // Ignore Zigbee HAN reboot / dropout 0-sentinel when previous counter was positive (except genuine midnight day-counter reset)
    if (val === 0 && prev && prev.val > 0) {
      const isMidnightDayReset = counterKind === "day" && prev.slot !== slot && isNewLocalDay(prev.ts, reading.ts);
      if (!isMidnightDayReset) return;
      prevMap[counterKind] = { val: 0, ts: reading.ts, slot, lastReset };
      delete prevMap.pendingReset;
      this._glowCadLastCum.set(mapKey, prevMap);
      writeSlotDelta(0);
      return;
    }

    if (!prev) {
      prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
      delete prevMap.pendingReset;
      this._glowCadLastCum.set(mapKey, prevMap);
      return;
    }

    const dtMs = reading.ts - prev.ts;
    if (dtMs <= 0) return;
    const deltaKwh = val - prev.val;
    if (!Number.isFinite(deltaKwh) || deltaKwh < 0) {
      // Genuine midnight day-counter rollover (e.g. 12.40 -> 0.05 next local day) or HA/MQTT cumulative meter reset
      if (counterKind === "day" && val > 0 && prev.slot !== slot && isNewLocalDay(prev.ts, reading.ts)) {
        prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
        delete prevMap.pendingReset;
        this._glowCadLastCum.set(mapKey, prevMap);
      } else if (reading.allowMeterReset && counterKind === "cumulative" && val > 0) {
        if (prev.slot !== slot && isNewLocalDay(prev.ts, reading.ts)) {
          prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
          delete prevMap.pendingReset;
          this._glowCadLastCum.set(mapKey, prevMap);
        } else {
          // Mid-day counter reboot / meter swap: require 2 consecutive monotonic post-reset readings (preserves 1-packet glitch immunity!)
          const pend = prevMap.pendingReset;
          if (!pend || val < pend.val || (reading.ts - pend.ts) > 2 * 3600 * 1000) {
            prevMap.pendingReset = { val, ts: reading.ts, slot };
            this._glowCadLastCum.set(mapKey, prevMap);
          } else if (reading.ts > pend.ts && val >= pend.val) {
            const postDelta = val - pend.val;
            prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
            delete prevMap.pendingReset;
            this._glowCadLastCum.set(mapKey, prevMap);
            if (postDelta > 0 && postDelta <= 20) {
              writeSlotDelta(postDelta);
            }
          }
        }
      }
      return;
    }

    // Reject physically impossible implied power spikes (> 45 kW across elapsed interval or > 20 kWh jump)
    const dtHours = Math.max(dtMs / 3600000, 1 / 3600);
    const impliedKw = deltaKwh / dtHours;
    if (deltaKwh > 20 || (deltaKwh > 0.25 && impliedKw > 45)) {
      if (dtMs > 10 * 60 * 1000) {
        prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
        delete prevMap.pendingReset;
        this._glowCadLastCum.set(mapKey, prevMap);
      }
      return;
    }

    prevMap[counterKind] = { val, ts: reading.ts, slot, lastReset };
    delete prevMap.pendingReset;
    this._glowCadLastCum.set(mapKey, prevMap);
    if (deltaKwh === 0 && prev.slot === slot) return;

    writeSlotDelta(deltaKwh);
  }

  async syncOctopusTariffs() {
    const res = await this.localMeter.syncOctopus();
    this._lastOctopusSyncAt = Date.now();
    if (!res?.ok) return res;

    // Extract Octopus product code from tariff code (e.g. "E-1R-AGILE-24-10-01-C" -> product "AGILE-24-10-01", region "C")
    const parseTariff = (code, expectedFuel = null) => {
      if (!code || typeof code !== "string") return null;
      const m = /^([EG])-\dR-(.+)-([A-P])$/i.exec(code.trim());
      if (!m) return null;
      if (expectedFuel && m[1].toUpperCase() !== expectedFuel) return null;
      return { product: m[2], region: m[3].toUpperCase(), full: code.trim() };
    };
    const elec = parseTariff(res.elecTariffCode, "E");
    const gas = parseTariff(res.gasTariffCode, "G");
    const patchEnergy = {};
    if (elec) {
      patchEnergy.octopusRegion = elec.region;
      const prodUp = elec.product.toUpperCase();
      if (prodUp.includes("AGILE")) {
        patchEnergy.tariffMode = "octopus_agile";
        patchEnergy.octopusAgileProduct = elec.product;
      } else if (prodUp.includes("COSY")) {
        patchEnergy.tariffMode = "octopus_cosy";
        patchEnergy.octopusCosyProduct = elec.product;
      }
    }
    if (gas) {
      patchEnergy.octopusProduct = gas.product;
      if (!patchEnergy.octopusRegion) {
        patchEnergy.octopusRegion = gas.region;
      }
      if (!patchEnergy.tariffMode && (this.config.energy?.heatingSource || "gas_boiler") === "gas_boiler") {
        patchEnergy.tariffMode = "octopus";
      }
    }
    if (Object.keys(patchEnergy).length > 0) {
      this.saveSmartMeterPatch({ energy: patchEnergy });
      this.energy?.refreshTariff?.();
      this.db.logEvent(
        "config",
        "Octopus account tariffs synced",
        `Discovered elec=${res.elecTariffCode || "none"}, gas=${res.gasTariffCode || "none"}`
      );
    }
    return { ...res, appliedEnergyPatch: patchEnergy };
  }

  getEffectivePresenceState(now = Date.now()) {
    const base = this.presence.getState();
    const haCfg = this.config.bridges?.ha;
    if (haCfg?.enabled && Array.isArray(haCfg.personEntities) && haCfg.personEntities.length > 0) {
      const haHome = this.haBridge?.isAnyoneHomeFromHa?.(now);
      if (haHome === true && !base.isHome && !base.forced) {
        return { ...base, isHome: true, effectiveState: "home", haPresenceActive: true };
      }
    }
    return base;
  }

  _resolveBoilerBusDemand(primaryDecision, indoorNow, outdoorTempC, htcWPerK, opts = {}) {
    if (!primaryDecision) {
      const u0 = this.lastEmpcPlan?.u0 ?? 0;
      const hasEmpc = Boolean(this.lastEmpcPlan?.ok && this.config.control?.strategy === "empc_active");
      return {
        isActiveCh: u0 > 0.04,
        demandRatio: u0,
        requiredKw: hasEmpc && this.lastEmpcPlan.pMaxNetKw ? u0 * this.lastEmpcPlan.pMaxNetKw : null,
      };
    }
    const gap = primaryDecision.desiredTargetC - indoorNow;
    const isIdleOrOff =
      primaryDecision.desiredMode === "off" ||
      ["system_off", "open_window", "optimal_stop"].includes(primaryDecision.reasonCode) ||
      gap <= -0.45;
    if (isIdleOrOff) {
      return { isActiveCh: false, demandRatio: 0, requiredKw: 0 };
    }

    const rawWind = Number(opts?.windMult);
    const wMult = Number.isFinite(rawWind) ? Math.max(0.85, Math.min(2.0, rawWind)) : 1.0;
    const areaDefaultCap = Math.max(1.2, Math.min(12.0, (Number(this.config?.flatProfile?.floorAreaM2 ?? 60) / 60) * 2.6));
    const rawCap = Number(opts?.thermalCapKwhPerK ?? primaryDecision?.details?.thermal?.thermalCapKwhPerK);
    const capKwhPerK = Number.isFinite(rawCap) && rawCap >= 0.5 ? Math.min(20.0, rawCap) : areaDefaultCap;
    const heatingSource = opts?.heatingSource || this.config?.energy?.heatingSource || "gas_boiler";
    const deltaHome = Math.max(2, Number(indoorNow) - Number(outdoorTempC));
    const steadyWindLossKw = (Math.max(30, Number(htcWPerK)) * wMult * deltaHome) / 1000;

    // Continuous proportional glide-slope above +0.15°C deadband:
    // covers wind-adjusted steady heat loss plus thermal-mass-scaled ramp surplus (zero step jump at 0.40°C).
    const computeRampDemand = (gapC, { sprint = false } = {}) => {
      const effGap = Math.max(0, gapC - 0.15);
      const isHeatPump = heatingSource === "heat_pump";
      const kRamp = sprint
        ? (isHeatPump ? 0.50 : 0.72)
        : (isHeatPump ? 0.35 : 0.48);
      const maxSurplusCapMult = sprint
        ? (isHeatPump ? 0.85 : 1.15)
        : (isHeatPump ? 0.65 : 0.85);
      const maxSurplusKw = Math.max(1.8, capKwhPerK * maxSurplusCapMult);
      const surplusKw = Math.min(maxSurplusKw, effGap * capKwhPerK * kRamp);
      const reqKw = steadyWindLossKw * 1.02 + surplusKw;
      const demandRatio = Math.min(1.0, Math.max(0.35, 0.35 + effGap / 1.4));
      return { isActiveCh: true, demandRatio, requiredKw: reqKw };
    };

    if (primaryDecision.reasonCode === "empc_active") {
      const plan = this.lastEmpcPlan;
      const empcU0 = plan?.ok && Number.isFinite(plan.u0) ? plan.u0 : 0;
      const empcKw = empcU0 > 0.04 ? empcU0 * (plan?.pMaxNetKw || 5.0) : 0;
      const det = primaryDecision.details || {};
      const hasExplicitFmField = "followMeAppliedC" in det;
      const externalDemandElevated =
        Boolean((det.followMeAppliedC ?? 0) > 0.2) ||
        Boolean(det.loadBatched) ||
        Boolean(det.dwellGuardActive) ||
        (!hasExplicitFmField && Number.isFinite(plan?.desiredTargetC) && primaryDecision.desiredTargetC > plan.desiredTargetC + 0.2);

      // When primary-twin eMPC has u0 <= 0.04 (or plan missing) while post-plan target calls for heat above indoorNow
      // (Follow-Me remote room, load batching, dwell hold, or operative boost), never starve radiators at 38°C!
      if (!plan?.ok || empcU0 <= 0.04) {
        if (gap >= 0.4) {
          return computeRampDemand(gap, { sprint: false });
        }
        if (gap >= 0.15) {
          return { isActiveCh: true, demandRatio: 0.35, requiredKw: null };
        }
        return { isActiveCh: false, demandRatio: 0, requiredKw: 0 };
      }

      // Active eMPC modulation (empcU0 > 0.04) with external Follow-Me / multi-zone / dwell demand boost
      if (gap >= 0.4 && externalDemandElevated) {
        const fmRamp = computeRampDemand(gap, { sprint: false });
        return {
          isActiveCh: true,
          demandRatio: Math.max(empcU0, fmRamp.demandRatio),
          requiredKw: Math.max(empcKw, fmRamp.requiredKw),
        };
      }
      return {
        isActiveCh: true,
        demandRatio: empcU0,
        requiredKw: empcKw,
      };
    }

    if (gap > 0.15) {
      const isSprint = ["manual_hold", "boost", "frost_guard"].includes(primaryDecision.reasonCode);
      return computeRampDemand(gap, { sprint: isSprint });
    }
    // Steady-state TPI maintenance (-0.45 < gap <= 0.15): hold wind-compensated condensing flow + 60s keep-alive
    return { isActiveCh: true, demandRatio: 0.35, requiredKw: null };
  }

  _computeLiveBoilerBusFlow(primaryDecision, pState) {
    const wData = this.weather?.getData?.();
    const wOut = wData?.current?.tempC ?? 7.0;
    const rawWindMult = Number(wData?.exposure?.windHeatLossMultiplier);
    const windMult = Number.isFinite(rawWindMult) ? Math.max(0.85, Math.min(2.0, rawWindMult)) : 1.0;
    const htc = this.config.energy?.learned?.ekfHtcWPerK ?? this.config.energy?.boiler?.calibratedHtcWPerK ?? this.config.energy?.learned?.htcWPerK ?? 115;
    const indoorNow = pState?.temperatureC ?? 20;
    const heatingSource = this.config.energy?.heatingSource || "gas_boiler";
    const thermalCapKwhPerK = primaryDecision?.details?.thermal?.thermalCapKwhPerK ?? null;
    const busDemand = primaryDecision
      ? this._resolveBoilerBusDemand(primaryDecision, indoorNow, wOut, htc, {
          windMult,
          thermalCapKwhPerK,
          heatingSource,
        })
      : {
          isActiveCh: (this.lastEmpcPlan?.u0 ?? 0) > 0.04 || pState?.mode === "heat",
          demandRatio: this.lastEmpcPlan?.u0 ?? (pState?.mode === "heat" ? 0.5 : 0),
          requiredKw: this.lastEmpcPlan?.ok && this.config.control?.strategy === "empc_active" && this.lastEmpcPlan.pMaxNetKw
            ? (this.lastEmpcPlan.u0 ?? 0) * this.lastEmpcPlan.pMaxNetKw
            : null,
        };
    const radiatorRatedKwAtDt50 = deriveRadiatorRatedKwAtDt50({
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
    });
    const opt = computeOptimalFlowTempC({
      roomTempC: indoorNow,
      outdoorTempC: wOut,
      demandRatio: busDemand.demandRatio,
      requiredKw: busDemand.requiredKw,
      htcWPerK: htc,
      windMult,
      radiatorRatedKwAtDt50,
      minFlowC: this.config.bridges?.boilerBus?.minFlowC ?? 38,
      maxFlowC: this.config.bridges?.boilerBus?.maxFlowC ?? 68,
    });
    return { ...busDemand, windMult, opt };
  }

  getBridgesStatus() {
    const primaryId = this.getPrimaryNodeId();
    const pState = this.getRoomState(primaryId);
    const indoorNow = pState?.temperatureC ?? 20;
    const pDec = this.roomDecisions.get(primaryId) || (this.lastDecision?.reasonCode !== "init" ? this.lastDecision : null);
    const { opt: recommendedFlow } = this._computeLiveBoilerBusFlow(pDec, pState);
    const heatingSource = this.config.energy?.heatingSource || "gas_boiler";
    const solarDump = evaluateSolarPvDump({
      exportWatts: this.localMeter?.latestExportWatts ?? 0,
      indoorC: pState?.temperatureC ?? 20,
      targetC: pState?.targetC ?? 20,
      heatingSource,
      solarCfg: this.config.bridges?.solarPv,
      locale: this.config.locale,
    });
    const upcomingGrid = Array.isArray(this.grid?.getData?.()?.upcomingSlots)
      ? this.grid.getData().upcomingSlots.map((s) => ({
          fromMs: s.fromMs,
          gco2: s.gco2,
          unitRatePence: this.energy?.getActiveUnitRatePence?.(new Date(s.fromMs))?.unitRatePence ?? 20,
        }))
      : [];
    const legionellaAdvisory = planHeatPumpLegionellaCycle({
      heatingSource,
      lastCycleAt: null,
      intervalDays: 7,
      upcomingSlots: upcomingGrid,
    });
    const bbStatus = this.boilerBus.getStatus();
    const bbCfg = this.config.bridges?.boilerBus || {};
    const specs = resolveBoilerSpecs(this.config.energy);
    const bbLatest = bbStatus.latest;
    let liveMetrics = null;
    if (bbLatest) {
      const flowC = bbLatest.flowTempC != null && Number.isFinite(Number(bbLatest.flowTempC))
        ? Number(bbLatest.flowTempC)
        : null;
      const measuredRetC = bbLatest.returnTempC != null && Number.isFinite(Number(bbLatest.returnTempC))
        ? Number(bbLatest.returnTempC)
        : null;
      const modPct = bbLatest.modulationPct != null && Number.isFinite(Number(bbLatest.modulationPct))
        ? Math.max(0, Math.min(100, Number(bbLatest.modulationPct)))
        : null;
      const burnerOn = Boolean(bbLatest.burnerOn);
      const loadRatio = modPct != null ? Math.max(0.15, Math.min(1, modPct / 100)) : 0.4;
      let estReturnC = measuredRetC;
      if (estReturnC == null && burnerOn && flowC != null) {
        if (bbLatest.heatingActive) {
          const effDt = 11 * Math.max(0.55, Math.min(1.0, 0.55 + 0.45 * loadRatio));
          estReturnC = Number(Math.max(indoorNow + 0.5, flowC - effDt).toFixed(1));
        } else if (bbLatest.dhwActive) {
          estReturnC = Number(Math.max(25, flowC - 12).toFixed(1));
        } else {
          estReturnC = Number(Math.max(indoorNow + 0.5, flowC - 9).toFixed(1));
        }
      }
      const designDeltaTC = (flowC != null && estReturnC != null)
        ? Math.max(2, flowC - estReturnC)
        : 11;
      const rawElecKw = bbLatest.elecKw != null && Number.isFinite(Number(bbLatest.elecKw)) && Number(bbLatest.elecKw) >= 0
        ? Number(bbLatest.elecKw)
        : null;
      const rawThermalKw = bbLatest.thermalKw != null && Number.isFinite(Number(bbLatest.thermalKw)) && Number(bbLatest.thermalKw) >= 0
        ? Number(bbLatest.thermalKw)
        : null;
      const elecKw = rawElecKw != null ? Number(rawElecKw.toFixed(2)) : null;
      const thermalKw = rawThermalKw != null ? Number(rawThermalKw.toFixed(2)) : null;
      const maxChKw = Number(specs.maxChKw || 24);
      let efficiencyPct = null;
      let grossKw = 0;
      let netKw = 0;
      let liveCop = null;
      let liveCopSource = null;
      let condensing = null;

      if (heatingSource === "heat_pump") {
        const wOut = this.weather?.getData?.()?.current?.tempC ?? 7;
        const copFlowC = flowC ?? this.getEffectiveFlatProfile()?.boilerFlowTempC ?? 45;
        if (rawThermalKw != null && rawElecKw != null && rawElecKw >= 0.05 && rawThermalKw > 0) {
          liveCop = Number(Math.max(0.5, Math.min(10.0, rawThermalKw / rawElecKw)).toFixed(2));
          liveCopSource = "measured";
        } else {
          liveCop = computeHeatPumpCop(wOut, copFlowC);
          liveCopSource = "carnot_model";
        }
        if (thermalKw != null) {
          netKw = burnerOn || thermalKw > 0 ? thermalKw : 0;
        } else if (elecKw != null && burnerOn) {
          netKw = Number((elecKw * liveCop).toFixed(2));
        } else if (burnerOn && modPct != null) {
          netKw = Number(((modPct / 100) * maxChKw).toFixed(2));
        }
        if (elecKw != null) {
          grossKw = elecKw;
        } else if (netKw > 0 && liveCop > 0) {
          grossKw = Number((netKw / liveCop).toFixed(2));
        }
      } else if (heatingSource === "electric_direct") {
        efficiencyPct = burnerOn ? 100 : null;
        grossKw = elecKw != null
          ? elecKw
          : ((burnerOn && modPct != null) ? Number(((modPct / 100) * maxChKw).toFixed(2)) : 0);
        netKw = thermalKw != null ? thermalKw : grossKw;
      } else {
        efficiencyPct = (burnerOn && flowC != null)
          ? computeBoilerCondensingEfficiency(flowC, {
              controlType: bbCfg.autoModulateFlow ? "modulating" : (specs.controlType || "relay_tpi"),
              regime: "nominal",
              loadRatio,
              designDeltaTC,
            })
          : null;
        grossKw = (burnerOn && modPct != null)
          ? Number(((modPct / 100) * maxChKw).toFixed(2))
          : 0;
        netKw = (grossKw > 0 && efficiencyPct != null)
          ? Number((grossKw * (efficiencyPct / 100)).toFixed(2))
          : (burnerOn && thermalKw != null ? thermalKw : 0);
        condensing = (burnerOn && estReturnC != null) ? estReturnC < 54.0 : null;
      }
      const mode = burnerOn
        ? (bbLatest.dhwActive ? "dhw" : (bbLatest.heatingActive ? "heating" : "burner"))
        : (bbLatest.heatingActive ? "pump_purge" : "standby");
      const nowTs = Date.now();
      if (!this._boilerLiveRollup || (nowTs - this._boilerLiveRollup.at) >= 60_000) {
        try {
          const bbProto = bbCfg.protocol || "ems_esp";
          const rows24h = this.db.getBoilerTelemetrySince?.(nowTs - 86400_000, 5000) || [];
          const stats24h = computeBoilerPeriodStats(rows24h, { protocol: bbProto });
          const rows1h = rows24h.filter((r) => Number(r.ts) >= nowTs - 3600_000);
          const stats1h = computeBoilerPeriodStats(rows1h, { protocol: bbProto });
          this._boilerLiveRollup = {
            at: nowTs,
            condensingPct24h: stats24h.condensingPct,
            startsLastHour: rows1h.length >= 2 ? stats1h.heatStartsDelta : null,
            startsPerHour24h: stats24h.startsPerHour,
          };
        } catch {
          this._boilerLiveRollup = { at: nowTs, condensingPct24h: null, startsLastHour: null, startsPerHour24h: null };
        }
      }
      liveMetrics = {
        burnerOn,
        flowTempC: flowC,
        returnTempC: measuredRetC,
        estReturnTempC: estReturnC,
        returnIsEstimated: measuredRetC == null && estReturnC != null,
        condensing,
        efficiencyPct,
        liveCop,
        liveCopSource,
        elecKw,
        thermalKw,
        modulationPct: modPct,
        grossKw,
        netKw,
        mode,
        pressureBar: bbLatest.pressureBar != null && Number.isFinite(Number(bbLatest.pressureBar))
          ? Number(bbLatest.pressureBar)
          : null,
        faultCode: bbLatest.faultCode || null,
        exhaustTempC: bbLatest.exhaustTempC != null && Number.isFinite(Number(bbLatest.exhaustTempC))
          ? Number(bbLatest.exhaustTempC)
          : null,
        selFlowTempC: bbLatest.selFlowTempC != null && Number.isFinite(Number(bbLatest.selFlowTempC))
          ? Number(bbLatest.selFlowTempC)
          : null,
        pumpModPct: bbLatest.pumpModPct != null && Number.isFinite(Number(bbLatest.pumpModPct))
          ? Number(bbLatest.pumpModPct)
          : null,
        gasMeterHeatKwh: bbLatest.gasMeterHeatKwh != null && Number.isFinite(Number(bbLatest.gasMeterHeatKwh))
          ? Number(bbLatest.gasMeterHeatKwh)
          : null,
        nrgHeatKwh: bbLatest.nrgHeatKwh != null && Number.isFinite(Number(bbLatest.nrgHeatKwh))
          ? Number(bbLatest.nrgHeatKwh)
          : null,
        heatStarts: bbLatest.heatStarts != null && Number.isFinite(Number(bbLatest.heatStarts))
          ? Math.round(Number(bbLatest.heatStarts))
          : null,
        startsLastHour: this._boilerLiveRollup?.startsLastHour ?? null,
        startsPerHour24h: this._boilerLiveRollup?.startsPerHour24h ?? null,
        condensingPct24h: heatingSource === "gas_boiler" ? (this._boilerLiveRollup?.condensingPct24h ?? null) : null,
        updatedAt: bbLatest.ts || null,
      };
    }
    return {
      mqtt: this.mqttClient ? this.mqttClient.getStatus() : { enabled: Boolean(this.config.bridges?.mqtt?.enabled), connected: false },
      boilerBus: {
        ...bbStatus,
        autoModulateFlow: Boolean(bbCfg.autoModulateFlow),
        minFlowC: Number(bbCfg.minFlowC ?? 38),
        maxFlowC: Number(bbCfg.maxFlowC ?? 68),
        recommendedFlow,
        liveMetrics,
      },
      localMeter: { ...this.localMeter.getStatus(), solarDump, legionellaAdvisory },
      ha: this.haBridge.getStatus(),
    };
  }

  async prepareShutdown() {
    const ops = [];
    // 0. Flush throttled in-memory 2R2C EKF + VTT dry-delay states so restarts never lose progress
    for (const [nodeId, st] of this.ekfStates.entries()) {
      try { this.db.saveEkfState?.(nodeId, st); } catch {}
    }
    // 1. Revert any temporary elevated valve_exercise setpoints back to normal schedule target
    for (const [nodeId] of this.valveExercise.entries()) {
      const sched = this.getScheduleEvaluation(new Date(), { dryRun: true });
      const room = this.getRoomConfig(nodeId);
      const safeTarget = Math.max(
        this.config.temperatures?.frostMinC ?? 8,
        Math.min(22, roundHalf((sched.currentBlock?.targetC ?? this.config.temperatures?.ecoC ?? 18) + room.offsetC))
      );
      ops.push(this.matter?.setTargetTemperature?.(safeTarget, { nodeId, source: "shutdown_revert" }).catch(() => {}));
    }
    this.valveExercise.clear();
    // 2. Best-effort reset of EMS-ESP / OpenTherm flow temp back to safe baseline (e.g. 55°C)
    if (this.boilerBus?.lastCommandedFlowC != null) {
      ops.push(this.boilerBus.revertToFailSafeFlow(this.config.flatProfile?.boilerFlowTempC ?? 55, { allowDisabled: true }).catch(() => {}));
    }
    if (ops.length > 0) {
      await Promise.allSettled(ops);
    }
  }

  start() {
    this.seedTempBuffersFromDb();
    this.startBridges();
    this.timer = setInterval(() => this.evaluateAndApply("tick"), 30 * 1000);
    this.timer.unref?.();
    this.logTimer = setInterval(() => this.logTelemetrySnapshot(), 2 * 60 * 1000);
    this.logTimer.unref?.();
    this.pruneTimer = setInterval(() => {
      this.db.pruneBoilerAndMpcData?.(60, 30);
      this.db.checkpoint?.();
      if (this.config.smartMeter?.autoCalibrateBoilerKw !== false) {
        try {
          this.runPhysicsCalibration();
        } catch {}
      }
      if (this.config.bridges?.octopus?.enabled && this.config.bridges.octopus.apiKey && this.config.bridges.octopus.accountNumber) {
        this.syncOctopusTariffs().catch(() => {});
      }
      if (Date.now() - this.lastIntegrityCheckAt >= 7 * 24 * 60 * 60 * 1000) {
        this.runDbIntegrityCheck();
      }
    }, 24 * 60 * 60 * 1000);
    this.pruneTimer.unref?.();

    this.startupTimer = setTimeout(() => {
      this.runDbIntegrityCheck();
      if (
        (this.config.energy?.heatingSource || "gas_boiler") === "gas_boiler" &&
        !Array.isArray(this.config.energy?.learned?.diurnalElecKw)
      ) {
        try {
          this.runEkfIdentification();
        } catch {}
      }
      this.evaluateAndApply("startup");
      this.logTelemetrySnapshot();
      if (this.config.bridges?.octopus?.enabled && this.config.bridges.octopus.apiKey && this.config.bridges.octopus.accountNumber) {
        this.syncOctopusTariffs().catch(() => {});
      }
    }, 3000);
    this.startupTimer.unref?.();
  }

  stop() {
    this.stopBridges();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.logTimer) { clearInterval(this.logTimer); this.logTimer = null; }
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null; }
    if (this.startupTimer) { clearTimeout(this.startupTimer); this.startupTimer = null; }
    for (const { emitter, event, fn } of this._listeners) {
      try { emitter.off?.(event, fn); } catch {}
    }
    this._listeners = [];
  }

  getConfig() {
    return this.config;
  }

  getPublicConfig() {
    return redactConfigSecrets(this.config, { includeFlags: true });
  }

  saveSmartMeterPatch(patch) {
    this.config = this.db.saveConfig(deepMerge(this.config, patch));
    this.configRevision++;
    if (patch && typeof patch === "object" && ("energy" in patch || "flatProfile" in patch)) {
      this._invalidateEmpcPlanCache();
    }
    this._invalidateAnalyticsCache();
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

  runPhysicsCalibration({ now = Date.now(), force = false } = {}) {
    const thermal = this.getEffectiveThermalRates();
    const isGasHeating = (this.config.energy?.heatingSource || "gas_boiler") === "gas_boiler";
    if (this.smartMeter?.runPhysicsCalibration) {
      const res = this.smartMeter.runPhysicsCalibration({
        nowMs: now,
        nodeId: this.getPrimaryNodeId(),
        thermal,
        force,
      });
      const needsDiurnalProfile = isGasHeating && !Array.isArray(this.config.energy?.learned?.diurnalElecKw);
      if (force || !res?.skippedStaticBatch || !isGasHeating || needsDiurnalProfile) {
        res.ekf = this.runEkfIdentification({ now, force });
      }
      this._invalidateAnalyticsCache();
      return res;
    }
    const nid = this.getPrimaryNodeId();
    const since14d = now - 14 * 86400 * 1000;
    const since60d = now - 60 * 86400 * 1000;
    let gas14d = [];
    if (isGasHeating) {
      const gasBounds = resolveFuelWatermarkBounds(this.db, this.config.smartMeter || {}, "gas");
      const rawGas14d = this.db.getMeterReadingsSince?.("gas", since14d) || [];
      gas14d = filterPublishedMeterRows(rawGas14d, gasBounds);
    }
    const th14d = this.db.getReadingsSince?.(since14d, 12000, nid) || [];
    const thermalSamples = this.db.getThermalSamplesSince?.(since60d) || [];
    const boilerTelemetry = isGasHeating
      ? (this.db.getBoilerTelemetrySince?.(since14d, 60000) || [])
      : [];
    const boilerProtocol = this.config.bridges?.boilerBus?.protocol || "ems_esp";

    const calRes = runRecursiveCalibration({
      gasMeterReadings: gas14d,
      boilerTelemetry,
      boilerProtocol,
      thermostatReadings: th14d,
      thermalSamples,
      flatProfile: this.config.flatProfile,
      energyCfg: this.config.energy,
      thermal,
      timezone: this.config.location?.timezone || "Europe/London",
      now,
      force,
    });
    if (calRes.skippedStaticBatch && isGasHeating) {
      let ekfRes = null;
      if (!Array.isArray(this.config.energy?.learned?.diurnalElecKw)) {
        ekfRes = this.runEkfIdentification({ now, force });
      }
      return {
        ok: true,
        changed: false,
        skippedStaticBatch: true,
        calibratedKw: this.config.energy?.boilerOutputKw ?? null,
        learned: this.config.energy?.learned,
        diagnostics: calRes.diagnostics,
        ...(ekfRes ? { ekf: ekfRes } : {}),
        summaryNotes: calRes.summaryNotes,
      };
    }
    const hasEvidence = calRes.diagnostics.evaluatedSlots >= 6 || calRes.diagnostics.envelope.settledSamples >= 6;
    if (calRes.changed || hasEvidence) {
      this.saveSmartMeterPatch({ energy: calRes.energyPatch });
    }
    if (calRes.changed && calRes.summaryNotes.length > 0) {
      const accTag = calRes.diagnostics.accuracyPct != null
        ? ` · OOS accuracy ${calRes.diagnostics.accuracyPct}% (30m MAE ${calRes.diagnostics.maeKwhPerSlot} kWh)`
        : "";
      this.db.logEvent("system", "Adaptive physics model updated", `${calRes.summaryNotes.join(" · ")}${accTag}`);
    }
    const ekfRes = this.runEkfIdentification({ now, force });
    return {
      ok: true,
      changed: calRes.changed,
      calibratedKw: calRes.energyPatch.boilerOutputKw ?? null,
      learned: calRes.energyPatch.learned,
      diagnostics: calRes.diagnostics,
      ekf: ekfRes,
      summaryNotes: calRes.summaryNotes,
    };
  }

  // --- v3.0.0 Pillar 1 (2R2C EKF-MLE) & Pillar 6 (VTT Mould / Operative Comfort) ---

  _resolveScheduledInternalGainKw({
    ts = Date.now(),
    isHome = true,
    occupancyProb = null,
    includeLiveCad = false,
    params = null,
  } = {}) {
    const heatingSource = this.config.energy?.heatingSource || "gas_boiler";
    const diurnalElecKw = this.config.energy?.learned?.diurnalElecKw || null;
    const timezone = this.config.location?.timezone || "Europe/London";
    const liveCad = includeLiveCad && this._latestGlowCadElecPower
      && Math.abs(ts - this._latestGlowCadElecPower.ts) <= 10 * 60 * 1000
      ? this._latestGlowCadElecPower.watts
      : null;
    return computeScheduledInternalGainKw({
      ts,
      timezone,
      flatProfile: this.getEffectiveFlatProfile(),
      params,
      isHome,
      occupancyProb,
      diurnalElecKw,
      liveElecWatts: liveCad,
      heatingSource,
    });
  }

  ensureEkfState(nodeId = null, { allowReplay = true } = {}) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    if (this.ekfStates.has(id)) return this.ekfStates.get(id);

    const saved = this.db.getEkfState?.(id);
    if (saved && Number.isFinite(saved.tAir) && Number.isFinite(saved.tEnv)) {
      this.ekfStates.set(id, saved);
      return saved;
    }

    const thermal = this.getEffectiveThermalRates();
    const warmParams = this.config.energy?.learned?.ekfParams || warmStartEkfParams({
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      thermal,
    });

    if (allowReplay && typeof this.db.getReadingsSince === "function") {
      const since72h = Date.now() - 72 * 3600 * 1000;
      const hist = this.db.getReadingsSince(since72h, 2400, id);
      if (hist.length >= 4) {
        const isGasHeating = (this.config.energy?.heatingSource || "gas_boiler") === "gas_boiler";
        const boilerTelemetry = isGasHeating
          ? (this.db.getBoilerTelemetrySince?.(since72h, 15000) || [])
          : [];
        const replayed = replayHistoryIntoEkf({
          readings: hist,
          boilerTelemetry,
          boilerProtocol: this.config.bridges?.boilerBus?.protocol || "ems_esp",
          params: warmParams,
          flatProfile: this.getEffectiveFlatProfile(),
          energyCfg: this.config.energy,
          thermal,
          diurnalElecKw: this.config.energy?.learned?.diurnalElecKw || null,
          timezone: this.config.location?.timezone || "Europe/London",
          dynamicInternalGains: true,
          enableDisturbance: true,
        });
        this.ekfStates.set(id, replayed.state);
        try { this.db.saveEkfState?.(id, replayed.state); } catch {}
        this.ekfLastSavedAt.set(id, Date.now());
        return replayed.state;
      }
    }

    const mState = this.getRoomState(id);
    const wData = this.weather?.getData?.();
    const init = createEkfState({
      tAirC: mState?.temperatureC ?? 19.5,
      outdoorC: wData?.current?.tempC ?? 7.0,
      ts: Date.now(),
      params: warmParams,
      enableDisturbance: true,
    });
    this.ekfStates.set(id, init);
    return init;
  }

  _onBoilerBusTelemetry(norm) {
    if (!norm || !Number.isFinite(Number(norm.ts))) return;
    const ts = Number(norm.ts);
    const h = this._boilerHydronic;
    const pState = this.getRoomState(this.getPrimaryNodeId());
    const wData = this.weather?.getData?.();
    const burnerNetKw = estimateNetHeatingPowerKw({
      mode: "heat",
      indoor_c: pState?.temperatureC ?? null,
      target_c: pState?.targetC ?? null,
      outdoor_c: wData?.current?.tempC ?? null,
      heating_inferred: norm.heatingActive && norm.burnerOn && !norm.dhwActive ? 1 : 0,
    }, {
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      boilerTelemetry: norm,
    });

    if (h.ts != null && ts > h.ts) {
      const dtMs = ts - h.ts;
      if (dtMs <= 10 * 60 * 1000) {
        const dtHr = dtMs / 3600000;
        const s = stepHydronicEmitterKw(h.qEmitKw, h.lastBurnerNetKw, dtHr, DEFAULT_HYDRONIC_TAU_HOURS);
        h.qEmitKw = s.nextEmitKw;
        h.energySumKwh += s.avgEmitKw * dtHr;
        h.durationHr += dtHr;
      } else {
        const s = stepHydronicEmitterKw(h.qEmitKw, 0, Math.min(2, dtMs / 3600000), DEFAULT_HYDRONIC_TAU_HOURS);
        h.qEmitKw = s.nextEmitKw;
        h.energySumKwh = 0;
        h.durationHr = 0;
      }
    } else if (h.ts == null) {
      const primaryEkf = this.ekfStates.get(this.getPrimaryNodeId());
      if (primaryEkf && Number.isFinite(Number(primaryEkf.qEmitKw)) && Number(primaryEkf.qEmitKw) > 0) {
        h.qEmitKw = Number(primaryEkf.qEmitKw);
      }
    }
    h.lastBurnerNetKw = burnerNetKw;
    h.ts = ts;
  }

  updateEkfAndVtt(state, nodeId = null, now = Date.now()) {
    if (!state || !Number.isFinite(state.temperatureC)) return null;
    const id = Number(nodeId ?? state.nodeId ?? this.getPrimaryNodeId());
    const prev = this.ensureEkfState(id);
    const wData = this.weather?.getData?.();
    const outdoorC = wData?.current?.tempC ?? 7.0;
    const windKmh = wData?.current?.windKmh ?? 0;
    const windDir = wData?.current?.windDir ?? null;
    const solarWm2 = wData?.exposure?.currentTiltedWm2 ?? wData?.current?.directWm2 ?? 0;
    const fp = this.getEffectiveFlatProfile();
    const isWinOpen = this.isWindowOpenForRoom(id, now);
    const isHomeNow = this.presence?.getState ? this.getEffectivePresenceState(now)?.isHome !== false : true;
    const qIntKw = this._resolveScheduledInternalGainKw({
      ts: now,
      isHome: isHomeNow,
      includeLiveCad: true,
      params: prev.params,
    });

    const bbHealthy = Boolean(this.config.bridges?.boilerBus?.enabled && this.boilerBus?.checkFailSafe?.(now)?.healthy);
    const isPrimaryRoom = id === this.getPrimaryNodeId();
    const isRelayTpiBus = bbHealthy
      && !this.config.bridges?.boilerBus?.autoModulateFlow
      && (this.config.energy?.boiler?.controlType || "relay_tpi") === "relay_tpi";

    let pHeatNetKw;
    let nextQEmitKw;
    if (bbHealthy && this.boilerBus?.latest) {
      const h = this._boilerHydronic;
      if (isPrimaryRoom && h.ts != null && now > h.ts && (now - h.ts) <= 5 * 60 * 1000) {
        const tailHr = (now - h.ts) / 3600000;
        const s = stepHydronicEmitterKw(h.qEmitKw, h.lastBurnerNetKw, tailHr, DEFAULT_HYDRONIC_TAU_HOURS);
        h.qEmitKw = s.nextEmitKw;
        h.energySumKwh += s.avgEmitKw * tailHr;
        h.durationHr += tailHr;
        h.ts = now;
      }
      if (h.durationHr > 1e-6) {
        pHeatNetKw = h.energySumKwh / h.durationHr;
        nextQEmitKw = h.qEmitKw;
        if (isPrimaryRoom) {
          h.energySumKwh = 0;
          h.durationHr = 0;
        }
      } else {
        const instBurnerNetKw = estimateNetHeatingPowerKw({
          indoor_c: state.temperatureC,
          target_c: state.targetC,
          outdoor_c: outdoorC,
          wind_kmh: windKmh,
          wind_dir: windDir,
          solar_wm2: solarWm2,
          mode: state.mode,
          reason: isWinOpen ? "open_window" : null,
          pi_heating_demand: state.piHeatingDemand,
          heating_inferred: this.isHeatingInferred(state, id) ? 1 : 0,
        }, {
          flatProfile: fp,
          energyCfg: this.config.energy,
          params: prev.params,
          boilerTelemetry: this.boilerBus.latest,
          qIntKw,
        });
        const dtHr = Math.max(0, Math.min(1, (now - (prev.ts || now)) / 3600000));
        const seedEmit = Number.isFinite(Number(prev.qEmitKw)) ? Number(prev.qEmitKw) : h.qEmitKw;
        const s = stepHydronicEmitterKw(seedEmit, instBurnerNetKw, dtHr, DEFAULT_HYDRONIC_TAU_HOURS);
        pHeatNetKw = s.avgEmitKw;
        nextQEmitKw = s.nextEmitKw;
        if (isPrimaryRoom) {
          h.qEmitKw = s.nextEmitKw;
          h.lastBurnerNetKw = instBurnerNetKw;
          h.ts = now;
        }
      }
    } else {
      pHeatNetKw = estimateNetHeatingPowerKw({
        indoor_c: state.temperatureC,
        target_c: state.targetC,
        outdoor_c: outdoorC,
        wind_kmh: windKmh,
        wind_dir: windDir,
        solar_wm2: solarWm2,
        mode: state.mode,
        reason: isWinOpen ? "open_window" : null,
        pi_heating_demand: state.piHeatingDemand,
        heating_inferred: this.isHeatingInferred(state, id) ? 1 : 0,
      }, {
        flatProfile: fp,
        energyCfg: this.config.energy,
        params: prev.params,
        boilerTelemetry: null,
        qIntKw,
      });
      nextQEmitKw = pHeatNetKw;
    }

    // Gate EKF measurement update strictly on fresh temperature reports (predict-only on non-temp events)
    const hasTempTs = Number.isFinite(state.lastTempReportAt);
    const prevRefTempTs = prev.lastTempReportAt ?? prev.lastObsTs ?? null;
    const isFreshTemp = !hasTempTs || prevRefTempTs == null || state.lastTempReportAt > prevRefTempTs;
    const step = stepEkf2R2C(prev, {
      ts: now,
      tAirObs: isFreshTemp ? state.temperatureC : null,
      outdoorC,
      windKmh,
      windDir,
      solarWm2,
      pHeatNetKw,
      qEmitKw: nextQEmitKw,
      qIntKw,
      reason: isWinOpen ? "open_window" : null,
      hasMeasuredHeat: bbHealthy,
      isRelayTpiBus,
    }, prev.params, { flatProfile: fp, enableDisturbance: true });

    const nextState = {
      ...step.state,
      lastTempReportAt: hasTempTs ? state.lastTempReportAt : (prev.lastTempReportAt ?? null),
    };
    if (hasTempTs && Number.isFinite(nextState.lastObsTs)) {
      nextState.lastObsTs = Math.min(nextState.lastObsTs, state.lastTempReportAt);
    }

    // Advance Pillar 6 VTT Mould Growth Index using dynamic wall surface temp T_surf(T_env, T_air, T_out)
    if (Number.isFinite(state.humidityPct)) {
      const prevVttTs = prev.vttUpdatedTs ?? prev.ts ?? now;
      const dtHours = Math.max(0, Math.min(24, (now - prevVttTs) / 3600000));
      const tSurfC = computeDynamicWallSurfaceTemp({
        tAirC: state.temperatureC,
        tEnvC: nextState.tEnv,
        tOutC: outdoorC,
        flatProfile: fp,
        ekfParams: nextState.params,
      });
      const rhSurfPct = computeSurfaceRhPct(state.temperatureC, state.humidityPct, tSurfC);
      const vttRes = stepVttMouldIndex({
        prevIndex: prev.vttMouldIndex ?? 0,
        prevDryHours: prev.vttDryHours ?? 0,
        tSurfC,
        rhSurfPct,
        dtHours,
        sensitivityClass: this.config.comfort?.vttSensitivityClass || "medium_resistant",
      });
      nextState.vttMouldIndex = vttRes.index;
      nextState.vttDryHours = vttRes.dryHours;
      nextState.vttUpdatedTs = now;
    }

    this.ekfStates.set(id, nextState);
    const lastSaved = this.ekfLastSavedAt.get(id) || 0;
    if (now - lastSaved >= 5 * 60 * 1000) {
      try { this.db.saveEkfState?.(id, nextState); } catch {}
      this.ekfLastSavedAt.set(id, now);
    }
    return nextState;
  }

  runEkfIdentification({ now = Date.now(), nodeId = null, force = false } = {}) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const since14d = now - 14 * 86400 * 1000;
    const readings = this.db.getReadingsSince?.(since14d, 12000, id) || [];
    const heatingSource = this.config.energy?.heatingSource || "gas_boiler";
    const isGasHeating = heatingSource === "gas_boiler";
    const timezone = this.config.location?.timezone || "Europe/London";
    let gas = [];
    let learnedDiurnalElecKw = null;
    if (isGasHeating) {
      const gasBounds = resolveFuelWatermarkBounds(this.db, this.config.smartMeter || {}, "gas");
      const rawGas = this.db.getMeterReadingsSince?.("gas", since14d) || [];
      gas = filterPublishedMeterRows(rawGas, gasBounds);
      const elecBounds = resolveFuelWatermarkBounds(this.db, this.config.smartMeter || {}, "electricity");
      const rawElec = this.db.getMeterReadingsSince?.("electricity", since14d) || [];
      const elec = filterPublishedMeterRows(rawElec, elecBounds);
      learnedDiurnalElecKw = learnDiurnalElecHeatProfile(elec, { timezone, heatingSource });
    }
    const diurnalElecKw = isGasHeating
      ? (learnedDiurnalElecKw || this.config.energy?.learned?.diurnalElecKw || null)
      : null;
    const prior = this.ensureEkfState(id, { allowReplay: false });
    const thermal = this.getEffectiveThermalRates();
    const boilerTelemetry = isGasHeating
      ? (this.db.getBoilerTelemetrySince?.(since14d, 60000) || [])
      : [];

    const res = identifyEkf2R2C({
      readings,
      gasMeterReadings: gas,
      boilerTelemetry,
      boilerProtocol: this.config.bridges?.boilerBus?.protocol || "ems_esp",
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      thermal,
      priorEkfState: prior,
      diurnalElecKw,
      timezone,
      dynamicInternalGains: true,
      now,
      force,
    });
    if (!res.ok) return res;

    this.ekfStates.set(id, res.endState);
    if (res.skippedStaticBatch) {
      if (learnedDiurnalElecKw && !this.config.energy?.learned?.diurnalElecKw) {
        this.saveSmartMeterPatch({ energy: { learned: { diurnalElecKw: learnedDiurnalElecKw } } });
      }
      return res;
    }
    this._invalidateEmpcPlanCache();
    try { this.db.saveEkfState?.(id, res.endState); } catch {}
    this.ekfLastSavedAt.set(id, now);

    this.saveSmartMeterPatch({
      energy: {
        learned: {
          ekfParams: res.params,
          ekfHtcWPerK: res.metrics.htcWPerK,
          ekfUncertainty: res.uncertainty,
          ekfRmseC: res.prequentialRmseC,
          ekfLastIdentifiedAt: now,
          ...(isGasHeating && diurnalElecKw ? { diurnalElecKw } : (!isGasHeating ? { diurnalElecKw: null } : {})),
        },
      },
    });
    return res;
  }

  getEkfSummary(nodeId = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const st = this.ensureEkfState(id);
    const mState = this.getRoomState(id);
    const metrics = ekfParamsToPhysicalMetrics(st.params);
    const unc = this.config.energy?.learned?.ekfUncertainty || null;
    const now = Date.now();
    const isHomeNow = this.presence?.getState ? this.getEffectivePresenceState(now)?.isHome !== false : true;
    const qIntSchedKw = this._resolveScheduledInternalGainKw({
      ts: now,
      isHome: isHomeNow,
      includeLiveCad: true,
      params: st.params,
    });
    const { minQDistKw, maxQDistKw } = resolveDisturbanceBounds(this.getEffectiveFlatProfile());
    const qDistKw = Number(Math.max(minQDistKw, Math.min(maxQDistKw, Number(st.qDistKw) || 0)).toFixed(3));
    const qIntEffectiveKw = Number(Math.max(0.05, qIntSchedKw + qDistKw).toFixed(3));
    const isGasHeating = (this.config.energy?.heatingSource || "gas_boiler") === "gas_boiler";
    const elecHeatProfileLearned = Boolean(
      isGasHeating &&
      Array.isArray(this.config.energy?.learned?.diurnalElecKw) &&
      this.config.energy.learned.diurnalElecKw.length === 24
    );
    let innC = st.lastInnovationC != null && Number.isFinite(Number(st.lastInnovationC)) ? Number(st.lastInnovationC) : null;
    let z = st.lastInnovationZ != null && Number.isFinite(Number(st.lastInnovationZ)) ? Number(st.lastInnovationZ) : null;
    if (z === null) {
      if (Number.isFinite(mState?.temperatureC) && Number.isFinite(st.tAir)) {
        const p00 = Number(st.P?.[0]?.[0]);
        const priorVar = Math.max(0.01, Number.isFinite(p00) ? p00 : 0.16) + 0.0225;
        innC = Number((Number(mState.temperatureC) - Number(st.tAir)).toFixed(3));
        z = Number((innC / Math.sqrt(priorVar)).toFixed(2));
      } else {
        innC = 0;
        z = 0;
      }
    } else if (innC === null) {
      innC = 0;
    }
    return {
      nodeId: id,
      tAirC: Number((st.tAir ?? 0).toFixed(2)),
      tEnvC: Number((st.tEnv ?? 0).toFixed(2)),
      ...metrics,
      qIntSchedKw,
      qDistKw,
      qIntEffectiveKw,
      elecHeatProfileLearned,
      htcCi95: unc?.htcCi95 ?? null,
      cEnvCi95: unc?.cEnvCi95 ?? null,
      aSolCi95: unc?.aSolCi95 ?? null,
      kWindCi95: unc?.kWindCi95 ?? null,
      lastInnovationC: innC,
      lastInnovationZ: z,
      healthy: Number.isFinite(z) && Math.abs(z) < 3.5,
      rmseC: this.config.energy?.learned?.ekfRmseC ?? null,
      lastIdentifiedAt: this.config.energy?.learned?.ekfLastIdentifiedAt ?? null,
    };
  }

  getHygrothermalStatus(nodeId = null, mStateOverride = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const mState = mStateOverride || this.getRoomState(id);
    const wData = this.weather?.getData?.();
    const st = this.ensureEkfState(id);
    return evaluateHygrothermalState({
      tAirC: mState?.temperatureC ?? null,
      rhAirPct: mState?.humidityPct ?? null,
      tEnvC: st?.tEnv ?? null,
      tOutC: wData?.current?.tempC ?? null,
      vttMouldIndex: st?.vttMouldIndex ?? 0,
      flatProfile: this.getEffectiveFlatProfile(),
      comfortCfg: this.config.comfort || {},
      ekfParams: st?.params ?? null,
      locale: this.config.locale,
    });
  }

  predictEkfTrajectory(forecastSteps = [], nodeId = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const st = this.ensureEkfState(id);
    return predictTrajectory2R2C({
      startState: st,
      params: st.params,
      forecastSteps,
      flatProfile: this.getEffectiveFlatProfile(),
    });
  }

  // --- v3.0.0 Pillar 2 (Receding-Horizon eMPC), Pillar 5 (CUSUM FDD), Pillar 7 (Occupancy Learning) ---

  resolveEmpcForecastContext(nodeId = null, now = Date.now()) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const ov = this.getRoomOverrides(id);
    const rawMode = this.config.mode?.activeMode || "auto";
    const modeUntilRaw = this.config.mode?.modeUntil || null;
    const modeUntilMs = modeUntilRaw ? Date.parse(String(modeUntilRaw)) : NaN;
    const holidayReturnRaw = this.config.mode?.holidayReturnAt || null;
    const holidayReturnMs = holidayReturnRaw ? Date.parse(String(holidayReturnRaw)) : NaN;

    const modeExpired = rawMode !== "auto" && (
      (Number.isFinite(modeUntilMs) && now >= modeUntilMs) ||
      (rawMode === "holiday" && Number.isFinite(holidayReturnMs) && now >= holidayReturnMs)
    );
    const effectiveMode = modeExpired ? "auto" : rawMode;
    const localOpenWindow = ov.openWindow && now < ov.openWindow.expiresAt ? ov.openWindow : null;
    const haWindowOpen = this.isHaWindowContactOpen(now);
    const pauseMin = Math.max(5, Number(this.config.openWindow?.pauseMinutes ?? 20));
    const activeOpenWindow = localOpenWindow || (haWindowOpen
      ? { detectedAt: now, expiresAt: now + pauseMin * 60 * 1000, haContact: true }
      : null);
    const activeBoost = ov.boost && now < ov.boost.expiresAt ? ov.boost : null;
    const activeHold = ov.manualHold && now < ov.manualHold.expiresAt ? ov.manualHold : null;
    const forceAway = Boolean(this.config.presence?.enabled !== false && this.config.presence?.forceState === "away");

    let forecastMode = "auto";
    let forecastModeUntil = null;
    if (effectiveMode === "off") {
      forecastMode = "off";
      forecastModeUntil = Number.isFinite(modeUntilMs) ? new Date(modeUntilMs).toISOString() : null;
    } else if (activeOpenWindow) {
      forecastMode = "open_window";
      forecastModeUntil = activeOpenWindow.haContact ? null : new Date(activeOpenWindow.expiresAt).toISOString();
    } else if (activeBoost) {
      forecastMode = "boost";
      forecastModeUntil = new Date(activeBoost.expiresAt).toISOString();
    } else if (activeHold) {
      forecastMode = "manual_hold";
      forecastModeUntil = new Date(activeHold.expiresAt).toISOString();
    } else if (effectiveMode === "holiday") {
      forecastMode = "holiday";
      if (Number.isFinite(holidayReturnMs)) forecastModeUntil = new Date(holidayReturnMs).toISOString();
      else if (Number.isFinite(modeUntilMs)) forecastModeUntil = new Date(modeUntilMs).toISOString();
    } else if (forceAway) {
      forecastMode = "away_forced";
    } else if (effectiveMode === "eco") {
      forecastMode = "eco";
      forecastModeUntil = Number.isFinite(modeUntilMs) ? new Date(modeUntilMs).toISOString() : null;
    }

    return {
      id,
      rawMode,
      modeUntilMs,
      holidayReturnMs,
      activeOpenWindow,
      activeBoost,
      activeHold,
      forceAway,
      forecastMode,
      forecastModeUntil,
    };
  }

  buildEmpcHorizonSteps(nodeId = null, { now = Date.now(), horizonHours = 24 } = {}) {
    const ctx = this.resolveEmpcForecastContext(nodeId, now);
    const { id, rawMode, modeUntilMs, holidayReturnMs, activeOpenWindow, activeBoost, activeHold, forceAway } = ctx;
    const room = this.getRoomConfig(id);
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const ecoC = Number(this.config.temperatures?.ecoC ?? 18.5);
    const holidayC = Number(this.config.temperatures?.holidayC ?? 14.0);
    const awayC = Number(this.config.temperatures?.awayC ?? 16.0);
    const dayC = Number(this.config.temperatures?.dayC ?? 21.0);
    const ekfSt = this.ensureEkfState(id);
    const mState = this.getRoomState(id);
    const curAirC = Number(mState?.temperatureC ?? ekfSt?.tAir ?? 20.0);
    const safeToBlockHeat = !Number.isFinite(curAirC) || curAirC > frostC + 1.5;

    const wData = this.weather?.getData?.();
    // Read WeatherService's actual `upcoming` array (snake_case) with fallback to camelCase `hourly`
    const hourly = Array.isArray(wData?.upcoming) && wData.upcoming.length > 0
      ? wData.upcoming
      : (Array.isArray(wData?.hourly) ? wData.hourly : []);
    const fp = this.getEffectiveFlatProfile();
    const walls = parseExposedWalls(fp?.exposedWalls);
    const loc = wData?.location || this.config.location || {};
    const lat = loc.latitude != null && Number.isFinite(Number(loc.latitude)) ? Number(loc.latitude) : 51.5014;
    const lon = loc.longitude != null && Number.isFinite(Number(loc.longitude)) ? Number(loc.longitude) : -0.1419;
    const timezone = this.config.location?.timezone || "Europe/London";
    const gridSlots = Array.isArray(this.grid?.getData?.()?.upcomingSlots) ? this.grid.getData().upcomingSlots : [];
    const fallbackOut = wData?.current?.tempC ?? 7.0;
    const fallbackWind = wData?.current?.windKmh ?? 10;
    const fallbackWindDir = wData?.current?.windDir ?? null;
    const fallbackGco2 = this.grid?.getData?.()?.currentGco2 ?? 150;
    const isGas = (this.config.energy?.heatingSource || "gas_boiler") === "gas_boiler";
    const opBoostEnabled = Boolean(this.config.comfort?.operativeBoostEnabled);
    const opBoostMaxC = this.config.comfort?.operativeBoostMaxC ?? 0.5;
    const pStateNow = this.presence?.getState ? this.getEffectivePresenceState(now) : { isHome: true };
    const occHist = this.occupancyHistogram && (this.occupancyHistogram.distinctDays || 0) >= 7
      ? this.occupancyHistogram
      : null;
    const { minQDistKw, maxQDistKw } = resolveDisturbanceBounds(fp);
    const qDist0 = Math.max(minQDistKw, Math.min(maxQDistKw, Number(ekfSt?.qDistKw) || 0));
    const areaM2 = Math.max(20, Number(fp?.floorAreaM2 ?? 60));
    const maxTotalIntKw = Math.min(3.5, Math.max(1.2, areaM2 * 0.04));

    const stepCount = Math.max(8, Math.min(96, Math.round(horizonHours * 4)));
    const steps = [];
    for (let k = 0; k < stepCount; k++) {
      const ts = now + k * 15 * 60 * 1000;
      const dObj = new Date(ts);
      // Step k drives xAir[k + 1] at interval end (ts + 15m), so evaluate schedule target at ts + 15m (strictly dryRun!)
      const sched = this.getScheduleEvaluation(new Date(ts + 15 * 60 * 1000), { dryRun: true });
      const schedTargetC = Math.max(frostC, Math.min(26, roundHalf((sched.currentBlock?.targetC ?? 20) + room.offsetC)));

      let stepMode = rawMode;
      if (rawMode !== "auto") {
        if (Number.isFinite(modeUntilMs) && ts >= modeUntilMs) {
          stepMode = "auto";
        } else if (rawMode === "holiday" && Number.isFinite(holidayReturnMs) && ts >= holidayReturnMs) {
          stepMode = "auto";
        }
      }

      // Mirror computeDecision() Priorities 1..8 so 24h forecast & cost match real control behavior
      let targetC = schedTargetC;
      let maxU = 1.0;
      let noPreheat = false;
      let isScheduleBlock = false;
      if (stepMode === "off") {
        targetC = frostC;
        if (Number.isFinite(modeUntilMs) && safeToBlockHeat) maxU = 0;
      } else if (activeOpenWindow && ts < activeOpenWindow.expiresAt) {
        targetC = frostC;
        if (safeToBlockHeat) maxU = 0;
      } else if (activeBoost && ts < activeBoost.expiresAt) {
        targetC = Math.max(frostC, Math.min(26, roundHalf(Number(activeBoost.targetC))));
      } else if (activeHold && ts < activeHold.expiresAt) {
        if (activeHold.mode === "off") {
          targetC = frostC;
          if (safeToBlockHeat) maxU = 0;
        } else {
          targetC = Math.max(frostC, Math.min(26, roundHalf(Number(activeHold.targetC ?? dayC))));
        }
      } else if (stepMode === "holiday") {
        targetC = Math.max(frostC, Math.min(26, roundHalf(holidayC)));
        // Timed holiday (modeUntil) holds strictly; holidayReturnAt intentionally allows early return pre-heating
        if (Number.isFinite(modeUntilMs) && !Number.isFinite(holidayReturnMs)) noPreheat = true;
      } else if (forceAway) {
        targetC = Math.max(frostC, Math.min(26, roundHalf(awayC)));
      } else if (stepMode === "eco") {
        targetC = Math.max(frostC, Math.min(26, roundHalf(ecoC + room.offsetC)));
        if (Number.isFinite(modeUntilMs)) noPreheat = true;
      } else {
        isScheduleBlock = true;
      }

      // Match nearest hourly weather slot by timestamp
      let outC = fallbackOut;
      let windKmh = fallbackWind;
      let windDir = fallbackWindDir;
      let solarWm2 = 0;
      if (hourly.length > 0) {
        let best = hourly[0];
        let bestDist = Math.abs(Number(best.ts) - ts);
        for (let i = 1; i < hourly.length; i++) {
          const dist = Math.abs(Number(hourly[i].ts) - ts);
          if (dist < bestDist) { best = hourly[i]; bestDist = dist; }
        }
        if (bestDist <= 3 * 3600000) {
          const bTemp = best.temp_c ?? best.tempC;
          const bWind = best.wind_kmh ?? best.windKmh;
          const bDir = best.wind_dir ?? best.windDir;
          if (bTemp != null && Number.isFinite(Number(bTemp))) outC = Number(bTemp);
          if (bWind != null && Number.isFinite(Number(bWind))) windKmh = Number(bWind);
          if (bDir != null && Number.isFinite(Number(bDir))) windDir = Number(bDir);

          const rawDni = best.dni ?? best.direct_normal_irradiance ?? best.direct_normal_irradiance_instant ?? best.dniWm2 ?? null;
          const rawDhi = best.dhi ?? best.diffuse_radiation ?? best.diffuse_radiation_instant ?? best.dhiWm2 ?? null;
          const rawGhi = best.shortwave_radiation ?? best.shortwaveWm2 ?? best.ghi ?? null;
          const rawDirect = best.direct_radiation ?? best.directWm2 ?? null;
          const canEvalMultiFacade = rawDni != null || (walls.length > 1 && rawDirect != null);
          const solarEvalTs = best.dni_is_instant === false ? ts - 1800000 : ts;
          const multiFacadeWm2 = walls.length > 0 && canEvalMultiFacade
            ? computeMultiFacadeVerticalIrradiance({
                dni: rawDni,
                dhi: rawDhi,
                ghi: rawGhi,
                directHoriz: rawDirect,
                latitude: lat,
                longitude: lon,
                utcMs: solarEvalTs,
                walls,
              })
            : null;
          const bSolar = multiFacadeWm2 !== null
            ? multiFacadeWm2
            : (best.tilted_irradiance ?? best.tiltedWm2 ?? rawDirect ?? 0);
          solarWm2 = Math.max(0, Number.isFinite(Number(bSolar)) ? Number(bSolar) : 0);
        }
      }

      // Integrate opt-in Pillar 6 Operative Cold-Wall Comfort Boost directly inside eMPC's horizon target
      // (matching Priority Rules' exact schedule >= 18.0°C gate) so chart, cost, and u0=0 shutoff stay 100% unified!
      let stepOpBoostC = 0;
      if (opBoostEnabled && isScheduleBlock && targetC >= 18.0) {
        const tAirForOp = k === 0 && Number.isFinite(curAirC) ? curAirC : targetC;
        const tWallSurfaceC = computeDynamicPlanarWallSurfaceTemp({
          tAirC: tAirForOp,
          tEnvC: ekfSt?.tEnv ?? null,
          tOutC: outC,
          flatProfile: fp,
          ekfParams: ekfSt?.params ?? null,
        });
        const op = computeOperativeComfort({
          tAirC: tAirForOp,
          tEnvC: ekfSt?.tEnv ?? null,
          tWallSurfaceC,
          operativeBoostEnabled: true,
          maxBoostC: opBoostMaxC,
        });
        if (op.operativeBoostC > 0) {
          stepOpBoostC = op.operativeBoostC;
          targetC = Math.max(frostC, Math.min(26, roundHalf(targetC + stepOpBoostC)));
        }
      }

      // Dynamic internal gains: Layer 1 scheduled diurnal/elec/occupancy + Layer 2 exponentially decaying live qDistKw
      const isAwayStep = Boolean(stepMode === "holiday" || forceAway || (k === 0 && pStateNow.isHome === false));
      let stepOccProb = null;
      if (!isAwayStep && k > 0 && occHist) {
        const locStep = getLocalNow(timezone, dObj);
        const slotIdx = Math.max(0, Math.min(95, Math.floor((locStep.hour * 60 + locStep.minute) / 15)));
        const probArr = locStep.isWeekend ? occHist.weekendProb : occHist.weekdayProb;
        if (Array.isArray(probArr) && Number.isFinite(probArr[slotIdx])) {
          stepOccProb = probArr[slotIdx];
        }
      }
      const qSchedKw = this._resolveScheduledInternalGainKw({
        ts,
        isHome: !isAwayStep,
        occupancyProb: stepOccProb,
        includeLiveCad: k === 0,
        params: ekfSt?.params || null,
      });
      const qDistStep = qDist0 * Math.exp(-((k + 0.5) * 0.25) / DEFAULT_DISTURBANCE_TAU_HOURS);
      const qIntKw = Number(Math.max(0.05, Math.min(maxTotalIntKw, qSchedKw + qDistStep)).toFixed(3));

      // Match tariff rate & regional carbon intensity for step ts
      const rateInfo = isGas
        ? this.energy?.getActiveGasUnitRatePence?.(dObj)
        : this.energy?.getActiveUnitRatePence?.(dObj);
      const unitRatePence = rateInfo?.unitRatePence ?? this.config.energy?.unitRatePence ?? 6.24;

      let gridGco2 = fallbackGco2;
      if (gridSlots.length > 0) {
        for (const gs of gridSlots) {
          const endMs = Number.isFinite(gs.toMs) && gs.toMs > gs.fromMs ? gs.toMs : gs.fromMs + 30 * 60000;
          if (ts >= gs.fromMs && ts < endMs) {
            gridGco2 = gs.gco2;
            break;
          }
        }
      }

      steps.push({
        ts,
        targetC,
        maxU,
        noPreheat,
        isAway: isAwayStep,
        operativeBoostC: stepOpBoostC,
        qIntKw,
        outdoorC: outC,
        windKmh,
        windDir,
        solarWm2,
        unitRatePence,
        gridGco2,
      });
    }
    return steps;
  }

  computeEmpcPlan(nodeId = null, { now = Date.now(), horizonHours = 24, persistShadow = false, mutateCache = true } = {}) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const ekfState = this.ensureEkfState(id);
    const frostMinC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const forecastCtx = this.resolveEmpcForecastContext(id, now);
    const steps = this.buildEmpcHorizonSteps(id, { now, horizonHours });
    const freshAction = this.lastEmpcAction &&
      this.lastEmpcAction.nodeId === id &&
      Math.abs(now - this.lastEmpcAction.updatedAt) <= 20 * 60 * 1000
      ? this.lastEmpcAction
      : null;
    const prevU0 = freshAction?.u0 ?? this.lastEmpcPlan?.u0 ?? 0;

    const bbCfg = this.config.bridges?.boilerBus || null;
    const bbHealthy = Boolean(bbCfg?.enabled && this.boilerBus?.checkFailSafe?.(now)?.healthy);
    const plan = solveRecedingHorizonEmpc({
      ekfState,
      mState: this.getRoomState(id),
      horizonSteps: steps,
      preset: this.config.control?.empcPreset || "balanced",
      carbonWeight: this.config.control?.empcCarbonWeight ?? 0.15,
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      boilerBusCfg: bbCfg,
      boilerBusHealthy: bbHealthy,
      prevU0,
      prevTargetC: freshAction?.desiredTargetC ?? null,
      prevCoastActive: Boolean(freshAction?.coastActive),
      prevScheduleTargetC: freshAction?.curTargetC ?? null,
      frostMinC,
    });

    const enrichedPlan = {
      ...plan,
      forecastMode: forecastCtx.forecastMode,
      forecastModeUntil: forecastCtx.forecastModeUntil,
      forecastTargetC: steps[0]?.targetC ?? null,
      step0OperativeBoostC: steps[0]?.operativeBoostC ?? 0,
      operativeBoostEnabled: Boolean(this.config.comfort?.operativeBoostEnabled),
    };

    if (mutateCache) {
      this.lastEmpcPlan = { ...enrichedPlan, computedAt: now, nodeId: id };
      if (plan.ok && Number.isFinite(plan.u0) && Number.isFinite(plan.desiredTargetC)) {
        this.lastEmpcAction = {
          nodeId: id,
          u0: plan.u0,
          desiredTargetC: plan.desiredTargetC,
          coastActive: Boolean(plan.coastActive),
          curTargetC: steps[0]?.targetC ?? null,
          updatedAt: now,
        };
      }
    }

    if (persistShadow && plan.ok && (now - this.lastEmpcShadowLoggedAt >= 15 * 60 * 1000)) {
      try {
        this.db.insertMpcShadowRun?.({
          ts: now,
          horizon: plan.trajectory.slice(0, 24),
          shadowCostP: plan.projectedCostPence,
          actualCostP: plan.baselineCostPence,
          shadowComfortErr: plan.comfortRmseC,
          actualComfortErr: plan.baselineComfortRmseC,
        });
        this.lastEmpcShadowLoggedAt = now;
      } catch {}
    }

    return {
      ...enrichedPlan,
      strategy: this.config.control?.strategy || "priority_rules",
      shadowSummary: this.getEmpcShadowSummary(),
    };
  }

  getEmpcShadowSummary() {
    const runs = this.db.getRecentMpcShadowRuns?.(96) || [];
    if (runs.length === 0) {
      return { runsCount: 0, avgSavingsPencePer24h: 0, avgSavingsPct: 0, avgShadowComfortRmseC: null, readyForPromotion: false };
    }
    let sumShadow = 0;
    let sumBase = 0;
    let sumErr = 0;
    let n = 0;
    for (const r of runs) {
      if (!Number.isFinite(r.shadow_cost_p) || !Number.isFinite(r.actual_cost_p)) continue;
      sumShadow += r.shadow_cost_p;
      sumBase += r.actual_cost_p;
      sumErr += Number(r.shadow_comfort_err || 0);
      n++;
    }
    if (n === 0) return { runsCount: 0, avgSavingsPencePer24h: 0, avgSavingsPct: 0, avgShadowComfortRmseC: null, readyForPromotion: false };
    const avgSavP = (sumBase - sumShadow) / n;
    const avgSavPct = sumBase > 0.5 ? ((sumBase - sumShadow) / sumBase) * 100 : 0;
    const avgErr = sumErr / n;
    return {
      runsCount: n,
      avgSavingsPencePer24h: Number(avgSavP.toFixed(1)),
      avgSavingsPct: Number(avgSavPct.toFixed(1)),
      avgShadowComfortRmseC: Number(avgErr.toFixed(3)),
      readyForPromotion: n >= 48 && avgErr <= 0.35,
    };
  }

  async setEmpcStrategy({ strategy, empcPreset = null, empcCarbonWeight = null } = {}) {
    const patch = { control: {} };
    if (strategy != null) patch.control.strategy = strategy;
    if (empcPreset != null) patch.control.empcPreset = empcPreset;
    if (empcCarbonWeight != null) patch.control.empcCarbonWeight = empcCarbonWeight;
    this.updateConfig(patch);
    this._invalidateEmpcPlanCache({ resetHistory: true });
    this.db.logEvent(
      "config",
      `Control strategy set to ${this.config.control.strategy}`,
      `Preset: ${EMPC_PRESETS[this.config.control.empcPreset]?.label || this.config.control.empcPreset}`
    );
    await this.evaluateAndApply("empc_strategy_change");
    return this.computeEmpcPlan(this.getPrimaryNodeId(), { persistShadow: false });
  }

  getOccupancyStatus(now = Date.now(), { forceRebuild = false } = {}) {
    const occCfg = this.config.occupancy || {};
    const tz = this.config.location?.timezone || "Europe/London";
    if (!this.occupancyHistogram) {
      this.occupancyHistogram = this.db.getOccupancyHistogram?.("default") || null;
    }
    if (
      occCfg.learningEnabled !== false &&
      (forceRebuild || !this.occupancyHistogram || (now - this.lastOccupancyBuiltAt >= 60 * 60 * 1000))
    ) {
      const since45d = now - 45 * 86400 * 1000;
      const readings = this.db.getReadingsSince?.(since45d, 10000, this.getPrimaryNodeId()) || [];
      if (readings.length >= 12) {
        this.occupancyHistogram = buildOccupancyHistograms({ readings, timezone: tz, now });
        try { this.db.saveOccupancyHistogram?.("default", this.occupancyHistogram); } catch {}
        this.lastOccupancyBuiltAt = now;
      }
    }
    const pState = this.presence?.getState ? this.getEffectivePresenceState(now) : { isHome: true };
    const arrival = evaluatePredictiveArrival({
      histogram: this.occupancyHistogram,
      isHome: Boolean(pState.isHome),
      occupancyCfg: occCfg,
      timezone: tz,
      leadMinutes: this.config.flatProfile?.maxPreheatMinutes ?? 90,
      now,
    });
    return {
      ...arrival,
      predictivePreArrival: this.predictivePreArrival && now < this.predictivePreArrival.expiresAt ? this.predictivePreArrival : null,
      histogramSummary: this.occupancyHistogram
        ? { distinctDays: this.occupancyHistogram.distinctDays, updatedAt: this.occupancyHistogram.updatedAt }
        : { distinctDays: 0, updatedAt: null },
    };
  }

  evaluateFddDiagnostics(now = Date.now(), { force = false, notifyAcute = false } = {}) {
    const dispatchAcute = (rep) => {
      if (!notifyAcute || !rep || !Array.isArray(rep.incidents)) return;
      this.lastFddNotifiedAt = now;
      for (const inc of rep.incidents) {
        if (inc.immediatePush) {
          this.notifications?.notify({
            eventType: "boilerFault",
            title: inc.title,
            message: inc.detail,
            severity: "warning",
            dedupeKey: inc.id,
            cooldownMinutes: 240,
          });
        }
      }
    };
    if (!force && this.lastFddReport && (now - this.lastFddEvalAt < 10 * 60 * 1000)) {
      if (notifyAcute && this.lastFddNotifiedAt < this.lastFddEvalAt) {
        dispatchAcute(this.lastFddReport);
      }
      return this.lastFddReport;
    }
    const primaryId = this.getPrimaryNodeId();
    const thermal = this.getEffectiveThermalRates(now);
    const since6h = now - 6 * 3600000;
    const since30d = now - 30 * 86400000;
    const since60d = now - 60 * 86400000;
    const recentReadings = this.db.getReadingsSince?.(since6h, 600, primaryId) || [];
    const thermalSamples = (this.db.getThermalSamplesSince?.(since60d) || [])
      .filter((s) => s && Number(s.ts) <= now);
    const wData = this.weather?.getData?.();
    const solarGainActive = Boolean(wData?.exposure?.solarGainActive);
    const matterNodes = typeof this.matter.getAllNodes === "function" ? this.matter.getAllNodes() : [];
    const busHealthy = Boolean(this.config.bridges?.boilerBus?.enabled && this.boilerBus?.checkFailSafe?.(now)?.healthy);
    const busTel = busHealthy ? this.boilerBus.latest : null;
    const anyRoomCalling = matterNodes.some((n) => (
      Boolean(n?.heatingActive) ||
      Boolean(n?.heatingInferred) ||
      (n?.mode === "heat" && n?.targetC != null && n?.temperatureC != null && n.targetC > n.temperatureC + 0.2)
    ));
    const boilerActive = busTel
      ? Boolean(busTel.heatingActive === true || (busTel.heatingActive == null && busTel.burnerOn && !busTel.dhwActive))
      : anyRoomCalling;
    const rooms = matterNodes.map((n) => ({
      nodeId: n.nodeId,
      name: this.getRoomConfig(n.nodeId).name,
      thermostat: n,
      solarGainActive,
      boilerActive,
      riseRateCPerHr: this.getRecentRiseRateCPerHr(n.nodeId, now, { offStateOnly: true }),
    }));

    // Cross-fuel probabilistic gas breakdown (7d) + clean daily-median boiler efficiency ratio samples (30d)
    const since7d = now - 7 * 86400000;
    const smCfg = this.config.smartMeter || {};
    const gasBounds = resolveFuelWatermarkBounds(this.db, smCfg, "gas");
    const elecBounds = resolveFuelWatermarkBounds(this.db, smCfg, "electricity");
    const gas7d = filterPublishedMeterRows(this.db.getMeterReadingsSince?.("gas", since7d) || [], gasBounds);
    const elec7d = filterPublishedMeterRows(this.db.getMeterReadingsSince?.("electricity", since7d) || [], elecBounds);
    let expectedSpaceBySlot = null;
    let firstThSlot7d = null;
    const gasRatioSamples = [];
    if (gas7d.length > 0) {
      const rawAll7d = typeof this.db.getAllNodesReadingsSince === "function"
        ? this.db.getAllNodesReadingsSince(since7d)
        : (this.db.getReadingsSince?.(since7d, 10000, primaryId) || []);
      const th7d = mergeMultiRoomTelemetry(rawAll7d, primaryId);
      if (th7d.length >= 2) {
        firstThSlot7d = Math.floor(Number(th7d[0].ts) / 1800000) * 1800000;
        const sim = simulateModulatingBoiler({
          readings: th7d,
          flatProfile: this.getEffectiveFlatProfile(),
          energyCfg: this.config.energy,
          thermal,
        });
        if (sim?.estBySlot instanceof Map) {
          expectedSpaceBySlot = sim.estBySlot;
        }
      }
      // Aggregate clean space-heating slot ratios by day over up to 30d (immune to individual shower/cooking slots)
      const gas30d = filterPublishedMeterRows(this.db.getMeterReadingsSince?.("gas", since30d) || [], gasBounds);
      const rawAll30d = gas30d.length >= 48
        ? (typeof this.db.getAllNodesReadingsSince === "function"
            ? this.db.getAllNodesReadingsSince(since30d)
            : (this.db.getReadingsSince?.(since30d, 15000, primaryId) || []))
        : [];
      const th30d = mergeMultiRoomTelemetry(rawAll30d, primaryId);
      if (th30d.length >= 10) {
        const sim30 = simulateModulatingBoiler({
          readings: th30d,
          flatProfile: this.getEffectiveFlatProfile(),
          energyCfg: this.config.energy,
          thermal,
        });
        if (sim30?.estBySlot instanceof Map) {
          const ratiosByDay = new Map();
          for (const g of gas30d) {
            const slot = Math.floor(Number(g.ts) / 1800000) * 1800000;
            const est = sim30.estBySlot.get(slot) || 0;
            const actual = Number(g.kwh ?? 0);
            if (est >= 0.7 && actual > 0) {
              const ratio = actual / est;
              if (ratio >= 0.5 && ratio <= 2.2) {
                const dayKey = Math.floor(slot / 86400000);
                if (!ratiosByDay.has(dayKey)) ratiosByDay.set(dayKey, []);
                ratiosByDay.get(dayKey).push(ratio);
              }
            }
          }
          const sortedDays = [...ratiosByDay.keys()].sort((a, b) => a - b);
          for (const dk of sortedDays) {
            const vals = ratiosByDay.get(dk).sort((a, b) => a - b);
            if (vals.length >= 3) {
              gasRatioSamples.push(vals[Math.floor(vals.length / 2)]);
            }
          }
        }
      }
    }

    const btRows = this.db.getBoilerTelemetrySince?.(since7d, 30000) || [];
    const boilerProtocol = this.config.bridges?.boilerBus?.protocol || "ems_esp";
    const boilerTelemetry6h = btRows.filter((r) => r && Number.isFinite(Number(r.ts)) && Number(r.ts) >= since6h && Number(r.ts) <= now);

    const report = evaluateCusumFdd({
      readings: recentReadings,
      boilerTelemetry6h,
      boilerProtocol,
      rooms,
      thermalSamples,
      gasRatioSamples,
      baselineHeatUpRate: thermal.heatUpRateCPerHour,
      baselineCoolRate: thermal.coolDownRateCPerHour,
      baselineEnvelopeCoolRate: thermal.envelopeCoolRateCPerHr ?? null,
      flatProfile: this.getEffectiveFlatProfile(),
      learnedWindSensitivity: thermal.learnedWindSensitivity ?? null,
      locale: this.config.locale,
      now,
    });

    for (const inc of report.incidents) {
      try {
        this.db.upsertFddIncident?.({
          id: inc.id,
          kind: inc.kind,
          nodeId: inc.nodeId,
          severity: inc.severity,
          score: inc.score,
          ts: now,
          detail: inc.detail,
        });
      } catch {}
    }
    try {
      this.db.resolveClearedFddIncidents?.(report.incidents.map((inc) => inc.id), now);
    } catch {}

    // Single-source EMS-ESP / OpenTherm boiler_telemetry 30-min slot aggregation (shared with EKF & Physics Learner)
    const boilerTelemetryBySlot = btRows.length > 0
      ? aggregateBoilerTelemetrySlots(btRows, {
          energyCfg: this.config.energy,
          protocol: boilerProtocol,
          flatProfile: this.getEffectiveFlatProfile(),
        })
      : null;

    const alignedGas7d = firstThSlot7d != null
      ? gas7d.filter((r) => r.ts >= firstThSlot7d)
      : gas7d;
    const disaggGas = alignedGas7d.length > 0 ? alignedGas7d : gas7d;
    const disaggregation = disaggGas.length > 0
      ? disaggregateMultiFuelUsage({
          gasMeterReadings: disaggGas,
          elecMeterReadings: elec7d,
          expectedSpaceBySlot,
          boilerTelemetryBySlot,
          hasGasHobOrOven: Boolean(this.config.energy?.boiler?.hasGasHobOrOven),
          timezone: this.config.location?.timezone || "Europe/London",
        })
      : null;

    this.lastFddReport = { ...report, disaggregation };
    this.lastFddEvalAt = now;
    dispatchAcute(this.lastFddReport);
    return this.lastFddReport;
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
        if (!smPatch.gasResourceId) smPatch.gasResourceId = "";
        if (!smPatch.elecResourceId) smPatch.elecResourceId = "";
        smPatch.resourcesDiscoveredAt = null;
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

    // Preserve or explicitly clear notification secrets (and clear ntfy.token if topicUrl origin changes!)
    if (cleanPatch.notifications && typeof cleanPatch.notifications === "object") {
      const prevN = this.config.notifications || {};
      if (cleanPatch.notifications.ntfy && typeof cleanPatch.notifications.ntfy === "object") {
        const sec = cleanPatch.notifications.ntfy;
        const clrTok = Boolean(sec.clearToken);
        const clrTopic = Boolean(sec.clearTopicUrl);
        delete sec.clearToken;
        delete sec.clearTopicUrl;
        if (clrTopic) {
          sec.topicUrl = "";
        } else if ("topicUrl" in sec && (sec.topicUrl === "" || sec.topicUrl == null)) {
          sec.topicUrl = prevN.ntfy?.topicUrl || "";
        }
        const prevOrigin = extractOriginSafe(prevN.ntfy?.topicUrl);
        const nextOrigin = "topicUrl" in sec ? extractOriginSafe(sec.topicUrl) : prevOrigin;
        const originChanged = prevOrigin !== nextOrigin || Boolean("topicUrl" in sec && sec.topicUrl && !nextOrigin);
        const suppliedNewToken = typeof sec.token === "string" && sec.token.trim().length > 0;
        if (clrTok || clrTopic || (originChanged && !suppliedNewToken)) {
          sec.token = "";
        } else if ("token" in sec && (sec.token === "" || sec.token == null)) {
          sec.token = prevN.ntfy?.token || "";
        }
      }
      if (cleanPatch.notifications.telegram && typeof cleanPatch.notifications.telegram === "object") {
        const sec = cleanPatch.notifications.telegram;
        const clr = Boolean(sec.clearBotToken);
        delete sec.clearBotToken;
        const prevChat = String(prevN.telegram?.chatId || "").trim();
        const nextChat = "chatId" in sec ? String(sec.chatId || "").trim() : prevChat;
        const chatChanged = prevChat !== nextChat;
        const suppliedNewToken = typeof sec.botToken === "string" && sec.botToken.trim().length > 0;
        if (clr || (chatChanged && !suppliedNewToken)) {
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

    // Preserve or explicitly clear v3.0.0+ bridge secrets (clearing automatically if target host/port/tls/origin/account changes or blanks!)
    let bridgesChanged = false;
    let shouldRevertBoilerFlowBeforeDisable = false;
    let boilerTargetSwitched = false;
    let boilerTelemetryResetNeeded = false;
    const fallbackFlowBeforeDisable = cleanPatch.flatProfile?.boilerFlowTempC ?? this.config.flatProfile?.boilerFlowTempC ?? 55;
    if (cleanPatch.bridges && typeof cleanPatch.bridges === "object") {
      bridgesChanged = true;
      const prevB = this.config.bridges || {};
      const prevBb = prevB.boilerBus || {};
      const nextBb = cleanPatch.bridges.boilerBus || {};
      const prevProto = prevBb.protocol || "ems_esp";
      const prevTransport = prevBb.transport || "http";
      const protoChanged = Boolean(nextBb.protocol && nextBb.protocol !== prevProto);
      const transportChanged = Boolean(prevProto !== "ha_heat_source" && nextBb.transport && nextBb.transport !== prevTransport);
      const baseUrlChanged = Boolean(
        prevProto !== "ha_heat_source" &&
        prevTransport !== "mqtt" &&
        "baseUrl" in nextBb &&
        String(nextBb.baseUrl || "").trim() !== String(prevBb.baseUrl || "").trim()
      );
      const ebusdTargetChanged = Boolean(
        prevProto === "ebusd" &&
        (
          ("ebusdCircuit" in nextBb && String(nextBb.ebusdCircuit || "bai").trim() !== String(prevBb.ebusdCircuit || "bai").trim()) ||
          ("ebusdTopicPrefix" in nextBb && String(nextBb.ebusdTopicPrefix || "ebusd").trim() !== String(prevBb.ebusdTopicPrefix || "ebusd").trim())
        )
      );
      const haTargetFlowChanged = Boolean(
        prevProto === "ha_heat_source" &&
        nextBb.haEntities &&
        "targetFlowEntity" in nextBb.haEntities &&
        String(nextBb.haEntities.targetFlowEntity || "").trim().toLowerCase() !== String(prevBb.haEntities?.targetFlowEntity || "").trim().toLowerCase()
      );
      const haEndpointChanged = Boolean(
        prevProto === "ha_heat_source" &&
        cleanPatch.bridges.ha &&
        (
          Boolean(cleanPatch.bridges.ha.clearToken) ||
          ("baseUrl" in cleanPatch.bridges.ha && String(cleanPatch.bridges.ha.baseUrl || "").trim() !== String(prevB.ha?.baseUrl || "").trim())
        )
      );
      const mqttCmdTopicChanged = Boolean(
        prevProto !== "ha_heat_source" &&
        prevTransport === "mqtt" &&
        "mqttCommandTopic" in nextBb &&
        String(nextBb.mqttCommandTopic || "").trim() !== String(prevBb.mqttCommandTopic || "").trim()
      );
      const genericCmdPathChanged = Boolean(
        prevProto === "generic_json" &&
        prevTransport !== "mqtt" &&
        nextBb.fieldMap &&
        "commandPath" in nextBb.fieldMap &&
        String(nextBb.fieldMap.commandPath || "").trim() !== String(prevBb.fieldMap?.commandPath || "").trim()
      );
      boilerTargetSwitched = Boolean(
        protoChanged || transportChanged || baseUrlChanged || ebusdTargetChanged ||
        haTargetFlowChanged || haEndpointChanged || mqttCmdTopicChanged || genericCmdPathChanged
      );
      boilerTelemetryResetNeeded = Boolean(
        protoChanged || transportChanged || baseUrlChanged || ebusdTargetChanged || haEndpointChanged ||
        ("mqttTelemetryTopic" in nextBb && String(nextBb.mqttTelemetryTopic || "").trim() !== String(prevBb.mqttTelemetryTopic || "").trim()) ||
        (prevProto === "generic_json" && nextBb.fieldMap && "telemetryPath" in nextBb.fieldMap && String(nextBb.fieldMap.telemetryPath || "").trim() !== String(prevBb.fieldMap?.telemetryPath || "").trim())
      );
      if (
        this.boilerBus?.lastCommandedFlowC != null &&
        prevBb.enabled &&
        (
          nextBb.enabled === false ||
          nextBb.autoModulateFlow === false ||
          boilerTargetSwitched ||
          (prevProto !== "ha_heat_source" && prevTransport === "mqtt" && prevB.mqtt?.enabled && cleanPatch.bridges.mqtt?.enabled === false) ||
          (prevProto === "ha_heat_source" && prevB.ha?.enabled && cleanPatch.bridges.ha?.enabled === false)
        )
      ) {
        shouldRevertBoilerFlowBeforeDisable = true;
      }
      if (cleanPatch.bridges.mqtt && typeof cleanPatch.bridges.mqtt === "object") {
        const sec = cleanPatch.bridges.mqtt;
        const prevM = prevB.mqtt || {};
        const clr = Boolean(sec.clearPassword);
        delete sec.clearPassword;
        const prevHost = String(prevM.host || "").trim().toLowerCase();
        const nextHost = "host" in sec ? String(sec.host || "").trim().toLowerCase() : prevHost;
        const prevTls = Boolean(prevM.tlsEnabled);
        const nextTls = "tlsEnabled" in sec ? Boolean(sec.tlsEnabled) : prevTls;
        const prevPort = Number(prevM.port ?? (prevTls ? 8883 : 1883));
        const nextPort = "port" in sec ? Number(sec.port) : prevPort;
        const prevAllowRemote = Boolean(prevM.allowRemote);
        const nextAllowRemote = "allowRemote" in sec ? Boolean(sec.allowRemote) : prevAllowRemote;
        const prevBind = prevHost ? `${prevHost}:${prevPort}:${prevTls ? 1 : 0}:${prevAllowRemote ? 1 : 0}` : "";
        const nextBind = nextHost ? `${nextHost}:${nextPort}:${nextTls ? 1 : 0}:${nextAllowRemote ? 1 : 0}` : "";
        const targetChanged = prevBind !== nextBind;
        const suppliedNew = typeof sec.password === "string" && sec.password.trim().length > 0;
        if (clr || (targetChanged && !suppliedNew)) {
          sec.password = "";
        } else if ("password" in sec && (sec.password === "" || sec.password == null)) {
          sec.password = prevM.password || "";
        }
      }
      const preserveBridgeSecret = (sectionName, field, clearFlag, targetKey, useOrigin = false, bindAllowRemote = false) => {
        const sec = cleanPatch.bridges[sectionName];
        if (!sec || typeof sec !== "object") return;
        const clr = Boolean(sec[clearFlag]);
        delete sec[clearFlag];
        const prevSec = prevB[sectionName] || {};
        const prevVal = prevSec[targetKey];
        const nextVal = targetKey in sec ? sec[targetKey] : prevVal;
        const basePrevNorm = useOrigin ? extractOriginSafe(prevVal) : String(prevVal || "").trim().toLowerCase();
        const baseNextNorm = useOrigin ? extractOriginSafe(nextVal) : String(nextVal || "").trim().toLowerCase();
        const prevRem = Boolean(prevSec.allowRemote);
        const nextRem = "allowRemote" in sec ? Boolean(sec.allowRemote) : prevRem;
        const prevNorm = bindAllowRemote && basePrevNorm ? `${basePrevNorm}:${prevRem ? 1 : 0}` : basePrevNorm;
        const nextNorm = bindAllowRemote && baseNextNorm ? `${baseNextNorm}:${nextRem ? 1 : 0}` : baseNextNorm;
        const targetChanged = prevNorm !== nextNorm || Boolean(useOrigin && (targetKey in sec) && nextVal && !baseNextNorm);
        const suppliedNew = typeof sec[field] === "string" && sec[field].trim().length > 0;
        if (clr || (targetChanged && !suppliedNew)) {
          sec[field] = "";
        } else if (field in sec && (sec[field] === "" || sec[field] == null)) {
          sec[field] = prevSec[field] || "";
        }
      };
      preserveBridgeSecret("boilerBus", "apiToken", "clearApiToken", "baseUrl", true, true);
      preserveBridgeSecret("octopus", "apiKey", "clearApiKey", "accountNumber", false, false);
      preserveBridgeSecret("ha", "token", "clearToken", "baseUrl", true, true);
    }

    if (shouldRevertBoilerFlowBeforeDisable) {
      this._lastAutoFlowC = null;
      this.boilerBus.revertToFailSafeFlow(fallbackFlowBeforeDisable, {
        allowDisabled: true,
        retryOnFailure: !boilerTargetSwitched,
      }).catch(() => {});
    }

    // Keep legacy energy.currencySymbol in sync and clear stale custom symbol overrides when switching registry currencies
    if (cleanPatch?.locale && ("currency" in cleanPatch.locale || "currencySymbol" in cleanPatch.locale)) {
      const prevCur = String(this.config.locale?.currency || "GBP").toUpperCase();
      const nextCur = "currency" in cleanPatch.locale ? String(cleanPatch.locale.currency || "GBP").toUpperCase() : prevCur;
      if (nextCur !== prevCur && nextCur !== "CUSTOM") {
        if (!("currencySymbol" in cleanPatch.locale)) cleanPatch.locale.currencySymbol = "";
        if (!("minorSymbol" in cleanPatch.locale)) cleanPatch.locale.minorSymbol = "";
      }
      const explicitEnergySym = cleanPatch.energy && "currencySymbol" in cleanPatch.energy;
      if (!explicitEnergySym) {
        const mergedLocale = deepMerge(this.config.locale || {}, cleanPatch.locale);
        const resolvedSym = resolveLocale({ locale: mergedLocale }).symbol;
        cleanPatch.energy = { ...(cleanPatch.energy || {}), currencySymbol: resolvedSym };
      }
    }

    this.config = this.db.saveConfig(deepMerge(this.config, cleanPatch));
    if (boilerTelemetryResetNeeded) {
      this.boilerBus.resetTelemetryState();
      this._boilerLiveRollup = null;
    }
    const thermostatChanged = Boolean(cleanPatch && "thermostat" in cleanPatch);
    const haSubAffectingChanged = Boolean(
      (cleanPatch?.energy && ("tariffMode" in cleanPatch.energy || "haTariff" in cleanPatch.energy)) ||
      (cleanPatch?.gridOpt && ("provider" in cleanPatch.gridOpt || "haCarbonEntity" in cleanPatch.gridOpt))
    );
    if (bridgesChanged || thermostatChanged || haSubAffectingChanged) {
      this.haBridge?.pruneConfiguredEntities?.();
      this.matter?.reconcileConfig?.(this.config);
      this.energy?.reconcileHaSubscriptions?.();
      this.grid?.reconcileHaSubscriptions?.();
      if (this.timer) {
        this.startBridges();
      }
    }
    const empcAffectingKeys = ["schedules", "temperatures", "mode", "control", "flatProfile", "energy", "gridOpt", "rooms", "presence", "location", "thermostat"];
    const bridgesAffectEmpc = Boolean(
      cleanPatch?.bridges &&
      typeof cleanPatch.bridges === "object" &&
      ("boilerBus" in cleanPatch.bridges || "ha" in cleanPatch.bridges)
    );
    if (empcAffectingKeys.some((k) => cleanPatch && k in cleanPatch) || bridgesAffectEmpc) {
      this._invalidateEmpcPlanCache();
    }
    this.configRevision++;
    this._invalidateAnalyticsCache();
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
      this._restoringBackup = true;
      let counts;
      try {
        const isNdjsonStream = typeof payload === "string" || (payload && typeof payload[Symbol.asyncIterator] === "function");
        counts = isNdjsonStream && typeof this.db.importBackupNdjsonStream === "function"
          ? await this.db.importBackupNdjsonStream(payload)
          : this.db.importBackup(payload);
      } finally {
        this._restoringBackup = false;
      }
      this.config = this.db.getConfig();
      this.configRevision++;
      this._invalidateAnalyticsCache();
      const savedRuntime = this.db.getRuntimeState();
      const now = Date.now();
      this.roomOverrides = {};
      this.snoozedAdvice = {};
      if (savedRuntime.snoozedAdvice && typeof savedRuntime.snoozedAdvice === "object") {
        for (const [k, v] of Object.entries(savedRuntime.snoozedAdvice)) {
          if (v && Number(v.snoozedUntil) > now && typeof v.fingerprint === "string") {
            this.snoozedAdvice[String(k)] = { snoozedUntil: Number(v.snoozedUntil), fingerprint: v.fingerprint };
          }
        }
      }
      this._advisorSnoozeRev++;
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
      this.staleAlerted.clear();
      this.frostGuardActive.clear();
      this.preheatLatch.clear();
      this.optimalStopLatch.clear();
      this.solarTrimLatch.clear();
      this.coastInLatch.clear();
      this.coastInCooldownUntil.clear();
      this.openWindowClearedAt.clear();
      if (savedRuntime.openWindowClearedAt && typeof savedRuntime.openWindowClearedAt === "object") {
        for (const [k, ts] of Object.entries(savedRuntime.openWindowClearedAt)) {
          const idNum = Number(k);
          const tsNum = Number(ts);
          if (Number.isInteger(idNum) && idNum > 0 && Number.isFinite(tsNum) && tsNum > 0) {
            this.openWindowClearedAt.set(idNum, tsNum);
          }
        }
      } else if (Number.isFinite(savedRuntime.openWindowClearedAt) && savedRuntime.openWindowClearedAt > 0) {
        this.openWindowClearedAt.set(this.getPrimaryNodeId(), Number(savedRuntime.openWindowClearedAt));
      }
      this.followMeLastComp.clear();
      this.followMeStallTracker.clear();
      this.ekfStates.clear();
      this.ekfLastSavedAt.clear();
      this._invalidateEmpcPlanCache({ resetHistory: true });
      this.lastEmpcShadowLoggedAt = 0;
      this.lastFddReport = null;
      this.lastFddEvalAt = 0;
      this.occupancyHistogram = null;
      this.lastOccupancyBuiltAt = 0;
      this.predictivePreArrival = null;
      this.valveExercise.clear();
      if (savedRuntime.valveExercise && typeof savedRuntime.valveExercise === "object") {
        for (const [k, v] of Object.entries(savedRuntime.valveExercise)) {
          const nid = Number(k);
          if (Number.isInteger(nid) && nid > 0 && v && Number(v.expiresAt) > now && Number.isFinite(Number(v.targetC))) {
            this.valveExercise.set(nid, v);
          }
        }
      }
      this.boilerBus.lastCommandedFlowC = Number.isFinite(savedRuntime.boilerBusLastCommandedFlowC)
        ? savedRuntime.boilerBusLastCommandedFlowC
        : null;
      this.actuatorLastState.clear();
      this._glowCadLastCum.clear();
      this.thermalTracker = null;
      this.overshootTracker = null;
      this.lastHeatupInfo = null;
      this.smartMeter?.invalidateToken?.();
      this.seedTempBuffersFromDb(now);
      this.matter?.reconcileConfig?.(this.config);
      this.energy?.reconcileHaSubscriptions?.();
      this.grid?.reconcileHaSubscriptions?.();
      if (this.timer) {
        this.startBridges();
      }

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
    this.configRevision++;
    this._invalidateEmpcPlanCache({ resetHistory: true });
    this._invalidateAnalyticsCache();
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
    this.staleAlerted.delete(id);
    this.frostGuardActive.delete(id);
    this.preheatLatch.delete(id);
    this.optimalStopLatch.delete(id);
    this.solarTrimLatch.delete(id);
    this.coastInLatch.delete(id);
    this.coastInCooldownUntil.delete(id);
    this.openWindowClearedAt.delete(id);
    this.followMeLastComp.delete(id);
    this.valveExercise.delete(id);
    this.actuatorLastState.delete(id);

    const nextCfg = structuredClone(this.config);
    if (nextCfg.rooms && typeof nextCfg.rooms === "object") {
      delete nextCfg.rooms[String(id)];
    }
    if (nextCfg.thermostat && Array.isArray(nextCfg.thermostat.bindings)) {
      nextCfg.thermostat.bindings = nextCfg.thermostat.bindings.filter((b) => Number(b?.nodeId) !== id);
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
    this.matter?.reconcileConfig?.(this.config);
    this.configRevision++;
    this._invalidateEmpcPlanCache();
    this._invalidateAnalyticsCache();

    this.persistRuntime();
    this.db.logEvent("config", `Removed thermostat node ${id}`, "Removed room and binding configuration");
    await this.evaluateAndApply("node_removed");
    return res;
  }

  /**
   * Persist thermostat driver selection and stable integer nodeId bindings.
   * Supports replacing `bindings[]`, upserting a single `binding` (auto-allocating `nodeId`
   * if omitted), or removing a binding via `removeNodeId`.
   */
  async saveThermostatBindings(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid config: JSON object required");
    }
    const curTh = this.config.thermostat || {};
    const curBindings = Array.isArray(curTh.bindings) ? curTh.bindings.map((b) => ({ ...b })) : [];
    const nextDriver = input.driver != null && input.driver !== ""
      ? String(input.driver).trim().toLowerCase()
      : (curTh.driver || "matter");

    const liveIds = [
      ...(typeof this.matter?.getAllNodes === "function" ? this.matter.getAllNodes().map((n) => n.nodeId) : []),
      ...(typeof this.matter?.getAllSensors === "function" ? this.matter.getAllSensors().map((s) => s.nodeId) : []),
    ];

    let nextBindings;
    const allocatedNodeIds = [];
    let removedNodeId = null;

    if (input.removeNodeId != null) {
      const remId = Number(input.removeNodeId);
      if (!Number.isInteger(remId) || remId <= 0) {
        throw new Error("Invalid config: removeNodeId must be a positive integer");
      }
      removedNodeId = remId;
      nextBindings = curBindings.filter((b) => Number(b.nodeId) !== remId);
    } else if (Array.isArray(input.bindings)) {
      const explicitIds = input.bindings
        .map((raw) => (raw && typeof raw === "object" && raw.nodeId != null && raw.nodeId !== "" ? Number(raw.nodeId) : null))
        .filter((n) => Number.isInteger(n) && n > 0);
      const reservedIds = [...liveIds, ...explicitIds];
      nextBindings = [];
      for (const raw of input.bindings) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("Invalid config: each binding must be an object");
        }
        const entry = { ...raw };
        const normDrv = String(entry.driver || "").trim().toLowerCase();
        if (normDrv) entry.driver = normDrv;
        if (entry.nodeId == null || entry.nodeId === "") {
          // Reuse existing nodeId if matching (driver, externalId) and not explicitly claimed by another row
          const existing = curBindings.find(
            (b) =>
              b.driver === entry.driver &&
              String(b.externalId || "").toLowerCase() === String(entry.externalId || "").toLowerCase() &&
              !explicitIds.includes(Number(b.nodeId))
          );
          if (existing) {
            entry.nodeId = existing.nodeId;
          } else {
            entry.nodeId = allocateStableNodeId([...curBindings, ...nextBindings], {
              bindingDriver: entry.driver,
              hubDriver: nextDriver,
              extraUsedIds: reservedIds,
            });
            allocatedNodeIds.push(entry.nodeId);
          }
        }
        nextBindings.push(entry);
      }
    } else if (input.binding != null || input.externalId != null) {
      const single = input.binding && typeof input.binding === "object" ? { ...input.binding } : { ...input };
      delete single.driver;
      const validBindingDrivers = ["matter", "ha_climate", "mqtt_climate", "simulated"];
      if (input.binding?.driver) single.driver = String(input.binding.driver).trim().toLowerCase();
      else if (input.bindingDriver) single.driver = String(input.bindingDriver).trim().toLowerCase();
      else if (input.driver && validBindingDrivers.includes(String(input.driver).trim().toLowerCase())) {
        single.driver = String(input.driver).trim().toLowerCase();
      } else if (validBindingDrivers.includes(nextDriver)) {
        single.driver = nextDriver;
      }
      if (!single.externalId) {
        throw new Error("Invalid config: binding externalId or bindings[] array required");
      }
      nextBindings = [...curBindings];
      const matchIdx = nextBindings.findIndex(
        (b) =>
          (single.nodeId != null && Number(b.nodeId) === Number(single.nodeId)) ||
          (b.driver === single.driver && String(b.externalId || "").toLowerCase() === String(single.externalId || "").toLowerCase())
      );
      if (matchIdx >= 0) {
        single.nodeId = Number(single.nodeId ?? nextBindings[matchIdx].nodeId);
        nextBindings[matchIdx] = { ...nextBindings[matchIdx], ...single };
      } else {
        if (single.nodeId == null || single.nodeId === "") {
          single.nodeId = allocateStableNodeId(nextBindings, {
            bindingDriver: single.driver,
            hubDriver: nextDriver,
            extraUsedIds: liveIds,
          });
          allocatedNodeIds.push(single.nodeId);
        }
        nextBindings.push(single);
      }
    } else if (
      (input.driver != null && input.driver !== "") ||
      input.defaultControlStyle != null ||
      input.defaultDeadbandC != null ||
      "primaryNodeId" in input
    ) {
      // Allow driver / defaults / primaryNodeId-only updates without touching existing bindings
      nextBindings = curBindings;
    } else {
      throw new Error("Invalid config: binding externalId, bindings[] array, removeNodeId, or driver required");
    }

    const thermostatPatch = { bindings: nextBindings };
    if (input.driver != null && input.driver !== "") thermostatPatch.driver = nextDriver;
    if (input.defaultControlStyle != null) thermostatPatch.defaultControlStyle = input.defaultControlStyle;
    if (input.defaultDeadbandC != null) thermostatPatch.defaultDeadbandC = input.defaultDeadbandC;
    if ("primaryNodeId" in input) thermostatPatch.primaryNodeId = input.primaryNodeId;
    else if (removedNodeId != null && Number(curTh.primaryNodeId) === removedNodeId) {
      thermostatPatch.primaryNodeId = null;
    }

    const roomsPatch = {};
    for (const b of nextBindings) {
      if (!b.nodeId || !b.name) continue;
      const prevBinding = curBindings.find((pb) => Number(pb.nodeId) === Number(b.nodeId));
      const curRoomName = this.config.rooms?.[String(b.nodeId)]?.name;
      if (!curRoomName || (prevBinding?.name && curRoomName === prevBinding.name)) {
        roomsPatch[String(b.nodeId)] = { name: String(b.name).trim().slice(0, 64) };
      }
    }
    const patch = { thermostat: thermostatPatch };
    if (Object.keys(roomsPatch).length > 0) patch.rooms = roomsPatch;
    if (removedNodeId != null && this.config.sensorControl && typeof this.config.sensorControl === "object") {
      const scPatch = {};
      if (Array.isArray(this.config.sensorControl.daySensorIds) && this.config.sensorControl.daySensorIds.includes(removedNodeId)) {
        scPatch.daySensorIds = this.config.sensorControl.daySensorIds.filter((x) => Number(x) !== removedNodeId);
      }
      if (Array.isArray(this.config.sensorControl.nightSensorIds) && this.config.sensorControl.nightSensorIds.includes(removedNodeId)) {
        scPatch.nightSensorIds = this.config.sensorControl.nightSensorIds.filter((x) => Number(x) !== removedNodeId);
      }
      if (Object.keys(scPatch).length > 0) patch.sensorControl = scPatch;
    }

    validateConfigPatch(patch, { currentConfig: this.config });
    if (removedNodeId != null && this.config.rooms && typeof this.config.rooms === "object") {
      const remKey = String(removedNodeId);
      const stillBound = nextBindings.some((b) => Number(b.nodeId) === removedNodeId);
      if (!stillBound && Object.prototype.hasOwnProperty.call(this.config.rooms, remKey)) {
        delete this.config.rooms[remKey];
      }
    }

    this.updateConfig(patch);
    return {
      ok: true,
      driver: this.config.thermostat?.driver || "matter",
      bindings: this.config.thermostat?.bindings || [],
      allocatedNodeIds,
    };
  }

  /**
   * Cleanly exit opt-in Demo Mode ("simulated" driver), atomically clearing
   * simulated telemetry tables & learned thermal parameters while preserving
   * user schedules, temperatures, location, locale, and non-simulated settings.
   * Refuses to execute unless thermostat.driver === "simulated" so real home
   * telemetry can never be wiped accidentally.
   */
  async exitDemoMode(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid config: JSON object required");
    }
    const curDriver = this.config.thermostat?.driver || "matter";
    if (curDriver !== "simulated") {
      throw new Error("Not currently in Demo Mode");
    }
    const defaultRealDriver = this.haAddonMode ? "ha_climate" : "matter";
    const rawNext = input.nextDriver != null && input.nextDriver !== ""
      ? String(input.nextDriver).trim().toLowerCase()
      : defaultRealDriver;
    if (!["matter", "ha_climate", "mqtt_climate", "hybrid"].includes(rawNext)) {
      throw new Error("Invalid config: nextDriver must be matter, ha_climate, mqtt_climate, or hybrid");
    }

    const curBindings = Array.isArray(this.config.thermostat?.bindings) ? this.config.thermostat.bindings : [];
    const simNodeIds = new Set(
      curBindings
        .filter((b) => b && b.driver === "simulated")
        .map((b) => Number(b.nodeId))
        .filter((n) => Number.isInteger(n) && n > 0)
    );
    let nextBindings;
    if (Array.isArray(input.bindings)) {
      nextBindings = input.bindings.filter((b) => b && String(b.driver || "").trim().toLowerCase() !== "simulated");
    } else {
      nextBindings = curBindings.filter((b) => b && b.driver !== "simulated");
    }
    const nextBindingIds = new Set(nextBindings.map((b) => Number(b.nodeId)).filter((n) => Number.isInteger(n) && n > 0));
    const firstRealThermostat = nextBindings.find((b) => b.role !== "sensor");

    // Validate full config patch BEFORE wiping any rows so invalid inputs fail cleanly
    const patch = {
      thermostat: {
        driver: rawNext,
        bindings: nextBindings,
        primaryNodeId: firstRealThermostat ? Number(firstRealThermostat.nodeId) : null,
      },
      energy: {
        boiler: { calibratedHtcWPerK: null },
        learned: { ...DEFAULT_LEARNED_PHYSICS },
      },
    };
    const cleanupIds = new Set([...simNodeIds].filter((id) => !nextBindingIds.has(id)));
    if (
      simNodeIds.size === 0 &&
      !nextBindingIds.has(1) &&
      String(this.config.rooms?.["1"]?.name || "").includes("(Demo)")
    ) {
      cleanupIds.add(1);
    }
    if (cleanupIds.size > 0 && this.config.sensorControl && typeof this.config.sensorControl === "object") {
      const scPatch = {};
      if (Array.isArray(this.config.sensorControl.daySensorIds)) {
        const filtered = this.config.sensorControl.daySensorIds.filter((x) => !cleanupIds.has(Number(x)));
        if (filtered.length !== this.config.sensorControl.daySensorIds.length) scPatch.daySensorIds = filtered;
      }
      if (Array.isArray(this.config.sensorControl.nightSensorIds)) {
        const filtered = this.config.sensorControl.nightSensorIds.filter((x) => !cleanupIds.has(Number(x)));
        if (filtered.length !== this.config.sensorControl.nightSensorIds.length) scPatch.nightSensorIds = filtered;
      }
      if (Object.keys(scPatch).length > 0) patch.sensorControl = scPatch;
    }
    validateConfigPatch(patch, { currentConfig: this.config });

    const cleared = typeof this.db.clearSimulatedTelemetry === "function"
      ? this.db.clearSimulatedTelemetry()
      : {};

    // Remove stale simulated room names so newly paired real hardware on the same nodeId is never misnamed "(Demo)"
    if (cleanupIds.size > 0 && this.config.rooms && typeof this.config.rooms === "object") {
      for (const id of cleanupIds) {
        delete this.config.rooms[String(id)];
      }
    }

    // Clear all in-memory thermal/EKF/eMPC/override caches so real hardware starts uncontaminated
    this.tempBuffers.clear();
    this.roomDecisions.clear();
    this.heatingWatch.clear();
    this.offlineSince.clear();
    this.staleAlerted.clear();
    this.frostGuardActive.clear();
    this.preheatLatch.clear();
    this.optimalStopLatch.clear();
    this.solarTrimLatch.clear();
    this.coastInLatch.clear();
    this.coastInCooldownUntil.clear();
    this.followMeLastComp.clear();
    this.followMeStallTracker.clear();
    this.ekfStates.clear();
    this.ekfLastSavedAt.clear();
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this.lastEmpcShadowLoggedAt = 0;
    this.lastFddReport = null;
    this.lastFddEvalAt = 0;
    this._advisorCache = null;
    this._boilerLiveRollup = null;
    this.thermalTracker = null;
    this.overshootTracker = null;
    this.lastHeatupInfo = null;
    this.actuatorLastState.clear();
    this._boilerHydronic = { qEmitKw: 0, ts: null, lastBurnerNetKw: 0, energySumKwh: 0, durationHr: 0 };
    this.roomOverrides = {};
    this.openWindowClearedAt.clear();
    this.preArrival = null;
    this.persistRuntime();

    this.updateConfig(patch);
    this.db.logEvent(
      "system",
      "Exited Demo Mode",
      `Cleared simulated telemetry (${cleared.readings || 0} readings, ${cleared.thermalSamples || 0} thermal samples) and switched driver to ${rawNext}.`
    );
    await this.evaluateAndApply("exit_demo");
    return {
      ok: true,
      driver: rawNext,
      cleared,
    };
  }

  // --- User Actions from Dashboard ---

  async setManualTarget(targetC, holdMinutes = null, nodeId = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid room nodeId");
    const rawMins = holdMinutes ?? this.config.mode?.manualHoldMinutes ?? 120;
    const mins = Math.max(5, Math.min(1440, Math.round(Number(rawMins) || 120)));
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const mState = this.getRoomState(id);
    const stepC = mState?.reportedUnit === "F" ? 0.1 : (mState?.setpointStepC ?? 0.5);
    const clamped = Math.max(frostC, Math.min(30.0, roundToStep(targetC, stepC)));
    const ov = this.getRoomOverrides(id);
    const room = this.getRoomConfig(id);

    ov.boost = null;
    if (ov.openWindow) {
      ov.openWindow = null;
      this.openWindowClearedAt.set(id, Date.now());
    }
    if (this.config.mode.activeMode === "off") {
      this.config = this.db.saveConfig(deepMerge(this.config, { mode: { activeMode: "auto", modeUntil: null } }));
      this.configRevision++;
    }
    ov.manualHold = {
      targetC: clamped,
      mode: "heat",
      startedAt: Date.now(),
      expiresAt: Date.now() + mins * 60 * 1000,
      source: "Dashboard",
    };
    this.persistRuntime();
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
    this.db.logEvent("manual", `${room.name}: Target set to ${clamped.toFixed(1)}°C`, `Holding for ${mins} min`);
    await this.evaluateAndApply("dashboard_manual");
  }

  async startBoost({ deltaC = null, targetC = null, minutes = 30, nodeId = null }) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const mState = this.getRoomState(id);
    const room = this.getRoomConfig(id);
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const followMe = this.getFollowMeCompensation(id, new Date(), { dryRun: true });
    const uncompTargetC = mState.targetC != null
      ? (followMe.active ? mState.targetC - (followMe.compensationC || 0) : mState.targetC)
      : this.config.temperatures.dayC;
    const indoorC = followMe.controlTempC ?? mState.temperatureC ?? uncompTargetC;
    const base = Math.max(indoorC, uncompTargetC);
    const desired = targetC != null ? targetC : base + (deltaC ?? 1.5);
    const stepC = mState?.reportedUnit === "F" ? 0.1 : (mState?.setpointStepC ?? 0.5);
    const clamped = Math.max(frostC, Math.min(26.0, roundToStep(desired, stepC)));

    const ov = this.getRoomOverrides(id);
    if (ov.openWindow) {
      ov.openWindow = null;
      this.openWindowClearedAt.set(id, Date.now());
    }
    ov.manualHold = null;
    if (this.config.mode.activeMode === "off") {
      this.config = this.db.saveConfig(deepMerge(this.config, { mode: { activeMode: "auto", modeUntil: null } }));
      this.configRevision++;
    }
    const loc = resolveLocale(this.config);
    const boostDisp = formatTemp(clamped, loc, { decimals: loc.tempUnit === "F" ? 0 : 1 });
    ov.boost = {
      targetC: clamped,
      startedAt: Date.now(),
      expiresAt: Date.now() + minutes * 60 * 1000,
      label: `${boostDisp} for ${minutes}m`,
    };
    this.persistRuntime();
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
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
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
    this.db.logEvent("auto", "Resumed automatic schedule", "Cleared manual hold / boost / window pause");
    await this.evaluateAndApply("cancel_overrides");
  }

  async setActiveMode(modeName, { durationMinutes = null, until = null } = {}) {
    const allowed = ["auto", "eco", "holiday", "off"];
    if (!allowed.includes(modeName)) throw new Error(`Invalid mode: ${modeName}`);
    const tz = this.config.location?.timezone || "Europe/London";
    const now = Date.now();
    const modePatch = { activeMode: modeName, modeUntil: null };
    let untilMs = null;

    if (modeName !== "auto") {
      if (durationMinutes != null) {
        const mins = Number(durationMinutes);
        if (!Number.isFinite(mins) || mins < 5 || mins > 10080) {
          throw new Error("Invalid mode duration: must be between 5 and 10080 minutes");
        }
        untilMs = now + Math.round(mins) * 60 * 1000;
      } else if (until != null && until !== "") {
        if (until === "next_block") {
          const sched = this.getScheduleEvaluation(new Date(now), { dryRun: true });
          const nextMs = sched?.nextDateStr && sched?.nextBlock?.start
            ? resolveLocalDateTimeToEpochMs(sched.nextDateStr, sched.nextBlock.start, tz)
            : NaN;
          untilMs = Number.isFinite(nextMs) && nextMs > now + 30 * 1000
            ? nextMs
            : now + Math.max(1, Number(sched?.minutesUntilNext || 60)) * 60 * 1000;
        } else if (typeof until === "number") {
          untilMs = until;
        } else {
          const raw = String(until).trim();
          const naive = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/);
          untilMs = naive ? resolveLocalDateTimeToEpochMs(naive[1], naive[2], tz) : Date.parse(raw);
        }
        if (!Number.isFinite(untilMs) || untilMs <= now + 30 * 1000) {
          throw new Error("Invalid mode expiry: time must be in the future");
        }
        if (untilMs > now + 30 * 86400 * 1000) {
          throw new Error("Invalid mode expiry: maximum duration is 30 days");
        }
      }
      if (untilMs != null) {
        modePatch.modeUntil = new Date(untilMs).toISOString();
      }
    }

    if ((modeName !== "holiday" || modePatch.modeUntil != null) && this.config.mode?.holidayReturnAt) {
      modePatch.holidayReturnAt = null;
    }
    this.config = this.db.saveConfig(deepMerge(this.config, { mode: modePatch }));
    this.configRevision++;
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
    if (modeName !== "auto") {
      for (const ov of Object.values(this.roomOverrides)) {
        ov.boost = null;
        ov.manualHold = null;
      }
      this.persistRuntime();
    }
    const timerDetail = untilMs != null
      ? `Resumes Auto in ${formatCompactDuration((untilMs - now) / 60000)} (${formatLocalHHMM(untilMs, tz)})`
      : "";
    this.db.logEvent("mode", `Mode switched to ${modeName.toUpperCase()}`, timerDetail);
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
    this.configRevision++;
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
    this.db.logEvent("schedule", enabled ? "WFH schedule enabled (today)" : "WFH schedule disabled", "");
    await this.evaluateAndApply("wfh_toggle");
  }

  async setTomorrowOverride(scheduleKey = null) {
    const clean = scheduleKey == null || scheduleKey === "" ? null : String(scheduleKey).toLowerCase();
    if (clean !== null && !["weekday", "weekend", "wfh"].includes(clean)) {
      throw new Error(`Invalid tomorrow schedule: ${scheduleKey}`);
    }
    const tz = this.config.location?.timezone || "Europe/London";
    const todayStr = getLocalNow(tz).dateStr;
    // Pure calendar arithmetic (DST-proof across 23h/25h UK clock changes)
    const tomorrowStr = addCalendarDays(todayStr, 1);
    this.config = this.db.saveConfig(
      deepMerge(this.config, {
        mode: {
          tomorrowSchedule: clean,
          tomorrowDate: clean ? tomorrowStr : null,
        },
      })
    );
    this.configRevision++;
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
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
    this.configRevision++;
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
    await this.presence.poll();
    this.db.logEvent("presence", val ? `Presence forced: ${val.toUpperCase()}` : "Presence returned to Auto Wi-Fi", "");
    await this.evaluateAndApply("presence_override");
  }

  async setHolidayReturn(returnAt = null) {
    let iso = null;
    if (returnAt) {
      let ms;
      if (typeof returnAt === "number") {
        ms = returnAt;
      } else {
        const raw = String(returnAt).trim();
        // Interpret naive YYYY-MM-DDTHH:MM strings in configured home timezone (never container UTC/host TZ)
        const naive = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/);
        if (naive) {
          const tz = this.config.location?.timezone || "Europe/London";
          ms = resolveLocalDateTimeToEpochMs(naive[1], naive[2], tz);
        } else {
          ms = Date.parse(raw);
        }
      }
      if (!Number.isFinite(ms)) throw new Error("Invalid holiday return date/time");
      iso = new Date(ms).toISOString();
    }
    const patch = { mode: { holidayReturnAt: iso, modeUntil: null } };
    if (iso) patch.mode.activeMode = "holiday";
    this.config = this.db.saveConfig(deepMerge(this.config, patch));
    this.configRevision++;
    this.lastEmpcPlan = null;
    this.lastEmpcAction = null;
    this._invalidateAnalyticsCache();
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
    this._invalidateEmpcPlanCache({ resetHistory: true });
    this._invalidateAnalyticsCache();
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

  async handleGeofenceWebhook({ action = "enter", person = "Household", minutesAway = 0 } = {}) {
    const act = String(action || "enter").toLowerCase();
    const who = String(person || "Household").trim().slice(0, 40) || "Household";
    if (act === "exit") {
      if (this.preArrival) {
        this.preArrival = null;
        this.persistRuntime();
      }
      if (typeof this.presence?.recordGeofenceEvent === "function") {
        this.presence.recordGeofenceEvent({ action: "exit", person: who });
      }
      this._invalidateEmpcPlanCache();
      this.db.logEvent("presence", `Geofence Exit (${who})`, "Explicit departure received; Sleep Lock bypassed");
      await this.evaluateAndApply("geofence_exit");
      return { ok: true, action: "exit", presence: this.presence.getState() };
    }
    if (act === "enter") {
      if (minutesAway > 0) {
        const pa = await this.triggerPreArrival({ minutesAway, person: who });
        return { ok: true, action: "enter", preArrival: pa, presence: this.presence.getState() };
      }
      if (typeof this.presence?.recordGeofenceEvent === "function") {
        this.presence.recordGeofenceEvent({ action: "enter", person: who });
      }
      this._invalidateEmpcPlanCache();
      this.db.logEvent("presence", `Geofence Enter (${who})`, "Arrival confirmed via geofence webhook");
      await this.evaluateAndApply("geofence_enter");
      return { ok: true, action: "enter", presence: this.presence.getState() };
    }
    throw new Error("action must be 'enter' or 'exit'");
  }

  getScheduleSuggestions() {
    const sinceMs = Date.now() - 21 * 86400 * 1000;
    const events = this.db.getEventsSince(sinceMs, ["manual", "boost", "override"]);
    return computeScheduleSuggestions({
      events,
      schedules: this.config.schedules,
      dismissedIds: this.config.dismissedSuggestions || [],
      timezone: this.config.location?.timezone || "Europe/London",
      locale: this.config.locale,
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
    this.configRevision++;
    this._invalidateEmpcPlanCache();
    this._invalidateAnalyticsCache();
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
      this.configRevision++;
      this._invalidateAnalyticsCache();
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
    this.configRevision++;
    this._invalidateAnalyticsCache();
    this.db.logEvent("config", "Boiler pressure & radiator check logged", `Reset counter at ${totalHeatingHours.toFixed(1)}h runtime`);
    this.emit("update");
    return this.getMaintenanceStatus();
  }

  getFollowMeCompensation(nodeId, dateObj = new Date(), { dryRun = false } = {}) {
    const primaryId = this.getPrimaryNodeId();
    const sc = this.config.sensorControl || { mode: "primary" };
    const mState = this.getRoomState(nodeId);
    if (Number(nodeId) !== primaryId || !sc.mode || sc.mode === "primary" || mState.temperatureC == null) {
      return { active: false, mode: sc.mode || "primary", compensationC: 0, controlTempC: mState.temperatureC, activeSensors: [] };
    }

    const allSensors = typeof this.matter.getAllSensors === "function"
      ? this.matter.getAllSensors()
      : (typeof this.matter.getAllNodes === "function" ? this.matter.getAllNodes() : []);

    // Exclude offline, stale (>20m silent or >90m Matter stale flag), or open-window draught sensors
    const now = dateObj.getTime();
    const available = allSensors.filter((s) => {
      if (!s.available || s.stale || !Number.isFinite(s.temperatureC)) return false;
      const repTs = s.lastTempReportAt ?? s.lastReportAt;
      if (Number.isFinite(repTs) && (now - repTs) > 20 * 60 * 1000) return false;
      const ov = this.roomOverrides[String(s.nodeId)];
      if (ov?.openWindow && ov.openWindow.expiresAt > now) return false;
      return true;
    });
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
      const rawList = (isNight ? sc.nightSensorIds : sc.daySensorIds) || [];
      // Default empty schedule sensor list to [primaryId] instead of silently averaging every sensor
      chosenIds = rawList.length > 0 ? rawList : [primaryId];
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
    let stallShed = false;
    const nid = Number(nodeId);
    if (compensationC > 0) {
      const tr = this.followMeStallTracker.get(nid);
      if (!tr) {
        if (!dryRun) {
          this.followMeStallTracker.set(nid, {
            startTs: now,
            startPrimaryC: mState.temperatureC,
            startRemoteC: controlTempC,
            shed: false,
          });
        }
      } else {
        const primaryRise = mState.temperatureC - tr.startPrimaryC;
        const remoteRise = controlTempC - tr.startRemoteC;
        const elapsedMin = Math.max(0, (now - tr.startTs) / 60000);
        const shedExpired = tr.shed && Number.isFinite(tr.shedAt) && (now - tr.shedAt >= 2 * 3600000);
        if (remoteRise >= 0.3 || shedExpired) {
          if (!dryRun) {
            this.followMeStallTracker.set(nid, {
              startTs: now,
              startPrimaryC: mState.temperatureC,
              startRemoteC: controlTempC,
              shed: false,
              shedAt: null,
            });
          }
        } else if (tr.shed || (elapsedMin >= 30 && primaryRise >= 1.5 && remoteRise <= 0.1)) {
          stallShed = true;
          compensationC = 0;
          if (!dryRun && !tr.shed) {
            tr.shed = true;
            tr.shedAt = now;
            this.db.logEvent(
              "safety",
              "Follow-Me compensation shed (remote room stalled)",
              `Primary rose +${primaryRise.toFixed(1)}°C while remote changed ${remoteRise >= 0 ? "+" : ""}${remoteRise.toFixed(1)}°C over ${Math.round(elapsedMin)}m`
            );
          }
        }
      }
    } else if (!dryRun && this.followMeStallTracker.has(nid)) {
      this.followMeStallTracker.delete(nid);
    }

    if (!dryRun) {
      this.followMeLastComp.set(nid, compensationC);
    }

    return {
      active: Math.abs(rawDelta) >= 0.15 || activeSensors.some((s) => s.nodeId !== primaryId),
      mode: sc.mode,
      period,
      controlTempC,
      compensationC,
      stallShed,
      activeSensors: activeSensors.map((s) => ({
        nodeId: s.nodeId,
        name: this.getRoomConfig(s.nodeId).name,
        temperatureC: s.temperatureC,
      })),
    };
  }

  _applyFollowMeBounded(baseTargetC, followMe, mState, frostC) {
    if (!followMe?.active || !followMe.compensationC) return { targetC: baseTargetC, appliedC: 0, ceilingCapped: false };
    let comp = followMe.compensationC;
    let ceilingCapped = false;
    // Primary-room overheat guard: prevent baking primary room above max(23.5°C, baseTarget + 3°C) if remote room is isolated/closed
    if (comp > 0 && mState?.temperatureC != null) {
      const overheatCeiling = Math.min(26.0, Math.max(23.5, baseTargetC + 3.0));
      if (mState.temperatureC >= overheatCeiling) {
        comp = 0;
        ceilingCapped = true;
      } else {
        const maxComp = Math.max(0, roundHalf(overheatCeiling - baseTargetC));
        if (comp > maxComp) {
          comp = maxComp;
          ceilingCapped = true;
        }
      }
    }
    const stepC = mState?.setpointStepC ?? 0.5;
    const adjusted = Math.max(frostC, Math.min(26.0, roundToStep(baseTargetC + comp, stepC)));
    return { targetC: adjusted, appliedC: Number((adjusted - baseTargetC).toFixed(2)), ceilingCapped };
  }

  // Ordinary Least Squares linear slope over recent buffer (immune to single-sample 0.1°C quantization noise)
  getRecentRiseStats(nodeId, now = Date.now(), { offStateOnly = false, postSetbackGraceMs = 5 * 60 * 1000 } = {}) {
    const allBuf = this.getTempBuffer(nodeId);
    let sourceBuf = allBuf;
    if (offStateOnly) {
      const recent = allBuf
        .filter((s) => s && Number.isFinite(s.ts) && Number.isFinite(s.tempC) && s.ts <= now && now - s.ts <= 30 * 60 * 1000)
        .sort((a, b) => a.ts - b.ts);
      const isOffOrSatisfied = (s) => (
        s.mode === "off" ||
        (Number.isFinite(s.targetC) && s.targetC <= s.tempC - 0.5)
      );
      let lastNonOffIdx = -1;
      let lastSetbackIdx = -1;
      for (let i = 0; i < recent.length; i++) {
        if (!isOffOrSatisfied(recent[i])) {
          lastNonOffIdx = i;
        } else if (i > 0) {
          const prev = recent[i - 1];
          const cur = recent[i];
          const modeDropped = prev.mode !== "off" && cur.mode === "off";
          const targetDropped = Number.isFinite(prev.targetC) && Number.isFinite(cur.targetC) && (prev.targetC - cur.targetC >= 0.5);
          if (modeDropped || targetDropped) lastSetbackIdx = i;
        }
      }
      if (recent.length === 0 || lastNonOffIdx === recent.length - 1) {
        return { rateCPerHr: 0, netRiseC: 0, spanMin: 0, samples: 0 };
      }
      const offStartIdx = Math.max(lastNonOffIdx + 1, lastSetbackIdx);
      const hadTransition = lastNonOffIdx >= 0 || lastSetbackIdx > 0;
      const minTs = hadTransition ? recent[offStartIdx].ts + Math.max(0, postSetbackGraceMs) : -Infinity;
      sourceBuf = recent.slice(offStartIdx).filter((s) => s.ts >= minTs);
    }

    const shortBuf = sourceBuf.filter((s) => now - s.ts <= 9 * 60 * 1000 && s.ts <= now);
    let buf = shortBuf;
    const shortSpanMin = shortBuf.length >= 2 ? (shortBuf[shortBuf.length - 1].ts - shortBuf[0].ts) / 60000 : 0;
    if (shortBuf.length < 3 || shortSpanMin < 5) {
      const medBuf = sourceBuf.filter((s) => now - s.ts <= 16 * 60 * 1000 && s.ts <= now);
      if (medBuf.length >= 2 && (medBuf[medBuf.length - 1].ts - medBuf[0].ts) / 60000 >= 5) {
        buf = medBuf;
      }
    }
    if (buf.length < 2) return { rateCPerHr: 0, netRiseC: 0, spanMin: 0, samples: buf.length };
    const t0 = buf[0].ts;
    const spanMin = (buf[buf.length - 1].ts - t0) / 60000;
    if (spanMin < 5) return { rateCPerHr: 0, netRiseC: 0, spanMin, samples: buf.length };

    const n = buf.length;
    let sumX = 0;
    let sumY = 0;
    for (const s of buf) {
      sumX += (s.ts - t0) / 3600000;
      sumY += s.tempC;
    }
    const meanX = sumX / n;
    const meanY = sumY / n;
    let num = 0;
    let den = 0;
    for (const s of buf) {
      const dx = (s.ts - t0) / 3600000 - meanX;
      num += dx * (s.tempC - meanY);
      den += dx * dx;
    }
    const rateCPerHr = den > 1e-9 ? Number((num / den).toFixed(2)) : 0;
    const netRiseC = Number((buf[buf.length - 1].tempC - buf[0].tempC).toFixed(2));
    return { rateCPerHr, netRiseC, spanMin: Number(spanMin.toFixed(1)), samples: n };
  }

  getRecentRiseRateCPerHr(nodeId, now = Date.now(), opts = undefined) {
    return this.getRecentRiseStats(nodeId, now, opts).rateCPerHr;
  }

  // --- Open Window Detection (Per Room & Passive Sensors) ---

  recordTempSample(state, nodeId = null) {
    if (!state || state.temperatureC == null) return;
    const id = Number(nodeId ?? state.nodeId ?? this.getPrimaryNodeId());
    const buf = this.getTempBuffer(id);
    const now = Date.now();
    buf.push({
      ts: now,
      tempC: state.temperatureC,
      humidityPct: state.humidityPct ?? null,
      targetC: state.targetC ?? null,
      mode: state.mode ?? null,
    });
    const cutoff = now - 45 * 60 * 1000;
    this.tempBuffers.set(id, buf.filter((s) => s.ts >= cutoff));
  }

  checkOpenWindow(state, nodeId = null, { isPassiveSensor = false } = {}) {
    const owCfg = this.config.openWindow;
    if (!owCfg?.enabled || !state || state.temperatureC == null) return;
    if (this.config.mode?.activeMode === "off") return;
    const id = Number(nodeId ?? state.nodeId ?? this.getPrimaryNodeId());
    const ov = this.getRoomOverrides(id);
    const room = this.getRoomConfig(id);
    const now = Date.now();

    // Early-resume MUST run BEFORE the state.mode === "off" guard because Open Window itself sets mode = "off"!
    if (ov.openWindow) {
      if (state.temperatureC < ov.openWindow.minTempSeenC) {
        ov.openWindow.minTempSeenC = state.temperatureC;
      }
      const elapsedMin = (now - ov.openWindow.detectedAt) / 60000;
      const risenC = state.temperatureC - ov.openWindow.minTempSeenC;
      if (elapsedMin >= 5 && risenC >= (owCfg.minResumeRiseC ?? 0.15)) {
        ov.openWindow = null;
        this.openWindowClearedAt.set(id, now);
        this._invalidateEmpcPlanCache();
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

    if (!isPassiveSensor && state.mode === "off") return;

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

    // Temperature + Humidity / Dew-Point sensor fusion (immune to cold humid UK winter rain AND hot shower steam)
    let humidityDeltaPct = null;
    let dewPointDeltaC = null;
    const curDewC = state.humidityPct != null ? calcDewPointC(state.temperatureC, state.humidityPct) : null;
    if (state.humidityPct != null) {
      let bestDelta = 0;
      let bestDewDelta = 0;
      for (const s of recent) {
        if (s.humidityPct == null) continue;
        if ((now - s.ts) / 60000 < 0.5) continue;
        const delta = state.humidityPct - s.humidityPct;
        if (Math.abs(delta) > Math.abs(bestDelta)) {
          bestDelta = delta;
        }
        if (curDewC != null) {
          const prevDew = calcDewPointC(s.tempC, s.humidityPct);
          if (prevDew != null) {
            const dDew = curDewC - prevDew;
            if (dDew < bestDewDelta) bestDewDelta = dDew;
          }
        }
      }
      if (bestDelta === 0 && peakHum != null) {
        bestDelta = state.humidityPct - peakHum;
      }
      if (bestDewDelta === 0 && curDewC != null && peakHum != null) {
        const peakDew = calcDewPointC(peakTemp, peakHum);
        if (peakDew != null) bestDewDelta = curDewC - peakDew;
      }
      humidityDeltaPct = Number(bestDelta.toFixed(1));
      dewPointDeltaC = Number(bestDewDelta.toFixed(2));
    }

    const tempThresh = owCfg.dropThresholdC ?? 0.6;
    const fusionTempThresh = Math.min(tempThresh, owCfg.humidityDropTempC ?? 0.35);
    const fusionHumThresh = owCfg.humidityShiftPct ?? 2.5;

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
    // Absolute moisture (dew-point) drop >= 1.2°C detects winter draughts even during humid UK rain while rejecting showers
    const dewPointDropQualifies = Boolean(
      dewPointDeltaC != null &&
      dewPointDeltaC <= -1.2 &&
      (airCheck?.outdoorDewPointC == null || airCheck.outdoorDewPointC < (curDewC ?? 99) - 0.8)
    );

    const tempOnlyTrigger = dtMin >= 0.5 && dropC >= tempThresh;
    const fusionTrigger = Boolean(
      dtMin >= 0.5 &&
      dropC >= fusionTempThresh &&
      (rhShiftQualifies || dewPointDropQualifies)
    );

    if (tempOnlyTrigger || fusionTrigger) {
      const pauseMin = owCfg.pauseMinutes ?? 20;
      const triggerType = tempOnlyTrigger
        ? "temp_only"
        : rhShiftQualifies
          ? "temp_humidity"
          : "temp_dewpoint";
      const rhTag = fusionTrigger && humidityDeltaPct != null && rhShiftQualifies
        ? `, RH ${humidityDeltaPct > 0 ? "+" : ""}${humidityDeltaPct.toFixed(1)}%`
        : fusionTrigger && dewPointDeltaC != null
          ? `, dew pt ${dewPointDeltaC.toFixed(1)}°C`
          : "";
      ov.openWindow = {
        detectedAt: now,
        expiresAt: now + pauseMin * 60 * 1000,
        dropC,
        humidityDeltaPct,
        dewPointDeltaC,
        triggerType,
        triggerTempC: state.temperatureC,
        minTempSeenC: state.temperatureC,
      };
      this._invalidateEmpcPlanCache();
      this.thermalTracker = null;
      this.overshootTracker = null;
      this.persistRuntime();
      this.db.logEvent(
        "window",
        `${room.name}: Open window detected (-${dropC.toFixed(2)}°C${rhTag} in ${Math.max(1, Math.round(dtMin))}m)`,
        isPassiveSensor
          ? `Excluding ${room.name} from Follow-Me for ${pauseMin} minutes`
          : `Pausing heating for ${pauseMin} minutes`
      );
      this.notifications?.notify({
        eventType: "openWindow",
        title: `${room.name}: Open window detected`,
        message: formatOpenWindowNotification({
          dropC,
          rhTag,
          durationMin: dtMin,
          pauseMin,
          config: this.config,
        }),
        severity: "warning",
        dedupeKey: `open_window:${id}`,
        cooldownMinutes: 15,
      });
      this.evaluateAndApply("open_window_detected");
    }
  }

  // --- Thermal Rate Learner (Primary Zone, monotonic elapsed timing + wind_dir logging) ---

  updateThermalLearning(state, nowOverride = null) {
    const now = nowOverride ?? Date.now();
    const pid = this.getPrimaryNodeId();
    if (!state || state.temperatureC == null || state.targetC == null || this.isWindowOpenForRoom(pid, now)) {
      this.thermalTracker = null;
      this.overshootTracker = null;
      return;
    }
    const monoNow = performance.now();
    const useWall = nowOverride != null;
    const gap = state.targetC - state.temperatureC;
    const fmComp = this.followMeLastComp.get(pid) ?? 0;

    const desiredKind =
      state.mode === "heat" && gap >= 0.8
        ? "heatup"
        : state.mode === "off" || gap <= -0.8
          ? "cooldown"
          : null;

    // Track post-heating thermal-inertia overshoot for 20 minutes after approaching target
    if (desiredKind === "heatup") {
      this.lastHeatupInfo = { ts: now, mono: monoNow, targetC: state.targetC, fmComp };
    }
    if (this.overshootTracker) {
      // Abort overshoot measurement if user/schedule stepped target up >= 0.4°C or Follow-Me shifted mid-window
      if (
        (this.overshootTracker.targetC != null && state.targetC - this.overshootTracker.targetC >= 0.4) ||
        this.overshootTracker.fmComp !== fmComp
      ) {
        this.overshootTracker = null;
      } else {
        if (state.temperatureC > this.overshootTracker.peakTempC) {
          this.overshootTracker.peakTempC = state.temperatureC;
        }
        const elapsedMin = useWall
          ? (now - this.overshootTracker.startedAt) / 60000
          : Math.max(0, (monoNow - this.overshootTracker.startedMono) / 60000);
        if (elapsedMin >= 20) {
          const coastC = Number(Math.max(0, this.overshootTracker.peakTempC - this.overshootTracker.baseTempC).toFixed(2));
          // Record 0.0°C runs too (unbiased sample mean — previously >= 0.1 truncated zero-overshoot runs!)
          if (coastC >= 0 && coastC <= 1.8) {
            this.db.addThermalSample("overshoot", coastC, 0, null, null, this.config.flatProfile?.boilerFlowTempC ?? null, null);
          }
          this.overshootTracker = null;
        }
      }
    } else if (
      this.lastHeatupInfo &&
      (useWall ? (now - this.lastHeatupInfo.ts) : (monoNow - this.lastHeatupInfo.mono)) <= 25 * 60 * 1000 &&
      gap <= 0.15 &&
      gap >= -0.3
    ) {
      this.overshootTracker = {
        startedAt: now,
        startedMono: monoNow,
        baseTempC: state.temperatureC,
        peakTempC: state.temperatureC,
        targetC: state.targetC,
        fmComp,
      };
      this.lastHeatupInfo = null;
    }

    if (!desiredKind) {
      this.thermalTracker = null;
      return;
    }

    if (!this.thermalTracker || this.thermalTracker.kind !== desiredKind) {
      this.thermalTracker = { kind: desiredKind, startTs: now, startMono: monoNow, startTempC: state.temperatureC };
      return;
    }

    const elapsedHr = useWall
      ? (now - this.thermalTracker.startTs) / 3600000
      : Math.max(0, (monoNow - this.thermalTracker.startMono) / 3600000);
    const deltaTemp = state.temperatureC - this.thermalTracker.startTempC;

    const flowC = this.config.flatProfile?.boilerFlowTempC ?? null;
    if (desiredKind === "heatup" && elapsedHr >= 0.4 && deltaTemp >= 0.4) {
      const rate = Number((deltaTemp / elapsedHr).toFixed(2));
      if (rate >= 0.3 && rate <= 5.0) {
        const w = this.weather.getData();
        const deltaT = w?.current?.tempC != null ? state.temperatureC - w.current.tempC : 13;
        const solarWm2 = w?.exposure?.currentTiltedWm2 ?? w?.current?.directWm2 ?? null;
        this.db.addThermalSample("heatup", rate, Number(deltaT.toFixed(1)), w?.current?.windKmh, solarWm2, flowC, w?.current?.windDir ?? null);
        this.thermalTracker = { kind: desiredKind, startTs: now, startMono: monoNow, startTempC: state.temperatureC };
      }
    } else if (desiredKind === "cooldown" && elapsedHr >= 0.6 && deltaTemp <= -0.25) {
      const rate = Number((Math.abs(deltaTemp) / elapsedHr).toFixed(2));
      if (rate >= 0.08 && rate <= 2.5) {
        const w = this.weather.getData();
        const deltaT = w?.current?.tempC != null ? state.temperatureC - w.current.tempC : 13;
        const solarWm2 = w?.exposure?.currentTiltedWm2 ?? w?.current?.directWm2 ?? null;
        this.db.addThermalSample("cooldown", rate, Number(deltaT.toFixed(1)), w?.current?.windKmh, solarWm2, flowC, w?.current?.windDir ?? null);
        this.thermalTracker = { kind: desiredKind, startTs: now, startMono: monoNow, startTempC: state.temperatureC };
      }
    }
  }

  getEffectiveThermalRates(now = Date.now()) {
    const refNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const fp = this.config.flatProfile || {};
    const flowC = fp.boilerFlowTempC ?? 58;
    const areaM2 = fp.floorAreaM2 ?? 60;
    const stats = this.db.getThermalStats(flowC);

    // BS EN 442 logarithmic mean water-to-air temperature difference (ΔT_ln)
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

    const coolSamples = (this.db.getThermalSamplesSince?.(refNow - 60 * 86400 * 1000, "cooldown") || [])
      .filter((s) => s && Number(s.ts) <= refNow);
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
    const estimatedEfficiencyPct = boilerSpecs.heatingSource === "heat_pump"
      ? Math.round(computeHeatPumpCop(outC, flowC) * 100)
      : boilerSpecs.heatingSource === "electric_direct"
        ? 100
        : Math.round(computeBoilerCondensingEfficiency(flowC));
    const condensingStatus = boilerSpecs.heatingSource === "heat_pump"
      ? `Heat pump (COP ${(estimatedEfficiencyPct / 100).toFixed(2)})`
      : boilerSpecs.heatingSource === "electric_direct"
        ? "Direct electric (100%)"
        : estReturnC <= 45 ? "High efficiency (deep condensing)" :
          estReturnC <= 53 ? "Good (condensing)" :
          "Non-condensing (flow temp high)";
    const estimatedSavingsPct = boilerSpecs.heatingSource === "gas_boiler"
      ? Math.max(0, Number((((estimatedEfficiencyPct - 84) / estimatedEfficiencyPct) * 100).toFixed(1)))
      : 0;
    const rcParams = deriveHomeThermalParams({
      flatProfile: this.getEffectiveFlatProfile(),
      energyCfg: this.config.energy,
      thermal: {
        heatUpRateCPerHour: heatUpRate,
        coolDownRateCPerHour: coolDownRate,
        heatupRefDeltaT,
        cooldownAvgDeltaT: stats.cooldownAvgDeltaT ?? null,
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
        physicsModelVersion: Number(learnedCfg.physicsModelVersion || 2),
        confidence: adaptiveConfidence,
        accuracyPct: learnedCfg.accuracyPct ?? null,
        outOfSampleAccuracyPct: learnedCfg.outOfSampleAccuracyPct ?? learnedCfg.accuracyPct ?? null,
        maeKwhPerSlot: learnedCfg.maeKwhPerSlot ?? null,
        maeKwhPerHour: learnedCfg.maeKwhPerHour ?? null,
        biasPct: learnedCfg.biasPct ?? null,
        evaluatedSlots: Number(learnedCfg.evaluatedSlots || 0),
        calibrationCount: Number(learnedCfg.calibrationCount || 0),
        lastCalibratedAt: learnedCfg.lastCalibratedAt ?? null,
        calibrationWatermarkTs: learnedCfg.calibrationWatermarkTs ?? null,
        residualGain: boilerSpecs.residualGain,
        rampMultiplier: boilerSpecs.rampMultiplier,
        rampLearned: learnedCfg.rampMultiplier != null,
        tpiBandwidthC: boilerSpecs.tpiBandwidthC,
        tpiLearned: learnedCfg.tpiBandwidthC != null,
        nonHeatingKwhPerDay: boilerSpecs.nonHeatingBaseKwhPerDay,
        nonHeatingWeekdayKwhPerDay: boilerSpecs.nonHeatingWeekdayKwhPerDay,
        nonHeatingWeekendKwhPerDay: boilerSpecs.nonHeatingWeekendKwhPerDay,
        nonHeatingLearned: learnedCfg.nonHeatingKwhPerDay != null,
        standbyTrickleKwhPerDay: learnedCfg.standbyTrickleKwhPerDay ?? null,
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

  // --- Schedule & Decision Engine (DST-exact, cross-midnight aware, Per Room) ---

  _resolveScheduleNameForDate(dateStr, weekday, modeCfg) {
    const isWeekend = weekday === "Sat" || weekday === "Sun";
    const wfhMatches = Boolean(modeCfg?.wfhToday && (!modeCfg?.wfhDate || modeCfg.wfhDate === dateStr));
    if (wfhMatches) return "wfh";
    if (modeCfg?.tomorrowSchedule && modeCfg?.tomorrowDate === dateStr) return modeCfg.tomorrowSchedule;
    return isWeekend ? "weekend" : "weekday";
  }

  _getSortedScheduleBlocks(schedName) {
    const rawBlocks = this.config.schedules?.[schedName] || this.config.schedules.weekday || [];
    return [...rawBlocks]
      .filter((b) => b && typeof b.start === "string" && Number.isFinite(Number(b.targetC)))
      .map((b) => ({ ...b, targetC: Number(b.targetC), mins: parseHHMM(b.start) }))
      .sort((a, b) => a.mins - b.mins);
  }

  getScheduleEvaluation(dateObj = new Date(), { dryRun = false } = {}) {
    const tz = this.config.location?.timezone || "Europe/London";
    const nowLocal = getLocalNow(tz, dateObj);

    if (!dryRun) {
      if (this.config.mode?.wfhToday && this.config.mode?.wfhDate && this.config.mode.wfhDate !== nowLocal.dateStr) {
        this.config = this.db.saveConfig(
          deepMerge(this.config, { mode: { wfhToday: false, wfhDate: null } })
        );
        this.configRevision++;
        this.db.logEvent("schedule", "WFH schedule auto-reset at midnight", "");
      }
      if (this.config.mode?.tomorrowDate && nowLocal.dateStr > this.config.mode.tomorrowDate) {
        this.config = this.db.saveConfig(
          deepMerge(this.config, { mode: { tomorrowSchedule: null, tomorrowDate: null } })
        );
        this.configRevision++;
        this.db.logEvent("schedule", "Tomorrow schedule override cleared after date passed", "");
      }
    }

    const schedName = this._resolveScheduleNameForDate(nowLocal.dateStr, nowLocal.weekday, this.config.mode);
    const blocks = this._getSortedScheduleBlocks(schedName);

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

    let currentBlock;
    let nextBlock;
    let nextDateStr = nowLocal.dateStr;

    if (nowLocal.minutesOfDay < blocks[0].mins) {
      // Before today's first block: inherit the final block of YESTERDAY's schedule
      const yestDateStr = addCalendarDays(nowLocal.dateStr, -1);
      const yestWeekday = getWeekdayForCalendarDate(yestDateStr);
      const yestSchedName = this._resolveScheduleNameForDate(yestDateStr, yestWeekday, this.config.mode);
      const yestBlocks = this._getSortedScheduleBlocks(yestSchedName);
      currentBlock = yestBlocks.length > 0 ? yestBlocks[yestBlocks.length - 1] : blocks[blocks.length - 1];
      nextBlock = blocks[0];
      nextDateStr = nowLocal.dateStr;
    } else {
      let activeIdx = 0;
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].mins <= nowLocal.minutesOfDay) activeIdx = i;
      }
      currentBlock = blocks[activeIdx];
      if (activeIdx + 1 < blocks.length) {
        nextBlock = blocks[activeIdx + 1];
        nextDateStr = nowLocal.dateStr;
      } else {
        // Cross-midnight transition: look up TOMORROW's actual schedule (e.g. Fri night -> Sat weekend, or Tomorrow Override!)
        nextDateStr = addCalendarDays(nowLocal.dateStr, 1);
        const tomWeekday = getWeekdayForCalendarDate(nextDateStr);
        const tomSchedName = this._resolveScheduleNameForDate(nextDateStr, tomWeekday, this.config.mode);
        const tomBlocks = this._getSortedScheduleBlocks(tomSchedName);
        nextBlock = tomBlocks.length > 0 ? tomBlocks[0] : blocks[0];
      }
    }

    // DST-exact wall-clock duration until nextBlock in UTC epoch milliseconds
    const nextEpochMs = resolveLocalDateTimeToEpochMs(nextDateStr, nextBlock.start, tz);
    let minutesUntilNext;
    if (Number.isFinite(nextEpochMs) && nextEpochMs > dateObj.getTime()) {
      minutesUntilNext = Math.max(1, Math.round((nextEpochMs - dateObj.getTime()) / 60000));
    } else {
      minutesUntilNext = nextBlock.mins - nowLocal.minutesOfDay;
      if (minutesUntilNext <= 0) minutesUntilNext += 24 * 60;
    }

    return {
      scheduleName: schedName,
      localTime: `${String(nowLocal.hour).padStart(2, "0")}:${String(nowLocal.minute).padStart(2, "0")}`,
      weekday: nowLocal.weekday,
      currentBlock,
      nextBlock,
      nextDateStr,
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
    const loc = resolveLocale(this.config);
    const fmtT = (c, opts = {}) => formatTemp(c, loc, opts);
    const fmtD = (dc, opts = {}) => formatDeltaTemp(dc, loc, opts);
    const steps = [];

    steps.push({
      step: "Frost Guard",
      active: rc === "frost_guard" || Boolean(d.frostGuardFloorActive),
      impact: rc === "frost_guard" ? `Floor ${fmtT(roundHalf(frostC + 0.5))}` : d.frostGuardFloorActive ? "Active (above floor)" : "Standby",
      detail: rc === "frost_guard"
        ? `Indoor temperature dropped to or below ${fmtT(frostC)} safety floor.`
        : `Safety floor armed at ${fmtT(frostC)} (overrides Off mode; never caps higher targets).`,
    });

    const tz = this.config.location?.timezone || "Europe/London";
    const modeUntilRaw = this.config.mode?.modeUntil || null;
    const modeUntilMs = modeUntilRaw ? Date.parse(String(modeUntilRaw)) : NaN;
    const hasModeTimer = activeMode !== "auto" && Number.isFinite(modeUntilMs) && modeUntilMs > Date.now();
    const modeUntilText = hasModeTimer
      ? ` until ${formatLocalHHMM(modeUntilMs, tz)} (${formatCompactDuration((modeUntilMs - Date.now()) / 60000)} left), then resumes Auto`
      : "";

    steps.push({
      step: "Operating Mode",
      active: activeMode !== "auto",
      impact: hasModeTimer ? `${activeMode.toUpperCase()} (${formatCompactDuration((modeUntilMs - Date.now()) / 60000)})` : activeMode.toUpperCase(),
      detail: activeMode === "auto"
        ? "Following automatic schedule and smart optimisations."
        : `Manual system mode set to ${activeMode.toUpperCase()}${modeUntilText}.`,
    });

    steps.push({
      step: "Open Window",
      active: rc === "open_window",
      impact: rc === "open_window" ? "Paused (Off)" : "Clear",
      detail: d.openWindow
        ? `Rapid drop (${fmtD(-Math.abs(Number(d.openWindow.dropC || 0)), { decimals: 2 })}) paused heating.`
        : Array.isArray(d.haWindowContacts) && d.haWindowContacts.length > 0
          ? `Home Assistant window contact (${d.haWindowContacts.join(", ")}) paused heating.`
          : "No draught or open window detected.",
    });

    steps.push({
      step: "Boost / Manual Hold",
      active: rc === "boost" || rc === "manual_hold",
      impact: rc === "boost" || rc === "manual_hold" ? fmtT(decision.desiredTargetC) : "None",
      detail: d.boost
        ? `Quick boost active: ${d.boost.label || fmtT(d.boost.targetC)}.`
        : d.manualHold
          ? `Manual hold from ${d.manualHold.source || "user"}.`
          : "No active manual override.",
    });

    steps.push({
      step: "Presence / Pre-Arrival",
      active: rc === "away" || Boolean(d.preArrivalActive),
      impact: rc === "away" ? "Away setback" : d.preArrivalActive ? "Pre-warming" : pState?.sleepLocked ? "Sleep Lock" : (pState?.isHome ? "Home" : "Ignored"),
      detail: d.preArrivalActive
        ? "Pre-arrival warm-up overriding Auto-Away."
        : pState?.sleepLocked
          ? "Overnight Sleep Lock protecting Home status during Wi-Fi deep sleep."
          : rc === "away"
            ? "No tracked phones on Wi-Fi beyond grace window."
            : pState?.isHome ? "Household detected at home." : "Presence automation disabled or overridden.",
    });

    if (sched?.currentBlock) {
      const offTag = room.offsetC !== 0 ? ` (${fmtD(room.offsetC)} room offset)` : "";
      steps.push({
        step: "Base Schedule",
        active: ["schedule", "preheat", "optimal_stop", "solar_trim", "coast_in", "grid_preheat", "grid_coast", "multiroom_demand"].includes(rc),
        impact: fmtT(sched.currentBlock.targetC),
        detail: `${sched.scheduleName.toUpperCase()} · ${sched.currentBlock.label} (${sched.currentBlock.start})${offTag}.`,
      });
    }

    steps.push({
      step: "Pre-Heat / Optimal Stop",
      active: rc === "preheat" || rc === "optimal_stop",
      impact: rc === "preheat" ? fmtT(d.preheatInfo?.nextTargetC ?? decision.desiredTargetC) : rc === "optimal_stop" ? "Coasting" : "Idle",
      detail: rc === "preheat" && d.preheatInfo
        ? `Warming ${d.preheatInfo.requiredLeadMin}m ahead for ${d.preheatInfo.nextStart} (${d.preheatInfo.weatherSource} ${fmtT(d.preheatInfo.forecastTempC)}).`
        : rc === "optimal_stop"
          ? "Coasting early into upcoming lower setback."
          : d.preheatInfo
            ? `Next block ${d.preheatInfo.nextStart} needs ~${d.preheatInfo.requiredLeadMin}m lead.`
            : "No transition trigger active right now.",
    });

    steps.push({
      step: "Facade Solar Trim",
      active: Boolean(d.solarTrimmed),
      impact: d.solarTrimmed ? "Trimmed" : "None",
      detail: d.solarTrimmed ? "Direct facade solar gain trimmed target to prevent overheating." : "No solar trim applied.",
    });

    steps.push({
      step: "Grid / ToU Shift",
      active: Boolean(d.gridShift && d.gridShift.deltaC !== 0),
      impact: d.gridShift?.deltaC ? fmtD(d.gridShift.deltaC) : "Neutral",
      detail: d.gridShift?.reason || "Grid carbon / tariff shifting inactive or neutral.",
    });

    steps.push({
      step: "Coast-In Anti-Overshoot",
      active: Boolean(d.coastInActive),
      impact: d.coastInActive ? fmtD(-0.5) : "Idle",
      detail: d.coastInActive ? "Rising briskly near target; trimming early to damp thermal inertia." : "Not approaching target rapidly.",
    });

    steps.push({
      step: "Follow-Me Sensor",
      active: Boolean(fm?.active && fm.compensationC !== 0),
      impact: fm?.active && fm.compensationC ? fmtD(fm.compensationC) : "Off",
      detail: fm?.active
        ? `Steering toward ${(fm.activeSensors || []).map((s) => s.name).join(" + ")} (${fmtT(fm.controlTempC)}).`
        : "Using primary thermostat sensor directly.",
    });

    if (d.dwellGuardActive) {
      steps.push({
        step: "Actuator Dwell Guard",
        active: true,
        impact: "Short-cycle held",
        detail: "Holding previous boiler state until minimum on/off dwell time elapses.",
      });
    }

    return steps;
  }

  computeDecision(nodeId = null, nowOverride = null, { dryRun = false } = {}) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const room = this.getRoomConfig(id);
    const pState = this.getEffectivePresenceState();
    const dec = this._computeDecisionCore(id, nowOverride, room, pState, { dryRun });
    dec.details = {
      ...(dec.details || {}),
      explainSteps: this.buildExplainSteps(dec, room, pState),
    };
    return dec;
  }

  _computeDecisionCore(id, nowOverride, room, pState, { dryRun = false } = {}) {
    const now = nowOverride ?? Date.now();
    const dateObj = new Date(now);
    const mState = this.getRoomState(id);
    const ov = this.getRoomOverrides(id);
    const wData = this.weather.getData();
    const thermal = this.getEffectiveThermalRates();
    const sched = this.getScheduleEvaluation(dateObj, { dryRun });
    const followMe = this.getFollowMeCompensation(id, dateObj, { dryRun });

    if (!dryRun) {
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
      if (runtimeChanged) {
        this._invalidateEmpcPlanCache({ resetHistory: true });
        this.persistRuntime();
      }
    }

    // Evaluate timed Operating Mode expiry (auto-revert Eco / Off / Holiday back to Auto)
    const tzMode = this.config.location?.timezone || "Europe/London";
    const rawMode = this.config.mode?.activeMode || "auto";
    const modeUntilRaw = this.config.mode?.modeUntil || null;
    const modeUntilMs = modeUntilRaw ? Date.parse(String(modeUntilRaw)) : NaN;
    let effectiveMode = rawMode;
    let activeModeUntilMs = null;
    if (rawMode !== "auto" && Number.isFinite(modeUntilMs)) {
      if (now >= modeUntilMs) {
        effectiveMode = "auto";
        if (!dryRun) {
          this.config = this.db.saveConfig(
            deepMerge(this.config, { mode: { activeMode: "auto", modeUntil: null } })
          );
          this.configRevision++;
          this._invalidateEmpcPlanCache({ resetHistory: true });
          this._invalidateAnalyticsCache();
          this.db.logEvent("mode", `Timed ${rawMode.toUpperCase()} ended: resumed Auto schedule`, "Returning to automatic schedule");
        }
      } else {
        activeModeUntilMs = modeUntilMs;
      }
    }
    const modeRemainingMin = activeModeUntilMs != null ? Math.max(1, Math.ceil((activeModeUntilMs - now) / 60000)) : null;
    const modeTimerTag = activeModeUntilMs != null
      ? ` · resumes Auto in ${formatCompactDuration(modeRemainingMin)} (${formatLocalHHMM(activeModeUntilMs, tzMode)})`
      : "";
    const modeTimerDetails = activeModeUntilMs != null
      ? { modeUntil: new Date(activeModeUntilMs).toISOString(), modeRemainingMin }
      : {};

    // Evaluate Frost Guard latch state first (enforced as a MINIMUM FLOOR on the final decision — never caps higher targets!)
    const frostC = Math.max(5, Math.min(12, Number(this.config.temperatures?.frostMinC ?? 8)));
    const frostTargetC = roundHalf(frostC + 0.5);
    if (!dryRun && mState.temperatureC != null) {
      if (mState.temperatureC <= frostC) {
        if (!this.frostGuardActive.get(id)) {
          this.frostGuardActive.set(id, true);
          const msg = formatFrostGuardNotification({
            roomName: room.name,
            temperatureC: mState.temperatureC,
            frostMinC: frostC,
            targetC: frostTargetC,
            config: this.config,
          });
          this.db.logEvent("alert", `${room.name}: Frost guard activated`, msg);
          this.notifications?.notify({
            eventType: "frostGuard",
            title: `Frost Protection Active (${room.name})`,
            message: msg,
            severity: "critical",
            dedupeKey: `frost_guard:${id}`,
            cooldownMinutes: 120,
          });
        }
      } else if (this.frostGuardActive.get(id) && mState.temperatureC >= frostC + 0.5) {
        this.frostGuardActive.delete(id);
        this.db.logEvent("alert", `${room.name}: Frost guard cleared`, `Indoor temp recovered to ${mState.temperatureC.toFixed(1)}°C`);
      }
    }
    const isFrostActive = Boolean(
      this.frostGuardActive.get(id) ||
      (dryRun && mState.temperatureC != null && mState.temperatureC <= frostC)
    );
    const loc = resolveLocale(this.config);
    const fmtT = (c, opts = {}) => formatTemp(c, loc, opts);
    const fmtD = (dc, opts = {}) => formatDeltaTemp(dc, loc, opts);

    const finalizeWithFrostFloor = (dec) => {
      if (!isFrostActive) return dec;
      if (dec.desiredMode !== "heat" || Number(dec.desiredTargetC) < frostTargetC) {
        return {
          nodeId: id,
          desiredMode: "heat",
          desiredTargetC: frostTargetC,
          reasonCode: "frost_guard",
          reasonText: `Frost protection active (${fmtT(frostC)} floor → ${fmtT(frostTargetC)})`,
          details: { ...(dec.details || {}), sched, thermal, followMe, frostMinC: frostC, frostTargetC, overriddenReason: dec.reasonCode },
          evaluatedAt: now,
        };
      }
      // Normal decision is already heating above the frost floor (e.g. 21°C Schedule or Boost) — NEVER cap it down!
      return {
        ...dec,
        details: { ...(dec.details || {}), frostMinC: frostC, frostGuardFloorActive: true },
      };
    };

    const clearAutoLatches = () => {
      if (dryRun) return;
      this.preheatLatch.delete(id);
      this.optimalStopLatch.delete(id);
      this.solarTrimLatch.delete(id);
      this.coastInLatch.delete(id);
    };

    // 1. System Off
    if (effectiveMode === "off") {
      clearAutoLatches();
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "off",
        desiredTargetC: frostC,
        reasonCode: "system_off",
        reasonText: `Heating turned Off${modeTimerTag}`,
        details: { sched, thermal, followMe, ...modeTimerDetails },
        evaluatedAt: now,
      });
    }

    // 2. Open Window Pause (0-second HA binary window contact OR statistical temperature drop)
    if (this.config.bridges?.ha?.enabled && this.haBridge?.isAnyWindowContactOpen?.(now)) {
      clearAutoLatches();
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "off",
        desiredTargetC: mState.targetC ?? this.config.temperatures.awayC,
        reasonCode: "open_window",
        reasonText: "Open window contact sensor active (HA bridge) — paused immediately",
        details: { haWindowContacts: this.haBridge.getStatus(now).openWindows, sched, thermal, followMe },
        evaluatedAt: now,
      });
    }
    const activeOpenWindow = ov.openWindow && now < ov.openWindow.expiresAt ? ov.openWindow : null;
    if (activeOpenWindow) {
      clearAutoLatches();
      const remMin = Math.max(1, Math.ceil((activeOpenWindow.expiresAt - now) / 60000));
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "off",
        desiredTargetC: mState.targetC ?? this.config.temperatures.awayC,
        reasonCode: "open_window",
        reasonText: `Open window pause (${fmtD(-Math.abs(Number(activeOpenWindow.dropC || 0)), { decimals: 2 })} drop) · ${remMin}m left`,
        details: { openWindow: activeOpenWindow, sched, thermal, followMe },
        evaluatedAt: now,
      });
    }

    // 3. Boost
    const activeBoost = ov.boost && now < ov.boost.expiresAt ? ov.boost : null;
    if (activeBoost) {
      clearAutoLatches();
      const remMin = Math.max(1, Math.ceil((activeBoost.expiresAt - now) / 60000));
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: activeBoost.targetC,
        reasonCode: "boost",
        reasonText: `Boost active (${fmtT(activeBoost.targetC)}) · ${remMin}m left`,
        details: { boost: activeBoost, sched, thermal, followMe },
        evaluatedAt: now,
      });
    }

    // 4. Manual Hold
    const activeHold = ov.manualHold && now < ov.manualHold.expiresAt ? ov.manualHold : null;
    if (activeHold) {
      clearAutoLatches();
      const remMin = Math.max(1, Math.ceil((activeHold.expiresAt - now) / 60000));
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: activeHold.mode || "heat",
        desiredTargetC: activeHold.targetC ?? this.config.temperatures.dayC,
        reasonCode: "manual_hold",
        reasonText: `Manual hold (${activeHold.source}) · ${remMin}m left`,
        details: { manualHold: activeHold, sched, thermal, followMe },
        evaluatedAt: now,
      });
    }

    const exposure = wData?.exposure;
    const outdoorC = wData?.current?.tempC ?? 10;
    const indoorC = followMe.controlTempC ?? mState.temperatureC ?? this.config.temperatures.dayC;
    const tz = this.config.location?.timezone || "Europe/London";
    const localNow = getLocalNow(tz, dateObj);

    // 4b. Opt-in Summer TRV Valve Anti-Seize Exercise (gated to daytime 10:00-16:00, !holiday, outdoor < 24°C, online, !dryRun)
    const activeValveEx = this.valveExercise.get(id);
    if (activeValveEx && now >= activeValveEx.expiresAt) {
      if (!dryRun) {
        this.valveExercise.delete(id);
        this._invalidateEmpcPlanCache({ resetHistory: true });
        this.persistRuntime();
      }
    } else if (activeValveEx && now < activeValveEx.expiresAt) {
      const remMin = Math.max(1, Math.ceil((activeValveEx.expiresAt - now) / 60000));
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: activeValveEx.targetC,
        reasonCode: "valve_exercise",
        reasonText: `TRV anti-seize valve exercise (${remMin}m left)`,
        details: { sched, thermal, followMe, valveExercise: activeValveEx },
        evaluatedAt: now,
      });
    } else if (
      !dryRun &&
      mState.available !== false &&
      effectiveMode !== "holiday" &&
      localNow.hour >= 10 && localNow.hour < 16 &&
      outdoorC < 24 &&
      this.config.maintenance?.enabled !== false &&
      this.config.maintenance?.valveExerciseEnabled
    ) {
      const maint = this.getMaintenanceStatus(now);
      if (maint.valveExerciseDue) {
        // Compute room-specific exercise target per room and persist across restarts
        for (const rId of this.getRoomIds()) {
          const rSt = this.getRoomState(rId);
          const rIn = rSt.temperatureC ?? indoorC;
          const rTarget = Math.min(28, Math.max(24, roundHalf(rIn + 3)));
          this.valveExercise.set(rId, { startedAt: now, expiresAt: now + 3 * 60 * 1000, targetC: rTarget });
        }
        this.persistRuntime();
        this.config = this.db.saveConfig(deepMerge(this.config, { maintenance: { lastValveExerciseAt: now } }));
        this.configRevision++;
        this._invalidateEmpcPlanCache({ resetHistory: true });
        this.db.logEvent(
          "maintenance",
          "Summer TRV anti-seize valve exercise started",
          `Exercising radiator valves for 3 min after ${maint.daysSinceLastHeating}d idle`
        );
        const myEx = this.valveExercise.get(id);
        return finalizeWithFrostFloor({
          nodeId: id,
          desiredMode: "heat",
          desiredTargetC: myEx.targetC,
          reasonCode: "valve_exercise",
          reasonText: "TRV anti-seize valve exercise (3m left)",
          details: { sched, thermal, followMe, valveExercise: myEx },
          evaluatedAt: now,
        });
      }
    }

    // 5. Holiday (with automatic dated return pre-heating)
    if (effectiveMode === "holiday") {
      const retRaw = this.config.mode?.holidayReturnAt;
      const retMs = retRaw ? Date.parse(String(retRaw)) : NaN;
      if (Number.isFinite(retMs)) {
        if (now >= retMs) {
          if (!dryRun) {
            this.config = this.db.saveConfig(
              deepMerge(this.config, { mode: { activeMode: "auto", holidayReturnAt: null } })
            );
            this.configRevision++;
            this._invalidateEmpcPlanCache({ resetHistory: true });
            this._invalidateAnalyticsCache();
            this.db.logEvent("mode", "Holiday ended: resumed Auto schedule", "Welcome home");
          }
        } else {
          const minsUntilReturn = Math.ceil((retMs - now) / 60000);
          const returnTargetC = Math.max(frostC, Math.min(26, roundHalf(this.config.temperatures.dayC + room.offsetC)));
          const neededRiseC = Math.max(0, returnTargetC - indoorC);
          const holWeather = computeForecastWindowWeather(wData, this.getEffectiveFlatProfile(), {
            minutesUntilTarget: minsUntilReturn,
            windowMinutes: 180,
            nowMs: now,
          });
          const deltaT = Math.max(4, returnTargetC - holWeather.tempC);
          const refDeltaT = Math.max(6, thermal.heatupRefDeltaT ?? 13);
          const refWindMult = Math.max(1.0, thermal.heatupRefWindMult ?? 1.0);
          const coldPenalty = Math.max(0.75, Math.min(1.45, deltaT / refDeltaT));
          const windMult = holWeather.windHeatLossMultiplier;
          const relWindPenalty = Math.max(0.85, Math.min(1.35, windMult / refWindMult));
          const effRate = Math.max(0.45, thermal.heatUpRateCPerHour / (coldPenalty * relWindPenalty));
          const requiredLeadMin = Math.min(240, Math.ceil((neededRiseC / effRate) * 60 + 10));

          if (neededRiseC > 0.2 && minsUntilReturn <= requiredLeadMin) {
            const fmApplied = this._applyFollowMeBounded(returnTargetC, followMe, mState, frostC);
            let holReasonText = `Holiday return pre-heating to ${fmtT(returnTargetC)} (arriving in ${minsUntilReturn}m · ${holWeather.source === "forecast" ? "forecast" : "out"} ${fmtT(holWeather.tempC)})`;
            if (fmApplied.appliedC !== 0) {
              const names = followMe.activeSensors.map((s) => s.name).join(" + ");
              holReasonText += ` · Follow-Me (${names}: ${fmtT(followMe.controlTempC)})`;
            }
            return finalizeWithFrostFloor({
              nodeId: id,
              desiredMode: "heat",
              desiredTargetC: fmApplied.targetC,
              reasonCode: "holiday_preheat",
              reasonText: holReasonText,
              details: { sched, thermal, holidayReturnAt: retRaw, requiredLeadMin, forecastWeather: holWeather, followMe },
              evaluatedAt: now,
            });
          }
          clearAutoLatches();
          const holFloorC = Math.max(frostC, this.config.temperatures.holidayC);
          return finalizeWithFrostFloor({
            nodeId: id,
            desiredMode: "heat",
            desiredTargetC: holFloorC,
            reasonCode: "holiday",
            reasonText: `Holiday frost-guard (${fmtT(holFloorC, { decimals: loc.tempUnit === "F" ? 0 : (Number.isInteger(holFloorC) ? 0 : 1) })}) · return pre-heat scheduled`,
            details: { sched, thermal, holidayReturnAt: retRaw, requiredLeadMin, followMe },
            evaluatedAt: now,
          });
        }
      } else {
        clearAutoLatches();
        const holFloorC = Math.max(frostC, this.config.temperatures.holidayC);
        return finalizeWithFrostFloor({
          nodeId: id,
          desiredMode: "heat",
          desiredTargetC: holFloorC,
          reasonCode: "holiday",
          reasonText: `Holiday frost-guard mode (${fmtT(holFloorC, { decimals: loc.tempUnit === "F" ? 0 : (Number.isInteger(holFloorC) ? 0 : 1) })})${modeTimerTag}`,
          details: { sched, thermal, followMe, ...modeTimerDetails },
          evaluatedAt: now,
        });
      }
    }

    // 6. Presence Away (overridden gracefully by Pre-Arrival GPS warm-up or opt-in Pillar 7 Predictive Occupancy Arrival)
    if (pState.isHome && !dryRun) {
      if (this.predictivePreArrival) this.predictivePreArrival = null;
      if (this.predictiveCancelledUntil) this.predictiveCancelledUntil = 0;
    }
    if (!pState.isHome && !dryRun && this.predictivePreArrival && now >= this.predictivePreArrival.expiresAt) {
      // Auto-cancel expired without arrival: latch cooldown for this away episode so pre-heat cannot loop all night!
      this.predictivePreArrival = null;
      this.predictiveCancelledUntil = now + 6 * 60 * 60 * 1000;
      this.db.logEvent("presence", "Predictive arrival auto-cancelled", "No arrival detected within auto-cancel window; returned to Auto-Away");
    }
    const preArrivalActive = Boolean(this.preArrival && now < this.preArrival.expiresAt);
    let predictiveArrivalActive = Boolean(this.predictivePreArrival && now < this.predictivePreArrival.expiresAt);
    const predictiveCooledDown = now < (this.predictiveCancelledUntil || 0);
    if (!pState.isHome && !preArrivalActive && !predictiveArrivalActive && !predictiveCooledDown && this.config.occupancy?.predictivePreheatEnabled) {
      const occ = this.getOccupancyStatus(now);
      if (occ.shouldPreheat) {
        const maxLead = Math.max(15, Math.min(180, Number(this.config.flatProfile?.maxPreheatMinutes ?? 90)));
        const arrivalOffsetMin = Number.isFinite(occ.expectedArrivalOffsetMin) ? occ.expectedArrivalOffsetMin : 30;
        const arrivalSched = this.getScheduleEvaluation(new Date(now + arrivalOffsetMin * 60 * 1000), { dryRun: true });
        const arrivalTargetC = Math.max(
          frostC,
          Math.min(26, roundHalf((arrivalSched?.currentBlock?.targetC ?? sched.currentBlock.targetC) + room.offsetC))
        );
        const curTempC = Number.isFinite(mState?.temperatureC) ? mState.temperatureC : this.config.temperatures.awayC;
        const deficitC = Math.max(0, arrivalTargetC - curTempC);
        const heatRate = Math.max(0.4, Number(thermal?.heatUpRateCPerHour || 1.5));
        const requiredThermalLeadMin = Math.max(15, Math.min(maxLead, Math.ceil((deficitC / heatRate) * 60)));
        if (arrivalOffsetMin <= requiredThermalLeadMin) {
          predictiveArrivalActive = true;
          if (!dryRun) {
            const cancelMin = Math.max(10, Number(this.config.occupancy?.autoCancelMinutes ?? 30));
            this.predictivePreArrival = {
              startedAt: now,
              expiresAt: now + (arrivalOffsetMin + cancelMin) * 60 * 1000,
              expectedArrivalTime: occ.expectedArrivalTime,
              expectedArrivalOffsetMin: arrivalOffsetMin,
              confidence: occ.confidence,
            };
            this.db.logEvent("presence", "Predictive arrival pre-heat started", occ.reason);
          }
        }
      }
    }
    if (this.config.presence?.enabled && !pState.isHome && !preArrivalActive && !predictiveArrivalActive) {
      clearAutoLatches();
      const awayT = Math.max(frostC, this.config.temperatures.awayC);
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: awayT,
        reasonCode: "away",
        reasonText: `Auto-Away (no phones on Wi-Fi) · ${fmtT(awayT, { decimals: loc.tempUnit === "F" ? 0 : (Number.isInteger(awayT) ? 0 : 1) })}`,
        details: { sched, thermal, followMe },
        evaluatedAt: now,
      });
    }

    // 7. Eco Mode (with room offset and bounded Follow-Me compensation)
    if (effectiveMode === "eco") {
      clearAutoLatches();
      const ecoBase = Math.max(frostC, Math.min(26, roundHalf(this.config.temperatures.ecoC + room.offsetC)));
      const fmApplied = this._applyFollowMeBounded(ecoBase, followMe, mState, frostC);
      let ecoText = `Eco mode active (${fmtT(ecoBase)})${modeTimerTag}`;
      if (fmApplied.appliedC !== 0) {
        const names = followMe.activeSensors.map((s) => s.name).join(" + ");
        ecoText += ` · Follow-Me (${names}: ${fmtT(followMe.controlTempC)})`;
      }
      return finalizeWithFrostFloor({
        nodeId: id,
        desiredMode: "heat",
        desiredTargetC: fmApplied.targetC,
        reasonCode: "eco",
        reasonText: ecoText,
        details: { sched, thermal, followMe, ...modeTimerDetails },
        evaluatedAt: now,
      });
    }

    // 8. Auto Schedule + Pre-Arrival + Adaptive Pre-Heating + Optimal Stop + Solar Trim + Grid Shift + Coast-In + Follow-Me
    let targetC = Math.max(frostC, Math.min(26, roundHalf(sched.currentBlock.targetC + room.offsetC)));
    const nextBlockTargetC = Math.max(frostC, Math.min(26, roundHalf(sched.nextBlock.targetC + room.offsetC)));
    let reasonCode = preArrivalActive ? "pre_arrival" : "schedule";
    const offTag = room.offsetC !== 0 ? ` (${fmtD(room.offsetC, { withUnit: false })} room offset)` : "";
    let reasonText = preArrivalActive
      ? `Pre-arrival warm-up (${this.preArrival.person}) · heating to ${fmtT(targetC)}`
      : `${sched.scheduleName.toUpperCase()} schedule · ${sched.currentBlock.label} (${fmtT(targetC)})${offTag}`;

    const weatherCompOn = this.config.flatProfile?.weatherCompEnabled !== false;

    // Clear pre-heat & optimal-stop latches ONLY when we actually reach the target schedule block
    const existingPreLatch = this.preheatLatch.get(id);
    if (!dryRun && existingPreLatch && sched.currentBlock.start === existingPreLatch.nextStart) {
      this.preheatLatch.delete(id);
    }
    const existingOptLatch = this.optimalStopLatch.get(id);
    if (!dryRun && existingOptLatch && sched.currentBlock.start === existingOptLatch.nextStart) {
      this.optimalStopLatch.delete(id);
    }

    let preheatInfo = null;
    if (weatherCompOn && nextBlockTargetC > targetC + 0.4) {
      const maxLead = this.config.flatProfile?.maxPreheatMinutes ?? 90;
      const fcWeather = computeForecastWindowWeather(wData, this.getEffectiveFlatProfile(), {
        minutesUntilTarget: sched.minutesUntilNext,
        windowMinutes: maxLead,
        nowMs: now,
      });
      const refDeltaT = Math.max(6, thermal.heatupRefDeltaT ?? 13);
      const refWindMult = Math.max(1.0, thermal.heatupRefWindMult ?? 1.0);
      const windMult = fcWeather.windHeatLossMultiplier;
      const neededRiseC = Math.max(0, nextBlockTargetC - indoorC);

      // Exact first-order RC exponential approach: t = -tau * ln((T_eq - T_target) / (T_eq - T_in))
      const rcLead = computeRcPreheatLeadMinutes({
        indoorC,
        targetC: nextBlockTargetC,
        outdoorC: fcWeather.tempC,
        heatUpRateCPerHr: thermal.heatUpRateCPerHour,
        refDeltaT,
        refWindMult,
        forecastWindMult: windMult,
        htcWPerK: thermal.derivedHtcWPerK,
        thermalCapKwhPerK: thermal.thermalCapKwhPerK,
        maxLeadMin: maxLead,
      });
      const effectiveRate = rcLead.effectiveRateCPerHr;
      const requiredLeadMin = rcLead.requiredLeadMin;

      // Hold Pre-Heat latch cleanly until currentBlock.start === nextStart (no early drop-back to night setback!)
      const activePreLatch = this.preheatLatch.get(id);
      const latchedMatch = Boolean(
        activePreLatch &&
        activePreLatch.nextStart === sched.nextBlock.start &&
        Math.abs(activePreLatch.nextTargetC - nextBlockTargetC) < 0.05 &&
        sched.minutesUntilNext <= maxLead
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
          if (!dryRun) {
            this.preheatLatch.set(id, {
              nextStart: sched.nextBlock.start,
              nextTargetC: nextBlockTargetC,
              latchedAt: activePreLatch?.latchedAt || now,
            });
          }
          targetC = nextBlockTargetC;
          reasonCode = "preheat";
          const wTag = fcWeather.source === "forecast" ? "forecast" : "out";
          reasonText = `Adaptive pre-heating to ${fmtT(targetC)} for ${sched.nextBlock.start} (${wTag} ${fmtT(fcWeather.tempC)}, wind ×${windMult})`;
        }
      }
    } else if (!dryRun && existingPreLatch && existingPreLatch.nextStart !== sched.nextBlock.start) {
      this.preheatLatch.delete(id);
    }

    // Optimal Stop with hysteresis latch & linear wind multiplier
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
        baseCoolRate * Math.max(0.5, Math.min(2.0, deltaT / 13)) * windMult
      );
      const maxOptMin = Math.max(5, Math.min(90, Number(this.config.flatProfile?.maxOptimalStopMinutes ?? 30)));
      const leadMin = Math.min(maxOptMin, Math.max(5, Math.floor((0.4 / effCoolRate) * 60)));
      const activeOptLatch = this.optimalStopLatch.get(id);
      const optLatched = Boolean(
        activeOptLatch &&
        activeOptLatch.nextStart === sched.nextBlock.start &&
        sched.minutesUntilNext <= maxOptMin &&
        indoorC >= targetC - 0.7
      );
      if (optLatched || (sched.minutesUntilNext <= leadMin && indoorC >= targetC - 0.35)) {
        if (!dryRun && !optLatched) {
          this.optimalStopLatch.set(id, { nextStart: sched.nextBlock.start, nextTargetC: nextBlockTargetC, engagedAt: now });
        }
        targetC = Math.max(frostC, nextBlockTargetC);
        reasonCode = "optimal_stop";
        reasonText = `Optimal stop: coasting into ${sched.nextBlock.label} (${sched.minutesUntilNext}m early)`;
      } else if (!dryRun && activeOptLatch) {
        this.optimalStopLatch.delete(id);
      }
    } else if (!dryRun && existingOptLatch && existingOptLatch.nextStart !== sched.nextBlock.start) {
      this.optimalStopLatch.delete(id);
    }

    // Facade Solar Trim with hysteresis latch (prevents passing-cloud chatter)
    let solarTrimmed = false;
    if (weatherCompOn && reasonCode === "schedule" && targetC >= 19.0) {
      const solarThresh = Number(this.config.flatProfile?.westSolarThresholdWm2 ?? 260);
      const curIrr = Number(exposure?.currentDirectWm2 ?? 0);
      const solarLatch = this.solarTrimLatch.get(id);
      const engageSolar = Boolean(exposure?.solarGainActive && indoorC >= targetC - 0.6);
      const holdSolar = Boolean(
        solarLatch &&
        indoorC >= targetC - 0.85 &&
        (curIrr >= solarThresh * 0.75 || (now - solarLatch.lastStrongAt < 10 * 60 * 1000))
      );
      if (engageSolar || holdSolar) {
        if (!dryRun) {
          this.solarTrimLatch.set(id, {
            engagedAt: solarLatch?.engagedAt || now,
            lastStrongAt: engageSolar ? now : (solarLatch?.lastStrongAt || now),
          });
        }
        const trim = this.config.flatProfile?.westSolarTrimC ?? 0.5;
        targetC = roundHalf(targetC - trim);
        solarTrimmed = true;
        reasonCode = "solar_trim";
        reasonText = `Facade solar gain (${curIrr} W/m²) · trimmed ${fmtD(-Math.abs(trim))} to avoid overshoot`;
      } else if (!dryRun && solarLatch) {
        this.solarTrimLatch.delete(id);
      }
    } else if (!dryRun && this.solarTrimLatch.has(id)) {
      this.solarTrimLatch.delete(id);
    }

    // Optional Dynamic Grid Carbon / Dynamic Electricity Tariff thermal-mass shift (respects heatingSource)
    let gridShift = { deltaC: 0, state: "disabled", reason: "" };
    if (reasonCode === "schedule" && targetC >= 18.5) {
      gridShift = computeGridShift({
        gridData: this.grid?.getData?.() || null,
        gridCfg: this.config.gridOpt,
        energyTariff: this.energy?.getActiveUnitRatePence?.() || null,
        localHour: localNow.hour,
        heatingSource: this.config.energy?.heatingSource || "gas_boiler",
        locale: this.config.locale,
      });
      if (gridShift.deltaC !== 0) {
        targetC = Math.max(15.0, Math.min(25.0, roundHalf(targetC + gridShift.deltaC)));
        reasonCode = gridShift.state === "preheat" ? "grid_preheat" : "grid_coast";
        reasonText = gridShift.reason;
      }
    }

    // Optional Pillar 6 Operative Temperature (T_op = 0.5*T_air + 0.5*MRT) radiant cold-wall boost (opt-in, <= +0.5°C)
    let operativeBoostC = 0;
    if (
      this.config.comfort?.operativeBoostEnabled &&
      reasonCode === "schedule" &&
      targetC >= 18.0
    ) {
      const ekfSt = this.ekfStates.get(id) || this.db.getEkfState?.(id);
      const tWallSurfaceC = computeDynamicPlanarWallSurfaceTemp({
        tAirC: indoorC,
        tEnvC: ekfSt?.tEnv ?? null,
        tOutC: wData?.current?.tempC ?? null,
        flatProfile: this.getEffectiveFlatProfile(),
        ekfParams: ekfSt?.params ?? null,
      });
      const op = computeOperativeComfort({
        tAirC: indoorC,
        tEnvC: ekfSt?.tEnv ?? null,
        tWallSurfaceC,
        operativeBoostEnabled: true,
        maxBoostC: this.config.comfort?.operativeBoostMaxC ?? 0.5,
        locale: this.config.locale,
      });
      if (op.operativeBoostC > 0) {
        operativeBoostC = op.operativeBoostC;
        targetC = Math.max(frostC, Math.min(26.0, roundHalf(targetC + operativeBoostC)));
        reasonText = `${reasonText} · Operative cold-wall boost ${fmtD(operativeBoostC)}`;
      }
    }

    // Thermal-inertia Anti-Overshoot (Coast-In) with OLS slope, net-rise gate & 15-min release cooldown
    let coastInActive = false;
    if (
      this.config.flatProfile?.antiOvershootEnabled !== false &&
      (reasonCode === "schedule" || reasonCode === "preheat") &&
      mState.mode === "heat" &&
      targetC >= 18.0
    ) {
      const learnedCoast = thermal.overshootSamples >= 3 && thermal.overshootAvgC != null
        ? Math.max(0.2, Math.min(0.6, thermal.overshootAvgC * 0.8))
        : (this.config.flatProfile?.coastMarginC ?? 0.3);
      const riseStats = this.getRecentRiseStats(id, now);
      const riseRate = riseStats.rateCPerHr;
      const gap = targetC - indoorC;
      const latch = this.coastInLatch.get(id);
      const cooldownUntil = this.coastInCooldownUntil.get(id) || 0;
      const latchActive = Boolean(
        latch &&
        Math.abs(latch.targetC - targetC) < 0.05 &&
        now - latch.engagedAt <= 12 * 60 * 1000 &&
        indoorC < targetC &&
        gap <= learnedCoast + 0.2 &&
        riseRate >= 0.2
      );
      const shouldEngage = now >= cooldownUntil && riseRate >= 0.8 && riseStats.netRiseC >= 0.15 && gap >= 0.05 && gap <= learnedCoast;

      if (shouldEngage || latchActive) {
        if (!dryRun && !latchActive) {
          this.coastInLatch.set(id, { targetC, engagedAt: now });
        }
        targetC = roundHalf(targetC - 0.5);
        coastInActive = true;
        reasonCode = "coast_in";
        reasonText = `Thermal-inertia coast-in (${fmtD(-0.5)}, rising ${fmtD(riseRate, { decimals: 2, signed: true, suffix: "/h" })}) to prevent overshoot`;
      } else if (!dryRun && latch) {
        this.coastInLatch.delete(id);
        this.coastInCooldownUntil.set(id, now + 15 * 60 * 1000);
      }
    } else if (!dryRun && this.coastInLatch.has(id)) {
      this.coastInLatch.delete(id);
      this.coastInCooldownUntil.set(id, now + 15 * 60 * 1000);
    }

    // Optional Pillar 4 Solar PV Excess Thermal-Mass Dumping (electric / heat-pump only, bounded by maxIndoorC)
    let solarPvDump = null;
    if (
      this.config.bridges?.solarPv?.enabled &&
      reasonCode === "schedule" &&
      (this.config.energy?.heatingSource || "gas_boiler") !== "gas_boiler"
    ) {
      const dump = evaluateSolarPvDump({
        exportWatts: this.localMeter?.latestExportWatts ?? 0,
        indoorC,
        targetC,
        heatingSource: this.config.energy?.heatingSource || "gas_boiler",
        solarCfg: this.config.bridges.solarPv,
        locale: this.config.locale,
      });
      if (dump.active && dump.boostC > 0) {
        const maxDumpC = Math.min(25.0, Number(this.config.bridges.solarPv.maxIndoorC ?? 23.0));
        targetC = Math.min(maxDumpC, roundHalf(targetC + dump.boostC));
        reasonCode = "solar_pv_dump";
        reasonText = dump.reason;
        solarPvDump = dump;
      }
    }

    // Optional Pillar 2 Receding-Horizon eMPC (Shadow logging or Active optimization with automatic fail-safe fallback)
    const strategy = this.config.control?.strategy || "priority_rules";
    let empcApplied = null;
    if (id === this.getPrimaryNodeId() && (strategy === "empc_shadow" || strategy === "empc_active")) {
      const ekfSt = this.ensureEkfState(id);
      const fbGuard = shouldFallbackToPriorityRules({ ekfState: ekfSt, mState, now });
      if (!fbGuard.fallback) {
        const curForecastMode = this.resolveEmpcForecastContext(id, now).forecastMode;
        const opBoostEnabledNow = Boolean(this.config.comfort?.operativeBoostEnabled);
        const opBoostChanged =
          this.lastEmpcPlan && (
            Boolean(this.lastEmpcPlan.operativeBoostEnabled) !== opBoostEnabledNow ||
            (reasonCode === "schedule" && Math.abs((this.lastEmpcPlan.step0OperativeBoostC ?? 0) - operativeBoostC) >= 0.05)
          );
        const cacheStale =
          !this.lastEmpcPlan ||
          (Math.abs(now - this.lastEmpcPlan.computedAt) > 5 * 60 * 1000) ||
          (Boolean(this.lastEmpcPlan.forecastMode) && this.lastEmpcPlan.forecastMode !== curForecastMode) ||
          Boolean(opBoostChanged);
        const plan = cacheStale
          ? this.computeEmpcPlan(id, { now, persistShadow: !dryRun, mutateCache: !dryRun })
          : this.lastEmpcPlan;
        const explicitOverrideActive = Boolean(preArrivalActive || predictiveArrivalActive || solarPvDump?.active);
        if (plan?.ok && Number.isFinite(plan.desiredTargetC) && strategy === "empc_active" && !explicitOverrideActive) {
          // Operative Cold-Wall Boost is integrated directly inside buildEmpcHorizonSteps(), so never add it
          // post-solve on top of plan.desiredTargetC (which would override u0=0 coast shutoff or stack ramps).
          const planOpBoostC = Number(plan.step0OperativeBoostC ?? 0);
          operativeBoostC = planOpBoostC;
          const stepC = mState?.setpointStepC ?? 0.5;
          targetC = Math.max(frostC, Math.min(26.0, roundToStep(plan.desiredTargetC, stepC)));
          reasonCode = "empc_active";
          const opTag = planOpBoostC > 0 ? ` · Operative cold-wall boost ${fmtD(planOpBoostC)}` : "";
          const cost24hStr = formatMinorRate(plan.projectedCostPence, loc, { decimals: 0, unit: "" });
          reasonText = `eMPC (${plan.presetLabel}) · optimal target ${fmtT(targetC)} (est. 24h ${cost24hStr})${opTag}`;
          empcApplied = { active: true, fallback: false, preset: plan.preset, u0: plan.u0, solveMs: plan.solveMs };
        } else {
          empcApplied = {
            active: false,
            shadow: strategy === "empc_shadow",
            fallback: !plan?.ok,
            deferredTo: explicitOverrideActive ? reasonCode : null,
            reason: plan?.reason || null,
          };
        }
      } else {
        empcApplied = { active: false, fallback: true, reason: fbGuard.reason };
      }
    }

    // Follow-Me Active Sensor Compensation (bounded ±3.0°C, frost floor, primary overheat guard)
    // Under empc_active, if primary-only eMPC dropped targetC for optimal stop while the active remote Follow-Me
    // sensor is still below schedule target, anchor compensation to schedBaseTargetC so remote rooms are not starved.
    const schedBaseTargetC = Math.max(frostC, Math.min(26.0, roundHalf(sched.currentBlock.targetC + room.offsetC + operativeBoostC)));
    const fmBaseTargetC = (
      reasonCode === "empc_active" &&
      followMe.active &&
      followMe.compensationC > 0 &&
      Number.isFinite(followMe.controlTempC) &&
      followMe.controlTempC < schedBaseTargetC - 0.1
    )
      ? Math.max(targetC, schedBaseTargetC)
      : targetC;
    const preFmTargetC = targetC;
    const fmApplied = this._applyFollowMeBounded(fmBaseTargetC, followMe, mState, frostC);
    const followMeAppliedC = Number((fmApplied.targetC - preFmTargetC).toFixed(2));
    if (fmApplied.appliedC !== 0 || fmApplied.targetC !== preFmTargetC) {
      targetC = fmApplied.targetC;
      const names = followMe.activeSensors.map((s) => s.name).join(" + ");
      reasonText += ` · Follow-Me (${names}: ${fmtT(followMe.controlTempC)})`;
    }

    const finalStepC = mState?.setpointStepC ?? 0.5;
    return finalizeWithFrostFloor({
      nodeId: id,
      desiredMode: "heat",
      desiredTargetC: roundToStep(targetC, finalStepC),
      reasonCode,
      reasonText,
      details: {
        sched,
        thermal,
        preheatInfo,
        solarTrimmed,
        gridShift,
        coastInActive,
        followMe,
        followMeAppliedC,
        operativeBoostC,
        preArrivalActive,
        predictiveArrivalActive,
        empcApplied,
      },
      evaluatedAt: now,
    });
  }

  _applyActuatorDwellGuard(id, mState, decision, trigger, now = Date.now(), monoNow = performance.now()) {
    // Safety overrides and explicit user commands ALWAYS bypass the dwell guard immediately
    const immediateTriggers = new Set([
      "dashboard_manual",
      "boost_start",
      "mode_change",
      "cancel_overrides",
      "open_window_detected",
      "window_closed_early",
      "ha_window_contact",
      "external_override",
      "external_drift",
      "backup_restore",
    ]);
    const isFrostDecision = (d) =>
      d?.reasonCode === "frost_guard" ||
      Boolean(d?.details?.frostGuardFloorActive) ||
      Boolean(d?.details?.secondaryFrostGuard);
    const immediateReasons = new Set(["frost_guard", "system_off", "open_window", "boost", "manual_hold", "valve_exercise"]);
    if (immediateTriggers.has(trigger) || immediateReasons.has(decision.reasonCode) || isFrostDecision(decision)) {
      return { decision, held: false };
    }
    if (mState.temperatureC == null) return { decision, held: false };

    const minOnMin = Math.max(0, Number(this.config.control?.minOnMinutes ?? 6));
    const minOffMin = Math.max(0, Number(this.config.control?.minOffMinutes ?? 5));
    const desiredCalling = decision.desiredMode === "heat" && (decision.desiredTargetC - mState.temperatureC) >= 0.2;
    const prev = this.actuatorLastState.get(id);

    if (!prev || prev.calling === desiredCalling) {
      return { decision, held: false };
    }
    // Only engage dwell guard if our commanded mode/target actually changed (not passive room drift on unchanged target)
    const commandUnchanged = prev.mode === decision.desiredMode &&
      prev.targetC != null &&
      Math.abs(prev.targetC - decision.desiredTargetC) < 0.05;
    if (commandUnchanged) {
      return { decision, held: false };
    }

    const elapsedMin = Math.max(0, (monoNow - prev.changedAtMono) / 60000);
    const minWaitMin = prev.calling ? minOnMin : minOffMin;
    if (elapsedMin < minWaitMin) {
      const heldDecision = {
        ...decision,
        desiredMode: prev.mode || mState.mode || decision.desiredMode,
        desiredTargetC: prev.targetC ?? mState.targetC ?? decision.desiredTargetC,
        details: {
          ...(decision.details || {}),
          dwellGuardActive: true,
          dwellGuardRemainingMin: Math.ceil(minWaitMin - elapsedMin),
        },
      };
      return { decision: heldDecision, held: true };
    }
    return { decision, held: false };
  }

  async _runEvaluateAndApply(trigger = "tick") {
    const ids = this.getRoomIds();
    const primaryId = this.getPrimaryNodeId();
    let primaryDecision = null;
    const now = Date.now();
    const monoNow = performance.now();

    // 1. Compute raw decisions for all rooms first (enables optional multi-room master boiler relay aggregation)
    const computedByNode = new Map();
    for (const id of ids) {
      computedByNode.set(id, this.computeDecision(id));
    }

    const isFrostDecision = (d) =>
      d?.reasonCode === "frost_guard" ||
      Boolean(d?.details?.frostGuardFloorActive) ||
      Boolean(d?.details?.secondaryFrostGuard);

    // 2. Opt-in Multi-Room Master Boiler Relay Aggregation (for local-only Matter TRVs)
    if (
      this.config.multiRoom?.masterBoilerRelayMode === "aggregated" &&
      ids.length > 1 &&
      computedByNode.has(primaryId)
    ) {
      const pDec = computedByNode.get(primaryId);
      const pState = this.getRoomState(primaryId);
      const pHasTemp = pState?.temperatureC != null && Number.isFinite(pState.temperatureC);
      const pCanNormalRelay = pHasTemp && !["system_off", "open_window", "frost_guard"].includes(pDec.reasonCode);
      const demandingRooms = [];
      let hasSecondaryFrost = false;
      for (const id of ids) {
        if (id === primaryId) continue;
        const sState = this.getRoomState(id);
        const sDec = computedByNode.get(id);
        if (!sState?.available || sState.temperatureC == null) continue;
        if (sDec?.desiredMode !== "heat" || sDec.reasonCode === "open_window") continue;
        const isSecFrost = isFrostDecision(sDec);
        if (!isSecFrost && !pCanNormalRelay) continue;
        if (isSecFrost || (sDec.desiredTargetC - sState.temperatureC >= 0.5)) {
          demandingRooms.push(this.getRoomConfig(id).name);
          if (isSecFrost) hasSecondaryFrost = true;
        }
      }
      if (demandingRooms.length > 0 && (pHasTemp || hasSecondaryFrost)) {
        const minRelayTarget = pHasTemp
          ? Math.min(25.0, roundHalf(pState.temperatureC + 1.0))
          : Math.min(25.0, roundHalf(Math.max(pState?.targetC ?? 21.0, 21.0) + 1.5));
        if (pDec.desiredMode !== "heat" || pDec.desiredTargetC < minRelayTarget) {
          const basePrimaryTarget = pDec.desiredMode === "heat" ? pDec.desiredTargetC : minRelayTarget;
          const aggTarget = Math.max(basePrimaryTarget, minRelayTarget);
          const aggTargetStr = formatTemp(aggTarget, this.config);
          const aggDec = {
            ...pDec,
            desiredMode: "heat",
            desiredTargetC: aggTarget,
            reasonCode: hasSecondaryFrost ? "frost_guard" : "multiroom_demand",
            reasonText: hasSecondaryFrost
              ? `Frost-guard master relay demand from ${demandingRooms.join(", ")} (calling ${aggTargetStr})`
              : `Master boiler demand from ${demandingRooms.join(", ")} (calling ${aggTargetStr})`,
            details: { ...(pDec.details || {}), demandingRooms, secondaryFrostGuard: hasSecondaryFrost },
          };
          aggDec.details.explainSteps = this.buildExplainSteps(aggDec, this.getRoomConfig(primaryId), this.getEffectivePresenceState(now));
          computedByNode.set(primaryId, aggDec);
        } else if (hasSecondaryFrost) {
          // Primary is already calling >= minRelayTarget, but MUST still carry secondaryFrostGuard so dwell guard never holds master relay OFF!
          const aggDec = {
            ...pDec,
            details: { ...(pDec.details || {}), demandingRooms, secondaryFrostGuard: true },
          };
          aggDec.details.explainSteps = this.buildExplainSteps(aggDec, this.getRoomConfig(primaryId), this.getEffectivePresenceState(now));
          computedByNode.set(primaryId, aggDec);
        }
      }
    }

    // 2b. Pillar 2 Multi-Zone minChKw Load Batching (synchronizes small TRV calls above boiler minChKw)
    if (ids.length > 1 && (this.config.control?.strategy === "empc_active" || this.config.multiRoom?.masterBoilerRelayMode === "aggregated")) {
      const zoneInputs = ids.map((id) => {
        const s = this.getRoomState(id);
        const d = computedByNode.get(id);
        const paused = !s?.available || d?.desiredMode !== "heat" || (!isFrostDecision(d) && ["open_window", "system_off", "holiday"].includes(d?.reasonCode));
        const calling = !paused && s?.temperatureC != null && (d.desiredTargetC - s.temperatureC >= 0.5);
        return { nodeId: id, temperatureC: s?.temperatureC, targetC: d?.desiredTargetC, calling, paused };
      });
      const batch = batchMultiZoneDemand({
        rooms: zoneInputs,
        minChKw: resolveBoilerSpecs(this.config.energy).minChKw,
      });
      if (batch.batched) {
        for (const bid of batch.boostedNodeIds) {
          const prevDec = computedByNode.get(bid);
          if (prevDec && prevDec.desiredMode === "heat") {
            computedByNode.set(bid, {
              ...prevDec,
              desiredTargetC: Math.min(25.0, roundHalf(prevDec.desiredTargetC + 0.5)),
              reasonText: `${prevDec.reasonText} · Multi-zone load batched (${formatDeltaTemp(0.5, this.config)})`,
              details: { ...(prevDec.details || {}), loadBatched: true },
            });
          }
        }
      }
    }

    // 3. Apply actuator dwell guard & dispatch Matter commands per room
    for (const id of ids) {
      const mState = this.getRoomState(id);
      const rawDecision = computedByNode.get(id);
      const { decision, held } = this._applyActuatorDwellGuard(id, mState, rawDecision, trigger, now, monoNow);
      this.roomDecisions.set(id, decision);
      if (id === primaryId) {
        this.lastDecision = decision;
        primaryDecision = decision;
      }

      if (!mState.connected || !mState.available) continue;
      const room = this.getRoomConfig(id);
      const prefix = ids.length > 1 ? `${room.name}: ` : "";

      let changed = false;
      const holdBeforeMode = this.getRoomOverrides(id).manualHold;
      try {
        if (mState.mode !== decision.desiredMode) {
          const res = await this.matter.setSystemMode(decision.desiredMode, { nodeId: id, source: `auto:${trigger}` });
          if (!res?.skipped) {
            changed = true;
            this.db.logEvent("action", `${prefix}Thermostat mode → ${decision.desiredMode.toUpperCase()}`, decision.reasonText);
          }
        }

        // Guard against race: if a physical/manual override arrived while setSystemMode was in flight, do not overwrite it!
        const holdAfterMode = this.getRoomOverrides(id).manualHold;
        const overrideArrivedMidFlight = holdAfterMode && holdAfterMode !== holdBeforeMode && !isFrostDecision(decision);
        if (
          !overrideArrivedMidFlight &&
          decision.desiredMode === "heat" &&
          (mState.targetC == null || Math.abs(mState.targetC - decision.desiredTargetC) >= 0.05)
        ) {
          const res = await this.matter.setTargetTemperature(decision.desiredTargetC, { nodeId: id, source: `auto:${trigger}` });
          if (!res?.skipped) {
            changed = true;
            this.db.logEvent("action", `${prefix}Target → ${decision.desiredTargetC.toFixed(1)}°C`, decision.reasonText);
          }
        }
      } catch (err) {
        this.db.logEvent("error", `${prefix}Thermostat command failed`, err.message);
      }

      if (!held && mState.temperatureC != null) {
        const nowCalling = decision.desiredMode === "heat" && (decision.desiredTargetC - mState.temperatureC) >= 0.2;
        const prevAct = this.actuatorLastState.get(id);
        if (!prevAct || prevAct.calling !== nowCalling || changed) {
          this.actuatorLastState.set(id, {
            calling: nowCalling,
            mode: decision.desiredMode,
            targetC: decision.desiredTargetC,
            changedAtMono: prevAct && prevAct.calling === nowCalling ? prevAct.changedAtMono : monoNow,
            changedAtWall: prevAct && prevAct.calling === nowCalling ? prevAct.changedAtWall : now,
          });
        }
      }
    }

    // 4. Closed-loop EMS-ESP / OpenTherm Boiler Bus Auto-Modulation (with active fail-safe & toggle-off reversion)
    const bbCfg = this.config.bridges?.boilerBus;
    if (bbCfg?.enabled && bbCfg?.autoModulateFlow && primaryDecision) {
      const fs = this.boilerBus.checkFailSafe(now);
      if (fs.healthy) {
        const pState = this.getRoomState(primaryId);
        const { isActiveCh, opt } = this._computeLiveBoilerBusFlow(primaryDecision, pState);
        const flowDelta = this._lastAutoFlowC == null ? 99 : Math.abs(opt.flowTempC - this._lastAutoFlowC);
        const keepAliveDue = isActiveCh && (now - this._lastAutoFlowCommandAt >= 60 * 1000);
        if (flowDelta >= 1 || keepAliveDue) {
          const cmdRes = await this.boilerBus.setFlowTemperature(opt.flowTempC);
          if (cmdRes?.ok) {
            this._lastAutoFlowC = opt.flowTempC;
            this._lastAutoFlowCommandAt = now;
          }
        }
      }
    } else if (bbCfg?.enabled && !bbCfg?.autoModulateFlow && this.boilerBus.lastCommandedFlowC != null) {
      // Auto-modulate turned off: revert hardware setpoint cleanly back to flatProfile.boilerFlowTempC
      await this.boilerBus.revertToFailSafeFlow(this.config.flatProfile?.boilerFlowTempC ?? 55).catch(() => {});
      this._lastAutoFlowC = null;
    } else if (!bbCfg?.enabled && this.boilerBus.pendingFailSafeReset && this.boilerBus.lastCommandedFlowC != null) {
      // Bridge was disabled while EMS-ESP/OpenTherm was offline: retry pending hardware flow reset on periodic ticks
      this.boilerBus.checkFailSafe(now);
    }

    this.evaluateWatchdogs();
    this.emit("update");
    return primaryDecision || this.lastDecision;
  }

  // Single-slot coalesced evaluation runner (prevents unbounded queue pileups during sensor storms)
  evaluateAndApply(trigger = "tick") {
    if (this.evalRunning) {
      this.pendingEvalTrigger = trigger;
      return new Promise((resolve) => {
        this.pendingEvalWaiters.push(resolve);
      });
    }
    this.evalRunning = true;
    const runLoop = async () => {
      let currentTrigger = trigger;
      let latestResult = this.lastDecision;
      try {
        while (currentTrigger != null) {
          const waiters = this.pendingEvalWaiters;
          this.pendingEvalWaiters = [];
          this.pendingEvalTrigger = null;
          latestResult = await this._runEvaluateAndApply(currentTrigger);
          for (const res of waiters) res(latestResult);
          currentTrigger = this.pendingEvalTrigger;
        }
        return latestResult;
      } finally {
        this.evalRunning = false;
        const leftovers = this.pendingEvalWaiters;
        this.pendingEvalWaiters = [];
        for (const res of leftovers) res(latestResult);
      }
    };
    const next = this.evalChain.then(runLoop, runLoop);
    this.evalChain = next.catch(() => {});
    return next;
  }

  // --- Boiler Fault Watchdog, Offline/Stale/Battery Monitor, Air Health & Weekly Digest ---

  evaluateWatchdogs(nowOverride = null) {
    const now = nowOverride ?? Date.now();
    const monoNow = performance.now();
    const useWall = nowOverride != null;
    const wdCfg = this.config.watchdog || {};
    const wdEnabled = wdCfg.enabled !== false;
    const checkMin = Math.max(10, Number(wdCfg.heatingCheckMinutes ?? 45));
    const minRiseC = Math.max(0.05, Number(wdCfg.minExpectedRiseC ?? 0.15));
    const offlineMin = Math.max(5, Number(wdCfg.offlineAlertMinutes ?? 15));

    const wData = this.weather.getData();
    const outdoorC = wData?.current?.tempC ?? null;
    const isTopFloor = Boolean(this.config.flatProfile?.isTopFloor);
    const primaryId = this.getPrimaryNodeId();
    const primaryState = this.getRoomState(primaryId);

    const matterNodes = typeof this.matter.getAllNodes === "function"
      ? this.matter.getAllNodes()
      : [{ ...primaryState, nodeId: primaryId }];

    const masterBoilerCalling = Boolean(
      primaryState &&
      primaryState.mode === "heat" &&
      (primaryState.heatingActive === true ||
        (primaryState.piHeatingDemand != null && primaryState.piHeatingDemand > 0) ||
        (primaryState.targetC != null && primaryState.temperatureC != null && primaryState.targetC - primaryState.temperatureC >= 0.3))
    );

    if (wdEnabled) {
      for (const mState of matterNodes) {
        const id = mState.nodeId;
        const room = this.getRoomConfig(id);
        const ov = this.getRoomOverrides(id);

        // 1. Thermostat offline watchdog
        if (!mState.available) {
          if (!this.offlineSince.has(id)) {
            this.offlineSince.set(id, { sinceTs: now, sinceMono: monoNow, alerted: false, pushSent: false });
          } else {
            const entry = this.offlineSince.get(id);
            const downMin = useWall
              ? (now - entry.sinceTs) / 60000
              : Math.max(0, (monoNow - entry.sinceMono) / 60000);
            if (!entry.alerted && downMin >= offlineMin) {
              entry.alerted = true;
              const transportLabel = mState.driver === "ha_climate"
                ? "Home Assistant"
                : mState.driver === "mqtt_climate"
                  ? "MQTT"
                  : "Matter/Thread";
              const msg = `${room.name} has been unreachable over ${transportLabel} for ${Math.round(downMin)} minutes.`;
              this.db.logEvent("alert", `${room.name}: Thermostat offline`, msg);
              Promise.resolve(
                this.notifications?.notify({
                  eventType: "thermostatOffline",
                  title: `Thermostat Offline (${room.name})`,
                  message: msg,
                  severity: "warning",
                  dedupeKey: `offline:${id}`,
                  cooldownMinutes: 180,
                })
              ).then((res) => {
                if (res?.sent) entry.pushSent = true;
              }).catch(() => {});
            }
          }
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

        // 1b. Stale sensor watchdog (available over Thread, but temperature hasn't reported in >90m)
        if (mState.stale) {
          if (!this.staleAlerted.has(id)) {
            this.staleAlerted.set(id, { sinceTs: now });
            const msg = `${room.name} has stopped reporting fresh temperature updates (>90 min stale). Check batteries or Thread signal.`;
            this.db.logEvent("alert", `${room.name}: Stale sensor reading`, msg);
            this.notifications?.notify({
              eventType: "thermostatOffline",
              title: `Stale Sensor Reading (${room.name})`,
              message: msg,
              severity: "warning",
              dedupeKey: `stale:${id}`,
              cooldownMinutes: 240,
            });
          }
        } else if (this.staleAlerted.has(id)) {
          this.staleAlerted.delete(id);
        }

        // 2. Low battery alert (Matter attribute 47/14 or 47/12 <= 15%)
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

        // 3. Boiler Fault Watchdog (frame-aligned for Follow-Me + suppressed on secondary TRVs when master boiler is idle)
        const followMe = id === primaryId ? this.getFollowMeCompensation(id, new Date(now), { dryRun: true }) : null;
        const effectiveTempC = followMe?.active && Number.isFinite(followMe.controlTempC)
          ? followMe.controlTempC
          : mState.temperatureC;
        const uncompTargetC = followMe?.active && mState.targetC != null
          ? Number((mState.targetC - (followMe.compensationC || 0)).toFixed(2))
          : mState.targetC;

        const secondaryBlockedByIdleMaster = Boolean(
          id !== primaryId &&
          this.config.multiRoom?.masterBoilerRelayMode === "aggregated" &&
          !masterBoilerCalling
        );

        const wallCalling = mState.targetC != null && mState.temperatureC != null && (mState.targetC - mState.temperatureC) >= 0.4;
        const controlDemanding = uncompTargetC != null && effectiveTempC != null && (uncompTargetC - effectiveTempC) >= 0.8;
        const callingForHeat = Boolean(
          mState.mode === "heat" &&
          !mState.stale &&
          !this.isWindowOpenForRoom(id, now) &&
          !secondaryBlockedByIdleMaster &&
          controlDemanding &&
          wallCalling
        );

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
              startMono: monoNow,
              startTempC: effectiveTempC,
              uncompTargetC,
              faultActive: false,
              alertedAt: null,
              pushSent: false,
            });
          } else {
            const riseC = Number((effectiveTempC - existing.startTempC).toFixed(2));
            const elapsedMin = useWall
              ? (now - existing.startTs) / 60000
              : Math.max(0, (monoNow - existing.startMono) / 60000);
            const clearThreshold = existing.faultActive ? Math.max(0.3, minRiseC) : minRiseC;
            if (riseC >= clearThreshold) {
              if (existing.faultActive) {
                this.db.logEvent("alert", `${room.name}: Boiler heating recovered`, `Room temperature rose +${riseC.toFixed(2)}°C.`);
              }
              this.heatingWatch.set(id, {
                startTs: now,
                startMono: monoNow,
                startTempC: effectiveTempC,
                uncompTargetC,
                faultActive: false,
                alertedAt: null,
                pushSent: false,
              });
            } else if (elapsedMin >= checkMin && !existing.faultActive) {
              existing.faultActive = true;
              existing.alertedAt = now;
              const msg = formatBoilerFaultNotification({
                effectiveTempC,
                targetC: uncompTargetC,
                elapsedMin,
                riseC,
                config: this.config,
              });
              this.db.logEvent("alert", `${room.name}: Boiler fault suspected`, msg);
              Promise.resolve(
                this.notifications?.notify({
                  eventType: "boilerFault",
                  title: `Boiler Fault Watchdog (${room.name})`,
                  message: msg,
                  severity: "critical",
                  dedupeKey: `boiler_fault:${id}`,
                  cooldownMinutes: 120,
                })
              ).then((res) => {
                if (res?.sent) existing.pushSent = true;
              }).catch(() => {});
            }
          }
        }
      }
    } else {
      this.heatingWatch.clear();
      this.offlineSince.clear();
      this.staleAlerted.clear();
    }

    // 4. Primary room Hygrothermal VTT Mould Growth Risk notification (immune to 10-min shower spikes)
    const hygro = this.getHygrothermalStatus(primaryId, primaryState);
    if (hygro?.mouldRiskLevel === "high") {
      this.notifications?.notify({
        eventType: "condensationRisk",
        title: "Sustained Wall Condensation / Mould Risk (VTT)",
        message: formatCondensationRiskNotification({ hygro, config: this.config }),
        severity: "warning",
        dedupeKey: "condensation_risk",
        cooldownMinutes: 360,
      });
    }

    // 4b. Pillar 5 CUSUM Fault Diagnostics (immediate push ONLY for acute faults; slow drift bundled into Weekly Digest)
    const fddReport = this.evaluateFddDiagnostics(now, { notifyAcute: true });

    // 5. Sunday Evening Weekly Digest (only persist lastDigestWeek when delivery resolves sent: true)
    if (this.notifications && this.notifications.isEventEnabled("weeklyDigest") && !this.digestInFlight) {
      const tz = this.config.location?.timezone || "Europe/London";
      const local = getLocalNow(tz, new Date(now));
      if (local.weekday === "Sun" && local.hour >= 19 && local.hour < 21 && this.lastDigestWeek !== local.dateStr) {
        const energy7d = this.getEnergySummary(168, primaryId);
        const sum7d = this.db.getDailySummary(now - 7 * 24 * 3600 * 1000, primaryId);
        const msg = formatWeeklyDigestNotification({ energy7d, sum7d, fddReport, config: this.config });
        this.digestInFlight = true;
        Promise.resolve(
          this.notifications.notify({
            eventType: "weeklyDigest",
            title: "Unbound Heat Weekly Digest",
            message: msg,
            severity: "info",
            dedupeKey: `weekly_digest:${local.dateStr}`,
            cooldownMinutes: 1440,
          })
        ).then((res) => {
          if (res?.sent) {
            this.lastDigestWeek = local.dateStr;
            this.persistRuntime();
          }
        }).catch(() => {}).finally(() => {
          this.digestInFlight = false;
        });
      }
    }

    // 6. Independent Boiler Service & Runtime Radiator-Bleed / Pressure Check Reminders (30-day cooldown each)
    const maint = this.getMaintenanceStatus(now);
    if (maint.enabled && maint.serviceDue) {
      this.notifications?.notify({
        eventType: "maintenance",
        title: "Boiler Service Reminder",
        message: maint.summary,
        severity: maint.serviceOverdue ? "warning" : "info",
        dedupeKey: `service:${maint.nextServiceDate}`,
        cooldownMinutes: 30 * 24 * 60,
      });
    }
    if (maint.enabled && maint.bleedCheckDue) {
      this.notifications?.notify({
        eventType: "maintenance",
        title: "Radiator & Boiler Pressure Check",
        message: maint.summary,
        severity: "info",
        dedupeKey: `bleed:${maint.bleedIntervalHours}`,
        cooldownMinutes: 30 * 24 * 60,
      });
    }
  }

  getWatchdogStatus(nowOverride = null) {
    const now = nowOverride ?? Date.now();
    const monoNow = performance.now();
    const useWall = nowOverride != null;
    const primaryId = this.getPrimaryNodeId();
    const boilerFaults = [];
    for (const [id, w] of this.heatingWatch.entries()) {
      if (!w.faultActive) continue;
      const room = this.getRoomConfig(id);
      const st = this.getRoomState(id);
      const fm = id === primaryId ? this.getFollowMeCompensation(id, new Date(now), { dryRun: true }) : null;
      const currentTempC = fm?.active && Number.isFinite(fm.controlTempC) ? fm.controlTempC : st.temperatureC;
      const riseC = currentTempC != null ? Number((currentTempC - w.startTempC).toFixed(2)) : 0;
      const elapsedMinutes = Math.round(
        useWall ? (now - w.startTs) / 60000 : Math.max(0, (monoNow - w.startMono) / 60000)
      );
      boilerFaults.push({
        nodeId: id,
        roomName: room.name,
        elapsedMinutes,
        startTempC: w.startTempC,
        currentTempC,
        targetC: w.uncompTargetC ?? st.targetC,
        riseC,
        alertedAt: w.alertedAt,
      });
    }

    const offlineNodes = [];
    for (const [id, entry] of this.offlineSince.entries()) {
      if (!entry.alerted) continue;
      const room = this.getRoomConfig(id);
      const offlineMinutes = Math.round(
        useWall ? (now - entry.sinceTs) / 60000 : Math.max(0, (monoNow - entry.sinceMono) / 60000)
      );
      offlineNodes.push({
        nodeId: id,
        roomName: room.name,
        offlineMinutes,
        sinceTs: entry.sinceTs,
      });
    }

    const staleNodes = [];
    const lowBatteryNodes = [];
    const nodes = typeof this.matter.getAllNodes === "function" ? this.matter.getAllNodes() : [];
    for (const n of nodes) {
      if (n.stale) {
        staleNodes.push({
          nodeId: n.nodeId,
          roomName: this.getRoomConfig(n.nodeId).name,
          lastReportAt: n.lastReportAt ?? null,
        });
      }
      if (n.batteryLevel === "warning" || n.batteryLevel === "critical") {
        lowBatteryNodes.push({
          nodeId: n.nodeId,
          roomName: this.getRoomConfig(n.nodeId).name,
          batteryLevel: n.batteryLevel,
          batteryPct: n.batteryPct ?? null,
        });
      }
    }

    const bbWatchdog = this.config.bridges?.boilerBus?.enabled ? this.boilerBus.getStatus(now) : null;
    const boilerBusAlert = bbWatchdog && (bbWatchdog.failSafeReverted || bbWatchdog.busDisconnected)
      ? {
          protocol: bbWatchdog.protocol || "ems_esp",
          busDisconnected: Boolean(bbWatchdog.busDisconnected),
          reason: bbWatchdog.lastError || "Boiler controller telemetry lost — reverted safely to local boiler dial.",
        }
      : null;

    return {
      enabled: this.config.watchdog?.enabled !== false,
      hasActiveAlert:
        boilerFaults.length > 0 ||
        offlineNodes.length > 0 ||
        staleNodes.length > 0 ||
        lowBatteryNodes.length > 0 ||
        Boolean(boilerBusAlert) ||
        !this.dbIntegrity.ok,
      boilerFaults,
      offlineNodes,
      staleNodes,
      lowBatteryNodes,
      boilerBusAlert,
      dbIntegrity: this.dbIntegrity,
    };
  }

  getEnergySummary(hours = 24, nodeId = null, precomputed = null) {
    const id = Number(nodeId ?? this.getPrimaryNodeId());
    const nowMs = Date.now();
    const untilMs = precomputed?.untilMs != null && Number.isFinite(Number(precomputed.untilMs))
      ? Number(precomputed.untilMs)
      : null;
    const sinceMs = precomputed?.sinceMs != null && Number.isFinite(Number(precomputed.sinceMs))
      ? Number(precomputed.sinceMs)
      : ((untilMs ?? nowMs) - hours * 3600 * 1000);
    const effUntilMs = untilMs ?? nowMs;
    const summary = precomputed?.summary || this.db.getDailySummary(sinceMs, id, untilMs);
    const readings = precomputed?.readings || this.db.getReadingsSince(sinceMs, 2500, id, untilMs);
    const thermal = precomputed?.thermal || this.getEffectiveThermalRates();
    const heatingSource = this.config.energy?.heatingSource || "gas_boiler";
    let boilerTelemetryBySlot = precomputed?.boilerTelemetryBySlot || null;
    if (!boilerTelemetryBySlot && heatingSource === "gas_boiler") {
      const btRows = Array.isArray(precomputed?.boilerTelemetry)
        ? precomputed.boilerTelemetry
        : (this.db.getBoilerTelemetrySince?.(sinceMs, hours > 48 ? 30000 : 10000, untilMs) || []);
      if (btRows.length > 0) {
        boilerTelemetryBySlot = aggregateBoilerTelemetrySlots(btRows, {
          energyCfg: this.config.energy,
          protocol: this.config.bridges?.boilerBus?.protocol || "ems_esp",
          flatProfile: this.getEffectiveFlatProfile(),
        });
      }
    }
    return this.energy.computeEnergySummary({
      summary,
      readings,
      thermal,
      hours,
      sinceMs,
      untilMs: effUntilMs,
      boilerTelemetryBySlot,
    });
  }

  getBoilerModulationState(mState, nodeId = null, thermal = null) {
    const specs = resolveBoilerSpecs(this.config.energy);
    if (!mState || (mState.mode !== "heat" && mState.mode !== "auto") || mState.temperatureC == null || mState.targetC == null) {
      return {
        regime: "off",
        regimeLabel: "Idle",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }
    const id = Number(nodeId ?? mState.nodeId ?? this.getPrimaryNodeId());
    if (this.isWindowOpenForRoom(id) || this.config.mode?.activeMode === "off") {
      return {
        regime: "off",
        regimeLabel: "Paused",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }
    const gap = mState.targetC - mState.temperatureC;
    if (gap <= -0.35 && mState.heatingActive !== true && !(mState.piHeatingDemand > 0)) {
      return {
        regime: "off",
        regimeLabel: "Coasting above target",
        demandPct: 0,
        estimatedNetKw: 0,
        estimatedGasKw: 0,
      };
    }

    const th = thermal || this.getEffectiveThermalRates();
    const fp = this.getEffectiveFlatProfile();
    const rc = deriveHomeThermalParams({
      flatProfile: fp,
      energyCfg: this.config.energy,
      thermal: th,
    });
    const wData = this.weather.getData();
    const outC = wData?.current?.tempC ?? (mState.temperatureC - 12);
    const windMult = wData?.exposure?.windHeatLossMultiplier ?? 1.08;
    const areaScale = Math.max(0.4, Math.min(3.0, Number(fp.floorAreaM2 ?? 60) / 60));
    const solarWm2 = wData?.exposure?.currentTiltedWm2 ?? wData?.current?.directWm2 ?? 0;
    const solarKw = Math.max(0, Number(solarWm2) * 0.0012 * areaScale);
    const qInternalKw = (Number(fp.floorAreaM2 ?? 60) * INTERNAL_GAIN_W_PER_M2) / 1000;
    const riseRate = this.getRecentRiseRateCPerHr(id);
    const qLossKw = Math.max(0, (rc.htcWPerK / 1000) * Math.max(0, mState.temperatureC - outC) * windMult - solarKw - qInternalKw);
    const qReqKw = Math.max(0, qLossKw + rc.thermalCapKwhPerK * Math.max(-0.8, Math.min(0.8, riseRate)));
    const flowC = fp.boilerFlowTempC ?? 58;

    let netKw = 0;
    let regime = "tpi_maintenance";
    let regimeLabel = specs.controlType === "relay_tpi" ? "TPI maintenance" : "Low modulation";
    if (gap > 0.15) {
      const alpha = Math.max(0, Math.min(1, (gap - 0.15) / Math.max(0.25, specs.tpiBandwidthC - 0.15)));
      const blend = (1 - alpha) * qReqKw + alpha * rc.warmupNetKw;
      netKw = Math.min(specs.maxChKw, Math.max(qReqKw, blend));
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

    const loadRatio = Math.min(1, netKw / Math.max(0.5, specs.minChKw));
    const eff = specs.heatingSource === "heat_pump"
      ? computeHeatPumpCop(outC, flowC)
      : specs.heatingSource === "electric_direct"
        ? 1.0
        : computeBoilerCondensingEfficiency(flowC, {
            controlType: specs.controlType,
            regime: netKw < specs.minChKw ? "tpi_maintenance" : "nominal",
            loadRatio,
          }) / 100;
    const fuelGain = specs.heatingSource === "gas_boiler" ? specs.residualGain : 1.0;
    const gasKw = (netKw / Math.max(0.5, eff)) * fuelGain;
    const demandPct = mState.piHeatingDemand != null
      ? Math.max(0, Math.min(100, Math.round(mState.piHeatingDemand)))
      : Math.min(100, Math.round((netKw / Math.max(0.5, rc.warmupNetKw)) * 100));

    return {
      regime,
      regimeLabel,
      demandPct,
      estimatedNetKw: Number(netKw.toFixed(2)),
      estimatedGasKw: Number(gasKw.toFixed(2)),
    };
  }

  isHeatingInferred(mState, nodeId = null) {
    if (!mState || (mState.mode !== "heat" && mState.mode !== "auto")) return false;
    // Prefer native Matter Thermostat demand/running-state telemetry (clusters 513/8 and 513/41) when available
    if (mState.heatingActive != null) return Boolean(mState.heatingActive);
    if (mState.piHeatingDemand != null) return Number(mState.piHeatingDemand) > 0;
    // Prefer live EMS-ESP / OpenTherm boiler ground truth when bridge is healthy
    const bbCfg = this.config.bridges?.boilerBus;
    if (bbCfg?.enabled && this.boilerBus?.latest) {
      const bbStatus = this.boilerBus.getStatus();
      if (bbStatus.healthy) {
        const tel = bbStatus.latest;
        const chBurning = Boolean(tel?.burnerOn && (tel?.heatingActive === true || (tel?.heatingActive == null && !tel?.dhwActive)));
        const roomIds = this.getRoomIds();
        if (roomIds.length <= 1) return chBurning;
        if (!chBurning) return false;
        const id = nodeId ?? mState.nodeId ?? this.getPrimaryNodeId();
        if (id === this.getPrimaryNodeId() && mState.temperatureC != null && mState.targetC != null && mState.temperatureC <= mState.targetC + 0.2) {
          return true;
        }
      }
    }
    if (mState.temperatureC == null || mState.targetC == null) return false;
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

  logTelemetrySnapshot(nowOverride = null) {
    const wData = this.weather.getData();
    const pState = this.presence.getState();
    const now = nowOverride ?? Date.now();

    for (const id of this.getRoomIds()) {
      const mState = this.getRoomState(id);
      if (mState.temperatureC == null) continue;
      if (
        mState.available !== false &&
        !mState.stale &&
        Number.isFinite(mState.temperatureC) &&
        (now - (this.ekfStates.get(id)?.ts || 0) >= 90 * 1000)
      ) {
        this.updateEkfAndVtt(mState, id, now);
      }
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
        // Log tilted facade irradiance when available so physics-learner & charts use actual solar facade flux
        solar_wm2: wData?.exposure?.currentTiltedWm2 ?? wData?.current?.directWm2 ?? null,
        presence_home: pState.isHome,
        reason: dec?.reasonCode || null,
      });
    }
    this._invalidateAnalyticsCache();
  }

  _getLaggedOutdoorC(now, primaryId, fallbackOutdoorC) {
    try {
      const rows = this.db.getReadingsSince(now - 6 * 3600 * 1000, 60, primaryId);
      const valid = rows.filter((r) => r.outdoor_c != null);
      if (valid.length >= 3) {
        return Number((valid.reduce((s, r) => s + r.outdoor_c, 0) / valid.length).toFixed(1));
      }
    } catch {}
    return fallbackOutdoorC;
  }

  _getCachedHeavyAnalytics(now, primaryId, thermal) {
    const latestGasTs = this.db.getLatestNonZeroMeterTs?.("gas") ?? 0;
    const latestElecTs = this.db.getLatestNonZeroMeterTs?.("electricity") ?? 0;
    const cacheKey = `${primaryId}:${this.configRevision}:${latestGasTs}:${latestElecTs}`;
    if (
      this._analyticsCache &&
      this._analyticsCache.key === cacheKey &&
      now - this._analyticsCache.at < 15000
    ) {
      return this._analyticsCache.value;
    }

    const since24h = now - 24 * 60 * 60 * 1000;
    const since7d = now - 168 * 60 * 60 * 1000;
    const heatingSource = this.config.energy?.heatingSource || "gas_boiler";
    const bt7d = heatingSource === "gas_boiler"
      ? (this.db.getBoilerTelemetrySince?.(since7d, 30000, now) || [])
      : [];
    const bt24h = bt7d.length > 0 ? bt7d.filter((r) => Number(r.ts) >= since24h) : [];

    const summary24h = this.db.getDailySummary(since24h, primaryId);
    const energy24h = this.getEnergySummary(24, primaryId, {
      summary: summary24h,
      thermal,
      sinceMs: since24h,
      untilMs: now,
      boilerTelemetry: bt24h,
    });
    const summary7d = this.db.getDailySummary(since7d, primaryId);
    const readings7d = this.db.getReadingsSince(since7d, 2500, primaryId);
    const energy7d = this.getEnergySummary(168, primaryId, {
      summary: summary7d,
      readings: readings7d,
      thermal,
      sinceMs: since7d,
      untilMs: now,
      boilerTelemetry: bt7d,
    });

    const smartMeter24h = this.smartMeter?.getMeteredSummary?.({
      sinceMs: since24h,
      untilMs: now,
      hours: 24,
      nodeId: primaryId,
      thermal,
      boilerTelemetry: bt24h,
      boilerTelemetry7d: bt7d,
    }) || null;
    const smartMeter7d = this.smartMeter?.getMeteredSummary?.({
      sinceMs: since7d,
      untilMs: now,
      hours: 168,
      nodeId: primaryId,
      thermal,
      boilerTelemetry: bt7d,
      boilerTelemetry7d: bt7d,
    }) || null;

    // Reuse already-watermarked smartMeter7d reading arrays (avoid re-reading pre-enrolment or trailing unpublished DCC zeros!)
    const smCfg = this.config.smartMeter || {};
    const gas7dReadings = Array.isArray(smartMeter7d?.gas?.readings)
      ? smartMeter7d.gas.readings
      : (smartMeter7d?.gas?.intervals > 0
          ? filterPublishedMeterRows(
              this.db.getMeterReadingsSince("gas", now - 168 * 60 * 60 * 1000),
              resolveFuelWatermarkBounds(this.db, smCfg, "gas")
            )
          : []);
    const elec7dReadings = Array.isArray(smartMeter7d?.electricity?.readings)
      ? smartMeter7d.electricity.readings
      : (smartMeter7d?.electricity?.intervals > 0
          ? filterPublishedMeterRows(
              this.db.getMeterReadingsSince("electricity", now - 168 * 60 * 60 * 1000),
              resolveFuelWatermarkBounds(this.db, smCfg, "electricity")
            )
          : []);

    // Compute CIBSE TM59 / BS EN 15251 7-day exponentially weighted running mean outdoor temperature T_rm (alpha=0.8)
    let runningMeanOutdoorC = null;
    if (readings7d.length >= 4) {
      const dayBuckets = new Map();
      for (const r of readings7d) {
        if (!Number.isFinite(r?.outdoor_c) || !Number.isFinite(r?.ts)) continue;
        const dayAgo = Math.floor((now - r.ts) / 86400000);
        if (dayAgo < 0 || dayAgo > 6) continue;
        const b = dayBuckets.get(dayAgo) || { sum: 0, n: 0 };
        b.sum += r.outdoor_c;
        b.n++;
        dayBuckets.set(dayAgo, b);
      }
      let num = 0;
      let den = 0;
      for (let d = 0; d < 7; d++) {
        const b = dayBuckets.get(d);
        if (!b || b.n === 0) continue;
        const w = Math.pow(0.8, d);
        num += w * (b.sum / b.n);
        den += w;
      }
      if (den > 0) runningMeanOutdoorC = Number((num / den).toFixed(1));
    }

    const meterStartMs = gas7dReadings.length > 0 ? gas7dReadings[0].ts : null;
    const meterEndMs = gas7dReadings.length > 0 ? gas7dReadings[gas7dReadings.length - 1].ts + 30 * 60 * 1000 : null;
    const coveredSlots = gas7dReadings.length > 0
      ? new Set(gas7dReadings.map((r) => Math.floor(Number(r.ts) / 1800000) * 1800000))
      : null;
    const hddPerformance = computeHddPerformance({
      readings: readings7d,
      summary: summary7d,
      spaceHeatingKwh: smartMeter7d?.disaggregation?.spaceHeatingKwh ?? null,
      gasKwh: smartMeter7d?.gas?.intervals > 0 ? smartMeter7d.gas.kwh : null,
      estKwh: energy7d?.estKwh ?? 0,
      windowStartMs: meterStartMs,
      windowEndMs: meterEndMs,
      coveredSlots,
      floorAreaM2: this.config.flatProfile?.floorAreaM2 ?? 60,
    });

    const gasCoveredDays = smartMeter7d?.gas?.coveredHours > 0 ? smartMeter7d.gas.coveredHours / 24 : null;
    const elecCoveredDays = smartMeter7d?.electricity?.coveredHours > 0 ? smartMeter7d.electricity.coveredHours / 24 : null;
    const tariffReplay = computeTariffReplay({
      gasKwh: smartMeter7d?.gas?.intervals > 0 ? smartMeter7d.gas.kwh : 0,
      gasReadings: gas7dReadings,
      gasDays: gasCoveredDays,
      elecReadings: elec7dReadings,
      elecDays: elecCoveredDays,
      energyCfg: { ...(this.config.energy || {}), timezone: this.config.location?.timezone || "Europe/London" },
      energyService: this.energy,
      locale: this.config.locale,
      location: this.config.location,
    });

    const suggestions = this.getScheduleSuggestions();
    const maintenance = this.getMaintenanceStatus(now);

    const value = {
      summary24h,
      energy24h,
      energy7d,
      smartMeter24h,
      smartMeter7d,
      hddPerformance,
      tariffReplay,
      suggestions,
      maintenance,
      runningMeanOutdoorC,
    };
    this._analyticsCache = { key: cacheKey, at: now, value };
    return value;
  }

  _sanitizeOptimalAdvisor(raw) {
    if (!raw) return null;
    const stripItem = (it) => ({
      id: it.id,
      category: it.category,
      kind: it.kind,
      settingsTarget: it.settingsTarget || null,
      title: it.title,
      detail: it.detail,
      actionLabel: it.actionLabel || null,
      confirmTitle: it.confirmTitle || null,
      confirmBody: it.confirmBody || null,
      monthlySavingsGbp: it.monthlySavingsGbp,
    });
    return {
      available: raw.available,
      currency: raw.currency,
      dataReadiness: raw.dataReadiness,
      daysAnalysed: raw.daysAnalysed,
      scheduleSummary: raw.scheduleSummary,
      combinedMonthlySavingsGbp: raw.combinedMonthlySavingsGbp,
      recommendations: (raw.recommendations || []).map(stripItem),
      alreadyOptimal: raw.alreadyOptimal || [],
      learningNotes: raw.learningNotes || [],
      snoozedCount: raw.snoozedCount || 0,
      optionalSensitivity: raw.optionalSensitivity || null,
      summary: raw.summary,
    };
  }

  _computeOptimalAdvisorRaw(now = Date.now(), ctx = null) {
    const primaryId = ctx?.primaryId ?? this.getPrimaryNodeId();
    const thermal = ctx?.thermal ?? this.getEffectiveThermalRates();
    const analytics = ctx?.analytics ?? this._getCachedHeavyAnalytics(now, primaryId, thermal);
    const mState = ctx?.mState ?? this.getRoomState(primaryId);
    const ekf = ctx?.ekf ?? this.getEkfSummary(primaryId);
    const hygrothermal = ctx?.hygrothermal ?? this.getHygrothermalStatus(primaryId, mState);
    const bridges = ctx?.bridges ?? this.getBridgesStatus();
    const planTs = this.lastEmpcPlan?.computedAt || 0;
    const cacheKey = `${primaryId}:${this.configRevision}:${this._advisorSnoozeRev}:${planTs}:${Math.floor(now / 60000)}`;
    if (this._advisorCache && this._advisorCache.key === cacheKey) {
      return this._advisorCache.value;
    }
    const readings30d = typeof this.db.getReadingsSince === "function"
      ? this.db.getReadingsSince(now - 30 * 86400 * 1000, 15000, primaryId)
      : [];
    const raw = computeOptimalSettingsAdvisor({
      config: { ...this.config, flatProfile: this.getEffectiveFlatProfile() },
      readings: readings30d,
      thermal,
      ekf,
      empcPlan: this.lastEmpcPlan,
      hygrothermal,
      tariffReplay: analytics.tariffReplay,
      bridges,
      energy7d: analytics.energy7d,
      snoozedAdvice: this.snoozedAdvice,
      now,
    });
    this._advisorCache = { key: cacheKey, value: raw };
    return raw;
  }

  getOptimalSettingsAdvisor(now = Date.now(), ctx = null) {
    return this._sanitizeOptimalAdvisor(this._computeOptimalAdvisorRaw(now, ctx));
  }

  async applyOptimalAdvisorItem(id, now = Date.now()) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Recommendation id required");
    const raw = this._computeOptimalAdvisorRaw(now);
    const item = (raw.recommendations || []).find((r) => r.id === cleanId);
    if (!item) throw new Error(`Recommendation "${cleanId}" is no longer active`);
    if (!item.applyPatch && !item.applyStrategy) {
      throw new Error(`Recommendation "${cleanId}" cannot be applied automatically`);
    }

    if (item.applyStrategy) {
      await this.setEmpcStrategy(item.applyStrategy);
    } else if (item.applyPatch) {
      await this.updateConfig(item.applyPatch);
    }
    delete this.snoozedAdvice[cleanId];
    this._advisorSnoozeRev++;
    this.persistRuntime();
    this._invalidateAnalyticsCache();
    this.db.logEvent("advisor", `Applied: ${item.title}`, `Est. saving ~${formatCurrency(item.monthlySavingsGbp, this.config)}/mo`);
    if (!item.applyStrategy) {
      await this.evaluateAndApply("advisor_apply");
    }
    return { ok: true, applied: { id: item.id, title: item.title } };
  }

  snoozeOptimalAdvisorItem(id, days = 14, now = Date.now()) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Recommendation id required");
    const raw = this._computeOptimalAdvisorRaw(now);
    const item = (raw.allRecommendations || []).find((r) => r.id === cleanId);
    if (!item) throw new Error(`Unknown recommendation "${cleanId}"`);
    const clampedDays = Math.max(1, Math.min(60, Math.round(Number(days) || 14)));
    const snoozedUntil = now + clampedDays * 86400 * 1000;
    this.snoozedAdvice[cleanId] = { snoozedUntil, fingerprint: item.fingerprint };
    this._advisorSnoozeRev++;
    this.persistRuntime();
    this._invalidateAnalyticsCache();
    this.db.logEvent("advisor", `Snoozed: ${item.title}`, `Hidden for ${clampedDays} days unless conditions change`);
    this.emit("update");
    return { ok: true, id: cleanId, snoozedUntil };
  }

  resetOptimalAdvisorSnoozes() {
    this.snoozedAdvice = {};
    this._advisorSnoozeRev++;
    this.persistRuntime();
    this._invalidateAnalyticsCache();
    this.emit("update");
    return { ok: true };
  }

  getFullStatus() {
    const now = Date.now();
    const primaryId = this.getPrimaryNodeId();
    const mState = this.getRoomState(primaryId);
    const wData = this.weather.getData();
    const pState = this.presence.getState();
    const thermal = this.getEffectiveThermalRates();
    const outdoorC = wData?.current?.tempC ?? null;
    const laggedOutdoorC = this._getLaggedOutdoorC(now, primaryId, outdoorC);
    const outdoorHumidityPct = wData?.current?.humidityPct ?? null;
    const isTopFloor = Boolean(this.config.flatProfile?.isTopFloor);
    const wallConstruction = this.config.flatProfile?.wallConstruction || "insulated";

    const airHealth = computeAirHealth({
      indoorC: mState.temperatureC,
      humidityPct: mState.humidityPct,
      outdoorC,
      laggedOutdoorC,
      outdoorHumidityPct,
      isTopFloor,
      wallConstruction,
      locale: this.config.locale,
    });
    const watchdog = this.getWatchdogStatus(now);
    const analytics = this._getCachedHeavyAnalytics(now, primaryId, thermal);

    const localHour = getLocalNow(this.config.location?.timezone || "Europe/London", new Date(now)).hour;
    const overheatingAdvisor = computeOverheatingAdvisor({
      indoorC: mState.temperatureC,
      outdoorC,
      outdoorDewPointC: airHealth?.outdoorDewPointC ?? null,
      runningMeanOutdoorC: analytics.runningMeanOutdoorC ?? outdoorC,
      localHour,
      weather: wData,
      flatProfile: this.config.flatProfile || {},
      activeMode: this.config.mode?.activeMode || "auto",
      locale: this.config.locale,
    });
    const followMe = this.getFollowMeCompensation(primaryId, new Date(now), { dryRun: true });
    const sensors = typeof this.matter.getAllSensors === "function"
      ? this.matter.getAllSensors().map((s) => ({
          ...s,
          name: this.getRoomConfig(s.nodeId).name,
        }))
      : [];
    const grid = this.grid?.getData?.() || null;
    const electricityBand = this.energy?.getActiveElectricityBand?.(new Date(now)) || null;

    const thermostatDriver = this.config.thermostat?.driver || "matter";
    const matterNodes = typeof this.matter.getAllNodes === "function"
      ? this.matter.getAllNodes()
      : (mState.temperatureC != null || mState.available ? [{ ...mState, nodeId: primaryId }] : []);

    const rooms = matterNodes.map((n) => {
      const rCfg = this.getRoomConfig(n.nodeId);
      const ov = this.getRoomOverrides(n.nodeId);
      const dec = this.roomDecisions.get(n.nodeId) || this.computeDecision(n.nodeId, now, { dryRun: true });
      return {
        nodeId: n.nodeId,
        name: rCfg.name,
        offsetC: rCfg.offsetC,
        isPrimary: n.nodeId === primaryId,
        thermostat: {
          ...n,
          driver: n.driver || thermostatDriver,
          heatingInferred: this.isHeatingInferred(n, n.nodeId),
          modulation: this.getBoilerModulationState(n, n.nodeId, thermal),
        },
        airHealth: computeAirHealth({
          indoorC: n.temperatureC,
          humidityPct: n.humidityPct,
          outdoorC,
          laggedOutdoorC,
          outdoorHumidityPct,
          isTopFloor,
          wallConstruction,
          locale: this.config.locale,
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
    const hydraulicBalance = computeHydraulicBalance({ rooms, riseRatesByNode, locale: this.config.locale });

    const ekf = this.getEkfSummary(primaryId);
    const hygrothermal = this.getHygrothermalStatus(primaryId, mState);
    const fdd = this.evaluateFddDiagnostics(now, { notifyAcute: false });
    const occupancy = this.getOccupancyStatus(now);
    const empcStrategy = this.config.control?.strategy || "priority_rules";
    const empc = {
      strategy: empcStrategy,
      preset: this.config.control?.empcPreset || "balanced",
      presetLabel: EMPC_PRESETS[this.config.control?.empcPreset || "balanced"]?.label || "Balanced",
      carbonWeight: this.config.control?.empcCarbonWeight ?? 0.15,
      shadowSummary: this.getEmpcShadowSummary(),
      latestPlan: this.lastEmpcPlan
        ? {
            ok: this.lastEmpcPlan.ok,
            fallback: this.lastEmpcPlan.fallback,
            reason: this.lastEmpcPlan.reason || null,
            solveMs: this.lastEmpcPlan.solveMs,
            projectedCostPence: this.lastEmpcPlan.projectedCostPence,
            baselineCostPence: this.lastEmpcPlan.baselineCostPence,
            counterfactualSavingsPence: this.lastEmpcPlan.counterfactualSavingsPence,
            counterfactualSavingsPct: this.lastEmpcPlan.counterfactualSavingsPct,
            comfortRmseC: this.lastEmpcPlan.comfortRmseC,
            forecastMode: this.lastEmpcPlan.forecastMode || "auto",
            forecastModeUntil: this.lastEmpcPlan.forecastModeUntil || null,
            forecastTargetC: this.lastEmpcPlan.forecastTargetC ?? null,
            trajectory: this.lastEmpcPlan.trajectory || [],
            computedAt: this.lastEmpcPlan.computedAt,
          }
        : null,
    };

    const bridges = this.getBridgesStatus();
    const optimalAdvisor = this.getOptimalSettingsAdvisor(now, {
      primaryId,
      thermal,
      analytics,
      mState,
      ekf,
      hygrothermal,
      bridges,
    });

    const thermostatConnected = Boolean(this.matter?.connected);
    const matterConnected = typeof this.matter?.isMatterConnected === "function"
      ? this.matter.isMatterConnected()
      : thermostatConnected;

    return {
      now,
      appVersion: APP_VERSION_META.appVersion,
      pwaCache: APP_VERSION_META.pwaCache,
      thermostatDriver,
      thermostatConnected,
      matterConnected,
      demoMode: thermostatDriver === "simulated",
      haAddonMode: Boolean(this.haAddonMode),
      needsSetup: matterNodes.length === 0,
      primaryNodeId: primaryId,
      thermostat: {
        ...mState,
        driver: mState.driver || thermostatDriver,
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
      ekf,
      hygrothermal,
      empc,
      fdd,
      occupancy,
      bridges,
      optimalAdvisor,
      airHealth,
      overheatingAdvisor,
      hydraulicBalance,
      watchdog,
      energy24h: analytics.energy24h,
      energy7d: analytics.energy7d,
      hddPerformance: analytics.hddPerformance,
      tariffReplay: analytics.tariffReplay,
      smartMeter24h: analytics.smartMeter24h,
      smartMeter7d: analytics.smartMeter7d,
      suggestions: analytics.suggestions,
      maintenance: analytics.maintenance,
      summary24h: analytics.summary24h,
      config: this.getPublicConfig(),
    };
  }

  /**
   * Read-only per-period enrichments for GET /api/history:
   * - Downsampled direct boiler telemetry + period stats (when boilerBus enabled)
   * - Compact multi-room indoor series (when > 1 Matter room is paired)
   */
  getHistoryEnhancements({ sinceMs, untilMs = null, hours = 24, nodeId = null } = {}) {
    const bbEnabled = Boolean(this.config.bridges?.boilerBus?.enabled);
    const boilerProtocol = this.config.bridges?.boilerBus?.protocol || "ems_esp";
    let boilerTelemetry = [];
    let boilerPeriodStats = null;
    if (bbEnabled) {
      const limit = hours > 48 ? 30000 : 10000;
      const rawBt = this.db.getBoilerTelemetrySince?.(sinceMs, limit, untilMs) || [];
      boilerTelemetry = downsampleBoilerTelemetry(rawBt, 360);
      boilerPeriodStats = computeBoilerPeriodStats(rawBt, { protocol: boilerProtocol });
    }

    const roomsCfg = Array.isArray(this.config.rooms) ? this.config.rooms : [];
    const matterNodes = typeof this.matter?.getAllNodes === "function" ? this.matter.getAllNodes() : [];
    const roomIds = new Map();
    for (const r of roomsCfg) {
      if (r?.nodeId != null) roomIds.set(Number(r.nodeId), r.name || `Room ${r.nodeId}`);
    }
    for (const n of matterNodes) {
      const id = Number(n.nodeId);
      if (Number.isFinite(id) && !roomIds.has(id)) {
        roomIds.set(id, `Room ${id}`);
      }
    }
    const activeId = Number(nodeId ?? this.getPrimaryNodeId());
    const roomSeries = [];
    if (roomIds.size > 1) {
      for (const [rid, name] of roomIds.entries()) {
        if (rid === activeId) continue;
        const pts = (this.db.getReadingsSince?.(sinceMs, 200, rid, untilMs) || [])
          .filter((p) => p && Number.isFinite(p.ts) && p.indoor_c != null)
          .map((p) => ({ ts: p.ts, indoor_c: Number(Number(p.indoor_c).toFixed(2)) }));
        if (pts.length > 0) {
          roomSeries.push({ nodeId: rid, name, points: pts });
        }
      }
    }
    return { boilerTelemetry, boilerPeriodStats, roomSeries };
  }

  /**
   * Read-only multi-day analytics dashboard for GET /api/analytics (cached 60s per key).
   */
  getAnalyticsDashboard({ days = 30, nodeId = null } = {}) {
    const nDays = Math.max(7, Math.min(30, Math.round(Number(days) || 30)));
    const primaryId = this.getPrimaryNodeId();
    const knownIds = new Set([primaryId]);
    for (const r of (Array.isArray(this.config.rooms) ? this.config.rooms : [])) {
      if (r?.nodeId != null && Number.isFinite(Number(r.nodeId))) knownIds.add(Number(r.nodeId));
    }
    if (typeof this.matter?.getAllNodes === "function") {
      for (const n of this.matter.getAllNodes()) {
        if (n?.nodeId != null && Number.isFinite(Number(n.nodeId))) knownIds.add(Number(n.nodeId));
      }
    }
    const parsedNid = nodeId != null ? Number(nodeId) : primaryId;
    const nid = Number.isFinite(parsedNid) && knownIds.has(parsedNid) ? parsedNid : primaryId;
    const now = Date.now();
    const cacheKey = `${nDays}:${nid}:${this.configRevision || 0}`;
    if (!this._analyticsDashCache) this._analyticsDashCache = new Map();
    const cached = this._analyticsDashCache.get(cacheKey);
    if (cached && (now - cached.at) < 60_000) {
      return cached.data;
    }

    const tz = this.config.location?.timezone || "Europe/London";
    const loc = resolveLocale(this.config);
    const currency = loc.symbol;
    const sinceMs = now - nDays * 86400_000;
    const readings = this.db.getReadingsSince?.(sinceMs, 15000, nid) || [];

    const smCfg = this.config.smartMeter || {};
    const gasBounds = resolveFuelWatermarkBounds(this.db, smCfg, "gas");
    const elecBounds = resolveFuelWatermarkBounds(this.db, smCfg, "electricity");
    const gasRows = filterPublishedMeterRows(
      this.db.getMeterReadingsSince?.("gas", sinceMs) || [],
      gasBounds
    );
    const elecRows = filterPublishedMeterRows(
      this.db.getMeterReadingsSince?.("electricity", sinceMs) || [],
      elecBounds
    );
    const elecRows14d = elecRows.filter((r) => r && Number(r.ts) >= now - 14 * 86400_000);

    const bbEnabled = Boolean(this.config.bridges?.boilerBus?.enabled);
    const boilerProtocol = this.config.bridges?.boilerBus?.protocol || "ems_esp";
    const flatProfile = this.getEffectiveFlatProfile();
    const boilerRows = bbEnabled
      ? (this.db.getBoilerTelemetrySince?.(sinceMs, 60000) || [])
      : [];
    const boilerSlots = boilerRows.length > 0
      ? aggregateBoilerTelemetrySlots(boilerRows, {
          energyCfg: this.config.energy,
          protocol: boilerProtocol,
          flatProfile,
        })
      : null;

    // Single-source expected 30m space-heat simulation shared with FDD disaggregation
    let expectedSpaceBySlot = null;
    let simEfficiency = null;
    const rawAllReadings = typeof this.db.getAllNodesReadingsSince === "function"
      ? this.db.getAllNodesReadingsSince(sinceMs)
      : readings;
    const mergedReadings = mergeMultiRoomTelemetry(rawAllReadings, primaryId);
    if (mergedReadings.length >= 2) {
      const sim = simulateModulatingBoiler({
        readings: mergedReadings,
        flatProfile,
        energyCfg: this.config.energy,
        thermal: this.getEffectiveThermalRates(now),
      });
      if (sim?.estBySlot instanceof Map) {
        expectedSpaceBySlot = sim.estBySlot;
      }
      if (Number.isFinite(Number(sim?.effectiveEfficiencyPct)) && Number(sim.effectiveEfficiencyPct) > 50) {
        simEfficiency = Number(sim.effectiveEfficiencyPct) / 100;
      }
    }

    const dailyEnergy = buildDailyEnergySeries({
      days: nDays,
      timezone: tz,
      readings,
      gasRows,
      elecRows,
      boilerSlots,
      expectedSpaceBySlot,
      energyCfg: this.config.energy,
      energyService: this.energy,
      now,
    });

    const pressureHistory = bbEnabled
      ? buildPressureHistorySeries(boilerRows, { days: nDays, timezone: tz, now })
      : { points: [], latestBar: null, barPer30d: null, status: "disabled" };

    const ekfNid = nid ?? primaryId ?? 1;
    const ekfState = this.ekfStates?.get?.(ekfNid) || this.db.getEkfState?.(ekfNid) || null;
    const ekfHtcWPerK = ekfState?.params?.gEa != null && ekfState?.params?.gIe != null
      ? Number(ekfParamsToPhysicalMetrics(ekfState.params).htcWPerK)
      : (this.config.energy?.learned?.ekfHtcWPerK ?? this.config.energy?.boiler?.calibratedHtcWPerK ?? this.config.energy?.learned?.htcWPerK ?? null);

    const energySignature = computeEnergySignature(dailyEnergy, {
      ekfHtcWPerK,
      avgEfficiency: simEfficiency,
      heatingSource: this.config.energy?.heatingSource || "gas_boiler",
    });
    const shadowRuns = typeof this.db.getMpcShadowRunsSince === "function"
      ? (this.db.getMpcShadowRunsSince(sinceMs, 3000) || [])
      : (this.db.getRecentMpcShadowRuns?.(500) || []);
    const empcScorecard = buildEmpcScorecardSeries(shadowRuns);
    const diurnalElec = buildDiurnalElectricityProfile({
      elecRows: elecRows14d,
      learnedDiurnalKw: this.config.energy?.learned?.diurnalElecKw || null,
      energyCfg: this.config.energy,
      timezone: tz,
    });

    const occHist = this.occupancyHistogram || this.db.getOccupancyHistogram?.("default") || null;
    const occupancy = occHist
      ? {
          distinctDays: Number(occHist.distinctDays || 0),
          minHistoryDays: Number(this.config.occupancy?.minHistoryDays ?? 14),
          weekdayProb: Array.isArray(occHist.weekdayProb) ? occHist.weekdayProb : null,
          weekendProb: Array.isArray(occHist.weekendProb) ? occHist.weekendProb : null,
          updatedAt: occHist.updatedAt || null,
        }
      : {
          distinctDays: 0,
          minHistoryDays: Number(this.config.occupancy?.minHistoryDays ?? 14),
          weekdayProb: null,
          weekendProb: null,
          updatedAt: null,
        };

    const data = {
      days: nDays,
      nodeId: nid,
      currency,
      timezone: tz,
      dailyEnergy,
      pressureHistory,
      energySignature,
      empcScorecard,
      diurnalElec,
      occupancy,
      generatedAt: now,
    };
    if (this._analyticsDashCache.size >= 12) {
      const oldestKey = this._analyticsDashCache.keys().next().value;
      if (oldestKey !== undefined) this._analyticsDashCache.delete(oldestKey);
    }
    this._analyticsDashCache.set(cacheKey, { at: now, data });
    return data;
  }
}
