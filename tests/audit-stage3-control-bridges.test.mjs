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
import { BoilerBusService, computeOptimalFlowTempC, normalizeBoilerTelemetry } from "../src/boiler-bus.mjs";
import { deriveRadiatorRatedKwAtDt50 } from "../src/energy.mjs";
import { estimateNetHeatingPowerKw } from "../src/ekf-2r2c.mjs";
import { LocalMeterBridgeService, parseGlowCadPayload, evaluateSolarPvDump, planHeatPumpLegionellaCycle } from "../src/local-meter.mjs";
import { HomeAssistantBridge } from "../src/ha-bridge.mjs";
import { MatterThermostatClient } from "../src/matter-client.mjs";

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

  it("handles Worcester Greenstar EMS-ESP curburnpow/DHW separation, EN442 radiator rating, steady-state keep-alive, override-safe autoModulateFlow, live EKF power & empc_active priority handoffs", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      // 1. EMS-ESP telemetry: burngas2=0 must NOT mask curburnpow=42; shower sets heatingActive=false & dhwActive=true
      const showerNorm = normalizeBoilerTelemetry({
        curflowtemp: 58.2,
        rettemp: 44.1,
        burngas2: 0,
        curburnpow: 42,
        burngas: "on",
        tapwateractive: "on",
        heatingactive: "off",
        syspress: 1.5,
        servicecode: " --",
        servicecodenumber: 203,
      }, "ems_esp");
      assert.equal(showerNorm.modulationPct, 42, "curburnpow must not be masked by numeric burngas2=0");
      assert.equal(showerNorm.burnerOn, true);
      assert.equal(showerNorm.dhwActive, true);
      assert.equal(showerNorm.heatingActive, false);
      assert.equal(showerNorm.faultCode, null, "Worcester Bosch Greenstar 4000 standby servicecode ' --' must not be flagged as a fault");

      db.insertBoilerTelemetry(showerNorm);
      const btRows = db.getBoilerTelemetrySince(Date.now() - 60000);
      assert.equal(btRows.length, 1);
      assert.equal(btRows[0].dhw_active, 1);
      assert.equal(btRows[0].heating_active, 0, "Shower telemetry must store heating_active=0 so FDD classifies 100% DHW");

      // 2. EN 442 deriveRadiatorRatedKwAtDt50 round-trips 5.07 kW @ 55°C -> ~10.2 kW @ dT50 -> 55°C flow
      const qRad50 = deriveRadiatorRatedKwAtDt50({
        flatProfile: { boilerFlowTempC: 55 },
        energyCfg: { boilerOutputKw: 5.5, heatingSource: "gas_boiler", boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
      });
      assert.ok(qRad50 > 9.0 && qRad50 < 11.5, `Expected ~10.2 kW radiator rating @ dT50, got ${qRad50}`);
      const rt = computeOptimalFlowTempC({
        roomTempC: 20,
        outdoorTempC: 5,
        requiredKw: 5.07,
        radiatorRatedKwAtDt50: qRad50,
        minFlowC: 38,
        maxFlowC: 68,
      });
      assert.ok(Math.abs(rt.flowTempC - 55) <= 2, `Direct requiredKw=5.07 should round-trip near 55°C flow, got ${rt.flowTempC}°C`);
      const zeroOpt = computeOptimalFlowTempC({ roomTempC: 20, outdoorTempC: 5, requiredKw: 0, minFlowC: 38, maxFlowC: 68 });
      assert.equal(zeroOpt.flowTempC, 38);
      assert.equal(zeroOpt.requiredKw, 0);

      // 3. Live EKF estimateNetHeatingPowerKw uses ground-truth EMS-ESP telemetry (0 kW on DHW, measured kW on CH)
      const energyCfg = { heatingSource: "gas_boiler", boilerOutputKw: 5.5, boiler: { preset: "worcester_greenstar_4000_25", minChKw: 3.0, maxChKw: 24.0 } };
      const pShower = estimateNetHeatingPowerKw(
        { indoor_c: 20, target_c: 21, mode: "heat", heating_inferred: 1 },
        { flatProfile: { boilerFlowTempC: 55 }, energyCfg, boilerTelemetry: showerNorm }
      );
      assert.equal(pShower, 0, "EKF net space heat must be 0 kW during DHW shower");
      const chNorm = normalizeBoilerTelemetry({
        curflowtemp: 44.0,
        rettemp: 35.0,
        curburnpow: 20,
        burngas: "on",
        tapwateractive: "off",
        heatingactive: "on",
      }, "ems_esp");
      const pCh = estimateNetHeatingPowerKw(
        { indoor_c: 20.9, target_c: 21.0, mode: "heat", heating_inferred: 0 },
        { flatProfile: { boilerFlowTempC: 55 }, energyCfg, boilerTelemetry: chNorm }
      );
      // 20% of 24 kW = 4.8 kW gross * ~0.94 eff ≈ 4.5 kW net
      assert.ok(pCh > 4.1 && pCh < 4.9, `Expected ~4.5 kW net CH power at 20% of 24kW, got ${pCh}`);

      // 4. autoModulateFlow: steady-state TPI hold keeps weather-comp flow + 60s keep-alive (not 38°C drop!),
      //    and Open Window override supersedes stale empc_active u0!
      const matter = new MultiRoomMatter([{ nodeId: 1, temperatureC: 20.95, targetC: 21.0, humidityPct: 48, mode: "heat" }]);
      const weather = Object.assign(new EventEmitter(), {
        getData: () => ({ current: { tempC: 0.0, windKmh: 10 }, exposure: { windHeatLossMultiplier: 1.05 } }),
        refresh() {},
      });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), isAnyoneHome: () => true, poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.updateConfig({
        flatProfile: { boilerFlowTempC: 55 },
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.0, label: "All Day" }],
          weekend: [{ start: "00:00", targetC: 21.0, label: "All Day" }],
          wfh: [{ start: "00:00", targetC: 21.0, label: "All Day" }],
        },
        energy: energyCfg,
        bridges: {
          boilerBus: {
            enabled: true,
            protocol: "ems_esp",
            transport: "http",
            baseUrl: "http://192.168.1.99",
            autoModulateFlow: true,
            minFlowC: 38,
            maxFlowC: 65,
          },
        },
      });
      const writes = [];
      engine.boilerBus.fetchImpl = async (_u, opts) => {
        if (opts?.method === "POST") writes.push(JSON.parse(opts.body).value);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };
      engine.boilerBus._ingest({ curflowtemp: 46, rettemp: 37, curburnpow: 20, burngas: "on", heatingactive: "on", tapwateractive: "off" });

      // Steady-state daytime hold (20.95°C vs 21.0°C, 0°C outdoor): must command weather-comp flow (> 38°C) & keep-alive!
      await engine.evaluateAndApply("steady_hold_test");
      assert.ok(writes.length === 1 && writes[0] > 38, `Steady 0°C hold must command weather-comp flow > 38°C, got ${writes[0]}°C`);
      const firstFlow = writes[0];
      engine._lastAutoFlowCommandAt = Date.now() - 65 * 1000;
      await engine.evaluateAndApply("steady_keepalive_test");
      assert.equal(writes.length, 2, "60s Worcester/Bosch selflowtemp keep-alive must fire during steady-state hold");
      assert.equal(writes[1], firstFlow);

      // Under empc_active, Open Window (mode=off) must immediately command minFlowC=38 instead of stale u0=0.85!
      engine.updateConfig({ control: { strategy: "empc_active", empcPreset: "balanced" } });
      engine.lastEmpcPlan = { ok: true, u0: 0.85, pMaxNetKw: 5.5, desiredTargetC: 21.0, projectedCostPence: 210, preset: "balanced", presetLabel: "Balanced", computedAt: Date.now() };
      engine.openWindow = { startedAt: Date.now(), expiresAt: Date.now() + 15 * 60000, minTempC: 19.5 };
      await engine.evaluateAndApply("open_window_override_test");
      assert.equal(writes[writes.length - 1], 38, "Open Window override must drop boiler flow to minFlowC=38 even with cached empc u0=0.85");
      engine.openWindow = null;

      // 5. computeDecision() under empc_active preserves pre_arrival, solarPvDump, and operativeBoostC
      const nowDay = Date.UTC(2026, 0, 15, 13, 0, 0);
      engine.lastEmpcPlan = { ok: true, u0: 0.25, pMaxNetKw: 5.5, desiredTargetC: 20.5, projectedCostPence: 200, preset: "balanced", presetLabel: "Balanced", computedAt: nowDay };
      engine.ekfStates.set(1, { tAir: 20.5, tEnv: 16.0, ts: nowDay, P: [[0.09, 0], [0, 0.8]], lastInnovationZ: 0.1, params: { rIe: 1.6, rEa: 6.1, cI: 2.5, cE: 2.3, aSol: 1.5, kWind: 0.03, qIntKw: 0.21 } });
      matter.nodes.get(1).temperatureC = 20.5;
      // 5a. Operative Cold-Wall Boost (+0.5°C when tEnv=16.0°C is cold) is integrated directly into eMPC horizon
      // (invalidating stale cached plans without operativeBoostEnabled) so Day 21.0°C becomes 21.5°C cleanly!
      engine.updateConfig({ comfort: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 } });
      const opDec = engine.computeDecision(1, nowDay, { dryRun: true });
      assert.equal(opDec.reasonCode, "empc_active");
      assert.equal(opDec.desiredTargetC, 21.5, "Operative cold-wall boost (+0.5°C) must integrate into eMPC horizon target (21.0 -> 21.5°C)");
      assert.match(opDec.reasonText, /Operative cold-wall boost \+0\.5°C/);

      // Turning Operative Cold-Wall Boost back off must invalidate the cached plan immediately
      engine.updateConfig({ comfort: { operativeBoostEnabled: false, operativeBoostMaxC: 0.5 } });
      const noOpDec = engine.computeDecision(1, nowDay, { dryRun: true });
      assert.equal(noOpDec.reasonCode, "empc_active");
      assert.ok(noOpDec.desiredTargetC <= 21.0, `Disabling operative boost must drop target <= 21.0°C, got ${noOpDec.desiredTargetC}°C`);
      assert.doesNotMatch(noOpDec.reasonText, /Operative cold-wall boost/);

      // 5b. Explicit pre_arrival is NOT overwritten by empc_active
      engine.preArrival = { person: "Alex", startedAt: nowDay - 60000, expiresAt: nowDay + 20 * 60000 };
      const preDec = engine.computeDecision(1, nowDay, { dryRun: true });
      assert.equal(preDec.reasonCode, "pre_arrival", "empc_active must defer to active GPS pre_arrival");
      engine.preArrival = null;

      // 5c. Solar PV thermal-mass dump (heat pump) is NOT overwritten by empc_active
      engine.updateConfig({
        energy: { heatingSource: "heat_pump" },
        bridges: { solarPv: { enabled: true, minExportWatts: 1200, maxBoostC: 1.5, maxIndoorC: 23.0 } },
      });
      engine.localMeter.latestExportWatts = 2800;
      const pvDec = engine.computeDecision(1, nowDay, { dryRun: true });
      assert.equal(pvDec.reasonCode, "solar_pv_dump", "empc_active must defer to active Solar PV thermal dump");
    } finally {
      cleanup();
    }
  });

  it("buildEmpcHorizonSteps uses dryRun:true (never clears wfhToday/tomorrowSchedule) and respects modes & overrides", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Date.UTC(2026, 0, 15, 10, 0, 0); // Thursday 10:00 UTC
      const matter = new MultiRoomMatter([{ nodeId: 1, temperatureC: 19.5, targetC: 20.0, humidityPct: 50, mode: "heat" }]);
      const weather = Object.assign(new EventEmitter(), {
        getData: () => ({ current: { tempC: 6.0, windKmh: 10 }, upcoming: [] }),
        refresh() {},
      });
      const presence = Object.assign(new EventEmitter(), {
        getState: () => ({ isHome: false }), // transient Wi-Fi away (must NOT project awayC for 24h)
        poll() {},
      });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.updateConfig({
        location: { timezone: "UTC" },
        temperatures: { dayC: 21.0, nightC: 17.5, ecoC: 18.5, holidayC: 14.0, awayC: 16.0, frostMinC: 8.0 },
        mode: {
          activeMode: "auto",
          wfhToday: true,
          wfhDate: "2026-01-15",
          tomorrowSchedule: "weekend",
          tomorrowDate: "2026-01-16",
        },
        schedules: {
          weekday: [{ start: "00:00", targetC: 17.5, label: "Night" }, { start: "06:45", targetC: 21.0, label: "Day" }, { start: "22:30", targetC: 17.5, label: "Night" }],
          weekend: [{ start: "00:00", targetC: 17.5, label: "Night" }, { start: "08:00", targetC: 20.5, label: "Weekend" }, { start: "23:00", targetC: 17.5, label: "Night" }],
          wfh: [{ start: "00:00", targetC: 17.5, label: "Night" }, { start: "07:00", targetC: 21.5, label: "WFH" }, { start: "22:30", targetC: 17.5, label: "Night" }],
        },
      });

      // 1. Regression: 24h horizon crosses midnight into 2026-01-16 WITHOUT mutating wfhToday or tomorrowSchedule!
      const autoSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.equal(engine.getConfig().mode.wfhToday, true, "24h horizon forecast must NOT auto-clear wfhToday");
      assert.equal(engine.getConfig().mode.wfhDate, "2026-01-15");
      assert.equal(engine.getConfig().mode.tomorrowSchedule, "weekend", "24h horizon forecast must NOT auto-clear tomorrowSchedule");
      assert.equal(autoSteps[0].targetC, 21.5, "Today steps must follow WFH schedule (and ignore transient Wi-Fi away)");
      assert.equal(autoSteps[92].targetC, 20.5, "Tomorrow morning step must follow tomorrowSchedule=weekend");

      // 2. Indefinite Eco mode forecasts flat ecoC across 24h
      engine.updateConfig({ mode: { activeMode: "eco", modeUntil: null } });
      const ecoSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(ecoSteps.every((s) => s.targetC === 18.5 && s.noPreheat === false && s.maxU === 1));
      const ecoPlan = engine.computeEmpcPlan(1, { now, horizonHours: 24, mutateCache: false });
      assert.equal(ecoPlan.forecastMode, "eco");
      assert.equal(ecoPlan.forecastModeUntil, null);

      // 3. Timed Eco (3h -> Auto): first 12 steps (0..11) strictly hold ecoC with noPreheat=true; step 12+ resumes Auto
      const ecoUntilIso = new Date(now + 3 * 3600000).toISOString();
      engine.updateConfig({ mode: { activeMode: "eco", modeUntil: ecoUntilIso } });
      const timedEcoSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(timedEcoSteps.slice(0, 12).every((s) => s.targetC === 18.5 && s.noPreheat === true));
      assert.equal(timedEcoSteps[12].targetC, 21.5, "Step at modeUntil must transition back to Auto schedule");
      assert.equal(timedEcoSteps[12].noPreheat, false);
      const timedEcoPlan = engine.computeEmpcPlan(1, { now, horizonHours: 24, mutateCache: false });
      assert.equal(timedEcoPlan.forecastMode, "eco");
      assert.equal(timedEcoPlan.forecastModeUntil, ecoUntilIso);

      // 4. Timed Off (3h -> Auto): first 12 steps set targetC=frostC & maxU=0; step 12+ resumes Auto
      const offUntilIso = new Date(now + 3 * 3600000).toISOString();
      engine.updateConfig({ mode: { activeMode: "off", modeUntil: offUntilIso } });
      const timedOffSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(timedOffSteps.slice(0, 12).every((s) => s.targetC === 8.0 && s.maxU === 0));
      assert.equal(timedOffSteps[12].targetC, 21.5);
      assert.equal(timedOffSteps[12].maxU, 1);

      // 5. Indefinite Off: targetC=frostC with maxU=1 (so Frost Guard can still fire if room would freeze)
      engine.updateConfig({ mode: { activeMode: "off", modeUntil: null } });
      const offSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(offSteps.every((s) => s.targetC === 8.0 && s.maxU === 1));

      // 6. Holiday with holidayReturnAt: holidayC before return (noPreheat=false to allow return preheat), Auto after
      const holRetIso = new Date(now + 6 * 3600000).toISOString();
      engine.updateConfig({ mode: { activeMode: "holiday", holidayReturnAt: holRetIso } });
      const holSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(holSteps.slice(0, 24).every((s) => s.targetC === 14.0 && s.noPreheat === false));
      assert.equal(holSteps[24].targetC, 21.5);

      // 7. Manual Force Away forecasts awayC across 24h; timed Boost overrides Auto until expiresAt
      engine.updateConfig({ mode: { activeMode: "auto" }, presence: { enabled: true, forceState: "away" } });
      const awaySteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(awaySteps.every((s) => s.targetC === 16.0));
      assert.equal(engine.computeEmpcPlan(1, { now, horizonHours: 24, mutateCache: false }).forecastMode, "away_forced");

      engine.updateConfig({ presence: { forceState: null } });
      engine.getRoomOverrides(1).boost = { targetC: 23.0, startedAt: now, expiresAt: now + 60 * 60000 };
      const boostSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(boostSteps.slice(0, 4).every((s) => s.targetC === 23.0));
      assert.equal(boostSteps[4].targetC, 21.5);
      engine.getRoomOverrides(1).boost = null;

      engine.getRoomOverrides(1).openWindow = { startedAt: now, expiresAt: now + 30 * 60000, dropC: 0.8 };
      const owSteps = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 24 });
      assert.ok(owSteps.slice(0, 2).every((s) => s.targetC === 8.0 && s.maxU === 0));
      assert.equal(owSteps[2].targetC, 21.5);
    } finally {
      cleanup();
    }
  });

  it("clears frozen temperature on Matter 0x8000 sentinel and triggers empc_active fallback on silent thermistor + relay echoes (UH-AUD-05)", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new MatterThermostatClient({ nodeId: 1 });
      matter.connected = true;
      const now = Date.now();
      const staleTs = now - 120 * 60000;
      matter.applyNodeSnapshot({
        node_id: 1,
        available: true,
        attributes: { "1/513/0": 1950, "1/513/18": 2000, "1/513/28": 4 },
      });
      Object.assign(matter.nodes.get(1), { lastReportAt: staleTs, lastTempReportAt: staleTs });

      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 3.0, windKmh: 10 }, upcoming: [] }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.updateConfig({ control: { strategy: "empc_active", empcPreset: "balanced" } });
      Object.assign(engine.ensureEkfState(1), { ts: staleTs, lastObsTs: staleTs, lastTempReportAt: staleTs });

      // Non-temperature relay update (513/41) must NOT mask a 120m silent thermistor or advance EKF lastObsTs
      matter.handleAttributeUpdate(1, "1/513/41", 1);
      assert.equal(matter.getState(1).stale, true, "120m silent 513/0 thermistor must remain stale despite 513/41 relay update");
      const dec = engine.computeDecision(1, now, { dryRun: true });
      assert.notEqual(dec.reasonCode, "empc_active", "empc_active must fall back when temperature observations are >30m stale");
      assert.equal(dec.details.empcApplied?.fallback, true);

      // Matter 0x8000 (-32768) invalid temperature sentinel must clear temperatureC to null and mark stale immediately
      matter.applyNodeSnapshot({
        node_id: 1,
        available: true,
        attributes: { "1/513/0": 2025, "1/513/18": 2000, "1/513/28": 4 },
      });
      assert.equal(matter.getState(1).temperatureC, 20.25);
      assert.equal(matter.getState(1).stale, false);

      matter.handleAttributeUpdate(1, "1/513/0", -32768);
      assert.equal(matter.getState(1).temperatureC, null, "0x8000 sentinel must clear frozen room temperature to null");
      assert.equal(matter.getState(1).stale, true, "0x8000 thermistor fault must mark thermostat state stale immediately");
      const decFault = engine.computeDecision(1, Date.now(), { dryRun: true });
      assert.notEqual(decFault.reasonCode, "empc_active");

      // Boot-time 0x8000 snapshot on a brand-new node must ALSO report stale=true immediately
      matter.applyNodeSnapshot({
        node_id: 2,
        available: true,
        attributes: { "1/513/0": -32768, "1/513/18": 2000, "1/513/28": 4 },
      });
      assert.equal(matter.getState(2).temperatureC, null);
      assert.equal(matter.getState(2).stale, true, "Boot-time 0x8000 snapshot must immediately mark node stale");

      // Post-restart updateEkfAndVtt on a 25-minute-old snapshot must NOT refresh lastObsTs to now
      const agedTs = now - 25 * 60000;
      const eAged = new HeatingAutomationEngine({ db, matter, weather, presence });
      const stAged = eAged.ensureEkfState(1);
      Object.assign(stAged, { ts: agedTs, lastObsTs: agedTs });
      delete stAged.lastTempReportAt;
      const steppedAged = eAged.updateEkfAndVtt(
        { nodeId: 1, available: true, stale: false, temperatureC: 19.5, targetC: 20.0, mode: "heat", lastTempReportAt: agedTs },
        1,
        now
      );
      assert.equal(steppedAged.lastObsTs, agedTs, "updateEkfAndVtt must preserve original sensor lastTempReportAt as lastObsTs");
    } finally {
      cleanup();
    }
  });

  it("persists preArrival, valveExercise, openWindowClearedAt, and split-restart VTT 6h dry-delay progress (UH-AUD-25)", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const mkDeps = (tempC = 18.5, rhPct = 42) => {
        const st = {
          connected: true,
          available: true,
          nodeId: 1,
          temperatureC: tempC,
          humidityPct: rhPct,
          targetC: 16,
          mode: "heat",
          lastTempReportAt: Date.now(),
        };
        return {
          matter: Object.assign(new EventEmitter(), {
            connected: true,
            nodeId: 1,
            getState: () => ({ ...st }),
            getAllNodes: () => [{ ...st }],
            getAllSensors: () => [],
            setTargetTemperature: async () => ({ ok: true }),
            setSystemMode: async () => ({ ok: true }),
          }),
          weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 12, windKmh: 5 } }), refresh() {} }),
          presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: false, effectiveState: "away" }), poll: async () => ({ isHome: false }) }),
        };
      };

      const e1 = new HeatingAutomationEngine({ db, ...mkDeps() });
      const now = Date.now();
      await e1.triggerPreArrival({ minutesAway: 15, holdMinutes: 45, person: "Rayan" });
      e1.valveExercise.set(1, { startedAt: now, expiresAt: now + 180000, targetC: 25 });
      e1.openWindowClearedAt.set(1, now - 30000);
      e1.persistRuntime();

      // Simulate 4.5 hours of dry conditions on elevated VTT mould index (1.20), then flush via prepareShutdown
      const tStart = now - 6 * 3600000;
      const ekf1 = e1.ensureEkfState(1);
      Object.assign(ekf1, {
        ts: tStart,
        lastObsTs: tStart,
        tAir: 21.0,
        tEnv: 19.5,
        vttMouldIndex: 1.20,
        vttDryHours: 0,
        vttUpdatedTs: tStart,
      });
      e1.updateEkfAndVtt({ nodeId: 1, temperatureC: 21.0, humidityPct: 38, targetC: 21.0, mode: "heat", lastTempReportAt: tStart + 4.5 * 3600000 }, 1, tStart + 4.5 * 3600000);
      // Re-add valveExercise after verify before crash simulation vs shutdown flush: test both runtime & EKF flush
      await e1.prepareShutdown();
      // Re-seed valveExercise into runtime to verify constructor hydration across non-graceful restart
      e1.valveExercise.set(1, { startedAt: now, expiresAt: now + 180000, targetC: 25 });
      e1.persistRuntime();

      const savedMid = db.getEkfState(1);
      assert.ok(savedMid.vttDryHours >= 4.4 && savedMid.vttDryHours <= 4.6, `Expected ~4.5h persisted vttDryHours, got ${savedMid.vttDryHours}`);
      assert.equal(savedMid.vttMouldIndex, 1.20, "Mould index should not decay before 6.0h Ojanen dry delay completes");

      // Restart engine and apply another 2.0h of dry conditions (4.5h + 2.0h = 6.5h > 6.0h threshold -> must decay!)
      const e2 = new HeatingAutomationEngine({ db, ...mkDeps(21.0, 38) });
      assert.ok(e2.preArrival && e2.preArrival.person === "Rayan", "preArrival must survive restart");
      assert.equal(e2.valveExercise.get(1)?.targetC, 25, "valveExercise must survive restart");
      assert.equal(e2.computeDecision(1, new Date(), { dryRun: true }).reasonCode, "valve_exercise");
      e2.valveExercise.clear();
      assert.equal(e2.computeDecision(1, new Date(), { dryRun: true }).reasonCode, "pre_arrival");
      assert.equal(e2.openWindowClearedAt.get(1), now - 30000, "openWindowClearedAt must survive restart");

      const afterStep = e2.updateEkfAndVtt(
        { nodeId: 1, temperatureC: 21.0, humidityPct: 38, targetC: 21.0, mode: "heat", lastTempReportAt: tStart + 6.5 * 3600000 },
        1,
        tStart + 6.5 * 3600000
      );
      assert.ok(afterStep.vttDryHours >= 6.4, `Expected cumulative vttDryHours >= 6.4h across restart, got ${afterStep.vttDryHours}`);
      assert.ok(afterStep.vttMouldIndex < 1.20, `Expected VTT mould index decay after 4.5h + 2.0h dry hours, got ${afterStep.vttMouldIndex}`);
    } finally {
      cleanup();
    }
  });

  it("preserves lastEmpcAction across weather_update, skips gas grid_update invalidation, resets on mode/override changes, and auto-bootstraps diurnalElecKw", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Date.UTC(2026, 11, 29, 10, 0, 0);
      const matter = new MultiRoomMatter([{ nodeId: 1, temperatureC: 21.52, targetC: 21.5, humidityPct: 50, mode: "heat" }]);
      const weather = Object.assign(new EventEmitter(), {
        getData: () => ({ current: { tempC: 8.5, windKmh: 15, windDir: 240, tiltedWm2: 50 }, upcoming: [] }),
        refresh() {},
      });
      const presence = Object.assign(new EventEmitter(), {
        getState: () => ({ isHome: true }),
        poll() {},
      });
      const grid = Object.assign(new EventEmitter(), {
        getData: () => ({ current: { gco2: 180 }, upcoming: [] }),
        getSlots: () => [],
      });

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence, grid });
      engine.updateConfig({
        location: { timezone: "UTC" },
        control: { strategy: "empc_active", empcPreset: "balanced" },
        comfort: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
        energy: { heatingSource: "gas_boiler", unitRatePence: 8.65, boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
        schedules: {
          weekday: [{ start: "00:00", targetC: 17.5, label: "Night" }, { start: "07:45", targetC: 21.0, label: "Day" }, { start: "23:00", targetC: 17.5, label: "Night" }],
        },
      });
      engine.ekfStates.set(1, {
        tAir: 21.48,
        tEnv: 17.65,
        qDistKw: 0.15,
        ts: now,
        lastObsTs: now,
        lastInnovationZ: 0.1,
        P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]],
        params: { rIe: 1.77, rEa: 5.62, cI: 2.5, cE: 5.5, aSol: 1.68, kWind: 0.085, qIntKw: 0.21 },
      });

      // 1. Initial live solve populates lastEmpcPlan AND lastEmpcAction without jumping to 22.0°C
      const p1 = engine.computeEmpcPlan(1, { now, mutateCache: true });
      assert.equal(p1.ok, true);
      assert.ok(p1.desiredTargetC <= 21.5, `Initial target must not jump above 21.5°C, got ${p1.desiredTargetC}°C`);
      assert.ok(engine.lastEmpcAction && Number.isFinite(engine.lastEmpcAction.u0), "mutateCache:true must record lastEmpcAction");
      const savedAction = { ...engine.lastEmpcAction };

      // 2. Dashboard preview (mutateCache: false) must NOT mutate lastEmpcAction
      engine.computeEmpcPlan(1, { now: now + 60000, horizonHours: 12, mutateCache: false });
      assert.deepEqual(engine.lastEmpcAction, savedAction, "Read-only preview must not overwrite live lastEmpcAction");

      // 3. Hourly grid_update on a gas_boiler must NOT invalidate lastEmpcPlan (gco2 is always 0 for gas)
      const cachedPlanBeforeGrid = engine.lastEmpcPlan;
      grid.emit("update");
      assert.strictEqual(engine.lastEmpcPlan, cachedPlanBeforeGrid, "gas_boiler must not invalidate eMPC cache on grid_update");

      // 4. Soft weather_update invalidates lastEmpcPlan (forcing fresh solve) while preserving lastEmpcAction (no prevU0=0 shock!)
      engine._invalidateEmpcPlanCache();
      assert.equal(engine.lastEmpcPlan, null);
      assert.deepEqual(engine.lastEmpcAction, savedAction, "Soft invalidation must preserve lastEmpcAction across weather polls");

      // 5. Hard regime changes (setActiveMode / startBoost / HA window) must clear lastEmpcAction immediately
      await engine.setActiveMode("eco");
      assert.equal(engine.lastEmpcAction, null, "Mode switch must hard-reset lastEmpcAction");

      engine.computeEmpcPlan(1, { now: now + 120000, mutateCache: true });
      assert.ok(engine.lastEmpcAction !== null);
      await engine.startBoost({ deltaC: 1.0, minutes: 30 });
      assert.equal(engine.lastEmpcAction, null, "Boost start must hard-reset lastEmpcAction");

      // 6. Auto-bootstrap diurnalElecKw during runPhysicsCalibration even when gas calibration returns skippedStaticBatch
      const baseElecTs = now - 5 * 86400 * 1000;
      const elecRows = [];
      for (let i = 0; i < 160; i++) {
        const ts = baseElecTs + i * 30 * 60000;
        const hr = new Date(ts).getUTCHours();
        elecRows.push({ ts, kwh: hr >= 17 && hr <= 21 ? 0.24 : 0.08 });
      }
      db.upsertMeterReadings("electricity", elecRows, "glowmarkt");
      // Seed >= 20 readings so identifyEkf2R2C succeeds and persists diurnalElecKw
      for (let i = 0; i < 24; i++) {
        db.insertReading({
          ts: now - (24 - i) * 15 * 60000,
          node_id: 1,
          indoor_c: 20.5,
          target_c: 21.0,
          humidity_pct: 50,
          mode: "heat",
          heating_inferred: 0,
          outdoor_c: 8.0,
          wind_kmh: 10,
          solar_wm2: 0,
          presence_home: 1,
          reason: "schedule",
        });
      }
      engine.smartMeter.runPhysicsCalibration = () => ({ ok: true, changed: false, skippedStaticBatch: true, summaryNotes: [] });
      assert.equal(engine.getConfig().energy?.learned?.diurnalElecKw, null);
      engine.runPhysicsCalibration({ now, force: false });
      const learnedProf = engine.getConfig().energy?.learned?.diurnalElecKw;
      assert.ok(Array.isArray(learnedProf) && learnedProf.length === 24, "runPhysicsCalibration must bootstrap diurnalElecKw even when gas calibration is skippedStaticBatch");
    } finally {
      cleanup();
    }
  });
});
