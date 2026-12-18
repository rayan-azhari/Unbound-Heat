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

  it("wraps schedule correctly past midnight when no 00:00 block exists and handles bad timezone", () => {
    engine.updateConfig({
      location: { timezone: "Invalid/Timezone" },
      schedules: {
        weekday: [
          { start: "07:00", targetC: 21.0, label: "Morning" },
          { start: "22:00", targetC: 17.5, label: "Night" },
        ],
      },
    });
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
    engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    app = createAppServer({ db, matter, weather, presence, engine, apiToken: "secret-test-token" });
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
});
