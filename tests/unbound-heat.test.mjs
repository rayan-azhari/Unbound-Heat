import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { ThermostatDB } from "../src/db.mjs";
import { computeFlatExposure } from "../src/weather.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";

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
});

describe("Weather 12th-floor directional wind & solar physics", () => {
  it("weights strong West wind higher than South wind for West/North exposed flat", () => {
    const west = computeFlatExposure(
      { wind_speed_10m: 30, wind_direction_10m: 270, direct_radiation: 0, shortwave_radiation: 0 },
      [],
      DEFAULT_CONFIG.flatProfile,
      20
    );
    const south = computeFlatExposure(
      { wind_speed_10m: 30, wind_direction_10m: 180, direct_radiation: 0, shortwave_radiation: 0 },
      [],
      DEFAULT_CONFIG.flatProfile,
      20
    );
    assert.ok(west.windHeatLossMultiplier > south.windHeatLossMultiplier);
    assert.equal(west.directionalFactor, 1);
    assert.equal(south.directionalFactor, 0.45);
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

    assert.ok(at58.heatUpRateCPerHour < at70.heatUpRateCPerHour);
    assert.ok(at58.estimatedEfficiencyPct > at70.estimatedEfficiencyPct);
    assert.ok(at58.estimatedSavingsPct > 0);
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
});
