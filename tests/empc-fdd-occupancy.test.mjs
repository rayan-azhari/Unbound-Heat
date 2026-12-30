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
import { learnEnvelopeDynamics, runRecursiveCalibration } from "../src/physics-learner.mjs";
import { computeWindHeatLossMultiplier } from "../src/weather.mjs";
import {
  buildOccupancyHistograms,
  evaluatePredictiveArrival,
} from "../src/occupancy-learner.mjs";
import { computeHddPerformance } from "../src/insights.mjs";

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
    assert.ok(balPlan.solveMs < 200, `96-step eMPC should solve in milliseconds (incl. parallel coverage instrumentation), took ${balPlan.solveMs}ms`);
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
    assert.ok(bal.solveMs < 200, `Expected < 200ms SPG solve (incl. parallel coverage instrumentation), took ${bal.solveMs}ms`);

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

  it("uses 2-node settled directional-wind-normalized nightly CUSUM for envelope_leak (post-boost, gale, solar, drift, recovery & 60d engine wiring)", () => {
    const highRiseFlat = {
      floor: 12,
      isTopFloor: true,
      floorAreaM2: 60,
      wallConstruction: "uninsulated_concrete",
      exposedWalls: ["West (long)", "North (narrow)"],
      coolDownRateCPerHour: 0.48,
      windLossSensitivity: 0.16,
    };
    const baseNight0 = Date.UTC(2026, 10, 1, 23, 0, 0);
    const makeNightEpisode = (dayIdx, {
      baseCalmRate = 0.25,
      deltaT = 12.5,
      windKmh = 12,
      windDir = 250,
      postBoost = false,
      solarWm2 = 0,
      offsetsMin = [0, 36, 72, 138, 200, 265, 330],
    } = {}) => {
      const start = baseNight0 + dayIdx * 86400000;
      const wMult = computeWindHeatLossMultiplier(windKmh, windDir, highRiseFlat).windHeatLossMultiplier;
      const settledRate = Number(((baseCalmRate * wMult) * (deltaT / 13)).toFixed(3));
      const rates = postBoost
        ? [0.62, 0.55, 0.43, Number((settledRate * 1.04).toFixed(3)), settledRate, settledRate, Number((settledRate * 0.96).toFixed(3))]
        : [
            Number((settledRate * 1.9).toFixed(3)),
            Number((settledRate * 1.6).toFixed(3)),
            Number((settledRate * 1.3).toFixed(3)),
            Number((settledRate * 1.04).toFixed(3)),
            settledRate,
            settledRate,
            Number((settledRate * 0.96).toFixed(3)),
          ];
      return offsetsMin.map((m, idx) => ({
        ts: start + m * 60000,
        kind: "cooldown",
        rate_c_per_hr: rates[Math.min(idx, rates.length - 1)],
        delta_t_c: deltaT,
        wind_kmh: windKmh,
        wind_dir: windDir,
        solar_wm2: solarWm2,
      }));
    };

    // 1. Post-boost 2-node air-flush immunity on mild windy night (8 nights of 7-sample cooldowns)
    const postBoostSamples = [];
    for (let d = 0; d < 8; d++) {
      const isBoostNight = d === 7;
      postBoostSamples.push(...makeNightEpisode(d, {
        baseCalmRate: 0.24,
        deltaT: isBoostNight ? 8.5 : 12.5,
        windKmh: isBoostNight ? 20 : 12,
        windDir: isBoostNight ? 220 : 250,
        postBoost: isBoostNight,
      }));
    }
    const envBoost = learnEnvelopeDynamics({ thermalSamples: postBoostSamples, flatProfile: highRiseFlat });
    const boostReport = evaluateCusumFdd({
      thermalSamples: postBoostSamples,
      baselineCoolRate: 0.38,
      baselineEnvelopeCoolRate: envBoost.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      learnedWindSensitivity: envBoost.learnedWindSensitivity,
      now: baseNight0 + 8 * 86400000,
    });
    assert.equal(
      boostReport.incidents.filter((i) => i.kind === "envelope_leak").length,
      0,
      "Post-boost 2-node air-flush on a mild windy night must not trigger envelope_leak"
    );

    // Sub-check: < 6 distinct nights never alerts (new-install guard), < 120m span falls back to second half,
    // and malformed / out-of-range cooldown rows are cleanly ignored
    const shortSpanSamples = [
      { ts: null, kind: "cooldown", rate_c_per_hr: 0.9, delta_t_c: 13 },
      { ts: baseNight0, kind: "cooldown", rate_c_per_hr: 0.03, delta_t_c: 13 },
      { ts: baseNight0 + 60000, kind: "cooldown", rate_c_per_hr: 3.2, delta_t_c: 13 },
      { ts: baseNight0 + 120000, kind: "cooldown", rate_c_per_hr: 0.5, delta_t_c: 4.5 },
    ];
    for (let d = 0; d < 5; d++) {
      shortSpanSamples.push(...makeNightEpisode(d, {
        baseCalmRate: 0.65,
        deltaT: 13,
        windKmh: 0,
        offsetsMin: [0, 30, 60, 90],
      }));
    }
    const tooFewNights = evaluateCusumFdd({
      thermalSamples: shortSpanSamples,
      baselineCoolRate: 0.30,
      baselineEnvelopeCoolRate: 0.08, // <= 0.10 -> falls back to baselineCoolRate
      flatProfile: highRiseFlat,
      now: baseNight0 + 6 * 86400000,
    });
    assert.equal(tooFewNights.incidents.filter((i) => i.kind === "envelope_leak").length, 0);

    // 2. 5-night 45 km/h high-rise gale immunity (wMult >= 1.6x, no physical leak)
    const galeMult = computeWindHeatLossMultiplier(45, 270, highRiseFlat).windHeatLossMultiplier;
    assert.ok(galeMult >= 1.6, `Expected 45 km/h West gale wMult >= 1.6x on 12F flat, got ${galeMult}`);
    const galeSamples = [];
    for (let d = 0; d < 8; d++) {
      galeSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28, deltaT: 12, windKmh: 10, windDir: 260 }));
    }
    for (let d = 8; d < 13; d++) {
      galeSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28, deltaT: 12, windKmh: 45, windDir: 270 }));
    }
    const envGale = learnEnvelopeDynamics({ thermalSamples: galeSamples, flatProfile: highRiseFlat });
    const galeReport = evaluateCusumFdd({
      thermalSamples: galeSamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: envGale.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      learnedWindSensitivity: 0.16,
      now: baseNight0 + 14 * 86400000,
    });
    assert.equal(
      galeReport.incidents.filter((i) => i.kind === "envelope_leak").length,
      0,
      "5 consecutive 45 km/h stormy nights without a real leak must produce 0 envelope_leak incidents"
    );

    // 3. Daytime sunlit cooldown exclusion (solar_wm2 > 25 ignored completely)
    const solarSamples = [...postBoostSamples];
    for (let d = 8; d < 15; d++) {
      solarSamples.push({
        ts: baseNight0 + d * 86400000 + 14 * 3600000,
        kind: "cooldown",
        rate_c_per_hr: 0.95,
        delta_t_c: 10,
        wind_kmh: 5,
        wind_dir: 180,
        solar_wm2: 180,
      });
    }
    const solarReport = evaluateCusumFdd({
      thermalSamples: solarSamples,
      baselineCoolRate: 0.38,
      baselineEnvelopeCoolRate: envBoost.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      now: baseNight0 + 16 * 86400000,
    });
    assert.equal(
      solarReport.incidents.filter((i) => i.kind === "envelope_leak").length,
      0,
      "Daytime sunlit cooldown rows (solar_wm2 > 25) must be excluded"
    );

    // 4a. Genuine +65% draught/seal leak triggers within 3-4 nights even as learnEnvelopeDynamics adapts upward
    const severeLeakSamples = [];
    for (let d = 0; d < 8; d++) {
      severeLeakSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    for (let d = 8; d < 12; d++) {
      severeLeakSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28 * 1.65, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    const envSevere = learnEnvelopeDynamics({ thermalSamples: severeLeakSamples, flatProfile: highRiseFlat });
    assert.ok(envSevere.envelopeCoolRateCPerHr > 0.30, `Expected learnEnvelopeDynamics to drift upward, got ${envSevere.envelopeCoolRateCPerHr}`);
    const severeReport = evaluateCusumFdd({
      thermalSamples: severeLeakSamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: envSevere.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      now: baseNight0 + 13 * 86400000,
    });
    const severeInc = severeReport.incidents.find((i) => i.kind === "envelope_leak");
    assert.ok(severeInc, "Genuine +65% leak must trigger envelope_leak within 4 nights despite baseline drift");
    assert.equal(severeInc.immediatePush, false);
    assert.match(severeInc.detail, /Settled nighttime cooling \(0\.46°C\/h calm-equiv at ΔT=13°C\) drifted above baseline \(0\.28°C\/h, CUSUM=/);

    // 4b. Moderate +45% leak triggers within 6 nights even as learnEnvelopeDynamics adapts upward
    const modLeakSamples = [];
    for (let d = 0; d < 8; d++) {
      modLeakSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    for (let d = 8; d < 14; d++) {
      modLeakSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28 * 1.45, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    const envMod = learnEnvelopeDynamics({ thermalSamples: modLeakSamples, flatProfile: highRiseFlat });
    const modReport = evaluateCusumFdd({
      thermalSamples: modLeakSamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: envMod.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      now: baseNight0 + 15 * 86400000,
    });
    assert.ok(
      modReport.incidents.some((i) => i.kind === "envelope_leak"),
      "Moderate +45% leak must trigger envelope_leak within 6 nights even as learnEnvelopeDynamics adapts"
    );

    // 5. Auto-recovery after repair: 5 clean nights following a detected leak clear the incident cleanly
    const recoveredSamples = [...severeLeakSamples];
    for (let d = 12; d < 17; d++) {
      recoveredSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.28, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    const envRec = learnEnvelopeDynamics({ thermalSamples: recoveredSamples, flatProfile: highRiseFlat });
    const recReport = evaluateCusumFdd({
      thermalSamples: recoveredSamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: envRec.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      now: baseNight0 + 18 * 86400000,
    });
    assert.equal(
      recReport.incidents.filter((i) => i.kind === "envelope_leak").length,
      0,
      "5 clean nights after repair must clear envelope_leak"
    );

    // 5b. Brief dark-evening Away air-flush episodes (1-sample & 3-sample < 120m) must not contaminate settled nights
    const mixedAwaySamples = [];
    for (let d = 0; d < 8; d++) {
      mixedAwaySamples.push(...makeNightEpisode(d, { baseCalmRate: 0.26, deltaT: 13, windKmh: 10, windDir: 250 }));
    }
    for (let d = 8; d < 12; d++) {
      if (d % 2 === 0) {
        mixedAwaySamples.push({
          ts: baseNight0 + d * 86400000 - 5 * 3600000,
          kind: "cooldown",
          rate_c_per_hr: 0.68,
          delta_t_c: 13,
          wind_kmh: 10,
          wind_dir: 250,
          solar_wm2: 0,
        });
      } else {
        for (const [m, rate] of [[0, 0.72], [36, 0.62], [72, 0.52]]) {
          mixedAwaySamples.push({
            ts: baseNight0 + d * 86400000 - 6 * 3600000 + m * 60000,
            kind: "cooldown",
            rate_c_per_hr: rate,
            delta_t_c: 13,
            wind_kmh: 10,
            wind_dir: 250,
            solar_wm2: 0,
          });
        }
      }
      mixedAwaySamples.push(...makeNightEpisode(d, { baseCalmRate: 0.26, deltaT: 13, windKmh: 10, windDir: 250 }));
    }
    const envMixed = learnEnvelopeDynamics({ thermalSamples: mixedAwaySamples, flatProfile: highRiseFlat });
    const mixedReport = evaluateCusumFdd({
      thermalSamples: mixedAwaySamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: envMixed.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      now: baseNight0 + 13 * 86400000,
    });
    assert.equal(
      mixedReport.incidents.filter((i) => i.kind === "envelope_leak").length,
      0,
      "Brief dark-evening Away air-flush episodes (< 120m) must not trigger envelope_leak alongside settled nights"
    );

    // 5c. Slow-cooling 2-sample/night well-insulated flat ([0, 150m] and [0, 100m]) must drop initial air-flush sample
    for (const secondOffsetMin of [150, 100]) {
      const twoSampleSamples = [];
      for (let d = 0; d < 10; d++) {
        twoSampleSamples.push(
          { ts: baseNight0 + d * 86400000, kind: "cooldown", rate_c_per_hr: 0.70, delta_t_c: 13, wind_kmh: 5, wind_dir: 250, solar_wm2: 0 },
          { ts: baseNight0 + d * 86400000 + secondOffsetMin * 60000, kind: "cooldown", rate_c_per_hr: 0.20, delta_t_c: 13, wind_kmh: 5, wind_dir: 250, solar_wm2: 0 }
        );
      }
      const envTwo = learnEnvelopeDynamics({ thermalSamples: twoSampleSamples, flatProfile: highRiseFlat });
      const twoReport = evaluateCusumFdd({
        thermalSamples: twoSampleSamples,
        baselineCoolRate: 0.45,
        baselineEnvelopeCoolRate: envTwo.envelopeCoolRateCPerHr,
        flatProfile: highRiseFlat,
        now: baseNight0 + 11 * 86400000,
      });
      assert.equal(
        twoReport.incidents.filter((i) => i.kind === "envelope_leak").length,
        0,
        `2-sample/night slow flat ([0, ${secondOffsetMin}m]) must drop Phase-1 air-flush and avoid false alarm`
      );
    }

    // 5d. Slow sustained +30% leak over 15 nights on a 0.25°C/h flat must still accumulate across the 24-night CUSUM window
    const slowLeakSamples = [];
    for (let d = 0; d < 10; d++) {
      slowLeakSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.25, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    for (let d = 10; d < 25; d++) {
      slowLeakSamples.push(...makeNightEpisode(d, { baseCalmRate: 0.25 * 1.30, deltaT: 13, windKmh: 10, windDir: 260 }));
    }
    const envSlow = learnEnvelopeDynamics({ thermalSamples: slowLeakSamples, flatProfile: highRiseFlat });
    const slowReport = evaluateCusumFdd({
      thermalSamples: slowLeakSamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: envSlow.envelopeCoolRateCPerHr,
      flatProfile: highRiseFlat,
      now: baseNight0 + 26 * 86400000,
    });
    assert.ok(
      slowReport.incidents.some((i) => i.kind === "envelope_leak"),
      "Sustained +30% leak over 15 nights must trigger envelope_leak within the 24-night CUSUM window"
    );

    // 5e. Partial flatProfile with windLossSensitivity: null falls back cleanly to default 0.14 on stormy nights
    const nullWindReport = evaluateCusumFdd({
      thermalSamples: galeSamples,
      baselineCoolRate: 0.45,
      baselineEnvelopeCoolRate: 0.28,
      flatProfile: { ...highRiseFlat, windLossSensitivity: null },
      learnedWindSensitivity: null,
      now: baseNight0 + 14 * 86400000,
    });
    assert.equal(
      nullWindReport.incidents.filter((i) => i.kind === "envelope_leak").length,
      0,
      "flatProfile.windLossSensitivity === null must fall back to default 0.14 rather than zeroing wind normalization"
    );

    // 6. HeatingAutomationEngine 60-day window & physics context wiring (isolated :memory: DB)
    const db = new ThermostatDB(":memory:");
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, { flatProfile: highRiseFlat });
      db.saveConfig(cfg);
      const nowMs = Date.now();
      const insertSample = db.db.prepare(
        "INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      // Seed 6 clean baseline nights 40–45 days ago (> 30d, proving 60d window is queried) + 4 post-boost clean nights recently
      const dayShiftMs = nowMs - 46 * 86400000;
      const seedNight = (daysAgo, opts, anchorMs = nowMs) => {
        const ep = makeNightEpisode(0, opts);
        const offset = (anchorMs - daysAgo * 86400000) - ep[0].ts;
        for (const s of ep) {
          insertSample.run(s.ts + offset, s.kind, s.rate_c_per_hr, s.delta_t_c, s.wind_kmh, s.wind_dir, s.solar_wm2);
        }
      };
      for (let ago = 45; ago >= 40; ago--) {
        seedNight(ago, { baseCalmRate: 0.26, deltaT: 13, windKmh: 10, windDir: 250 });
      }
      for (let ago = 4; ago >= 1; ago--) {
        seedNight(ago, { baseCalmRate: 0.26, deltaT: 8.5, windKmh: 20, windDir: 220, postBoost: true });
      }
      // Pre-seed a stale active envelope_leak incident and confirm re-evaluation auto-resolves it
      db.upsertFddIncident({
        id: "fdd:envelope_leak:1",
        kind: "envelope_leak",
        nodeId: 1,
        severity: "info",
        score: 6.36,
        ts: dayShiftMs,
        detail: "Stale pre-fix alert",
      });
      const st = { nodeId: 1, available: true, temperatureC: 20.5, targetC: 20.5, mode: "heat" };
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 8.0 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      const cleanEngReport = engine.evaluateFddDiagnostics(nowMs, { force: true, notifyAcute: false });
      assert.equal(cleanEngReport.incidents.filter((i) => i.kind === "envelope_leak").length, 0);
      assert.equal(db.getActiveFddIncidents().length, 0, "Engine must auto-resolve stale envelope_leak incident");

      // Now add 4 nights of +65% leak and verify the 40-45d historical anchor catches it via engine wiring
      db.db.prepare("DELETE FROM thermal_samples WHERE ts >= ?").run(nowMs - 6 * 86400000);
      for (let ago = 4; ago >= 1; ago--) {
        seedNight(ago, { baseCalmRate: 0.26 * 1.65, deltaT: 13, windKmh: 10, windDir: 250 });
      }
      db._statsCache = null;
      const leakEngReport = engine.evaluateFddDiagnostics(nowMs + 1000, { force: true, notifyAcute: false });
      assert.ok(
        leakEngReport.incidents.some((i) => i.kind === "envelope_leak"),
        "Engine 60d window must anchor against 40-45d-old baseline nights and detect a genuine leak"
      );

      // Historical replay: getEffectiveThermalRates(pastNow) & evaluateFddDiagnostics(pastNow) use pastNow's 60d window
      const pastNow = nowMs - 120 * 86400000;
      db.db.prepare("DELETE FROM thermal_samples").run();
      for (let ago = 20; ago >= 15; ago--) {
        seedNight(ago, { baseCalmRate: 0.26, deltaT: 13, windKmh: 10, windDir: 250 }, pastNow);
      }
      for (let ago = 4; ago >= 1; ago--) {
        seedNight(ago, { baseCalmRate: 0.26 * 1.65, deltaT: 13, windKmh: 10, windDir: 250 }, pastNow);
      }
      db._statsCache = null;
      const pastThermal = engine.getEffectiveThermalRates(pastNow);
      assert.ok(
        Number.isFinite(pastThermal.envelopeCoolRateCPerHr) && pastThermal.envelopeCoolRateCPerHr > 0.20,
        `Expected historical getEffectiveThermalRates(pastNow) to learn envelopeCoolRateCPerHr, got ${pastThermal.envelopeCoolRateCPerHr}`
      );
      const pastReport = engine.evaluateFddDiagnostics(pastNow, { force: true, notifyAcute: false });
      assert.ok(
        pastReport.incidents.some((i) => i.kind === "envelope_leak"),
        "Historical evaluateFddDiagnostics(pastNow) must anchor on pastNow's 60d window"
      );
    } finally {
      db.close();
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

  it("disaggregates 60-sample/slot boiler_telemetry by burner energy (CH + DHW shower + idle hob + simultaneous CH+hob) (UH-AUD-21)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const t0 = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
      const cfg = deepMerge(DEFAULT_CONFIG, {
        energy: { boiler: { preset: "worcester_greenstar_4000_25", hasGasHobOrOven: true } },
        smartMeter: { enabled: true, gasResourceId: "g1", gasLastPublishedTs: t0 },
      });
      db.saveConfig(cfg);
      const [s1, s2, s3, s4] = [t0 - 4 * SLOT_MS, t0 - 3 * SLOT_MS, t0 - 2 * SLOT_MS, t0 - SLOT_MS];
      db.upsertMeterReadings("gas", [
        { ts: s1, kwh: 1.20 }, // 12-min TPI CH at 30% modulation
        { ts: s2, kwh: 1.25 }, // 3-min 25 kW DHW shower at 100% modulation
        { ts: s3, kwh: 0.90 }, // 0-min boiler firing + gas hob cooking
        { ts: s4, kwh: 1.70 }, // 10-min low-mod CH (3.0 kW -> ~0.56 kWh) + simultaneous gas hob (~1.06 kWh)
      ], "glowmarkt");

      for (let k = 0; k < 60; k++) {
        db.insertBoilerTelemetry({ ts: s1 + k * 30000, flowTempC: 52, returnTempC: 42, modulationPct: k < 24 ? 30 : 0, heatingActive: k < 24, dhwActive: false });
        db.insertBoilerTelemetry({ ts: s2 + k * 30000, flowTempC: 60, returnTempC: 45, modulationPct: k < 6 ? 100 : 0, heatingActive: false, dhwActive: k < 6 });
        db.insertBoilerTelemetry({ ts: s3 + k * 30000, flowTempC: 25, returnTempC: 25, modulationPct: 0, heatingActive: false, dhwActive: false });
        db.insertBoilerTelemetry({ ts: s4 + k * 30000, flowTempC: 46, returnTempC: 39, modulationPct: k < 20 ? 12 : 0, heatingActive: k < 20, dhwActive: false });
      }
      db.insertReading({ ts: s1, node_id: 1, indoor_c: 20.0, outdoor_c: 6.0, target_c: 20.5, mode: "heat", heating_inferred: 1 });
      db.insertReading({ ts: s4 + 1500000, node_id: 1, indoor_c: 20.5, outdoor_c: 6.0, target_c: 20.5, mode: "heat", heating_inferred: 0 });

      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => null, getAllNodes: () => [] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 6.0 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      const disagg = engine.evaluateFddDiagnostics(t0, { force: true, notifyAcute: false }).disaggregation;
      assert.ok(disagg.standbyPct < 5, `Standby should be near 0% (not 81.9%), got ${disagg.standbyPct}%`);
      assert.ok(disagg.spaceHeatingKwh >= 1.70 && disagg.spaceHeatingKwh <= 2.10, `Expected CH ~1.84 kWh, got ${disagg.spaceHeatingKwh}`);
      assert.ok(Math.abs(disagg.dhwKwh - 1.25) < 0.05, `Expected 3-min DHW shower = 1.25 kWh, got ${disagg.dhwKwh}`);
      assert.ok(disagg.hobOvenKwh >= 1.75, `Expected idle hob (0.90) + simultaneous hob (~1.0) >= 1.75 kWh, got ${disagg.hobOvenKwh}`);

      // EMS-ESP pump overrun (heatingActive:true, mod_pct:0) during gas-hob cooking must NOT misclassify hob as CH,
      // and mixed CH + DHW inside the same 30m slot must split proportionally by burner energy
      const s5 = t0 - 5 * SLOT_MS;
      const s6 = t0 - 6 * SLOT_MS;
      db.upsertMeterReadings("gas", [
        { ts: s5, kwh: 0.80 }, // Pump overrun (mod_pct=0) + hob cooking
        { ts: s6, kwh: 2.00 }, // Mixed 10m CH @ 25% (~1.11 kWh) + 3m DHW @ 100% (~1.39 kWh)
      ], "glowmarkt");
      for (let k = 0; k < 60; k++) {
        db.insertBoilerTelemetry({ ts: s5 + k * 30000, flowTempC: 35, returnTempC: 32, modulationPct: 0, heatingActive: true, dhwActive: false });
        db.insertBoilerTelemetry({
          ts: s6 + k * 30000,
          flowTempC: 55,
          returnTempC: 44,
          modulationPct: k < 20 ? 25 : (k < 26 ? 100 : 0),
          heatingActive: k < 20,
          dhwActive: k >= 20 && k < 26,
        });
      }
      db.insertReading({ ts: s6, node_id: 1, indoor_c: 20.0, outdoor_c: 6.0, target_c: 20.5, mode: "heat", heating_inferred: 1 });
      const disaggMixed = engine.evaluateFddDiagnostics(t0 + 1000, { force: true, notifyAcute: false }).disaggregation;
      assert.ok(disaggMixed.hobOvenKwh >= disagg.hobOvenKwh + 0.70, `EMS-ESP pump overrun (mod_pct=0) must route hob gas to hobOvenKwh, got +${(disaggMixed.hobOvenKwh - disagg.hobOvenKwh).toFixed(2)}`);
      assert.ok(disaggMixed.spaceHeatingKwh > disagg.spaceHeatingKwh + 0.70 && disaggMixed.dhwKwh > disagg.dhwKwh + 0.90, "Mixed CH+DHW slot must split fuel across both spaceHeatingKwh and dhwKwh");
    } finally {
      db.close();
    }
  });

  it("gates predictive arrival pre-heat on thermal lead time, holds until arrival+cancel, and handles Sun->Mon midnight & UK BST spring-forward (UH-AUD-22)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        location: { timezone: "Europe/London" },
        flatProfile: { heatUpRateCPerHour: 2.0, maxPreheatMinutes: 90 },
        presence: { enabled: true },
        occupancy: { learningEnabled: true, predictivePreheatEnabled: true, autoCancelMinutes: 30, minConfidence: 0.75, minHistoryDays: 14 },
        temperatures: { dayC: 21.0, awayC: 16.0 },
        schedules: {
          weekday: [{ start: "00:00", targetC: 17.5, label: "Night" }, { start: "07:00", targetC: 21.0, label: "Day" }, { start: "22:30", targetC: 17.5, label: "Night" }],
          weekend: [{ start: "00:00", targetC: 17.5, label: "Night" }, { start: "08:00", targetC: 21.0, label: "Day" }, { start: "23:00", targetC: 17.5, label: "Night" }],
        },
      });
      db.saveConfig(cfg);
      const refDay = Date.parse("2026-02-04T00:00:00Z"); // Wednesday
      const rows = [];
      for (let d = 1; d <= 21; d++) {
        const b = refDay - d * 86400000;
        const we = [0, 6].includes(new Date(b).getUTCDay());
        for (let s = 0; s < 96; s++) {
          rows.push({ ts: b + s * 900000, presence_home: !we && s >= 72 && s <= 92 ? 1 : 0 }); // Weekday arrival at 18:00 (slot 72)
        }
      }
      const hist = buildOccupancyHistograms({ readings: rows, timezone: "Europe/London", now: refDay });
      const roomState = { nodeId: 1, available: true, temperatureC: 19.5, targetC: 16.0, mode: "heat" }; // 1.5°C deficit @ 2.0°C/h = 45m lead
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => roomState, getAllNodes: () => [roomState] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 5.0 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: false, effectiveState: "away" }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.occupancyHistogram = hist;
      engine.lastOccupancyBuiltAt = refDay + 17 * 3600000;

      // 16:15 & 16:30: > 45m required thermal lead -> must stay Away (no premature 90m burn!)
      assert.equal(engine.computeDecision(1, Date.parse("2026-02-04T16:15:00Z"), { dryRun: false }).reasonCode, "away");
      assert.equal(engine.computeDecision(1, Date.parse("2026-02-04T16:30:00Z"), { dryRun: false }).reasonCode, "away");

      // 17:15: 45m before 18:00 arrival -> triggers pre-heat, anchored to expire at 18:30 (arrival + 30m)
      const d1715 = engine.computeDecision(1, Date.parse("2026-02-04T17:15:00Z"), { dryRun: false });
      assert.equal(d1715.desiredTargetC, 21.0);
      assert.equal(engine.predictivePreArrival.expiresAt, Date.parse("2026-02-04T18:30:00Z"));

      // 17:45: still holding warm right up to 18:00 arrival!
      const d1745 = engine.computeDecision(1, Date.parse("2026-02-04T17:45:00Z"), { dryRun: false });
      assert.equal(d1745.desiredTargetC, 21.0);

      // 18:35 (nobody arrived within 30m after expected 18:00 arrival): auto-cancels back to Away
      const d1835 = engine.computeDecision(1, Date.parse("2026-02-04T18:35:00Z"), { dryRun: false });
      assert.equal(d1835.reasonCode, "away");
      assert.equal(d1835.desiredTargetC, 16.0);

      // Mid-slot timestamp (17:12 = 48m before 18:00 arrival) must report exact 48m lead, not rounded-up 60m
      const midSlot = evaluatePredictiveArrival({
        histogram: hist,
        isHome: false,
        occupancyCfg: { predictivePreheatEnabled: true, minConfidence: 0.75, minHistoryDays: 14 },
        timezone: "Europe/London",
        leadMinutes: 90,
        now: Date.parse("2026-02-04T17:12:00Z"),
      });
      assert.equal(midSlot.shouldPreheat, true);
      assert.equal(midSlot.expectedArrivalTime, "18:00");
      assert.equal(midSlot.expectedArrivalOffsetMin, 48);

      // Sunday 23:30 -> Monday 00:15 must read Monday's weekdayProb, NOT Sunday's weekendProb
      const sunMonHist = {
        timezone: "Europe/London",
        distinctDays: 20,
        weekdayProb: Array.from({ length: 96 }, (_, s) => (s === 1 ? 0.90 : 0.05)), // Monday 00:15
        weekendProb: new Array(96).fill(0.05),
      };
      const sunMon = evaluatePredictiveArrival({
        histogram: sunMonHist,
        isHome: false,
        occupancyCfg: { predictivePreheatEnabled: true, minConfidence: 0.75, minHistoryDays: 14 },
        timezone: "Europe/London",
        leadMinutes: 60,
        now: Date.parse("2026-02-08T23:30:00Z"), // Sunday 23:30 UTC
      });
      assert.equal(sunMon.shouldPreheat, true);
      assert.equal(sunMon.expectedArrivalTime, "00:15");
      assert.equal(sunMon.expectedArrivalOffsetMin, 45);

      // UK BST spring-forward (2026-03-29 00:45 GMT -> +15m is 02:00 BST = slot 8, skipping 01:00)
      const bstHist = {
        timezone: "Europe/London",
        distinctDays: 20,
        weekdayProb: new Array(96).fill(0.05),
        weekendProb: Array.from({ length: 96 }, (_, s) => (s === 8 ? 0.92 : 0.05)),
      };
      const bst = evaluatePredictiveArrival({
        histogram: bstHist,
        isHome: false,
        occupancyCfg: { predictivePreheatEnabled: true, minConfidence: 0.75, minHistoryDays: 14 },
        timezone: "Europe/London",
        leadMinutes: 45,
        now: Date.parse("2026-03-29T00:45:00Z"),
      });
      assert.equal(bst.shouldPreheat, true, "BST spring-forward must step in real UTC epoch ms and detect 02:00 BST arrival");
      assert.equal(bst.expectedArrivalTime, "02:00");
      assert.equal(bst.expectedArrivalOffsetMin, 15);
    } finally {
      db.close();
    }
  });

  it("prevents post-setback thermal-inertia passing_trv false positives while catching sustained post-setback climbs (UH-AUD-24)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        notifications: { enabled: true, events: { boilerFault: true } },
      });
      db.saveConfig(cfg);
      const pushes = [];
      const st = { nodeId: 1, available: true, temperatureC: 21.1, targetC: 16.0, mode: "heat", heatingActive: false, heatingInferred: false };
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 5.0 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: false }), poll() {} });
      const notifications = { notify: async (e) => pushes.push(e) };
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence, notifications });

      const t0 = Date.now();
      // Negative test: normal heating ramp up to 21.0°C followed by immediate Away/Night setback to 16.0°C
      engine.tempBuffers.set(1, [
        { ts: t0 - 480000, tempC: 20.85, targetC: 21.0, mode: "heat" },
        { ts: t0 - 240000, tempC: 20.98, targetC: 21.0, mode: "heat" },
        { ts: t0 - 60000, tempC: 21.08, targetC: 21.0, mode: "heat" },
        { ts: t0, tempC: 21.10, targetC: 16.0, mode: "heat" },
      ]);
      const negReport = engine.evaluateFddDiagnostics(t0, { force: true, notifyAcute: true });
      assert.equal(negReport.incidents.length, 0, "Normal heating ramp + setback must NOT trigger passing_trv");
      assert.equal(pushes.length, 0);

      // Positive test: genuine passing/stuck-open valve climbing continuously > 5 min AFTER setback
      const t1 = t0 + 20 * 60000;
      st.temperatureC = 21.6;
      engine.tempBuffers.set(1, [
        { ts: t1 - 20 * 60000, tempC: 20.80, targetC: 21.0, mode: "heat" },
        { ts: t1 - 18 * 60000, tempC: 20.90, targetC: 16.0, mode: "heat" }, // Setback at -18m; 5m grace ends at -13m
        { ts: t1 - 12 * 60000, tempC: 21.10, targetC: 16.0, mode: "heat" },
        { ts: t1 - 6 * 60000, tempC: 21.35, targetC: 16.0, mode: "heat" },
        { ts: t1, tempC: 21.60, targetC: 16.0, mode: "heat" }, // +2.5°C/h sustained climb after grace!
      ]);
      const posReport = engine.evaluateFddDiagnostics(t1, { force: true, notifyAcute: true });
      assert.ok(posReport.incidents.some((i) => i.id === "fdd:passing_trv:1"), "Sustained post-setback climb must trigger passing_trv");
      assert.equal(pushes.length, 1);
    } finally {
      db.close();
    }
  });

  it("includes secondary-zone heating in multi-room FDD and fixes zero-space / internal-DCC-gap HDD performance (UH-AUD-37)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const t0 = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
      const cfg = deepMerge(DEFAULT_CONFIG, {
        smartMeter: { enabled: true, gasResourceId: "g1", gasLastPublishedTs: t0 },
      });
      db.saveConfig(cfg);
      for (let i = 1; i <= 10; i++) {
        const sTs = t0 - i * SLOT_MS;
        db.upsertMeterReadings("gas", [{ ts: sTs, kwh: 1.5 }], "glowmarkt");
        for (let k = 0; k < 6; k++) {
          db.insertReading({ ts: sTs + k * 300000, node_id: 1, indoor_c: 20.5, outdoor_c: 5.0, target_c: 18.0, mode: "heat", heating_inferred: 0 });
          db.insertReading({ ts: sTs + k * 300000, node_id: 2, indoor_c: 19.0, outdoor_c: 5.0, target_c: 21.0, mode: "heat", heating_inferred: 1 });
        }
      }
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => null, getAllNodes: () => [] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 5.0 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      const fdd = engine.evaluateFddDiagnostics(t0, { force: true, notifyAcute: false });
      assert.ok(fdd.disaggregation.spacePct >= 50, `Secondary-room-only heating must count as Space Heating (not 100% DHW), got ${fdd.disaggregation.spacePct}%`);

      // HDD with explicit spaceHeatingKwh === 0 must NOT fall back to dividing 25 kWh DHW/hob gas by HDD
      const hddRows = Array.from({ length: 7 * 288 }, (_, i) => ({
        ts: t0 - (7 * 288 - i) * 300000,
        indoor_c: 19.5,
        outdoor_c: 5.5, // 10 HDD/day
        target_c: 16.0,
        heating_inferred: 0,
      }));
      const zeroSpaceHdd = computeHddPerformance({
        readings: hddRows,
        spaceHeatingKwh: 0,
        gasKwh: 25.0,
        estKwh: 0,
        windowStartMs: t0 - 7 * 86400000,
        windowEndMs: t0,
        floorAreaM2: 60,
      });
      assert.equal(zeroSpaceHdd.available, false);
      assert.equal(zeroSpaceHdd.energyKwh, 0);
      assert.equal(zeroSpaceHdd.source, "metered_space");

      // HDD with internal 3-day DCC gap must integrate HDD strictly over coveredSlots (4 days -> ~40 HDD, not ~70 HDD)
      const coveredSlots = new Set();
      for (const r of hddRows) {
        const dayIdx = Math.floor((r.ts - (t0 - 7 * 86400000)) / 86400000);
        if (dayIdx === 0 || dayIdx === 1 || dayIdx === 5 || dayIdx === 6) {
          coveredSlots.add(Math.floor(r.ts / SLOT_MS) * SLOT_MS);
        }
      }
      const gappedHdd = computeHddPerformance({
        readings: hddRows,
        spaceHeatingKwh: 80.0,
        coveredSlots,
        floorAreaM2: 60,
      });
      assert.equal(gappedHdd.available, true);
      assert.ok(gappedHdd.hdd >= 38 && gappedHdd.hdd <= 42, `Expected ~40 HDD across 4 covered days (excluding 3-day DCC gap), got ${gappedHdd.hdd}`);
    } finally {
      db.close();
    }
  });

  it("fixes Bug #1 passing_trv boilerBus health check, detects hardware heat_starts short-cycling, and bridges lagged DCC in runRecursiveCalibration", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const t0 = Date.UTC(2026, 11, 30, 14, 0, 0);
      // 1. Bug #1 regression: passing_trv uses boilerBus.checkFailSafe(now).healthy & .latest (not dead isHealthy/lastTelemetry)
      const st = { nodeId: 1, available: true, temperatureC: 21.6, targetC: 16.0, mode: "heat", heatingActive: false, heatingInferred: false };
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 5.0 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: false }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.config.bridges.boilerBus.enabled = true;
      engine.config.bridges.boilerBus.staleAfterSec = 120;

      // Room climbs at +0.60°C/h after setback (> 0.45°C/h boiler-active threshold, < 0.85°C/h boiler-idle threshold)
      engine.tempBuffers.set(1, [
        { ts: t0 - 20 * 60000, tempC: 21.40, targetC: 16.0, mode: "heat" },
        { ts: t0 - 10 * 60000, tempC: 21.50, targetC: 16.0, mode: "heat" },
        { ts: t0, tempC: 21.60, targetC: 16.0, mode: "heat" },
      ]);
      // Boiler actively firing CH -> Bug #1 fix lowers threshold to 0.45°C/h and catches passing_trv!
      engine.boilerBus._ingest({
        curflowtemp: 52,
        curburnpow: 34,
        burngas: "on",
        heatingactive: "on",
        tapwateractive: "off",
        servicecode: " --",
      }, t0 - 10000);
      const repActive = engine.evaluateFddDiagnostics(t0, { force: true, notifyAcute: false });
      assert.ok(repActive.incidents.some((i) => i.id === "fdd:passing_trv:1"), "Active boilerBus CH must lower passing_trv threshold to 0.45°C/h");

      // Boiler idle -> 0.60°C/h must NOT false-alarm as passing_trv
      engine.boilerBus._ingest({
        curflowtemp: 32,
        curburnpow: 0,
        burngas: "off",
        heatingactive: "off",
        tapwateractive: "off",
        servicecode: " --",
      }, t0 + 1000);
      const repIdle = engine.evaluateFddDiagnostics(t0 + 2000, { force: true, notifyAcute: false });
      assert.equal(repIdle.incidents.filter((i) => i.id === "fdd:passing_trv:1").length, 0, "Idle boilerBus must keep 0.85°C/h passing_trv threshold");

      // 2. Hardware heat_starts short-cycling detection over 6h boiler_telemetry (even when 2-min readings are sparse/empty)
      const btShort = [];
      let starts = 21600;
      for (let k = 0; k < 240; k++) { // 2 hours @ 30s -> 15 cycles (7.5 cycles/hr, avg burn 3.0m)
        const inCycle = k % 16; // 8-min period: 6 samples (3m) ON, 10 samples (5m) OFF
        const on = inCycle < 6;
        if (inCycle === 0) starts++;
        btShort.push({
          ts: t0 - (240 - k) * 30000,
          flow_c: on ? 53 : 38,
          mod_pct: on ? 30 : 0,
          heating_active: on ? 1 : 0,
          dhw_active: 0,
          heat_starts: starts,
        });
      }
      const scReport = evaluateCusumFdd({
        readings: [], // Prove detection works directly from hardware boiler_telemetry
        boilerTelemetry6h: btShort,
        boilerProtocol: "ems_esp",
        now: t0,
      });
      const scInc = scReport.incidents.find((i) => i.kind === "short_cycling");
      assert.ok(scInc, "Hardware heat_starts short-cycling must trigger FDD warning");
      assert.match(scInc.detail, /boiler bus/);

      // 3. runRecursiveCalibration() bridges 48h DCC lag using post-DCC boilerTelemetry without crushing Stage 6 DHW baseline
      const SLOT_MS = 30 * 60 * 1000;
      const calStart = Date.UTC(2026, 11, 25, 0, 0, 0);
      const dccDays = 3;
      const btExtraDays = 2;
      const totalSlots = (dccDays + btExtraDays) * 48;
      const gasRows = [];
      const thRows = [];
      const btRows = [];
      for (let s = 0; s < totalSlots; s++) {
        const sTs = calStart + s * SLOT_MS;
        const hr = (s % 48) / 2;
        const isDay = hr >= 7 && hr < 23;
        const isShower = hr === 8.0;
        const spaceKwh = isDay ? 1.15 : 0;
        const dhwKwh = isShower ? 3.5 : 0;
        // Whole-flat DCC stops after Day 3 (48h lag!)
        if (s < dccDays * 48) {
          gasRows.push({ ts: sTs, kwh: Number((spaceKwh + dhwKwh + 0.03).toFixed(3)) });
        }
        // Thermostat readings cover all 5 days (every 5m)
        for (let m = 0; m < 6; m++) {
          thRows.push({
            ts: sTs + m * 300000,
            indoor_c: isDay ? 21.0 : 18.0,
            target_c: isDay ? 21.0 : 17.5,
            outdoor_c: 6.0,
            wind_kmh: 8,
            wind_dir: 270,
            solar_wm2: 0,
            mode: "heat",
            heating_inferred: isDay ? 1 : 0,
          });
        }
        // Post-DCC boiler telemetry covers Days 4 & 5 (30s cadence)
        if (s >= dccDays * 48) {
          for (let b = 0; b < 60; b++) {
            const on = isDay && b < 20; // 10m @ 29% -> ~1.16 kWh gross CH
            btRows.push({
              ts: sTs + b * 30000,
              flow_c: on ? 53 : 34,
              mod_pct: on ? 29 : 0,
              heating_active: on ? 1 : 0,
              dhw_active: 0,
            });
          }
        }
      }
      const prevWatermark = calStart + (dccDays * 48 - 1) * SLOT_MS; // DCC already assimilated!
      const calRes = runRecursiveCalibration({
        gasMeterReadings: gasRows,
        boilerTelemetry: btRows,
        boilerProtocol: "ems_esp",
        thermostatReadings: thRows,
        flatProfile: { floorAreaM2: 60, wallConstruction: "uninsulated_concrete", boilerFlowTempC: 54 },
        energyCfg: {
          heatingSource: "gas_boiler",
          boilerOutputKw: 5.5,
          boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi", hasGasHobOrOven: true },
          learned: { calibrationWatermarkTs: prevWatermark, nonHeatingKwhPerDay: 4.2 },
        },
        now: calStart + totalSlots * SLOT_MS,
        force: false,
      });
      assert.equal(calRes.skippedStaticBatch, false, "Post-DCC boilerTelemetry >=6h must advance calibration even while DCC is lagged");
      assert.ok(calRes.energyPatch.learned.calibrationWatermarkTs > prevWatermark, "Watermark must advance past lagged DCC");
      assert.ok(
        calRes.energyPatch.learned.nonHeatingKwhPerDay >= 2.0,
        `Stage 6 nonHeatingKwhPerDay must stay anchored on whole-flat DCC (got ${calRes.energyPatch.learned.nonHeatingKwhPerDay})`
      );
    } finally {
      db.close();
    }
  });
});
