import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { ThermostatDB } from "../src/db.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { computeGridShift } from "../src/grid.mjs";
import { evaluatePredictiveArrival, buildOccupancyHistograms } from "../src/occupancy-learner.mjs";
import { solveRecedingHorizonEmpc, shouldFallbackToPriorityRules } from "../src/empc.mjs";
import { BoilerBusService, computeOptimalFlowTempC } from "../src/boiler-bus.mjs";
import { LocalMeterBridgeService, parseGlowCadPayload, evaluateSolarPvDump, planHeatPumpLegionellaCycle } from "../src/local-meter.mjs";
import { HomeAssistantBridge } from "../src/ha-bridge.mjs";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uh-stage3-"));
  const db = new ThermostatDB(path.join(dir, "thermostat.db"));
  return {
    db,
    cleanup: () => {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

class MultiRoomMatter extends EventEmitter {
  constructor(nodes) {
    super();
    this.connected = true;
    this.nodes = new Map(nodes.map((n) => [n.nodeId, { connected: true, available: true, ...n }]));
    this.writes = [];
  }
  getState(id = 1) { return this.nodes.get(Number(id)) || null; }
  getAllNodes() { return [...this.nodes.values()]; }
  getAllSensors() { return []; }
  getNodeIds() { return [...this.nodes.keys()]; }
  async setSystemMode(mode, { nodeId = 1 } = {}) {
    const n = this.nodes.get(Number(nodeId));
    if (n) n.mode = mode;
    this.writes.push({ nodeId: Number(nodeId), kind: "mode", value: mode });
    return { ok: true };
  }
  async setTargetTemperature(targetC, { nodeId = 1 } = {}) {
    const n = this.nodes.get(Number(nodeId));
    if (n) n.targetC = targetC;
    this.writes.push({ nodeId: Number(nodeId), kind: "target", value: targetC });
    return { ok: true };
  }
  start() {}
  stop() {}
}

describe("Stage 3: Control Safety Invariants & Closed-Loop v3 Bridges", () => {
  it("never pre-heats a gas boiler on cheap dynamic electricity tariffs", () => {
    const res = computeGridShift({
      gridData: { currentGco2: 60 },
      gridCfg: { enabled: true, preheatBoostC: 0.5, peakTrimC: 0.5 },
      energyTariff: { isDynamicElec: true, unitRatePence: 5.0, touBand: "green" },
      localHour: 13,
      heatingSource: "gas_boiler",
    });
    assert.equal(res.deltaC, 0);
    assert.equal(res.state, "skipped_gas");
  });

  it("allows secondary-room frost_guard through aggregated master boiler relay even when primary is system_off or holiday", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new MultiRoomMatter([
        { nodeId: 1, temperatureC: 19.0, targetC: 14.0, humidityPct: 50, mode: "off" },
        { nodeId: 2, temperatureC: 6.5, targetC: 14.0, humidityPct: 60, mode: "heat" }, // Below 8°C frostMinC!
      ]);
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: -2, windKmh: 10 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.updateConfig({
        mode: { activeMode: "off" },
        temperatures: { frostMinC: 8.0 },
        multiRoom: { masterBoilerRelayMode: "aggregated" },
        rooms: { 1: { name: "Living Room", offsetC: 0 }, 2: { name: "Bedroom", offsetC: 0 } },
      });

      await engine.evaluateAndApply("frost_test");
      assert.equal(matter.getState(1).mode, "heat", "Primary master relay MUST turn ON for secondary-room frost_guard");
      assert.ok(matter.getState(1).targetC >= 20.0, "Primary master relay target must call boiler above primary room temp");
    } finally {
      cleanup();
    }
  });

  it("reads wData.upcoming snake_case weather & solar into live eMPC horizon and rejects stale EKF / NaN targets", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Date.UTC(2026, 0, 15, 10, 0, 0);
      const matter = new MultiRoomMatter([{ nodeId: 1, temperatureC: 19.5, targetC: 20.0, humidityPct: 50, mode: "heat" }]);
      const upcoming = Array.from({ length: 26 }, (_, h) => ({
        ts: now + h * 3600000,
        temp_c: h < 12 ? 2.0 : -3.5,
        wind_kmh: 22,
        wind_dir: 270,
        tilted_irradiance: h === 3 ? 420 : 0,
      }));
      const weather = Object.assign(new EventEmitter(), {
        getData: () => ({ current: { tempC: 8.0, windKmh: 5 }, upcoming }),
        refresh() {},
      });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      const steps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.equal(steps.length, 96);
      assert.equal(steps[12].solarWm2, 420, "Must read tilted_irradiance from wData.upcoming");
      assert.equal(steps[60].outdoorC, -3.5, "Must read future overnight freeze from wData.upcoming");

      // Stale EKF fails safe
      const staleCheck = shouldFallbackToPriorityRules({
        ekfState: { tAir: 20, tEnv: 18, ts: now - 45 * 60000, lastInnovationZ: 0.1 },
        now,
      });
      assert.equal(staleCheck.fallback, true);

      // NaN target/rate in horizonSteps sanitizes cleanly and produces finite plan + real 95% CI bands
      const badSteps = steps.slice(0, 16).map((s, i) => (i === 2 ? { ...s, targetC: NaN, unitRatePence: NaN } : s));
      const plan = solveRecedingHorizonEmpc({
        ekfState: { tAir: 19.5, tEnv: 18.0, ts: now, P: [[0.09, 0.02], [0.02, 0.8]], lastInnovationZ: 0.2 },
        horizonSteps: badSteps,
      });
      assert.equal(plan.ok, true);
      assert.ok(Number.isFinite(plan.desiredTargetC));
      assert.ok(plan.trajectory[0].tAirHigh95C > plan.trajectory[0].tAirC);
    } finally {
      cleanup();
    }
  });

  it("prevents predictive occupancy pre-heat plateau firing & endless auto-cancel looping", () => {
    const startMs = Date.UTC(2026, 0, 5, 0, 0, 0); // Monday
    const readings = [];
    for (let d = 0; d < 15; d++) {
      for (let h = 0; h < 24; h++) {
        // Home every evening 18:00-23:59, away 09:00-17:59
        readings.push({ ts: startMs + d * 86400000 + h * 3600000, presence_home: (h >= 9 && h < 18) ? 0 : 1 });
      }
    }
    const hist = buildOccupancyHistograms({ readings, timezone: "UTC", now: startMs + 15 * 86400000 });
    // At 20:00 (already in evening home plateau, P(now) > 0.85), being unexpectedly out for dinner must NOT trigger preheat!
    const plateau = evaluatePredictiveArrival({
      histogram: hist,
      isHome: false,
      occupancyCfg: { predictivePreheatEnabled: true, minHistoryDays: 14, minConfidence: 0.75 },
      timezone: "UTC",
      now: startMs + 15 * 86400000 + 20 * 3600000,
    });
    assert.equal(plateau.shouldPreheat, false, "Flat evening plateau must NOT defeat Auto-Away");

    // At 17:15 (away now, rising edge to 18:00 arrival) -> SHOULD trigger preheat
    const rising = evaluatePredictiveArrival({
      histogram: hist,
      isHome: false,
      occupancyCfg: { predictivePreheatEnabled: true, minHistoryDays: 14, minConfidence: 0.75 },
      timezone: "UTC",
      now: startMs + 15 * 86400000 + 17 * 3600000 + 15 * 60000,
    });
    assert.equal(rising.shouldPreheat, true, "Genuine rising arrival edge should trigger preheat");
  });

  it("wires closed-loop EMS-ESP autoModulateFlow, hardware fail-safe reset, Glow CAD persistence, Solar PV dump, HA presence & Octopus sync", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new MultiRoomMatter([{ nodeId: 1, temperatureC: 18.0, targetC: 21.0, humidityPct: 50, mode: "heat" }]);
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 3.0, windKmh: 8 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: false, forced: null }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      // 1. HA presence fusion brings home back online even if Wi-Fi presence reports Away
      engine.updateConfig({
        bridges: {
          ha: { enabled: true, personEntities: ["person.rayan"] },
          boilerBus: { enabled: true, autoModulateFlow: true, transport: "http", baseUrl: "http://192.168.1.40", minFlowC: 38, maxFlowC: 65 },
        },
        flatProfile: { boilerFlowTempC: 55 },
      });
      engine.haBridge.ingestEntityState({ entity_id: "person.rayan", state: "home" });
      assert.equal(engine.getEffectivePresenceState().isHome, true);

      // 2. Closed-loop EMS-ESP autoModulateFlow writes optimal flow temp & reverts to 55°C on prepareShutdown()
      const boilerWrites = [];
      engine.boilerBus.fetchImpl = async (url, opts) => {
        if (opts?.method === "POST") {
          boilerWrites.push(JSON.parse(opts.body).value);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ curflowtemp: 48, rettemp: 39, curburnpow: 40, burngas: "on" }) };
      };
      engine.boilerBus._ingest({ curflowtemp: 48, rettemp: 39, curburnpow: 40, burngas: "on" });
      const optCheck = computeOptimalFlowTempC({ roomTempC: 18, outdoorTempC: 3, demandRatio: 0.35, htcWPerK: 115 });
      assert.ok(optCheck.requiredKw >= (115 * 15) / 1000, "Steady maintenance (u=0.35) must cover >= 1.0 * steady heat loss");

      await engine.evaluateAndApply("auto_flow_test");
      assert.ok(boilerWrites.length >= 1, "autoModulateFlow must command boilerBus flow temperature");
      await engine.prepareShutdown();
      assert.equal(boilerWrites[boilerWrites.length - 1], 55, "prepareShutdown() must revert boiler flow temp to flatProfile.boilerFlowTempC (55°C)");

      // 3. Glow CAD local MQTT accumulates half-hourly kWh deltas into SQLite & clears exportWatts when 0
      const now = Math.floor(Date.now() / 1800000) * 1800000 + 60000;
      const g1 = parseGlowCadPayload("glow/CAD/SENSOR/gasmeter", JSON.stringify({ gasmeter: { energy: { import: { cumulative: 100.0, units: "kWh" } } } }), now);
      const g2 = parseGlowCadPayload("glow/CAD/SENSOR/gasmeter", JSON.stringify({ gasmeter: { energy: { import: { cumulative: 100.75, units: "kWh" } } } }), now + 60000);
      engine.localMeter.emit("reading", g1);
      engine.localMeter.emit("reading", g2);
      const rows = db.getMeterReadingsSince("gas", now - 60000);
      assert.ok(rows.some((r) => Math.abs(r.kwh - 0.75) < 0.01 && r.source === "glow_cad_mqtt"));

      // Signed negative electricity power derives exportWatts and resets cleanly to 0
      const eExp = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({ electricitymeter: { power: { value: -2.4, units: "kW" } } }), now);
      const eImp = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({ electricitymeter: { power: { value: 0.4, units: "kW" } } }), now + 10000);
      assert.equal(eExp.exportWatts, 2400);
      assert.equal(eImp.exportWatts, 0);

      // 4. Solar PV excess thermal dump boosts target on heat_pump
      engine.updateConfig({
        energy: { heatingSource: "heat_pump" },
        bridges: { solarPv: { enabled: true, minExportWatts: 1200, maxBoostC: 1.5, maxIndoorC: 23.0 } },
      });
      engine.localMeter.latestExportWatts = 2600;
      matter.nodes.get(1).temperatureC = 20.0;
      const pvDec = engine.computeDecision(1, Date.UTC(2026, 0, 15, 13, 0, 0), { dryRun: true });
      assert.equal(pvDec.reasonCode, "solar_pv_dump");
      assert.ok(pvDec.desiredTargetC > 21.0);

      // 5. Octopus GraphQL sync updates energy.octopusAgileProduct & region
      engine.updateConfig({
        bridges: { octopus: { enabled: true, accountNumber: "A-12345678", apiKey: "sk_live_test" } },
      });
      engine.localMeter.fetchImpl = async (_u, opts) => {
        const b = JSON.parse(opts.body);
        if (b.query.includes("obtainKrakenToken")) {
          return { ok: true, status: 200, json: async () => ({ data: { obtainKrakenToken: { token: "jwt_ok" } } }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              account: {
                electricityAgreements: [{ tariff: { tariffCode: "E-1R-AGILE-24-10-01-C" } }],
                gasAgreements: [{ tariff: { tariffCode: "G-1R-VAR-22-11-01-C" } }],
              },
            },
          }),
        };
      };
      const oct = await engine.syncOctopusTariffs();
      assert.equal(oct.ok, true);
      assert.equal(engine.getConfig().energy.tariffMode, "octopus_agile");
      assert.equal(engine.getConfig().energy.octopusAgileProduct, "AGILE-24-10-01");
      assert.equal(engine.getConfig().energy.octopusRegion, "C");
    } finally {
      cleanup();
    }
  });

  it("exercises BoilerBus OpenTherm/MQTT, LocalMeter signed export & Legionella, and HA Bridge WebSocket/presence edge branches", async () => {
    // 1. BoilerBusService over MQTT with OpenTherm payload + flow command + fail-safe reset
    const pubCalls = [];
    const mockMqtt = new EventEmitter();
    mockMqtt.connected = true;
    mockMqtt.subscribe = () => {};
    mockMqtt.publish = (topic, payload) => { pubCalls.push({ topic, payload }); return true; };

    const otBridge = new BoilerBusService({
      mqtt: mockMqtt,
      getConfig: () => ({
        bridges: {
          boilerBus: {
            enabled: true,
            protocol: "opentherm",
            transport: "mqtt",
            mqttTelemetryTopic: "opentherm/status",
            mqttCommandTopic: "opentherm/set/TSet",
            autoModulateFlow: true,
            staleAfterSec: 120,
          },
        },
        flatProfile: { boilerFlowTempC: 55 },
      }),
    });
    otBridge.start();
    mockMqtt.emit(
      "message",
      "opentherm/status",
      JSON.stringify({ tBoiler: 51.2, tRet: 39.4, rel_mod_level: 38, ch_pressure: 1.6, dhw_active: false, flame: true })
    );
    assert.equal(otBridge.latest.flowTempC, 51.2);
    assert.equal(otBridge.latest.returnTempC, 39.4);
    assert.equal(otBridge.latest.modulationPct, 38);
    assert.equal(otBridge.getStatus().healthy, true);

    const setRes = await otBridge.setFlowTemperature(50);
    assert.equal(setRes.ok, true);
    assert.ok(pubCalls.some((p) => p.topic === "opentherm/set/TSet" && p.payload === "50"));
    const revRes = await otBridge.revertToFailSafeFlow(55);
    assert.equal(revRes.ok, true);
    otBridge.stop();

    // 2. LocalMeterBridgeService signed negative power export + invalid payload + Legionella branches
    const lms = new LocalMeterBridgeService({
      mqtt: mockMqtt,
      getConfig: () => ({
        bridges: {
          glowCad: { enabled: true, topicPrefix: "glow/CAD/SENSOR" },
          solarPv: { enabled: true, exportTopic: "solar/grid", minExportWatts: 1000, boostC: 1.0 },
        },
      }),
    });
    lms.start();
    mockMqtt.emit("message", "glow/CAD/SENSOR/electricitymeter", "not-json");
    mockMqtt.emit(
      "message",
      "glow/CAD/SENSOR/electricitymeter",
      JSON.stringify({ electricitymeter: { power: { value: -1.8 }, energy: { import: { cumulative: 100 } } } })
    );
    assert.equal(lms.latestExportWatts, 1800);
    const solarCfg = { enabled: true, minExportWatts: 1000, maxBoostC: 1.5 };
    assert.equal(evaluateSolarPvDump({ exportWatts: lms.latestExportWatts, indoorC: 20, targetC: 20, heatingSource: "heat_pump", solarCfg }).active, true);
    assert.equal(evaluateSolarPvDump({ exportWatts: 2500, indoorC: 20, targetC: 20, heatingSource: "gas_boiler", solarCfg }).active, false);
    assert.equal(evaluateSolarPvDump({ exportWatts: 2500, indoorC: 24, targetC: 20, heatingSource: "heat_pump", solarCfg }).active, false);
    mockMqtt.emit("message", "solar/grid", "250");
    assert.equal(lms.latestExportWatts, 250);
    assert.equal(evaluateSolarPvDump({ exportWatts: lms.latestExportWatts, indoorC: 20, targetC: 20, heatingSource: "heat_pump", solarCfg }).active, false);
    lms.stop();

    const nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    assert.equal(planHeatPumpLegionellaCycle({ heatingSource: "gas_boiler", now: nowMs }).applicable, false);
    assert.equal(planHeatPumpLegionellaCycle({ heatingSource: "heat_pump", lastCycleAt: nowMs - 2 * 86400_000, now: nowMs }).due, false);
    const duePlan = planHeatPumpLegionellaCycle({
      heatingSource: "heat_pump",
      lastCycleAt: nowMs - 9 * 86400_000,
      upcomingSlots: [
        { fromMs: nowMs + 3600_000, unitRatePence: 28, gco2: 200 },
        { fromMs: nowMs + 7200_000, unitRatePence: 9, gco2: 60 },
      ],
      now: nowMs,
    });
    assert.equal(duePlan.due, true);
    assert.equal(duePlan.recommendedSlot.unitRatePence, 9);

    // 3. HomeAssistantBridge WebSocket handshake + person presence OR fusion + binary window transition
    const sentWs = [];
    let lastWs = null;
    class MockHaWs {
      constructor(url) {
        this.url = url;
        this.listeners = new Map();
        lastWs = this;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      send(data) { sentWs.push(JSON.parse(data)); }
      emit(type, ev) { (this.listeners.get(type) || []).forEach((fn) => fn(ev)); }
      close() { this.emit("close", {}); }
    }

    const winEvents = [];
    const ha = new HomeAssistantBridge({
      WebSocketImpl: MockHaWs,
      fetchImpl: async () => ({ ok: true, json: async () => [] }),
      getConfig: () => ({
        bridges: {
          ha: {
            enabled: true,
            baseUrl: "http://192.168.1.50:8123",
            token: "test-llat",
            windowContactEntities: ["binary_sensor.living_window"],
            personEntities: ["person.alice", "person.bob"],
          },
        },
      }),
    });
    ha.on("window_contact", (e) => winEvents.push(e));
    ha.start();
    assert.ok(lastWs, "HA WebSocket should connect");
    lastWs.emit("message", { data: JSON.stringify({ type: "auth_required" }) });
    assert.equal(sentWs[0].type, "auth");
    lastWs.emit("message", { data: JSON.stringify({ type: "auth_ok" }) });
    assert.equal(ha.wsConnected, true);
    assert.equal(sentWs[1].type, "subscribe_events");

    assert.equal(ha.isAnyoneHomeFromHa(), null);
    lastWs.emit("message", {
      data: JSON.stringify({ type: "event", event: { data: { new_state: { entity_id: "person.alice", state: "not_home" } } } }),
    });
    ha.ingestEntityState({ entity_id: "person.bob", state: "not_home" });
    assert.equal(ha.isAnyoneHomeFromHa(), false);
    ha.ingestEntityState({ entity_id: "person.alice", state: "home" });
    assert.equal(ha.isAnyoneHomeFromHa(), true);
    lastWs.emit("message", {
      data: JSON.stringify({ type: "event", event: { data: { new_state: { entity_id: "binary_sensor.living_window", state: "on" } } } }),
    });
    ha.ingestEntityState({ entity_id: "binary_sensor.living_window", state: "off" });
    assert.equal(winEvents.length, 2);
    assert.equal(winEvents[0].open, true);
    assert.equal(winEvents[1].open, false);
    ha.stop();
  });
});
