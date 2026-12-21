/**
 * Unbound Heat: Default Configuration
 *
 * Privacy-safe defaults committed to source control.
 * Your live personal settings (exact postcode, phone IPs/MACs, custom schedules,
 * boiler flow temp, and learned thermal profile) are persisted locally in
 * gitignored `data/thermostat.db` and editable anytime from the PWA Settings tab.
 */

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
    boilerOutputKw: 5.5,          // Estimated average modulated boiler output while firing (kW)
    currencySymbol: "£",
    octopusRegion: "C",           // UK GSP region (C = London)
    octopusProduct: "SILVER-24-12-31",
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

export function deepMerge(base, patch) {
  if (patch === null || patch === undefined) return base;
  if (Array.isArray(patch)) return patch;
  if (typeof base !== "object" || typeof patch !== "object") return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (
      v !== undefined &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      base[k] &&
      typeof base[k] === "object" &&
      !Array.isArray(base[k])
    ) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}
