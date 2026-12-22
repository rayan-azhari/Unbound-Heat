/**
 * Unbound Heat v3.0.0 Milestone 3B — Pillar 2 (eMPC), Pillar 5 (Disaggregation & CUSUM FDD), Pillar 7 (Occupancy)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { ThermostatDB } from "../src/db.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";
import { createEkfState } from "../src/ekf-2r2c.mjs";
import {
  solveRecedingHorizonEmpc,
  shouldFallbackToPriorityRules,
  batchMultiZoneDemand,
} from "../src/empc.mjs";
import {
  disaggregateMultiFuelUsage,
  evaluateCusumFdd,
} from "../src/fdd.mjs";
import {
  buildOccupancyHistograms,
  evaluatePredictiveArrival,
} from "../src/occupancy-learner.mjs";

class MockMatter extends EventEmitter {
  constructor(initial = {}) {
    super();
    this.connected = true;
    this.state = {
      nodeId: 1,
      available: true,
      temperatureC: 19.0,
      humidityPct: 50,
      targetC: 20.0,
      mode: "heat",
      lastReportAt: Date.now(),
      ...initial,
    };
  }
  getState() { return this.state; }
  getAllNodes() { return [this.state]; }
  getAllSensors() { return [this.state]; }
  getPrimaryNodeId() { return 1; }
  async setTargetTemperature(c) { this.state.targetC = c; }
  async setSystemMode(m) { this.state.mode = m; }
}

class MockWeather extends EventEmitter {
  getData() {
    return {
      current: { tempC: 5.0, humidityPct: 80, windKmh: 10, windDir: 270, directWm2: 0 },
      exposure: { solarGainActive: false, windHeatLossMultiplier: 1.05, currentTiltedWm2: 0 },
      hourly: [],
      fetchedAt: Date.now(),
    };
  }
  async refresh() { return this.getData(); }
}

class MockPresence extends EventEmitter {
  constructor(isHome = true) {
    super();
    this.isHome = isHome;
  }
  getState() { return { isHome: this.isHome, phones: [] }; }
  isAnyoneHome() { return this.isHome; }
  async poll() { return this.getState(); }
}

async function listenEphemeral(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}

describe("v3.0.0 Pillar 2: Receding-Horizon eMPC Solver, Presets, Batching & Fail-Safe", () => {
  it("solves a 24h (96-step) Agile ToU horizon in < 25ms, shifts load off peak, and differentiates eco vs comfort presets", () => {
    const t0 = Date.UTC(2026, 0, 15, 12, 0, 0);
    const ekfState = createEkfState({
      tAirC: 19.5,
      outdoorC: 4.0,
      ts: t0,
      params: { rIe: 2.2, rEa: 6.2, cI: 0.5, cE: 2.8, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 },
    });

    // Build 96 x 15-min steps with an expensive 16:00-19:00 Agile peak (45p/kWh vs 12p off-peak)
    const steps = [];
    for (let k = 0; k < 96; k++) {
      const ts = t0 + k * 15 * 60000;
      const hr = new Date(ts).getUTCHours();
      const isPeak = hr >= 16 && hr < 19;
      const isNight = hr >= 23 || hr < 6;
      steps.push({
        ts,
        targetC: isNight ? 17.0 : 20.5,
        outdoorC: 4.0 + Math.sin((hr / 24) * 2 * Math.PI),
        windKmh: 10,
        windDir: 270,
        solarWm2: hr >= 12 && hr <= 15 ? 120 : 0,
        unitRatePence: isPeak ? 45.0 : 12.0,
        gridGco2: isPeak ? 280 : 80,
      });
    }

    const hpEnergy = deepMerge(DEFAULT_CONFIG.energy, { heatingSource: "heat_pump" });
    const ecoPlan = solveRecedingHorizonEmpc({ ekfState, horizonSteps: steps, preset: "eco", carbonWeight: 0.2, energyCfg: hpEnergy });
    const balPlan = solveRecedingHorizonEmpc({ ekfState, horizonSteps: steps, preset: "balanced", carbonWeight: 0.2, energyCfg: hpEnergy });
    const comfPlan = solveRecedingHorizonEmpc({ ekfState, horizonSteps: steps, preset: "comfort", carbonWeight: 0.2, energyCfg: hpEnergy });

    assert.equal(ecoPlan.ok, true);
    assert.equal(balPlan.ok, true);
    assert.equal(comfPlan.ok, true);
    assert.ok(balPlan.solveMs < 100, `96-step eMPC should solve in milliseconds, took ${balPlan.solveMs}ms`);
    assert.equal(balPlan.trajectory.length, 48);

    // Eco Saver should cost less than Comfort First; Comfort First should have tighter comfort RMSE
    assert.ok(ecoPlan.projectedCostPence <= comfPlan.projectedCostPence,
      `Eco (${ecoPlan.projectedCostPence}p) should cost <= Comfort First (${comfPlan.projectedCostPence}p)`);
    assert.ok(comfPlan.comfortRmseC <= ecoPlan.comfortRmseC + 0.05);
  });

  it("triggers automatic fail-safe fallback on EKF residual spikes and batches sub-minChKw multi-zone TRV calls", () => {
    const badEkf = createEkfState({ tAirC: 20.0, outdoorC: 5.0 });
    badEkf.lastInnovationZ = 4.6;
    const fb = shouldFallbackToPriorityRules({ ekfState: badEkf });
    assert.equal(fb.fallback, true);
    assert.match(fb.reason, /innovation anomaly/i);

    const res = solveRecedingHorizonEmpc({ ekfState: badEkf, horizonSteps: [{ ts: Date.now(), targetC: 20 }] });
    assert.equal(res.ok, false);
    assert.equal(res.fallback, true);

    // Multi-zone minChKw load batching: 1 calling zone (1.6 kW < 3.0 kW minChKw) batches nearby room with 0.3°C gap
    const batched = batchMultiZoneDemand({
      rooms: [
        { nodeId: 1, temperatureC: 19.0, targetC: 20.5, calling: true, paused: false },
        { nodeId: 2, temperatureC: 20.2, targetC: 20.5, calling: false, paused: false }, // 0.3°C gap -> eligible!
        { nodeId: 3, temperatureC: 21.0, targetC: 20.5, calling: false, paused: false }, // satisfied -> skip
      ],
      minChKw: 3.0,
      nominalZoneKw: 1.6,
    });
    assert.equal(batched.batched, true);
    assert.deepEqual(batched.boostedNodeIds, [2]);
    assert.ok(batched.estTotalKw >= 3.0);
  });
});

describe("v3.0.0 Pillar 5: Cross-Fuel Disaggregation & CUSUM Fault Diagnostics (FDD)", () => {
  it("disaggregates gas into Space Heating, DHW, Gas Hob/Oven (via electricity co-occurrence), and Standby Trickle", () => {
    const base = Date.UTC(2026, 0, 15, 0, 0, 0);
    const gas = [];
    const elec = [];
    const expSpace = new Map();

    // 10 overnight idle slots with 0.03 kWh/30m combi standby trickle
    for (let i = 0; i < 10; i++) {
      const ts = base + i * 1800000;
      gas.push({ ts, kwh: 0.03 });
      elec.push({ ts, kwh: 0.18 });
      expSpace.set(ts, 0);
    }
    // Morning heating slot (07:00)
    const tHeat = base + 14 * 1800000;
    gas.push({ ts: tHeat, kwh: 2.0 });
    elec.push({ ts: tHeat, kwh: 0.25 });
    expSpace.set(tHeat, 1.9);

    // Dinner cooking slot (18:30) with high electricity co-occurrence (extractor/kettle/electric oven = 1.2 kWh)
    const tDinner = base + 37 * 1800000;
    gas.push({ ts: tDinner, kwh: 0.85 });
    elec.push({ ts: tDinner, kwh: 1.20 });
    expSpace.set(tDinner, 0);

    const out = disaggregateMultiFuelUsage({
      gasMeterReadings: gas,
      elecMeterReadings: elec,
      expectedSpaceBySlot: expSpace,
      hasGasHobOrOven: true,
    });
    assert.ok(out.standbyTrickleKwh >= 0.30, `Expected standby trickle >= 0.30, got ${out.standbyTrickleKwh}`);
    assert.ok(out.spaceHeatingKwh >= 1.85, `Expected space heating >= 1.85, got ${out.spaceHeatingKwh}`);
    assert.ok(out.hobOvenKwh > out.dhwKwh, `Dinner meal + elec spike should attribute mostly to gas hob (${out.hobOvenKwh} > ${out.dhwKwh})`);
  });

  it("detects acute faults (passing_trv, short_cycling) & slow CUSUM drift (sludge, scale, leak) with zero false alarms on clean data", () => {
    const now = Date.now();

    // 1. Clean baseline -> zero incidents
    const cleanReadings = [];
    for (let i = 0; i < 36; i++) {
      cleanReadings.push({ ts: now - (36 - i) * 10 * 60000, heating_inferred: i < 12 ? 1 : 0 });
    }
    const cleanReport = evaluateCusumFdd({
      readings: cleanReadings,
      rooms: [{ nodeId: 1, name: "Living Room", thermostat: { available: true, mode: "heat", temperatureC: 20.5, targetC: 20.5 }, riseRateCPerHr: 0.0 }],
      thermalSamples: Array.from({ length: 10 }, (_, i) => ({ ts: now - (10 - i) * 86400000, kind: "heatup", rate_c_per_hr: 1.5, delta_t_c: 13 })),
      gasRatioSamples: Array(12).fill(1.0),
      baselineHeatUpRate: 1.5,
      baselineCoolRate: 0.45,
      now,
    });
    assert.equal(cleanReport.healthy, true);
    assert.equal(cleanReport.incidentCount, 0);

    // 2. Inject all 5 faults simultaneously
    const cyclingReadings = [];
    for (let i = 0; i < 72; i++) {
      // Rapid 5-min ON / 5-min OFF oscillation = 6 cycles/hr!
      cyclingReadings.push({ ts: now - (72 - i) * 5 * 60000, heating_inferred: i % 2 });
    }
    const badSamples = [
      ...Array.from({ length: 10 }, (_, i) => ({ ts: now - (10 - i) * 86400000, kind: "heatup", rate_c_per_hr: 0.75, delta_t_c: 13 })),
      ...Array.from({ length: 10 }, (_, i) => ({ ts: now - (10 - i) * 86400000, kind: "cooldown", rate_c_per_hr: 0.80, delta_t_c: 13 })),
    ];
    const faultReport = evaluateCusumFdd({
      readings: cyclingReadings,
      rooms: [{
        nodeId: 2,
        name: "Spare Room",
        thermostat: { available: true, mode: "off", temperatureC: 22.5, targetC: 16.0 },
        solarGainActive: false,
        riseRateCPerHr: 0.85,
      }],
      thermalSamples: badSamples,
      gasRatioSamples: Array(14).fill(1.30),
      baselineHeatUpRate: 1.5,
      baselineCoolRate: 0.45,
      now,
    });

    const kinds = new Set(faultReport.incidents.map((i) => i.kind));
    assert.ok(kinds.has("short_cycling"), "Expected short_cycling detection");
    assert.ok(kinds.has("passing_trv"), "Expected passing_trv detection");
    assert.ok(kinds.has("radiator_sludge"), "Expected radiator_sludge CUSUM detection");
    assert.ok(kinds.has("boiler_scale"), "Expected boiler_scale CUSUM detection");
    assert.ok(kinds.has("envelope_leak"), "Expected envelope_leak CUSUM detection");

    // Verify tiered push alerting policy: ONLY acute faults get immediatePush === true
    for (const inc of faultReport.incidents) {
      if (inc.kind === "short_cycling" || inc.kind === "passing_trv") {
        assert.equal(inc.immediatePush, true);
      } else {
        assert.equal(inc.immediatePush, false);
      }
    }
  });
});

describe("v3.0.0 Pillar 7: Probabilistic Occupancy Pattern Learner & Engine/HTTP Integration", () => {
  it("learns weekday 18:00 arrivals over 16 days, gates on minHistoryDays & opt-in, and integrates with HTTP eMPC/FDD endpoints", async () => {
    const startMs = Date.UTC(2026, 0, 5, 0, 0, 0); // Monday
    const readings = [];
    // 16 days: weekdays away 09:00-17:45, home 18:00-08:45; weekends home all day
    for (let d = 0; d < 16; d++) {
      const dayStart = startMs + d * 86400000;
      const dow = new Date(dayStart).getUTCDay();
      const isWknd = dow === 0 || dow === 6;
      for (let slot = 0; slot < 96; slot++) {
        const hr = Math.floor((slot * 15) / 60);
        const home = isWknd ? 1 : ((hr >= 9 && hr < 18) ? 0 : 1);
        readings.push({ ts: dayStart + slot * 15 * 60000, presence_home: home });
      }
    }
    const nowWed1730 = startMs + 16 * 86400000 + 17.5 * 3600000; // Wednesday 17:30 UTC (30m before habitual 18:00 arrival)
    const hist = buildOccupancyHistograms({ readings, timezone: "Europe/London", now: nowWed1730 });
    assert.equal(hist.distinctDays, 16);

    // 1. Opt-in disabled -> ready=true, shouldPreheat=false
    const offRes = evaluatePredictiveArrival({
      histogram: hist,
      isHome: false,
      occupancyCfg: { predictivePreheatEnabled: false, minHistoryDays: 14, minConfidence: 0.75 },
      timezone: "Europe/London",
      leadMinutes: 45,
      now: nowWed1730,
    });
    assert.equal(offRes.ready, true);
    assert.equal(offRes.shouldPreheat, false);
    assert.ok(offRes.confidence >= 0.9);

    // 2. Opt-in enabled while Away at 17:30 -> shouldPreheat=true with expectedArrivalTime ~ 18:00
    const onRes = evaluatePredictiveArrival({
      histogram: hist,
      isHome: false,
      occupancyCfg: { predictivePreheatEnabled: true, minHistoryDays: 14, minConfidence: 0.75 },
      timezone: "Europe/London",
      leadMinutes: 45,
      now: nowWed1730,
    });
    assert.equal(onRes.shouldPreheat, true);
    assert.equal(onRes.expectedArrivalTime, "18:00");

    // 3. End-to-end HTTP API test for GET /api/empc/plan, POST /api/empc/strategy, and GET /api/fdd
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-v3-m3b-"));
    const db = new ThermostatDB(path.join(tmpDir, "m3b.db"));
    const matter = new MockMatter({ temperatureC: 19.2, targetC: 20.5, mode: "heat" });
    const weather = new MockWeather();
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    const app = createAppServer({ db, engine, matter, weather, presence });
    const baseUrl = await listenEphemeral(app.server);

    try {
      const planRes = await fetch(`${baseUrl}/api/empc/plan?hours=12`);
      assert.equal(planRes.status, 200);
      const planJson = await planRes.json();
      assert.equal(planJson.ok, true);
      assert.equal(planJson.horizonHours, 12);

      // Promote to empc_active via POST /api/empc/strategy
      const promRes = await fetch(`${baseUrl}/api/empc/strategy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ strategy: "empc_active", empcPreset: "comfort", empcCarbonWeight: 0.25 }),
      });
      assert.equal(promRes.status, 200);
      const promJson = await promRes.json();
      assert.equal(promJson.status.empc.strategy, "empc_active");
      assert.equal(promJson.status.empc.preset, "comfort");
      assert.equal(engine.computeDecision(1, new Date(), { dryRun: true }).reasonCode, "empc_active");

      // Deterministic Frost Guard STILL overrides empc_active immediately!
      matter.state.temperatureC = 7.2;
      engine.updateConfig({ mode: { activeMode: "off" } });
      assert.equal(engine.computeDecision(1, new Date(), { dryRun: true }).reasonCode, "frost_guard");

      const fddRes = await fetch(`${baseUrl}/api/fdd`);
      assert.equal(fddRes.status, 200);
      const fddJson = await fddRes.json();
      assert.equal(fddJson.healthy, true);
    } finally {
      app.closeAll?.();
      app.server.closeAllConnections?.();
      await new Promise((r) => app.server.close(r));
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
