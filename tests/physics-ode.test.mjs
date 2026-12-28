/**
 * Unbound Heat v2.6.0 — Independent 2R2C ODE Physics & Calibration Verification Suite
 *
 * Uses an independent forward 2-node RC thermal ODE (room air node + building fabric mass node,
 * 1-minute Euler integration, quantized 0.01°C telemetry, directional wind, multi-facade solar,
 * DHW/hob bursts, standby trickle) — NEVER calls simulateModulatingBoiler to generate ground truth.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { ThermostatDB } from "../src/db.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import {
  INTERNAL_GAIN_W_PER_M2,
  computeHeatPumpCop,
  deriveHomeThermalParams,
  simulateFlowTemperature,
  simulateModulatingBoiler,
} from "../src/energy.mjs";
import {
  learnEnvelopeDynamics,
  runRecursiveCalibration,
} from "../src/physics-learner.mjs";
import {
  identifyEkf2R2C,
  createEkfState,
  discretize2R2CExact,
  discretize3State2R2C,
} from "../src/ekf-2r2c.mjs";
import {
  WeatherService,
  parseExposedWalls,
  computeSolarPosition,
  computeMultiFacadeVerticalIrradiance,
  computeWindHeatLossMultiplier,
} from "../src/weather.mjs";

/**
 * Independent 2-Node (2R2C) Forward Building & Boiler ODE Simulator.
 * Air node (C_air) coupled to fabric mass node (C_mass) via R_am, and to outdoors via H_true * windMult.
 * Produces realistic 5-minute quantized thermostat telemetry and 30-minute gas meter intervals.
 */
function simulateIndependent2R2C({
  days = 5,
  startMs = Date.UTC(2026, 0, 12, 0, 0, 0), // Monday Jan 12, 2026
  htcWPerK = 120,
  cAirKwhPerK = 0.45,
  cMassKwhPerK = 2.6,
  gAirMassWPerK = 260,
  windSens = 0.014,
  boilerWarmupNetKw = 6.2,
  boilerEff = 0.90,
  areaM2 = 60,
  standbyTrickleKwhPerDay = 0.24,
  flatProfile = {
    floorAreaM2: 60,
    floor: 3,
    isTopFloor: true,
    exposedWalls: ["West (long)", "North (narrow)"],
    wallConstruction: "insulated",
    boilerFlowTempC: 58,
  },
} = {}) {
  const dtHr = 1 / 60;
  const qIntKw = (INTERNAL_GAIN_W_PER_M2 * areaM2) / 1000;
  let tAir = 17.8;
  let tMass = 18.2;

  const readings = [];
  const gasBySlot = new Map();
  const thermalSamples = [];

  const totalMinutes = days * 1440;
  let burnerOn = false;
  let coolStart = null;

  for (let m = 0; m < totalMinutes; m++) {
    const ts = startMs + m * 60000;
    const minOfDay = m % 1440;
    const dayIdx = Math.floor(m / 1440);
    const isWeekend = (dayIdx % 7) >= 5;

    // Realistic diurnal outdoor temp + multi-day weather front + varying wind speed & direction
    const outC = 4.0 + 2.5 * Math.sin(((minOfDay - 360) / 1440) * 2 * Math.PI) - 1.5 * Math.cos((dayIdx / days) * Math.PI);
    const windKmh = 6 + 22 * Math.abs(Math.sin((dayIdx * 1.1) + (minOfDay / 720)));
    const windDir = (dayIdx * 85 + Math.floor(minOfDay / 180) * 35) % 360;
    const solarWm2 = (minOfDay >= 660 && minOfDay <= 930)
      ? Math.round(140 * Math.sin(((minOfDay - 660) / 270) * Math.PI))
      : 0;

    // Schedule: 06:30–22:00 20.5°C, Night 16.5°C
    const targetC = (minOfDay >= 390 && minOfDay < 1320) ? 20.5 : 16.5;

    // Wind multiplier from independent formula using exposed walls
    const wGeom = computeWindHeatLossMultiplier(windKmh, windDir, { ...flatProfile, windLossSensitivity: windSens });
    const hEffKwPerK = (htcWPerK / 1000) * wGeom.windHeatLossMultiplier;

    // Simple thermostatic relay with ±0.2°C hysteresis
    if (tAir <= targetC - 0.2) burnerOn = true;
    else if (tAir >= targetC + 0.15) burnerOn = false;

    const qHeatNetKw = burnerOn ? boilerWarmupNetKw : 0;
    const qSolarKw = (solarWm2 * 1.1) / 1000;

    // 2R2C coupled differential equations
    const qAirToMassKw = (gAirMassWPerK / 1000) * (tAir - tMass);
    const qAirToOutKw = hEffKwPerK * Math.max(0, tAir - outC);
    const dTAir = ((qHeatNetKw + qIntKw + qSolarKw - qAirToOutKw - qAirToMassKw) / cAirKwhPerK) * dtHr;
    const dTMass = (qAirToMassKw / cMassKwhPerK) * dtHr;

    tAir += dTAir;
    tMass += dTMass;

    // Accumulate 30-min gas meter slot (space heating + standby trickle + periodic DHW shower/hob)
    const slot = Math.floor(ts / (30 * 60000)) * (30 * 60000);
    let slotKwh = gasBySlot.get(slot) || 0;
    if (burnerOn) slotKwh += (qHeatNetKw / boilerEff) * dtHr;
    slotKwh += (standbyTrickleKwhPerDay / 1440);
    // Morning 06:00 shower (while heating is still OFF at 16.5°C) and 22:30 DHW
    if (minOfDay === 365) slotKwh += isWeekend ? 2.4 : 1.3;
    if (minOfDay === 1355) slotKwh += isWeekend ? 1.8 : 0.9;
    gasBySlot.set(slot, slotKwh);

    // Emit 5-min quantized (0.01°C) Matter telemetry
    if (m % 5 === 0) {
      readings.push({
        ts,
        indoor_c: Number(tAir.toFixed(2)),
        target_c: targetC,
        outdoor_c: Number(outC.toFixed(2)),
        wind_kmh: Number(windKmh.toFixed(1)),
        wind_dir: windDir,
        solar_wm2: solarWm2,
        mode: "heat",
        reason: "schedule",
        heating_inferred: burnerOn ? 1 : 0,
      });
    }

    // Track nighttime cooldown segments (22:00–06:00) for thermal_samples
    if (!burnerOn && solarWm2 === 0) {
      if (!coolStart) {
        coolStart = { ts, tAir, outC, windKmh, windDir, solarWm2 };
      } else if ((ts - coolStart.ts) >= 45 * 60000) {
        const drop = coolStart.tAir - tAir;
        const hrs = (ts - coolStart.ts) / 3600000;
        if (drop >= 0.25) {
          thermalSamples.push({
            ts,
            kind: "cooldown",
            rate_c_per_hr: Number((drop / hrs).toFixed(4)),
            delta_t_c: Number((((coolStart.tAir + tAir) / 2) - outC).toFixed(2)),
            outdoor_c: Number(outC.toFixed(2)),
            wind_kmh: Number(windKmh.toFixed(1)),
            wind_dir: windDir,
            solar_wm2: 0,
            boiler_flow_c: 58,
          });
        }
        coolStart = { ts, tAir, outC, windKmh, windDir, solarWm2 };
      }
    } else {
      coolStart = null;
    }
  }

  const gasMeterReadings = [...gasBySlot.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, kwh]) => ({ ts, kwh: Number(kwh.toFixed(4)) }));

  return { readings, gasMeterReadings, thermalSamples, flatProfile, startMs };
}

describe("v2.6.0 Physics, 2R2C ODE Validation & Flow/Heat-Pump Models", () => {
  it("converges on independent 2R2C ODE truth with zero inverse crime and 0.00% drift across 10 static reruns", () => {
    const sim = simulateIndependent2R2C({ days: 6, htcWPerK: 120, windSens: 0.014 });

    let workingEnergy = deepMerge(DEFAULT_CONFIG.energy, {
      boilerOutputKw: 5.0,
      boiler: {
        preset: "worcester_greenstar_4000_25",
        controlType: "relay_tpi",
        minChKw: 3.0,
        maxChKw: 24.0,
        hasGasHobOrOven: true,
        calibratedHtcWPerK: 75,
      },
    });

    // Assimilate day by day (Days 2..6)
    let lastRes = null;
    for (let d = 2; d <= 6; d++) {
      const cutoff = sim.startMs + d * 86400 * 1000;
      lastRes = runRecursiveCalibration({
        gasMeterReadings: sim.gasMeterReadings.filter((g) => g.ts < cutoff),
        thermostatReadings: sim.readings.filter((r) => r.ts < cutoff),
        thermalSamples: sim.thermalSamples.filter((s) => s.ts < cutoff),
        flatProfile: sim.flatProfile,
        energyCfg: workingEnergy,
        timezone: "Europe/London",
        now: cutoff,
      });
      assert.equal(lastRes.skippedStaticBatch, false);
      assert.ok(lastRes.diagnostics && lastRes.diagnostics.evaluatedSlots >= 12);
      workingEnergy = deepMerge(workingEnergy, lastRes.energyPatch);
    }

    // Converged HTC must move strongly from 75 W/K toward 120 W/K ground truth (within ±25%)
    const learnedHtc = workingEnergy.boiler.calibratedHtcWPerK;
    assert.ok(learnedHtc >= 95 && learnedHtc <= 155, `Expected HTC near 120 W/K, got ${learnedHtc}`);

    // Honest prequential out-of-sample metrics and both 30m & 1h MAEs must be reported
    assert.ok(Number.isFinite(lastRes.diagnostics.outOfSampleAccuracyPct), "Missing prequential OOS accuracy");
    assert.ok(Number.isFinite(lastRes.diagnostics.maeKwhPerSlot), "Missing 30-min MAE");
    assert.ok(Number.isFinite(lastRes.diagnostics.maeKwhPerHour), "Missing 1-hour MAE");
    assert.ok(workingEnergy.learned.calibrationWatermarkTs > 0, "Watermark should be persisted");

    // Snapshot parameters and run 10 repeated calibrations on identical static data -> ZERO drift!
    const snapshotHtc = workingEnergy.boiler.calibratedHtcWPerK;
    const snapshotKw = workingEnergy.boilerOutputKw;
    const snapshotRamp = workingEnergy.learned.rampMultiplier;
    const snapshotWind = workingEnergy.learned.windSensitivity;
    const snapshotDhwWd = workingEnergy.learned.nonHeatingWeekdayKwhPerDay;

    for (let rep = 0; rep < 10; rep++) {
      const repeatRes = runRecursiveCalibration({
        gasMeterReadings: sim.gasMeterReadings,
        thermostatReadings: sim.readings,
        thermalSamples: sim.thermalSamples,
        flatProfile: sim.flatProfile,
        energyCfg: workingEnergy,
        timezone: "Europe/London",
        now: sim.startMs + 6 * 86400 * 1000 + (rep + 1) * 1800000,
      });
      assert.equal(repeatRes.skippedStaticBatch, true, `Run #${rep + 1} on static data must skip`);
      assert.equal(repeatRes.changed, false, "Skipped static batch must report changed: false");
      workingEnergy = deepMerge(workingEnergy, repeatRes.energyPatch);
    }

    assert.equal(workingEnergy.boiler.calibratedHtcWPerK, snapshotHtc);
    assert.equal(workingEnergy.boilerOutputKw, snapshotKw);
    assert.equal(workingEnergy.learned.rampMultiplier, snapshotRamp);
    assert.equal(workingEnergy.learned.windSensitivity, snapshotWind);
    assert.equal(workingEnergy.learned.nonHeatingWeekdayKwhPerDay, snapshotDhwWd);
  });

  it("filters sunlit daytime cooldowns and learns positive directional wind sensitivity from nighttime samples", () => {
    const flatProfile = {
      floorAreaM2: 60,
      floor: 4,
      isTopFloor: true,
      exposedWalls: ["West (long)", "North (narrow)"],
      wallConstruction: "insulated",
    };
    const baseTs = Date.UTC(2026, 0, 10, 22, 0, 0);
    const samples = [];

    // 18 nighttime cooldown episodes: half calm/sheltered East wind, half strong West wind
    for (let ep = 0; ep < 18; ep++) {
      const epStart = baseTs + ep * 12 * 3600 * 1000;
      const isWindyWest = ep % 2 === 1;
      const windKmh = isWindyWest ? 32 : 4;
      const windDir = isWindyWest ? 270 : 120; // West hits long wall directly, SE is sheltered
      const deltaT = 13 + (ep % 3);
      // Fast air phase (0–30m) + steady envelope phase (90–210m, 2h apart -> kept in same episode by 4h gap!)
      const envBase = isWindyWest ? 0.56 : 0.34;
      samples.push({
        ts: epStart,
        kind: "cooldown",
        rate_c_per_hr: envBase * 1.45,
        delta_t_c: deltaT,
        outdoor_c: 20 - deltaT,
        wind_kmh: windKmh,
        wind_dir: windDir,
        solar_wm2: 0,
      });
      samples.push({
        ts: epStart + 120 * 60000, // 2h gap (< 4h concrete threshold)
        kind: "cooldown",
        rate_c_per_hr: envBase,
        delta_t_c: deltaT,
        outdoor_c: 20 - deltaT,
        wind_kmh: windKmh,
        wind_dir: windDir,
        solar_wm2: 0,
      });
    }

    // Add bogus sunlit daytime samples with huge solar_wm2 that MUST be excluded
    for (let s = 0; s < 10; s++) {
      samples.push({
        ts: baseTs + 400 * 3600000 + s * 7200000,
        kind: "cooldown",
        rate_c_per_hr: 0.05,
        delta_t_c: 14,
        outdoor_c: 6,
        wind_kmh: 40,
        wind_dir: 270,
        solar_wm2: 320,
      });
    }

    const res = learnEnvelopeDynamics({ thermalSamples: samples, flatProfile });
    assert.equal(res.available, true);
    assert.equal(res.totalSamples, 36, "Sunlit daytime samples (solar_wm2 > 25) must be excluded");
    assert.ok(res.learnedWindSensitivity > 0.05, `Expected positive learned wind sensitivity, got ${res.learnedWindSensitivity}`);
    assert.ok(res.initialCoolRateCPerHr > res.envelopeCoolRateCPerHr, "Air phase should cool faster than steady envelope");
  });

  it("scales BS EN 442 gross radiator output and flags underpowered low flow temperatures honestly", () => {
    const cur = simulateFlowTemperature({
      currentFlowC: 60,
      simFlowC: 60,
      currentHeatUpRate: 1.4,
      coolDownRate: 0.45,
      weeklyGasKwh: 120,
      gasRatePence: 6.5,
      roomTempC: 20,
    });
    assert.equal(cur.underpowered, false);
    assert.equal(cur.pctGasDelta, 0);
    assert.equal(cur.heatUpRateCPerHr, 1.4);
    assert.equal(cur.warning, null);

    // Extreme low flow temp (32°C) with 0.45°C/h heat loss: coupled EN 442 gross radiator output < heat loss -> underpowered!
    const low = simulateFlowTemperature({
      currentFlowC: 60,
      simFlowC: 32,
      currentHeatUpRate: 1.4,
      coolDownRate: 0.45,
      weeklyGasKwh: 120,
      gasRatePence: 6.5,
      roomTempC: 20,
    });
    assert.equal(low.underpowered, true);
    assert.ok(low.heatUpRateCPerHr <= 0.05, `Expected <= 0.05°C/h net rise at 32°C flow, got ${low.heatUpRateCPerHr}`);
    assert.ok(low.estReturnC > 20, `Return temp ${low.estReturnC}°C must stay above room temp 20°C`);
    assert.ok(typeof low.warning === "string" && low.warning.includes("32°C"));
    assert.equal(low.condensingStatus, "Deep Condensing");
    assert.ok(low.efficiencyPct > cur.efficiencyPct);
    assert.ok(low.pctGasDelta < 0);
  });

  it("models heat pump Carnot COP and electric-direct zero-ramp heating sources accurately", () => {
    const copMild = computeHeatPumpCop(10, 40);
    const copCold = computeHeatPumpCop(-2, 50);
    assert.ok(copMild > copCold + 0.8, `Mild COP (${copMild}) should exceed freezing COP (${copCold})`);
    assert.ok(copMild >= 3.2 && copCold >= 1.5);

    const startTs = Date.UTC(2026, 0, 15, 6, 0, 0);
    const readings = [];
    for (let i = 0; i <= 24; i++) {
      readings.push({
        ts: startTs + i * 5 * 60000,
        indoor_c: i < 6 ? 18.0 : 20.0,
        target_c: i < 6 ? 16.0 : 20.5,
        outdoor_c: 5.0,
        wind_kmh: 10,
        wind_dir: 270,
        solar_wm2: 0,
        mode: "heat",
        reason: "schedule",
        heating_inferred: i >= 6 ? 1 : 0,
      });
    }

    const gasSim = simulateModulatingBoiler({
      readings,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { heatingSource: "gas_boiler" }),
    });
    const hpSim = simulateModulatingBoiler({
      readings,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { heatingSource: "heat_pump" }),
    });
    const elecSim = simulateModulatingBoiler({
      readings,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { heatingSource: "electric_direct" }),
    });

    assert.ok(hpSim.totalGasKwh < gasSim.totalGasKwh * 0.55, `Heat pump electrical kWh (${hpSim.totalGasKwh}) should be well below gas kWh (${gasSim.totalGasKwh})`);
    assert.equal(elecSim.rampKwh, 0, "Direct electric heating must have zero boiler cold-start ramp");
    assert.ok(elecSim.totalGasKwh > hpSim.totalGasKwh * 1.8, "Direct electric kWh must exceed heat pump electrical kWh");
  });

  it("computes hemisphere-agnostic NOAA multi-facade solar irradiance and returns null when location is absent", () => {
    // Null location must NOT coerce null -> 0°N,0°E
    assert.equal(
      computeMultiFacadeVerticalIrradiance({ dni: 500, dhi: 80, ghi: 450, latitude: null, longitude: null, utcMs: Date.now() }),
      null
    );

    // Northern Hemisphere (London, June solstice solar noon): South facade receives high irradiance, North much less
    const juneNoonUtc = Date.UTC(2026, 5, 21, 12, 0, 0);
    const londonPos = computeSolarPosition(51.5, -0.1, juneNoonUtc);
    assert.ok(londonPos.elevationDeg > 55 && londonPos.azimuthDeg > 160 && londonPos.azimuthDeg < 200);
    const southWm2 = computeMultiFacadeVerticalIrradiance({
      dni: 700, dhi: 100, ghi: 720, latitude: 51.5, longitude: -0.1, utcMs: juneNoonUtc,
      walls: [{ bearing: 180, weight: 1.0 }],
    });
    const northWm2 = computeMultiFacadeVerticalIrradiance({
      dni: 700, dhi: 100, ghi: 720, latitude: 51.5, longitude: -0.1, utcMs: juneNoonUtc,
      walls: [{ bearing: 0, weight: 1.0 }],
    });
    assert.ok(southWm2 > northWm2 + 150, `London South (${southWm2}) should greatly exceed North (${northWm2})`);

    // Southern Hemisphere (Sydney, Dec solstice solar noon ~01:55 UTC): North facade receives high irradiance!
    const decNoonSydneyUtc = Date.UTC(2026, 11, 21, 1, 55, 0);
    const sydNorth = computeMultiFacadeVerticalIrradiance({
      dni: 750, dhi: 100, ghi: 800, latitude: -33.86, longitude: 151.2, utcMs: decNoonSydneyUtc,
      walls: [{ bearing: 0, weight: 1.0 }],
    });
    const sydSouth = computeMultiFacadeVerticalIrradiance({
      dni: 750, dhi: 100, ghi: 800, latitude: -33.86, longitude: 151.2, utcMs: decNoonSydneyUtc,
      walls: [{ bearing: 180, weight: 1.0 }],
    });
    assert.ok(sydNorth > sydSouth + 100, `Sydney North (${sydNorth}) should exceed South (${sydSouth})`);
  });

  it("decouples heat_pump & electric_direct from gas-hob meters and gas condensing efficiency curves (UH-AUD-17)", () => {
    const hpEnergy = {
      heatingSource: "heat_pump",
      unitRatePence: 24.5,
      boilerOutputKw: 6.0,
      boiler: { controlType: "modulating", minChKw: 2.0, maxChKw: 8.0, hasGasHobOrOven: true },
    };
    const elecEnergy = { ...hpEnergy, heatingSource: "electric_direct" };
    const fp = { floorAreaM2: 80, wallConstruction: "solid_brick", boilerFlowTempC: 45 };

    // 1. deriveHomeThermalParams must NOT attenuate heat_pump / electric_direct boilerOutputKw by gas condensing efficiency
    const dhHp = deriveHomeThermalParams({ flatProfile: fp, energyCfg: hpEnergy });
    const dhElec = deriveHomeThermalParams({ flatProfile: fp, energyCfg: elecEnergy });
    assert.equal(dhHp.nominalEffPct, 100);
    assert.equal(dhHp.warmupNetKw, 6.0);
    assert.equal(dhElec.nominalEffPct, 100);
    assert.equal(dhElec.warmupNetKw, 6.0);

    // 2. Dual-fuel heat_pump home with gas hob: EKF & recursive calibration must ignore SMETS2 gas-hob slots
    const trueP = { rIe: 1.8, rEa: 4.867, cI: 0.8, cE: 3.6, aSol: 1.5, kWind: 0.14, qIntKw: 0.28 }; // True HTC = 150.0 W/K
    const startMs = Date.UTC(2026, 0, 15, 0, 0, 0);
    let tI = 20.0;
    let tE = 16.5;
    const readings = [];
    const gasHob = [];
    for (let k = 0; k < 4 * 96; k++) {
      const ts = startMs + k * 900000;
      const hr = (k * 0.25) % 24;
      const targetC = hr >= 7 && hr < 22 ? 21.0 : 18.0;
      const pHeat = tI < targetC ? 4.5 : 0;
      const { phi, g } = discretize2R2CExact(trueP, { dtHours: 0.25, outdoorC: 3.0, pHeatNetKw: pHeat, windMult: 1.0 });
      [tI, tE] = [phi[0][0] * tI + phi[0][1] * tE + g[0], phi[1][0] * tI + phi[1][1] * tE + g[1]];
      readings.push({
        ts,
        indoor_c: Number(tI.toFixed(2)),
        target_c: targetC,
        outdoor_c: 3.0,
        wind_kmh: 0,
        wind_dir: 270,
        solar_wm2: 0,
        mode: "heat",
        reason: "schedule",
        pi_heating_demand: pHeat > 0 ? 75 : 0,
        heating_inferred: pHeat > 0 ? 1 : 0,
      });
      if (k % 2 === 0) gasHob.push({ ts, kwh: hr === 18.5 ? 0.45 : 0.0 });
    }
    const prior = createEkfState({ tAirC: 20.0, outdoorC: 3.0, ts: startMs, params: trueP });
    const ekfWithHob = identifyEkf2R2C({ readings, gasMeterReadings: gasHob, flatProfile: fp, energyCfg: hpEnergy, priorEkfState: prior, now: startMs + 5 * 86400000 });
    const ekfWithoutHob = identifyEkf2R2C({ readings, gasMeterReadings: [], flatProfile: fp, energyCfg: hpEnergy, priorEkfState: prior, now: startMs + 5 * 86400000 });
    assert.equal(ekfWithHob.metrics.htcWPerK, ekfWithoutHob.metrics.htcWPerK, "Heat-pump EKF HTC must be 100% invariant to gas-hob smart meter readings");
    assert.ok(ekfWithHob.metrics.htcWPerK >= 135 && ekfWithHob.metrics.htcWPerK <= 165, `Expected ~150 W/K, got ${ekfWithHob.metrics.htcWPerK}`);

    const calHp = runRecursiveCalibration({
      gasMeterReadings: gasHob,
      thermostatReadings: readings,
      thermalSamples: [],
      flatProfile: fp,
      energyCfg: hpEnergy,
      now: startMs + 5 * 86400000,
      force: true,
    });
    assert.equal(calHp.diagnostics.pairedSlots, 0, "runRecursiveCalibration must skip gas-meter pairing on heat_pump");
    assert.equal(calHp.energyPatch.boilerOutputKw, undefined);

    // 3. getBoilerModulationState uses COP on heat_pump and 1.0 on electric_direct (not ~0.90 gas condensing curve)
    const db = new ThermostatDB(":memory:");
    try {
      const st = { nodeId: 1, connected: true, available: true, temperatureC: 19.0, targetC: 21.0, mode: "heat" };
      const engine = new HeatingAutomationEngine({
        db,
        matter: Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st], getAllSensors: () => [] }),
        weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 7.0, windKmh: 8 } }), refresh() {} }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({ flatProfile: fp, energy: hpEnergy });
      const modHp = engine.getBoilerModulationState(st, 1);
      const expectedCop = computeHeatPumpCop(7.0, 45);
      assert.ok(modHp.estimatedNetKw > 2.0);
      assert.ok(
        Math.abs(modHp.estimatedGasKw - modHp.estimatedNetKw / expectedCop) <= 0.05,
        `Heat-pump modulation input draw (${modHp.estimatedGasKw} kW) must equal netKw / COP (${(modHp.estimatedNetKw / expectedCop).toFixed(2)} kW)`
      );
      const hpRates = engine.getEffectiveThermalRates();
      assert.equal(hpRates.estimatedEfficiencyPct, Math.round(expectedCop * 100));
      assert.match(hpRates.condensingStatus, /Heat pump \(COP/);

      engine.updateConfig({ energy: { heatingSource: "electric_direct" } });
      const modElec = engine.getBoilerModulationState(st, 1);
      assert.equal(modElec.estimatedGasKw, modElec.estimatedNetKw, "Direct electric input kW must equal net thermal kW (100% eff)");
      const elecRates = engine.getEffectiveThermalRates();
      assert.equal(elecRates.estimatedEfficiencyPct, 100);
      assert.equal(elecRates.condensingStatus, "Direct electric (100%)");
    } finally {
      db.close();
    }
  });

  it("aligns 24h eMPC forecast solar irradiance with multi-facade EKF vertical irradiance across morning & afternoon sun (UH-AUD-31)", async () => {
    const db = new ThermostatDB(":memory:");
    const origFetch = globalThis.fetch;
    try {
      const t0 = Date.UTC(2026, 3, 15, 7, 0, 0); // April 15, 07:00 UTC
      const times = Array.from({ length: 14 }, (_, i) => Math.floor(t0 / 1000) + i * 3600);
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          current: {
            time: times[0],
            temperature_2m: 9.0,
            relative_humidity_2m: 65,
            wind_speed_10m: 10,
            wind_direction_10m: 250,
            shortwave_radiation: 280,
            direct_radiation: 190,
            global_tilted_irradiance: 520,
            direct_normal_irradiance_instant: 600,
            diffuse_radiation_instant: 80,
            shortwave_radiation_instant: 280,
            weather_code: 1,
          },
          hourly: {
            time: times,
            temperature_2m: times.map(() => 11.0),
            relative_humidity_2m: times.map(() => 60),
            wind_speed_10m: times.map(() => 10),
            wind_direction_10m: times.map(() => 250),
            shortwave_radiation: times.map(() => 420),
            direct_radiation: times.map(() => 310),
            // Single-facade East-only GTI from Open-Meteo drops to 87 W/m² at 16:00 UTC!
            global_tilted_irradiance: times.map((sec) => (new Date(sec * 1000).getUTCHours() < 12 ? 580 : 87)),
            direct_normal_irradiance_instant: times.map(() => 700),
            diffuse_radiation_instant: times.map(() => 90),
            cloud_cover: times.map(() => 15),
          },
        }),
      });

      const cfgObj = deepMerge(DEFAULT_CONFIG, {
        location: { latitude: 51.5, longitude: -0.14, timezone: "UTC" },
        flatProfile: { exposedWalls: ["East (long)", "West (long)"] },
      });
      const weatherSvc = new WeatherService(() => cfgObj);
      await weatherSvc.refresh();

      const walls = parseExposedWalls(cfgObj.flatProfile.exposedWalls);
      const slot0800 = weatherSvc.getData().upcoming.find((u) => u.ts === Date.UTC(2026, 3, 15, 8, 0, 0));
      const slot1600 = weatherSvc.getData().upcoming.find((u) => u.ts === Date.UTC(2026, 3, 15, 16, 0, 0));
      const expected0800 = computeMultiFacadeVerticalIrradiance({
        dni: 700, dhi: 90, ghi: 420, directHoriz: 310, latitude: 51.5, longitude: -0.14, utcMs: Date.UTC(2026, 3, 15, 8, 0, 0), walls,
      });
      const expected1600 = computeMultiFacadeVerticalIrradiance({
        dni: 700, dhi: 90, ghi: 420, directHoriz: 310, latitude: 51.5, longitude: -0.14, utcMs: Date.UTC(2026, 3, 15, 16, 0, 0), walls,
      });
      assert.equal(slot0800.tilted_irradiance, expected0800);
      assert.equal(slot1600.tilted_irradiance, expected1600);
      assert.ok(slot1600.tilted_irradiance > 600, `Afternoon West facade sun must be > 600 W/m² (not single-East 87 W/m²), got ${slot1600.tilted_irradiance}`);

      const st = { nodeId: 1, connected: true, available: true, temperatureC: 20.0, targetC: 20.0, mode: "heat", lastTempReportAt: t0 };
      const engine = new HeatingAutomationEngine({
        db,
        matter: Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st], getAllSensors: () => [] }),
        weather: weatherSvc,
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({
        location: { latitude: 51.5, longitude: -0.14, timezone: "UTC" },
        flatProfile: { exposedWalls: ["East (long)", "West (long)"] },
      });
      const steps = engine.buildEmpcHorizonSteps(1, { now: t0, horizonHours: 12 });
      const step0800 = steps.find((s) => s.ts === Date.UTC(2026, 3, 15, 8, 0, 0));
      const step1600 = steps.find((s) => s.ts === Date.UTC(2026, 3, 15, 16, 0, 0));
      assert.equal(step0800.solarWm2, expected0800);
      assert.equal(step1600.solarWm2, expected1600);

      // Partial Open-Meteo payload (null direct_normal_irradiance_instant + valid direct_radiation) & high-latitude preceding-hour sunset
      const tApr1600 = Date.UTC(2026, 3, 15, 16, 0, 0);
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          current: { time: tApr1600 / 1000, temperature_2m: 12, weather_code: 1 },
          hourly: {
            time: [tApr1600 / 1000],
            temperature_2m: [12],
            shortwave_radiation: [420],
            direct_radiation: [310],
            global_tilted_irradiance: [87],
            direct_normal_irradiance_instant: [null],
            diffuse_radiation_instant: [90],
          },
        }),
      });
      await weatherSvc.refresh();
      assert.ok(
        weatherSvc.getData().upcoming[0].tilted_irradiance > 500,
        `Partial null-DNI payload with direct_radiation=310 must use multi-facade fallback (>500 W/m², not 87), got ${weatherSvc.getData().upcoming[0].tilted_irradiance}`
      );

      const tEdin = Date.UTC(2026, 0, 18, 16, 0, 0); // Edinburgh Jan 18 16:00 UTC: 15:30 midpoint elev=3.75° (>1°), 16:00 elev=0.72° (<1°)
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          current: { time: tEdin / 1000 - 3600, temperature_2m: 4, weather_code: 1 },
          hourly: {
            time: [tEdin / 1000],
            temperature_2m: [4],
            shortwave_radiation: [110],
            direct_radiation: [55],
            global_tilted_irradiance: [210],
            direct_normal_irradiance: [420], // preceding-hour average (no *_instant)
            diffuse_radiation: [35],
          },
        }),
      });
      Object.assign(cfgObj.location, { latitude: 55.95, longitude: -3.19, timezone: "UTC" });
      cfgObj.flatProfile.exposedWalls = ["South (long)", "West (long)"];
      engine.updateConfig({
        location: { latitude: 55.95, longitude: -3.19, timezone: "UTC" },
        flatProfile: { exposedWalls: ["South (long)", "West (long)"] },
      });
      await weatherSvc.refresh();
      const edinTilted = weatherSvc.getData().upcoming[0].tilted_irradiance;
      const edinStep = engine.buildEmpcHorizonSteps(1, { now: tEdin, horizonHours: 4 })[0];
      assert.ok(edinTilted > 500, `Edinburgh 15:00-16:00 preceding-hour SW sun must be > 500 W/m², got ${edinTilted}`);
      assert.equal(edinStep.solarWm2, edinTilted, "buildEmpcHorizonSteps must evaluate preceding-hour DNI at 15:30 midpoint, not post-sunset 16:00");
    } finally {
      globalThis.fetch = origFetch;
      db.close();
    }
  });

  it("enforces monotone bisection, estReturnC <= simFlowC, and baseline-independent condensingStatus in simulateFlowTemperature (UH-AUD-32)", () => {
    const sim75From45 = simulateFlowTemperature({ currentFlowC: 45, simFlowC: 75, roomTempC: 20 });
    const sim75From75 = simulateFlowTemperature({ currentFlowC: 75, simFlowC: 75, roomTempC: 20 });
    assert.equal(sim75From45.estReturnC, sim75From75.estReturnC);
    assert.equal(sim75From45.condensingStatus, "Non-Condensing");
    assert.equal(sim75From75.condensingStatus, "Non-Condensing");

    const flow30InRoom30 = simulateFlowTemperature({ currentFlowC: 55, simFlowC: 30, roomTempC: 30 });
    assert.ok(flow30InRoom30.estReturnC <= 30, `Return temp ${flow30InRoom30.estReturnC}°C must never exceed flow 30°C`);
    assert.equal(flow30InRoom30.emissionRatio, 0);
    assert.equal(flow30InRoom30.underpowered, true);
    assert.equal(flow30InRoom30.monthlySavingsGbp, 0);
    assert.equal(flow30InRoom30.heatingSeasonSavingsGbp, 0);

    // Exhaustive [30..80] x [30..80] x [18, 25, 32] grid sweep
    for (const roomTempC of [18, 25, 32]) {
      const statusBySimFlow = new Map();
      for (let currentFlowC = 30; currentFlowC <= 80; currentFlowC += 5) {
        let prevEmission = -1;
        let prevReturn = -Infinity;
        for (let simFlowC = 30; simFlowC <= 80; simFlowC += 5) {
          const r = simulateFlowTemperature({ currentFlowC, simFlowC, roomTempC });
          assert.ok(Number.isFinite(r.estReturnC) && Number.isFinite(r.emissionRatio) && Number.isFinite(r.efficiencyPct));
          assert.ok(r.estReturnC <= simFlowC, `Second-law violation: estReturnC=${r.estReturnC} > simFlowC=${simFlowC} at room=${roomTempC}`);
          if (simFlowC <= roomTempC + 0.5) {
            assert.equal(r.emissionRatio, 0);
            assert.equal(r.monthlySavingsGbp, 0);
            assert.equal(r.underpowered, true);
          } else if (currentFlowC > roomTempC + 0.5) {
            assert.ok(r.emissionRatio > prevEmission, `Non-monotone emissionRatio at cur=${currentFlowC}, sim=${simFlowC}, room=${roomTempC}`);
          }
          assert.ok(r.estReturnC >= prevReturn - 1e-6, `Non-monotone estReturnC at sim=${simFlowC}, room=${roomTempC}`);
          prevEmission = r.emissionRatio;
          prevReturn = r.estReturnC;

          if (statusBySimFlow.has(simFlowC)) {
            assert.equal(
              r.condensingStatus,
              statusBySimFlow.get(simFlowC),
              `condensingStatus at simFlowC=${simFlowC}, room=${roomTempC} must be independent of currentFlowC=${currentFlowC}`
            );
          } else {
            statusBySimFlow.set(simFlowC, r.condensingStatus);
          }
        }
      }
    }
  });

  it("matches fine-step RK4 integration for exact 3-state block-triangular discretize3State2R2C (normal and near-resonant)", () => {
    const params = { rIe: 1.8, rEa: 5.6, cI: 2.5, cE: 5.5, aSol: 1.5, kWind: 0.1, qIntKw: 0.21 };
    const x0 = [20.4, 18.1, 0.75];
    const dtHours = 0.5;
    const outdoorC = 8.0;
    const pHeatNetKw = 1.2;
    const qSchedKw = 0.34;
    const solarWm2 = 120;
    const windMult = 1.25;

    // Choose both normal tauDist=2.5h and exact resonant tauDist matching -1/lam_fast
    const rTot = params.rIe + params.rEa;
    const gIa = (windMult - 1.0) / rTot;
    const a12 = 1 / (params.cI * params.rIe);
    const a11 = a12 + gIa / params.cI;
    const a21 = 1 / (params.cE * params.rIe);
    const a22 = a21 + 1 / (params.cE * params.rEa);
    const tr = -(a11 + a22);
    const det = a11 * a22 - a12 * a21;
    const lamFast = (tr - Math.sqrt(Math.max(0, tr * tr - 4 * det))) / 2;
    const resonantTau = -1 / lamFast;

    for (const [label, tauDistHr] of [["normal", 2.5], ["resonant", resonantTau]]) {
      const { phi, g } = discretize3State2R2C(params, {
        dtHours, outdoorC, pHeatNetKw, qSchedKw, solarWm2, windMult, tauDistHr,
      });
      const exact = [
        phi[0][0] * x0[0] + phi[0][1] * x0[1] + phi[0][2] * x0[2] + g[0],
        phi[1][0] * x0[0] + phi[1][1] * x0[1] + phi[1][2] * x0[2] + g[1],
        phi[2][2] * x0[2] + g[2],
      ];

      // Independent 500-step RK4 integration of the 3-state continuous ODE
      const nSteps = 500;
      const h = dtHours / nSteps;
      const solKw = (solarWm2 * params.aSol) / 1000;
      const rhs = ([ti, te, qd]) => [
        ((te - ti) / params.rIe + gIa * (outdoorC - ti) + pHeatNetKw + qSchedKw + qd + 0.55 * solKw) / params.cI,
        ((ti - te) / params.rIe + (outdoorC - te) / params.rEa + 0.45 * solKw) / params.cE,
        -qd / tauDistHr,
      ];
      let y = [...x0];
      for (let s = 0; s < nSteps; s++) {
        const k1 = rhs(y);
        const k2 = rhs([y[0] + 0.5 * h * k1[0], y[1] + 0.5 * h * k1[1], y[2] + 0.5 * h * k1[2]]);
        const k3 = rhs([y[0] + 0.5 * h * k2[0], y[1] + 0.5 * h * k2[1], y[2] + 0.5 * h * k2[2]]);
        const k4 = rhs([y[0] + h * k3[0], y[1] + h * k3[1], y[2] + h * k3[2]]);
        y = [
          y[0] + (h / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]),
          y[1] + (h / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]),
          y[2] + (h / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]),
        ];
      }

      assert.ok(Math.abs(exact[0] - y[0]) < 1e-5, `${label}: T_air mismatch exact=${exact[0]} vs RK4=${y[0]}`);
      assert.ok(Math.abs(exact[1] - y[1]) < 1e-5, `${label}: T_env mismatch exact=${exact[1]} vs RK4=${y[1]}`);
      assert.ok(Math.abs(exact[2] - y[2]) < 1e-7, `${label}: qDist mismatch exact=${exact[2]} vs RK4=${y[2]}`);
    }
  });
});
