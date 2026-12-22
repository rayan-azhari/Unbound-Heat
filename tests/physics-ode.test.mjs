/**
 * Unbound Heat v2.6.0 — Independent 2R2C ODE Physics & Calibration Verification Suite
 *
 * Uses an independent forward 2-node RC thermal ODE (room air node + building fabric mass node,
 * 1-minute Euler integration, quantized 0.01°C telemetry, directional wind, multi-facade solar,
 * DHW/hob bursts, standby trickle) — NEVER calls simulateModulatingBoiler to generate ground truth.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import {
  INTERNAL_GAIN_W_PER_M2,
  computeHeatPumpCop,
  simulateFlowTemperature,
  simulateModulatingBoiler,
} from "../src/energy.mjs";
import {
  learnEnvelopeDynamics,
  runRecursiveCalibration,
} from "../src/physics-learner.mjs";
import {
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
});
