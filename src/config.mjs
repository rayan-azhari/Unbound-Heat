/**
 * Unbound Heat: Default Configuration
 *
 * Privacy-safe defaults committed to source control.
 * Your live personal settings (exact postcode, phone IPs/MACs, custom schedules,
 * boiler flow temp, and learned thermal profile) are persisted locally in
 * gitignored `data/thermostat.db` and editable anytime from the PWA Settings tab.
 */

export const WALL_CONSTRUCTION_PRESETS = {
  insulated: {
    label: "Insulated / Modern Cavity",
    shortLabel: "North / external",
    fRsiTopFloor: 0.72,
    fRsiMidFloor: 0.78,
    minCThPerM2: 0.025,
    maxCThPerM2: 0.095,
    cThScale: 1.0,
    minHtcPerM2: 0.75,
    maxHtcPerM2: 3.8,
    priorHtcPerM2: 1.15,
    priorWindSens: 0.14,
  },
  solid_brick: {
    label: "Solid Brick / Uninsulated Cavity",
    shortLabel: "Solid brick corner",
    fRsiTopFloor: 0.66,
    fRsiMidFloor: 0.71,
    minCThPerM2: 0.035,
    maxCThPerM2: 0.11,
    cThScale: 1.12,
    minHtcPerM2: 0.95,
    maxHtcPerM2: 4.2,
    priorHtcPerM2: 1.65,
    priorWindSens: 0.125,
  },
  uninsulated_concrete: {
    label: "Uninsulated Solid Concrete",
    shortLabel: "Concrete corner",
    fRsiTopFloor: 0.62,
    fRsiMidFloor: 0.66,
    minCThPerM2: 0.045,
    maxCThPerM2: 0.125,
    cThScale: 1.25,
    minHtcPerM2: 1.1,
    maxHtcPerM2: 4.5,
    priorHtcPerM2: 1.95,
    priorWindSens: 0.115,
  },
};

export const BOILER_PRESETS = {
  worcester_greenstar_4000_25: {
    label: "Worcester Bosch Greenstar 4000 25kW Combi",
    minChKw: 3.0,
    maxChKw: 24.0,
    maxDhwKw: 25.0,
    modulationRatio: "1:8",
    pumpWatts: 38,
    standbyWatts: 2,
  },
  worcester_greenstar_4000_30: {
    label: "Worcester Bosch Greenstar 4000 30kW Combi",
    minChKw: 3.0,
    maxChKw: 24.0,
    maxDhwKw: 30.0,
    modulationRatio: "1:10",
    pumpWatts: 42,
    standbyWatts: 2,
  },
  worcester_greenstar_8000_30: {
    label: "Worcester Bosch Greenstar 8000+ 30kW Combi",
    minChKw: 3.0,
    maxChKw: 30.0,
    maxDhwKw: 30.0,
    modulationRatio: "1:10",
    pumpWatts: 45,
    standbyWatts: 2,
  },
  vaillant_ecotec_plus_26: {
    label: "Vaillant ecoTEC plus 826 (26kW Combi)",
    minChKw: 3.4,
    maxChKw: 20.0,
    maxDhwKw: 26.0,
    modulationRatio: "1:8",
    pumpWatts: 38,
    standbyWatts: 2,
  },
  viessmann_vitodens_100w_26: {
    label: "Viessmann Vitodens 100-W 26kW Combi",
    minChKw: 3.2,
    maxChKw: 24.7,
    maxDhwKw: 26.0,
    modulationRatio: "1:8",
    pumpWatts: 36,
    standbyWatts: 2,
  },
  ideal_logic_max_c24: {
    label: "Ideal Logic Max Combi2 C24 (24kW)",
    minChKw: 4.8,
    maxChKw: 24.2,
    maxDhwKw: 24.2,
    modulationRatio: "1:5",
    pumpWatts: 40,
    standbyWatts: 2,
  },
  baxi_800_25: {
    label: "Baxi 800 Combi 2 25kW",
    minChKw: 4.8,
    maxChKw: 20.0,
    maxDhwKw: 25.0,
    modulationRatio: "1:5",
    pumpWatts: 40,
    standbyWatts: 2,
  },
  custom: {
    label: "Custom Condensing Boiler",
    minChKw: 3.0,
    maxChKw: 24.0,
    maxDhwKw: 25.0,
    modulationRatio: "Custom",
    pumpWatts: 40,
    standbyWatts: 2,
  },
};

export const DEFAULT_CONFIG = {
  location: {
    city: "London",
    postcode: "SW1A 1AA",
    latitude: 51.5014,
    longitude: -0.1419,
    timezone: "Europe/London",
  },
  flatProfile: {
    roomName: "Living Room",
    floor: 1,
    isTopFloor: false,
    floorAreaM2: 60,
    wallConstruction: "insulated", // "insulated" | "solid_brick" | "uninsulated_concrete"
    boilerFlowTempC: 58,          // Boiler CH flow temperature (°C)
    exposedWalls: ["West (long)", "North (narrow)"],
    // Base physics priors at 60°C reference flow (auto-scaled by boilerFlowTempC & refined from SQLite)
    heatUpRateCPerHour: 1.8,      // °C/hr baseline for 60m² at 60°C flow & ΔT=13°C
    coolDownRateCPerHour: 0.48,   // °C/hr passive cooling at ΔT=13°C
    windLossSensitivity: 0.14,    // Heuristic wind-infiltration sensitivity per 10 km/h of windward speed
    westSolarGainEnabled: true,   // Trim heating slightly ahead of strong afternoon West sun
    westSolarThresholdWm2: 260,   // Direct solar radiation threshold (W/m²) for afternoon solar gain
    westSolarTrimC: 0.5,          // Max °C trim when strong afternoon sun hits West facade
    weatherCompEnabled: true,     // Enable adaptive pre-heat & weather compensation
    maxPreheatMinutes: 90,        // Cap adaptive pre-heating lead time
    optimalStopEnabled: true,     // Coast slightly early ahead of downward setbacks
    maxOptimalStopMinutes: 30,    // Cap optimal-stop lead time (minutes)
    antiOvershootEnabled: true,   // Coast-in trim when rising briskly near target
    coastMarginC: 0.3,            // Prior thermal-inertia coast margin (°C, refined from SQLite)
  },
  temperatures: {
    dayC: 21.0,
    nightC: 17.5,
    awayC: 16.0,
    ecoC: 18.5,
    holidayC: 14.0,
    frostMinC: 8.0,
  },
  mode: {
    // "auto" | "eco" | "holiday" | "off"
    activeMode: "auto",
    wfhToday: false,
    wfhDate: null,                // YYYY-MM-DD local date for automatic midnight reset
    tomorrowSchedule: null,       // Optional one-day override for tomorrow: null | "weekday" | "weekend" | "wfh"
    tomorrowDate: null,           // YYYY-MM-DD local date when tomorrowSchedule applies
    manualHoldMinutes: 120,       // Hold duration when user changes temp on wall sensor or tado app
    holidayReturnAt: null,        // Optional ISO datetime for automatic Holiday return pre-heating
  },
  schedules: {
    // 24h HH:MM blocks sorted ascending. Active block is the latest start <= current time.
    weekday: [
      { start: "00:00", targetC: 17.5, label: "Night" },
      { start: "06:45", targetC: 21.0, label: "Morning" },
      { start: "09:00", targetC: 21.0, label: "Day" },
      { start: "22:30", targetC: 17.5, label: "Night" },
    ],
    weekend: [
      { start: "00:00", targetC: 17.5, label: "Night" },
      { start: "08:00", targetC: 21.0, label: "Day" },
      { start: "23:00", targetC: 17.5, label: "Night" },
    ],
    wfh: [
      { start: "00:00", targetC: 17.5, label: "Night" },
      { start: "07:15", targetC: 21.0, label: "WFH Day" },
      { start: "22:45", targetC: 17.5, label: "Night" },
    ],
  },
  presence: {
    enabled: true,
    awayGraceMinutes: 15,         // Wait 15m after last phone disappears before switching to Away
    pollIntervalSeconds: 45,
    // Configure your household phones via Settings -> Scan Wi-Fi Devices
    devices: [
      {
        id: "phone-1",
        name: "Phone 1",
        ip: "",
        mac: "",
        mdnsMatch: "",
        enabled: true,
      },
      {
        id: "phone-2",
        name: "Phone 2",
        ip: "",
        mac: "",
        mdnsMatch: "",
        enabled: true,
      },
    ],
    // Optional override: null | "home" | "away"
    forceState: null,
    arrivalWebhookSecret: "",     // Optional secret for POST /api/presence/arriving (iOS Shortcuts / Tasker)
    arrivalHoldMinutes: 45,       // Pre-arrival warm-up window before falling back to Away
  },
  openWindow: {
    enabled: true,
    dropThresholdC: 0.6,          // Pure-temp trigger if temp drops >= 0.6°C within windowMinutes
    humidityDropTempC: 0.35,      // Sensor-fusion trigger: temp drop >= 0.35°C...
    humidityShiftPct: 2.5,        // ...paired with simultaneous |ΔRH| >= 2.5% within windowMinutes
    windowMinutes: 6,             // Lookback window in minutes
    pauseMinutes: 20,             // Pause heating for 20 min (or until temp starts rising)
    minResumeRiseC: 0.15,         // Early resume if temp climbs back by >= 0.15°C after 5 min
  },
  watchdog: {
    enabled: true,
    heatingCheckMinutes: 45,      // Alert if calling for heat >= 45m with < 0.15°C rise
    minExpectedRiseC: 0.15,
    offlineAlertMinutes: 15,      // Alert if thermostat stays unavailable on Thread >= 15m
  },
  energy: {
    tariffMode: "fixed",          // "fixed" | "octopus" | "octopus_agile" | "octopus_cosy" | "tou_static"
    unitRatePence: 6.24,          // UK gas unit rate (p/kWh)
    standingChargePence: 31.6,    // Daily gas standing charge (p/day)
    boilerOutputKw: 5.5,          // Active warm-up modulated gas input (kW, auto-calibrated from DCC meter)
    currencySymbol: "£",
    octopusRegion: "C",           // UK GSP region (C = London)
    octopusProduct: "SILVER-24-12-31",
    boiler: {
      preset: "worcester_greenstar_4000_25", // Key in BOILER_PRESETS or "custom"
      controlType: "relay_tpi",              // "relay_tpi" (230V Switched Live TPI) | "modulating" (OpenTherm / EMS)
      minChKw: 3.0,                          // Minimum modulated CH net thermal output (kW)
      maxChKw: 24.0,                         // Maximum rated CH net thermal output (kW)
      maxDhwKw: 25.0,                        // Rated DHW output (kW)
      tpiBandwidthC: 1.15,                   // TPI proportional bandwidth (°C)
      hasGasHobOrOven: false,                // Whether a gas hob / oven shares the gas smart meter
      dhwBaselineKwhPerDay: 3.2,             // Typical daily combi hot-water gas baseline (kWh/day)
      calibratedHtcWPerK: null,              // Auto-calibrated empirical flat Heat Transfer Coefficient (W/K)
    },
    learned: {
      rampMultiplier: null,                  // Learned cold-start water-loop multiplier (prior 1.42, [1.05, 1.85])
      tpiBandwidthC: null,                   // Learned TPI proportional band (°C, prior 1.15, [0.60, 1.85])
      nonHeatingWeekdayKwhPerDay: null,      // Learned weekday DHW + Gas Hob/Oven baseline (kWh/day)
      nonHeatingWeekendKwhPerDay: null,      // Learned weekend DHW + Gas Hob/Oven baseline (kWh/day)
      nonHeatingKwhPerDay: null,             // Combined fallback non-heating baseline (kWh/day)
      windSensitivity: null,                 // Learned wind-infiltration sensitivity from 2-node cooldown MAP regression
      residualGain: 1.0,                     // Bounded closed-loop residual correction gain [0.85, 1.15]
      accuracyPct: null,                     // Rolling space-heating slot accuracy (0-100%)
      maeKwhPerSlot: null,                   // Mean Absolute Error per 30-min clean slot (kWh)
      biasPct: null,                         // Signed space-heating bias (%)
      evaluatedSlots: 0,                     // Clean 30-min slots evaluated in last calibration pass
      calibrationCount: 0,                   // Total adaptive calibration updates applied
      confidence: "prior",                   // "prior" | "learning" | "calibrating" | "calibrated"
      lastCalibratedAt: null,                // Epoch ms of last recursive update
    },
    tou: {
      enabled: false,             // 3-band Time-of-Use electricity tariff (e.g. EDF Freephase / Economy 7)
      name: "3-Band Time-of-Use",
      standingChargePence: 36.0,
      greenStart: "23:00",
      greenEnd: "06:00",
      greenRatePence: 16.0,
      amberRatePence: 25.0,
      redStart: "16:00",
      redEnd: "19:00",
      redRatePence: 45.0,
    },
  },
  smartMeter: {
    enabled: false,
    provider: "glowmarkt",        // "glowmarkt" (Hildebrand Bright UK DCC API)
    username: "",                 // Bright account email (stored locally in SQLite)
    password: "",                 // Bright account password (stored locally in SQLite, redacted in API status)
    gasResourceId: "",            // Auto-discovered from /virtualentity (gas.consumption)
    elecResourceId: "",           // Auto-discovered from /virtualentity (electricity.consumption)
    autoCalibrateBoilerKw: true,  // Auto-calibrate boilerOutputKw from metered gas vs firing time
    pollIntervalMinutes: 30,
  },
  notifications: {
    enabled: false,
    ntfy: { enabled: false, topicUrl: "", token: "" },
    telegram: { enabled: false, botToken: "", chatId: "" },
    webhook: { enabled: false, url: "" },
    events: {
      boilerFault: true,
      openWindow: true,
      awayHome: false,
      condensationRisk: true,
      thermostatOffline: true,
      weeklyDigest: true,
      arrival: true,
      maintenance: true,
    },
  },
  sensorControl: {
    // "primary" | "average" | "schedule" (Follow-Me: e.g. Living Room by day, Bedroom sensor at night)
    mode: "primary",
    nightStart: "22:00",
    nightEnd: "07:00",
    daySensorIds: [],
    nightSensorIds: [],
  },
  gridOpt: {
    enabled: false,               // Optional thermal-mass shifting for heat pumps / Agile / low-carbon grid
    preheatBoostC: 0.5,
    peakTrimC: 0.5,
    lowCarbonThresholdGco2: 140,
    highCarbonThresholdGco2: 240,
  },
  maintenance: {
    enabled: true,
    lastServiceDate: "",          // YYYY-MM-DD of last annual Gas Safe boiler service
    serviceIntervalMonths: 12,
    bleedCheckHours: 500,         // Remind to check pressure / bleed radiators every N heating hours
    lastBleedHours: 0,
    valveExerciseEnabled: false,  // Optional monthly summer TRV pin anti-seize exercise (3 min pulse)
    valveExerciseIntervalDays: 30,
    lastValveExerciseAt: null,
  },
  dismissedSuggestions: [],
  matter: {
    wsUrl: process.env.MATTER_WS_URL || "ws://127.0.0.1:5580/ws",
    nodeId: Number(process.env.MATTER_NODE_ID || 1),
  },
  // Per-room overrides keyed by Matter nodeId string: { "1": { name: "Living Room", offsetC: 0 } }
  rooms: {},
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const OBJECT_SECTIONS = new Set([
  "location", "flatProfile", "temperatures", "mode", "schedules",
  "presence", "openWindow", "watchdog", "energy", "smartMeter",
  "notifications", "sensorControl", "gridOpt", "maintenance", "matter", "rooms",
]);

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function cloneClean(val) {
  if (Array.isArray(val)) return val.map((item) => cloneClean(item));
  if (!isPlainObject(val)) return val;
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = cloneClean(v);
  }
  return out;
}

function isRfc1918Ipv4(ip) {
  const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o < 0 || o > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function clampFinite(v, min, max, label) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid config: ${label} must be a finite number`);
  return Math.max(min, Math.min(max, n));
}

export function deepMerge(base, patch) {
  const safeBase = isPlainObject(base) ? cloneClean(base) : {};
  if (patch === null || patch === undefined) return safeBase;
  if (Array.isArray(patch)) return cloneClean(patch);
  if (typeof patch !== "object") return cloneClean(patch);
  const out = { ...safeBase };
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(safeBase[k])) {
      out[k] = deepMerge(safeBase[k], v);
    } else {
      out[k] = cloneClean(v);
    }
  }
  return out;
}

export function validateConfigPatch(patch, { currentConfig = DEFAULT_CONFIG, allowWsUrl = false } = {}) {
  if (!isPlainObject(patch)) {
    throw new Error("Invalid config: JSON object required");
  }
  const clean = cloneClean(patch);

  for (const sec of OBJECT_SECTIONS) {
    if (sec in clean && !isPlainObject(clean[sec])) {
      throw new Error(`Invalid config: "${sec}" must be an object`);
    }
  }

  // Prevent hijacking matter.wsUrl via HTTP config updates or restored backups
  if (isPlainObject(clean.matter) && !allowWsUrl) {
    delete clean.matter.wsUrl;
  }

  // Remove helper redaction flags if echoed back from the UI
  if (isPlainObject(clean.smartMeter)) {
    delete clean.smartMeter.hasPassword;
  }
  if (isPlainObject(clean.presence)) {
    delete clean.presence.hasArrivalWebhookSecret;
  }
  if (isPlainObject(clean.notifications)) {
    if (isPlainObject(clean.notifications.ntfy)) delete clean.notifications.ntfy.hasToken;
    if (isPlainObject(clean.notifications.telegram)) delete clean.notifications.telegram.hasBotToken;
    if (isPlainObject(clean.notifications.webhook)) delete clean.notifications.webhook.hasUrl;
  }

  if (isPlainObject(clean.presence) && "devices" in clean.presence) {
    if (!Array.isArray(clean.presence.devices)) {
      throw new Error("Invalid config: presence.devices must be an array");
    }
    clean.presence.devices = clean.presence.devices.map((d, idx) => {
      if (!isPlainObject(d)) {
        throw new Error(`Invalid config: presence.devices[${idx}] must be an object`);
      }
      const ip = String(d.ip || "").trim();
      if (ip && !isRfc1918Ipv4(ip)) {
        throw new Error(`Invalid config: presence.devices[${idx}].ip must be a private LAN IPv4 address`);
      }
      return {
        ...d,
        id: String(d.id || `phone-${idx + 1}`).slice(0, 48),
        name: String(d.name || `Phone ${idx + 1}`).slice(0, 64),
        ip,
        mac: String(d.mac || "").trim().toLowerCase().slice(0, 24),
        mdnsMatch: String(d.mdnsMatch || "").trim().slice(0, 64),
        enabled: Boolean(d.enabled !== false),
      };
    });
  }

  if (isPlainObject(clean.temperatures)) {
    const t = clean.temperatures;
    const baseFrost = currentConfig?.temperatures?.frostMinC ?? 8;
    const frostMinC = "frostMinC" in t
      ? clampFinite(t.frostMinC, 5, 12, "temperatures.frostMinC")
      : Math.max(5, Math.min(12, Number(baseFrost) || 8));
    t.frostMinC = frostMinC;
    for (const k of ["awayC", "holidayC", "ecoC", "dayC", "nightC"]) {
      if (k in t) {
        t[k] = clampFinite(t[k], frostMinC, 28, `temperatures.${k}`);
      }
    }
  }

  if (isPlainObject(clean.mode)) {
    if ("manualHoldMinutes" in clean.mode) {
      clean.mode.manualHoldMinutes = Math.round(clampFinite(clean.mode.manualHoldMinutes, 5, 1440, "mode.manualHoldMinutes"));
    }
    if ("tomorrowSchedule" in clean.mode) {
      const ts = clean.mode.tomorrowSchedule;
      if (ts !== null && !["weekday", "weekend", "wfh"].includes(ts)) {
        throw new Error("Invalid config: mode.tomorrowSchedule must be null, weekday, weekend, or wfh");
      }
    }
    if ("tomorrowDate" in clean.mode) {
      const td = clean.mode.tomorrowDate;
      if (td !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(td))) {
        throw new Error("Invalid config: mode.tomorrowDate must be null or YYYY-MM-DD");
      }
    }
  }

  if (isPlainObject(clean.flatProfile)) {
    if ("boilerFlowTempC" in clean.flatProfile) {
      clean.flatProfile.boilerFlowTempC = clampFinite(clean.flatProfile.boilerFlowTempC, 30, 80, "flatProfile.boilerFlowTempC");
    }
    if ("floor" in clean.flatProfile) {
      clean.flatProfile.floor = Math.round(clampFinite(clean.flatProfile.floor, 0, 80, "flatProfile.floor"));
    }
    if ("floorAreaM2" in clean.flatProfile) {
      clean.flatProfile.floorAreaM2 = clampFinite(clean.flatProfile.floorAreaM2, 15, 500, "flatProfile.floorAreaM2");
    }
    if ("wallConstruction" in clean.flatProfile) {
      const wc = String(clean.flatProfile.wallConstruction || "insulated").trim();
      if (!(wc in WALL_CONSTRUCTION_PRESETS)) {
        throw new Error("Invalid config: flatProfile.wallConstruction must be insulated, solid_brick, or uninsulated_concrete");
      }
      clean.flatProfile.wallConstruction = wc;
    }
    if ("maxPreheatMinutes" in clean.flatProfile) {
      clean.flatProfile.maxPreheatMinutes = Math.round(clampFinite(clean.flatProfile.maxPreheatMinutes, 15, 240, "flatProfile.maxPreheatMinutes"));
    }
    if ("maxOptimalStopMinutes" in clean.flatProfile) {
      clean.flatProfile.maxOptimalStopMinutes = Math.round(clampFinite(clean.flatProfile.maxOptimalStopMinutes, 5, 90, "flatProfile.maxOptimalStopMinutes"));
    }
    if ("roomName" in clean.flatProfile) {
      clean.flatProfile.roomName = String(clean.flatProfile.roomName || "Living Room").trim().slice(0, 64);
    }
  }

  if (isPlainObject(clean.energy)) {
    if ("boilerOutputKw" in clean.energy) {
      clean.energy.boilerOutputKw = clampFinite(clean.energy.boilerOutputKw, 1.5, 35, "energy.boilerOutputKw");
    }
    if ("boiler" in clean.energy) {
      if (!isPlainObject(clean.energy.boiler)) {
        throw new Error('Invalid config: "energy.boiler" must be an object');
      }
      const b = clean.energy.boiler;
      if ("preset" in b) {
        const key = String(b.preset || "custom").trim();
        b.preset = key in BOILER_PRESETS ? key : "custom";
      }
      if ("controlType" in b) {
        const ct = String(b.controlType || "relay_tpi").trim();
        if (!["relay_tpi", "modulating"].includes(ct)) {
          throw new Error("Invalid config: energy.boiler.controlType must be relay_tpi or modulating");
        }
        b.controlType = ct;
      }
      if ("minChKw" in b) {
        b.minChKw = clampFinite(b.minChKw, 1.5, 18, "energy.boiler.minChKw");
      }
      if ("maxChKw" in b) {
        const minRef = b.minChKw ?? currentConfig?.energy?.boiler?.minChKw ?? 3.0;
        b.maxChKw = clampFinite(b.maxChKw, Math.max(2.0, minRef), 45, "energy.boiler.maxChKw");
      }
      if ("maxDhwKw" in b) {
        b.maxDhwKw = clampFinite(b.maxDhwKw, 0, 50, "energy.boiler.maxDhwKw");
      }
      if ("tpiBandwidthC" in b) {
        b.tpiBandwidthC = clampFinite(b.tpiBandwidthC, 0.4, 3.0, "energy.boiler.tpiBandwidthC");
      }
      if ("hasGasHobOrOven" in b) {
        b.hasGasHobOrOven = Boolean(b.hasGasHobOrOven);
      }
      if ("dhwBaselineKwhPerDay" in b) {
        b.dhwBaselineKwhPerDay = clampFinite(b.dhwBaselineKwhPerDay, 0, 25, "energy.boiler.dhwBaselineKwhPerDay");
      }
      if ("calibratedHtcWPerK" in b) {
        b.calibratedHtcWPerK = b.calibratedHtcWPerK === null || b.calibratedHtcWPerK === ""
          ? null
          : Math.round(clampFinite(b.calibratedHtcWPerK, 20, 600, "energy.boiler.calibratedHtcWPerK"));
      }
    }
    if ("learned" in clean.energy) {
      if (!isPlainObject(clean.energy.learned)) {
        throw new Error('Invalid config: "energy.learned" must be an object');
      }
      const l = clean.energy.learned;
      const nullableClamp = (key, min, max, decimals = 2) => {
        if (!(key in l)) return;
        l[key] = l[key] === null || l[key] === ""
          ? null
          : Number(clampFinite(l[key], min, max, `energy.learned.${key}`).toFixed(decimals));
      };
      nullableClamp("rampMultiplier", 1.05, 1.85, 2);
      nullableClamp("tpiBandwidthC", 0.6, 1.85, 2);
      nullableClamp("nonHeatingWeekdayKwhPerDay", 0.5, 25, 2);
      nullableClamp("nonHeatingWeekendKwhPerDay", 0.5, 25, 2);
      nullableClamp("nonHeatingKwhPerDay", 0.5, 25, 2);
      nullableClamp("windSensitivity", 0.02, 0.35, 3);
      nullableClamp("accuracyPct", 0, 100, 1);
      nullableClamp("maeKwhPerSlot", 0, 10, 3);
      nullableClamp("biasPct", -100, 100, 1);
      if ("residualGain" in l) {
        l.residualGain = Number(clampFinite(l.residualGain, 0.85, 1.15, "energy.learned.residualGain").toFixed(3));
      }
      if ("evaluatedSlots" in l) {
        l.evaluatedSlots = Math.round(clampFinite(l.evaluatedSlots, 0, 100000, "energy.learned.evaluatedSlots"));
      }
      if ("calibrationCount" in l) {
        l.calibrationCount = Math.round(clampFinite(l.calibrationCount, 0, 1000000, "energy.learned.calibrationCount"));
      }
      if ("confidence" in l) {
        const conf = String(l.confidence || "prior").trim();
        if (!["prior", "learning", "calibrating", "calibrated"].includes(conf)) {
          throw new Error("Invalid config: energy.learned.confidence must be prior, learning, calibrating, or calibrated");
        }
        l.confidence = conf;
      }
      if ("lastCalibratedAt" in l) {
        l.lastCalibratedAt = l.lastCalibratedAt === null || l.lastCalibratedAt === ""
          ? null
          : Math.round(clampFinite(l.lastCalibratedAt, 0, 9e15, "energy.learned.lastCalibratedAt"));
      }
    }
  }

  if (isPlainObject(clean.schedules)) {
    for (const key of ["weekday", "weekend", "wfh"]) {
      if (!(key in clean.schedules)) continue;
      if (!Array.isArray(clean.schedules[key])) {
        throw new Error(`Invalid config: schedules.${key} must be an array`);
      }
      clean.schedules[key] = clean.schedules[key].map((blk, idx) => {
        if (!isPlainObject(blk)) {
          throw new Error(`Invalid config: schedules.${key}[${idx}] must be an object`);
        }
        const start = String(blk.start || "").trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) {
          throw new Error(`Invalid config: schedules.${key}[${idx}].start must be HH:MM`);
        }
        const targetC = clampFinite(blk.targetC, 5, 28, `schedules.${key}[${idx}].targetC`);
        const label = String(blk.label || "").trim().slice(0, 48);
        return { start, targetC, label };
      });
    }
  }

  if (isPlainObject(clean.rooms)) {
    const outRooms = {};
    for (const [k, r] of Object.entries(clean.rooms)) {
      if (!/^\d+$/.test(k)) {
        throw new Error(`Invalid config: rooms key "${k}" must be a positive integer`);
      }
      if (!isPlainObject(r)) {
        throw new Error(`Invalid config: rooms.${k} must be an object`);
      }
      const next = {};
      if ("name" in r) next.name = String(r.name || "").trim().slice(0, 64);
      if ("offsetC" in r) next.offsetC = clampFinite(r.offsetC, -5, 5, `rooms.${k}.offsetC`);
      outRooms[k] = next;
    }
    clean.rooms = outRooms;
  }

  if (isPlainObject(clean.maintenance)) {
    if ("valveExerciseIntervalDays" in clean.maintenance) {
      clean.maintenance.valveExerciseIntervalDays = Math.round(
        clampFinite(clean.maintenance.valveExerciseIntervalDays, 7, 90, "maintenance.valveExerciseIntervalDays")
      );
    }
    if ("valveExerciseEnabled" in clean.maintenance) {
      clean.maintenance.valveExerciseEnabled = Boolean(clean.maintenance.valveExerciseEnabled);
    }
  }

  return clean;
}

export function redactConfigSecrets(cfg, { includeFlags = true } = {}) {
  const pub = cloneClean(cfg || DEFAULT_CONFIG);
  if (isPlainObject(pub.smartMeter)) {
    const has = Boolean(pub.smartMeter.password);
    pub.smartMeter.password = "";
    if (includeFlags) pub.smartMeter.hasPassword = has;
  }
  if (isPlainObject(pub.presence)) {
    const has = Boolean(pub.presence.arrivalWebhookSecret);
    pub.presence.arrivalWebhookSecret = "";
    if (includeFlags) pub.presence.hasArrivalWebhookSecret = has;
  }
  if (isPlainObject(pub.notifications)) {
    if (isPlainObject(pub.notifications.ntfy)) {
      const has = Boolean(pub.notifications.ntfy.token);
      pub.notifications.ntfy.token = "";
      if (includeFlags) pub.notifications.ntfy.hasToken = has;
    }
    if (isPlainObject(pub.notifications.telegram)) {
      const has = Boolean(pub.notifications.telegram.botToken);
      pub.notifications.telegram.botToken = "";
      if (includeFlags) pub.notifications.telegram.hasBotToken = has;
    }
    if (isPlainObject(pub.notifications.webhook)) {
      const has = Boolean(pub.notifications.webhook.url);
      pub.notifications.webhook.url = "";
      if (includeFlags) pub.notifications.webhook.hasUrl = has;
    }
  }
  return pub;
}
