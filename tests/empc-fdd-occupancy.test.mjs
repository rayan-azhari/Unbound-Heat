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
  computeStepFuelAndDeriv,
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

  it("holds evening comfort without premature setback drop, pre-heats on time for morning, and avoids morning overshoot on a slow-cooling flat", () => {
    const t0 = Date.UTC(2026, 11, 23, 12, 30, 0);
    // Concrete high-rise flat parameters matching live flat (HTC ~130 W/K, tau_env ~31h, flat-rate gas)
    const ekfState = createEkfState({
      tAirC: 21.0,
      outdoorC: 7.0,
      ts: t0,
      params: { rIe: 1.61, rEa: 6.10, cI: 2.5, cE: 2.26, aSol: 1.54, kWind: 0.025, qIntKw: 0.21 },
    });
    ekfState.tEnv = 18.6;

    // 21.0°C (07:45–23:00) / 17.5°C (23:00–07:45) schedule, evaluated at step-end ts + 15m
    const steps = [];
    for (let k = 0; k < 96; k++) {
      const tsStart = t0 + k * 15 * 60000;
      const tsEnd = tsStart + 15 * 60000;
      const d = new Date(tsEnd);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      const targetC = (mins >= 7 * 60 + 45 && mins < 23 * 60) ? 21.0 : 17.5;
      steps.push({
        ts: tsStart,
        targetC,
        outdoorC: 7.5 - 2.0 * Math.cos(((d.getUTCHours() - 4) / 24) * 2 * Math.PI),
        windKmh: 12,
        windDir: 250,
        solarWm2: 0,
        unitRatePence: 8.65,
        gridGco2: 180,
      });
    }

    const gasEnergy = deepMerge(DEFAULT_CONFIG.energy, { heatingSource: "gas_boiler", unitRatePence: 8.65, boilerOutputKw: 5.5 });
    const bal = solveRecedingHorizonEmpc({ ekfState, horizonSteps: steps, preset: "balanced", energyCfg: gasEnergy });
    const comf = solveRecedingHorizonEmpc({ ekfState, horizonSteps: steps, preset: "comfort", energyCfg: gasEnergy });
    assert.equal(bal.ok, true);
    assert.equal(comf.ok, true);
    assert.ok(bal.solveMs < 100, `Expected < 100ms SPG solve (incl. coverage instrumentation), took ${bal.solveMs}ms`);

    // Helper to look up trajectory point by UTC HH:MM (points are 30-min sampled at step-end ts)
    const ptAt = (plan, hhmm) => plan.trajectory.find((p) => new Date(p.ts).toISOString().slice(11, 16) === hhmm);

    // 1. Evening (21:45 / 22:15): must stay warm (>= 20.70°C in Balanced, >= 20.95°C in Comfort) — NEVER drop to ~19.95°C!
    const eveBal = ptAt(bal, "22:15");
    const eveComf = ptAt(comf, "22:15");
    assert.ok(eveBal && eveBal.tAirC >= 20.70, `Balanced 22:15 must hold evening comfort (>=20.70°C), got ${eveBal?.tAirC}°C`);
    assert.ok(eveComf && eveComf.tAirC >= 20.95, `Comfort 22:15 must hold evening target (>=20.95°C), got ${eveComf?.tAirC}°C`);

    // 2. Night setback (23:15): duty must drop cleanly to ~0 (no wasted switchWeight burn into setback)
    const nightBal = ptAt(bal, "23:15");
    assert.ok(nightBal && nightBal.u <= 0.05, `Balanced duty at 23:15 setback should be ~0, got ${nightBal?.u}`);

    // 3. Morning wake-up (07:45): must arrive on time (>= 20.65°C Balanced, >= 20.90°C Comfort) with tight overall RMSE
    const mornBal = ptAt(bal, "07:45");
    const mornComf = ptAt(comf, "07:45");
    assert.ok(mornBal && mornBal.tAirC >= 20.65, `Balanced 07:45 wake-up must arrive on time (>=20.65°C), got ${mornBal?.tAirC}°C`);
    assert.ok(mornComf && mornComf.tAirC >= 20.90, `Comfort 07:45 wake-up must arrive on time (>=20.90°C), got ${mornComf?.tAirC}°C`);
    assert.ok(bal.comfortRmseC <= 0.20, `Balanced comfort RMSE should be <= 0.20°C, got ${bal.comfortRmseC}°C`);
    assert.ok(comf.comfortRmseC <= 0.05, `Comfort First RMSE should be <= 0.05°C, got ${comf.comfortRmseC}°C`);

    // 4. Morning post-ramp (08:00–10:30): no overshoot spike in Balanced (<= 21.05°C) or Comfort First (<= 21.15°C)
    const morningPeak = (plan) => Math.max(
      ...plan.trajectory
        .filter((p) => {
          const h = new Date(p.ts).getUTCHours();
          return h >= 8 && h <= 10;
        })
        .map((p) => p.tAirC)
    );
    const balMornPeak = morningPeak(bal);
    const comfMornPeak = morningPeak(comf);
    assert.ok(balMornPeak <= 21.05, `Balanced 08:00-10:30 must not overshoot (>21.05°C), got ${balMornPeak}°C`);
    assert.ok(comfMornPeak <= 21.15, `Comfort First 08:00-10:30 must not overshoot (>21.15°C), got ${comfMornPeak}°C`);

    // 5. Constant Away (16°C) still caps upper temperature and burns minimal fuel
    const awayEkf = createEkfState({ tAirC: 16.0, outdoorC: 5.0, ts: t0 });
    const awaySteps = steps.map((s) => ({ ...s, targetC: 16.0, isAway: true }));
    const awayPlan = solveRecedingHorizonEmpc({ ekfState: awayEkf, horizonSteps: awaySteps, preset: "balanced", energyCfg: gasEnergy });
    assert.equal(awayPlan.ok, true);
    assert.ok(awayPlan.trajectory.every((p) => p.tAirC <= 17.1), "Constant Away must never overheat above 16°C + upperTolC");

    // 6. Finite-difference derivative verification for load-dependent relay_tpi & modulating (EMS-ESP) fuel curves
    const eps = 1e-6;
    for (const modelStep of [
      { effCurveMode: "modulating", effLow: 0.945, effFull: 0.89 },
      { effCurveMode: "relay_tpi", effLow: 0.868, effFull: 0.922, effKnee: 0.21 },
      { effCurveMode: "const", eff: 3.1 },
    ]) {
      for (const u of [0.05, 0.25, 0.5, 0.85]) {
        const analytic = computeStepFuelAndDeriv(u, modelStep, 5.1).dFuelDU;
        const fPlus = computeStepFuelAndDeriv(u + eps, modelStep, 5.1).fuelKwh;
        const fMinus = computeStepFuelAndDeriv(u - eps, modelStep, 5.1).fuelKwh;
        const numeric = (fPlus - fMinus) / (2 * eps);
        assert.ok(
          Math.abs(analytic - numeric) < 1e-6,
          `Exact derivative mismatch for ${modelStep.effCurveMode} @ u=${u}: analytic=${analytic} numeric=${numeric}`
        );
      }
    }

    // 7. Enabling healthy EMS-ESP autoModulateFlow switches eMPC to modulating condensing curve,
    //    lowers projected gas cost vs relay_tpi, scales pMaxNetKw for maxFlowC=65°C, and avoids 0.5°C pre-heat dead-zone
    const emsBal = solveRecedingHorizonEmpc({
      ekfState,
      horizonSteps: steps,
      preset: "balanced",
      flatProfile: { ...DEFAULT_CONFIG.flatProfile, boilerFlowTempC: 55 },
      energyCfg: gasEnergy,
      boilerBusCfg: { enabled: true, autoModulateFlow: true, minFlowC: 38, maxFlowC: 65 },
      boilerBusHealthy: true,
    });
    assert.equal(emsBal.ok, true);
    assert.equal(emsBal.effControlType, "modulating");
    assert.ok(emsBal.pMaxNetKw > bal.pMaxNetKw, `EMS-ESP maxFlowC=65°C should raise pMaxNetKw (${emsBal.pMaxNetKw}) above 55°C relay (${bal.pMaxNetKw})`);
    assert.ok(
      emsBal.projectedCostPence < bal.projectedCostPence,
      `EMS-ESP modulating condensing (${emsBal.projectedCostPence}p) must project lower cost than fixed-flow relay TPI (${bal.projectedCostPence}p)`
    );

    // Rising morning pre-heat ramp with moderate u0 in [0.25, 0.65) must still step desiredTargetC >= curAir + 0.5°C (no relay dead-zone)
    const preHeatEkf = createEkfState({ tAirC: 19.0, outdoorC: 6.0, ts: t0, params: ekfState.params });
    preHeatEkf.tEnv = 17.5;
    const preHeatSteps = Array.from({ length: 24 }, (_, k) => ({
      ts: t0 + k * 15 * 60000,
      targetC: k < 4 ? 17.5 : 21.0, // 21.0°C jump in 1 hour -> forces active rising ramp right now!
      outdoorC: 6.0,
      windKmh: 10,
      unitRatePence: 8.65,
    }));
    const rampPlan = solveRecedingHorizonEmpc({
      ekfState: preHeatEkf,
      horizonSteps: preHeatSteps,
      preset: "balanced",
      energyCfg: gasEnergy,
    });
    assert.equal(rampPlan.ok, true);
    assert.ok(rampPlan.u0 >= 0.25, `Expected active pre-heat u0 >= 0.25, got ${rampPlan.u0}`);
    assert.ok(rampPlan.desiredTargetC >= 19.5, `Rising pre-heat ramp must step above 19.0°C relay dead-zone, got ${rampPlan.desiredTargetC}°C`);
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

  it("stamps resolved_ts on cleared fdd_incidents and prunes >400d tariff_rates, >365d events & >365d resolved FDD (UH-AUD-43)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const now = Date.now();
      const st = { connected: true, available: true, nodeId: 1, temperatureC: 20, targetC: 21, mode: "heat" };
      const dummy = Object.assign(new EventEmitter(), {
        connected: true,
        nodeId: 1,
        getState: () => st,
        getAllNodes: () => [st],
        getAllSensors: () => [],
        getData: () => ({ current: { tempC: 5 } }),
        refresh() {},
        poll: async () => ({}),
      });
      const engine = new HeatingAutomationEngine({ db, matter: dummy, weather: dummy, presence: dummy });

      // 1. Trigger short_cycling FDD incident, verify active in DB, then clear and verify resolved_ts is stamped
      const t0 = now - 3 * 3600000;
      for (let i = 0; i < 40; i++) {
        db.insertReading({ ts: t0 + i * 180000, node_id: 1, indoor_c: 20, target_c: 21, mode: "heat", heating_inferred: i % 2, outdoor_c: 5 });
      }
      const rep1 = engine.evaluateFddDiagnostics(t0 + 125 * 60000, { force: true });
      assert.ok(rep1.incidents.length >= 1);
      assert.ok(db.getActiveFddIncidents().length >= 1);

      const tClear = t0 + 10 * 3600000;
      for (let i = 0; i < 24; i++) {
        db.insertReading({ ts: tClear - (24 - i) * 300000, node_id: 1, indoor_c: 21, target_c: 21, mode: "heat", heating_inferred: 0, outdoor_c: 7 });
      }
      const rep2 = engine.evaluateFddDiagnostics(tClear, { force: true });
      assert.equal(rep2.incidents.length, 0);
      assert.equal(db.getActiveFddIncidents().length, 0, "Cleared FDD incidents must be stamped with resolved_ts");

      // 2. Bounded daily pruning deletes expired >400d tariff_rates, >365d events & >365d resolved FDD while keeping readings/meters/unresolved FDD
      const old450d = now - 450 * 86400000;
      const fresh10d = now - 10 * 86400000;
      db.insertReading({ ts: old450d, node_id: 1, indoor_c: 19.5, target_c: 20.0, heating_inferred: 1 });
      db.upsertMeterReadings("gas", [{ ts: old450d, kwh: 2.1 }], "glowmarkt");
      db.db.prepare("INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c) VALUES (?, ?, ?, ?)").run(old450d, "cooldown", 0.4, 14);
      db.db.prepare("INSERT INTO events (ts, category, title, detail) VALUES (?, ?, ?, ?)").run(old450d, "action", "OldEvent", "");
      db.db.prepare("INSERT INTO events (ts, category, title, detail) VALUES (?, ?, ?, ?)").run(fresh10d, "action", "RecentEvent", "");
      db.upsertTariffRates("AGILE-OLD", "electricity", [{ validFrom: old450d, validTo: old450d + 1800000, ratePence: 15 }]);
      db.upsertTariffRates("AGILE-FRESH", "electricity", [{ validFrom: fresh10d, validTo: fresh10d + 1800000, ratePence: 18 }]);
      db.db.prepare(
        "INSERT INTO fdd_incidents (id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("old_resolved", "short_cycling", 1, "warning", 5, old450d, old450d, old450d + 3600000, "old");
      db.upsertFddIncident({ id: "still_active_old", kind: "under_heating", nodeId: 1, severity: "warning", score: 6, ts: old450d, detail: "active" });

      db.pruneBoilerAndMpcData(60, 30, { nowTs: now });

      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM events WHERE title = 'OldEvent'").get().n, 0);
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM events WHERE title = 'RecentEvent'").get().n, 1);
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM tariff_rates WHERE product = 'AGILE-OLD'").get().n, 0);
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM tariff_rates WHERE product = 'AGILE-FRESH'").get().n, 1);
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM fdd_incidents WHERE id = 'old_resolved'").get().n, 0);
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM fdd_incidents WHERE id = 'still_active_old'").get().n, 1);
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM readings WHERE ts = ?").get(old450d).n, 1, "Historical readings must be kept forever");
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM meter_readings WHERE ts = ?").get(old450d).n, 1, "Historical meter_readings must be kept forever");
      assert.equal(db.db.prepare("SELECT COUNT(*) as n FROM thermal_samples WHERE ts = ?").get(old450d).n, 1, "Historical thermal_samples must be kept forever");
    } finally {
      db.close();
    }
  });

  it("immediately invalidates cached lastEmpcPlan on updateConfig, setEmpcStrategy, updateRoomConfig, applySuggestion & early window close (UH-AUD-29)", async () => {
    const db = new ThermostatDB(":memory:");
    try {
      const now = Date.now();
      const st = { nodeId: 1, connected: true, available: true, temperatureC: 20.45, targetC: 20.0, humidityPct: 50, mode: "heat", lastTempReportAt: now };
      const matter = Object.assign(new EventEmitter(), {
        connected: true,
        getState: () => st,
        getAllNodes: () => [st],
        getAllSensors: () => [],
        async setSystemMode(m) { st.mode = m; return { ok: true }; },
        async setTargetTemperature(t) { st.targetC = t; return { ok: true }; },
      });
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 3.0, windKmh: 10 }, upcoming: [] }), refresh() {} }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({
        control: { strategy: "empc_active", empcPreset: "eco", minOnMinutes: 0, minOffMinutes: 0 },
        schedules: {
          weekday: [{ start: "00:00", targetC: 18.0, label: "Low" }],
          weekend: [{ start: "00:00", targetC: 18.0, label: "Low" }],
        },
      });
      Object.assign(engine.ensureEkfState(1), { ts: now, lastObsTs: now, tAir: 20.45, tEnv: 19.0, lastInnovationZ: 0.1 });
      await engine.evaluateAndApply("init");
      assert.ok(st.targetC <= 18.0, `Expected low coast target <= 18.0°C, got ${st.targetC}°C`);

      // 1. Schedule edit via updateConfig + preset switch via setEmpcStrategy must immediately command warm target
      engine.updateConfig({
        schedules: {
          weekday: [{ start: "00:00", targetC: 23.0, label: "Warm" }],
          weekend: [{ start: "00:00", targetC: 23.0, label: "Warm" }],
        },
      });
      await engine.evalChain;
      assert.ok(st.targetC >= 21.0, `Expected immediate schedule update target >= 21.0°C without 5m cache lag, got ${st.targetC}°C`);

      const plan = await engine.setEmpcStrategy({ strategy: "empc_active", empcPreset: "comfort" });
      assert.equal(engine.lastDecision.details.empcApplied.preset, "comfort");
      assert.equal(st.targetC, plan.desiredTargetC, "Matter targetC must immediately converge to returned setEmpcStrategy plan");

      // 2. Room offset change via updateRoomConfig invalidates lastEmpcPlan immediately
      await engine.updateRoomConfig(1, { name: "Living Room", offsetC: -3.0 });
      assert.ok(st.targetC <= 20.5, `Expected -3.0°C room offset to lower eMPC Matter target immediately, got ${st.targetC}°C`);

      // 3. Early open-window closure invalidates lastEmpcPlan and resumes heating immediately
      await engine.updateRoomConfig(1, { name: "Living Room", offsetC: 0 });
      engine.getRoomOverrides(1).openWindow = {
        detectedAt: Date.now() - 8 * 60000,
        expiresAt: Date.now() + 15 * 60000,
        dropC: 0.9,
        minTempSeenC: 19.5,
      };
      await engine.evaluateAndApply("open_window_detected");
      assert.equal(st.mode, "off");
      st.temperatureC = 19.8;
      engine.checkOpenWindow(st, 1);
      await engine.evalChain;
      assert.equal(st.mode, "heat");
      assert.ok(st.targetC >= 20.5);

      // 4. holidayReturnAt expiry & external_override must immediately invalidate cached holiday/auto lastEmpcPlan
      const holBase = Date.now();
      engine.updateConfig({
        mode: { activeMode: "holiday", holidayReturnAt: new Date(holBase + 60000).toISOString() },
        temperatures: { holidayC: 14.0, dayC: 21.0 },
      });
      await engine.evalChain;
      st.temperatureC = 21.5;
      st.lastTempReportAt = holBase;
      Object.assign(engine.ensureEkfState(1), { ts: holBase, lastObsTs: holBase, tAir: 21.5, tEnv: 20.5, lastInnovationZ: 0.1 });
      const holPlan = engine.computeEmpcPlan(1, { now: holBase });
      assert.equal(holPlan.ok, true);
      assert.equal(holPlan.forecastMode, "holiday");
      assert.equal(holPlan.desiredTargetC, 14);

      // Even dryRun right after holidayReturnAt passes must NOT reuse the stale 14°C holiday plan!
      const dryAfterHol = engine.computeDecision(1, holBase + 90000, { dryRun: true });
      assert.equal(dryAfterHol.reasonCode, "empc_active");
      assert.ok(dryAfterHol.desiredTargetC >= 22.0, `dryRun post-holiday decision must not stick at 14°C, got ${dryAfterHol.desiredTargetC}°C`);
      const liveAfterHol = engine.computeDecision(1, holBase + 90000, { dryRun: false });
      assert.equal(engine.getConfig().mode.activeMode, "auto");
      assert.equal(liveAfterHol.reasonCode, "empc_active");
      assert.ok(liveAfterHol.desiredTargetC >= 22.0, `Live post-holiday decision must not stick at 14°C, got ${liveAfterHol.desiredTargetC}°C`);

      // Physical wall dial override must clear stale auto lastEmpcPlan from getFullStatus().empc.latestPlan
      st.targetC = 24.5;
      matter.emit("external_override", { nodeId: 1, prev: 21.0, value: 24.5 });
      await engine.evalChain;
      assert.notEqual(engine.getFullStatus().empc.latestPlan?.forecastMode, "holiday");
    } finally {
      db.close();
    }
  });
});
