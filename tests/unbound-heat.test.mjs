import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import http from "node:http";
import { DEFAULT_CONFIG, BOILER_PRESETS, deepMerge, validateConfigPatch, redactConfigSecrets } from "../src/config.mjs";
import { ThermostatDB, encryptBackupPayload, decryptBackupPayload } from "../src/db.mjs";
import { computeFlatExposure, computeForecastWindowWeather, computeSolarFacadeAzimuth, computeWindHeatLossMultiplier } from "../src/weather.mjs";
import { isMdnsMatchEligible, PresenceService } from "../src/presence.mjs";
import {
  computeAirHealth,
  EnergyCostService,
  resolveBoilerSpecs,
  computeBoilerCondensingEfficiency,
  deriveHomeThermalParams,
  simulateModulatingBoiler,
} from "../src/energy.mjs";
import { NotificationService } from "../src/notifications.mjs";
import { computeGridShift, GridCarbonService } from "../src/grid.mjs";
import {
  computeScheduleSuggestions,
  applyScheduleSuggestion,
  computeMaintenanceStatus,
  computeHddPerformance,
  computeTariffReplay,
  computeOverheatingAdvisor,
  computeHydraulicBalance,
} from "../src/insights.mjs";
import {
  extractGlowmarktResources,
  parseGlowmarktReadings,
  computeElectricityMeterCost,
  calibrateBoilerOutputKw,
  disaggregateGasUsage,
  trimTrailingUnpublishedSlots,
  computeEmpiricalHTC,
  SmartMeterService,
} from "../src/smart-meter.mjs";
import { MatterThermostatClient } from "../src/matter-client.mjs";
import { WeatherService } from "../src/weather.mjs";
import { learnEnvelopeDynamics, runRecursiveCalibration } from "../src/physics-learner.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";

class MockMatter extends EventEmitter {
  constructor(initial = {}) {
    super();
    this.writes = [];
    this.state = {
      connected: true,
      available: true,
      vendor: "Mock",
      model: "Mock Thermostat",
      temperatureC: 20.0,
      targetC: 21.0,
      minC: 5.0,
      maxC: 30.0,
      mode: "heat",
      humidityPct: 50.0,
      lastUpdatedAt: Date.now(),
      ...initial,
    };
  }
  getState() { return { ...this.state }; }
  async setTargetTemperature(c) {
    this.writes.push({ kind: "target", value: c });
    this.state.targetC = c;
    return { ok: true, targetC: c };
  }
  async setSystemMode(mode) {
    this.writes.push({ kind: "mode", value: mode });
    this.state.mode = mode;
    return { ok: true, mode };
  }
}

class MockWeather extends EventEmitter {
  constructor(data = null) {
    super();
    this.data = data;
  }
  refresh() {}
  getData() { return this.data; }
}

class MockPresence extends EventEmitter {
  constructor(isHome = true) {
    super();
    this.state = { isHome, effectiveState: isHome ? "home" : "away", forced: null, devices: [] };
  }
  async poll() { return this.state; }
  getState() { return { ...this.state }; }
}

describe("Config deepMerge", () => {
  it("preserves sibling fields when applying partial nested updates", () => {
    const merged = deepMerge(DEFAULT_CONFIG, {
      flatProfile: { boilerFlowTempC: 55 },
    });
    assert.equal(merged.flatProfile.boilerFlowTempC, 55);
    assert.equal(merged.flatProfile.floorAreaM2, DEFAULT_CONFIG.flatProfile.floorAreaM2);
    assert.equal(merged.temperatures.dayC, DEFAULT_CONFIG.temperatures.dayC);
  });

  it("replaces arrays atomically", () => {
    const merged = deepMerge(DEFAULT_CONFIG, {
      presence: { devices: [{ id: "p1", name: "Test", ip: "192.168.1.10", mac: "", mdnsMatch: "", enabled: true }] },
    });
    assert.equal(merged.presence.devices.length, 1);
    assert.equal(merged.presence.awayGraceMinutes, DEFAULT_CONFIG.presence.awayGraceMinutes);
  });
  it("blocks prototype pollution keys (__proto__, constructor, prototype)", () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"evil":1}},"temperatures":{"dayC":20.5}}');
    const merged = deepMerge(DEFAULT_CONFIG, payload);
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).evil, undefined);
    assert.equal(merged.temperatures.dayC, 20.5);
  });
});

describe("Weather directional wind & solar physics", () => {
  it("weights strong West wind higher than South wind for West/North exposed flat", () => {
    const west = computeFlatExposure(
      { wind_speed_10m: 30, wind_direction_10m: 270, direct_radiation: 0, shortwave_radiation: 0 },
      [],
      { ...DEFAULT_CONFIG.flatProfile, isTopFloor: true, exposedWalls: ["West (long)", "North (narrow)"] },
      20
    );
    const south = computeFlatExposure(
      { wind_speed_10m: 30, wind_direction_10m: 180, direct_radiation: 0, shortwave_radiation: 0 },
      [],
      { ...DEFAULT_CONFIG.flatProfile, isTopFloor: true, exposedWalls: ["West (long)", "North (narrow)"] },
      20
    );
    assert.ok(west.windHeatLossMultiplier > south.windHeatLossMultiplier);
    assert.equal(west.directionalFactor, 1);
    assert.equal(south.directionalFactor, 0.45);
  });

  it("adapts dynamically to custom South/East exposed walls and non-top-floor flats", () => {
    const southFlat = { ...DEFAULT_CONFIG.flatProfile, isTopFloor: false, exposedWalls: ["South (long)"] };
    const southWind = computeFlatExposure(
      { wind_speed_10m: 30, wind_direction_10m: 180, direct_radiation: 320, shortwave_radiation: 400 },
      [],
      southFlat,
      12.5
    );
    const northWind = computeFlatExposure(
      { wind_speed_10m: 30, wind_direction_10m: 0, direct_radiation: 320, shortwave_radiation: 400 },
      [],
      southFlat,
      12.5
    );
    assert.equal(southWind.directionalFactor, 1);
    assert.equal(northWind.directionalFactor, 0.25);
    assert.equal(southWind.solarGainActive, true);
  });

  it("activates West-wall solar gain only during afternoon hours with strong irradiance", () => {
    const sunnyAfternoon = computeFlatExposure(
      { wind_speed_10m: 8, wind_direction_10m: 250, direct_radiation: 320, shortwave_radiation: 400 },
      [],
      DEFAULT_CONFIG.flatProfile,
      15.0
    );
    const sunnyMorning = computeFlatExposure(
      { wind_speed_10m: 8, wind_direction_10m: 250, direct_radiation: 320, shortwave_radiation: 400 },
      [],
      DEFAULT_CONFIG.flatProfile,
      8.0
    );
    assert.equal(sunnyAfternoon.solarGainActive, true);
    assert.equal(sunnyMorning.solarGainActive, false);
  });

  it("averages forecast temperature and directional wind across the upcoming pre-heat window", () => {
    const wData = {
      current: { tempC: 11.0, windKmh: 5, windDir: 180 },
      exposure: { windHeatLossMultiplier: 1.03 },
      upcoming: [
        { time: "2026-12-21T05:00", temp_c: 10.0, wind_kmh: 6, wind_dir: 180 },
        { time: "2026-12-21T06:00", temp_c: 2.0, wind_kmh: 34, wind_dir: 270 },
        { time: "2026-12-21T07:00", temp_c: 0.0, wind_kmh: 40, wind_dir: 270 },
      ],
    };
    const fc = computeForecastWindowWeather(wData, DEFAULT_CONFIG.flatProfile, {
      minutesUntilTarget: 120,
      windowMinutes: 90,
    });
    assert.equal(fc.source, "forecast");
    assert.equal(fc.hoursUsed, 3);
    assert.ok(fc.tempC < 5.0);
    assert.ok(fc.windHeatLossMultiplier > 1.25);

    // Beyond forecast horizon falls back cleanly to current weather
    const far = computeForecastWindowWeather(wData, DEFAULT_CONFIG.flatProfile, {
      minutesUntilTarget: 48 * 60,
      windowMinutes: 180,
    });
    assert.equal(far.source, "current");
    assert.equal(far.tempC, 11.0);
  });
});

describe("ThermostatDB & HeatingAutomationEngine", () => {
  let tmpDir;
  let db;
  let matter;
  let weather;
  let presence;
  let engine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-heat-test-"));
    db = new ThermostatDB(path.join(tmpDir, "test.db"));
    matter = new MockMatter({ temperatureC: 20.5, targetC: 21.0, mode: "heat" });
    weather = new MockWeather({
      current: { tempC: 7.0, apparentC: 4.0, windKmh: 15, windDir: 270, directWm2: 0 },
      exposure: { windHeatLossMultiplier: 1.27, solarGainActive: false, currentDirectWm2: 0 },
    });
    presence = new MockPresence(true);
    engine = new HeatingAutomationEngine({ db, matter, weather, presence });
  });

  afterEach(() => {
    engine.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("preserves partial config updates across calls", () => {
    engine.updateConfig({ flatProfile: { boilerFlowTempC: 55 } });
    engine.updateConfig({ temperatures: { awayC: 15.5 } });
    assert.equal(engine.getConfig().flatProfile.boilerFlowTempC, 55);
    assert.equal(engine.getConfig().temperatures.awayC, 15.5);
  });

  it("switches to Away temperature when presence leaves Wi-Fi", async () => {
    presence.state.isHome = false;
    const dec = await engine.evaluateAndApply("test_away");
    assert.equal(dec.reasonCode, "away");
    assert.equal(dec.desiredTargetC, 16.0);
    assert.equal(matter.state.targetC, 16.0);
  });

  it("persists active Boost across engine restarts", async () => {
    await engine.startBoost({ deltaC: 1.0, minutes: 30 });
    assert.equal(matter.state.targetC, 22.0);
    assert.ok(engine.boost);

    // Simulate process restart with same SQLite database
    const restarted = new HeatingAutomationEngine({ db, matter, weather, presence });
    assert.ok(restarted.boost);
    assert.equal(restarted.boost.targetC, 22.0);
    const dec = restarted.computeDecision();
    assert.equal(dec.reasonCode, "boost");
    assert.equal(dec.desiredTargetC, 22.0);
  });

  it("triggers Open Window pause on rapid temperature drop and resumes on rebound", () => {
    const baseTs = Date.now() - 3 * 60 * 1000;
    engine.tempBuffer.push({ ts: baseTs, tempC: 21.0, humidityPct: 50, targetC: 21, mode: "heat" });
    matter.state.temperatureC = 20.2; // -0.8°C in 3 min
    matter.emit("state", matter.getState());

    assert.ok(engine.openWindow, "Open window should trigger");
    const dec = engine.computeDecision();
    assert.equal(dec.reasonCode, "open_window");
    assert.equal(dec.desiredMode, "off");

    // Simulate 6 minutes later with temperature climbing back +0.2°C
    engine.openWindow.detectedAt = Date.now() - 6 * 60 * 1000;
    matter.state.temperatureC = 20.4;
    matter.emit("state", matter.getState());
    assert.equal(engine.openWindow, null, "Open window should auto-resume on rebound");
  });

  it("calculates higher condensing efficiency and lower heat-up rate at 58°C vs 70°C flow", () => {
    engine.updateConfig({ flatProfile: { boilerFlowTempC: 70, floorAreaM2: 60 } });
    const at70 = engine.getEffectiveThermalRates();

    engine.updateConfig({ flatProfile: { boilerFlowTempC: 58, floorAreaM2: 60 } });
    const at58 = engine.getEffectiveThermalRates();

    assert.equal(at70.estimatedEfficiencyPct, 84);
    assert.equal(at58.estimatedEfficiencyPct, 91);
    assert.ok(at58.heatUpRateCPerHour < at70.heatUpRateCPerHour);
    assert.ok(at58.estimatedSavingsPct > 7 && at58.estimatedSavingsPct < 9);
  });

  it("blends learned thermal samples with the physics prior", () => {
    const before = engine.getEffectiveThermalRates().heatUpRateCPerHour;
    for (let i = 0; i < 10; i++) {
      db.addThermalSample("heatup", 2.5, 13.0, 10, 0);
    }
    const after = engine.getEffectiveThermalRates();
    assert.equal(after.heatupSamples, 10);
    assert.ok(after.heatUpRateCPerHour > before);
  });

  it("computes 24h comfort score and summary stats from logged readings", () => {
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      db.insertReading({
        ts: now - (10 - i) * 120000,
        indoor_c: 20.95,
        target_c: 21.0,
        humidity_pct: 48,
        mode: "heat",
        heating_inferred: i % 2 === 0,
        outdoor_c: 8.0,
      });
    }
    const sum = db.getDailySummary(now - 3600000);
    assert.equal(sum.samples, 10);
    assert.ok(sum.comfortScore >= 95);
    assert.ok(sum.heatingMinutes > 0);
  });

  it("supports multiple rooms with independent offsets, boosts, and open-window detection", async () => {
    const multiNodes = new Map([
      [1, { connected: true, nodeId: 1, available: true, model: "Sensor X", temperatureC: 20.5, targetC: 21.0, mode: "heat", humidityPct: 49 }],
      [2, { connected: true, nodeId: 2, available: true, model: "TRV X", temperatureC: 19.0, targetC: 19.5, mode: "heat", humidityPct: 51 }],
    ]);
    const multiMatter = new EventEmitter();
    multiMatter.nodeId = 1;
    multiMatter.getAllNodes = () => Array.from(multiNodes.values());
    multiMatter.getState = (id = 1) => ({ ...multiNodes.get(Number(id)) });
    multiMatter.setTargetTemperature = async (c, { nodeId = 1 } = {}) => {
      multiNodes.get(Number(nodeId)).targetC = c;
      return { ok: true, nodeId, targetC: c };
    };
    multiMatter.setSystemMode = async (m, { nodeId = 1 } = {}) => {
      multiNodes.get(Number(nodeId)).mode = m;
      return { ok: true, nodeId, mode: m };
    };

    const multiEngine = new HeatingAutomationEngine({ db, matter: multiMatter, weather, presence });
    await multiEngine.updateRoomConfig(1, { name: "Living Room", offsetC: 0 });
    await multiEngine.updateRoomConfig(2, { name: "Bedroom", offsetC: -1.5 });

    // Boost only Bedroom (Node 2) without affecting Living Room (Node 1)
    await multiEngine.startBoost({ targetC: 22.5, minutes: 30, nodeId: 2 });
    const full = multiEngine.getFullStatus();
    assert.equal(full.rooms.length, 2);
    assert.equal(full.rooms[0].name, "Living Room");
    assert.equal(full.rooms[0].boost, null);
    assert.equal(full.rooms[1].name, "Bedroom");
    assert.equal(full.rooms[1].boost.targetC, 22.5);
    assert.equal(multiNodes.get(2).targetC, 22.5);

    // Open window in Bedroom only pauses Bedroom, not Living Room
    multiEngine.getTempBuffer(2).push({ ts: Date.now() - 3 * 60000, tempC: 20.0, humidityPct: 50, targetC: 22.5, mode: "heat" });
    multiNodes.get(2).temperatureC = 19.1;
    multiMatter.emit("node_state", { nodeId: 2, state: multiMatter.getState(2) });
    assert.equal(multiEngine.computeDecision(2).reasonCode, "open_window");
    assert.notEqual(multiEngine.computeDecision(1).reasonCode, "open_window");
    multiEngine.stop();
  });

  it("wraps schedule correctly past midnight when no 00:00 block exists and rejects/falls back on bad timezone", () => {
    assert.throws(
      () => validateConfigPatch({ location: { timezone: "Invalid/Timezone" } }),
      /not a valid IANA timezone/
    );
    engine.updateConfig({
      schedules: {
        weekday: [
          { start: "07:00", targetC: 21.0, label: "Morning" },
          { start: "22:00", targetC: 17.5, label: "Night" },
        ],
      },
    });
    // Simulate legacy corrupted config timezone in DB -> runtime falls back cleanly to UTC
    engine.config.location.timezone = "Invalid/Timezone";
    // Wednesday 02:30 UTC (before 07:00 first block -> should use previous night's 22:00 block)
    const evalEarly = engine.getScheduleEvaluation(new Date("2026-12-16T02:30:00Z"));
    assert.equal(evalEarly.currentBlock.label, "Night");
    assert.equal(evalEarly.currentBlock.targetC, 17.5);
    assert.equal(evalEarly.nextBlock.label, "Morning");
  });

  it("activates heating when Boost is started from Off mode and cancels Boost when leaving home", async () => {
    await engine.setActiveMode("off");
    assert.equal(engine.computeDecision().desiredMode, "off");

    await engine.startBoost({ targetC: 22.0, minutes: 30 });
    assert.equal(engine.getConfig().mode.activeMode, "auto");
    assert.equal(engine.computeDecision().desiredMode, "heat");
    assert.equal(engine.computeDecision().desiredTargetC, 22.0);

    // Leaving home cancels active boost so empty flat drops to Away temp
    presence.state.isHome = false;
    presence.emit("changed", presence.getState());
    assert.equal(engine.boost, null);
    assert.equal(engine.computeDecision().reasonCode, "away");
  });

  it("filters learned heat-up samples by boiler flow temperature", () => {
    db.addThermalSample("heatup", 2.8, 13.0, 10, 0, 70);
    db.addThermalSample("heatup", 2.9, 13.0, 10, 0, 70);
    engine.updateConfig({ flatProfile: { boilerFlowTempC: 58 } });
    const stats58 = engine.getEffectiveThermalRates();
    assert.equal(stats58.heatupSamples, 0);

    db.addThermalSample("heatup", 1.7, 13.0, 10, 0, 58);
    const stats58After = engine.getEffectiveThermalRates();
    assert.equal(stats58After.heatupSamples, 1);
  });

  it("auto-resets WFH toggle when calendar date rolls past midnight", async () => {
    await engine.setWfhToday(true);
    assert.equal(engine.getConfig().mode.wfhToday, true);
    // Evaluate on a future date
    const nextDay = new Date(Date.now() + 3 * 86400 * 1000);
    engine.getScheduleEvaluation(nextDay);
    assert.equal(engine.getConfig().mode.wfhToday, false);
  });

  it("triggers Boiler Fault Watchdog after 45m with no rise and clears when temperature rises", () => {
    const t0 = Date.now();
    matter.state.mode = "heat";
    matter.state.temperatureC = 19.0;
    matter.state.targetC = 21.0;

    // Start watching at t0
    engine.evaluateWatchdogs(t0);
    assert.equal(engine.getWatchdogStatus(t0).boilerFaults.length, 0);

    // 46 minutes later with no temperature rise -> fault active
    const t46 = t0 + 46 * 60 * 1000;
    engine.evaluateWatchdogs(t46);
    const wdFault = engine.getWatchdogStatus(t46);
    assert.equal(wdFault.hasActiveAlert, true);
    assert.equal(wdFault.boilerFaults.length, 1);
    assert.ok(wdFault.boilerFaults[0].elapsedMinutes >= 46);

    // Temperature rises +0.3°C -> boiler recovered and fault clears
    matter.state.temperatureC = 19.3;
    const t50 = t0 + 50 * 60 * 1000;
    engine.evaluateWatchdogs(t50);
    assert.equal(engine.getWatchdogStatus(t50).boilerFaults.length, 0);
  });

  it("suppresses Boiler Fault Watchdog during Open Window pause and tracks offline thermostats", () => {
    const t0 = Date.now();
    matter.state.mode = "heat";
    matter.state.temperatureC = 19.0;
    matter.state.targetC = 21.0;
    engine.openWindow = { detectedAt: t0, expiresAt: t0 + 20 * 60000, dropC: 0.8, minTempSeenC: 19.0 };

    engine.evaluateWatchdogs(t0);
    engine.evaluateWatchdogs(t0 + 60 * 60000);
    assert.equal(engine.getWatchdogStatus(t0 + 60 * 60000).boilerFaults.length, 0);

    // Thermostat goes offline for 16 minutes -> offline alert raised
    matter.state.available = false;
    engine.evaluateWatchdogs(t0);
    engine.evaluateWatchdogs(t0 + 16 * 60000);
    assert.equal(engine.getWatchdogStatus(t0 + 16 * 60000).offlineNodes.length, 1);

    // Back online -> clears
    matter.state.available = true;
    engine.evaluateWatchdogs(t0 + 18 * 60000);
    assert.equal(engine.getWatchdogStatus(t0 + 18 * 60000).offlineNodes.length, 0);
  });

  it("pre-heats ahead of dated Holiday return and auto-resumes Auto mode on arrival", async () => {
    const now = Date.now();
    matter.state.temperatureC = 14.5;
    // Return in 24 hours -> stay in Holiday frost-guard (14°C)
    await engine.setHolidayReturn(now + 24 * 3600 * 1000);
    const farDec = engine.computeDecision(1, now);
    assert.equal(farDec.reasonCode, "holiday");
    assert.equal(farDec.desiredTargetC, 14.0);

    // Return in 90 minutes (needs +6.5°C rise) -> triggers holiday_preheat to dayC (21°C)
    await engine.setHolidayReturn(now + 90 * 60 * 1000);
    const nearDec = engine.computeDecision(1, now);
    assert.equal(nearDec.reasonCode, "holiday_preheat");
    assert.equal(nearDec.desiredTargetC, 21.0);

    // After return timestamp passes -> automatically resumes Auto mode
    const afterDec = engine.computeDecision(1, now + 95 * 60 * 1000);
    assert.equal(engine.getConfig().mode.activeMode, "auto");
    assert.notEqual(afterDec.reasonCode, "holiday");
  });

  it("overrides Away with Pre-Arrival GPS warm-up and clears when Wi-Fi phone joins", async () => {
    const fixedAfternoon = Date.parse("2026-12-16T14:00:00Z");
    presence.state.isHome = false;
    assert.equal(engine.computeDecision(1, fixedAfternoon).reasonCode, "away");

    await engine.triggerPreArrival({ minutesAway: 20, holdMinutes: 45, person: "Commuter" });
    engine.preArrival.expiresAt = fixedAfternoon + 45 * 60 * 1000;
    const dec = engine.computeDecision(1, fixedAfternoon);
    assert.equal(dec.reasonCode, "pre_arrival");
    assert.ok(dec.desiredTargetC >= 17.5);

    // Phone joins Wi-Fi -> pre-arrival clears seamlessly
    presence.state.isHome = true;
    presence.emit("changed", presence.getState());
    assert.equal(engine.preArrival, null);
  });

  it("applies Follow-Me active sensor compensation for a colder Bedroom sensor at night", () => {
    matter.nodeId = 1;
    matter.state.temperatureC = 20.5;
    matter.getAllSensors = () => [
      { nodeId: 1, available: true, temperatureC: 20.5, isPassiveSensor: false },
      { nodeId: 2, available: true, temperatureC: 18.5, isPassiveSensor: true },
    ];
    engine.updateConfig({
      sensorControl: { mode: "schedule", nightStart: "22:00", nightEnd: "07:00", daySensorIds: [1], nightSensorIds: [2] },
    });

    // At 23:30 UTC (night window) -> Bedroom (18.5°C) is 2.0°C colder than Living Room (20.5°C) -> +2.0°C compensation
    const nightTs = Date.parse("2026-12-16T23:30:00Z");
    const dec = engine.computeDecision(1, nightTs);
    assert.equal(dec.details.followMe.active, true);
    assert.equal(dec.details.followMe.compensationC, 2.0);
    assert.equal(dec.desiredTargetC, 19.5); // 17.5°C night schedule + 2.0°C compensation
  });

  it("engages Thermal-Inertia Anti-Overshoot (Coast-In) when rising briskly just below target", () => {
    const dayTs = Date.parse("2026-12-16T14:00:00Z"); // Weekday 14:00 -> 21.0°C target
    matter.state.mode = "heat";
    matter.state.temperatureC = 20.8; // 0.2°C below 21.0°C target (within 0.3°C coast margin)
    engine.tempBuffers.set(1, [
      { ts: dayTs - 12 * 60000, tempC: 20.5, targetC: 21.0, mode: "heat" },
      { ts: dayTs, tempC: 20.8, targetC: 21.0, mode: "heat" }, // +1.5°C/h rise rate
    ]);
    const dec = engine.computeDecision(1, dayTs);
    assert.equal(dec.reasonCode, "coast_in");
    assert.equal(dec.desiredTargetC, 20.5);
  });

  it("extends adaptive pre-heat lead time when upcoming forecast turns colder and windier", () => {
    // Weekday 05:45 (60m before 06:45 Morning 21.0°C block) with room at 19.6°C (1.4°C rise needed)
    const preTs = Date.parse("2026-12-16T05:45:00Z");
    matter.state.mode = "heat";
    matter.state.temperatureC = 19.6;

    weather.data = {
      current: { tempC: 11.0, windKmh: 5, windDir: 180 },
      exposure: { windHeatLossMultiplier: 1.03, solarGainActive: false },
      upcoming: [
        { time: "2026-12-16T05:00", temp_c: 11.0, wind_kmh: 5, wind_dir: 180 },
        { time: "2026-12-16T06:00", temp_c: 11.0, wind_kmh: 5, wind_dir: 180 },
      ],
    };
    const mild = engine.computeDecision(1, preTs);

    weather.data = {
      current: { tempC: 11.0, windKmh: 5, windDir: 180 },
      exposure: { windHeatLossMultiplier: 1.03, solarGainActive: false },
      upcoming: [
        { time: "2026-12-16T05:00", temp_c: 1.0, wind_kmh: 35, wind_dir: 270 },
        { time: "2026-12-16T06:00", temp_c: 0.0, wind_kmh: 40, wind_dir: 270 },
      ],
    };
    const coldForecast = engine.computeDecision(1, preTs);

    assert.equal(coldForecast.details.preheatInfo.weatherSource, "forecast");
    assert.ok(coldForecast.details.preheatInfo.forecastTempC < 2.0);
    assert.ok(coldForecast.details.preheatInfo.requiredLeadMin > mild.details.preheatInfo.requiredLeadMin);
    assert.equal(coldForecast.reasonCode, "preheat");
    assert.equal(coldForecast.desiredTargetC, 21.0);
  });

  it("triggers Open Window early via Temperature + Humidity sensor fusion without false positives", () => {
    const now = Date.now();
    // Seed 3-minute-old baseline in buffer (21.11°C, 43.7% RH)
    engine.tempBuffers.set(1, [
      { ts: now - 3 * 60 * 1000, tempC: 21.11, humidityPct: 43.7, targetC: 21.0, mode: "heat" },
    ]);

    // 1. Moderate -0.45°C drop with stable humidity (43.5%) should NOT false-trigger
    matter.state.temperatureC = 20.66;
    matter.state.humidityPct = 43.5;
    engine.checkOpenWindow(matter.state, 1);
    assert.equal(engine.openWindow, null);

    // 2. Same -0.45°C drop paired with sharp -3.4% RH drop (43.7% -> 40.3%) SHOULD trigger immediately
    matter.state.humidityPct = 40.3;
    engine.recordTempSample(matter.state, 1);
    engine.checkOpenWindow(matter.state, 1);
    assert.ok(engine.openWindow);
    assert.equal(engine.openWindow.triggerType, "temp_humidity");
    assert.equal(engine.openWindow.dropC, 0.45);
    assert.ok(engine.openWindow.humidityDeltaPct <= -3.0);
    assert.equal(engine.computeDecision(1).desiredMode, "off");

    // 3. Startup seeding from SQLite restores recent buffer cleanly across restarts
    db.insertReading({ ts: now - 2 * 60 * 1000, node_id: 1, indoor_c: 21.2, target_c: 21.0, humidity_pct: 45.0, mode: "heat", heating_inferred: 0, outdoor_c: 7.0 });
    engine.tempBuffers.clear();
    engine.seedTempBuffersFromDb(now);
    assert.equal(engine.getTempBuffer(1).length, 1);
    assert.equal(engine.getTempBuffer(1)[0].tempC, 21.2);
  });

  it("rejects cross-device mDNS matches when ARP maps the IP to another phone's MAC", () => {
    const arp = [{ ip: "192.168.1.20", mac: "aa:bb:cc:dd:ee:02", state: "REACHABLE" }];
    const phone1 = { mac: "aa:bb:cc:dd:ee:01", mdnsMatch: "Galaxy S25" };
    const phone2 = { mac: "aa:bb:cc:dd:ee:02", mdnsMatch: "Galaxy S25" };

    assert.equal(isMdnsMatchEligible({ match: { ip: "192.168.1.20" }, dev: phone1, arp }), false);
    assert.equal(isMdnsMatchEligible({ match: { ip: "192.168.1.20" }, dev: phone2, arp }), true);
    assert.equal(isMdnsMatchEligible({ match: { ip: "192.168.1.10" }, dev: phone1, arp }), true);
  });
});

describe("Schedule Suggestions, Grid Carbon Shifting & Maintenance Reminders", () => {
  it("detects recurring manual boosts and builds a transparent schedule suggestion", () => {
    const events = [
      { ts: Date.parse("2026-12-14T21:20:00Z"), category: "boost", title: "Living Room: Boost 22.0°C", detail: "" },
      { ts: Date.parse("2026-12-15T21:15:00Z"), category: "manual", title: "Living Room: Target set to 22.0°C", detail: "" },
      { ts: Date.parse("2026-12-16T21:25:00Z"), category: "boost", title: "Living Room: Boost 22.0°C", detail: "" },
    ];
    const sugs = computeScheduleSuggestions({ events, schedules: DEFAULT_CONFIG.schedules, timezone: "Europe/London" });
    assert.equal(sugs.length, 1);
    assert.equal(sugs[0].scheduleKey, "weekday");
    assert.equal(sugs[0].suggestedTargetC, 22.0);
  });

  it("shifts heating +0.5°C during low-carbon / cheap windows and -0.5°C during peak windows", () => {
    const cfg = { enabled: true, preheatBoostC: 0.5, peakTrimC: 0.5, lowCarbonThresholdGco2: 140, highCarbonThresholdGco2: 240 };
    const green = computeGridShift({ gridData: { currentGco2: 95, index: "low" }, gridCfg: cfg, localHour: 13 });
    assert.equal(green.deltaC, 0.5);
    assert.equal(green.state, "preheat");

    const dirty = computeGridShift({ gridData: { currentGco2: 280, index: "high" }, gridCfg: cfg, localHour: 17 });
    assert.equal(dirty.deltaC, -0.5);
    assert.equal(dirty.state, "coast");
  });

  it("tracks annual boiler service due date and cumulative runtime radiator checks", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    const status = computeMaintenanceStatus({
      maintenanceCfg: { enabled: true, lastServiceDate: "2025-12-25", serviceIntervalMonths: 12, bleedCheckHours: 500, lastBleedHours: 0 },
      totalHeatingHours: 520,
      now,
    });
    assert.equal(status.serviceDue, true);
    assert.equal(status.bleedCheckDue, true);
    assert.ok(status.daysUntilService <= 30);
  });
});

describe("Air Health Dew-Point Physics, Energy Cost & Push Notifications", () => {
  it("classifies healthy indoor air vs high condensation / mould risk on cold walls", () => {
    const healthy = computeAirHealth({ indoorC: 21.0, humidityPct: 48, outdoorC: 8.0, isTopFloor: true });
    assert.equal(healthy.riskLevel, "low");
    assert.ok(healthy.dewPointC < healthy.estWallTempC);

    const damp = computeAirHealth({ indoorC: 19.0, humidityPct: 72, outdoorC: 1.0, isTopFloor: true });
    assert.equal(damp.riskLevel, "high");
    assert.ok(damp.wallRhPct >= 80);
  });

  it("calculates gas cost, kWh, condensing savings, and Away/Open-Window savings", () => {
    const cfg = deepMerge(DEFAULT_CONFIG, {
      energy: { tariffMode: "fixed", unitRatePence: 6.24, boilerOutputKw: 6.0, currencySymbol: "£" },
    });
    const svc = new EnergyCostService(() => cfg);
    const t0 = Date.now() - 3600 * 1000;
    const readings = [
      { ts: t0, reason: "away" },
      { ts: t0 + 5 * 60000, reason: "away" },
      { ts: t0 + 10 * 60000, reason: "open_window" },
      { ts: t0 + 15 * 60000, reason: "open_window" },
    ];
    const res = svc.computeEnergySummary({
      summary: { heatingMinutes: 120 },
      readings,
      thermal: { estimatedEfficiencyPct: 91 },
    });
    assert.equal(res.estKwh, 12);
    assert.equal(res.estCost, Number(((12 * 6.24) / 100).toFixed(2)));
    assert.ok(res.standingChargeGbp > 0);
    assert.ok(res.totalWithStandingGbp > res.estCost);
    assert.ok(res.condensingSavedGbp > 0);
    assert.ok(res.automationSavedGbp > 0);
    assert.equal(res.totalSavedGbp, Number((res.condensingSavedGbp + res.automationSavedGbp).toFixed(2)));
  });

  it("evaluates 3-band static Time-of-Use electricity windows (Green / Amber / Red) accurately", () => {
    const cfg = deepMerge(DEFAULT_CONFIG, {
      energy: {
        tariffMode: "tou_static",
        tou: {
          enabled: true,
          name: "3-Band ToU",
          standingChargePence: 36.06,
          greenStart: "23:00",
          greenEnd: "06:00",
          greenRatePence: 16.85,
          amberRatePence: 24.65,
          redStart: "16:00",
          redEnd: "19:00",
          redRatePence: 45.85,
        },
      },
    });
    const svc = new EnergyCostService(() => cfg);

    const green = svc.getActiveElectricityBand(new Date("2026-12-19T02:30:00Z"));
    assert.equal(green.band, "green");
    assert.equal(green.ratePence, 16.85);

    const amber = svc.getActiveElectricityBand(new Date("2026-12-19T12:00:00Z"));
    assert.equal(amber.band, "amber");
    assert.equal(amber.ratePence, 24.65);

    const red = svc.getActiveElectricityBand(new Date("2026-12-19T17:30:00Z"));
    assert.equal(red.band, "red");
    assert.equal(red.ratePence, 45.85);

    const shiftRed = computeGridShift({
      gridData: null,
      gridCfg: { enabled: true, preheatBoostC: 0.5, peakTrimC: 0.5 },
      energyTariff: svc.getActiveUnitRatePence(new Date("2026-12-19T17:30:00Z")),
      localHour: 17,
    });
    assert.equal(shiftRed.state, "coast");
    assert.equal(shiftRed.deltaC, -0.5);
  });

  it("enforces disabled checks, channel validation, and cooldown deduplication in NotificationService", async () => {
    let cfg = deepMerge(DEFAULT_CONFIG, { notifications: { enabled: false } });
    const svc = new NotificationService(() => cfg, null, {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    const skippedDisabled = await svc.notify({ eventType: "boilerFault", title: "Test", message: "Msg" });
    assert.equal(skippedDisabled.skipped, "disabled");

    cfg = deepMerge(DEFAULT_CONFIG, {
      notifications: {
        enabled: true,
        ntfy: { enabled: true, topicUrl: "https://ntfy.sh/unbound-heat-unit-test", token: "" },
      },
    });

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: true, status: 200 };
    };
    try {
      const first = await svc.notify({ eventType: "boilerFault", title: "Fault", message: "Check boiler", cooldownMinutes: 60 });
      assert.equal(first.sent, true);
      assert.equal(fetchCalls, 1);

      const second = await svc.notify({ eventType: "boilerFault", title: "Fault", message: "Check boiler", cooldownMinutes: 60 });
      assert.equal(second.skipped, "cooldown");
      assert.equal(fetchCalls, 1);

      // Telegram URL must preserve literal ':' (never %3A), reject malformed tokens, and retry once on transient TLS disconnects
      const seenUrls = [];
      let tgAttempt = 0;
      globalThis.fetch = async (url) => {
        seenUrls.push(String(url));
        tgAttempt++;
        if (tgAttempt === 1) {
          throw new Error("Client network socket disconnected before secure TLS connection was established");
        }
        return { ok: true, status: 200 };
      };
      const tgOk = await svc.sendTelegram(
        { botToken: "9012345678:AAH_test-token_12345", chatId: "335995216" },
        { title: "Test", message: "Hello", severity: "info" }
      );
      assert.equal(tgOk.ok, true, "Transient TLS disconnect must recover on automatic retry");
      assert.equal(tgAttempt, 2);
      assert.equal(seenUrls[0], "https://api.telegram.org/bot9012345678:AAH_test-token_12345/sendMessage");
      assert.ok(!seenUrls[0].includes("%3A"), "Telegram bot token colon must not be percent-encoded");

      // Malformed / path-injection bot tokens must be rejected locally without hitting the network
      let badCalls = 0;
      globalThis.fetch = async () => { badCalls++; return { ok: true, status: 200 }; };
      const tgBad = await svc.sendTelegram(
        { botToken: "9012345678:AAH/../getUpdates", chatId: "335995216" },
        { title: "Test", message: "Hello", severity: "info" }
      );
      assert.equal(tgBad.ok, false);
      assert.match(tgBad.error, /Invalid bot token format/);
      assert.equal(badCalls, 0);

      // HTTP 401 must NOT trigger retry
      let authCalls = 0;
      globalThis.fetch = async () => { authCalls++; return { ok: false, status: 401 }; };
      const tg401 = await svc.sendTelegram(
        { botToken: "9012345678:AAH_wrong_token", chatId: "335995216" },
        { title: "Test", message: "Hello", severity: "info" }
      );
      assert.equal(tg401.ok, false);
      assert.equal(tg401.error, "HTTP 401");
      assert.equal(authCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("parses Glowmarkt Bright readings, prices 3-band ToU electricity, calibrates boiler kW, and computes HTC", () => {
    const resIds = extractGlowmarktResources([
      {
        resources: [
          { resourceId: "gas-res-123", classifier: "gas.consumption", name: "gas consumption" },
          { resourceId: "elec-res-456", classifier: "electricity.consumption", name: "electricity consumption" },
        ],
      },
    ]);
    assert.equal(resIds.gasResourceId, "gas-res-123");
    assert.equal(resIds.elecResourceId, "elec-res-456");

    const parsed = parseGlowmarktReadings({
      data: [
        [1797811200, 1.5],
        ["2026-12-21T07:30:00Z", 2.25],
        ["bad", -1],
      ],
    });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].ts, 1797811200000);
    assert.equal(parsed[1].kwh, 2.25);

    const cfg = deepMerge(DEFAULT_CONFIG, {
      energy: {
        tou: {
          enabled: true,
          standingChargePence: 36.06,
          greenStart: "23:00",
          greenEnd: "06:00",
          greenRatePence: 16.85,
          amberRatePence: 24.65,
          redStart: "16:00",
          redEnd: "19:00",
          redRatePence: 45.85,
        },
      },
    });
    const energySvc = new EnergyCostService(() => cfg);
    const elecCost = computeElectricityMeterCost({
      readings: [
        { ts: Date.parse("2026-12-21T02:00:00Z"), kwh: 2.0 }, // Green: 33.70p
        { ts: Date.parse("2026-12-21T12:00:00Z"), kwh: 2.0 }, // Amber: 49.30p
        { ts: Date.parse("2026-12-21T17:30:00Z"), kwh: 1.0 }, // Red: 45.85p
      ],
      energyService: energySvc,
      energyCfg: cfg.energy,
      days: 1,
    });
    assert.equal(elecCost.kwh, 5.0);
    assert.equal(elecCost.bands.greenKwh, 2.0);
    assert.equal(elecCost.bands.amberKwh, 2.0);
    assert.equal(elecCost.bands.redKwh, 1.0);
    assert.equal(elecCost.unitCostGbp, 1.29);
    assert.equal(elecCost.standingGbp, 0.36);

    // Boiler output calibration: 4 clean ~5.0 kW slots + 1 hot-water outlier (12 kW) -> median ~5.0 kW
    const baseSlot = Math.floor(Date.parse("2026-12-21T06:00:00Z") / 1800000) * 1800000;
    const thReadings = [];
    const gasMeter = [];
    const slotKwhs = [2.4, 2.5, 2.6, 2.5, 6.0];
    for (let s = 0; s < slotKwhs.length; s++) {
      const slotStart = baseSlot + s * 1800000;
      gasMeter.push({ ts: slotStart, kwh: slotKwhs[s] });
      for (let m = 0; m <= 30; m += 2) {
        thReadings.push({ ts: slotStart + m * 60000, indoor_c: 20.5, outdoor_c: 6.5, heating_inferred: 1 });
      }
    }
    const cal = calibrateBoilerOutputKw({ gasMeterReadings: gasMeter, thermostatReadings: thReadings });
    assert.equal(cal.sampleIntervals, 5);
    assert.equal(cal.calibratedKw, 5.0);

    // Empirical HTC across 24 hours (48 half-hour slots)
    const htcBase = Date.parse("2026-12-20T00:00:00Z");
    const htcGas = [];
    const htcTh = [];
    for (let i = 0; i < 48; i++) {
      htcGas.push({ ts: htcBase + i * 1800000, kwh: 0.55 });
    }
    for (let m = 0; m <= 24 * 60; m += 5) {
      htcTh.push({ ts: htcBase + m * 60000, indoor_c: 20.5, outdoor_c: 6.5, heating_inferred: 0 });
    }
    const htc = computeEmpiricalHTC({ gasMeterReadings: htcGas, thermostatReadings: htcTh, boilerEfficiencyPct: 91 });
    assert.ok(htc.htcWPerK >= 50 && htc.htcWPerK <= 85);
    assert.equal(htc.avgDeltaTC, 14.0);
  });

  it("syncs Glowmarkt Bright readings, persists resource IDs, and redacts password in public config", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-heat-sm-"));
    const db = new ThermostatDB(path.join(tmpDir, "test.db"));
    try {
      const matter = new MockMatter();
      const weather = new MockWeather();
      const presence = new MockPresence();
      const mockFetch = async (url) => {
        const u = String(url);
        if (u.endsWith("/auth")) {
          return { ok: true, status: 200, json: async () => ({ token: "jwt-abc", exp: Math.floor(Date.now() / 1000) + 3600 }) };
        }
        if (u.endsWith("/virtualentity")) {
          return {
            ok: true,
            status: 200,
            json: async () => [{
              resources: [
                { resourceId: "gas-id-1", classifier: "gas.consumption", name: "gas consumption" },
                { resourceId: "elec-id-2", classifier: "electricity.consumption", name: "electricity consumption" },
              ],
            }],
          };
        }
        if (u.includes("/resource/gas-id-1/readings")) {
          return { ok: true, status: 200, json: async () => ({ data: [[Math.floor((Date.now() - 3600000) / 1000), 1.8]] }) };
        }
        if (u.includes("/resource/elec-id-2/readings")) {
          return { ok: true, status: 200, json: async () => ({ data: [[Math.floor((Date.now() - 3600000) / 1000), 0.7]] }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
      };

      const energy = new EnergyCostService(() => db.getConfig());
      let engine;
      const sm = new SmartMeterService({
        getConfig: () => engine.getConfig(),
        saveConfig: (p) => engine.saveSmartMeterPatch(p),
        db,
        energyService: energy,
        fetchImpl: mockFetch,
      });
      engine = new HeatingAutomationEngine({ db, matter, weather, presence, energy, smartMeter: sm });

      engine.updateConfig({
        smartMeter: { enabled: true, username: "user@example.com", password: "super-secret-password" },
      });

      const pub = engine.getFullStatus();
      assert.equal(pub.config.smartMeter.password, "");
      assert.equal(pub.config.smartMeter.hasPassword, true);

      // Saving unrelated smartMeter field with blank password preserves stored secret
      engine.updateConfig({ smartMeter: { enabled: true, username: "user@example.com", password: "" } });
      assert.equal(engine.getConfig().smartMeter.password, "super-secret-password");

      const res = await sm.syncNow({ days: 1 });
      assert.equal(res.ok, true);
      assert.equal(res.gasIntervals, 1);
      assert.equal(res.elecIntervals, 1);
      assert.equal(engine.getConfig().smartMeter.gasResourceId, "gas-id-1");
      assert.equal(engine.getConfig().smartMeter.elecResourceId, "elec-id-2");

      const status = engine.getFullStatus();
      assert.equal(status.smartMeter24h.gas.kwh, 1.8);
      assert.equal(status.smartMeter24h.electricity.kwh, 0.7);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API Integration & Security", () => {
  let tmpDir;
  let db;
  let matter;
  let weather;
  let presence;
  let engine;
  let app;
  let baseUrl;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-heat-http-"));
    db = new ThermostatDB(path.join(tmpDir, "http.db"));
    matter = new MockMatter({ temperatureC: 20.5, targetC: 21.0, mode: "heat" });
    matter.nodeId = 1;
    matter.getAllNodes = () => [{ ...matter.state, nodeId: 1 }];
    matter.removeNode = async (id) => ({ ok: true, removedNodeId: id });
    weather = new MockWeather(null);
    presence = new MockPresence(true);
    const notifications = new NotificationService(() => engine.getConfig(), db);
    engine = new HeatingAutomationEngine({ db, matter, weather, presence, notifications });
    app = createAppServer({ db, matter, weather, presence, engine, notifications, apiToken: "secret-test-token" });
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  });

  afterEach(async () => {
    engine.stop();
    app.closeAll();
    await new Promise((resolve) => app.server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces Bearer token auth when UNBOUND_HEAT_TOKEN is configured", async () => {
    const unauth = await fetch(`${baseUrl}/api/status`);
    assert.equal(unauth.status, 401);

    const auth = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(auth.status, 200);
  });

  it("handles PUT /api/config and preserves sibling fields", async () => {
    const res = await fetch(`${baseUrl}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
      },
      body: JSON.stringify({ flatProfile: { boilerFlowTempC: 56 } }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.config.flatProfile.boilerFlowTempC, 56);
    assert.equal(json.config.temperatures.dayC, 21.0);
  });

  it("blocks cross-origin CSRF POST requests and invalid numeric payloads", async () => {
    const csrf = await fetch(`${baseUrl}/api/target`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ targetC: 30 }),
    });
    assert.equal(csrf.status, 403);

    const badNum = await fetch(`${baseUrl}/api/target`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
      },
      body: JSON.stringify({ targetC: "not-a-number" }),
    });
    assert.equal(badNum.status, 400);
  });

  it("requires X-Confirm-Unpair header for DELETE /api/matter/nodes/:id", async () => {
    const denied = await fetch(`${baseUrl}/api/matter/nodes/1`, {
      method: "DELETE",
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(denied.status, 400);

    const allowed = await fetch(`${baseUrl}/api/matter/nodes/1`, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer secret-test-token",
        "X-Confirm-Unpair": "true",
      },
    });
    assert.equal(allowed.status, 200);
  });

  it("blocks path traversal on static files and supports HEAD on manifest.json", async () => {
    const trav = await fetch(`${baseUrl}/%2e%2e/package.json`);
    assert.equal(trav.status, 404);

    const head = await fetch(`${baseUrl}/manifest.json`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get("content-length")) > 0);
  });

  it("exposes airHealth, watchdog, and energy metrics and handles POST /api/notifications/test", async () => {
    const stRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.ok(st.airHealth && Number.isFinite(st.airHealth.dewPointC));
    assert.ok(st.watchdog && st.watchdog.enabled === true);
    assert.ok(st.energy24h && st.energy7d);

    const histRes = await fetch(`${baseUrl}/api/history?hours=24`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.ok(hist.energy && Number.isFinite(hist.energy.estCost));

    // Without any channel configured -> 400 with clear error
    const noCh = await fetch(`${baseUrl}/api/notifications/test`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
      },
      body: JSON.stringify({}),
    });
    assert.equal(noCh.status, 400);
  });

  it("authenticates POST /api/presence/arriving via scoped webhook secret and supports Holiday & Maintenance endpoints", async () => {
    engine.updateConfig({ presence: { arrivalWebhookSecret: "gps-hook-123" } });

    const denied = await fetch(`${baseUrl}/api/presence/arriving`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": "wrong" },
      body: JSON.stringify({ minutesAway: 15 }),
    });
    assert.equal(denied.status, 401);

    const ok = await fetch(`${baseUrl}/api/presence/arriving`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": "gps-hook-123" },
      body: JSON.stringify({ minutesAway: 15, person: "Shortcut" }),
    });
    assert.equal(ok.status, 200);
    const arrJson = await ok.json();
    assert.equal(arrJson.preArrival.person, "Shortcut");

    const hol = await fetch(`${baseUrl}/api/holiday`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({ returnAt: new Date(Date.now() + 86400000).toISOString() }),
    });
    assert.equal(hol.status, 200);
    const holJson = await hol.json();
    assert.equal(holJson.config.mode.activeMode, "holiday");
    assert.ok(holJson.config.mode.holidayReturnAt);

    // Timed Operating Modes via POST /api/mode (durationMinutes, next_block, validation, auto-expiry, GET /api/empc/plan?nodeId=)
    const timedEco = await fetch(`${baseUrl}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({ mode: "eco", durationMinutes: 180 }),
    });
    assert.equal(timedEco.status, 200);
    const timedEcoJson = await timedEco.json();
    assert.equal(timedEcoJson.config.mode.activeMode, "eco");
    assert.equal(timedEcoJson.config.mode.holidayReturnAt, null);
    assert.ok(timedEcoJson.config.mode.modeUntil);
    assert.match(timedEcoJson.decision.reasonText, /resumes Auto in/i);

    const planWithNode = await fetch(`${baseUrl}/api/empc/plan?hours=12&nodeId=1`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(planWithNode.status, 200);
    const planJson = await planWithNode.json();
    assert.equal(planJson.forecastMode, "eco");
    assert.equal(planJson.forecastModeUntil, timedEcoJson.config.mode.modeUntil);

    const badNodePlan = await fetch(`${baseUrl}/api/empc/plan?hours=12&nodeId=abc`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(badNodePlan.status, 400);

    const nextBlkOff = await fetch(`${baseUrl}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({ mode: "off", until: "next_block" }),
    });
    assert.equal(nextBlkOff.status, 200);
    const nextBlkJson = await nextBlkOff.json();
    assert.equal(nextBlkJson.config.mode.activeMode, "off");
    assert.ok(Date.parse(nextBlkJson.config.mode.modeUntil) > Date.now());
    assert.match(nextBlkJson.decision.reasonText, /Heating turned Off · resumes Auto in/i);

    // Invalid duration & past expiry must be rejected with HTTP 400
    const badDur = await fetch(`${baseUrl}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({ mode: "eco", durationMinutes: 2 }),
    });
    assert.equal(badDur.status, 400);

    const pastUntil = await fetch(`${baseUrl}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({ mode: "eco", until: new Date(Date.now() - 60000).toISOString() }),
    });
    assert.equal(pastUntil.status, 400);

    // Auto-expiry in computeDecision reverts timed mode back to "auto" when now >= modeUntil
    const expireTs = Date.parse(nextBlkJson.config.mode.modeUntil) + 5000;
    const expiredDec = engine.computeDecision(1, expireTs, { dryRun: false });
    assert.notEqual(expiredDec.reasonCode, "system_off");
    assert.equal(engine.getConfig().mode.activeMode, "auto");
    assert.equal(engine.getConfig().mode.modeUntil, null);

    const ack = await fetch(`${baseUrl}/api/maintenance/ack-bleed`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({}),
    });
    assert.equal(ack.status, 200);
  });

  it("exports readings as CSV and round-trips full JSON backup & restore cleanly", async () => {
    db.insertReading({ ts: Date.now(), node_id: 1, indoor_c: 20.6, target_c: 21.0, humidity_pct: 48, mode: "heat", heating_inferred: 1, outdoor_c: 7.2 });
    db.addThermalSample("heatup", 1.75, 13.4, 15, 0, 58);

    const csvRes = await fetch(`${baseUrl}/api/export/readings.csv`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.startsWith("timestamp_iso,ts_ms,node_id,indoor_c"));
    assert.ok(csvText.includes("20.6,21,48,heat,1,7.2"));

    const bakRes = await fetch(`${baseUrl}/api/backup`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(bakRes.status, 200);
    const backup = await bakRes.json();
    assert.equal(backup.format, "unbound-heat-backup");
    assert.equal(backup.readings.length, 1);
    assert.equal(backup.thermal_samples.length, 1);

    // Missing confirmation header -> 400
    const denied = await fetch(`${baseUrl}/api/backup/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify(backup),
    });
    assert.equal(denied.status, 400);

    // Mutate config then restore backup -> original config, readings & thermal samples restored
    engine.updateConfig({ flatProfile: { boilerFlowTempC: 70 } });
    const restRes = await fetch(`${baseUrl}/api/backup/restore`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
        "X-Confirm-Restore": "true",
      },
      body: JSON.stringify(backup),
    });
    assert.equal(restRes.status, 200);
    const restJson = await restRes.json();
    assert.equal(restJson.restored.readings, 1);
    assert.equal(restJson.restored.thermalSamples, 1);
    assert.equal(engine.getConfig().flatProfile.boilerFlowTempC, 58);

    // GET /api/history?range=today filters out yesterday's readings and keeps today's
    const histNow = Date.now();
    db.insertReading({
      ts: histNow - 30 * 3600 * 1000,
      node_id: 1,
      indoor_c: 18.0,
      target_c: 17.5,
      humidity_pct: 50,
      mode: "heat",
      heating_inferred: 0,
      outdoor_c: 5.0,
    });
    const todayRes = await fetch(`${baseUrl}/api/history?range=today&nodeId=1`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(todayRes.status, 200);
    const todayJson = await todayRes.json();
    assert.equal(todayJson.range, "today");
    assert.ok(todayJson.sinceMs <= Date.now());
    assert.ok(todayJson.readings.every((r) => r.ts >= todayJson.sinceMs && r.indoor_c === 20.6));
    assert.ok(todayJson.readings.length >= 1);
  });

  it("handles malformed Host header, /healthz, /metrics, /api/diagnostics, and session cookie auth", async () => {
    // 1. Malformed Host header returns 400 without crashing the server
    const badHostStatus = await new Promise((resolve, reject) => {
      const u = new URL(baseUrl);
      const req = http.request({ hostname: u.hostname, port: u.port, path: "/healthz", headers: { Host: "bad:port" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHostStatus, 400);

    // 2. /healthz is unauthenticated and reports ok
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    const hzJson = await hz.json();
    assert.equal(hzJson.ok, true);
    assert.equal(typeof hzJson.uptimeSec, "number");

    // 3. /metrics is auth-gated and returns Prometheus exposition text
    assert.equal((await fetch(`${baseUrl}/metrics`)).status, 401);
    const metRes = await fetch(`${baseUrl}/metrics`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(metRes.status, 200);
    const metText = await metRes.text();
    assert.ok(metText.includes("unbound_heat_uptime_seconds"));

    // 4. /api/auth/login issues HttpOnly session cookie, works on /api/diagnostics with secrets redacted
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong" }),
    });
    assert.equal(badLogin.status, 401);

    engine.updateConfig({
      notifications: {
        ntfy: { token: "ntfy-secret-123" },
        telegram: { botToken: "tg-secret-456" },
        webhook: { url: "https://discord.com/api/webhooks/123/abc" },
      },
      presence: { arrivalWebhookSecret: "hook-secret-789" },
      smartMeter: { password: "sm-password-000" },
    });

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "secret-test-token" }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie") || "";
    assert.ok(setCookie.includes("uh_session="));
    assert.ok(setCookie.includes("HttpOnly"));
    const cookiePair = setCookie.split(";")[0];

    const diagRes = await fetch(`${baseUrl}/api/diagnostics`, { headers: { Cookie: cookiePair } });
    assert.equal(diagRes.status, 200);
    const diagJson = await diagRes.json();
    assert.equal(diagJson.config.notifications.ntfy.token, "");
    assert.equal(diagJson.config.notifications.ntfy.hasToken, true);
    assert.equal(diagJson.config.notifications.telegram.botToken, "");
    assert.equal(diagJson.config.notifications.telegram.hasBotToken, true);
    assert.equal(diagJson.config.notifications.webhook.url, "");
    assert.equal(diagJson.config.notifications.webhook.hasUrl, true);
    assert.equal(diagJson.config.presence.arrivalWebhookSecret, "");
    assert.equal(diagJson.config.presence.hasArrivalWebhookSecret, true);
    assert.equal(diagJson.config.smartMeter.password, "");
    assert.equal(diagJson.config.smartMeter.hasPassword, true);

    // Blank PUT /api/config preserves saved secrets
    const keepRes = await fetch(`${baseUrl}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        notifications: { ntfy: { token: "" }, telegram: { botToken: "" }, webhook: { url: "" } },
        presence: { arrivalWebhookSecret: "" },
        smartMeter: { password: "" },
      }),
    });
    assert.equal(keepRes.status, 200);
    assert.equal(engine.getConfig().notifications.ntfy.token, "ntfy-secret-123");
    assert.equal(engine.getConfig().presence.arrivalWebhookSecret, "hook-secret-789");

    // 5. Logout clears session
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST" });
    assert.equal(logoutRes.status, 200);
    assert.ok((logoutRes.headers.get("set-cookie") || "").includes("Max-Age=0"));
  });

  it("neutralises CSV formula injection and round-trips AES-256-GCM encrypted backup over HTTP", async () => {
    db.insertReading({
      ts: Date.now(),
      node_id: 1,
      indoor_c: 20.5,
      target_c: 21.0,
      humidity_pct: 48,
      mode: "heat",
      heating_inferred: 1,
      reason: "=SUM(1,2)",
    });

    const csvRes = await fetch(`${baseUrl}/api/export/readings.csv`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes("'=SUM(1,2)"));

    const encRes = await fetch(`${baseUrl}/api/backup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
      body: JSON.stringify({ includeSecrets: true, passphrase: "super-strong-passphrase" }),
    });
    assert.equal(encRes.status, 200);
    const env = await encRes.json();
    assert.equal(env.format, "unbound-heat-encrypted-backup");

    // Wrong passphrase -> 400
    const badDec = await fetch(`${baseUrl}/api/backup/restore`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
        "X-Confirm-Restore": "true",
        "X-Backup-Passphrase": "wrong-passphrase",
      },
      body: JSON.stringify(env),
    });
    assert.equal(badDec.status, 400);

    // Correct passphrase -> 200
    const okDec = await fetch(`${baseUrl}/api/backup/restore`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
        "X-Confirm-Restore": "true",
        "X-Backup-Passphrase": "super-strong-passphrase",
      },
      body: JSON.stringify(env),
    });
    assert.equal(okDec.status, 200);
    const okJson = await okDec.json();
    assert.equal(okJson.restored.readings, 1);
  });

  it("supports bounded GET /api/history?date=YYYY-MM-DD with estimated and metered energy per day", async () => {
    const slotMs = 30 * 60 * 1000;
    const yestDate = new Date(Date.now() - 86400 * 1000).toISOString().slice(0, 10);
    const twoDaysAgoDate = new Date(Date.now() - 2 * 86400 * 1000).toISOString().slice(0, 10);
    const yestStart = Date.parse(`${yestDate}T00:00:00Z`);
    const twoDaysStart = Date.parse(`${twoDaysAgoDate}T00:00:00Z`);

    // Insert readings & meter data on two separate days
    for (let m = 60; m <= 120; m += 2) {
      db.insertReading({ ts: yestStart + m * 60000, node_id: 1, indoor_c: 20.4, target_c: 21.0, mode: "heat", heating_inferred: 1 });
      db.insertReading({ ts: twoDaysStart + m * 60000, node_id: 1, indoor_c: 19.1, target_c: 21.0, mode: "heat", heating_inferred: 0 });
    }
    db.upsertMeterReadings("gas", [
      { ts: yestStart + slotMs * 2, kwh: 3.2 },
      { ts: twoDaysStart + slotMs * 2, kwh: 9.9 },
    ], "glowmarkt");
    db.upsertMeterReadings("electricity", [
      { ts: yestStart + slotMs * 2, kwh: 0.45 },
      { ts: twoDaysStart + slotMs * 2, kwh: 1.5 },
    ], "glowmarkt");

    const yestRes = await fetch(`${baseUrl}/api/history?date=${yestDate}&nodeId=1`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(yestRes.status, 200);
    const yestJson = await yestRes.json();
    assert.equal(yestJson.date, yestDate);
    assert.ok(yestJson.readings.every((r) => r.indoor_c === 20.4));
    assert.ok(yestJson.energy.estKwh > 0);
    assert.equal(yestJson.smartMeter.gas.kwh, 3.2);
    assert.equal(yestJson.smartMeter.electricity.kwh, 0.45);
    assert.equal(yestJson.smartMeter.reconciliation.meteredGasKwh, 3.2);

    // Invalid format -> 400
    const badFmt = await fetch(`${baseUrl}/api/history?date=not-a-date`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(badFmt.status, 400);

    // Future date -> 400
    const futureDate = new Date(Date.now() + 2 * 86400 * 1000).toISOString().slice(0, 10);
    const badFut = await fetch(`${baseUrl}/api/history?date=${futureDate}`, {
      headers: { Authorization: "Bearer secret-test-token" },
    });
    assert.equal(badFut.status, 400);
  });
});

describe("Batch 1 safety, security, and persistence hardening", () => {
  it("validates config patches, rejects prototype pollution and non-RFC1918 IPs, and redacts secrets", () => {
    const base = deepMerge(DEFAULT_CONFIG, null);
    assert.equal(base.temperatures.dayC, DEFAULT_CONFIG.temperatures.dayC);

    const safe = validateConfigPatch({
      matter: { wsUrl: "ws://evil.example/ws", nodeId: 1 },
      presence: { devices: [{ id: "p1", name: "Phone", ip: "192.168.1.42", mac: "", enabled: true }] },
      temperatures: { frostMinC: 10, awayC: 6 },
      mode: { manualHoldMinutes: 9999 },
    });
    assert.equal("wsUrl" in safe.matter, false);
    assert.equal(safe.temperatures.awayC, 10);
    assert.equal(safe.mode.manualHoldMinutes, 1440);

    assert.throws(() => validateConfigPatch({
      presence: { devices: [{ id: "p1", name: "Bad", ip: "8.8.8.8", enabled: true }] },
    }), /private LAN IPv4/);

    const redacted = redactConfigSecrets(deepMerge(DEFAULT_CONFIG, {
      smartMeter: { password: "pw" },
      presence: { arrivalWebhookSecret: "sec" },
      notifications: { ntfy: { token: "tok" }, telegram: { botToken: "bot" }, webhook: { url: "https://x" } },
    }));
    assert.equal(redacted.smartMeter.password, "");
    assert.equal(redacted.smartMeter.hasPassword, true);
    assert.equal(redacted.presence.arrivalWebhookSecret, "");
    assert.equal(redacted.presence.hasArrivalWebhookSecret, true);
    assert.equal(redacted.notifications.ntfy.token, "");
    assert.equal(redacted.notifications.ntfy.hasToken, true);
    assert.equal(redacted.notifications.telegram.botToken, "");
    assert.equal(redacted.notifications.telegram.hasBotToken, true);
    assert.equal(redacted.notifications.webhook.url, "");
    assert.equal(redacted.notifications.webhook.hasUrl, true);
  });

  it("enforces Priority 0 frost guard even in System Off mode with hysteresis", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-frost-"));
    const db = new ThermostatDB(path.join(tmpDir, "frost.db"));
    const matter = new MockMatter({ temperatureC: 7.5, targetC: 21.0, mode: "off", available: true, connected: true });
    const weather = new MockWeather({ current: { tempC: 0.0, windKmh: 10, windDir: 0, directWm2: 0 } });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      engine.updateConfig({ mode: { activeMode: "off" }, temperatures: { frostMinC: 8.0 } });
      const d1 = engine.computeDecision(1);
      assert.equal(d1.reasonCode, "frost_guard");
      assert.equal(d1.desiredMode, "heat");
      assert.equal(d1.desiredTargetC, 8.5); // frostMinC + 0.5 so boiler clears hysteresis latch

      // Frost Guard is a MINIMUM floor: never caps higher Auto/Boost target down to 8.5°C!
      engine.updateConfig({ mode: { activeMode: "auto" }, temperatures: { frostMinC: 8.0, dayC: 21.0 } });
      const dAuto = engine.computeDecision(1);
      assert.equal(dAuto.desiredMode, "heat");
      assert.ok(dAuto.desiredTargetC >= 17.0, `Frost guard must not cap Auto target, got ${dAuto.desiredTargetC}`);

      // Back to Off mode: hysteresis stays active at 8.3°C and clears at 8.6°C
      engine.updateConfig({ mode: { activeMode: "off" }, temperatures: { frostMinC: 8.0 } });
      matter.state.temperatureC = 8.3;
      assert.equal(engine.computeDecision(1).reasonCode, "frost_guard");

      // Clears at 8.6°C (>= frostMinC + 0.5)
      matter.state.temperatureC = 8.6;
      assert.equal(engine.computeDecision(1).reasonCode, "system_off");
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("maintains O(1) heating_totals, passes quick_check, avoids TEMP B-TREE, and rejects invalid backup config", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-db-"));
    const db = new ThermostatDB(path.join(tmpDir, "db.db"));
    try {
      const t0 = Date.now() - 3 * 3600 * 1000;
      db.insertReading({ ts: t0, node_id: 1, indoor_c: 19.0, target_c: 21.0, mode: "heat", heating_inferred: 0 });
      db.insertReading({ ts: t0 + 5 * 60 * 1000, node_id: 1, indoor_c: 19.2, target_c: 21.0, mode: "heat", heating_inferred: 1 });
      db.insertReading({ ts: t0 + 10 * 60 * 1000, node_id: 1, indoor_c: 19.4, target_c: 21.0, mode: "heat", heating_inferred: 1 });
      db.insertReading({ ts: t0 + 15 * 60 * 1000, node_id: 1, indoor_c: 19.6, target_c: 21.0, mode: "heat", heating_inferred: 1 });
      assert.equal(db.getTotalHeatingHours(1), 0.25);

      const plan = db.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM readings WHERE node_id = ? AND ts >= ? ORDER BY ts ASC").all(1, t0);
      const planText = plan.map((r) => r.detail).join(" ");
      assert.ok(!planText.includes("TEMP B-TREE"), `Unexpected TEMP B-TREE in query plan: ${planText}`);

      assert.equal(db.runIntegrityCheck().ok, true);
      assert.throws(() => db.importBackup({ format: "unbound-heat-backup", version: 1, config: [] }), /Invalid Unbound Heat backup file/i);

      const env = encryptBackupPayload({ hello: "world" }, "correct-horse-battery");
      assert.deepEqual(decryptBackupPayload(env, "correct-horse-battery"), { hello: "world" });
      assert.throws(() => decryptBackupPayload(env, "wrong-pass"), /passphrase/i);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks SSRF private/metadata destinations, encodes UTF-8 ntfy headers, and persists cooldowns", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-notif-"));
    const db = new ThermostatDB(path.join(tmpDir, "notif.db"));
    const cfg = deepMerge(DEFAULT_CONFIG, {
      notifications: {
        enabled: true,
        ntfy: { enabled: true, topicUrl: "https://ntfy.sh/test-topic", token: "" },
      },
    });
    const origFetch = globalThis.fetch;
    let capturedHeaders = null;
    let fetchCalls = 0;
    globalThis.fetch = async (_url, opts) => {
      fetchCalls++;
      capturedHeaders = opts.headers;
      assert.equal(opts.redirect, "error");
      return { ok: true, status: 200 };
    };
    try {
      const blockedSvc = new NotificationService(
        () => deepMerge(DEFAULT_CONFIG, { notifications: { enabled: true, webhook: { enabled: true, url: "http://169.254.169.254/latest/meta-data/" } } }),
        db,
        { lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }] }
      );
      const blockedRes = await blockedSvc.notify({ eventType: "boilerFault", title: "SSRF", message: "test", force: true });
      assert.equal(blockedRes.sent, false);
      assert.equal(fetchCalls, 0);

      const svc1 = new NotificationService(() => cfg, db, {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const r1 = await svc1.notify({ eventType: "boilerFault", title: "Boiler Alert 🔥", message: "Check", cooldownMinutes: 60, dedupeKey: "persist-test" });
      assert.equal(r1.sent, true);
      assert.equal(fetchCalls, 1);
      assert.ok(String(capturedHeaders.Title || "").startsWith("=?UTF-8?B?"));

      // Fresh instance backed by same SQLite DB honours persisted cooldown
      const svc2 = new NotificationService(() => cfg, db, {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const r2 = await svc2.notify({ eventType: "boilerFault", title: "Boiler Alert 🔥", message: "Check", cooldownMinutes: 60, dedupeKey: "persist-test" });
      assert.equal(r2.skipped, "cooldown");
      assert.equal(fetchCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Batch 2 heating intelligence, Matter client, and smart-meter accuracy", () => {
  it("latches pre-heat, applies optimal stop, and maintains coast-in hysteresis", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-b2-"));
    const db = new ThermostatDB(path.join(tmpDir, "b2.db"));
    const matter = new MockMatter({ temperatureC: 19.0, targetC: 17.5, mode: "heat", available: true, connected: true });
    const weather = new MockWeather({
      current: { tempC: 5.0, windKmh: 15, windDir: 270, directWm2: 0 },
      exposure: { windHeatLossMultiplier: 1.2, solarGainActive: false },
    });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      // 1. Pre-heat latch holds even as room warms up close to target
      const tPre = Date.parse("2026-12-16T05:55:00Z"); // 50m before 06:45 21.0°C
      const d1 = engine.computeDecision(1, tPre);
      assert.equal(d1.reasonCode, "preheat");
      matter.state.temperatureC = 20.85; // neededRiseC shrinks to 0.15°C (< 0.2 threshold)
      const d2 = engine.computeDecision(1, tPre + 5 * 60000);
      assert.equal(d2.reasonCode, "preheat");
      assert.equal(d2.details.preheatInfo.latched, true);

      // 2. Optimal stop coasts into 22:30 Night block when warm and close to setback
      const tOpt = Date.parse("2026-12-16T22:18:00Z"); // 12m before 22:30 17.5°C
      matter.state.temperatureC = 20.9;
      const dOpt = engine.computeDecision(1, tOpt);
      assert.equal(dOpt.reasonCode, "optimal_stop");
      assert.equal(dOpt.desiredTargetC, 17.5);

      // 3. Coast-in 6-8 min slope + hysteresis latch
      const tCoast = Date.parse("2026-12-16T14:00:00Z");
      matter.state.temperatureC = 20.8;
      matter.state.mode = "heat";
      engine.tempBuffers.set(1, [
        { ts: tCoast - 7 * 60000, tempC: 20.6, targetC: 21.0, mode: "heat" },
        { ts: tCoast, tempC: 20.8, targetC: 21.0, mode: "heat" }, // +1.71°C/h
      ]);
      const c1 = engine.computeDecision(1, tCoast);
      assert.equal(c1.reasonCode, "coast_in");
      // Rate slows slightly to +0.5°C/h (below 0.8 engage, above 0.2 release) -> stays latched
      engine.tempBuffers.set(1, [
        { ts: tCoast - 5 * 60000, tempC: 20.76, targetC: 21.0, mode: "heat" },
        { ts: tCoast + 1 * 60000, tempC: 20.81, targetC: 21.0, mode: "heat" },
      ]);
      matter.state.temperatureC = 20.81;
      const c2 = engine.computeDecision(1, tCoast + 60000);
      assert.equal(c2.reasonCode, "coast_in");
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("guards open-window against mode-off, shower RH spikes, and post-clear retriggering", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-ow-"));
    const db = new ThermostatDB(path.join(tmpDir, "ow.db"));
    const matter = new MockMatter({ temperatureC: 21.0, humidityPct: 45, targetC: 21.0, mode: "heat", available: true, connected: true });
    const weather = new MockWeather({ current: { tempC: 6.0, humidityPct: 60, windKmh: 10, windDir: 0, directWm2: 0 } });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      const now = Date.now();
      // 1. Positive RH spike (shower steam) with -0.45°C drop should NOT trigger fusion
      engine.tempBuffers.set(1, [
        { ts: now - 3 * 60000, tempC: 21.2, humidityPct: 45.0, targetC: 21.0, mode: "heat" },
        { ts: now, tempC: 20.75, humidityPct: 51.0, targetC: 21.0, mode: "heat" },
      ]);
      matter.state.temperatureC = 20.75;
      matter.state.humidityPct = 51.0;
      engine.checkOpenWindow(matter.state, 1);
      assert.equal(engine.openWindow, null);

      // 2. Mode off guard
      engine.updateConfig({ mode: { activeMode: "off" } });
      matter.state.temperatureC = 19.5;
      engine.checkOpenWindow(matter.state, 1);
      assert.equal(engine.openWindow, null);

      // 3. After clearing open window, stale samples before openWindowClearedAt cannot retrigger
      engine.updateConfig({ mode: { activeMode: "auto" } });
      engine.openWindowClearedAt.set(1, now + 1000);
      engine.checkOpenWindow(matter.state, 1);
      assert.equal(engine.openWindow, null);
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tracks post-heatup overshoot across the gap < 0.8 transition", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-ovs-"));
    const db = new ThermostatDB(path.join(tmpDir, "ovs.db"));
    const matter = new MockMatter({ temperatureC: 19.5, targetC: 21.0, mode: "heat", available: true, connected: true });
    const weather = new MockWeather({ current: { tempC: 7.0, windKmh: 10, windDir: 0, directWm2: 0 } });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      engine.updateThermalLearning({ temperatureC: 19.5, targetC: 21.0, mode: "heat" });
      assert.ok(engine.lastHeatupInfo);
      // Intermediate step where gap = 0.5 (clears thermalTracker, preserves lastHeatupInfo)
      engine.updateThermalLearning({ temperatureC: 20.5, targetC: 21.0, mode: "heat" });
      assert.equal(engine.thermalTracker, null);
      assert.ok(engine.lastHeatupInfo);
      // Approaching target (gap = 0.1) starts overshootTracker!
      engine.updateThermalLearning({ temperatureC: 20.9, targetC: 21.0, mode: "heat" });
      assert.ok(engine.overshootTracker);
      assert.equal(engine.overshootTracker.baseTempC, 20.9);
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("applies Follow-Me deadband, eco compensation, and watchdog controlTempC tracking", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-fm-"));
    const db = new ThermostatDB(path.join(tmpDir, "fm.db"));
    const matter = new MockMatter({ temperatureC: 20.5, targetC: 21.0, mode: "heat", available: true, connected: true });
    matter.getAllSensors = () => [
      { nodeId: 1, available: true, temperatureC: 20.5 },
      { nodeId: 2, available: true, temperatureC: 20.3 }, // 0.2°C diff -> deadband keeps 0
    ];
    const weather = new MockWeather({ current: { tempC: 7.0, windKmh: 10, windDir: 0, directWm2: 0 } });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      engine.updateConfig({
        mode: { activeMode: "eco" },
        temperatures: { ecoC: 18.5 },
        sensorControl: { mode: "average", daySensorIds: [2], nightSensorIds: [2] },
      });
      const dSmall = engine.computeDecision(1);
      assert.equal(dSmall.details.followMe.compensationC, 0);

      // Now bedroom drops to 18.5°C -> +2.0°C compensation applies in Eco mode too
      matter.getAllSensors = () => [
        { nodeId: 1, available: true, temperatureC: 20.5 },
        { nodeId: 2, available: true, temperatureC: 18.5 },
      ];
      const dEco = engine.computeDecision(1);
      assert.equal(dEco.details.followMe.compensationC, 2.0);
      assert.equal(dEco.desiredTargetC, 20.5);

      // Watchdog frame-alignment (v2.6 C-3): when bedroom is already at 18.5°C uncompensated Eco target,
      // do NOT arm a false boiler-fault watch (effectiveTargetC = 20.5 - 2.0 = 18.5, gap = 0.0 < 0.8)
      const t0 = Date.now();
      matter.state.targetC = 20.5;
      engine.evaluateWatchdogs(t0);
      assert.equal(engine.heatingWatch.get(1), undefined);

      // When uncompensated target is actually 2.0°C above bedroom (20.5 vs 18.5), watch arms with controlTempC = 18.5°C
      matter.state.targetC = 22.5;
      engine.evaluateWatchdogs(t0);
      assert.equal(engine.heatingWatch.get(1)?.startTempC, 18.5);
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("splits gas vs electricity tariffs, caches Octopus Agile slots, handles Tracker validity, and uses outdoor dew point", async () => {
    let cfg = deepMerge(DEFAULT_CONFIG, {
      energy: {
        tariffMode: "octopus_agile",
        unitRatePence: 8.65,
        standingChargePence: 30.2,
        tou: { enabled: true, amberRatePence: 24.65, greenRatePence: 16.85, redRatePence: 45.85 },
      },
    });
    const svc = new EnergyCostService(() => cfg);
    const nowMs = Date.now();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("AGILE")) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { value_inc_vat: 32.5, valid_from: new Date(nowMs - 1800000).toISOString(), valid_to: new Date(nowMs + 1800000).toISOString() },
              { value_inc_vat: 11.2, valid_from: new Date(nowMs + 1800000).toISOString(), valid_to: new Date(nowMs + 3600000).toISOString() },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          results: [
            { value_inc_vat: 9.9, valid_from: new Date(nowMs + 3600000).toISOString(), valid_to: new Date(nowMs + 7200000).toISOString() },
            { value_inc_vat: 6.1, valid_from: new Date(nowMs - 3600000).toISOString(), valid_to: new Date(nowMs + 3600000).toISOString() },
          ],
        }),
      };
    };
    try {
      await svc.refreshTariff();
      // Gas strictly stays at 8.65p even when Agile electricity is 32.5p
      assert.equal(svc.getActiveGasUnitRatePence().unitRatePence, 8.65);
      // Electricity resolves exact slot from cache
      assert.equal(svc.getActiveElectricityUnitRatePence(new Date(nowMs)).unitRatePence, 32.5);
      assert.equal(svc.getActiveElectricityUnitRatePence(new Date(nowMs + 2400000)).unitRatePence, 11.2);

      // Summary awayMinutes overrides down-sampled readings array
      const eSum = svc.computeEnergySummary({
        summary: { heatingMinutes: 60, awayMinutes: 120, windowPausedMinutes: 30, optimalStopMinutes: 20 },
        readings: [],
        thermal: { estimatedEfficiencyPct: 91 },
        hours: 24,
      });
      assert.equal(eSum.unitRatePence, 8.65);
      assert.equal(eSum.awayMinutes, 120);
      assert.equal(eSum.windowPausedMinutes, 30);
      assert.equal(eSum.optimalStopMinutes, 20);
      assert.ok(eSum.automationSavedGbp > 0);

      // Octopus Tracker picks currently valid slot (6.1p, not future 9.9p)
      cfg = deepMerge(cfg, { energy: { tariffMode: "octopus" } });
      await svc.refreshTariff();
      assert.equal(svc.getActiveGasUnitRatePence().unitRatePence, 6.1);

      // Outdoor dew point advises extractor/dehumidifier when outdoor air is muggy
      const muggy = computeAirHealth({ indoorC: 20, humidityPct: 72, outdoorC: 17, outdoorHumidityPct: 95 });
      assert.equal(muggy.outdoorDrier, false);
      assert.ok(muggy.advice.includes("extractor"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("fixes weather null coercion, hyphenated walls, and unixtime parsing", async () => {
    const fc = computeForecastWindowWeather(
      { current: { tempC: 8, windKmh: 10, windDir: 180 }, upcoming: [{ temp_c: null, wind_kmh: null, wind_dir: null }, { temp_c: 6, wind_kmh: 20, wind_dir: 225 }] },
      { exposedWalls: ["South-West (long)"] },
      { minutesUntilTarget: 60, windowMinutes: 60 }
    );
    assert.equal(fc.tempC, 6);
    assert.equal(fc.windKmh, 20);

    const wSvc = new WeatherService(() => DEFAULT_CONFIG);
    const origFetch = globalThis.fetch;
    let seenUrl = "";
    globalThis.fetch = async (url) => {
      seenUrl = String(url);
      const t0 = Math.floor(Date.now() / 1000);
      return {
        ok: true,
        json: async () => ({
          current: { time: t0, temperature_2m: 9, relative_humidity_2m: 78, wind_speed_10m: 12, wind_direction_10m: 225 },
          hourly: {
            time: [t0 - 3600, t0, t0 + 3600],
            temperature_2m: [8, 9, 10],
            relative_humidity_2m: [80, 78, 75],
            wind_speed_10m: [10, 12, 14],
            wind_direction_10m: [225, 225, 225],
          },
        }),
      };
    };
    try {
      await wSvc.refresh();
      assert.ok(seenUrl.includes("timeformat=unixtime"));
      assert.equal(wSvc.getData().upcoming[0].humidity_pct, 78);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("rejects Glowmarkt .cost resources, chunks 14d syncs, and disaggregates DHW vs space heating", async () => {
    const resIds = extractGlowmarktResources([
      {
        resources: [
          { resourceId: "cost-gas", classifier: "gas.consumption.cost", name: "gas cost" },
          { resourceId: "real-gas", classifier: "gas.consumption", name: "gas consumption" },
          { resourceId: "cost-elec", classifier: "electricity.consumption.cost", name: "electricity cost" },
          { resourceId: "real-elec", classifier: "electricity.consumption", name: "electricity consumption" },
        ],
      },
    ]);
    assert.equal(resIds.gasResourceId, "real-gas");
    assert.equal(resIds.elecResourceId, "real-elec");

    const slot0 = Math.floor(Date.now() / 1800000) * 1800000 - 3600000;
    const gasMeterReadings = [
      { ts: slot0, kwh: 2.0 },
      { ts: slot0 + 1800000, kwh: 0.6 },
    ];
    const thReadings = [];
    for (let m = 0; m <= 28; m += 2) {
      thReadings.push({ ts: slot0 + m * 60000, heating_inferred: 1 });
    }
    for (let m = 0; m <= 28; m += 2) {
      thReadings.push({ ts: slot0 + 1800000 + m * 60000, heating_inferred: 0 });
    }
    const dis = disaggregateGasUsage({ gasMeterReadings, thermostatReadings: thReadings });
    assert.equal(dis.spaceHeatingKwh, 2.0);
    assert.equal(dis.dhwKwh, 0.6);
    assert.equal(dis.dhwPct, 23.1);

    // 14-day sync chunks into 2 windows <= 7 days
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-chunk-"));
    const db = new ThermostatDB(path.join(tmpDir, "sm.db"));
    const calls = [];
    const smSvc = new SmartMeterService({
      getConfig: () => deepMerge(DEFAULT_CONFIG, {
        smartMeter: { enabled: true, username: "u@example.com", password: "pw", gasResourceId: "real-gas", elecResourceId: "" },
      }),
      saveConfig: () => {},
      db,
      fetchImpl: async (url) => {
        calls.push(String(url));
        if (String(url).endsWith("/auth")) return { ok: true, json: async () => ({ token: "tok", exp: Math.floor(Date.now() / 1000) + 3600 }) };
        return { ok: true, json: async () => ({ data: [] }) };
      },
    });
    try {
      await smSvc.syncNow({ days: 14 });
      const readingCalls = calls.filter((u) => u.includes("/readings?"));
      assert.equal(readingCalls.length, 2);
    } finally {
      smSvc.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("hardens Matter client: ghost pruning, node_removed reassignment, stale flag, and QR payloads", async () => {
    const client = new MatterThermostatClient({ wsUrl: "ws://127.0.0.1:0", nodeId: 1 });
    client.nodes.set(1, { nodeId: 1, thermostatEp: 1, humidityEp: 2, available: true, lastReportAt: Date.now() - 2 * 3600000 });
    client.nodes.set(2, { nodeId: 2, thermostatEp: 1, humidityEp: 2, available: true, lastReportAt: Date.now() });
    assert.equal(client.getState(1).stale, true);
    assert.equal(client.getState(2).stale, false);

    // QR code commissioning normalises and accepts MT:... payloads
    let capturedArgs = null;
    client.sendCommand = async (cmd, args) => {
      if (cmd === "commission_with_code") capturedArgs = args;
      if (cmd === "remove_node") return {};
      return { node_id: 3, available: true, attributes: { "1/513/0": 2000 } };
    };
    await client.commissionWithCode("mt:y.3k9042c00ka0648g00");
    assert.equal(capturedArgs.code, "MT:Y.3K9042C00KA0648G00");

    // removeNode reassigns primary nodeId
    await client.removeNode(1);
    assert.equal(client.nodes.has(1), false);
    assert.equal(client.nodeId, 2);
    client.stop();
  });

  it("computes HDD performance, tariff replay, overheating advisor, hydraulic balance, and distinctDays >= 3", () => {
    // 3 nudges on SAME day -> rejected
    const sameDayEvents = [
      { ts: Date.parse("2026-12-14T21:10:00Z"), category: "boost", title: "Boost 22.0°C", detail: "" },
      { ts: Date.parse("2026-12-14T21:15:00Z"), category: "boost", title: "Boost 22.0°C", detail: "" },
      { ts: Date.parse("2026-12-14T21:20:00Z"), category: "boost", title: "Boost 22.0°C", detail: "" },
    ];
    assert.equal(computeScheduleSuggestions({ events: sameDayEvents, schedules: DEFAULT_CONFIG.schedules }).length, 0);

    // Safe merge deduplicates and clamps to frostMinC
    const merged = applyScheduleSuggestion(
      { weekday: [{ start: "21:00", targetC: 17.5, label: "Evening" }] },
      { scheduleKey: "weekday", startHHMM: "21:15", suggestedTargetC: 6.0, label: "Evening" },
      { frostMinC: 8.0 }
    );
    assert.equal(merged.weekday.length, 1);
    assert.equal(merged.weekday[0].targetC, 8.0);

    const hdd = computeHddPerformance({ summary: { hdd: 10 }, gasKwh: 30, floorAreaM2: 60 });
    assert.equal(hdd.available, true);
    assert.equal(hdd.kwhPerHdd, 3);
    assert.equal(hdd.whPerHddPerM2, 50);
    assert.equal(hdd.rating, "Good");

    const replay = computeTariffReplay({
      gasKwh: 100,
      gasDays: 7,
      elecReadings: [{ ts: Date.parse("2026-12-16T02:00:00Z"), kwh: 5 }, { ts: Date.parse("2026-12-16T17:00:00Z"), kwh: 5 }],
      elecDays: 7,
      energyCfg: DEFAULT_CONFIG.energy,
    });
    assert.equal(replay.electricity.available, true);
    assert.equal(replay.electricity.benchmarks.length, 3);
    assert.equal(replay.gas.available, true);

    const purge = computeOverheatingAdvisor({ indoorC: 24.5, outdoorC: 19.0, weather: { exposure: { currentDirectWm2: 300 } } });
    assert.equal(purge.active, true);
    assert.equal(purge.level, "night_purge");

    const hyd = computeHydraulicBalance({
      rooms: [
        { nodeId: 1, name: "Living", thermostat: { mode: "heat", temperatureC: 21.0, targetC: 21.0 } },
        { nodeId: 2, name: "Bedroom", thermostat: { mode: "heat", temperatureC: 18.5, targetC: 21.0 } },
      ],
      riseRatesByNode: new Map([[1, 1.0], [2, 0.3]]),
    });
    assert.equal(hyd.status, "check_suggested");
    assert.equal(hyd.rooms[1].flagged, true);
  });
});

describe("Batch 3 DCC watermark alignment, Tomorrow Override, explainability, and QA coverage", () => {
  it("trims trailing unpublished DCC zeros, computes aligned reconciliation, and flags awaitingDcc", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-dcc-"));
    const db = new ThermostatDB(path.join(tmpDir, "dcc.db"));
    try {
      const slotMs = 30 * 60 * 1000;
      const baseSlot = Math.floor((Date.now() - 12 * 3600000) / slotMs) * slotMs;
      const gasRaw = [
        { ts: baseSlot, kwh: 1.5 },
        { ts: baseSlot + slotMs, kwh: 2.0 },
        { ts: baseSlot + 2 * slotMs, kwh: 0 },
        { ts: baseSlot + 3 * slotMs, kwh: 0 },
      ];
      const elecRaw = [
        { ts: baseSlot, kwh: 0.2 },
        { ts: baseSlot + slotMs, kwh: 0.3 },
        { ts: baseSlot + 2 * slotMs, kwh: 0 },
        { ts: baseSlot + 3 * slotMs, kwh: 0 },
      ];
      const trimmed = trimTrailingUnpublishedSlots(gasRaw, elecRaw);
      assert.equal(trimmed.gas.length, 2);
      assert.equal(trimmed.electricity.length, 2);
      assert.equal(trimmed.watermarkTs, baseSlot + slotMs);

      // Verify pruneTrailingZeroMeterReadings removes stale zeros already stored in SQLite
      db.upsertMeterReadings("gas", gasRaw, "glowmarkt");
      db.upsertMeterReadings("electricity", elecRaw, "glowmarkt");
      const pruned = db.pruneTrailingZeroMeterReadings();
      assert.equal(pruned, 4);
      assert.equal(db.getLatestNonZeroMeterTs(), baseSlot + slotMs);

      // Add overlapping thermostat readings
      for (let m = 0; m <= 58; m += 2) {
        db.insertReading({
          ts: baseSlot + m * 60000,
          node_id: 1,
          indoor_c: 20.5,
          target_c: 21.0,
          mode: "heat",
          heating_inferred: m < 30 ? 1 : 0,
        });
      }

      const cfg = deepMerge(DEFAULT_CONFIG, { smartMeter: { enabled: true }, energy: { boilerOutputKw: 5.5, unitRatePence: 8.65, standingChargePence: 30.2 } });
      const energySvc = new EnergyCostService(() => cfg);
      const smSvc = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db, energyService: energySvc });

      const recent = smSvc.getMeteredSummary({ sinceMs: Date.now() - 2 * 3600000, hours: 2, nodeId: 1 });
      assert.equal(recent.awaitingDcc, true);
      assert.equal(recent.gas.standingGbp, 0);
      assert.equal(recent.electricity.standingGbp, 0);

      const aligned = smSvc.getMeteredSummary({ sinceMs: baseSlot - 3600000, hours: 24, nodeId: 1 });
      assert.equal(aligned.awaitingDcc, false);
      assert.equal(aligned.gas.coveredHours, 1);
      assert.ok(aligned.reconciliation);
      assert.equal(aligned.reconciliation.meteredGasKwh, 3.5);
      assert.ok(aligned.reconciliation.estGasKwh > 0);
      assert.ok(aligned.reconciliation.buckets.length >= 2);
      smSvc.stop();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Tomorrow Schedule Override with auto-clear and populates decision explainSteps", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-tom-"));
    const db = new ThermostatDB(path.join(tmpDir, "tom.db"));
    const matter = new MockMatter({ temperatureC: 20.5, targetC: 21.0, mode: "heat", available: true, connected: true });
    const weather = new MockWeather({ current: { tempC: 7.0, windKmh: 10, windDir: 0, directWm2: 0 } });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      await engine.setTomorrowOverride("wfh");
      assert.equal(engine.getConfig().mode.tomorrowSchedule, "wfh");
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(engine.getConfig().mode.tomorrowDate));

      // On tomorrow's date, schedule evaluation selects "wfh"
      const tomorrowNoon = new Date(Date.now() + 86400 * 1000);
      const ev = engine.getScheduleEvaluation(tomorrowNoon);
      assert.equal(ev.scheduleName, "wfh");

      // After tomorrow passes, auto-clears override
      const threeDaysLater = new Date(Date.now() + 3 * 86400 * 1000);
      engine.getScheduleEvaluation(threeDaysLater);
      assert.equal(engine.getConfig().mode.tomorrowSchedule, null);

      const dec = engine.computeDecision(1);
      assert.ok(Array.isArray(dec.details.explainSteps));
      assert.ok(dec.details.explainSteps.length >= 8);
      assert.ok(dec.details.explainSteps.some((s) => s.step === "Frost Guard"));
      assert.ok(dec.details.explainSteps.some((s) => s.step === "Base Schedule"));
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tests PresenceService end-to-end with mocked ARP, ping, mDNS, scanLanDevices, and stop()", async () => {
    const cfg = deepMerge(DEFAULT_CONFIG, {
      presence: {
        enabled: true,
        awayGraceMinutes: 15,
        devices: [
          { id: "p1", name: "Phone 1", ip: "192.168.1.10", mac: "aa:bb:cc:dd:ee:01", mdnsMatch: "", enabled: true },
          { id: "p2", name: "Phone 2", ip: "", mac: "aa:bb:cc:dd:ee:02", mdnsMatch: "pixel-9", enabled: true },
          { id: "p3", name: "Phone 3", ip: "192.168.1.30", mac: "", mdnsMatch: "", enabled: true },
        ],
      },
    });
    const arpOutput = [
      "192.168.1.10 dev wlan0 lladdr aa:bb:cc:dd:ee:01 REACHABLE",
      "192.168.1.20 dev wlan0 lladdr aa:bb:cc:dd:ee:02 STALE",
      "192.168.1.40 dev docker0 lladdr aa:bb:cc:dd:ee:99 REACHABLE",
    ].join("\n");
    const avahiOutput = [
      "+ wlan0 IPv4 pixel-9 _airplay._tcp local",
      "   hostname = [pixel-9.local]",
      "   address = [192.168.1.20]",
      "   txt = [\"model=Pixel\"]",
    ].join("\n");

    const svc = new PresenceService(() => cfg, {
      udpNudgeImpl: async () => {},
      execAsyncImpl: async (cmd, args) => {
        if (cmd === "ip") return { ok: true, stdout: arpOutput };
        if (cmd === "avahi-browse") return { ok: true, stdout: avahiOutput };
        if (cmd === "ping" && args.includes("192.168.1.20")) return { ok: true, stdout: "" };
        if (cmd === "ping" && args.includes("192.168.1.30")) return { ok: true, stdout: "" };
        return { ok: false, stdout: "" };
      },
    });
    const st = await svc.poll();
    assert.equal(st.isHome, true);
    assert.equal(st.devices[0].online, true);
    assert.ok(st.devices[0].method.includes("arp-mac"));
    assert.equal(st.devices[1].online, true);
    assert.equal(st.devices[1].method, "arp-mac+ping");
    assert.equal(st.devices[2].online, true);
    assert.equal(st.devices[2].method, "ping");

    // Concurrent LAN scans deduplicate into one promise
    const [scan1, scan2] = await Promise.all([svc.scanLanDevices(), svc.scanLanDevices()]);
    assert.equal(scan1.length, scan2.length);
    assert.ok(scan1.every((d) => d.ip !== "192.168.1.40"));
    assert.ok(scan1.some((d) => d.ip === "192.168.1.20" && d.names.includes("pixel-9")));

    svc.start();
    svc.stop();
    assert.equal(svc.stopped, true);
  });

  it("tests MatterThermostatClient WebSocket lifecycle, ghost pruning, override detection, and stale close guard", async () => {
    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      static OPEN = 1;
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        this.closed = false;
        sockets.push(this);
      }
      addEventListener(type, fn) { this.on(type, fn); }
      send(data) {
        const parsed = JSON.parse(data);
        this.sent.push(parsed);
        if (parsed.command === "start_listening") {
          queueMicrotask(() => {
            this.emit("message", {
              data: JSON.stringify({
                message_id: parsed.message_id,
                result: [
                  {
                    node_id: 1,
                    available: true,
                    attributes: {
                      "0/40/1": "tado",
                      "0/40/3": "Sensor X",
                      "1/513/0": 2050,
                      "1/513/18": 2100,
                      "1/513/28": 4,
                      "2/1029/0": 4800,
                    },
                  },
                  {
                    node_id: 5,
                    available: true,
                    attributes: { "0/40/1": "Aqara", "1/1026/0": 1850, "2/1029/0": 5200 },
                  },
                ],
              }),
            });
          });
        } else if (parsed.command === "write_attribute") {
          queueMicrotask(() => {
            this.emit("message", { data: JSON.stringify({ message_id: parsed.message_id, result: { status: 0 } }) });
          });
        } else if (parsed.command === "server_info") {
          queueMicrotask(() => {
            this.emit("message", { data: JSON.stringify({ message_id: parsed.message_id, result: { fabric_id: 1 } }) });
          });
        }
      }
      close() {
        this.closed = true;
        this.readyState = 3;
        this.emit("close");
      }
    }

    const client = new MatterThermostatClient({
      wsUrl: "ws://fake.local/ws",
      nodeId: 1,
      WebSocketImpl: FakeWebSocket,
      heartbeatMs: 50000,
      handshakeTimeoutMs: 5000,
      reconnectBaseMs: 5000,
    });
    // Seed ghost node 99 which should be pruned by start_listening
    client.nodes.set(99, { nodeId: 99, thermostatEp: 1, humidityEp: 2, available: true });

    let externalEvt = null;
    client.on("external_override", (e) => { externalEvt = e; });

    const readyP = new Promise((resolve) => client.once("ready", resolve));
    client.start();
    const ws1 = sockets[0];
    ws1.emit("open");
    ws1.emit("message", { data: JSON.stringify({ fabric_id: 1 }) });
    await readyP;

    assert.equal(client.nodes.has(99), false);
    assert.equal(client.nodes.has(1), true);
    assert.equal(client.sensors.has(5), true);
    assert.equal(client.getState(1).temperatureC, 20.5);

    // Controller write does NOT fire external_override
    await client.setTargetTemperature(22.0, { nodeId: 1 });
    ws1.emit("message", { data: JSON.stringify({ event: "attribute_updated", data: [1, "1/513/18", 2200] }) });
    assert.equal(externalEvt, null);

    // External wall adjustment DOES fire external_override
    ws1.emit("message", { data: JSON.stringify({ event: "attribute_updated", data: [1, "1/513/18", 2350] }) });
    assert.ok(externalEvt);
    assert.equal(externalEvt.value, 23.5);

    // Passive sensor update + mode switch
    ws1.emit("message", { data: JSON.stringify({ event: "attribute_updated", data: [5, "1/1026/0", 1790] }) });
    assert.equal(client.getAllSensors().find((s) => s.nodeId === 5).temperatureC, 17.9);
    await client.setSystemMode("off", { nodeId: 1 });
    assert.equal(client.getState(1).mode, "off");

    // node_removed cleans up passive sensor
    ws1.emit("message", { data: JSON.stringify({ event: "node_removed", data: 5 }) });
    assert.equal(client.sensors.has(5), false);

    // Stale close guard: reconnect, then emit close on old socket
    client.connect();
    const ws2 = sockets[1];
    assert.notEqual(ws1, ws2);
    ws1.emit("close");
    assert.equal(client.ws, ws2);
    client.stop();
  });

  it("fetches regional and forward 24h UK Grid Carbon Intensity in GridCarbonService", async () => {
    const svc = new GridCarbonService(() => deepMerge(DEFAULT_CONFIG, { location: { postcode: "SW1A 1AA" } }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      assert.ok(s.includes("/regional/intensity/") && s.includes("/fw24h/postcode/SW1A"));
      assert.ok(!s.includes("%3A"), `NESO API rejects URL-encoded colon (%3A), got ${s}`);
      return {
        ok: true,
        json: async () => ({
          data: {
            shortname: "London",
            data: [
              { from: "2026-12-21T12:00Z", to: "2026-12-21T12:30Z", intensity: { forecast: 112, index: "low" } },
              { from: "2026-12-21T12:30Z", to: "2026-12-21T13:00Z", intensity: { forecast: 100, index: "low" } },
              { from: "2026-12-21T13:00Z", to: "2026-12-21T13:30Z", intensity: { forecast: 150, index: "moderate" } },
              { from: "2026-12-21T13:30Z", to: "2026-12-21T14:00Z", intensity: { forecast: 260, index: "high" } },
            ],
          },
        }),
      };
    };
    try {
      const data = await svc.refresh();
      assert.equal(data.currentGco2, 112);
      assert.equal(data.regionName, "London");
      assert.equal(data.index, "low");
      // Sorted regional 24h curve = [100, 112, 150, 260]: p30 = sorted[floor(4*0.3)=1] = 112, p80 = sorted[3] = 260
      assert.equal(data.p30Gco2, 112);
      assert.equal(data.p80Gco2, 260);
      svc.stop();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("applies tilted solar irradiance, de-double-counted learned pre-heat, Night setback guard, avahi -p, secondary buffer seeding, and summer valve exercise", async () => {
    // 1. Tilted solar facade azimuth & global_tilted_irradiance preference
    assert.equal(computeSolarFacadeAzimuth({ exposedWalls: ["West (long)", "North (narrow)"] }), 90);
    assert.equal(computeSolarFacadeAzimuth({ exposedWalls: ["South (long)"] }), 0);
    assert.equal(computeSolarFacadeAzimuth({ exposedWalls: ["East (long)"] }), -90);

    const tiltedExp = computeFlatExposure(
      { wind_speed_10m: 5, wind_direction_10m: 180, direct_radiation: 120, global_tilted_irradiance: 340, shortwave_radiation: 200 },
      [],
      { exposedWalls: ["West (long)"], westSolarGainEnabled: true, westSolarThresholdWm2: 260 },
      15.5
    );
    assert.equal(tiltedExp.currentTiltedWm2, 340);
    assert.equal(tiltedExp.currentDirectWm2, 340);
    assert.equal(tiltedExp.solarGainActive, true);

    // 2. Schedule suggestion protects cooler Night setback block from being overwritten
    const guarded = applyScheduleSuggestion(
      {
        weekday: [
          { start: "07:00", targetC: 21.0, label: "Day" },
          { start: "22:30", targetC: 17.5, label: "Night" },
        ],
      },
      { scheduleKey: "weekday", startHHMM: "22:10", suggestedTargetC: 21.5, label: "Evening" }
    );
    const nightBlock = guarded.weekday.find((b) => b.start === "22:30");
    assert.ok(nightBlock && nightBlock.targetC === 17.5, "Night setback block must remain intact");
    assert.ok(guarded.weekday.some((b) => b.start === "22:10" && b.targetC === 21.5));

    // 3. avahi-browse -p semicolon-delimited parsing with octal space unescaping
    const pCfg = deepMerge(DEFAULT_CONFIG, {
      presence: {
        enabled: true,
        devices: [{ id: "p1", name: "Phone One", enabled: true, mdnsMatch: "Galaxy S25" }],
      },
    });
    const pSvc = new PresenceService(() => pCfg, {
      udpNudgeImpl: async () => {},
      execAsyncImpl: async (cmd, args) => {
        if (cmd === "ip") return { ok: true, stdout: "192.168.1.44 dev wlan0 lladdr aa:bb:cc:dd:ee:01 REACHABLE\n" };
        if (cmd === "avahi-browse") {
          assert.ok(args.includes("-p"));
          return {
            ok: true,
            stdout: '=;wlan0;IPv4;Galaxy\\032S25;_airplay._tcp;local;galaxy-s25.local;192.168.1.44;7000;"model=S25"\n',
          };
        }
        if (cmd === "ping") return { ok: true, stdout: "" };
        return { ok: false, stdout: "" };
      },
    });
    const pState = await pSvc.poll();
    assert.equal(pState.isHome, true);
    assert.equal(pState.devices[0].online, true);
    assert.ok(String(pState.devices[0].method || "").includes("mdns"));
    pSvc.stop();

    // 4. Learned heat-up baseline + secondary-room buffer seeding + summer TRV valve anti-seize exercise
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-finish-"));
    const db = new ThermostatDB(path.join(tmpDir, "finish.db"));
    try {
      const now = Date.parse("2026-07-15T12:00:00Z");
      // Insert 10 winter-learned heatup samples at ΔT=16°C, wind=18 km/h
      for (let i = 0; i < 10; i++) {
        db.addThermalSample("heatup", 1.2, 16.0, 18.0, 0, 58);
      }
      // Insert a reading for room 2 and a 35-day-old heating reading for room 1
      db.insertReading({ ts: now - 35 * 86400 * 1000, node_id: 1, indoor_c: 20.0, target_c: 21.0, humidity_pct: 50, mode: "heat", heating_inferred: 1, outdoor_c: 12 });
      db.insertReading({ ts: now - 5 * 60000, node_id: 2, indoor_c: 19.5, target_c: 19.5, humidity_pct: 52, mode: "heat", heating_inferred: 0, outdoor_c: 22 });

      const matter = new EventEmitter();
      matter.nodeId = 1;
      matter.connected = true;
      matter.nodes = new Map([
        [1, { nodeId: 1, available: true, temperatureC: 22.0, humidityPct: 50, targetC: 17.5, mode: "heat" }],
      ]);
      matter.getState = (id = 1) => matter.nodes.get(id) || { available: false };
      matter.getAllNodes = () => Array.from(matter.nodes.values());
      matter.getAllSensors = () => [];
      matter.setHeatTarget = async () => {};
      matter.setSystemMode = async () => {};

      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 22.0, windKmh: 8 }, exposure: { windHeatLossMultiplier: 1.05 }, upcoming: [] });
      weather.refresh = async () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, mode: "auto", devices: [] });
      presence.poll = async () => presence.getState();

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      const thermal = engine.getEffectiveThermalRates();
      assert.ok(thermal.heatupRefDeltaT > 14.5, `Expected learned refDeltaT > 14.5, got ${thermal.heatupRefDeltaT}`);
      assert.ok(thermal.heatupRefWindMult > 1.05, `Expected learned refWindMult > 1.05, got ${thermal.heatupRefWindMult}`);

      // Secondary room connects after startup -> nodes_changed seeds its empty buffer from SQLite
      matter.nodes.set(2, { nodeId: 2, available: true, temperatureC: 19.5, humidityPct: 52, targetC: 19.5, mode: "heat" });
      engine.seedTempBuffersFromDb(now, { onlyEmpty: true });
      assert.equal(engine.getTempBuffer(2).length, 1);

      // Summer TRV anti-seize exercise: due after 35 idle days; fires 3m pulse when enabled
      const maintOff = engine.getMaintenanceStatus(now);
      assert.equal(maintOff.valveExerciseDue, true);
      assert.equal(maintOff.valveExerciseEnabled, false);
      assert.ok(maintOff.summary.includes("exercise radiator valves"));

      engine.updateConfig({ maintenance: { valveExerciseEnabled: true, valveExerciseIntervalDays: 30 } });
      const exDec = engine.computeDecision(1, now);
      assert.equal(exDec.reasonCode, "valve_exercise");
      assert.ok(exDec.desiredTargetC >= 24);
      assert.equal(engine.getConfig().maintenance.lastValveExerciseAt, now);

      // After 4 minutes, valve exercise expires cleanly back to schedule
      const postDec = engine.computeDecision(1, now + 4 * 60000);
      assert.notEqual(postDec.reasonCode, "valve_exercise");
      engine.stop();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("models 3-regime Worcester Bosch modulation, TPI steady-state maintenance, high-rise wind, and DHW/hob disaggregation", async () => {
    // 1. Boiler preset specs & validation
    assert.equal(BOILER_PRESETS.worcester_greenstar_4000_25.minChKw, 3.0);
    assert.equal(BOILER_PRESETS.worcester_greenstar_4000_25.maxChKw, 24.0);
    const specs = resolveBoilerSpecs({
      boilerOutputKw: 5.5,
      boiler: { preset: "worcester_greenstar_4000_30", controlType: "relay_tpi", hasGasHobOrOven: true },
    });
    assert.equal(specs.minChKw, 3.0);
    assert.equal(specs.maxChKw, 24.0);
    assert.equal(specs.maxDhwKw, 30.0);
    assert.equal(specs.modulationRatio, "1:10");
    assert.equal(specs.hasGasHobOrOven, true);
    assert.ok(specs.nonHeatingBaseKwhPerDay > specs.dhwBaselineKwhPerDay);

    assert.throws(
      () => validateConfigPatch({ energy: { boiler: { controlType: "invalid_bus" } } }),
      /relay_tpi or modulating/
    );
    const cleanBoilerPatch = validateConfigPatch({
      flatProfile: { floor: 12, floorAreaM2: 60 },
      energy: { boiler: { preset: "worcester_greenstar_4000_25", minChKw: 3.0, maxChKw: 24.0, hasGasHobOrOven: true, calibratedHtcWPerK: 112 } },
    });
    assert.equal(cleanBoilerPatch.flatProfile.floor, 12);
    assert.equal(cleanBoilerPatch.energy.boiler.calibratedHtcWPerK, 112);

    // 2. High-rise 12th-floor boundary-layer wind factor exceeds 1st-floor baseline
    const lowFloorWind = computeWindHeatLossMultiplier(25, 270, { floor: 1, isTopFloor: true, exposedWalls: ["West (long)"] });
    const highFloorWind = computeWindHeatLossMultiplier(25, 270, { floor: 12, isTopFloor: true, exposedWalls: ["West (long)"] });
    assert.equal(lowFloorWind.heightFactor, 1.0);
    assert.ok(highFloorWind.heightFactor >= 1.3);
    assert.ok(highFloorWind.windHeatLossMultiplier > lowFloorWind.windHeatLossMultiplier);

    // 3. Condensing efficiency smooth curve & Relay TPI vs Modulating part-load adjustment
    assert.equal(Math.round(computeBoilerCondensingEfficiency(70)), 84);
    assert.equal(Math.round(computeBoilerCondensingEfficiency(58)), 91);
    assert.equal(Math.round(computeBoilerCondensingEfficiency(55)), 92);
    const effRelayMaint = computeBoilerCondensingEfficiency(55, { controlType: "relay_tpi", regime: "tpi_maintenance", loadRatio: 0.5 });
    const effModMaint = computeBoilerCondensingEfficiency(55, { controlType: "modulating", regime: "tpi_maintenance", loadRatio: 0.5 });
    assert.ok(effModMaint > effRelayMaint);

    // 4. 3-regime simulation captures morning cold-start ramp + heat-up AND steady-state TPI maintenance
    // even when indoor_c sits tightly at 21.05°C (where binary heating_inferred is 0!)
    const flatProfile = { floor: 12, isTopFloor: true, floorAreaM2: 60, boilerFlowTempC: 55, windLossSensitivity: 0.18, exposedWalls: ["West (long)"] };
    const energyCfg = {
      unitRatePence: 8.65,
      standingChargePence: 30.2,
      boilerOutputKw: 5.5,
      boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi", minChKw: 3.0, maxChKw: 24.0, hasGasHobOrOven: true, calibratedHtcWPerK: 110 },
    };
    const rc = deriveHomeThermalParams({ flatProfile, energyCfg });
    assert.equal(rc.htcWPerK, 110);
    assert.equal(rc.htcSource, "smart_meter_calibrated");

    const dayStart = Date.parse("2026-12-19T06:00:00Z");
    const simReadings = [];
    const simGas = [];
    // 06:00-06:30: night setback (target 17.5, indoor 19.0) + 1.6 kWh DHW pre-heat draw
    for (let m = 0; m < 30; m += 2) {
      simReadings.push({ ts: dayStart + m * 60000, indoor_c: 19.0, target_c: 17.5, mode: "heat", heating_inferred: 0, outdoor_c: 7.5, wind_kmh: 14, wind_dir: 270 });
    }
    simGas.push({ ts: dayStart, kwh: 1.6 });

    // 06:30-08:00: morning pre-heat & warm-up from 19.0°C -> 21.0°C
    for (let m = 30; m < 120; m += 2) {
      const frac = (m - 30) / 90;
      const inC = Number((19.0 + frac * 2.0).toFixed(2));
      simReadings.push({ ts: dayStart + m * 60000, indoor_c: inC, target_c: 21.0, mode: "heat", heating_inferred: inC <= 20.85 ? 1 : 0, outdoor_c: 7.5, wind_kmh: 14, wind_dir: 270 });
    }
    simGas.push({ ts: dayStart + 30 * 60000, kwh: 3.4 });
    simGas.push({ ts: dayStart + 60 * 60000, kwh: 2.7 });
    simGas.push({ ts: dayStart + 90 * 60000, kwh: 2.1 });

    // 08:00-14:00 (12 slots): steady-state TPI maintenance at 21.05°C (heating_inferred = 0!) + one 3.4 kWh shower/hob spike at 12:00
    for (let m = 120; m <= 480; m += 2) {
      simReadings.push({ ts: dayStart + m * 60000, indoor_c: 21.05, target_c: 21.0, mode: "heat", heating_inferred: 0, outdoor_c: 7.5, wind_kmh: 14, wind_dir: 270 });
    }
    for (let s = 4; s < 16; s++) {
      simGas.push({ ts: dayStart + s * 30 * 60000, kwh: s === 12 ? 3.4 : 0.95 });
    }

    const sim = simulateModulatingBoiler({ readings: simReadings, flatProfile, energyCfg });
    assert.equal(sim.available, true);
    assert.ok(sim.rampKwh > 1.0, `Expected cold-start ramp > 1.0 kWh, got ${sim.rampKwh}`);
    assert.ok(sim.heatupKwh > 3.5, `Expected heatup > 3.5 kWh, got ${sim.heatupKwh}`);
    assert.ok(sim.maintenanceKwh > 9.0, `Expected 6h TPI maintenance > 9.0 kWh, got ${sim.maintenanceKwh}`);

    // Disaggregation attributes steady-state maintenance to space heating (not DHW!) while isolating 06:00 & 12:00 DHW/hob spikes
    const disagg = disaggregateGasUsage({ gasMeterReadings: simGas, thermostatReadings: simReadings, flatProfile, energyCfg });
    assert.equal(disagg.includesGasHob, true);
    assert.ok(disagg.spaceHeatingKwh >= 17.5, `Expected spaceHeatingKwh >= 17.5, got ${disagg.spaceHeatingKwh}`);
    assert.ok(disagg.dhwKwh >= 3.5 && disagg.dhwKwh <= 6.0, `Expected DHW/hob ~4.0 kWh, got ${disagg.dhwKwh}`);

    // Reconciliation clamps alignedStartMs to first thermostat reading when gas meter history starts earlier
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-mod-"));
    const db = new ThermostatDB(path.join(tmpDir, "mod.db"));
    try {
      db.saveConfig(deepMerge(DEFAULT_CONFIG, { flatProfile, energy: energyCfg, smartMeter: { enabled: true } }));
      // Pre-install gas slots 24h before thermostat existed
      db.upsertMeterReadings("gas", [
        { ts: dayStart - 24 * 3600000, kwh: 15.0 },
        ...simGas,
      ], "glowmarkt");
      for (const r of simReadings) db.insertReading({ ...r, node_id: 1 });

      const matter = new MockMatter({ temperatureC: 21.02, targetC: 21.0, mode: "heat" });
      const weather = new MockWeather({ current: { tempC: 7.5, windKmh: 14, windDir: 270, directWm2: 0 }, exposure: { windHeatLossMultiplier: 1.24 } });
      const presence = new MockPresence(true);
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      const full = engine.getFullStatus();
      assert.equal(full.thermostat.modulation.regime, "tpi_maintenance");
      assert.ok(full.thermostat.modulation.estimatedGasKw > 1.0);

      const smSummary = engine.smartMeter.getMeteredSummary({
        sinceMs: dayStart - 30 * 3600000,
        untilMs: dayStart + 9 * 3600000,
        hours: 39,
        nodeId: 1,
        thermal: full.thermal,
      });
      assert.equal(smSummary.reconciliation.alignedStartMs, dayStart);
      assert.ok(smSummary.reconciliation.meteredGasKwh < 30, "Pre-install 15 kWh slot before thermostat readings must be excluded from aligned reconciliation");
      assert.ok(Math.abs(smSummary.reconciliation.spaceDeltaPct) < 20, `Expected space heating reconciliation within 20%, got ${smSummary.reconciliation.spaceDeltaPct}%`);
      engine.stop();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("separates 2-node air vs envelope cooldown and learns non-negative wind sensitivity via Bayesian MAP", () => {
    const flatProfile = {
      floor: 12,
      isTopFloor: true,
      floorAreaM2: 60,
      coolDownRateCPerHour: 0.48,
      windLossSensitivity: 0.14,
      exposedWalls: ["West (long)", "North (narrow)"],
    };

    // Empty input returns clean unavailable state
    const empty = learnEnvelopeDynamics({ thermalSamples: [], flatProfile });
    assert.equal(empty.available, false);
    assert.equal(empty.settledSamples, 0);

    // Build 4 overnight cooling episodes: fast Phase-1 air drop (0.72°C/h) followed by settled structural decay
    // that increases physically with wind (6 km/h -> 0.22°C/h, 28 km/h -> 0.36°C/h), plus 1 outlier door-open spike
    const baseMs = Date.parse("2026-12-17T23:00:00Z");
    const nightWinds = [6, 12, 20, 28];
    const samples = [];
    for (let n = 0; n < nightWinds.length; n++) {
      const start = baseMs + n * 86400 * 1000;
      const wind = nightWinds[n];
      const settledRateAt13 = 0.21 + (wind / 10) * 0.055;
      // Phase 1 fast air node (t = 0)
      samples.push({ ts: start, kind: "cooldown", rate_c_per_hr: 0.72, delta_t_c: 13.0, wind_kmh: wind });
      // Transition sample (t = 45 min)
      samples.push({ ts: start + 45 * 60000, kind: "cooldown", rate_c_per_hr: 0.46, delta_t_c: 12.6, wind_kmh: wind });
      // Phase 2 settled envelope samples (t = 95m .. 365m)
      for (let k = 0; k < 5; k++) {
        const dT = 12.0 - k * 0.3;
        const rate = settledRateAt13 * (dT / 13.0);
        samples.push({
          ts: start + (95 + k * 60) * 60000,
          kind: "cooldown",
          rate_c_per_hr: Number(rate.toFixed(3)),
          delta_t_c: Number(dT.toFixed(1)),
          wind_kmh: wind,
        });
      }
    }
    // Inject one outlier door-open spike during settled night 2 — Huber IRLS must resist it
    samples.push({
      ts: baseMs + 86400 * 1000 + 200 * 60000,
      kind: "cooldown",
      rate_c_per_hr: 1.95,
      delta_t_c: 12.0,
      wind_kmh: 12,
    });

    const dyn = learnEnvelopeDynamics({ thermalSamples: samples, flatProfile });
    assert.equal(dyn.available, true);
    assert.equal(dyn.episodes, 4);
    assert.equal(dyn.initialSamples, 4);
    assert.ok(dyn.settledSamples >= 20);
    assert.ok(dyn.initialCoolRateCPerHr > dyn.envelopeCoolRateCPerHr * 1.6, "Phase 1 air-node rate must exceed settled wall decay");
    assert.ok(dyn.tauEnvelopeHours >= 30 && dyn.tauEnvelopeHours <= 75, `Unexpected tauEnvelopeHours ${dyn.tauEnvelopeHours}`);
    assert.ok(dyn.learnedWindSensitivity > 0.08 && dyn.learnedWindSensitivity <= 0.35, `Expected positive MAP wind sensitivity, got ${dyn.learnedWindSensitivity}`);
    assert.ok(dyn.windConfidence >= 0.7, `Expected high wind confidence, got ${dyn.windConfidence}`);

    // Anti-confounding check: even if rate falls slightly as wind rises, non-negative constraint keeps b1 >= 0
    const inverted = [];
    for (let k = 0; k < 10; k++) {
      inverted.push({
        ts: baseMs + k * 50 * 60000,
        kind: "cooldown",
        rate_c_per_hr: Math.max(0.15, 0.55 - k * 0.04),
        delta_t_c: 12.0,
        wind_kmh: 5 + k * 3,
      });
    }
    const clamped = learnEnvelopeDynamics({ thermalSamples: inverted, flatProfile });
    assert.ok(clamped.learnedWindSensitivity == null || clamped.learnedWindSensitivity >= 0.03);
  });

  it("converges recursively toward ground-truth HTC, kW, cold-start ramp, weekday/weekend DHW, and accuracy", () => {
    const flatProfile = {
      floor: 12,
      isTopFloor: true,
      floorAreaM2: 60,
      boilerFlowTempC: 55,
      windLossSensitivity: 0.14,
      exposedWalls: ["West (long)", "North (narrow)"],
    };
    const truthEnergyCfg = {
      boilerOutputKw: 7.0,
      boiler: {
        preset: "worcester_greenstar_4000_25",
        controlType: "relay_tpi",
        minChKw: 3.0,
        maxChKw: 24.0,
        hasGasHobOrOven: true,
        calibratedHtcWPerK: 126,
      },
      learned: {
        rampMultiplier: 1.66,
        tpiBandwidthC: 0.90,
        residualGain: 1.0,
      },
    };

    // Synthesize 5 days (Thu 2026-12-17 .. Mon 2026-12-21, spanning 3 weekdays + 2 weekend days)
    const startMs = Date.parse("2026-12-17T00:00:00Z");
    const thReadings = [];
    for (let day = 0; day < 5; day++) {
      const dayBase = startMs + day * 86400 * 1000;
      for (let m = 0; m < 1440; m += 2) {
        const ts = dayBase + m * 60000;
        const hr = m / 60;
        let targetC = 17.5;
        let indoorC = 19.2;
        let heatInf = 0;
        if (hr < 6.5) {
          targetC = 17.5;
          indoorC = 20.5 - (hr / 6.5) * 1.8;
        } else if (hr < 8.0) {
          targetC = 21.0;
          const frac = (hr - 6.5) / 1.5;
          indoorC = 18.7 + frac * 2.25;
          heatInf = indoorC <= 20.85 ? 1 : 0;
        } else if (hr < 18.0) {
          targetC = 21.0;
          indoorC = 20.98 + 0.04 * Math.sin(hr * 2);
        } else if (hr < 19.0) {
          // Evening boost (sustained non-cold-start warm-up)
          targetC = 22.0;
          indoorC = 21.0 + (hr - 18.0) * 0.85;
          heatInf = indoorC <= 21.85 ? 1 : 0;
        } else if (hr < 22.5) {
          targetC = 21.0;
          indoorC = 21.02;
        } else {
          targetC = 17.5;
          indoorC = 20.8 - (hr - 22.5) * 0.4;
        }
        thReadings.push({
          ts,
          indoor_c: Number(indoorC.toFixed(2)),
          target_c: targetC,
          mode: "heat",
          heating_inferred: heatInf,
          outdoor_c: 6.5 + Math.sin((hr - 6) / 4) * 1.5,
          wind_kmh: 12 + (day % 3) * 4,
          wind_dir: 270,
          solar_wm2: 0,
        });
      }
    }

    // Generate ground-truth half-hourly gas meter readings from true physics + TPI half-hour sawtooth + DHW/hob spikes
    const truthSim = simulateModulatingBoiler({ readings: thReadings, flatProfile, energyCfg: truthEnergyCfg, timezone: "Europe/London" });
    const gasMeter = [
      // Leading pre-enrollment unpublished zero slots (must be trimmed)
      { ts: startMs - 3600000, kwh: 0 },
      { ts: startMs - 1800000, kwh: 0 },
    ];
    for (let s = 0; s < 5 * 48; s++) {
      const slotTs = startMs + s * 1800000;
      const dayIdx = Math.floor(s / 48);
      const slotOfDay = s % 48;
      const isWeekend = dayIdx === 2 || dayIdx === 3; // Sat 19 Dec, Sun 20 Dec
      const baseSpace = truthSim.estBySlot.get(slotTs) || 0;
      // Add realistic ±18% alternating TPI boundary sawtooth during daytime maintenance (cancels over 1h)
      const sawtooth = (slotOfDay >= 17 && slotOfDay <= 34) ? (slotOfDay % 2 === 0 ? 0.82 : 1.18) : 1.0;
      let kwh = baseSpace * sawtooth;
      // Add weekday (3.6 kWh/d) vs weekend (7.6 kWh/d) DHW & hob events when heating is off/low
      if (slotOfDay === 12) kwh += isWeekend ? 3.8 : 1.8; // 06:00 shower
      if (slotOfDay === 46) kwh += isWeekend ? 3.8 : 1.8; // 23:00 evening hot water / hob
      gasMeter.push({ ts: slotTs, kwh: Number(Math.max(0, kwh).toFixed(4)) });
    }

    // Start from intentionally wrong priors (HTC 70 vs 126, kW 5.0 vs 7.0, default ramp 1.42 vs 1.66)
    let workingEnergy = deepMerge(DEFAULT_CONFIG.energy, {
      boilerOutputKw: 5.0,
      boiler: {
        preset: "worcester_greenstar_4000_25",
        controlType: "relay_tpi",
        minChKw: 3.0,
        maxChKw: 24.0,
        hasGasHobOrOven: true,
        calibratedHtcWPerK: 70,
      },
    });

    const history = [];
    // Simulate chronological daily arrivals (Days 2..5) so watermark advances each day
    for (let dayCount = 2; dayCount <= 5; dayCount++) {
      const cutoffTs = startMs + dayCount * 86400 * 1000;
      const res = runRecursiveCalibration({
        gasMeterReadings: gasMeter.filter((g) => g.ts < cutoffTs),
        thermostatReadings: thReadings.filter((r) => r.ts < cutoffTs),
        thermalSamples: [],
        flatProfile,
        energyCfg: workingEnergy,
        timezone: "Europe/London",
        now: cutoffTs,
      });
      history.push(res);
      workingEnergy = deepMerge(workingEnergy, res.energyPatch);
    }

    // Re-running on identical static data must skip (zero parameter drift)
    const staticRepeat = runRecursiveCalibration({
      gasMeterReadings: gasMeter,
      thermostatReadings: thReadings,
      thermalSamples: [],
      flatProfile,
      energyCfg: workingEnergy,
      timezone: "Europe/London",
      now: startMs + 5 * 86400 * 1000 + 3600000,
    });
    assert.equal(staticRepeat.skippedStaticBatch, true);

    assert.ok(workingEnergy.boiler.calibratedHtcWPerK >= 105, `Expected HTC to converge toward 126 W/K, got ${workingEnergy.boiler.calibratedHtcWPerK}`);
    assert.ok(workingEnergy.boilerOutputKw >= 5.8, `Expected warm-up kW to climb toward 7.0 kW, got ${workingEnergy.boilerOutputKw}`);
    assert.ok(workingEnergy.learned.rampMultiplier >= 1.48, `Expected rampMultiplier >= 1.48, got ${workingEnergy.learned.rampMultiplier}`);
    assert.ok(
      workingEnergy.learned.nonHeatingWeekendKwhPerDay > workingEnergy.learned.nonHeatingWeekdayKwhPerDay,
      `Expected weekend non-heating (${workingEnergy.learned.nonHeatingWeekendKwhPerDay}) > weekday (${workingEnergy.learned.nonHeatingWeekdayKwhPerDay})`
    );
    assert.ok(history[3].diagnostics.accuracyPct >= history[0].diagnostics.accuracyPct - 2, "Accuracy should improve across chronological days");
    assert.ok(history[3].diagnostics.accuracyPct >= 80, `Expected converged accuracy >= 80%, got ${history[3].diagnostics.accuracyPct}%`);
    assert.equal(workingEnergy.learned.confidence, "calibrated");
  });

  it("validates energy.learned config, exposes POST /api/physics/calibrate, and feeds learned wind & 2-node air coast live", async () => {
    assert.throws(
      () => validateConfigPatch({ energy: { learned: { confidence: "bogus" } } }),
      /prior, learning, calibrating, or calibrated/
    );
    const cleaned = validateConfigPatch({
      energy: {
        learned: {
          rampMultiplier: 2.5,
          tpiBandwidthC: 0.95,
          windSensitivity: 0.165,
          residualGain: 1.04,
          confidence: "calibrated",
        },
      },
    });
    assert.equal(cleaned.energy.learned.rampMultiplier, 1.85);
    assert.equal(cleaned.energy.learned.tpiBandwidthC, 0.95);
    assert.equal(cleaned.energy.learned.windSensitivity, 0.165);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-phys-api-"));
    const db = new ThermostatDB(path.join(tmpDir, "phys.db"));
    try {
      const now = Date.now();
      const baseNight = now - 3 * 86400 * 1000;
      const winds = [6, 16, 26];
      const insSample = db.db.prepare(
        "INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      for (let n = 0; n < 3; n++) {
        const t0 = baseNight + n * 86400 * 1000;
        const w = winds[n];
        insSample.run(t0, "cooldown", 0.72, 13.0, w, 0, 55);
        insSample.run(t0 + 45 * 60000, "cooldown", 0.45, 12.6, w, 0, 55);
        for (let k = 0; k < 4; k++) {
          insSample.run(t0 + (100 + k * 60) * 60000, "cooldown", Number((0.20 + w * 0.006).toFixed(3)), 12.5, w, 0, 55);
        }
      }

      const matter = new MockMatter({ temperatureC: 20.9, targetC: 21.0, mode: "heat" });
      const weather = new WeatherService(() => engine.getConfig());
      weather.data = {
        fetchedAt: now,
        location: DEFAULT_CONFIG.location,
        current: { tempC: 8.0, apparentC: 6.0, humidityPct: 70, windKmh: 20, windDir: 270, windCompass: "W", directWm2: 0, tiltedWm2: 0, shortwaveWm2: 0 },
        exposure: {},
        upcoming: [],
      };
      const presence = new MockPresence(true);
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      const { server, closeAll } = createAppServer({ db, matter, weather, presence, engine });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/physics/calibrate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.ok, true);
        assert.ok(json.diagnostics.envelope.settledSamples >= 12);
        assert.ok(json.status.thermal.initialCoolRateCPerHr > json.status.thermal.envelopeCoolRateCPerHr);
        assert.ok(json.status.thermal.tauEnvelopeHours > 20);
        assert.ok(json.status.thermal.adaptiveModel.windLearned);
        assert.equal(
          weather.getData().exposure.effectiveWindSensitivity,
          json.status.config.energy.learned.windSensitivity
        );
      } finally {
        engine.stop();
        closeAll();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("adapts Air Health fRsi, thermal capacitance C_th, HTC priors, and MAP wind priors by wallConstruction", () => {
    assert.throws(
      () => validateConfigPatch({ flatProfile: { wallConstruction: "straw_bale" } }),
      /insulated, solid_brick, or uninsulated_concrete/
    );
    const validPatch = validateConfigPatch({ flatProfile: { wallConstruction: "uninsulated_concrete" } });
    assert.equal(validPatch.flatProfile.wallConstruction, "uninsulated_concrete");

    // 1. Bare uninsulated concrete corners run colder (lower fRsi) and higher wall RH than insulated walls
    const airIns = computeAirHealth({ indoorC: 20.5, humidityPct: 56, outdoorC: 2.0, isTopFloor: true, wallConstruction: "insulated" });
    const airBrick = computeAirHealth({ indoorC: 20.5, humidityPct: 56, outdoorC: 2.0, isTopFloor: true, wallConstruction: "solid_brick" });
    const airConc = computeAirHealth({ indoorC: 20.5, humidityPct: 56, outdoorC: 2.0, isTopFloor: true, wallConstruction: "uninsulated_concrete" });
    assert.equal(airIns.fRsi, 0.72);
    assert.equal(airBrick.fRsi, 0.66);
    assert.equal(airConc.fRsi, 0.62);
    assert.ok(airConc.estWallTempC < airBrick.estWallTempC && airBrick.estWallTempC < airIns.estWallTempC);
    assert.ok(airConc.wallRhPct > airIns.wallRhPct);
    assert.equal(airConc.wallLabel, "Concrete corner");

    // 2. Uninsulated solid concrete carries higher structural capacitance C_th and higher day-one HTC prior
    const rcIns = deriveHomeThermalParams({
      flatProfile: { floorAreaM2: 60, boilerFlowTempC: 55, wallConstruction: "insulated" },
      energyCfg: { boilerOutputKw: 5.5, boiler: { preset: "worcester_greenstar_4000_25" } },
    });
    const rcConc = deriveHomeThermalParams({
      flatProfile: { floorAreaM2: 60, boilerFlowTempC: 55, wallConstruction: "uninsulated_concrete" },
      energyCfg: { boilerOutputKw: 5.5, boiler: { preset: "worcester_greenstar_4000_25" } },
    });
    assert.ok(rcConc.thermalCapKwhPerK > rcIns.thermalCapKwhPerK, `Expected concrete C_th (${rcConc.thermalCapKwhPerK}) > insulated (${rcIns.thermalCapKwhPerK})`);
    assert.ok(rcConc.htcWPerK > rcIns.htcWPerK, `Expected concrete HTC prior (${rcConc.htcWPerK}) > insulated (${rcIns.htcWPerK})`);
    assert.equal(rcConc.wallConstruction, "uninsulated_concrete");
  });

  it("preserves daytime awayGraceMinutes and mDNS lastIp TCP/62078 wake-probe target across service restarts (UH-AUD-38)", async () => {
    const db = new ThermostatDB(":memory:");
    try {
      const t0 = Date.UTC(2026, 11, 25, 14, 0, 0); // 14:00 UTC daytime (outside Sleep Lock)
      const getCfg = () => ({
        location: { timezone: "Europe/London" },
        presence: {
          enabled: true,
          awayGraceMinutes: 15,
          devices: [{ id: "p1", name: "iPhone", ip: "", mac: "", mdnsMatch: "rayan-iphone", enabled: true }],
        },
      });

      const p1 = new PresenceService(getCfg, {
        db,
        execAsyncImpl: async () => ({ ok: true, stdout: "" }),
        tcpProbeImpl: async () => ({ alive: true }),
        mdnsScanImpl: async () => [{ serviceName: "rayan-iphone", ip: "192.168.1.42" }],
      });
      await p1.poll(t0);
      assert.equal(p1.getState().isHome, true);
      p1.stop();

      // Simulate daytime restart 2 minutes later while iPhone is in Wi-Fi power-save (not broadcasting mDNS)
      const probedIps = [];
      const p2 = new PresenceService(getCfg, {
        db,
        execAsyncImpl: async () => ({ ok: true, stdout: "" }),
        tcpProbeImpl: async (ip) => {
          probedIps.push(ip);
          return { alive: false };
        },
        mdnsScanImpl: async () => [],
      });
      await p2.poll(t0 + 2 * 60000);
      assert.deepEqual(probedIps, ["192.168.1.42"], "First post-restart poll must TCP/62078 wake-probe persisted mDNS lastIp");
      assert.equal(p2.getState().isHome, true, "Presence must remain Home within 15m awayGraceMinutes across daytime restart");

      // Once 16 minutes (> 15m grace) elapse with zero responses, Auto-Away engages normally
      await p2.poll(t0 + 16 * 60000);
      assert.equal(p2.getState().isHome, false);

      // Explicit geofence exit still bypasses grace window immediately even across restart
      await p1.poll(t0 + 20 * 60000);
      p1.recordGeofenceEvent({ action: "exit", person: "Rayan", now: t0 + 21 * 60000 });
      const p3 = new PresenceService(getCfg, {
        db,
        execAsyncImpl: async () => ({ ok: true, stdout: "" }),
        tcpProbeImpl: async () => ({ alive: false }),
        mdnsScanImpl: async () => [],
      });
      await p3.poll(t0 + 22 * 60000);
      assert.equal(p3.getState().isHome, false, "Explicit geofence exit must stay Away across restart");
    } finally {
      db.close();
    }
  });

  it("honors tou_static without tou.enabled, fixed electric unitRatePence, and clock-invariant per-slot computeEnergySummary (UH-AUD-33)", () => {
    // 1. tariffMode="tou_static" activates bands even when tou.enabled=false
    const touCfg = {
      location: { timezone: "UTC" },
      energy: {
        heatingSource: "heat_pump",
        tariffMode: "tou_static",
        unitRatePence: 21.5,
        tou: { enabled: false, greenStart: "23:00", greenEnd: "06:00", greenRatePence: 14, amberRatePence: 25, redStart: "16:00", redEnd: "19:00", redRatePence: 45 },
      },
    };
    const svcTou = new EnergyCostService(() => touCfg);
    assert.equal(svcTou.getActiveElectricityBand(new Date("2026-01-15T02:00:00Z"))?.band, "green");
    assert.equal(svcTou.getActiveElectricityUnitRatePence(new Date("2026-01-15T02:00:00Z")).unitRatePence, 14);
    assert.equal(svcTou.getActiveElectricityUnitRatePence(new Date("2026-01-15T17:30:00Z")).unitRatePence, 45);

    // 2. Fixed electric heating honors energy.unitRatePence, while gas_boiler aux electricity stays on amberRatePence
    const svcFixHp = new EnergyCostService(() => ({
      location: { timezone: "UTC" },
      energy: { heatingSource: "heat_pump", tariffMode: "fixed", unitRatePence: 21.5, tou: { enabled: false, amberRatePence: 25 } },
    }));
    assert.equal(svcFixHp.getActiveElectricityUnitRatePence().unitRatePence, 21.5);
    const svcFixHpNull = new EnergyCostService(() => ({
      location: { timezone: "UTC" },
      energy: { heatingSource: "heat_pump", tariffMode: "fixed", unitRatePence: null, tou: { enabled: false, amberRatePence: 25 } },
    }));
    assert.equal(svcFixHpNull.getActiveElectricityUnitRatePence().unitRatePence, 25, "null unitRatePence must not coerce to 0p/kWh");
    const svcFixGas = new EnergyCostService(() => ({
      location: { timezone: "UTC" },
      energy: { heatingSource: "gas_boiler", tariffMode: "fixed", unitRatePence: 6.24, tou: { enabled: false, amberRatePence: 25 } },
    }));
    assert.equal(svcFixGas.getActiveElectricityUnitRatePence().unitRatePence, 25);

    // 2b. computeTariffReplay fallback branch (getActiveElectricityBand only) honors tou_static with tou.enabled=false
    const d0 = Date.UTC(2026, 0, 15, 0, 0, 0);
    const bandOnlyReplay = computeTariffReplay({
      elecReadings: [
        { ts: d0 + 2 * 3600000, kwh: 2.0 }, // 02:00 green 14p => 28p
        { ts: d0 + 17 * 3600000, kwh: 1.0 }, // 17:00 red 45p => 45p
      ],
      elecDays: 1,
      energyService: { getActiveElectricityBand: (dt) => svcTou.getActiveElectricityBand(dt) },
      energyCfg: { ...touCfg.energy, tou: { ...touCfg.energy.tou, standingChargePence: 0 } },
    });
    assert.equal(bandOnlyReplay.electricity.available, true);
    assert.equal(bandOnlyReplay.electricity.currentGbp, 0.73);

    // 3. computeEnergySummary integrates sim.estBySlot at each historical slot timestamp (clock-invariant estCost & automationSavedGbp)
    const svcSpot = new EnergyCostService(() => ({
      location: { timezone: "UTC" },
      flatProfile: { floorAreaM2: 60, boilerFlowTempC: 45 },
      temperatures: { dayC: 21 },
      energy: {
        heatingSource: "heat_pump",
        tariffMode: "tou_static",
        tou: { enabled: true, greenStart: "00:00", greenEnd: "06:00", greenRatePence: 12, amberRatePence: 24, redStart: "16:00", redEnd: "19:00", redRatePence: 48 },
      },
    }));
    const rows = Array.from({ length: 145 }, (_, i) => {
      const hr = (i * 10) / 60;
      const h = hr >= 1 && hr < 5; // All heating occurs strictly during 12p off-peak Green hours
      const away = hr >= 9 && hr < 15;
      return { ts: d0 + i * 600000, indoor_c: away ? 17 : (h ? 19 : 21), target_c: away ? 16 : (h ? 21 : 18), outdoor_c: 3, wind_kmh: 10, mode: "heat", heating_inferred: h ? 1 : 0, reason: away ? "away" : "schedule" };
    });
    const origElec = svcSpot.getActiveElectricityUnitRatePence.bind(svcSpot);
    let clockNow = new Date("2026-01-15T03:00:00Z");
    svcSpot.getActiveElectricityUnitRatePence = (d = clockNow) => origElec(d);
    const sumAt0300 = svcSpot.computeEnergySummary({ readings: rows, summary: { heatingMinutes: 240 }, hours: 24 });
    clockNow = new Date("2026-01-15T17:30:00Z");
    const sumAt1730 = svcSpot.computeEnergySummary({ readings: rows, summary: { heatingMinutes: 240 }, hours: 24 });
    assert.ok(sumAt0300.estCost > 0);
    assert.equal(sumAt0300.estCost, sumAt1730.estCost, `Off-peak estCost must not swing 400% when viewed at 17:30 peak (${sumAt0300.estCost} vs ${sumAt1730.estCost})`);
    assert.equal(sumAt0300.automationSavedGbp, sumAt1730.automationSavedGbp, "automationSavedGbp must also be clock-invariant");
  });

  it("clamps late-night schedule suggestions to <= 23:45 and preserves Night setback blocks (UH-AUD-35)", () => {
    const baseSchedules = structuredClone(DEFAULT_CONFIG.schedules);

    // 1. 22:31 boost colliding with 22:30 Night setback must shift Night setback +60m to 23:30 instead of deleting it
    const s1 = computeScheduleSuggestions({
      events: [1, 2, 3].map((d) => ({ ts: Date.parse(`2026-01-${11 + d}T22:31:00Z`), category: "boost", title: "Boost", detail: "Target 21.0°C" })),
      schedules: baseSchedules,
      timezone: "Europe/London",
    });
    assert.equal(s1.length, 1);
    assert.equal(s1[0].startHHMM, "22:30");
    const after1 = applyScheduleSuggestion(baseSchedules, s1[0]);
    assert.ok(after1.weekday.some((b) => b.start === "22:30" && b.targetC === 21.0), "Expected new 22:30 warm block");
    assert.ok(after1.weekday.some((b) => b.start === "23:30" && b.targetC === 17.5), "Colliding 22:30 Night setback must shift +60m to 23:30");

    // 2. 23:55 boost must clamp to 23:45 (never wrap to 00:00) and leave 00:00 Night setback intact
    const s2 = computeScheduleSuggestions({
      events: [1, 2, 3].map((d) => ({ ts: Date.parse(`2026-01-${11 + d}T23:55:00Z`), category: "boost", title: "Boost", detail: "Target 20.5°C" })),
      schedules: baseSchedules,
      timezone: "Europe/London",
    });
    assert.equal(s2.length, 1);
    assert.equal(s2[0].startHHMM, "23:45", "23:55 boost must clamp to 23:45 instead of wrapping to 00:00");
    const after2 = applyScheduleSuggestion(baseSchedules, s2[0]);
    assert.equal(after2.weekday.find((b) => b.start === "00:00")?.targetC, 17.5, "00:00 Night setback must stay 17.5°C");
    assert.equal(after2.weekday.find((b) => b.start === "23:45")?.targetC, 20.5);

    // 3. Collision at 23:30 pushing Night setback past midnight inserts a 00:00/00:30 recovery setback when absent
    const noMidnightSched = {
      weekday: [
        { start: "07:00", targetC: 21.0, label: "Day" },
        { start: "23:30", targetC: 17.5, label: "Night" },
      ],
    };
    const after3 = applyScheduleSuggestion(noMidnightSched, { scheduleKey: "weekday", startHHMM: "23:30", suggestedTargetC: 21.0, label: "Late Evening" });
    assert.ok(after3.weekday.some((b) => (b.start === "00:00" || b.start === "00:30") && b.targetC === 17.5), "Shifted past-midnight setback must insert 00:00/00:30 recovery block");

    // 4. Existing nearby warm block (22:00) updated to 22:30 must still shift colliding 22:30 Night setback instead of colliding in byStart
    const nearbyWarmSched = {
      weekday: [
        { start: "00:00", targetC: 17.5, label: "Night" },
        { start: "22:00", targetC: 20.5, label: "Evening" },
        { start: "22:30", targetC: 17.5, label: "Night" },
      ],
    };
    const after4 = applyScheduleSuggestion(nearbyWarmSched, { scheduleKey: "weekday", startHHMM: "22:30", suggestedTargetC: 21.0, label: "Late Evening" });
    assert.ok(after4.weekday.some((b) => b.start === "22:30" && b.targetC === 21.0), "Updated warm block must land at 22:30");
    assert.ok(after4.weekday.some((b) => b.start === "23:30" && b.targetC === 17.5), "Colliding 22:30 Night setback must still shift to 23:30");

    // 5. Shifted +60m Night setback colliding with an existing 23:30 warm block must step to next free slot (23:45) instead of being deleted
    const lateWarmConflictSched = {
      weekday: [
        { start: "00:00", targetC: 17.5, label: "Night" },
        { start: "22:30", targetC: 17.5, label: "Night" },
        { start: "23:30", targetC: 20.0, label: "Late TV" },
      ],
    };
    const after5 = applyScheduleSuggestion(lateWarmConflictSched, { scheduleKey: "weekday", startHHMM: "22:30", suggestedTargetC: 21.0, label: "Late Evening" });
    assert.ok(after5.weekday.some((b) => b.start === "23:30" && b.targetC === 20.0), "Existing 23:30 warm block preserved");
    assert.ok(after5.weekday.some((b) => b.start === "23:45" && b.targetC === 17.5), "Shifted Night setback moves to free 23:45 slot");

    // 6. Late-evening 23:45 boost on schedule lacking a 00:00 block must insert a 00:00 recovery setback so flat does not heat all night
    const lateNoMidnightSched = {
      weekday: [
        { start: "07:00", targetC: 21.0, label: "Day" },
        { start: "22:30", targetC: 17.5, label: "Night" },
      ],
    };
    const after6 = applyScheduleSuggestion(lateNoMidnightSched, { scheduleKey: "weekday", startHHMM: "23:45", suggestedTargetC: 20.5, label: "Late Evening" });
    assert.ok(after6.weekday.some((b) => b.start === "00:00" && b.targetC === 17.5), "Late 23:45 boost without 00:00 block must insert 00:00 Night recovery block");
  });
});
