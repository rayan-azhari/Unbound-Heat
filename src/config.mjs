/**
 * Unbound Heat: Default Configuration & Strict Schema Validation
 *
 * Privacy-safe defaults committed to source control.
 * Your live personal settings (exact postcode, phone IPs/MACs, custom schedules,
 * boiler flow temp, and learned thermal profile) are persisted locally in
 * gitignored `data/thermostat.db` and editable anytime from the PWA Settings tab.
 */

import { SUPPORTED_CURRENCIES } from "./units.mjs";

export const WALL_CONSTRUCTION_PRESETS = {
  insulated: {
    label: "Insulated / Modern Cavity",
    shortLabel: "North / external",
    fRsiTopFloor: 0.72,
    fRsiMidFloor: 0.78,
    fRsiPlanarTopFloor: 0.80,
    fRsiPlanarMidFloor: 0.84,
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
    fRsiPlanarTopFloor: 0.77,
    fRsiPlanarMidFloor: 0.80,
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
    fRsiPlanarTopFloor: 0.75,
    fRsiPlanarMidFloor: 0.78,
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
  generic_combi_24: {
    label: "Generic Condensing Combi Boiler (24kW)",
    heatingSource: "gas_boiler",
    minChKw: 3.0,
    maxChKw: 24.0,
    maxDhwKw: 24.0,
    modulationRatio: "1:8",
    pumpWatts: 40,
    standbyWatts: 2,
  },
  generic_combi_30: {
    label: "Generic Condensing Combi Boiler (30kW)",
    heatingSource: "gas_boiler",
    minChKw: 3.5,
    maxChKw: 28.0,
    maxDhwKw: 30.0,
    modulationRatio: "1:8",
    pumpWatts: 42,
    standbyWatts: 2,
  },
  generic_system_18: {
    label: "Generic Condensing System / Regular Boiler (18kW)",
    heatingSource: "gas_boiler",
    minChKw: 3.0,
    maxChKw: 18.0,
    maxDhwKw: 18.0,
    modulationRatio: "1:6",
    pumpWatts: 38,
    standbyWatts: 2,
  },
  generic_ashp_7: {
    label: "Generic Air-Source Heat Pump (7kW)",
    heatingSource: "heat_pump",
    minChKw: 1.8,
    maxChKw: 7.0,
    maxDhwKw: 7.0,
    modulationRatio: "1:4",
    pumpWatts: 45,
    standbyWatts: 8,
  },
  generic_ashp_12: {
    label: "Generic Air-Source Heat Pump (12kW)",
    heatingSource: "heat_pump",
    minChKw: 3.0,
    maxChKw: 12.0,
    maxDhwKw: 12.0,
    modulationRatio: "1:4",
    pumpWatts: 55,
    standbyWatts: 10,
  },
  generic_electric_panel: {
    label: "Generic Direct Electric / Panel Heater",
    heatingSource: "electric_direct",
    minChKw: 1.5,
    maxChKw: 6.0,
    maxDhwKw: 0.0,
    modulationRatio: "1:4",
    pumpWatts: 0,
    standbyWatts: 1,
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

export const CURRENT_PHYSICS_MODEL_VERSION = 3;

export const DEFAULT_LEARNED_PHYSICS = {
  physicsModelVersion: CURRENT_PHYSICS_MODEL_VERSION,
  rampMultiplier: null,                  // Learned cold-start water-loop multiplier (prior 1.42, [1.05, 1.85])
  tpiBandwidthC: null,                   // Learned TPI proportional band (°C, prior 1.15, [0.60, 1.85])
  nonHeatingWeekdayKwhPerDay: null,      // Learned weekday DHW + Gas Hob/Oven baseline (kWh/day)
  nonHeatingWeekendKwhPerDay: null,      // Learned weekend DHW + Gas Hob/Oven baseline (kWh/day)
  nonHeatingKwhPerDay: null,             // Combined fallback non-heating baseline (kWh/day)
  standbyTrickleKwhPerDay: null,         // Learned overnight combi keep-warm / pilot trickle (kWh/day)
  windSensitivity: null,                 // Learned wind-infiltration sensitivity from 2-node cooldown MAP regression
  residualGain: 1.0,                     // Bounded closed-loop residual correction gain [0.85, 1.15]
  accuracyPct: null,                     // Out-of-sample (prequential) space-heating accuracy (0-100%)
  outOfSampleAccuracyPct: null,          // Explicit out-of-sample accuracy mirror for v3.0 contract
  maeKwhPerSlot: null,                   // True 30-min slot Mean Absolute Error (kWh/30m)
  maeKwhPerHour: null,                   // 1-hour aggregated Mean Absolute Error (kWh/1h)
  biasPct: null,                         // Signed out-of-sample space-heating bias (%)
  evaluatedSlots: 0,                     // Clean 30-min slots evaluated in last calibration pass
  calibrationCount: 0,                   // Distinct new-data calibration batches applied
  confidence: "prior",                   // "prior" | "learning" | "calibrating" | "calibrated"
  lastCalibratedAt: null,                // Epoch ms of last update
  calibrationWatermarkTs: null,          // Latest gas meter timestamp already assimilated (prevents static re-batch drift)
  lastCooldownCalibratedAt: null,        // Epoch ms of last Stage 1 cooldown-only update
  ekfParams: null,                       // v3.0 2R2C Grey-Box EKF-MLE identified parameters
  ekfHtcWPerK: null,                     // v3.1 Canonical EKF-identified calm HTC (W/K)
  ekfUncertainty: null,                  // v3.0 95% credible intervals & Fisher diagonal
  ekfRmseC: null,                        // v3.0 prequential 1-step temperature innovation RMSE (°C)
  ekfLastIdentifiedAt: null,             // Epoch ms of last EKF-MLE identification pass
  diurnalElecKw: null,                   // v3.4 24-hour median SMETS2 electricity profile (kW, gas_boiler homes only)
};

export const DEFAULT_CONFIG = {
  locale: {
    currency: "GBP",              // "GBP" | "EUR" | "USD" | "CAD" | "AUD" | "CHF" | "SEK" | "NOK" | "DKK" | "CUSTOM"
    currencySymbol: "",           // Optional custom major symbol override (blank = registry default)
    minorSymbol: "",              // Optional custom minor symbol override (blank = registry default)
    tempUnit: "C",                // "C" | "F" (UI/prose boundary only; physics & SQLite strictly °C)
  },
  location: {
    city: "London",
    postcode: "SW1A 1AA",
    latitude: 51.5014,
    longitude: -0.1419,
    timezone: "Europe/London",
  },
  flatProfile: {
    roomName: "Living Room",
    homeType: "flat",             // "flat" | "house" | "bungalow" | "studio"
    floor: 1,
    isTopFloor: false,
    floorAreaM2: 60,
    wallConstruction: "insulated", // "insulated" | "solid_brick" | "uninsulated_concrete"
    boilerFlowTempC: 58,          // Boiler CH flow temperature (°C)
    exposedWalls: ["West (long)", "North (narrow)"],
    // Base physics priors at 60°C reference flow (auto-scaled by boilerFlowTempC & refined from SQLite)
    heatUpRateCPerHour: 1.8,      // °C/hr baseline for 60m² at 60°C flow & ΔT=13°C
    coolDownRateCPerHour: 0.48,   // °C/hr passive cooling at ΔT=13°C
    windLossSensitivity: 0.14,    // Wind-infiltration sensitivity per 10 km/h of windward speed
    westSolarGainEnabled: true,   // Trim heating slightly ahead of strong direct facade sun
    westSolarThresholdWm2: 260,   // Vertical facade irradiance threshold (W/m²) for solar gain
    westSolarTrimC: 0.5,          // Max °C trim when strong sun hits exposed facade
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
    manualHoldMinutes: 120,       // Hold duration when user changes temp on wall sensor or vendor app
    holidayReturnAt: null,        // Optional ISO datetime for automatic Holiday return pre-heating
    modeUntil: null,              // Optional ISO datetime when non-auto activeMode auto-reverts to "auto"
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
    sleepLockEnabled: true,       // Protect against 3 AM iOS/Android Wi-Fi deep-sleep false Away
    sleepLockStart: "23:00",
    sleepLockEnd: "07:00",
    strictMacBinding: false,      // Keep false so iOS 18 rotating Private Wi-Fi MACs can still match mDNS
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
    arrivalWebhookSecret: "",     // Optional secret for POST /api/presence/arriving (X-Webhook-Secret header)
    arrivalHoldMinutes: 45,       // Pre-arrival warm-up window before falling back to Away
  },
  openWindow: {
    enabled: true,
    dropThresholdC: 0.6,          // Pure-temp trigger if temp drops >= 0.6°C within windowMinutes
    humidityDropTempC: 0.35,      // Sensor-fusion trigger: temp drop >= 0.35°C...
    humidityShiftPct: 2.5,        // ...paired with dew-point / humidity drop within windowMinutes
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
    heatingSource: "gas_boiler",  // "gas_boiler" | "heat_pump" | "electric_direct"
    tariffMode: "fixed",          // "fixed" | "octopus" | "octopus_agile" | "octopus_cosy" | "tou_static" | "ha_tariff_sensor"
    unitRatePence: 6.24,          // Primary heating fuel unit rate (minor currency units / kWh)
    standingChargePence: 31.6,    // Daily gas/fuel standing charge (minor currency units / day)
    boilerOutputKw: 5.5,          // Active warm-up modulated gas input (kW, auto-calibrated from meter)
    currencySymbol: "£",
    octopusRegion: "C",           // UK GSP region (C = London)
    octopusProduct: "SILVER-24-12-31",
    octopusAgileProduct: "",      // Optional override (blank = auto-discover / latest Agile)
    octopusCosyProduct: "",       // Optional override (blank = auto-discover / latest Cosy)
    haTariff: {
      entityId: "",               // Primary HA price sensor (Nord Pool, ENTSO-E, Tibber, Amber Electric, etc.)
      gasEntityId: "",            // Optional separate HA gas price sensor
      unitScale: "auto",          // "auto" | "major_per_kwh" | "minor_per_kwh"
      standingChargePence: null,  // Optional daily standing charge override (minor currency units / day)
    },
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
    learned: { ...DEFAULT_LEARNED_PHYSICS },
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
    gasUnitMultiplier: 1.0,       // Automatic baseUnit -> kWh conversion multiplier
    elecUnitMultiplier: 1.0,
    gasFirstPublishedTs: null,    // Per-fuel first published timestamp from Bright
    gasLastPublishedTs: null,     // Per-fuel last published timestamp from Bright
    elecFirstPublishedTs: null,
    elecLastPublishedTs: null,
    resourcesDiscoveredAt: null,  // Avoids re-fetching /virtualentity forever on single-fuel homes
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
      frostGuard: true,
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
  multiRoom: {
    // "independent" (tado° X receiver binds TRVs natively) | "aggregated" (coordinate primary relay from TRV demand)
    masterBoilerRelayMode: "independent",
  },
  control: {
    // v3.0 strategy seam: "priority_rules" | "empc_shadow" | "empc_active"
    strategy: "priority_rules",
    empcPreset: "balanced",       // "eco" (±0.6°C) | "balanced" (±0.2°C) | "comfort" (0.0°C floor)
    empcCarbonWeight: 0.15,       // Relative weight on grid carbon intensity [0..1]
    minOnMinutes: 6,
    minOffMinutes: 5,
  },
  comfort: {
    // Pillar 6: Opt-in Operative Temperature (T_op = 0.5*T_air + 0.5*T_env) radiant cold-wall compensation
    operativeBoostEnabled: false,
    operativeBoostMaxC: 0.5,      // Hard cap on radiant cold-wall setpoint boost (°C)
    vttSensitivityClass: "medium_resistant", // "sensitive" | "medium_resistant" | "resistant"
  },
  occupancy: {
    // Pillar 7: Passive weekday/weekend histogram learning + opt-in predictive pre-heating
    learningEnabled: true,
    predictivePreheatEnabled: false,
    minConfidence: 0.75,
    minHistoryDays: 14,
    autoCancelMinutes: 30,
  },
  bridges: {
    // Pillars 3 & 4: Opt-in local-only hardware & ecosystem bridges (zero external npm deps)
    mqtt: {
      enabled: false,
      host: "127.0.0.1",
      port: 1883,
      tlsEnabled: false,
      username: "",
      password: "",
      allowRemote: false,
    },
    boilerBus: {
      enabled: false,
      protocol: "ems_esp",          // "ems_esp" | "opentherm" | "ebusd" | "ha_heat_source" | "generic_json"
      transport: "http",            // "http" | "mqtt" | "ha"
      baseUrl: "",                  // e.g. "http://192.168.1.50"
      apiToken: "",
      mqttTelemetryTopic: "ems-esp/boiler_data",
      mqttCommandTopic: "ems-esp/boiler/selflowtemp",
      ebusdCircuit: "bai",          // ebusd circuit prefix (default "bai" for Vaillant / Saunier Duval / Glow-worm)
      ebusdTopicPrefix: "ebusd",    // ebusd MQTT root prefix ("ebusd" -> "ebusd/bai/#")
      haEntities: {
        flowTempEntity: "",
        returnTempEntity: "",
        modulationEntity: "",
        powerKwEntity: "",
        thermalKwEntity: "",
        heatingActiveEntity: "",
        dhwActiveEntity: "",
        pressureEntity: "",
        faultEntity: "",
        targetFlowEntity: "",
        exhaustTempEntity: "",
        pumpModEntity: "",
        heatStartsEntity: "",
      },
      fieldMap: {
        telemetryPath: "",
        commandPath: "",
        commandMethod: "POST",
        commandTemplate: "",
        commandKey: "",
        flowTempPath: "",
        returnTempPath: "",
        selFlowTempPath: "",
        exhaustTempPath: "",
        pumpModPath: "",
        modulationPath: "",
        burnerOnPath: "",
        heatingActivePath: "",
        dhwActivePath: "",
        pressurePath: "",
        faultCodePath: "",
        heatStartsPath: "",
        powerKwPath: "",
        thermalKwPath: "",
        nrgHeatKwhPath: "",
        nrgDhwKwhPath: "",
        gasMeterHeatKwhPath: "",
        gasMeterDhwKwhPath: "",
      },
      autoModulateFlow: false,
      minFlowC: 38,
      maxFlowC: 68,
      pollIntervalSec: 30,
      staleAfterSec: 120,
      allowRemote: false,
    },
    glowCad: {
      enabled: false,
      topicPrefix: "glow/CAD/SENSOR",
    },
    haEnergy: {
      enabled: false,
      gasEntityId: "",            // HA cumulative gas sensor (kWh / Wh / m³ / ft³)
      elecEntityId: "",           // HA cumulative electricity import sensor (kWh / Wh)
      elecPowerEntityId: "",      // Optional live electricity power sensor (W / kW)
      solarExportEntityId: "",    // Optional live solar export sensor (W / kW)
      gasUnit: "auto",            // "auto" | "kwh" | "wh" | "m3"
      elecUnit: "auto",           // "auto" | "kwh" | "wh"
      gasM3ToKwh: 11.1868,        // Configurable gas m³ -> kWh calorific conversion factor
    },
    genericMqttMeter: {
      enabled: false,
      gasTopic: "",               // e.g. "dsmr/reading/gas_delivered"
      elecTopic: "",              // e.g. "shellies/em/0/total"
      exportTopic: "",            // Optional live solar export topic
      gasValuePath: "",           // Optional safe dot-path inside JSON payload
      gasUnit: "kwh",             // "kwh" | "wh" | "m3"
      gasCounterMode: "cumulative", // "cumulative" | "day" | "delta"
      gasM3ToKwh: 11.1868,        // Configurable gas m³ -> kWh calorific conversion factor
      elecValuePath: "",          // Optional safe dot-path inside JSON payload
      elecPowerPath: "",          // Optional live power dot-path
      elecPowerUnit: "w",         // "w" | "kw"
      elecUnit: "kwh",            // "kwh" | "wh"
      elecCounterMode: "cumulative", // "cumulative" | "day" | "delta"
      exportValuePath: "",        // Optional export dot-path
      exportUnit: "w",            // "w" | "kw"
    },
    octopus: {
      enabled: false,
      accountNumber: "",
      apiKey: "",
    },
    solarPv: {
      enabled: false,
      exportTopic: "",
      minExportWatts: 1200,
      maxBoostC: 1.5,
      maxIndoorC: 23.0,
    },
    ha: {
      enabled: false,
      baseUrl: "",                  // Auto-uses SUPERVISOR_TOKEN when running as HA Add-on
      token: "",
      pollIntervalSec: 15,
      windowContactEntities: [],
      personEntities: [],
      externalSensorEntities: [],
      allowRemote: false,
    },
  },
  gridOpt: {
    enabled: false,               // Optional thermal-mass shifting for heat pumps / Agile / low-carbon grid
    provider: "auto",             // "auto" | "uk_neso" | "ha_carbon_sensor"
    haCarbonEntity: "",           // Optional HA gCO2/kWh entity (e.g. sensor.electricity_maps_co2_intensity)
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
  thermostat: {
    driver: "matter",              // "matter" | "ha_climate" | "mqtt_climate" | "hybrid" | "simulated"
    bindings: [],                  // Stable integer nodeId bindings for external / hybrid thermostats & sensors
    defaultControlStyle: "relay_tpi", // "relay_tpi" | "relay_hysteresis" | "modulating"
    defaultDeadbandC: 0.3,         // Default deadband (°C) for relay_hysteresis thermostats
  },
  matter: {
    wsUrl: process.env.MATTER_WS_URL || "ws://127.0.0.1:5580/ws",
    nodeId: Number(process.env.MATTER_NODE_ID || 1),
  },
  // Per-room overrides keyed by thermostat nodeId string: { "1": { name: "Living Room", offsetC: 0 } }
  rooms: {},
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const OBJECT_SECTIONS = new Set([
  "locale", "location", "flatProfile", "temperatures", "mode", "schedules",
  "presence", "openWindow", "watchdog", "energy", "smartMeter",
  "notifications", "sensorControl", "multiRoom", "control", "comfort",
  "occupancy", "bridges", "gridOpt", "maintenance", "thermostat", "matter", "rooms",
]);

const ALLOWED_CURRENCIES = new Set(SUPPORTED_CURRENCIES);
const HA_TARIFF_UNIT_SCALES = new Set(["auto", "major_per_kwh", "minor_per_kwh"]);
const GRID_CARBON_PROVIDERS = new Set(["auto", "uk_neso", "ha_carbon_sensor"]);
const HA_ENERGY_GAS_UNITS = new Set(["auto", "kwh", "wh", "m3", "ft3", "ccf", "therm", "mj", "gj"]);
const HA_ENERGY_ELEC_UNITS = new Set(["auto", "kwh", "wh", "mwh"]);
const MQTT_METER_GAS_UNITS = new Set(["kwh", "wh", "m3", "ft3", "ccf", "therm", "mj", "gj"]);
const MQTT_METER_ELEC_UNITS = new Set(["kwh", "wh", "mwh"]);
const MQTT_METER_COUNTER_MODES = new Set(["cumulative", "day", "delta"]);
const MQTT_METER_POWER_UNITS = new Set(["w", "kw"]);

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const HA_ENTITY_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/i;
const THERMOSTAT_DRIVERS = new Set(["matter", "ha_climate", "mqtt_climate", "hybrid", "simulated"]);
const BINDING_DRIVERS = new Set(["matter", "ha_climate", "mqtt_climate", "simulated"]);
const CONTROL_STYLES = new Set(["relay_tpi", "relay_hysteresis", "modulating"]);
const OVERRIDE_MODES = new Set(["manual_hold", "enforce"]);
const MQTT_PRESETS = new Set(["zigbee2mqtt_trv", "esphome_climate", "shelly_trv", "generic_json"]);
const ALLOWED_FIELDMAP_KEYS = new Set([
  "tempPath", "targetPath", "modePath", "actionPath", "humidityPath",
  "batteryPath", "unitPath", "commandTargetKey", "commandModeKey", "commandFormat",
]);
const BOILER_BUS_PROTOCOLS = new Set(["ems_esp", "opentherm", "ebusd", "ha_heat_source", "generic_json"]);
const BOILER_BUS_TRANSPORTS = new Set(["http", "mqtt", "ha"]);
const ALLOWED_BOILER_HA_ENTITY_KEYS = new Set([
  "flowTempEntity", "returnTempEntity", "modulationEntity", "powerKwEntity",
  "thermalKwEntity", "heatingActiveEntity", "dhwActiveEntity", "pressureEntity",
  "faultEntity", "targetFlowEntity", "exhaustTempEntity", "pumpModEntity", "heatStartsEntity",
]);
const ALLOWED_BOILER_TARGET_FLOW_DOMAINS = new Set(["number", "input_number", "climate"]);
const ALLOWED_BOILER_FIELDMAP_PATH_KEYS = new Set([
  "flowTempPath", "returnTempPath", "selFlowTempPath", "exhaustTempPath",
  "pumpModPath", "modulationPath", "burnerOnPath", "heatingActivePath",
  "dhwActivePath", "pressurePath", "faultCodePath", "heatStartsPath",
  "powerKwPath", "thermalKwPath", "nrgHeatKwhPath", "nrgDhwKwhPath",
  "gasMeterHeatKwhPath", "gasMeterDhwKwhPath", "commandKey",
]);
const ALLOWED_BOILER_FIELDMAP_HTTP_KEYS = new Set(["telemetryPath", "commandPath"]);

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export function cloneClean(val) {
  if (Array.isArray(val)) return val.map((item) => cloneClean(item));
  if (!isPlainObject(val)) return val;
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = cloneClean(v);
  }
  return out;
}

export function isValidTimeZone(tz) {
  if (typeof tz !== "string" || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function isHhMm(v) {
  return HHMM_RE.test(String(v || "").trim());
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
  if (v === null || v === undefined || v === "" || typeof v === "boolean") {
    throw new Error(`Invalid config: ${label} must be a finite number`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid config: ${label} must be a finite number`);
  return Math.max(min, Math.min(max, n));
}

function validateHhMm(v, label) {
  const s = String(v || "").trim();
  if (!HHMM_RE.test(s)) throw new Error(`Invalid config: ${label} must be HH:MM`);
  return s;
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
  if (isPlainObject(clean.matter)) {
    if (!allowWsUrl) delete clean.matter.wsUrl;
    if ("nodeId" in clean.matter) {
      clean.matter.nodeId = Math.round(clampFinite(clean.matter.nodeId, 1, 65535, "matter.nodeId"));
    }
  }

  if (isPlainObject(clean.thermostat)) {
    const th = clean.thermostat;
    if ("driver" in th) {
      const drv = String(th.driver || "matter").trim().toLowerCase();
      if (!THERMOSTAT_DRIVERS.has(drv)) {
        throw new Error("Invalid config: thermostat.driver must be matter, ha_climate, mqtt_climate, hybrid, or simulated");
      }
      th.driver = drv;
    }
    if ("defaultControlStyle" in th) {
      const cs = String(th.defaultControlStyle || "relay_tpi").trim().toLowerCase();
      if (!CONTROL_STYLES.has(cs)) {
        throw new Error("Invalid config: thermostat.defaultControlStyle must be relay_tpi, relay_hysteresis, or modulating");
      }
      th.defaultControlStyle = cs;
    }
    if ("defaultDeadbandC" in th) {
      th.defaultDeadbandC = Number(clampFinite(th.defaultDeadbandC, 0.1, 2.0, "thermostat.defaultDeadbandC").toFixed(2));
    }
    if ("primaryNodeId" in th) {
      th.primaryNodeId = th.primaryNodeId === null || th.primaryNodeId === ""
        ? null
        : Math.round(clampFinite(th.primaryNodeId, 1, 65535, "thermostat.primaryNodeId"));
    }
    if ("bindings" in th) {
      if (!Array.isArray(th.bindings)) {
        throw new Error("Invalid config: thermostat.bindings must be an array");
      }
      const seenNodeIds = new Set();
      const seenExt = new Set();
      th.bindings = th.bindings.slice(0, 64).map((raw, idx) => {
        if (!isPlainObject(raw)) {
          throw new Error(`Invalid config: thermostat.bindings[${idx}] must be an object`);
        }
        const nodeId = Math.round(clampFinite(raw.nodeId, 1, 65535, `thermostat.bindings[${idx}].nodeId`));
        if (seenNodeIds.has(nodeId)) {
          throw new Error(`Invalid config: duplicate thermostat binding nodeId ${nodeId}`);
        }
        seenNodeIds.add(nodeId);

        const bDriver = String(raw.driver || "").trim().toLowerCase();
        if (!BINDING_DRIVERS.has(bDriver)) {
          throw new Error(`Invalid config: thermostat.bindings[${idx}].driver must be matter, ha_climate, mqtt_climate, or simulated`);
        }
        const rawExternalId = String(raw.externalId || "").trim().slice(0, 160);
        if (!rawExternalId || /[\r\n\0]/.test(rawExternalId)) {
          throw new Error(`Invalid config: thermostat.bindings[${idx}].externalId is required`);
        }
        if (bDriver === "ha_climate" && !HA_ENTITY_RE.test(rawExternalId)) {
          throw new Error(`Invalid config: thermostat.bindings[${idx}].externalId must be a valid HA entity_id (domain.object_id)`);
        }
        if (bDriver === "mqtt_climate" && /[+#]/.test(rawExternalId)) {
          throw new Error(`Invalid config: thermostat.bindings[${idx}].externalId must not contain MQTT wildcards (+ or #)`);
        }
        const externalId = bDriver === "ha_climate" ? rawExternalId.toLowerCase() : rawExternalId;
        const extKey = `${bDriver}:${externalId.toLowerCase()}`;
        if (seenExt.has(extKey)) {
          throw new Error(`Invalid config: duplicate thermostat binding "${externalId}" for driver "${bDriver}"`);
        }
        seenExt.add(extKey);

        const role = raw.role == null || raw.role === "" ? "thermostat" : String(raw.role).trim().toLowerCase();
        if (role !== "thermostat" && role !== "sensor") {
          throw new Error(`Invalid config: thermostat.bindings[${idx}].role must be thermostat or sensor`);
        }
        const name = String(raw.name || externalId).trim().slice(0, 64) || `Room ${nodeId}`;
        const out = {
          nodeId,
          driver: bDriver,
          externalId,
          name,
          role,
        };

        if (raw.controlStyle != null && raw.controlStyle !== "") {
          const cs = String(raw.controlStyle).trim().toLowerCase();
          if (!CONTROL_STYLES.has(cs)) {
            throw new Error(`Invalid config: thermostat.bindings[${idx}].controlStyle must be relay_tpi, relay_hysteresis, or modulating`);
          }
          out.controlStyle = cs;
        }
        if (raw.deadbandC != null && raw.deadbandC !== "") {
          out.deadbandC = Number(clampFinite(raw.deadbandC, 0.1, 2.0, `thermostat.bindings[${idx}].deadbandC`).toFixed(2));
        }
        if (raw.setpointStepC != null && raw.setpointStepC !== "") {
          const st = Number(raw.setpointStepC);
          if (![0.1, 0.5, 1].includes(st)) {
            throw new Error(`Invalid config: thermostat.bindings[${idx}].setpointStepC must be 0.1, 0.5, or 1.0`);
          }
          out.setpointStepC = st;
        }
        const ovMode = raw.externalOverrideMode == null || raw.externalOverrideMode === ""
          ? "manual_hold"
          : String(raw.externalOverrideMode).trim().toLowerCase();
        if (!OVERRIDE_MODES.has(ovMode)) {
          throw new Error(`Invalid config: thermostat.bindings[${idx}].externalOverrideMode must be manual_hold or enforce`);
        }
        out.externalOverrideMode = ovMode;

        if (raw.temperatureUnit != null && raw.temperatureUnit !== "") {
          const tu = String(raw.temperatureUnit).trim().toUpperCase();
          if (tu !== "C" && tu !== "F") {
            throw new Error(`Invalid config: thermostat.bindings[${idx}].temperatureUnit must be C or F`);
          }
          out.temperatureUnit = tu;
        }

        if (bDriver === "ha_climate") {
          for (const entKey of ["humidityEntity", "temperatureEntity"]) {
            if (raw[entKey] != null && String(raw[entKey]).trim() !== "") {
              const ent = String(raw[entKey]).trim().toLowerCase().slice(0, 128);
              if (!HA_ENTITY_RE.test(ent)) {
                throw new Error(`Invalid config: thermostat.bindings[${idx}].${entKey} must be a valid HA entity_id`);
              }
              out[entKey] = ent;
            }
          }
        }

        if (bDriver === "mqtt_climate") {
          const preset = raw.preset == null || raw.preset === "" ? "zigbee2mqtt_trv" : String(raw.preset).trim().toLowerCase();
          if (!MQTT_PRESETS.has(preset)) {
            throw new Error(`Invalid config: thermostat.bindings[${idx}].preset must be zigbee2mqtt_trv, esphome_climate, shelly_trv, or generic_json`);
          }
          out.preset = preset;
          for (const tKey of ["baseTopic", "stateTopic", "commandTopic", "modeCommandTopic", "humidityTopic", "availabilityTopic"]) {
            if (raw[tKey] != null && String(raw[tKey]).trim() !== "") {
              const topic = String(raw[tKey]).trim().slice(0, 160);
              if (/[\r\n\0+#]/.test(topic)) {
                throw new Error(`Invalid config: thermostat.bindings[${idx}].${tKey} contains invalid characters or MQTT wildcards`);
              }
              out[tKey] = topic;
            }
          }
          if (raw.fieldMap != null) {
            if (!isPlainObject(raw.fieldMap)) {
              throw new Error(`Invalid config: thermostat.bindings[${idx}].fieldMap must be an object`);
            }
            const cleanFm = {};
            for (const [fk, fv] of Object.entries(raw.fieldMap)) {
              if (!ALLOWED_FIELDMAP_KEYS.has(fk) || fv == null || String(fv).trim() === "") continue;
              const s = String(fv).trim().slice(0, 128);
              if (fk === "commandFormat") {
                if (s !== "json" && s !== "scalar") {
                  throw new Error(`Invalid config: thermostat.bindings[${idx}].fieldMap.commandFormat must be json or scalar`);
                }
                cleanFm[fk] = s;
              } else {
                const segs = s.split(".");
                if (segs.some((seg) => !seg || FORBIDDEN_KEYS.has(seg) || !/^[a-zA-Z0-9_-]+$/.test(seg))) {
                  throw new Error(`Invalid config: thermostat.bindings[${idx}].fieldMap.${fk} contains unsafe path segment`);
                }
                cleanFm[fk] = s;
              }
            }
            if (Object.keys(cleanFm).length > 0) out.fieldMap = cleanFm;
          }
        }

        return out;
      });
    }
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

  if (isPlainObject(clean.locale)) {
    const lc = clean.locale;
    if ("currency" in lc) {
      const code = String(lc.currency || "GBP").trim().toUpperCase();
      if (!ALLOWED_CURRENCIES.has(code)) {
        throw new Error(`Invalid config: locale.currency must be one of ${SUPPORTED_CURRENCIES.join(", ")}`);
      }
      lc.currency = code;
    }
    if ("currencySymbol" in lc) {
      const sym = String(lc.currencySymbol || "").trim().slice(0, 6);
      if (/[\r\n\0<>]/.test(sym)) {
        throw new Error("Invalid config: locale.currencySymbol contains invalid characters");
      }
      lc.currencySymbol = sym;
    }
    if ("minorSymbol" in lc) {
      const minor = String(lc.minorSymbol || "").trim().slice(0, 8);
      if (/[\r\n\0<>]/.test(minor)) {
        throw new Error("Invalid config: locale.minorSymbol contains invalid characters");
      }
      lc.minorSymbol = minor;
    }
    if ("tempUnit" in lc) {
      const tu = String(lc.tempUnit || "C").trim().toUpperCase();
      if (tu !== "C" && tu !== "F") {
        throw new Error("Invalid config: locale.tempUnit must be C or F");
      }
      lc.tempUnit = tu;
    }
  }

  if (isPlainObject(clean.location)) {
    const loc = clean.location;
    if ("city" in loc) loc.city = String(loc.city || "").trim().slice(0, 80);
    if ("postcode" in loc) loc.postcode = String(loc.postcode || "").trim().slice(0, 24);
    if ("latitude" in loc) loc.latitude = clampFinite(loc.latitude, -90, 90, "location.latitude");
    if ("longitude" in loc) loc.longitude = clampFinite(loc.longitude, -180, 180, "location.longitude");
    if ("timezone" in loc) {
      const tz = String(loc.timezone || "").trim();
      if (!isValidTimeZone(tz)) {
        throw new Error(`Invalid config: location.timezone "${tz}" is not a valid IANA timezone`);
      }
      loc.timezone = tz;
    }
  }

  if (isPlainObject(clean.presence)) {
    const p = clean.presence;
    if ("enabled" in p) p.enabled = Boolean(p.enabled);
    if ("awayGraceMinutes" in p) {
      p.awayGraceMinutes = Math.round(clampFinite(p.awayGraceMinutes, 1, 180, "presence.awayGraceMinutes"));
    }
    if ("pollIntervalSeconds" in p) {
      p.pollIntervalSeconds = Math.round(clampFinite(p.pollIntervalSeconds, 10, 300, "presence.pollIntervalSeconds"));
    }
    if ("arrivalHoldMinutes" in p) {
      p.arrivalHoldMinutes = Math.round(clampFinite(p.arrivalHoldMinutes, 5, 240, "presence.arrivalHoldMinutes"));
    }
    if ("forceState" in p) {
      if (p.forceState !== null && !["home", "away"].includes(p.forceState)) {
        throw new Error("Invalid config: presence.forceState must be null, home, or away");
      }
    }
    if ("arrivalWebhookSecret" in p) {
      p.arrivalWebhookSecret = String(p.arrivalWebhookSecret || "").trim().slice(0, 128);
    }
    if ("sleepLockEnabled" in p) p.sleepLockEnabled = Boolean(p.sleepLockEnabled);
    if ("sleepLockStart" in p) p.sleepLockStart = validateHhMm(p.sleepLockStart, "presence.sleepLockStart");
    if ("sleepLockEnd" in p) p.sleepLockEnd = validateHhMm(p.sleepLockEnd, "presence.sleepLockEnd");
    if ("strictMacBinding" in p) p.strictMacBinding = Boolean(p.strictMacBinding);
    if ("devices" in p) {
      if (!Array.isArray(p.devices)) {
        throw new Error("Invalid config: presence.devices must be an array");
      }
      p.devices = p.devices.slice(0, 32).map((d, idx) => {
        if (!isPlainObject(d)) {
          throw new Error(`Invalid config: presence.devices[${idx}] must be an object`);
        }
        const ip = String(d.ip || "").trim();
        if (ip && !isRfc1918Ipv4(ip)) {
          throw new Error(`Invalid config: presence.devices[${idx}].ip must be a private LAN IPv4 address`);
        }
        const mac = String(d.mac || "").trim().toLowerCase().slice(0, 24);
        if (mac && !MAC_RE.test(mac)) {
          throw new Error(`Invalid config: presence.devices[${idx}].mac must be XX:XX:XX:XX:XX:XX`);
        }
        return {
          ...d,
          id: String(d.id || `phone-${idx + 1}`).slice(0, 48),
          name: String(d.name || `Phone ${idx + 1}`).slice(0, 64),
          ip,
          mac,
          mdnsMatch: String(d.mdnsMatch || "").trim().slice(0, 64),
          enabled: Boolean(d.enabled !== false),
        };
      });
    }
  }

  // Compute effective frost floor first so temperatures and schedules honor it consistently
  const baseFrost = Math.max(5, Math.min(12, Number(currentConfig?.temperatures?.frostMinC ?? 8) || 8));
  let effectiveFrostMinC = baseFrost;

  if (isPlainObject(clean.temperatures)) {
    const t = clean.temperatures;
    effectiveFrostMinC = "frostMinC" in t
      ? clampFinite(t.frostMinC, 5, 12, "temperatures.frostMinC")
      : baseFrost;
    t.frostMinC = effectiveFrostMinC;
    for (const k of ["awayC", "holidayC", "ecoC", "dayC", "nightC"]) {
      if (k in t) {
        t[k] = clampFinite(t[k], effectiveFrostMinC, 28, `temperatures.${k}`);
      } else if ("frostMinC" in t && currentConfig?.temperatures?.[k] != null) {
        const curVal = Number(currentConfig.temperatures[k]);
        if (Number.isFinite(curVal) && curVal < effectiveFrostMinC) {
          t[k] = effectiveFrostMinC;
        }
      }
    }
  }

  if (isPlainObject(clean.mode)) {
    const m = clean.mode;
    if ("activeMode" in m) {
      if (!["auto", "eco", "holiday", "off"].includes(m.activeMode)) {
        throw new Error("Invalid config: mode.activeMode must be auto, eco, holiday, or off");
      }
    }
    if ("wfhToday" in m) m.wfhToday = Boolean(m.wfhToday);
    if ("wfhDate" in m) {
      if (m.wfhDate !== null && !DATE_RE.test(String(m.wfhDate))) {
        throw new Error("Invalid config: mode.wfhDate must be null or YYYY-MM-DD");
      }
    }
    if (m.wfhToday === true && !m.wfhDate && !currentConfig?.mode?.wfhDate) {
      m.wfhDate = new Date().toISOString().slice(0, 10);
    }
    if ("manualHoldMinutes" in m) {
      m.manualHoldMinutes = Math.round(clampFinite(m.manualHoldMinutes, 5, 1440, "mode.manualHoldMinutes"));
    }
    if ("tomorrowSchedule" in m) {
      const ts = m.tomorrowSchedule;
      if (ts !== null && !["weekday", "weekend", "wfh"].includes(ts)) {
        throw new Error("Invalid config: mode.tomorrowSchedule must be null, weekday, weekend, or wfh");
      }
    }
    if ("tomorrowDate" in m) {
      const td = m.tomorrowDate;
      if (td !== null && !DATE_RE.test(String(td))) {
        throw new Error("Invalid config: mode.tomorrowDate must be null or YYYY-MM-DD");
      }
    }
    if ("holidayReturnAt" in m) {
      if (m.holidayReturnAt !== null && m.holidayReturnAt !== "") {
        const s = String(m.holidayReturnAt).trim();
        if (!Number.isFinite(Date.parse(s))) {
          throw new Error("Invalid config: mode.holidayReturnAt must be null or a valid ISO datetime");
        }
        m.holidayReturnAt = s;
      } else {
        m.holidayReturnAt = null;
      }
    }
    if ("modeUntil" in m) {
      if (m.modeUntil !== null && m.modeUntil !== "") {
        const s = String(m.modeUntil).trim();
        if (!Number.isFinite(Date.parse(s))) {
          throw new Error("Invalid config: mode.modeUntil must be null or a valid ISO datetime");
        }
        m.modeUntil = s;
      } else {
        m.modeUntil = null;
      }
    }
    if (m.modeUntil && m.holidayReturnAt) {
      throw new Error("Invalid config: mode.modeUntil and mode.holidayReturnAt cannot both be set");
    }
    const nextActiveMode = "activeMode" in m ? m.activeMode : currentConfig?.mode?.activeMode;
    if (nextActiveMode === "auto") {
      if (m.modeUntil || currentConfig?.mode?.modeUntil) m.modeUntil = null;
      if (m.holidayReturnAt || currentConfig?.mode?.holidayReturnAt) m.holidayReturnAt = null;
    } else if ("activeMode" in m && m.activeMode !== currentConfig?.mode?.activeMode) {
      if (!("modeUntil" in m) && currentConfig?.mode?.modeUntil) m.modeUntil = null;
      if (m.activeMode !== "holiday" && !("holidayReturnAt" in m) && currentConfig?.mode?.holidayReturnAt) {
        m.holidayReturnAt = null;
      }
    }
    if (m.holidayReturnAt && !("modeUntil" in m) && currentConfig?.mode?.modeUntil) {
      m.modeUntil = null;
    }
    if (m.modeUntil && !("holidayReturnAt" in m) && currentConfig?.mode?.holidayReturnAt) {
      m.holidayReturnAt = null;
    }
  }

  if (isPlainObject(clean.flatProfile)) {
    const fp = clean.flatProfile;
    if ("boilerFlowTempC" in fp) {
      fp.boilerFlowTempC = clampFinite(fp.boilerFlowTempC, 30, 80, "flatProfile.boilerFlowTempC");
    }
    if ("floor" in fp) {
      fp.floor = Math.round(clampFinite(fp.floor, 0, 80, "flatProfile.floor"));
    }
    if ("isTopFloor" in fp) fp.isTopFloor = Boolean(fp.isTopFloor);
    if ("floorAreaM2" in fp) {
      fp.floorAreaM2 = clampFinite(fp.floorAreaM2, 15, 500, "flatProfile.floorAreaM2");
    }
    if ("homeType" in fp) {
      const ht = String(fp.homeType || "flat").trim();
      if (!["flat", "house", "bungalow", "studio"].includes(ht)) {
        throw new Error("Invalid config: flatProfile.homeType must be flat, house, bungalow, or studio");
      }
      fp.homeType = ht;
    }
    if ("wallConstruction" in fp) {
      const wc = String(fp.wallConstruction || "insulated").trim();
      if (!(wc in WALL_CONSTRUCTION_PRESETS)) {
        throw new Error("Invalid config: flatProfile.wallConstruction must be insulated, solid_brick, or uninsulated_concrete");
      }
      fp.wallConstruction = wc;
    }
    if ("exposedWalls" in fp) {
      if (!Array.isArray(fp.exposedWalls)) {
        throw new Error("Invalid config: flatProfile.exposedWalls must be an array");
      }
      fp.exposedWalls = fp.exposedWalls
        .slice(0, 8)
        .map((w) => String(w || "").trim().slice(0, 48))
        .filter(Boolean);
    }
    if ("heatUpRateCPerHour" in fp) {
      fp.heatUpRateCPerHour = clampFinite(fp.heatUpRateCPerHour, 0.2, 6.0, "flatProfile.heatUpRateCPerHour");
    }
    if ("coolDownRateCPerHour" in fp) {
      fp.coolDownRateCPerHour = clampFinite(fp.coolDownRateCPerHour, 0.05, 3.0, "flatProfile.coolDownRateCPerHour");
    }
    if ("windLossSensitivity" in fp) {
      fp.windLossSensitivity = clampFinite(fp.windLossSensitivity, 0.01, 0.5, "flatProfile.windLossSensitivity");
    }
    if ("westSolarGainEnabled" in fp) fp.westSolarGainEnabled = Boolean(fp.westSolarGainEnabled);
    if ("westSolarThresholdWm2" in fp) {
      fp.westSolarThresholdWm2 = Math.round(clampFinite(fp.westSolarThresholdWm2, 50, 1200, "flatProfile.westSolarThresholdWm2"));
    }
    if ("westSolarTrimC" in fp) {
      fp.westSolarTrimC = clampFinite(fp.westSolarTrimC, 0, 3.0, "flatProfile.westSolarTrimC");
    }
    if ("weatherCompEnabled" in fp) fp.weatherCompEnabled = Boolean(fp.weatherCompEnabled);
    if ("maxPreheatMinutes" in fp) {
      fp.maxPreheatMinutes = Math.round(clampFinite(fp.maxPreheatMinutes, 15, 240, "flatProfile.maxPreheatMinutes"));
    }
    if ("optimalStopEnabled" in fp) fp.optimalStopEnabled = Boolean(fp.optimalStopEnabled);
    if ("maxOptimalStopMinutes" in fp) {
      fp.maxOptimalStopMinutes = Math.round(clampFinite(fp.maxOptimalStopMinutes, 5, 90, "flatProfile.maxOptimalStopMinutes"));
    }
    if ("antiOvershootEnabled" in fp) fp.antiOvershootEnabled = Boolean(fp.antiOvershootEnabled);
    if ("coastMarginC" in fp) {
      fp.coastMarginC = clampFinite(fp.coastMarginC, 0, 1.5, "flatProfile.coastMarginC");
    }
    if ("roomName" in fp) {
      fp.roomName = String(fp.roomName || "Living Room").trim().slice(0, 64);
    }
  }

  if (isPlainObject(clean.openWindow)) {
    const ow = clean.openWindow;
    if ("enabled" in ow) ow.enabled = Boolean(ow.enabled);
    if ("dropThresholdC" in ow) ow.dropThresholdC = clampFinite(ow.dropThresholdC, 0.2, 3.0, "openWindow.dropThresholdC");
    if ("humidityDropTempC" in ow) ow.humidityDropTempC = clampFinite(ow.humidityDropTempC, 0.15, 2.0, "openWindow.humidityDropTempC");
    if ("humidityShiftPct" in ow) ow.humidityShiftPct = clampFinite(ow.humidityShiftPct, 0.5, 20, "openWindow.humidityShiftPct");
    if ("windowMinutes" in ow) ow.windowMinutes = Math.round(clampFinite(ow.windowMinutes, 2, 30, "openWindow.windowMinutes"));
    if ("pauseMinutes" in ow) ow.pauseMinutes = Math.round(clampFinite(ow.pauseMinutes, 5, 120, "openWindow.pauseMinutes"));
    if ("minResumeRiseC" in ow) ow.minResumeRiseC = clampFinite(ow.minResumeRiseC, 0.05, 1.5, "openWindow.minResumeRiseC");
  }

  if (isPlainObject(clean.watchdog)) {
    const wd = clean.watchdog;
    if ("enabled" in wd) wd.enabled = Boolean(wd.enabled);
    if ("heatingCheckMinutes" in wd) wd.heatingCheckMinutes = Math.round(clampFinite(wd.heatingCheckMinutes, 10, 240, "watchdog.heatingCheckMinutes"));
    if ("minExpectedRiseC" in wd) wd.minExpectedRiseC = clampFinite(wd.minExpectedRiseC, 0.05, 2.0, "watchdog.minExpectedRiseC");
    if ("offlineAlertMinutes" in wd) wd.offlineAlertMinutes = Math.round(clampFinite(wd.offlineAlertMinutes, 5, 240, "watchdog.offlineAlertMinutes"));
  }

  if (isPlainObject(clean.energy)) {
    const e = clean.energy;
    if ("heatingSource" in e) {
      const hs = String(e.heatingSource || "gas_boiler").trim();
      if (!["gas_boiler", "heat_pump", "electric_direct"].includes(hs)) {
        throw new Error("Invalid config: energy.heatingSource must be gas_boiler, heat_pump, or electric_direct");
      }
      e.heatingSource = hs;
    }
    if ("tariffMode" in e) {
      const tm = String(e.tariffMode || "fixed").trim();
      if (!["fixed", "octopus", "octopus_agile", "octopus_cosy", "tou_static", "ha_tariff_sensor"].includes(tm)) {
        throw new Error("Invalid config: energy.tariffMode must be fixed, octopus, octopus_agile, octopus_cosy, tou_static, or ha_tariff_sensor");
      }
      e.tariffMode = tm;
    }
    if ("haTariff" in e) {
      if (!isPlainObject(e.haTariff)) {
        throw new Error('Invalid config: "energy.haTariff" must be an object');
      }
      const ht = e.haTariff;
      for (const ek of ["entityId", "gasEntityId"]) {
        if (ek in ht) {
          const raw = String(ht[ek] || "").trim().toLowerCase().slice(0, 128);
          if (raw && !HA_ENTITY_RE.test(raw)) {
            throw new Error(`Invalid config: energy.haTariff.${ek} must be a valid HA entity_id (domain.object_id)`);
          }
          ht[ek] = raw;
        }
      }
      if ("unitScale" in ht) {
        const sc = String(ht.unitScale || "auto").trim().toLowerCase();
        if (!HA_TARIFF_UNIT_SCALES.has(sc)) {
          throw new Error("Invalid config: energy.haTariff.unitScale must be auto, major_per_kwh, or minor_per_kwh");
        }
        ht.unitScale = sc;
      }
      if ("standingChargePence" in ht) {
        ht.standingChargePence = ht.standingChargePence === null || ht.standingChargePence === ""
          ? null
          : clampFinite(ht.standingChargePence, 0, 5000, "energy.haTariff.standingChargePence");
      }
    }
    if ("unitRatePence" in e) e.unitRatePence = clampFinite(e.unitRatePence, 0, 200, "energy.unitRatePence");
    if ("standingChargePence" in e) e.standingChargePence = clampFinite(e.standingChargePence, 0, 300, "energy.standingChargePence");
    if ("boilerOutputKw" in e) e.boilerOutputKw = clampFinite(e.boilerOutputKw, 1.5, 35, "energy.boilerOutputKw");
    if ("currencySymbol" in e) {
      const sym = String(e.currencySymbol || "£").trim().slice(0, 4);
      e.currencySymbol = sym || "£";
    }
    if ("octopusRegion" in e) {
      const reg = String(e.octopusRegion || "C").trim().toUpperCase();
      if (!/^[A-P]$/.test(reg)) {
        throw new Error("Invalid config: energy.octopusRegion must be a UK GSP region letter A-P");
      }
      e.octopusRegion = reg;
    }
    for (const pk of ["octopusProduct", "octopusAgileProduct", "octopusCosyProduct"]) {
      if (pk in e) e[pk] = String(e[pk] || "").trim().slice(0, 64);
    }

    if ("boiler" in e) {
      if (!isPlainObject(e.boiler)) {
        throw new Error('Invalid config: "energy.boiler" must be an object');
      }
      const b = e.boiler;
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
        // Scale ceiling smoothly up to 1500 W/K so large 500 m² homes never fail validation
        const area = clean.flatProfile?.floorAreaM2 ?? currentConfig?.flatProfile?.floorAreaM2 ?? 60;
        const maxHtc = Math.max(600, Math.min(2000, Math.round(area * 4.5)));
        b.calibratedHtcWPerK = b.calibratedHtcWPerK === null || b.calibratedHtcWPerK === ""
          ? null
          : Math.round(clampFinite(b.calibratedHtcWPerK, 20, maxHtc, "energy.boiler.calibratedHtcWPerK"));
      }
    }

    if ("learned" in e) {
      if (!isPlainObject(e.learned)) {
        throw new Error('Invalid config: "energy.learned" must be an object');
      }
      const l = e.learned;
      const nullableClamp = (key, min, max, decimals = 2) => {
        if (!(key in l)) return;
        l[key] = l[key] === null || l[key] === ""
          ? null
          : Number(clampFinite(l[key], min, max, `energy.learned.${key}`).toFixed(decimals));
      };
      if ("physicsModelVersion" in l) {
        l.physicsModelVersion = Math.round(clampFinite(l.physicsModelVersion, 1, 100, "energy.learned.physicsModelVersion"));
      }
      nullableClamp("rampMultiplier", 1.05, 1.85, 2);
      nullableClamp("tpiBandwidthC", 0.6, 1.85, 2);
      nullableClamp("nonHeatingWeekdayKwhPerDay", 0, 25, 2);
      nullableClamp("nonHeatingWeekendKwhPerDay", 0, 25, 2);
      nullableClamp("nonHeatingKwhPerDay", 0, 25, 2);
      nullableClamp("standbyTrickleKwhPerDay", 0, 5, 2);
      nullableClamp("windSensitivity", 0.02, 0.35, 3);
      nullableClamp("accuracyPct", 0, 100, 1);
      nullableClamp("outOfSampleAccuracyPct", 0, 100, 1);
      nullableClamp("maeKwhPerSlot", 0, 10, 3);
      nullableClamp("maeKwhPerHour", 0, 20, 3);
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
      for (const tsKey of ["lastCalibratedAt", "calibrationWatermarkTs", "lastCooldownCalibratedAt", "ekfLastIdentifiedAt"]) {
        if (tsKey in l) {
          l[tsKey] = l[tsKey] === null || l[tsKey] === ""
            ? null
            : Math.round(clampFinite(l[tsKey], 0, 8.64e15, `energy.learned.${tsKey}`));
        }
      }
      if ("ekfRmseC" in l) {
        l.ekfRmseC = l.ekfRmseC === null || l.ekfRmseC === "" ? null : clampFinite(l.ekfRmseC, 0, 10, "energy.learned.ekfRmseC");
      }
      nullableClamp("ekfHtcWPerK", 20, 2000, 1);
      if ("ekfParams" in l && l.ekfParams !== null && !isPlainObject(l.ekfParams)) {
        throw new Error("Invalid config: energy.learned.ekfParams must be an object or null");
      }
      if ("ekfUncertainty" in l && l.ekfUncertainty !== null && !isPlainObject(l.ekfUncertainty)) {
        throw new Error("Invalid config: energy.learned.ekfUncertainty must be an object or null");
      }
      if ("diurnalElecKw" in l) {
        if (l.diurnalElecKw === null) {
          l.diurnalElecKw = null;
        } else if (Array.isArray(l.diurnalElecKw) && l.diurnalElecKw.length === 24) {
          l.diurnalElecKw = l.diurnalElecKw.map((v, idx) =>
            Number(clampFinite(v, 0, 5, `energy.learned.diurnalElecKw[${idx}]`).toFixed(3))
          );
        } else {
          throw new Error("Invalid config: energy.learned.diurnalElecKw must be an array of 24 numbers or null");
        }
      }
    }

    if ("tou" in e) {
      if (!isPlainObject(e.tou)) {
        throw new Error('Invalid config: "energy.tou" must be an object');
      }
      const tou = e.tou;
      if ("enabled" in tou) tou.enabled = Boolean(tou.enabled);
      if ("name" in tou) tou.name = String(tou.name || "3-Band Time-of-Use").trim().slice(0, 64);
      if ("standingChargePence" in tou) tou.standingChargePence = clampFinite(tou.standingChargePence, 0, 300, "energy.tou.standingChargePence");
      if ("greenStart" in tou) tou.greenStart = validateHhMm(tou.greenStart, "energy.tou.greenStart");
      if ("greenEnd" in tou) tou.greenEnd = validateHhMm(tou.greenEnd, "energy.tou.greenEnd");
      if ("redStart" in tou) tou.redStart = validateHhMm(tou.redStart, "energy.tou.redStart");
      if ("redEnd" in tou) tou.redEnd = validateHhMm(tou.redEnd, "energy.tou.redEnd");
      if ("greenRatePence" in tou) tou.greenRatePence = clampFinite(tou.greenRatePence, -100, 200, "energy.tou.greenRatePence");
      if ("amberRatePence" in tou) tou.amberRatePence = clampFinite(tou.amberRatePence, -100, 200, "energy.tou.amberRatePence");
      if ("redRatePence" in tou) tou.redRatePence = clampFinite(tou.redRatePence, -100, 200, "energy.tou.redRatePence");
    }
  }

  if (isPlainObject(clean.smartMeter)) {
    const sm = clean.smartMeter;
    if ("enabled" in sm) sm.enabled = Boolean(sm.enabled);
    if ("provider" in sm) sm.provider = String(sm.provider || "glowmarkt").trim().slice(0, 32);
    if ("username" in sm) sm.username = String(sm.username || "").trim().slice(0, 128);
    if ("password" in sm) sm.password = String(sm.password || "").slice(0, 256);
    if ("gasResourceId" in sm) sm.gasResourceId = String(sm.gasResourceId || "").trim().slice(0, 128);
    if ("elecResourceId" in sm) sm.elecResourceId = String(sm.elecResourceId || "").trim().slice(0, 128);
    if ("autoCalibrateBoilerKw" in sm) sm.autoCalibrateBoilerKw = Boolean(sm.autoCalibrateBoilerKw);
    if ("pollIntervalMinutes" in sm) {
      sm.pollIntervalMinutes = Math.round(clampFinite(sm.pollIntervalMinutes, 5, 360, "smartMeter.pollIntervalMinutes"));
    }
    if ("gasUnitMultiplier" in sm) sm.gasUnitMultiplier = clampFinite(sm.gasUnitMultiplier, 0.0001, 100, "smartMeter.gasUnitMultiplier");
    if ("elecUnitMultiplier" in sm) sm.elecUnitMultiplier = clampFinite(sm.elecUnitMultiplier, 0.0001, 100, "smartMeter.elecUnitMultiplier");
    for (const tsKey of ["gasFirstPublishedTs", "gasLastPublishedTs", "elecFirstPublishedTs", "elecLastPublishedTs", "resourcesDiscoveredAt"]) {
      if (tsKey in sm) {
        sm[tsKey] = sm[tsKey] === null || sm[tsKey] === ""
          ? null
          : Math.round(clampFinite(sm[tsKey], 0, 8.64e15, `smartMeter.${tsKey}`));
      }
    }
  }

  if (isPlainObject(clean.notifications)) {
    const n = clean.notifications;
    if ("enabled" in n) n.enabled = Boolean(n.enabled);
    if ("ntfy" in n) {
      if (!isPlainObject(n.ntfy)) throw new Error('Invalid config: "notifications.ntfy" must be an object');
      delete n.ntfy.hasToken;
      delete n.ntfy.hasTopicUrl;
      if ("enabled" in n.ntfy) n.ntfy.enabled = Boolean(n.ntfy.enabled);
      if ("topicUrl" in n.ntfy) n.ntfy.topicUrl = String(n.ntfy.topicUrl || "").trim().slice(0, 512);
      if ("token" in n.ntfy) n.ntfy.token = String(n.ntfy.token || "").trim().slice(0, 512);
    }
    if ("telegram" in n) {
      if (!isPlainObject(n.telegram)) throw new Error('Invalid config: "notifications.telegram" must be an object');
      if ("enabled" in n.telegram) n.telegram.enabled = Boolean(n.telegram.enabled);
      if ("botToken" in n.telegram) n.telegram.botToken = String(n.telegram.botToken || "").trim().slice(0, 256);
      if ("chatId" in n.telegram) n.telegram.chatId = String(n.telegram.chatId || "").trim().slice(0, 64);
    }
    if ("webhook" in n) {
      if (!isPlainObject(n.webhook)) throw new Error('Invalid config: "notifications.webhook" must be an object');
      if ("enabled" in n.webhook) n.webhook.enabled = Boolean(n.webhook.enabled);
      if ("url" in n.webhook) n.webhook.url = String(n.webhook.url || "").trim().slice(0, 512);
    }
    if ("events" in n) {
      if (!isPlainObject(n.events)) throw new Error('Invalid config: "notifications.events" must be an object');
      for (const k of Object.keys(n.events)) {
        n.events[k] = Boolean(n.events[k]);
      }
    }
  }

  if (isPlainObject(clean.sensorControl)) {
    const sc = clean.sensorControl;
    if ("mode" in sc) {
      if (!["primary", "average", "schedule"].includes(sc.mode)) {
        throw new Error("Invalid config: sensorControl.mode must be primary, average, or schedule");
      }
    }
    if ("nightStart" in sc) sc.nightStart = validateHhMm(sc.nightStart, "sensorControl.nightStart");
    if ("nightEnd" in sc) sc.nightEnd = validateHhMm(sc.nightEnd, "sensorControl.nightEnd");
    for (const k of ["daySensorIds", "nightSensorIds"]) {
      if (k in sc) {
        if (!Array.isArray(sc[k])) throw new Error(`Invalid config: sensorControl.${k} must be an array`);
        sc[k] = [...new Set(sc[k].map((x) => Math.round(clampFinite(x, 1, 65535, `sensorControl.${k}[]`))))];
      }
    }
  }

  if (isPlainObject(clean.multiRoom)) {
    if ("masterBoilerRelayMode" in clean.multiRoom) {
      const mrm = String(clean.multiRoom.masterBoilerRelayMode || "independent").trim();
      if (!["independent", "aggregated"].includes(mrm)) {
        throw new Error("Invalid config: multiRoom.masterBoilerRelayMode must be independent or aggregated");
      }
      clean.multiRoom.masterBoilerRelayMode = mrm;
    }
  }

  if (isPlainObject(clean.control)) {
    const ctrl = clean.control;
    if ("strategy" in ctrl) {
      const s = String(ctrl.strategy || "priority_rules").trim();
      if (!["priority_rules", "empc_shadow", "empc_active"].includes(s)) {
        throw new Error("Invalid config: control.strategy must be priority_rules, empc_shadow, or empc_active");
      }
      ctrl.strategy = s;
    }
    if ("empcPreset" in ctrl) {
      const preset = String(ctrl.empcPreset || "balanced").trim();
      if (!["eco", "balanced", "comfort"].includes(preset)) {
        throw new Error("Invalid config: control.empcPreset must be eco, balanced, or comfort");
      }
      ctrl.empcPreset = preset;
    }
    if ("empcCarbonWeight" in ctrl) {
      ctrl.empcCarbonWeight = clampFinite(ctrl.empcCarbonWeight, 0, 1, "control.empcCarbonWeight");
    }
    if ("minOnMinutes" in ctrl) ctrl.minOnMinutes = Math.round(clampFinite(ctrl.minOnMinutes, 0, 30, "control.minOnMinutes"));
    if ("minOffMinutes" in ctrl) ctrl.minOffMinutes = Math.round(clampFinite(ctrl.minOffMinutes, 0, 30, "control.minOffMinutes"));
  }

  if (isPlainObject(clean.comfort)) {
    const cm = clean.comfort;
    if ("operativeBoostEnabled" in cm) cm.operativeBoostEnabled = Boolean(cm.operativeBoostEnabled);
    if ("operativeBoostMaxC" in cm) {
      cm.operativeBoostMaxC = clampFinite(cm.operativeBoostMaxC, 0, 1.0, "comfort.operativeBoostMaxC");
    }
    if ("vttSensitivityClass" in cm) {
      const cls = String(cm.vttSensitivityClass || "medium_resistant").trim();
      if (!["sensitive", "medium_resistant", "resistant"].includes(cls)) {
        throw new Error("Invalid config: comfort.vttSensitivityClass must be sensitive, medium_resistant, or resistant");
      }
      cm.vttSensitivityClass = cls;
    }
  }

  if (isPlainObject(clean.occupancy)) {
    const oc = clean.occupancy;
    if ("learningEnabled" in oc) oc.learningEnabled = Boolean(oc.learningEnabled);
    if ("predictivePreheatEnabled" in oc) oc.predictivePreheatEnabled = Boolean(oc.predictivePreheatEnabled);
    if ("minConfidence" in oc) oc.minConfidence = clampFinite(oc.minConfidence, 0.5, 0.99, "occupancy.minConfidence");
    if ("minHistoryDays" in oc) oc.minHistoryDays = Math.round(clampFinite(oc.minHistoryDays, 7, 90, "occupancy.minHistoryDays"));
    if ("autoCancelMinutes" in oc) oc.autoCancelMinutes = Math.round(clampFinite(oc.autoCancelMinutes, 10, 90, "occupancy.autoCancelMinutes"));
  }

  if (isPlainObject(clean.bridges)) {
    const br = clean.bridges;
    if (isPlainObject(br.mqtt)) {
      delete br.mqtt.hasPassword;
      if ("enabled" in br.mqtt) br.mqtt.enabled = Boolean(br.mqtt.enabled);
      if ("tlsEnabled" in br.mqtt) br.mqtt.tlsEnabled = Boolean(br.mqtt.tlsEnabled);
      if ("allowRemote" in br.mqtt) br.mqtt.allowRemote = Boolean(br.mqtt.allowRemote);
      if ("host" in br.mqtt) br.mqtt.host = String(br.mqtt.host || "").trim().slice(0, 128);
      if ("port" in br.mqtt) br.mqtt.port = Math.round(clampFinite(br.mqtt.port, 1, 65535, "bridges.mqtt.port"));
      if ("username" in br.mqtt) br.mqtt.username = String(br.mqtt.username || "").trim().slice(0, 128);
      if ("password" in br.mqtt) br.mqtt.password = String(br.mqtt.password || "").slice(0, 256);
    }
    if (isPlainObject(br.boilerBus)) {
      delete br.boilerBus.hasApiToken;
      if ("enabled" in br.boilerBus) br.boilerBus.enabled = Boolean(br.boilerBus.enabled);
      if ("autoModulateFlow" in br.boilerBus) br.boilerBus.autoModulateFlow = Boolean(br.boilerBus.autoModulateFlow);
      if ("allowRemote" in br.boilerBus) br.boilerBus.allowRemote = Boolean(br.boilerBus.allowRemote);
      if ("protocol" in br.boilerBus) {
        const proto = String(br.boilerBus.protocol || "ems_esp").trim().toLowerCase();
        if (!BOILER_BUS_PROTOCOLS.has(proto)) {
          throw new Error("Invalid config: bridges.boilerBus.protocol must be ems_esp, opentherm, ebusd, ha_heat_source, or generic_json");
        }
        br.boilerBus.protocol = proto;
      }
      if ("transport" in br.boilerBus) {
        const tr = String(br.boilerBus.transport || "http").trim().toLowerCase();
        if (!BOILER_BUS_TRANSPORTS.has(tr)) {
          throw new Error("Invalid config: bridges.boilerBus.transport must be http, mqtt, or ha");
        }
        br.boilerBus.transport = tr;
      }
      if ("baseUrl" in br.boilerBus) br.boilerBus.baseUrl = String(br.boilerBus.baseUrl || "").trim().slice(0, 256);
      if ("apiToken" in br.boilerBus) br.boilerBus.apiToken = String(br.boilerBus.apiToken || "").trim().slice(0, 256);
      if ("mqttTelemetryTopic" in br.boilerBus) {
        const topic = String(br.boilerBus.mqttTelemetryTopic || "").trim().slice(0, 128);
        if (/[\r\n\0]/.test(topic)) {
          throw new Error("Invalid config: bridges.boilerBus.mqttTelemetryTopic contains invalid characters");
        }
        br.boilerBus.mqttTelemetryTopic = topic;
      }
      if ("mqttCommandTopic" in br.boilerBus) {
        const topic = String(br.boilerBus.mqttCommandTopic || "").trim().slice(0, 128);
        if (/[\r\n\0+#]/.test(topic)) {
          throw new Error("Invalid config: bridges.boilerBus.mqttCommandTopic contains invalid characters or MQTT wildcards");
        }
        br.boilerBus.mqttCommandTopic = topic;
      }
      if ("ebusdCircuit" in br.boilerBus) {
        const circuit = String(br.boilerBus.ebusdCircuit || "").trim().slice(0, 32);
        if (circuit && !/^[a-zA-Z0-9_-]+$/.test(circuit)) {
          throw new Error("Invalid config: bridges.boilerBus.ebusdCircuit must be alphanumeric (a-z, 0-9, _, -)");
        }
        br.boilerBus.ebusdCircuit = circuit || "bai";
      }
      if ("ebusdTopicPrefix" in br.boilerBus) {
        const pfx = String(br.boilerBus.ebusdTopicPrefix || "").trim().slice(0, 64);
        if (/[\r\n\0+#]/.test(pfx)) {
          throw new Error("Invalid config: bridges.boilerBus.ebusdTopicPrefix contains invalid characters or MQTT wildcards");
        }
        br.boilerBus.ebusdTopicPrefix = pfx || "ebusd";
      }
      if ("haEntities" in br.boilerBus) {
        if (!isPlainObject(br.boilerBus.haEntities)) {
          throw new Error("Invalid config: bridges.boilerBus.haEntities must be an object");
        }
        const cleanHa = {};
        for (const [hk, hv] of Object.entries(br.boilerBus.haEntities)) {
          if (!ALLOWED_BOILER_HA_ENTITY_KEYS.has(hk)) continue;
          if (hv === null || hv === undefined || String(hv).trim() === "") {
            cleanHa[hk] = "";
            continue;
          }
          const ent = String(hv).trim().toLowerCase().slice(0, 128);
          if (!HA_ENTITY_RE.test(ent)) {
            throw new Error(`Invalid config: bridges.boilerBus.haEntities.${hk} must be a valid HA entity_id (domain.object_id)`);
          }
          if (hk === "targetFlowEntity") {
            const dom = ent.slice(0, ent.indexOf("."));
            if (!ALLOWED_BOILER_TARGET_FLOW_DOMAINS.has(dom)) {
              throw new Error("Invalid config: bridges.boilerBus.haEntities.targetFlowEntity must be a number, input_number, or climate entity");
            }
          }
          cleanHa[hk] = ent;
        }
        br.boilerBus.haEntities = cleanHa;
      }
      if ("fieldMap" in br.boilerBus) {
        if (!isPlainObject(br.boilerBus.fieldMap)) {
          throw new Error("Invalid config: bridges.boilerBus.fieldMap must be an object");
        }
        const cleanFm = {};
        for (const [fk, fv] of Object.entries(br.boilerBus.fieldMap)) {
          if (ALLOWED_BOILER_FIELDMAP_PATH_KEYS.has(fk)) {
            if (fv === null || fv === undefined || String(fv).trim() === "") {
              cleanFm[fk] = "";
              continue;
            }
            const s = String(fv).trim().slice(0, 128);
            const segs = s.split(".");
            if (segs.some((seg) => !seg || FORBIDDEN_KEYS.has(seg) || !/^[a-zA-Z0-9_-]+$/.test(seg))) {
              throw new Error(`Invalid config: bridges.boilerBus.fieldMap.${fk} contains unsafe path segment`);
            }
            cleanFm[fk] = s;
          } else if (ALLOWED_BOILER_FIELDMAP_HTTP_KEYS.has(fk)) {
            if (fv === null || fv === undefined || String(fv).trim() === "") {
              cleanFm[fk] = "";
              continue;
            }
            const s = String(fv).trim().slice(0, 160);
            if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || s.includes("..") || /%2e%2e/i.test(s) || /[\r\n\0]/.test(s)) {
              throw new Error(`Invalid config: bridges.boilerBus.fieldMap.${fk} must be a safe relative HTTP path starting with /`);
            }
            cleanFm[fk] = s;
          } else if (fk === "commandMethod") {
            const m = String(fv || "POST").trim().toUpperCase();
            if (m !== "POST" && m !== "PUT") {
              throw new Error("Invalid config: bridges.boilerBus.fieldMap.commandMethod must be POST or PUT");
            }
            cleanFm[fk] = m;
          } else if (fk === "commandTemplate") {
            if (fv === null || fv === undefined || fv === "") {
              cleanFm[fk] = "";
              continue;
            }
            const s = String(fv).slice(0, 256);
            if (/[\r\n\0]/.test(s)) {
              throw new Error("Invalid config: bridges.boilerBus.fieldMap.commandTemplate contains invalid control characters");
            }
            cleanFm[fk] = s;
          }
        }
        br.boilerBus.fieldMap = cleanFm;
      }
      if ("minFlowC" in br.boilerBus) br.boilerBus.minFlowC = Math.round(clampFinite(br.boilerBus.minFlowC, 30, 55, "bridges.boilerBus.minFlowC"));
      if ("maxFlowC" in br.boilerBus) br.boilerBus.maxFlowC = Math.round(clampFinite(br.boilerBus.maxFlowC, 45, 80, "bridges.boilerBus.maxFlowC"));
      const effMinFlow = "minFlowC" in br.boilerBus ? br.boilerBus.minFlowC : Number(currentConfig?.bridges?.boilerBus?.minFlowC ?? 38);
      const effMaxFlow = "maxFlowC" in br.boilerBus ? br.boilerBus.maxFlowC : Number(currentConfig?.bridges?.boilerBus?.maxFlowC ?? 68);
      if (effMinFlow > effMaxFlow) {
        throw new Error("Invalid config: bridges.boilerBus.minFlowC cannot exceed maxFlowC");
      }
      if ("pollIntervalSec" in br.boilerBus) br.boilerBus.pollIntervalSec = Math.round(clampFinite(br.boilerBus.pollIntervalSec, 10, 300, "bridges.boilerBus.pollIntervalSec"));
      if ("staleAfterSec" in br.boilerBus) br.boilerBus.staleAfterSec = Math.round(clampFinite(br.boilerBus.staleAfterSec, 30, 600, "bridges.boilerBus.staleAfterSec"));
    }
    if (isPlainObject(br.glowCad)) {
      if ("enabled" in br.glowCad) br.glowCad.enabled = Boolean(br.glowCad.enabled);
      if ("topicPrefix" in br.glowCad) br.glowCad.topicPrefix = String(br.glowCad.topicPrefix || "").trim().slice(0, 128);
    }
    if ("haEnergy" in br) {
      if (!isPlainObject(br.haEnergy)) {
        throw new Error('Invalid config: "bridges.haEnergy" must be an object');
      }
      const he = br.haEnergy;
      if ("enabled" in he) he.enabled = Boolean(he.enabled);
      for (const ek of ["gasEntityId", "elecEntityId", "elecPowerEntityId", "solarExportEntityId"]) {
        if (ek in he) {
          const raw = String(he[ek] || "").trim().toLowerCase().slice(0, 128);
          if (raw && !HA_ENTITY_RE.test(raw)) {
            throw new Error(`Invalid config: bridges.haEnergy.${ek} must be a valid HA entity_id (domain.object_id)`);
          }
          he[ek] = raw;
        }
      }
      if ("gasUnit" in he) {
        const u = String(he.gasUnit || "auto").trim().toLowerCase();
        if (!HA_ENERGY_GAS_UNITS.has(u)) {
          throw new Error("Invalid config: bridges.haEnergy.gasUnit must be auto, kwh, wh, m3, ft3, ccf, therm, mj, or gj");
        }
        he.gasUnit = u;
      }
      if ("elecUnit" in he) {
        const u = String(he.elecUnit || "auto").trim().toLowerCase();
        if (!HA_ENERGY_ELEC_UNITS.has(u)) {
          throw new Error("Invalid config: bridges.haEnergy.elecUnit must be auto, kwh, wh, or mwh");
        }
        he.elecUnit = u;
      }
      if ("gasM3ToKwh" in he) {
        he.gasM3ToKwh = Number(clampFinite(he.gasM3ToKwh, 5.0, 20.0, "bridges.haEnergy.gasM3ToKwh").toFixed(4));
      }
    }
    if ("genericMqttMeter" in br) {
      if (!isPlainObject(br.genericMqttMeter)) {
        throw new Error('Invalid config: "bridges.genericMqttMeter" must be an object');
      }
      const gm = br.genericMqttMeter;
      if ("enabled" in gm) gm.enabled = Boolean(gm.enabled);
      for (const tk of ["gasTopic", "elecTopic", "exportTopic"]) {
        if (tk in gm) {
          const topic = String(gm[tk] || "").trim().slice(0, 160);
          if (/[\r\n\0+#]/.test(topic)) {
            throw new Error(`Invalid config: bridges.genericMqttMeter.${tk} contains invalid characters or MQTT wildcards`);
          }
          gm[tk] = topic;
        }
      }
      for (const pk of ["gasValuePath", "elecValuePath", "elecPowerPath", "exportValuePath"]) {
        if (pk in gm) {
          const s = String(gm[pk] || "").trim().slice(0, 128);
          if (s) {
            const segs = s.split(".");
            if (segs.some((seg) => !seg || FORBIDDEN_KEYS.has(seg) || !/^[a-zA-Z0-9_-]+$/.test(seg))) {
              throw new Error(`Invalid config: bridges.genericMqttMeter.${pk} contains unsafe path segment`);
            }
          }
          gm[pk] = s;
        }
      }
      if ("gasUnit" in gm) {
        const u = String(gm.gasUnit || "kwh").trim().toLowerCase();
        if (!MQTT_METER_GAS_UNITS.has(u)) {
          throw new Error("Invalid config: bridges.genericMqttMeter.gasUnit must be kwh, wh, m3, ft3, ccf, therm, mj, or gj");
        }
        gm.gasUnit = u;
      }
      if ("elecUnit" in gm) {
        const u = String(gm.elecUnit || "kwh").trim().toLowerCase();
        if (!MQTT_METER_ELEC_UNITS.has(u)) {
          throw new Error("Invalid config: bridges.genericMqttMeter.elecUnit must be kwh, wh, or mwh");
        }
        gm.elecUnit = u;
      }
      for (const ck of ["gasCounterMode", "elecCounterMode"]) {
        if (ck in gm) {
          const mode = String(gm[ck] || "cumulative").trim().toLowerCase();
          if (!MQTT_METER_COUNTER_MODES.has(mode)) {
            throw new Error(`Invalid config: bridges.genericMqttMeter.${ck} must be cumulative, day, or delta`);
          }
          gm[ck] = mode;
        }
      }
      for (const pwk of ["elecPowerUnit", "exportUnit"]) {
        if (pwk in gm) {
          const u = String(gm[pwk] || "w").trim().toLowerCase();
          if (!MQTT_METER_POWER_UNITS.has(u)) {
            throw new Error(`Invalid config: bridges.genericMqttMeter.${pwk} must be w or kw`);
          }
          gm[pwk] = u;
        }
      }
      if ("gasM3ToKwh" in gm) {
        gm.gasM3ToKwh = Number(clampFinite(gm.gasM3ToKwh, 5.0, 20.0, "bridges.genericMqttMeter.gasM3ToKwh").toFixed(4));
      }
    }
    if (isPlainObject(br.octopus)) {
      delete br.octopus.hasApiKey;
      if ("enabled" in br.octopus) br.octopus.enabled = Boolean(br.octopus.enabled);
      if ("accountNumber" in br.octopus) br.octopus.accountNumber = String(br.octopus.accountNumber || "").trim().slice(0, 48);
      if ("apiKey" in br.octopus) br.octopus.apiKey = String(br.octopus.apiKey || "").trim().slice(0, 128);
    }
    if (isPlainObject(br.solarPv)) {
      if ("enabled" in br.solarPv) br.solarPv.enabled = Boolean(br.solarPv.enabled);
      if ("exportTopic" in br.solarPv) br.solarPv.exportTopic = String(br.solarPv.exportTopic || "").trim().slice(0, 128);
      if ("minExportWatts" in br.solarPv) br.solarPv.minExportWatts = Math.round(clampFinite(br.solarPv.minExportWatts, 400, 10000, "bridges.solarPv.minExportWatts"));
      if ("maxBoostC" in br.solarPv) br.solarPv.maxBoostC = clampFinite(br.solarPv.maxBoostC, 0.5, 2.0, "bridges.solarPv.maxBoostC");
      if ("maxIndoorC" in br.solarPv) br.solarPv.maxIndoorC = clampFinite(br.solarPv.maxIndoorC, 18, 25, "bridges.solarPv.maxIndoorC");
    }
    if (isPlainObject(br.ha)) {
      delete br.ha.hasToken;
      if ("enabled" in br.ha) br.ha.enabled = Boolean(br.ha.enabled);
      if ("allowRemote" in br.ha) br.ha.allowRemote = Boolean(br.ha.allowRemote);
      if ("baseUrl" in br.ha) br.ha.baseUrl = String(br.ha.baseUrl || "").trim().slice(0, 256);
      if ("token" in br.ha) br.ha.token = String(br.ha.token || "").trim().slice(0, 512);
      if ("pollIntervalSec" in br.ha) br.ha.pollIntervalSec = Math.round(clampFinite(br.ha.pollIntervalSec, 5, 300, "bridges.ha.pollIntervalSec"));
      for (const k of ["windowContactEntities", "personEntities", "externalSensorEntities"]) {
        if (k in br.ha) {
          if (!Array.isArray(br.ha[k])) throw new Error(`Invalid config: bridges.ha.${k} must be an array`);
          br.ha[k] = br.ha[k].slice(0, 40).map((s) => String(s || "").trim().slice(0, 128)).filter(Boolean);
        }
      }
    }
  }

  if (isPlainObject(clean.gridOpt)) {
    const g = clean.gridOpt;
    if ("enabled" in g) g.enabled = Boolean(g.enabled);
    if ("provider" in g) {
      const prov = String(g.provider || "auto").trim().toLowerCase();
      if (!GRID_CARBON_PROVIDERS.has(prov)) {
        throw new Error("Invalid config: gridOpt.provider must be auto, uk_neso, or ha_carbon_sensor");
      }
      g.provider = prov;
    }
    if ("haCarbonEntity" in g) {
      const ent = String(g.haCarbonEntity || "").trim().toLowerCase().slice(0, 128);
      if (ent && !HA_ENTITY_RE.test(ent)) {
        throw new Error("Invalid config: gridOpt.haCarbonEntity must be a valid HA entity_id (domain.object_id)");
      }
      g.haCarbonEntity = ent;
    }
    if ("preheatBoostC" in g) g.preheatBoostC = clampFinite(g.preheatBoostC, 0, 2.0, "gridOpt.preheatBoostC");
    if ("peakTrimC" in g) g.peakTrimC = clampFinite(g.peakTrimC, 0, 2.0, "gridOpt.peakTrimC");
    if ("lowCarbonThresholdGco2" in g) {
      g.lowCarbonThresholdGco2 = Math.round(clampFinite(g.lowCarbonThresholdGco2, 0, 500, "gridOpt.lowCarbonThresholdGco2"));
    }
    if ("highCarbonThresholdGco2" in g) {
      g.highCarbonThresholdGco2 = Math.round(clampFinite(g.highCarbonThresholdGco2, 0, 800, "gridOpt.highCarbonThresholdGco2"));
    }
    const effLow = g.lowCarbonThresholdGco2 ?? currentConfig?.gridOpt?.lowCarbonThresholdGco2 ?? 140;
    const effHigh = g.highCarbonThresholdGco2 ?? currentConfig?.gridOpt?.highCarbonThresholdGco2 ?? 240;
    if (effLow >= effHigh) {
      throw new Error("Invalid config: gridOpt.lowCarbonThresholdGco2 must be less than highCarbonThresholdGco2");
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
        const start = validateHhMm(blk.start, `schedules.${key}[${idx}].start`);
        const targetC = clampFinite(blk.targetC, effectiveFrostMinC, 28, `schedules.${key}[${idx}].targetC`);
        const label = String(blk.label || "").trim().slice(0, 48);
        return { start, targetC, label };
      });
    }
  }

  if (isPlainObject(clean.rooms)) {
    const outRooms = {};
    for (const [k, r] of Object.entries(clean.rooms)) {
      if (!/^[1-9]\d*$/.test(k)) {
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
    const m = clean.maintenance;
    if ("enabled" in m) m.enabled = Boolean(m.enabled);
    if ("lastServiceDate" in m) {
      const d = String(m.lastServiceDate || "").trim();
      if (d && !DATE_RE.test(d)) {
        throw new Error("Invalid config: maintenance.lastServiceDate must be empty or YYYY-MM-DD");
      }
      m.lastServiceDate = d;
    }
    if ("serviceIntervalMonths" in m) {
      m.serviceIntervalMonths = Math.round(clampFinite(m.serviceIntervalMonths, 1, 60, "maintenance.serviceIntervalMonths"));
    }
    if ("bleedCheckHours" in m) {
      m.bleedCheckHours = Math.round(clampFinite(m.bleedCheckHours, 50, 5000, "maintenance.bleedCheckHours"));
    }
    if ("lastBleedHours" in m) {
      m.lastBleedHours = clampFinite(m.lastBleedHours, 0, 1e6, "maintenance.lastBleedHours");
    }
    if ("valveExerciseIntervalDays" in m) {
      m.valveExerciseIntervalDays = Math.round(
        clampFinite(m.valveExerciseIntervalDays, 7, 90, "maintenance.valveExerciseIntervalDays")
      );
    }
    if ("valveExerciseEnabled" in m) {
      m.valveExerciseEnabled = Boolean(m.valveExerciseEnabled);
    }
    if ("lastValveExerciseAt" in m) {
      m.lastValveExerciseAt = m.lastValveExerciseAt === null || m.lastValveExerciseAt === ""
        ? null
        : Math.round(clampFinite(m.lastValveExerciseAt, 0, 8.64e15, "maintenance.lastValveExerciseAt"));
    }
  }

  if ("dismissedSuggestions" in clean) {
    if (!Array.isArray(clean.dismissedSuggestions)) {
      throw new Error("Invalid config: dismissedSuggestions must be an array");
    }
    clean.dismissedSuggestions = clean.dismissedSuggestions
      .slice(0, 100)
      .map((s) => String(s || "").trim().slice(0, 64))
      .filter(Boolean);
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
      const hasTopic = Boolean(pub.notifications.ntfy.topicUrl);
      const hasTok = Boolean(pub.notifications.ntfy.token);
      pub.notifications.ntfy.topicUrl = "";
      pub.notifications.ntfy.token = "";
      if (includeFlags) {
        pub.notifications.ntfy.hasTopicUrl = hasTopic;
        pub.notifications.ntfy.hasToken = hasTok;
      }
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
  if (isPlainObject(pub.bridges)) {
    if (isPlainObject(pub.bridges.mqtt)) {
      const has = Boolean(pub.bridges.mqtt.password);
      pub.bridges.mqtt.password = "";
      if (includeFlags) pub.bridges.mqtt.hasPassword = has;
    }
    if (isPlainObject(pub.bridges.boilerBus)) {
      const has = Boolean(pub.bridges.boilerBus.apiToken);
      pub.bridges.boilerBus.apiToken = "";
      if (includeFlags) pub.bridges.boilerBus.hasApiToken = has;
    }
    if (isPlainObject(pub.bridges.octopus)) {
      const has = Boolean(pub.bridges.octopus.apiKey);
      pub.bridges.octopus.apiKey = "";
      if (includeFlags) pub.bridges.octopus.hasApiKey = has;
    }
    if (isPlainObject(pub.bridges.ha)) {
      const has = Boolean(pub.bridges.ha.token);
      pub.bridges.ha.token = "";
      if (includeFlags) pub.bridges.ha.hasToken = has;
    }
  }
  return pub;
}
