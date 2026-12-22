import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ekfParamsToPhysicalMetrics,
  discretize2R2CExact,
  createEkfState,
  stepEkf2R2C,
  identifyEkf2R2C,
} from "../src/ekf-2r2c.mjs";
import { computeDynamicWallSurfaceTemp, stepVttMouldIndex } from "../src/hygrothermal.mjs";
import { simulateFlowTemperature } from "../src/energy.mjs";
import { computeMultiFacadeVerticalIrradiance } from "../src/weather.mjs";
import { computeOverheatingAdvisor, computeWhatIfReplay } from "../src/insights.mjs";

describe("Stage 2 Physics: TiTeRia 2R2C, Ojanen VTT, Radiator LMTD & TM59", () => {
  it("computes true open-loop slow eigenvalue tauEnvHours and routes wind infiltration directly to indoor air", () => {
    const params = { rIe: 2.2, rEa: 5.8, cI: 0.5, cE: 2.8, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 };
    const m = ekfParamsToPhysicalMetrics(params);
    // True slow open-loop eigenvalue is ~20-25h (previously reported ~4.5h parallel R_ie||R_ea)
    assert.ok(m.tauEnvHours > 18 && m.tauEnvHours < 30, `Expected open-loop tauEnvHours ~20-25h, got ${m.tauEnvHours}`);

    // Strong wind gust cools indoor air directly via G_ia(wind) more rapidly than calm conditions
    const calm = discretize2R2CExact(params, { dtHours: 0.25, outdoorC: 0, pHeatNetKw: 0, windMult: 1.0 });
    const windy = discretize2R2CExact(params, { dtHours: 0.25, outdoorC: 0, pHeatNetKw: 0, windMult: 1.8 });
    const tAirCalm = calm.phi[0][0] * 20 + calm.phi[0][1] * 16 + calm.g[0];
    const tAirWindy = windy.phi[0][0] * 20 + windy.phi[0][1] * 16 + windy.g[0];
    assert.ok(tAirWindy < tAirCalm - 0.1, `Direct air infiltration must cool indoor air faster under wind (${tAirWindy} vs ${tAirCalm})`);
  });

  it("activates summer forgetting guard even when smart meter has 672 zero/DHW slots and avoids overlapping Fisher inflation", () => {
    const startMs = Date.UTC(2026, 6, 1, 0, 0, 0);
    const readings = [];
    const gasMeterReadings = [];
    for (let i = 0; i < 200; i++) {
      const ts = startMs + i * 30 * 60000;
      readings.push({
        ts,
        indoor_c: 23.0 + Math.sin(i / 8) * 0.5,
        target_c: 16.0,
        outdoor_c: 21.0 + Math.sin(i / 8) * 1.5,
        wind_kmh: 12,
        solar_wm2: 100,
        mode: "off",
        reason: "system_off",
        heating_inferred: 0,
      });
      // Smart meter records 0 kWh and occasional cooking/DHW spikes even in summer
      gasMeterReadings.push({ ts, kwh: i % 24 === 12 ? 0.6 : 0 });
    }
    const prior = createEkfState({
      tAirC: 23,
      outdoorC: 21,
      ts: startMs,
      params: { rIe: 2.2, rEa: 5.8, cI: 0.5, cE: 2.8, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 },
      infoMatrix: [20, 20, 15, 15, 10, 15],
    });
    const r1 = identifyEkf2R2C({ readings, gasMeterReadings, priorEkfState: prior, now: startMs + 200 * 30 * 60000 });
    assert.equal(r1.ok, true);
    assert.equal(r1.params.rIe, prior.params.rIe, "Summer non-heating must freeze rIe even with smart-meter slots");
    assert.equal(r1.params.rEa, prior.params.rEa, "Summer non-heating must freeze rEa even with smart-meter slots");
    assert.equal(r1.params.kWind, prior.params.kWind, "Summer non-heating must freeze kWind even with smart-meter slots");

    // Repeating identical overlapping window must NOT ratchet infoMatrix up!
    const r2 = identifyEkf2R2C({ readings, gasMeterReadings, priorEkfState: r1.endState, now: startMs + 200 * 30 * 60000 });
    assert.ok(r2.uncertainty.infoMatrix[0] <= r1.uncertainty.infoMatrix[0] + 0.01);
  });

  it("respects Ojanen 6h dry delay and never stalls on tiny 1-minute live VTT steps", () => {
    const start = 0.8;
    // First 4 hours dry (< 6h Ojanen delay) -> no decline yet
    const s4 = stepVttMouldIndex({ prevIndex: start, prevDryHours: 0, tSurfC: 18, rhSurfPct: 50, dtHours: 4 });
    assert.equal(s4.index, start);
    assert.equal(s4.dryHours, 4);
    // Continue 12 hours in 1-minute micro-steps -> must decline strictly below start!
    let idx = s4.index;
    let dry = s4.dryHours;
    for (let m = 0; m < 720; m++) {
      const s = stepVttMouldIndex({ prevIndex: idx, prevDryHours: dry, tSurfC: 18, rhSurfPct: 50, dtHours: 1 / 60 });
      idx = s.index;
      dry = s.dryHours;
    }
    assert.ok(idx < start - 0.005, `Micro-step dry recovery must decline without .toFixed(4) stall (${idx} vs ${start})`);
  });

  it("anchors computeDynamicWallSurfaceTemp to ISO 13788 at steady state and prevents sub-room radiator return temps", () => {
    const tOut = 0;
    const tAir = 20;
    const steadyEnv = tOut + 0.70 * (tAir - tOut);
    const tSurf = computeDynamicWallSurfaceTemp({ tAirC: tAir, tEnvC: steadyEnv, tOutC: tOut, flatProfile: { wallConstruction: "insulated", isTopFloor: false } });
    const tSurfFallback = computeDynamicWallSurfaceTemp({ tAirC: tAir, tEnvC: null, tOutC: tOut, flatProfile: { wallConstruction: "insulated", isTopFloor: false } });
    assert.equal(tSurf, tSurfFallback, "Calm steady-state wall surface temp must match ISO 13788 fRsi");

    const simLow = simulateFlowTemperature({ currentFlowC: 60, simFlowC: 32, roomTempC: 20 });
    assert.ok(simLow.estReturnC > 20, `Return water temp (${simLow.estReturnC}°C) must never drop below room temp 20°C`);
  });

  it("sums sunlit corner facades, enforces exact CIBSE TM59 +21.8°C ceiling + 26°C night cap, and makes What-If 0°C no-op strictly neutral", () => {
    // London summer afternoon (15:00 UTC -> sun in SW azimuth ~235°)
    const sunArgs = { latitude: 51.5, longitude: -0.1, utcMs: Date.UTC(2026, 5, 21, 15, 0, 0), dni: 650, dhi: 100, ghi: 480 };
    const singleWest = computeMultiFacadeVerticalIrradiance({ ...sunArgs, walls: [{ bearing: 270, weight: 1.0 }] });
    const cornerSW = computeMultiFacadeVerticalIrradiance({ ...sunArgs, walls: [{ bearing: 180, weight: 0.9 }, { bearing: 270, weight: 1.0 }] });
    assert.ok(cornerSW > singleWest * 1.25, `Corner SW facades (${cornerSW}) should exceed single W (${singleWest}) at SW afternoon sun`);

    // CIBSE TM59 at T_rm = 18°C => T_max = 0.33*18 + 21.8 = 27.7°C (not 30.7°C!)
    const dayHot = computeOverheatingAdvisor({ indoorC: 27.9, outdoorC: 27.5, runningMeanOutdoorC: 18, localHour: 15 });
    assert.equal(dayHot.level, "overheating");
    assert.ok(dayHot.advice.includes("27.7°C"));

    // Overnight bedroom limit caps at 26.0°C even when daytime adaptive ceiling is 27.7°C
    const nightHot = computeOverheatingAdvisor({ indoorC: 26.2, outdoorC: 25.5, runningMeanOutdoorC: 18, localHour: 23 });
    assert.equal(nightHot.level, "overheating");
    assert.ok(nightHot.advice.includes("26.0°C"));

    // What-If Replay 0°C no-op with passive Away cooling must yield 0.00 delta (no phantom savings!)
    const t0 = Date.now() - 24 * 3600000;
    const readings = Array.from({ length: 24 }, (_, i) => ({
      ts: t0 + i * 3600000,
      indoor_c: i < 12 ? 18.0 : 20.0,
      target_c: i < 12 ? 16.0 : 20.0,
      outdoor_c: 6.0,
      presence_home: i < 12 ? 0 : 1,
      heating_inferred: i < 12 ? 0 : 1,
    }));
    const noop = computeWhatIfReplay({
      readings,
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { awayC: 16.0, currencySymbol: "€", unitRatePence: 6.24 },
      deltaTargetC: 0,
      simFlowTempC: 55,
      awaySetbackC: 16.0,
    });
    assert.equal(noop.currency, "€");
    assert.equal(noop.deltaMonthlyGbp, 0);
  });
});
