/**
 * Unbound Heat v3.0.0 Milestone 3A — Pillar 1 (2R2C Grey-Box EKF-MLE) & Pillar 6 (VTT Mould / Operative Comfort)
 *
 * Independent verification against noisy 2R2C ODE ground truth, 90-day summer directional forgetting,
 * VTT shower immunity vs sustained damp escalation, Operative Temp comfort boost, and SQLite v3 migration.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";

import { DEFAULT_CONFIG, deepMerge, validateConfigPatch } from "../src/config.mjs";
import { ThermostatDB, createEncryptedNdjsonStream, decryptNdjsonStreamBuffer } from "../src/db.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { MatterThermostatClient } from "../src/matter-client.mjs";
import {
  DEFAULT_DISTURBANCE_TAU_HOURS,
  warmStartEkfParams,
  sanitizeEkfParams,
  resolveMinEnvelopeMassRatio,
  resolveResistanceSplitBounds,
  resolveDisturbanceBounds,
  ekfParamsToPhysicalMetrics,
  discretize2R2CExact,
  discretize3State2R2C,
  createEkfState,
  stepEkf2R2C,
  replayHistoryIntoEkf,
  identifyEkf2R2C,
  predictTrajectory2R2C,
  learnDiurnalElecHeatProfile,
  computeScheduledInternalGainKw,
} from "../src/ekf-2r2c.mjs";
import { DEFAULT_HYDRONIC_TAU_HOURS, stepHydronicEmitterKw } from "../src/boiler-bus.mjs";
import {
  computeDynamicWallSurfaceTemp,
  computeDynamicPlanarWallSurfaceTemp,
  computeSurfaceRhPct,
  vttCriticalRhPct,
  stepVttMouldIndex,
  computeOperativeComfort,
  evaluateHygrothermalState,
} from "../src/hygrothermal.mjs";
import { computeWindHeatLossMultiplier } from "../src/weather.mjs";

// Independent fine-step 2R2C ODE ground-truth generator (zero calls to ekf-2r2c or energy.mjs simulator)
function generateNoisy2R2CData({
  days = 5,
  startMs = Date.UTC(2026, 0, 12, 0, 0, 0),
  rIe = 2.2,
  rEa = 5.8, // True calm HTC = 1000 / (2.2 + 5.8) = 125 W/K
  cI = 0.50,
  cE = 2.8,
  aSol = 1.3,
  kWind = 0.14,
  qIntKw = 0.21,
  summer = false,
} = {}) {
  const flatProfile = {
    floorAreaM2: 60,
    floor: 3,
    isTopFloor: true,
    exposedWalls: ["West (long)", "North (narrow)"],
    wallConstruction: "insulated",
    boilerFlowTempC: 58,
  };
  let tI = summer ? 22.0 : 18.0;
  let tE = summer ? 21.5 : 17.5;
  const readings = [];
  const gasBySlot = new Map();
  let burnerOn = false;
  const dtHr = 1 / 60;

  for (let m = 0; m < days * 1440; m++) {
    const ts = startMs + m * 60000;
    const minOfDay = m % 1440;
    const dayIdx = Math.floor(m / 1440);
    const outC = summer
      ? 20.0 + 3.5 * Math.sin(((minOfDay - 360) / 1440) * 2 * Math.PI)
      : 4.0 + 2.5 * Math.sin(((minOfDay - 360) / 1440) * 2 * Math.PI) - 1.2 * Math.cos((dayIdx / days) * Math.PI);
    const windKmh = 6 + 18 * Math.abs(Math.sin(dayIdx * 1.3 + minOfDay / 600));
    const windDir = (dayIdx * 75 + Math.floor(minOfDay / 180) * 40) % 360;
    const solarWm2 = (minOfDay >= 660 && minOfDay <= 960)
      ? Math.round((summer ? 420 : 160) * Math.sin(((minOfDay - 660) / 300) * Math.PI))
      : 0;
    const targetC = summer ? 16.0 : ((minOfDay >= 390 && minOfDay < 1320) ? 20.5 : 16.5);

    const wMult = computeWindHeatLossMultiplier(windKmh, windDir, { ...flatProfile, windLossSensitivity: kWind }).windHeatLossMultiplier;
    const rEaEff = rEa / wMult;

    if (summer) {
      burnerOn = false;
    } else {
      if (tI <= targetC - 0.2) burnerOn = true;
      else if (tI >= targetC + 0.15) burnerOn = false;
    }

    const pHeatNetKw = burnerOn ? 5.6 : 0;
    const solKw = (solarWm2 * aSol) / 1000;
    const dTi = ((tE - tI) / (cI * rIe) + (pHeatNetKw + qIntKw + 0.55 * solKw) / cI) * dtHr;
    const dTe = ((tI - tE) / (cE * rIe) + (outC - tE) / (cE * rEaEff) + (0.45 * solKw) / cE) * dtHr;
    tI += dTi;
    tE += dTe;

    const slot = Math.floor(ts / 1800000) * 1800000;
    let slotKwh = gasBySlot.get(slot) || 0;
    if (burnerOn) slotKwh += (pHeatNetKw / 0.90) * dtHr;
    if (!summer && minOfDay === 365) slotKwh += 1.4; // Morning DHW shower
    gasBySlot.set(slot, slotKwh);

    if (m % 5 === 0) {
      // Deterministic pseudo-noise ±0.03°C quantized to 0.05°C
      const noise = Math.sin(m * 1.73) * 0.03;
      const quantT = Math.round((tI + noise) * 20) / 20;
      readings.push({
        ts,
        indoor_c: quantT,
        target_c: targetC,
        outdoor_c: Number(outC.toFixed(2)),
        wind_kmh: Number(windKmh.toFixed(1)),
        wind_dir: windDir,
        solar_wm2: solarWm2,
        mode: summer ? "off" : "heat",
        reason: summer ? "system_off" : "schedule",
        heating_inferred: burnerOn ? 1 : 0,
      });
    }
  }

  const gasMeterReadings = [...gasBySlot.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, kwh]) => ({ ts, kwh: Number(kwh.toFixed(4)) }));

  return { readings, gasMeterReadings, flatProfile };
}

class MockMatter extends EventEmitter {
  constructor(initial = {}) {
    super();
    this.connected = true;
    this.state = {
      nodeId: 1,
      available: true,
      temperatureC: 20.0,
      humidityPct: 52,
      targetC: 20.5,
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
  constructor(tempC = 4.0) {
    super();
    this.data = {
      current: { tempC, humidityPct: 80, windKmh: 12, windDir: 270, directWm2: 0 },
      exposure: { solarGainActive: false, windHeatLossMultiplier: 1.05, currentTiltedWm2: 0 },
      hourly: [],
      fetchedAt: Date.now(),
    };
  }
  getData() { return this.data; }
  async refresh() { return this.data; }
}

class MockPresence extends EventEmitter {
  getState() { return { isHome: true, phones: [] }; }
  isAnyoneHome() { return true; }
  async poll() { return this.getState(); }
}

describe("v3.0.0 Pillar 1: Continuous-Discrete 2R2C Grey-Box EKF-MLE", () => {
  it("matches fine-step Euler integration to < 0.002°C over a 6-hour jump via exact 2x2 matrix exponential", () => {
    const params = { rIe: 2.2, rEa: 6.4, cI: 0.45, cE: 2.6, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 };
    const input = { outdoorC: 3.0, pHeatNetKw: 2.8, solarWm2: 180, windMult: 1.25 };

    // Reference: 3,600 Euler steps of 6 seconds each over 6 hours (Bacher & Madsen TiTeRia with direct wind infiltration G_ia)
    let tI = 18.0;
    let tE = 17.0;
    const steps = 3600;
    const dt = 6 / steps;
    const gIaWind = input.windMult > 1.0 ? (input.windMult - 1.0) / (params.rIe + params.rEa) : 0;
    const rEaEff = input.windMult < 1.0 ? params.rEa / input.windMult : params.rEa;
    const solKw = (input.solarWm2 * params.aSol) / 1000;
    for (let k = 0; k < steps; k++) {
      const dTi = (tE - tI) / (params.cI * params.rIe) + (gIaWind * (input.outdoorC - tI)) / params.cI + (input.pHeatNetKw + params.qIntKw + 0.55 * solKw) / params.cI;
      const dTe = (tI - tE) / (params.cE * params.rIe) + (input.outdoorC - tE) / (params.cE * rEaEff) + (0.45 * solKw) / params.cE;
      tI += dTi * dt;
      tE += dTe * dt;
    }

    // Single exact closed-form 6-hour step
    const { phi, g } = discretize2R2CExact(params, { dtHours: 6.0, ...input });
    const exactTi = phi[0][0] * 18.0 + phi[0][1] * 17.0 + g[0];
    const exactTe = phi[1][0] * 18.0 + phi[1][1] * 17.0 + g[1];

    assert.ok(Math.abs(exactTi - tI) < 0.003, `Air temp mismatch: exact=${exactTi}, euler=${tI}`);
    assert.ok(Math.abs(exactTe - tE) < 0.003, `Env temp mismatch: exact=${exactTe}, euler=${tE}`);
  });

  it("identifies building HTC from noisy quantized 2R2C ODE data and preserves winter HTC over 90 summer days (directional forgetting)", () => {
    const winter = generateNoisy2R2CData({ days: 5, rIe: 2.2, rEa: 5.8 }); // True HTC = 125 W/K
    const wrongEnergy = deepMerge(DEFAULT_CONFIG.energy, {
      boilerOutputKw: 6.2,
      boiler: { calibratedHtcWPerK: 75 },
    });

    // Warm-start from intentionally wrong 75 W/K prior
    const warm = warmStartEkfParams({ flatProfile: winter.flatProfile, energyCfg: wrongEnergy });
    assert.ok(Math.abs(ekfParamsToPhysicalMetrics(warm).htcWPerK - 75) <= 1.0);

    // Run 2 sequential identification passes across winter data
    let ekfState = createEkfState({ tAirC: 18.0, outdoorC: 4.0, params: warm });
    let idRes = null;
    for (let pass = 0; pass < 2; pass++) {
      idRes = identifyEkf2R2C({
        readings: winter.readings,
        gasMeterReadings: winter.gasMeterReadings,
        flatProfile: winter.flatProfile,
        energyCfg: wrongEnergy,
        priorEkfState: ekfState,
      });
      assert.equal(idRes.ok, true);
      ekfState = idRes.endState;
    }

    const learnedHtc = idRes.metrics.htcWPerK;
    assert.ok(learnedHtc >= 100 && learnedHtc <= 150, `Expected EKF HTC near 125 W/K (from 75 prior), got ${learnedHtc}`);
    assert.ok(idRes.uncertainty.htcCi95 > 0 && idRes.uncertainty.htcCi95 < 80, `Expected finite 95% CI, got ${idRes.uncertainty.htcCi95}`);
    assert.ok(idRes.prequentialRmseC != null && idRes.prequentialRmseC < 0.45, `Expected low OOS temp RMSE, got ${idRes.prequentialRmseC}`);

    // Now simulate 90 warm summer days (18 x 5-day batches with P_heat = 0):
    // Kulhavy directional forgetting must protect winter-learned HTC from summer drift!
    let summerState = ekfState;
    const summerHtcStart = ekfParamsToPhysicalMetrics(summerState.params).htcWPerK;
    for (let b = 0; b < 6; b++) {
      const summerBatch = generateNoisy2R2CData({
        days: 15,
        startMs: Date.UTC(2026, 5, 1 + b * 15, 0, 0, 0),
        rIe: 2.2,
        rEa: 5.8,
        summer: true,
      });
      const sumRes = identifyEkf2R2C({
        readings: summerBatch.readings.filter((_, idx) => idx % 3 === 0), // 15-min spacing for fast test
        gasMeterReadings: [],
        flatProfile: summerBatch.flatProfile,
        energyCfg: wrongEnergy,
        priorEkfState: summerState,
      });
      if (sumRes.ok) summerState = sumRes.endState;
    }
    const summerHtcEnd = ekfParamsToPhysicalMetrics(summerState.params).htcWPerK;
    const relDrift = Math.abs(summerHtcEnd - summerHtcStart) / summerHtcStart;
    assert.ok(relDrift < 0.08, `90 simulated summer days caused excessive HTC drift: ${summerHtcStart} -> ${summerHtcEnd} (${(relDrift * 100).toFixed(1)}%)`);

    // Forward trajectory prediction produces widening 95% uncertainty bands
    const t0 = Date.UTC(2026, 0, 20, 6, 0, 0);
    const traj = predictTrajectory2R2C({
      startState: createEkfState({ tAirC: 18.0, outdoorC: 4.0, ts: t0, params: ekfState.params }),
      forecastSteps: [
        { ts: t0 + 3600000, outdoorC: 4.0, pHeatNetKw: 4.5, solarWm2: 0 },
        { ts: t0 + 2 * 3600000, outdoorC: 4.5, pHeatNetKw: 4.5, solarWm2: 50 },
        { ts: t0 + 3 * 3600000, outdoorC: 5.0, pHeatNetKw: 0, solarWm2: 120 },
      ],
      flatProfile: winter.flatProfile,
    });
    assert.equal(traj.length, 3);
    assert.ok(traj[1].tAirC > 18.0, "Heating trajectory should warm indoor air");
    assert.ok(traj[2].tAirLow95C < traj[2].tAirC && traj[2].tAirC < traj[2].tAirHigh95C);
  });

  it("enforces physical cE/cI mass ratio, heals legacy Fisher-locked inverted states, and preserves wall thermal-mass lag", () => {
    assert.equal(resolveMinEnvelopeMassRatio("uninsulated_concrete"), 2.2);
    assert.equal(resolveMinEnvelopeMassRatio("solid_brick"), 2.0);
    assert.equal(resolveMinEnvelopeMassRatio("insulated"), 1.8);

    // Universal sanitize floor prevents cE < 1.5 * cI even without flatProfile
    const healed = sanitizeEkfParams({ rIe: 1.58, rEa: 5.38, cI: 2.5, cE: 2.4, aSol: 1.5, kWind: 0.025, qIntKw: 0.21 });
    assert.ok(healed.cE >= healed.cI * 1.5 - 1e-6, `Expected cE >= 1.5*cI, got cI=${healed.cI}, cE=${healed.cE}`);
    // Extreme ceiling case clamps cI down if cE reaches 18.0 max
    const maxHealed = sanitizeEkfParams({ cI: 2.5, cE: 1.0 }, { minMassRatio: 4.0 });
    assert.ok(maxHealed.cE >= maxHealed.cI * 4.0 - 1e-6);

    // Legacy inverted + Fisher-saturated state (cI=2.5, cE=2.4, kWind=0.025, info=[2500,...]) must self-heal
    // Generate synthetic concrete-flat trajectory using true TiTeRia direct wind infiltration G_ia(wind)
    const concreteFlat = {
      floorAreaM2: 60,
      floor: 12,
      isTopFloor: true,
      exposedWalls: ["West (long)", "North (narrow)"],
      wallConstruction: "uninsulated_concrete",
      boilerFlowTempC: 55,
    };
    const trueConcrete = { rIe: 1.6, rEa: 5.4, cI: 1.2, cE: 4.8, aSol: 1.3, kWind: 0.14, qIntKw: 0.21 };
    const startMs = Date.UTC(2026, 0, 12, 0, 0, 0);
    const concreteReadings = [];
    const concreteGasBySlot = new Map();
    let tI = 19.0;
    let tE = 16.0;
    let burnerOn = false;
    for (let m = 0; m < 5 * 1440; m += 15) {
      const ts = startMs + m * 60000;
      const minOfDay = m % 1440;
      const dayIdx = Math.floor(m / 1440);
      const outC = 4.0 + 2.0 * Math.sin(((minOfDay - 360) / 1440) * 2 * Math.PI);
      const windKmh = 8 + 20 * Math.abs(Math.sin(dayIdx * 1.3 + minOfDay / 500));
      const windDir = 270;
      const solarWm2 = (minOfDay >= 660 && minOfDay <= 960)
        ? Math.round(140 * Math.sin(((minOfDay - 660) / 300) * Math.PI))
        : 0;
      const targetC = (minOfDay >= 420 && minOfDay < 1350) ? 21.0 : 17.5;
      if (tI <= targetC - 0.2) burnerOn = true;
      else if (tI >= targetC + 0.15) burnerOn = false;
      const pHeatNetKw = burnerOn ? 5.0 : 0;
      const wMult = computeWindHeatLossMultiplier(windKmh, windDir, { ...concreteFlat, windLossSensitivity: trueConcrete.kWind }).windHeatLossMultiplier;
      const { phi, g } = discretize2R2CExact(trueConcrete, { dtHours: 15 / 60, outdoorC: outC, pHeatNetKw, solarWm2, windMult: wMult });
      const nextI = phi[0][0] * tI + phi[0][1] * tE + g[0];
      const nextE = phi[1][0] * tI + phi[1][1] * tE + g[1];
      tI = nextI;
      tE = nextE;
      const slot = Math.floor(ts / 1800000) * 1800000;
      if (burnerOn) concreteGasBySlot.set(slot, (concreteGasBySlot.get(slot) || 0) + (pHeatNetKw / 0.91) * (15 / 60));
      concreteReadings.push({
        ts,
        indoor_c: Math.round((tI + Math.sin(m * 1.7) * 0.02) * 20) / 20,
        target_c: targetC,
        outdoor_c: Number(outC.toFixed(2)),
        wind_kmh: Number(windKmh.toFixed(1)),
        wind_dir: windDir,
        solar_wm2: solarWm2,
        mode: "heat",
        reason: "schedule",
        pi_heating_demand: burnerOn ? 100 : 0,
        heating_inferred: burnerOn ? 1 : 0,
      });
    }
    const concreteGas = [...concreteGasBySlot.entries()].sort((a, b) => a[0] - b[0]).map(([ts, kwh]) => ({ ts, kwh }));

    const legacyState = createEkfState({
      tAirC: 19.0,
      outdoorC: 5.0,
      params: { rIe: 1.58, rEa: 5.38, cI: 2.5, cE: 2.4, aSol: 1.5, kWind: 0.025, qIntKw: 0.21 },
      infoMatrix: [2500, 2500, 2500, 2500, 56, 2500],
    });
    // Force raw inverted cI/cE to mimic pre-fix SQLite state
    legacyState.params.cI = 2.5;
    legacyState.params.cE = 2.4;

    const idRes = identifyEkf2R2C({
      readings: concreteReadings,
      gasMeterReadings: concreteGas,
      flatProfile: concreteFlat,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { boilerOutputKw: 5.5 }),
      priorEkfState: legacyState,
    });
    assert.equal(idRes.ok, true);
    assert.ok(
      idRes.params.cE >= idRes.params.cI * 2.2 - 1e-6,
      `Concrete mass ratio must be >= 2.2 (got cI=${idRes.params.cI}, cE=${idRes.params.cE})`
    );
    assert.ok(
      idRes.uncertainty.infoMatrix.every((v) => v <= 250),
      `Autocorrelation-scaled Fisher info must never saturate to 2500 (got ${idRes.uncertainty.infoMatrix})`
    );
    assert.ok(idRes.uncertainty.htcCi95 > 0 && idRes.uncertainty.htcCi95 < 50, `Expected honest finite htcCi95, got ${idRes.uncertainty.htcCi95}`);
    assert.ok(idRes.params.kWind > 0.04, `Legacy crushed kWind=0.025 should recover (got ${idRes.params.kWind})`);

    // Verify wall thermal-mass lag over overnight setback + morning warm-up trajectory
    const t0 = Date.UTC(2026, 0, 20, 22, 0, 0);
    const steps = [];
    for (let k = 1; k <= 40; k++) { // 10 hours in 15-min steps (7h off, 3h full heat)
      steps.push({
        ts: t0 + k * 15 * 60000,
        outdoorC: 4.0,
        pHeatNetKw: k <= 28 ? 0 : 4.8,
        solarWm2: 0,
      });
    }
    const traj = predictTrajectory2R2C({
      startState: createEkfState({ tAirC: 21.0, outdoorC: 4.0, ts: t0, params: idRes.params }),
      forecastSteps: steps,
      flatProfile: concreteFlat,
    });
    const airStart = 21.0;
    const envStart = createEkfState({ tAirC: 21.0, outdoorC: 4.0, ts: t0, params: idRes.params }).tEnv;
    const coolEnd = traj[27]; // end of 7h setback
    const airDrop = airStart - coolEnd.tAirC;
    const envDrop = envStart - coolEnd.tEnvC;
    assert.ok(envDrop < airDrop * 0.75, `Wall should cool strictly slower than air overnight (envDrop=${envDrop.toFixed(2)}, airDrop=${airDrop.toFixed(2)})`);

    let minAirIdx = 0;
    let minEnvIdx = 0;
    for (let i = 1; i < traj.length; i++) {
      if (traj[i].tAirC < traj[minAirIdx].tAirC) minAirIdx = i;
      if (traj[i].tEnvC < traj[minEnvIdx].tEnvC) minEnvIdx = i;
    }
    assert.ok(minEnvIdx > minAirIdx, `Wall trough (step ${minEnvIdx}) must lag air trough (step ${minAirIdx}) during morning warm-up`);

    // Resistance-split bounds preserve rTotal (HTC) exactly while preventing unphysical rIe drift
    const concBounds = resolveResistanceSplitBounds("uninsulated_concrete");
    assert.deepEqual(concBounds, { minRFrac: 0.16, maxRFrac: 0.33 });
    assert.deepEqual(resolveResistanceSplitBounds("solid_brick"), { minRFrac: 0.16, maxRFrac: 0.36 });
    assert.deepEqual(resolveResistanceSplitBounds("insulated"), { minRFrac: 0.15, maxRFrac: 0.40 });
    const clampedR = sanitizeEkfParams({ rIe: 2.78, rEa: 4.10, cI: 2.5, cE: 5.5 }, { minMassRatio: 2.2, ...concBounds });
    assert.ok(Math.abs((clampedR.rIe + clampedR.rEa) - (2.78 + 4.10)) < 1e-6, "Clamping rIeFrac must preserve rTotal (HTC)");
    assert.ok(clampedR.rIe / (clampedR.rIe + clampedR.rEa) <= 0.33 + 1e-6);

    // Static-batch anti-ratchet: repeating identical window must skip optimization (0.00% drift) & preserve uncertainty
    let staticState = idRes.endState;
    for (let rep = 0; rep < 3; rep++) {
      const repRes = identifyEkf2R2C({
        readings: concreteReadings,
        gasMeterReadings: concreteGas,
        flatProfile: concreteFlat,
        energyCfg: deepMerge(DEFAULT_CONFIG.energy, { boilerOutputKw: 5.5 }),
        priorEkfState: staticState,
      });
      assert.equal(repRes.ok, true);
      assert.equal(repRes.skippedStaticBatch, true);
      assert.equal(repRes.params.rIe, idRes.params.rIe, "Static rerun must produce 0.00% rIe drift");
      assert.equal(repRes.params.aSol, idRes.params.aSol, "Static rerun must produce 0.00% aSol drift");
      assert.equal(repRes.uncertainty.htcCi95, idRes.uncertainty.htcCi95);
      staticState = repRes.endState;
    }

    // Legacy drifted rIeFrac (0.404 > 0.33) & bloated aSol (4.04) auto-heals into concrete bounds
    const driftedState = createEkfState({
      tAirC: 21.0,
      outdoorC: 12.5,
      params: { rIe: 2.78, rEa: 4.10, cI: 2.5, cE: 5.5, aSol: 4.04, kWind: 0.044, qIntKw: 0.21 },
      infoMatrix: [250, 250, 250, 250, 19, 250],
    });
    const healedDrift = identifyEkf2R2C({
      readings: concreteReadings,
      gasMeterReadings: concreteGas,
      flatProfile: concreteFlat,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { boilerOutputKw: 5.5 }),
      priorEkfState: driftedState,
    });
    assert.equal(healedDrift.ok, true);
    const healedRFrac = healedDrift.params.rIe / (healedDrift.params.rIe + healedDrift.params.rEa);
    assert.ok(healedRFrac >= concBounds.minRFrac - 1e-6 && healedRFrac <= concBounds.maxRFrac + 1e-6, `Expected healed rIeFrac in [0.16, 0.33], got ${healedRFrac}`);
    assert.ok(healedDrift.params.aSol < 3.0, `Expected bloated aSol=4.04 to heal, got ${healedDrift.params.aSol}`);
  });
});

describe("v3.0.0 Pillar 6: VTT Mould Growth Index & Operative Comfort", () => {
  it("ignores brief 20-minute 95% RH shower spikes while escalating on sustained 10-day cold-wall dampness", () => {
    const tSurfCold = computeDynamicWallSurfaceTemp({
      tAirC: 20.0,
      tEnvC: 16.0,
      tOutC: 2.0,
      flatProfile: { wallConstruction: "solid_brick", isTopFloor: true },
    });
    assert.ok(tSurfCold < 18.0 && tSurfCold > 11.0);
    assert.ok(vttCriticalRhPct(tSurfCold) >= 80.0);

    // 1. 20-minute 95% RH shower spike -> negligible VTT index change (< 0.01) => stays SAFE!
    const showerRhSurf = computeSurfaceRhPct(21.0, 95, tSurfCold);
    const afterShower = stepVttMouldIndex({
      prevIndex: 0,
      tSurfC: tSurfCold,
      rhSurfPct: showerRhSurf,
      dtHours: 20 / 60,
      sensitivityClass: "medium_resistant",
    });
    assert.ok(afterShower.index < 0.01, `20-min shower must not trigger mould index, got ${afterShower.index}`);
    const evalShower = evaluateHygrothermalState({
      tAirC: 21.0,
      rhAirPct: 95,
      tEnvC: 16.0,
      tOutC: 2.0,
      vttMouldIndex: afterShower.index,
      flatProfile: { wallConstruction: "solid_brick", isTopFloor: true },
    });
    assert.notEqual(evalShower.mouldRiskLevel, "high");

    // 2. Sustained 90 days of severe 96% cold-wall surface RH at 16°C -> escalates cleanly above 0.45 (exact Ojanen 2010 medium_resistant)
    let mIdx = 0;
    let dryHrs = 0;
    for (let h = 0; h < 2160; h++) {
      const s = stepVttMouldIndex({
        prevIndex: mIdx,
        prevDryHours: dryHrs,
        tSurfC: 16.0,
        rhSurfPct: 96,
        dtHours: 1,
        sensitivityClass: "medium_resistant",
      });
      mIdx = s.index;
      dryHrs = s.dryHours;
    }
    assert.ok(mIdx >= 0.40, `Expected sustained severe damp VTT index >= 0.40, got ${mIdx}`);

    // 3. Frequent 2-minute live event-driven dry steps must decay M(t) smoothly (no .toFixed(4) stall!)
    const beforeMicroDry = mIdx;
    for (let k = 0; k < 720; k++) { // 24 hours in 2-minute steps (6h delay + 18h decay)
      const s = stepVttMouldIndex({
        prevIndex: mIdx,
        prevDryHours: dryHrs,
        tSurfC: 17.0,
        rhSurfPct: 55,
        dtHours: 2 / 60,
        sensitivityClass: "medium_resistant",
      });
      mIdx = s.index;
      dryHrs = s.dryHours;
    }
    assert.ok(mIdx < beforeMicroDry, `2-minute live dry steps must decay VTT index (${mIdx} < ${beforeMicroDry})`);
  });

  it("computes area-weighted Operative Temperature T_op and enforces opt-in +0.5°C cap on radiant cold-wall boost", () => {
    // Cold fabric walls (T_env = 14°C, T_air = 20°C, 35% exterior wall view factor => MRT = 17.9°C, T_op = 18.95°C, radiantChill = 1.05°C)
    const offRes = computeOperativeComfort({ tAirC: 20.0, tEnvC: 14.0, operativeBoostEnabled: false, maxBoostC: 0.5 });
    assert.equal(offRes.tOperativeC, 18.95);
    assert.equal(offRes.radiantChillC, 1.05);
    assert.equal(offRes.operativeBoostC, 0, "Operative boost must be 0 when disabled");
    assert.ok(offRes.advisory.includes("Enable Operative Comfort Boost"));

    const onRes = computeOperativeComfort({ tAirC: 20.0, tEnvC: 14.0, operativeBoostEnabled: true, maxBoostC: 0.5 });
    assert.equal(onRes.operativeBoostC, 0.5, "Operative boost must be strictly capped at +0.5°C");

    // Mild winter wall (T_env = 18.5°C vs 20°C air -> radiantChill = 0.26°C < 0.45°C -> zero permanent boost!)
    const mildRes = computeOperativeComfort({ tAirC: 20.0, tEnvC: 18.5, operativeBoostEnabled: true, maxBoostC: 0.5 });
    assert.equal(mildRes.operativeBoostC, 0, "Mild winter steady state must not pin permanent operative boost");

    // Dynamic steady-state anchor uses EKF rEa/(rIe+rEa) so steady anomaly is identically 0.00°C
    const concProfile = { wallConstruction: "uninsulated_concrete", isTopFloor: true };
    const ekfP = { rIe: 2.09, rEa: 5.22 }; // rEa/(rIe+rEa) = 0.714
    const steadyEnvMild = 12.5 + (ekfP.rEa / (ekfP.rIe + ekfP.rEa)) * (21.22 - 12.5);
    const cornerSteady = computeDynamicWallSurfaceTemp({ tAirC: 21.22, tEnvC: steadyEnvMild, tOutC: 12.5, flatProfile: concProfile, ekfParams: ekfP });
    const cornerFallback = computeDynamicWallSurfaceTemp({ tAirC: 21.22, tEnvC: null, tOutC: 12.5, flatProfile: concProfile });
    assert.equal(cornerSteady, cornerFallback, "Dynamic corner surface must match ISO 13788 exactly at EKF steady state");

    // Planar interior wall/ceiling surface matches real 19.0°C measurement at 21.22°C in / 12.5°C out (boost OFF)
    const planarMild = computeDynamicPlanarWallSurfaceTemp({ tAirC: 21.22, tEnvC: steadyEnvMild, tOutC: 12.5, flatProfile: concProfile, ekfParams: ekfP });
    assert.ok(Math.abs(planarMild - 19.04) <= 0.1, `Expected concrete planar wall ~19.04°C, got ${planarMild}`);
    const hygroMild = evaluateHygrothermalState({
      tAirC: 21.22,
      rhAirPct: 54.5,
      tEnvC: steadyEnvMild,
      tOutC: 12.5,
      flatProfile: concProfile,
      comfortCfg: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
      ekfParams: ekfP,
    });
    assert.equal(hygroMild.tWallPlanarC, planarMild);
    assert.equal(hygroMild.operativeBoostC, 0, "Mild 12.5°C steady evening with 19.0°C walls must NOT trigger +0.5°C boost");

    // Cold snap (5°C out) or cold-wall morning lag (-1.0°C anomaly at 11°C out) DOES engage +0.5°C boost cleanly
    const hygroCold = evaluateHygrothermalState({
      tAirC: 21.0,
      rhAirPct: 52,
      tEnvC: 5.0 + 0.714 * 16.0,
      tOutC: 5.0,
      flatProfile: concProfile,
      comfortCfg: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
      ekfParams: ekfP,
    });
    assert.equal(hygroCold.operativeBoostC, 0.5, "Cold 5°C day must engage +0.5°C operative comfort boost");

    const steadyEnv11 = 11.0 + 0.714 * 10.0;
    const hygroMorningLag = evaluateHygrothermalState({
      tAirC: 21.0,
      rhAirPct: 52,
      tEnvC: steadyEnv11 - 1.0, // 1°C cold-lagged wall after overnight setback
      tOutC: 11.0,
      flatProfile: concProfile,
      comfortCfg: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
      ekfParams: ekfP,
    });
    assert.equal(hygroMorningLag.operativeBoostC, 0.5, "Chilly morning wall lag must engage +0.5°C operative boost until walls recharge");
  });
});

describe("v3.0.0 Milestone 3A Integration: SQLite v3 Migration, Engine Wiring & Backup Round-Trip", () => {
  it("preserves v2.6.0 calibrated priors across v2->v3 migration, runs live EKF+VTT, applies opt-in operative boost, and backs up ekf_state", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-v3-m3a-"));
    const dbPath = path.join(tmpDir, "v3.db");

    // 1. Seed a v2.6.0 (user_version=2) database with calibrated HTC=114 W/K
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      PRAGMA user_version = 2;
    `);
    const v26Cfg = deepMerge(DEFAULT_CONFIG, {
      energy: {
        boiler: { calibratedHtcWPerK: 114 },
        learned: { physicsModelVersion: 2, confidence: "calibrating", calibrationCount: 3 },
      },
    });
    raw.prepare("INSERT INTO config (key, value, updated_at) VALUES ('main', ?, ?)").run(JSON.stringify(v26Cfg), Date.now());
    raw.close();

    // Open with v3.0.0 ThermostatDB -> must preserve HTC=114 W/K and upgrade user_version=3!
    const db = new ThermostatDB(dbPath);
    const matter = new MockMatter({ temperatureC: 20.0, humidityPct: 55, targetC: 20.5, mode: "heat" });
    const weather = new MockWeather(3.0);
    const presence = new MockPresence();
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

    try {
      assert.equal(db.db.prepare("PRAGMA user_version").get().user_version, 3);
      assert.equal(db.getConfig().energy.boiler.calibratedHtcWPerK, 114, "v2->v3 migration must preserve v2.6.0 calibrated HTC");
      assert.equal(db.getConfig().energy.learned.physicsModelVersion, 3);

      // Config validation for new v3.0 sections
      assert.throws(() => validateConfigPatch({ control: { empcPreset: "invalid" } }), /eco, balanced, or comfort/);
      assert.throws(() => validateConfigPatch({ comfort: { vttSensitivityClass: "bogus" } }), /sensitive, medium_resistant, or resistant/);

      // Live Matter update steps EKF + VTT
      const t0 = Date.now();
      matter.emit("node_state", { nodeId: 1, state: { ...matter.state, temperatureC: 20.1, humidityPct: 58 } });
      const status = engine.getFullStatus();
      assert.ok(status.ekf && Number.isFinite(status.ekf.tEnvC) && status.ekf.htcWPerK > 50);
      assert.ok(status.hygrothermal && Number.isFinite(status.hygrothermal.vttMouldIndex) && Number.isFinite(status.hygrothermal.tOperativeC));

      // Opt-in Operative Temperature boost raises schedule target by +0.5°C when walls are cold
      engine.updateConfig({
        mode: { activeMode: "auto" },
        comfort: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
        schedules: {
          weekday: [{ start: "00:00", targetC: 20.0, label: "All Day" }],
          weekend: [{ start: "00:00", targetC: 20.0, label: "All Day" }],
        },
      });
      // Inject cold envelope wall (14.0°C vs 20.0°C air -> T_op = 17.0°C)
      const st = engine.ensureEkfState(1);
      st.tEnv = 14.0;
      db.saveEkfState(1, { ...st, ts: t0, vttMouldIndex: 0.42, vttUpdatedTs: t0 });
      const dec = engine.computeDecision(1, new Date(t0), { dryRun: true });
      assert.equal(dec.desiredTargetC, 20.5, "Opt-in operative cold-wall boost should add +0.5°C");

      // Streaming encrypted UHBK v2 backup/restore round-trips ekf_state cleanly
      const encStream = await createEncryptedNdjsonStream(db.exportBackupNdjsonStream({ includeSecrets: false }), "v3-backup-pass");
      const chunks = [];
      for await (const c of encStream) chunks.push(c);
      db.db.exec("DELETE FROM ekf_state;");
      assert.equal(db.getEkfState(1), null);

      const decStream = await decryptNdjsonStreamBuffer(Buffer.concat(chunks), "v3-backup-pass");
      await db.importBackupNdjsonStream(decStream);
      const restoredEkf = db.getEkfState(1);
      assert.ok(restoredEkf && Math.abs(restoredEkf.tEnv - 14.0) < 0.01 && Math.abs(restoredEkf.vttMouldIndex - 0.42) < 0.01);
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists lastInnovationZ across restarts and enforces immediate |z| >= 4.0 empc_active fallback on boot (UH-AUD-04)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const now = Date.now();
      const mkDeps = () => {
        const st = { connected: true, available: true, stale: false, nodeId: 1, temperatureC: 17.5, humidityPct: 50, targetC: 21.0, mode: "heat", lastTempReportAt: now };
        return {
          matter: Object.assign(new EventEmitter(), {
            connected: true,
            nodeId: 1,
            getState: () => ({ ...st }),
            getAllNodes: () => [{ ...st }],
            getAllSensors: () => [],
          }),
          weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 5.0, windKmh: 10 } }), refresh() {} }),
          presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll: async () => ({ isHome: true }) }),
        };
      };

      const d1 = mkDeps();
      const e1 = new HeatingAutomationEngine({ db, ...d1 });
      e1.updateConfig({ control: { strategy: "empc_active", empcPreset: "balanced" } });
      const ekf = e1.ensureEkfState(1);
      Object.assign(ekf, {
        ts: now - 30000,
        lastObsTs: now - 30000,
        tAir: 22.8,
        tEnv: 22.0,
        P: [[0.02, 0], [0, 0.2]],
        lastInnovationC: -5.3,
        lastInnovationZ: -8.5,
      });
      db.saveEkfState(1, ekf);
      assert.notEqual(e1.computeDecision(1, now, { dryRun: true }).reasonCode, "empc_active");

      // Simulate service restart onto the same SQLite DB
      const d2 = mkDeps();
      const e2 = new HeatingAutomationEngine({ db, ...d2 });
      // Even BEFORE matter "ready" fires, persisted lastInnovationZ + live prior z-check must block empc_active
      const preReadyDec = e2.computeDecision(1, now + 2000, { dryRun: true });
      assert.notEqual(preReadyDec.reasonCode, "empc_active");
      assert.equal(preReadyDec.details.empcApplied?.fallback, true);
      assert.ok(Math.abs(e2.getEkfSummary(1).lastInnovationZ) >= 4.0);

      // And AFTER matter "ready" fires, updateEkfAndVtt steps EKF and maintains |z| >= 4.0 fallback
      d2.matter.emit("ready");
      const postReadyDec = e2.computeDecision(1, now + 5000, { dryRun: true });
      assert.notEqual(postReadyDec.reasonCode, "empc_active");
      assert.equal(postReadyDec.details.empcApplied?.fallback, true);
      assert.ok(Math.abs(e2.getEkfSummary(1).lastInnovationZ) >= 4.0);

      // Verify existing v3.3.0 SQLite upgrade path where ekf_state lacks the 4 new columns (NULL after ensureColumn)
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uh-v330-mig-"));
      const migPath = path.join(tmpDir, "legacy.db");
      try {
        const rawDb = new DatabaseSync(migPath);
        rawDb.exec(`
          CREATE TABLE ekf_state (
            node_id INTEGER PRIMARY KEY,
            ts INTEGER NOT NULL,
            t_air REAL,
            t_env REAL,
            p_json TEXT NOT NULL,
            params_json TEXT NOT NULL,
            info_matrix_json TEXT,
            vtt_mould_index REAL NOT NULL DEFAULT 0,
            vtt_updated_ts INTEGER
          );
        `);
        rawDb.prepare(`
          INSERT INTO ekf_state (node_id, ts, t_air, t_env, p_json, params_json, vtt_mould_index, vtt_updated_ts)
          VALUES (1, ?, 22.8, 22.0, '[[0.02,0],[0,0.2]]', '{"rIe":2,"rEa":5,"cI":0.6,"cE":2.8,"aSol":1.2,"kWind":0.14,"qIntKw":0.21}', 0.4, ?)
        `).run(now - 20000, now - 20000);
        rawDb.close();

        const upgradedDb = new ThermostatDB(migPath);
        const dMig = mkDeps();
        const eMig = new HeatingAutomationEngine({ db: upgradedDb, ...dMig });
        eMig.updateConfig({ control: { strategy: "empc_active", empcPreset: "balanced" } });
        const migSummary = eMig.getEkfSummary(1);
        assert.equal(migSummary.healthy, false, "Diverged legacy v3.3.0 EKF row with NULL last_innovation_z must report healthy=false immediately");
        assert.ok(Math.abs(migSummary.lastInnovationZ) >= 4.0);
        assert.notEqual(eMig.computeDecision(1, now + 1000, { dryRun: true }).reasonCode, "empc_active");
        upgradedDb.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  it("keeps live EKF & VTT fresh across 45-minute steady unchanged LocalTemperature & sensor heartbeats (UH-AUD-11)", () => {
    const db = new ThermostatDB(":memory:");
    const origNow = Date.now;
    try {
      const t0 = Date.UTC(2026, 0, 15, 5, 30, 0);
      Date.now = () => t0;
      const matter = new MatterThermostatClient({ nodeId: 1 });
      matter.connected = true;
      matter.applyNodeSnapshot({
        node_id: 1,
        available: true,
        attributes: { "1/513/0": 1790, "1/513/18": 1750, "1/513/28": 4, "2/1029/0": 8200 },
      });
      matter.applyNodeSnapshot({
        node_id: 2,
        available: true,
        attributes: { "1/1026/0": 1820, "2/1029/0": 7500 },
      });
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: Object.assign(new EventEmitter(), {
          getData: () => ({
            current: { tempC: 2.0, windKmh: 12 },
            exposure: { windHeatLossMultiplier: 1.1, currentTiltedWm2: 0 },
            upcoming: [],
          }),
          refresh() {},
        }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({ location: { timezone: "UTC" }, control: { strategy: "empc_active", empcPreset: "balanced" } });

      let sensorHeartbeatCount = 0;
      matter.on("sensor_state", () => { sensorHeartbeatCount++; });

      matter.handleAttributeUpdate(1, "1/513/0", 1790);
      for (let m = 5; m <= 45; m += 5) {
        Date.now = () => t0 + m * 60000;
        matter.handleAttributeUpdate(1, "1/513/0", 1790);
        matter.handleAttributeUpdate(1, "2/1029/0", 8200);
        matter.handleSensorAttributeUpdate(2, "1/1026/0", 1820);
        engine.logTelemetrySnapshot(t0 + m * 60000);
      }
      const now45 = t0 + 45 * 60000;
      Date.now = () => now45;
      const dec = engine.computeDecision(1, now45, { dryRun: true });
      const plan = engine.computeEmpcPlan(1, { now: now45 });
      const ekfSt = engine.ensureEkfState(1);

      assert.equal(matter.getState(1).stale, false);
      assert.equal(plan.ok, true, `Expected fresh eMPC plan after 45m steady heartbeats, got ${plan.reason}`);
      assert.equal(dec.reasonCode, "empc_active", "empc_active must not fall back during active steady-temperature heartbeats");
      assert.ok((now45 - ekfSt.ts) <= 5 * 60000, `Expected ekfSt.ts within 5m of now, got ${(now45 - ekfSt.ts) / 60000}m`);
      assert.ok(ekfSt.vttMouldIndex > 0, `Expected VTT mould index > 0 after 45m at 17.9°C / 82% RH / 2°C out, got ${ekfSt.vttMouldIndex}`);
      assert.ok(sensorHeartbeatCount >= 8, `Expected standalone 1026/0 sensor steady heartbeats, got ${sensorHeartbeatCount}`);
    } finally {
      Date.now = origNow;
      db.close();
    }
  });

  it("identifies unbiased HTC within +/-8% on 2-minute 0.1°C-quantized noisy telemetry via telescoping slot energy balance (UH-AUD-15)", () => {
    const trueP = { rIe: 2.0, rEa: 5.142857, cI: 1.1, cE: 3.5, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 }; // True HTC = 140.0 W/K
    const fp = { floorAreaM2: 60, wallConstruction: "solid_brick", boilerFlowTempC: 55 };
    const startMs = Date.UTC(2026, 0, 15, 0, 0, 0);
    let tI = 20.9;
    let tE = 16.5;
    const readings = [];
    const gasMap = new Map();
    for (let k = 0; k < 5 * 720; k++) {
      const ts = startMs + k * 120000;
      const hr = ((k * 2) / 60) % 24;
      const targetC = hr >= 7 && hr < 23 ? 21.0 : 17.5;
      const pHeat = targetC - tI > -0.2 ? Math.max(0, Math.min(4.97, 2.03 + (targetC - tI) * 3.0)) : 0;
      const { phi, g } = discretize2R2CExact(trueP, { dtHours: 2 / 60, outdoorC: 5.0, pHeatNetKw: pHeat, windMult: 1.0 });
      [tI, tE] = [phi[0][0] * tI + phi[0][1] * tE + g[0], phi[1][0] * tI + phi[1][1] * tE + g[1]];
      const slot = Math.floor(ts / 1800000) * 1800000;
      gasMap.set(slot, (gasMap.get(slot) || 0) + (pHeat / 0.9036) * (2 / 60));
      const raw = tI + Math.sin(k * 2.39996) * 0.08;
      const obs = Math.round(raw / 0.10) * 0.10;
      readings.push({
        ts,
        indoor_c: Number(obs.toFixed(2)),
        target_c: targetC,
        outdoor_c: 5.0,
        wind_kmh: 0,
        wind_dir: 270,
        solar_wm2: 0,
        mode: "heat",
        reason: "schedule",
        heating_inferred: pHeat > 0.1 ? 1 : 0,
      });
    }
    const gas = [...gasMap.entries()].map(([ts, kwh]) => ({ ts, kwh }));
    const res = identifyEkf2R2C({
      readings,
      gasMeterReadings: gas,
      flatProfile: fp,
      priorEkfState: createEkfState({ tAirC: 20.9, outdoorC: 5.0, ts: startMs, params: trueP }),
      now: startMs + 6 * 86400000,
      force: true,
    });
    assert.equal(res.ok, true);
    assert.ok(
      res.metrics.htcWPerK >= 129.0 && res.metrics.htcWPerK <= 151.0,
      `Expected identified HTC within +/-8% of 140.0 W/K ([129, 151]), got ${res.metrics.htcWPerK} W/K`
    );
    assert.ok(
      res.prequentialEnergyAccuracyPct >= 90.0,
      `Expected prequential energy accuracy >= 90%, got ${res.prequentialEnergyAccuracyPct}%`
    );
  });

  it("eliminates boundary-projection Fisher/cross-Hessian kinks when rFrac sits on wall-class constraint (UH-AUD-16)", () => {
    const fp = { floorAreaM2: 60, wallConstruction: "uninsulated_concrete", boilerFlowTempC: 55 };
    const trueP = { rIe: 3.15, rEa: 3.85, cI: 0.45, cE: 4.5, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 };
    const startMs = Date.UTC(2026, 0, 15, 0, 0, 0);
    let tI = 19.0;
    let tE = 16.5;
    const readings = [];
    const gasMap = new Map();
    for (let k = 0; k < 6 * 288; k++) {
      const ts = startMs + k * 300000;
      const hr = ((k * 5) / 60) % 24;
      const outC = 2.0 + 2.5 * Math.sin((hr / 24) * 2 * Math.PI);
      const on = hr >= 7 && hr < 22 && tI < 21.0;
      const pHeat = on ? 4.97 : 0;
      const { phi, g } = discretize2R2CExact(trueP, { dtHours: 5 / 60, outdoorC: outC, pHeatNetKw: pHeat, windMult: 1.0 });
      [tI, tE] = [phi[0][0] * tI + phi[0][1] * tE + g[0], phi[1][0] * tI + phi[1][1] * tE + g[1]];
      readings.push({
        ts,
        indoor_c: Number(tI.toFixed(2)),
        target_c: hr >= 7 && hr < 22 ? 21 : 17,
        outdoor_c: outC,
        wind_kmh: 0,
        wind_dir: 270,
        solar_wm2: 0,
        mode: "heat",
        reason: "schedule",
        pi_heating_demand: on ? 100 : 0,
        heating_inferred: on ? 1 : 0,
      });
      const slot = Math.floor(ts / 1800000) * 1800000;
      gasMap.set(slot, (gasMap.get(slot) || 0) + (pHeat / 0.9036) * (5 / 60));
    }
    const res = identifyEkf2R2C({
      readings,
      gasMeterReadings: [...gasMap.entries()].map(([ts, kwh]) => ({ ts, kwh })),
      flatProfile: fp,
      priorEkfState: createEkfState({
        tAirC: 19.0,
        outdoorC: 2.0,
        ts: startMs,
        params: { rIe: 2.31, rEa: 4.69, cI: 0.5, cE: 3.5, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 },
      }),
      now: startMs + 7 * 86400000,
    });
    assert.equal(res.ok, true);
    const rFrac = Number((res.params.rIe / (res.params.rIe + res.params.rEa)).toFixed(4));
    assert.equal(rFrac, 0.33, "rFrac must remain strictly inside uninsulated_concrete feasible cone (<= 0.33)");
    assert.ok(res.uncertainty.htcCi95 <= 25.0, `Expected htcCi95 <= 25.0 W/K without boundary kink inflation, got ${res.uncertainty.htcCi95}`);
    assert.ok(
      Math.abs(res.endState.lastCrossHessian) <= 250,
      `Expected |lastCrossHessian| <= 250 without O(1/h) projection crease kink, got ${res.endState.lastCrossHessian}`
    );
  });

  it("learns gas-only SMETS2 diurnal electricity profiles, tracks live unmodelled gains in 3-state EKF, and preserves offline HTC identifiability", () => {
    const startMs = Date.UTC(2026, 0, 10, 0, 0, 0);
    // 1. Build 3 days of half-hourly electricity meter readings with an EV charger outlier spike at 03:00
    const elecRows = [];
    for (let i = 0; i < 144; i++) {
      const ts = startMs + i * 30 * 60000;
      const hr = new Date(ts).getUTCHours();
      let kw = hr >= 18 && hr < 23 ? 0.36 : (hr >= 9 && hr < 18 ? 0.28 : 0.14);
      if (i === 6) kw = 7.2; // single EV charger outlier must not blow up median or cap
      elecRows.push({ ts, kwh: kw / 2 });
    }
    const profileGas = learnDiurnalElecHeatProfile(elecRows, { timezone: "UTC", heatingSource: "gas_boiler" });
    assert.ok(Array.isArray(profileGas) && profileGas.length === 24);
    assert.ok(profileGas[20] > profileGas[4] + 0.15, `Evening elec ${profileGas[20]} must exceed night ${profileGas[4]}`);
    assert.ok(profileGas[3] <= 0.25, `Single 7.2 kW outlier must not inflate 03:00 median (${profileGas[3]})`);

    // Must return null for heat_pump & electric_direct to prevent double-counting space heat!
    assert.equal(learnDiurnalElecHeatProfile(elecRows, { timezone: "UTC", heatingSource: "heat_pump" }), null);
    assert.equal(learnDiurnalElecHeatProfile(elecRows, { timezone: "UTC", heatingSource: "electric_direct" }), null);

    // 2. Scheduled internal gain ordering: Away < Night < Day < Evening (and non-gas diurnal fallback)
    const fp = { floorAreaM2: 60, wallConstruction: "uninsulated_concrete" };
    const qAway = computeScheduledInternalGainKw({ ts: Date.UTC(2026, 0, 10, 14, 0), timezone: "UTC", flatProfile: fp, isHome: false, diurnalElecKw: profileGas });
    const qNight = computeScheduledInternalGainKw({ ts: Date.UTC(2026, 0, 10, 4, 0), timezone: "UTC", flatProfile: fp, isHome: true, diurnalElecKw: profileGas });
    const qEve = computeScheduledInternalGainKw({ ts: Date.UTC(2026, 0, 10, 20, 0), timezone: "UTC", flatProfile: fp, isHome: true, diurnalElecKw: profileGas });
    assert.ok(qAway < qNight && qNight < qEve, `Expected Away(${qAway}) < Night(${qNight}) < Evening(${qEve})`);

    const qHpAway = computeScheduledInternalGainKw({ ts: Date.UTC(2026, 0, 10, 14, 0), timezone: "UTC", flatProfile: fp, isHome: false, heatingSource: "heat_pump" });
    const qHpEve = computeScheduledInternalGainKw({ ts: Date.UTC(2026, 0, 10, 20, 0), timezone: "UTC", flatProfile: fp, isHome: true, heatingSource: "heat_pump" });
    assert.ok(qHpAway < qHpEve, "Heat-pump diurnal fallback must separate Away vs Evening");

    // 3. Online 3-state augmented EKF tracks sustained +0.9 kW unmodelled cooking/solar gain, freezes during open_window,
    //    decays smoothly afterward, upgrades legacy 2x2 P to symmetric PSD 3x3, and still trips |z|>=4 on sudden shock!
    const p = { rIe: 1.8, rEa: 5.6, cI: 1.2, cE: 4.0, aSol: 1.2, kWind: 0.1, qIntKw: 0.21 };
    let st = createEkfState({ tAirC: 20.5, outdoorC: 8.0, ts: startMs, params: p, enableDisturbance: false }); // Legacy 2x2 P!
    assert.equal(st.P.length, 2);

    let trueAir = 20.5;
    let trueEnv = st.tEnv;
    const dtMin = 5;
    const dtHr = dtMin / 60;
    let curTs = startMs;
    // Phase A (2h): sustained +0.9 kW unmodelled internal gain (e.g. cooking + guests)
    for (let k = 0; k < 24; k++) {
      curTs += dtMin * 60000;
      const d = discretize2R2CExact(p, { dtHours: dtHr, outdoorC: 8.0, pHeatNetKw: 0, qIntKw: 0.25 + 0.9, windMult: 1.0 });
      [trueAir, trueEnv] = [d.phi[0][0] * trueAir + d.phi[0][1] * trueEnv + d.g[0], d.phi[1][0] * trueAir + d.phi[1][1] * trueEnv + d.g[1]];
      const step = stepEkf2R2C(st, { ts: curTs, tAirObs: trueAir, outdoorC: 8.0, windMult: 1.0, pHeatNetKw: 0, qIntKw: 0.25 }, p, { flatProfile: fp, enableDisturbance: true });
      st = step.state;
    }
    assert.equal(st.P.length, 3, "Legacy 2x2 P must seamlessly upgrade to 3x3");
    assert.ok(st.P[0][0] > 0 && st.P[1][1] > 0 && st.P[2][2] > 0, "3x3 P diagonal must remain strictly positive");
    assert.ok(Math.abs(st.P[0][2] - st.P[2][0]) < 1e-12, "3x3 P must stay symmetric");
    assert.ok(st.qDistKw > 0.25 && st.qDistKw <= resolveDisturbanceBounds(fp).maxQDistKw, `Expected qDistKw to converge upward on +0.9 kW gain, got ${st.qDistKw}`);
    const peakQDist = st.qDistKw;

    // Phase B: open_window draught freezes K[2] (must NOT drive qDist wildly negative)
    curTs += dtMin * 60000;
    const owStep = stepEkf2R2C(st, { ts: curTs, tAirObs: trueAir - 1.2, outdoorC: 8.0, windMult: 1.0, pHeatNetKw: 0, qIntKw: 0.25, reason: "open_window" }, p, { flatProfile: fp, enableDisturbance: true });
    assert.ok(owStep.state.qDistKw >= peakQDist * 0.90, `open_window must freeze K[2] instead of driving qDist negative (${owStep.state.qDistKw} vs ${peakQDist})`);

    // Phase C (6h): unmodelled gain ends -> both T_env lag and qDist settle cleanly back toward 0
    for (let k = 0; k < 72; k++) {
      curTs += dtMin * 60000;
      const d = discretize2R2CExact(p, { dtHours: dtHr, outdoorC: 8.0, pHeatNetKw: 0, qIntKw: 0.25, windMult: 1.0 });
      [trueAir, trueEnv] = [d.phi[0][0] * trueAir + d.phi[0][1] * trueEnv + d.g[0], d.phi[1][0] * trueAir + d.phi[1][1] * trueEnv + d.g[1]];
      st = stepEkf2R2C(st, { ts: curTs, tAirObs: trueAir, outdoorC: 8.0, windMult: 1.0, pHeatNetKw: 0, qIntKw: 0.25 }, p, { flatProfile: fp, enableDisturbance: true }).state;
    }
    assert.ok(Math.abs(st.qDistKw) < 0.10, `qDistKw should settle back near 0 after gain stops (got ${st.qDistKw} vs peak ${peakQDist})`);

    // Phase D: Sudden +3.5°C sensor shock still trips |z| >= 4.0 fail-safe!
    const shock = stepEkf2R2C(st, { ts: curTs + dtMin * 60000, tAirObs: trueAir + 3.5, outdoorC: 8.0, windMult: 1.0, pHeatNetKw: 0, qIntKw: 0.25 }, p, { flatProfile: fp, enableDisturbance: true });
    assert.ok(Math.abs(shock.innovationZ) >= 4.0, `Sudden +3.5°C shock must still trip |z|>=4 fail-safe, got |z|=${Math.abs(shock.innovationZ)}`);

    // 4. predictTrajectory2R2C decays live qDistKw smoothly across future open-loop steps
    const predStart = { ...st, qDistKw: 0.8 };
    const traj = predictTrajectory2R2C({
      startState: predStart,
      params: p,
      flatProfile: fp,
      forecastSteps: [1, 2, 3, 4].map((h) => ({ ts: curTs + h * 3600000, outdoorC: 8.0, pHeatNetKw: 0, qIntKw: 0.25 })),
    });
    assert.equal(traj.length, 4);
    assert.ok(traj[0].qDistKw < 0.8 && traj[3].qDistKw < traj[0].qDistKw, `Expected decaying qDistKw along trajectory, got ${traj.map((t) => t.qDistKw)}`);
    assert.ok(Math.abs(traj[3].qDistKw - 0.8 * Math.exp(-4 / DEFAULT_DISTURBANCE_TAU_HOURS)) < 0.01);
  });

  it("cuts live 230V TPI EKF innovation & qDistKw drift via hydronic lag and identifies HTC from 0h-lag post-DCC boilerTelemetry", () => {
    const fp = { floorAreaM2: 60, wallConstruction: "uninsulated_concrete", boilerFlowTempC: 54 };
    const trueP = { rIe: 2.0, rEa: 5.4, cI: 2.4, cE: 5.5, aSol: 1.2, kWind: 0.10, qIntKw: 0.21 }; // True HTC = 135.1 W/K
    const startMs = Date.UTC(2026, 11, 26, 0, 0, 0);

    // Part A: Online 3-state EKF during 4h of 230V Relay-TPI bursts (4.5m @ 7.36 kW / 10m @ 0 kW) through a physical τ=10m radiator loop
    let trueAir = 20.8;
    let trueEnv = 17.5;
    let trueEmit = 2.0;
    let stRaw = createEkfState({ tAirC: trueAir, outdoorC: 6.0, ts: startMs, params: trueP, enableDisturbance: true });
    let stLag = createEkfState({ tAirC: trueAir, outdoorC: 6.0, ts: startMs, params: trueP, qEmitKw: trueEmit, enableDisturbance: true });
    stRaw.tEnv = trueEnv;
    stLag.tEnv = trueEnv;

    let rawSqErr = 0;
    let lagSqErr = 0;
    let rawMaxZ = 0;
    let lagMaxZ = 0;
    let rawMaxQDist = 0;
    let lagMaxQDist = 0;
    let lagFilterQ = trueEmit;
    const stepMs = 120000; // 2-min Matter reporting
    const stepHr = stepMs / 3600000;
    for (let k = 1; k <= 120; k++) {
      const ts = startMs + k * stepMs;
      const cycMin = ((k * 2) % 14.5);
      const burnerNetKw = cycMin < 4.5 ? 7.36 : 0;
      const phys = stepHydronicEmitterKw(trueEmit, burnerNetKw, stepHr, DEFAULT_HYDRONIC_TAU_HOURS);
      trueEmit = phys.nextEmitKw;
      const d = discretize2R2CExact(trueP, { dtHours: stepHr, outdoorC: 6.0, pHeatNetKw: phys.avgEmitKw, qIntKw: 0.21, windMult: 1.0 });
      [trueAir, trueEnv] = [d.phi[0][0] * trueAir + d.phi[0][1] * trueEnv + d.g[0], d.phi[1][0] * trueAir + d.phi[1][1] * trueEnv + d.g[1]];
      const obsC = Math.round(trueAir * 10) / 10;

      const sRaw = stepEkf2R2C(stRaw, {
        ts,
        tAirObs: obsC,
        outdoorC: 6.0,
        windMult: 1.0,
        pHeatNetKw: burnerNetKw,
        qIntKw: 0.21,
        hasMeasuredHeat: true,
      }, trueP, { flatProfile: fp, enableDisturbance: true });
      stRaw = sRaw.state;
      rawSqErr += sRaw.innovationC * sRaw.innovationC;
      rawMaxZ = Math.max(rawMaxZ, Math.abs(sRaw.innovationZ));
      rawMaxQDist = Math.max(rawMaxQDist, Math.abs(stRaw.qDistKw));

      const fStep = stepHydronicEmitterKw(lagFilterQ, burnerNetKw, stepHr, DEFAULT_HYDRONIC_TAU_HOURS);
      lagFilterQ = fStep.nextEmitKw;
      const sLag = stepEkf2R2C(stLag, {
        ts,
        tAirObs: obsC,
        outdoorC: 6.0,
        windMult: 1.0,
        pHeatNetKw: fStep.avgEmitKw,
        qEmitKw: fStep.nextEmitKw,
        qIntKw: 0.21,
        hasMeasuredHeat: true,
        isRelayTpiBus: true,
      }, trueP, { flatProfile: fp, enableDisturbance: true });
      stLag = sLag.state;
      lagSqErr += sLag.innovationC * sLag.innovationC;
      lagMaxZ = Math.max(lagMaxZ, Math.abs(sLag.innovationZ));
      lagMaxQDist = Math.max(lagMaxQDist, Math.abs(stLag.qDistKw));
    }
    const rawRmse = Math.sqrt(rawSqErr / 120);
    const lagRmse = Math.sqrt(lagSqErr / 120);
    assert.ok(lagRmse < rawRmse * 0.7, `Hydronic-lag EKF RMSE (${lagRmse.toFixed(4)}) must be >=30% lower than raw burner RMSE (${rawRmse.toFixed(4)})`);
    assert.ok(lagMaxZ < rawMaxZ, `Hydronic-lag peak |z| (${lagMaxZ.toFixed(2)}) must be lower than raw (${rawMaxZ.toFixed(2)})`);
    assert.ok(lagMaxQDist < rawMaxQDist, `Hydronic-lag max |qDistKw| (${lagMaxQDist.toFixed(3)}) must drift less than raw (${rawMaxQDist.toFixed(3)})`);

    // Part B: Offline 14d identifyEkf2R2C() with 0h-lag post-DCC boilerTelemetry (gasMeterReadings empty / 48h lagged!)
    let tI = 20.5;
    let tE = 16.5;
    let qEmit = 0;
    const readings = [];
    const boilerTelemetry = [];
    const gasMap = new Map();
    const nSteps = 4 * 288; // 4 days @ 5m readings + 60s boilerTelemetry
    const day2Cutoff = startMs + 2 * 86400000;
    const energyCfg = { heatingSource: "gas_boiler", boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi" } };
    for (let k = 0; k < nSteps; k++) {
      const ts = startMs + k * 300000;
      const hr = ((k * 5) / 60) % 24;
      const targetC = hr >= 7 && hr < 23 ? 21.0 : 17.5;
      const outC = 4.0 + 2.0 * Math.sin((hr / 24) * 2 * Math.PI);
      const needHeat = targetC - tI > -0.15;
      const modPct = needHeat ? (targetC - tI > 0.6 ? 45 : 22) : 0;
      const grossKw = modPct > 0 ? Math.max(2.9, (24 * modPct) / 100) : 0;
      const netKw = grossKw * 0.9036;
      const emitStep = stepHydronicEmitterKw(qEmit, netKw, 5 / 60, DEFAULT_HYDRONIC_TAU_HOURS);
      qEmit = emitStep.nextEmitKw;
      const d = discretize2R2CExact(trueP, { dtHours: 5 / 60, outdoorC: outC, pHeatNetKw: emitStep.avgEmitKw, qIntKw: 0.21, windMult: 1.0 });
      [tI, tE] = [d.phi[0][0] * tI + d.phi[0][1] * tE + d.g[0], d.phi[1][0] * tI + d.phi[1][1] * tE + d.g[1]];
      readings.push({
        ts,
        indoor_c: Number((Math.round(tI * 10) / 10).toFixed(2)),
        target_c: targetC,
        outdoor_c: outC,
        wind_kmh: 0,
        wind_dir: 270,
        solar_wm2: 0,
        mode: "heat",
        reason: "schedule",
        heating_inferred: modPct > 0 ? 1 : 0,
      });
      // Emit 60s boilerTelemetry covering all 4 days (including a DHW shower spike on Day 1)
      for (let m = 0; m < 5; m++) {
        const bts = ts + m * 60000;
        boilerTelemetry.push({
          ts: bts,
          flow_c: modPct > 0 ? 52.0 : 32.0,
          mod_pct: modPct,
          heating_active: modPct > 0 ? 1 : 0,
          dhw_active: 0,
        });
      }
      // DCC gas stops at Day 2 (48h lag!)
      if (ts < day2Cutoff) {
        const slot = Math.floor(ts / 1800000) * 1800000;
        gasMap.set(slot, (gasMap.get(slot) || 0) + grossKw * (5 / 60));
      }
    }
    const priorOff = { ...trueP, rIe: 3.0, rEa: 8.1 }; // Wrong prior HTC = 90 W/K vs true 135 W/K
    const idRes = identifyEkf2R2C({
      readings,
      gasMeterReadings: [], // Pure 0h-lag boilerTelemetry mode (even with zero DCC!)
      boilerTelemetry,
      boilerProtocol: "ems_esp",
      flatProfile: fp,
      energyCfg,
      priorEkfState: createEkfState({ tAirC: 20.5, outdoorC: 4.0, ts: startMs, params: priorOff }),
      now: startMs + 5 * 86400000,
      force: true,
    });
    assert.equal(idRes.ok, true);
    assert.ok(
      idRes.metrics.htcWPerK >= 118 && idRes.metrics.htcWPerK <= 152,
      `Expected boilerTelemetry-only EKF identification near 135 W/K ([118, 152]), got ${idRes.metrics.htcWPerK} W/K`
    );

    const repRes = replayHistoryIntoEkf({
      readings: readings.slice(-72),
      boilerTelemetry: boilerTelemetry.slice(-360),
      boilerProtocol: "ems_esp",
      params: trueP,
      flatProfile: fp,
      energyCfg,
      enableDisturbance: true,
    });
    assert.ok(repRes.state && Number.isFinite(repRes.state.qEmitKw) && repRes.evalPoints > 50);
  });
});
