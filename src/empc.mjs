/**
 * Unbound Heat v3.0.0 (Pillar 2): 12–24h Receding-Horizon Economic MPC (eMPC)
 *
 * Replaces stacked heuristic overrides (Pre-Heat, Optimal Stop, Solar Trim, Grid Shift, Coast-In)
 * with a unified convex optimal control solver over our 2R2C Grey-Box state-space model:
 *
 *   min_{u in [0,1]^H} sum_{k=0}^{H-1} [
 *     ((price_k + lambda_co2 * carbon_k) / eff_k) * P_max * u_k * dt
 *     + lambda_low  * max(0, T_min_k - T_i_{k+1})^2
 *     + lambda_high * max(0, T_i_{k+1} - T_max_k)^2
 *     + lambda_sw   * (u_k - u_{k-1})^2
 *   ]
 *
 * Key Properties:
 *  - Precomputes exact closed-form 2R2C step matrices (Phi_k, g_base_k, b_heat_k) once per solve.
 *  - Exact analytical adjoint backpropagation computes exact dJ/du in O(H) time (< 1-3 ms for 96 steps!).
 *  - Supports 3 plain-English presets: "eco" (±0.6°C), "balanced" (±0.2°C), "comfort" (0.0°C dip floor).
 *  - Multi-zone minChKw load batching synchronizes small TRV calls to avoid boiler short-cycling.
 *  - Runs safely in "empc_shadow" by default with counterfactual cost/comfort scoring and automatic
 *    fail-safe fallback to "priority_rules" if EKF innovation residuals spike or solver fails.
 */

import { discretize2R2CExact, createEkfState, sanitizeEkfParams } from "./ekf-2r2c.mjs";
import {
  computeBoilerCondensingEfficiency,
  computeHeatPumpCop,
  resolveBoilerSpecs,
  deriveRadiatorRatedKwAtDt50,
} from "./energy.mjs";
import { computeWindHeatLossMultiplier } from "./weather.mjs";
import { normalizeSetpointStepC, normalizeControlStyle } from "./thermostat-utils.mjs";

const STEP_MIN = 15;
const STEP_HR = STEP_MIN / 60;

export const EMPC_PRESETS = {
  eco: {
    label: "Eco Saver",
    description: "Allows up to 0.6°C dip/coast below target to cut gas/electricity use and coast early into setbacks.",
    lowerTolC: 0.6,
    upperTolC: 1.4,
    comfortLowWeight: 22,
    comfortHighWeight: 12,
    switchWeight: 1.5,
  },
  balanced: {
    label: "Balanced",
    description: "Keeps temperature within 0.2°C of schedule while smoothing burner cycles and trimming overshoot.",
    lowerTolC: 0.2,
    upperTolC: 1.0,
    comfortLowWeight: 80,
    comfortHighWeight: 18,
    switchWeight: 2.0,
  },
  comfort: {
    label: "Comfort First",
    description: "Strict 0.0°C dip floor — pre-heats earlier and holds tightly at or slightly above your schedule target.",
    lowerTolC: 0.0,
    upperTolC: 0.8,
    comfortLowWeight: 180,
    comfortHighWeight: 25,
    switchWeight: 2.2,
  },
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function roundToStep(c, stepC = 0.5) {
  const step = normalizeSetpointStepC(stepC);
  return Number((Math.round(c / step) * step).toFixed(2));
}

export function floorToStep(c, stepC = 0.5) {
  const step = normalizeSetpointStepC(stepC);
  return Number((Math.floor(c / step + 1e-9) * step).toFixed(2));
}

export function ceilToStep(c, stepC = 0.5) {
  const step = normalizeSetpointStepC(stepC);
  return Number((Math.ceil(c / step - 1e-9) * step).toFixed(2));
}

export function roundStepWithHysteresis(c, prevTargetC = null, band = 0.10, stepC = 0.5) {
  const step = normalizeSetpointStepC(stepC);
  if (prevTargetC != null && Number.isFinite(Number(prevTargetC))) {
    const prev = roundToStep(Number(prevTargetC), step);
    const effBand = Math.min(Math.max(0, Number(band) || 0), step * 0.4);
    if (Math.abs(c - prev) <= (step / 2) + effBand) {
      return prev;
    }
  }
  return roundToStep(c, step);
}

function roundTo(v, d = 2) {
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

/**
 * Check whether eMPC should automatically fall back to deterministic priority_rules.
 */
export function shouldFallbackToPriorityRules({
  ekfState = null,
  mState = null,
  now = Date.now(),
  maxAbsZ = 4.0,
  maxStaleMs = 30 * 60 * 1000,
} = {}) {
  if (!ekfState || !Number.isFinite(ekfState.tAir) || !Number.isFinite(ekfState.tEnv)) {
    return { fallback: true, reason: "EKF state unavailable" };
  }
  if (mState) {
    if (mState.available === false) {
      return { fallback: true, reason: "Thermostat unavailable" };
    }
    if (
      mState.stale ||
      (Number.isFinite(mState.lastTempReportAt) && Number.isFinite(now) && (now - mState.lastTempReportAt) > maxStaleMs)
    ) {
      return { fallback: true, reason: "Thermostat telemetry stale" };
    }
    if ("temperatureC" in mState && !Number.isFinite(mState.temperatureC)) {
      return { fallback: true, reason: "Thermostat temperature unavailable" };
    }
  }
  const obsTs = Number.isFinite(ekfState.lastObsTs) && Number.isFinite(ekfState.ts)
    ? Math.min(ekfState.lastObsTs, ekfState.ts)
    : (ekfState.lastObsTs ?? ekfState.ts);
  if (Number.isFinite(obsTs) && Number.isFinite(now) && (now - obsTs) > maxStaleMs) {
    return { fallback: true, reason: `EKF state stale (${Math.round((now - obsTs) / 60000)}m old)` };
  }
  const z = Number(ekfState.lastInnovationZ ?? 0);
  if (!Number.isFinite(z) || Math.abs(z) >= maxAbsZ) {
    return { fallback: true, reason: `EKF innovation anomaly (|z|=${Math.abs(z).toFixed(1)} >= ${maxAbsZ})` };
  }
  if (mState && Number.isFinite(mState.temperatureC)) {
    const p00 = Number(ekfState.P?.[0]?.[0]);
    const priorVar = Math.max(0.01, Number.isFinite(p00) ? p00 : 0.16) + 0.0225;
    const zPrior = (Number(mState.temperatureC) - Number(ekfState.tAir)) / Math.sqrt(priorVar);
    if (!Number.isFinite(zPrior) || Math.abs(zPrior) >= maxAbsZ) {
      return { fallback: true, reason: `EKF prior innovation anomaly (|z|=${Math.abs(zPrior).toFixed(1)} >= ${maxAbsZ})` };
    }
  }
  return { fallback: false, reason: null };
}

/**
 * Zero-allocation inner-loop fuel consumption (kWh) and exact derivative d(fuel)/du
 * using load-dependent condensing / short-cycling efficiency curves.
 */
function stepFuelKwh(u, m, pMaxNetKw) {
  const uk = u > 0 ? u : 0;
  const baseScale = pMaxNetKw * STEP_HR;
  const mode = m.effCurveMode;
  if (mode === "modulating") {
    const eff = m.effLow + (m.effFull - m.effLow) * uk;
    return (baseScale * uk) / (eff > 0.5 ? eff : 0.5);
  }
  if (mode === "relay_tpi") {
    const kKnee = m.effKnee || 0.2;
    const s = uk / (uk + kKnee);
    const eff = m.effLow + (m.effFull - m.effLow) * s;
    return (baseScale * uk) / (eff > 0.5 ? eff : 0.5);
  }
  return (baseScale * uk) / (m.eff > 0.5 ? m.eff : 0.5);
}

function stepFuelDerivDU(u, m, pMaxNetKw) {
  const uk = u > 0 ? u : 0;
  const baseScale = pMaxNetKw * STEP_HR;
  const mode = m.effCurveMode;
  if (mode === "modulating") {
    const eff = m.effLow + (m.effFull - m.effLow) * uk;
    const e = eff > 0.5 ? eff : 0.5;
    return (baseScale * m.effLow) / (e * e);
  }
  if (mode === "relay_tpi") {
    const kKnee = m.effKnee || 0.2;
    const denom = uk + kKnee;
    const s = uk / denom;
    const dsDU = kKnee / (denom * denom);
    const eff = m.effLow + (m.effFull - m.effLow) * s;
    const e = eff > 0.5 ? eff : 0.5;
    const dEffDU = (m.effFull - m.effLow) * dsDU;
    return (baseScale * (e - uk * dEffDU)) / (e * e);
  }
  return baseScale / (m.eff > 0.5 ? m.eff : 0.5);
}

/**
 * Compute 15-min step fuel consumption (kWh) and exact analytical derivative d(fuel)/du
 * using load-dependent condensing / short-cycling efficiency curves.
 */
export function computeStepFuelAndDeriv(u, m, pMaxNetKw) {
  const uk = Math.max(0, Number(u) || 0);
  const fuelKwh = stepFuelKwh(uk, m, pMaxNetKw);
  const dFuelDU = stepFuelDerivDU(uk, m, pMaxNetKw);
  const eff = uk > 0 ? (pMaxNetKw * STEP_HR * uk) / Math.max(1e-12, fuelKwh) : (m.effLow ?? m.eff ?? 1.0);
  return { fuelKwh, dFuelDU, eff };
}

/**
 * Build precomputed 2R2C affine transition coefficients for each 15-minute horizon step:
 *   x_{k+1} = Phi_k * x_k + g0_k + b_u_k * u_k
 */
function buildLinearHorizonModel(params, steps, {
  flatProfile = {},
  energyCfg = {},
  pMaxNetKw,
  effControlType = null,
  minFlowC = null,
  maxFlowC = null,
}) {
  const specs = resolveBoilerSpecs(energyCfg);
  const refFlowC = Number(flatProfile?.boilerFlowTempC ?? 58);
  const ctrlType = effControlType || specs.controlType;
  const lowFlow = Number.isFinite(Number(minFlowC)) ? Number(minFlowC) : refFlowC;
  const highFlow = Number.isFinite(Number(maxFlowC)) ? Number(maxFlowC) : refFlowC;
  const isHeatPump = specs.heatingSource === "heat_pump";
  const isElec = specs.heatingSource === "electric_direct";
  const isGas = !isHeatPump && !isElec;

  // Precompute boiler efficiency curve endpoints once per horizon
  let effCurveMode = "const";
  let gasEffLow = 0.9;
  let gasEffFull = 0.9;
  let gasEffKnee = 0.2;
  if (isGas) {
    if (ctrlType === "modulating") {
      effCurveMode = "modulating";
      gasEffFull = computeBoilerCondensingEfficiency(highFlow, {
        controlType: "modulating",
        regime: "nominal",
        loadRatio: 1.0,
      }) / 100;
      const rawLow = computeBoilerCondensingEfficiency(lowFlow, {
        controlType: "modulating",
        regime: "tpi_maintenance",
        loadRatio: 0.25,
      }) / 100;
      gasEffLow = Math.max(gasEffFull, rawLow);
    } else {
      effCurveMode = "relay_tpi";
      gasEffFull = computeBoilerCondensingEfficiency(refFlowC, {
        controlType: "relay_tpi",
        regime: "nominal",
        loadRatio: 1.0,
      }) / 100;
      const rawLow = computeBoilerCondensingEfficiency(refFlowC, {
        controlType: "relay_tpi",
        regime: "tpi_maintenance",
        loadRatio: 0.2,
      }) / 100;
      gasEffLow = Math.min(gasEffFull, Math.max(0.75, rawLow));
      const uMinMod = clamp(specs.minChKw / Math.max(1.5, pMaxNetKw), 0.2, 0.85);
      gasEffKnee = 0.35 * uMinMod;
    }
  }

  return steps.map((s) => {
    const outC = Number.isFinite(s.outdoorC) ? s.outdoorC : 7.0;
    const solarWm2 = Math.max(0, Number(s.solarWm2 || 0));
    const windMult = Number.isFinite(s.windMult)
      ? s.windMult
      : computeWindHeatLossMultiplier(Number(s.windKmh || 0), s.windDir ?? null, {
          ...flatProfile,
          windLossSensitivity: params.kWind,
        }).windHeatLossMultiplier;

    const stepQIntKw = s.qIntKw != null && Number.isFinite(Number(s.qIntKw)) ? Number(s.qIntKw) : null;
    const zeroHeat = discretize2R2CExact(params, { dtHours: STEP_HR, outdoorC: outC, pHeatNetKw: 0, solarWm2, windMult, qIntKw: stepQIntKw });
    const fullHeat = discretize2R2CExact(params, { dtHours: STEP_HR, outdoorC: outC, pHeatNetKw: pMaxNetKw, solarWm2, windMult, qIntKw: stepQIntKw });

    const bU0 = fullHeat.g[0] - zeroHeat.g[0];
    const bU1 = fullHeat.g[1] - zeroHeat.g[1];

    const eff = isHeatPump
      ? computeHeatPumpCop(outC, refFlowC)
      : isElec
        ? 1.0
        : gasEffFull;

    // Effective unit price (pence/kWh fuel) + optional carbon shadow cost for electric/heat-pump only
    // Supports genuine negative Octopus Agile plunge rates down to -40.0p/kWh on electric/heat-pump homes
    const hasRawRate = s.unitRatePence !== null && s.unitRatePence !== undefined && s.unitRatePence !== "";
    const rawRate = hasRawRate ? Number(s.unitRatePence) : NaN;
    const fallbackRate = Number.isFinite(Number(energyCfg?.unitRatePence)) ? Number(energyCfg.unitRatePence) : 6.24;
    const minRateP = isGas ? 0.5 : -40.0;
    const unitPence = Math.max(minRateP, Number.isFinite(rawRate) ? rawRate : fallbackRate);
    const gco2 = Number.isFinite(Number(s.gridGco2)) ? Math.max(0, Number(s.gridGco2)) : 0;
    const rawTarget = Number(s.targetC);
    const safeTargetC = Number.isFinite(rawTarget) ? clamp(rawTarget, 5, 28) : 20.0;
    const rawMaxU = s.maxU == null ? 1.0 : Number(s.maxU);
    const maxU = Number.isFinite(rawMaxU) ? clamp(rawMaxU, 0, 1) : 1.0;

    return {
      ts: s.ts,
      targetC: safeTargetC,
      maxU,
      noPreheat: Boolean(s.noPreheat),
      outdoorC: outC,
      solarWm2,
      windMult,
      phi: zeroHeat.phi,
      g0: zeroHeat.g,
      bU: [bU0, bU1],
      eff: Math.max(0.5, eff),
      effCurveMode,
      effLow: gasEffLow,
      effFull: gasEffFull,
      effKnee: gasEffKnee,
      unitPence,
      gco2: isGas ? 0 : gco2, // Never carbon-shift a gas boiler on electricity grid carbon!
      isAway: Boolean(s.isAway),
    };
  });
}

/**
 * Precompute heating-only transition-envelope comfort bounds [tMin, tMax] per step.
 * In a heating-only system (no AC), a lower setback (e.g. 17.5°C) is a minimum floor,
 * never a cooling target to starve the preceding evening or penalize morning pre-heat:
 * tMax allows passive cooldown from earlier higher blocks (up to 12h back), active
 * pre-heat ramps into upcoming higher blocks (up to 3h ahead), and warm initial air x0[0].
 * For strict-hold override steps (`noPreheat: true`, e.g. timed Eco), passive cooldown
 * along the zero-heat trajectory xFreeAir remains penalty-free while active pre-heating
 * above targetC prior to mode expiry is strictly penalized.
 * Independent of u -> preserves strict convexity and exact analytical adjoint gradients.
 */
function attachComfortBounds(model, x0, presetCfg) {
  const H = model.length;
  const xFreeAir = new Float64Array(H + 1);
  xFreeAir[0] = Number.isFinite(x0[0]) ? x0[0] : 20.0;
  let fEnv = Number.isFinite(x0[1]) ? x0[1] : xFreeAir[0];
  for (let k = 0; k < H; k++) {
    const m = model[k];
    const nextAir = m.phi[0][0] * xFreeAir[k] + m.phi[0][1] * fEnv + m.g0[0];
    fEnv = m.phi[1][0] * xFreeAir[k] + m.phi[1][1] * fEnv + m.g0[1];
    xFreeAir[k + 1] = nextAir;
  }
  const hasNegativeRates = model.some((m) => m.unitPence < 0);
  const strictHighWeight = Math.max(400, presetCfg.comfortLowWeight * 5);
  const normalHighWeight = hasNegativeRates
    ? Math.max(presetCfg.comfortHighWeight, 250)
    : presetCfg.comfortHighWeight;
  for (let k = 0; k < H; k++) {
    model[k].tMin = model[k].targetC - presetCfg.lowerTolC;
    if (model[k].noPreheat) {
      model[k].tMax = Math.max(model[k].targetC + 0.15, xFreeAir[k + 1]);
      model[k].highWeight = strictHighWeight;
      continue;
    }
    let upperTarget = model[k].targetC;
    const backStart = Math.max(0, k - 48);
    const fwdEnd = Math.min(H - 1, k + 12);
    for (let j = backStart; j <= fwdEnd; j++) {
      if (model[j].targetC > upperTarget) upperTarget = model[j].targetC;
    }
    // Allow passive zero-heat cooldown from warm initial x0 without penalty while preventing
    // closed-loop receding-horizon tMax ratcheting above schedule target + upperTolC!
    model[k].tMax = Math.max(upperTarget + presetCfg.upperTolC, xFreeAir[k + 1] + 0.05);
    model[k].highWeight = normalHighWeight;
  }
}

/**
 * Zero-allocation inner-loop forward simulator writing xAir[0..H] and xEnv[0..H] into preallocated buffers.
 */
function simulateControlSequenceInto(model, x0, u, xAir, xEnv, { presetCfg, carbonWeight, pMaxNetKw, prevU0 = 0 }) {
  const H = model.length;
  xAir[0] = x0[0];
  xEnv[0] = x0[1];

  let energyCostP = 0;
  let comfortPenalty = 0;
  let switchPenalty = 0;
  let comfortErrSqSum = 0;
  let fuelKwh = 0;

  for (let k = 0; k < H; k++) {
    const m = model[k];
    const uk = u[k];
    const nextAir = m.phi[0][0] * xAir[k] + m.phi[0][1] * xEnv[k] + m.g0[0] + m.bU[0] * uk;
    const nextEnv = m.phi[1][0] * xAir[k] + m.phi[1][1] * xEnv[k] + m.g0[1] + m.bU[1] * uk;
    xAir[k + 1] = nextAir;
    xEnv[k + 1] = nextEnv;

    const fuel = stepFuelKwh(uk, m, pMaxNetKw);
    fuelKwh += fuel;
    // Carbon shadow price: 0.04p per gCO2/kWh at carbonWeight=1 (~10p/kWh penalty at 250 gCO2)
    const effUnitPence = m.unitPence + carbonWeight * 0.04 * m.gco2;
    energyCostP += fuel * effUnitPence;

    const tMin = m.tMin ?? (m.targetC - presetCfg.lowerTolC);
    const tMax = m.tMax ?? (m.targetC + presetCfg.upperTolC);
    if (nextAir < tMin) {
      const def = tMin - nextAir;
      comfortPenalty += presetCfg.comfortLowWeight * def * def;
    } else if (nextAir > tMax) {
      const exc = nextAir - tMax;
      const highW = m.highWeight ?? presetCfg.comfortHighWeight;
      comfortPenalty += highW * exc * exc;
    }
    if (nextAir < m.targetC) {
      const rawDef = m.targetC - nextAir;
      comfortErrSqSum += rawDef * rawDef;
    }

    const du = uk - (k === 0 ? prevU0 : u[k - 1]);
    switchPenalty += presetCfg.switchWeight * du * du;
  }

  return {
    xAir,
    xEnv,
    totalObj: energyCostP + comfortPenalty + switchPenalty,
    energyCostP,
    comfortPenalty,
    switchPenalty,
    comfortRmseC: H > 0 ? Math.sqrt(comfortErrSqSum / H) : 0,
    fuelKwh,
  };
}

/**
 * Forward simulate a control sequence u[0..H-1] over the precomputed linear 2R2C model.
 */
function simulateControlSequence(model, x0, u, opts) {
  const H = model.length;
  const xAir = new Float64Array(H + 1);
  const xEnv = new Float64Array(H + 1);
  return simulateControlSequenceInto(model, x0, u, xAir, xEnv, opts);
}

/**
 * Fast O(H) causal-rewind 2R2C deadbeat warm-start:
 * Computes exact per-step duty to hit tMin with zero overshoot; whenever an upward transition
 * requires u > 1.0, adds the exact decay-adjusted deficit to the nearest preceding slot with
 * headroom (up to 6h back) and rewinds cleanly. Bounded by maxRewinds = H * 4.
 */
function buildDeadbeatWarmStart(model, x0) {
  const H = model.length;
  const u = new Float64Array(H);
  const xAir = new Float64Array(H + 1);
  const xEnv = new Float64Array(H + 1);
  const locked = new Uint8Array(H);
  xAir[0] = x0[0];
  xEnv[0] = x0[1];

  const maxRewinds = H * 4;
  let k = 0;
  let rewinds = 0;
  while (k < H) {
    const m = model[k];
    const freeAir = m.phi[0][0] * xAir[k] + m.phi[0][1] * xEnv[k] + m.g0[0];
    const b0 = m.bU[0];
    const maxU = m.maxU ?? 1.0;
    if (!locked[k]) {
      if (b0 <= 1e-4 || maxU <= 1e-4) {
        u[k] = 0;
      } else {
        const neededU = (m.tMin - freeAir) / b0;
        if (neededU > maxU + 1e-3 && rewinds < maxRewinds) {
          let j = k - 1;
          let decay = 1.0;
          const minJ = Math.max(0, k - 24);
          while (j >= minJ) {
            const mjMaxU = model[j].maxU ?? 1.0;
            if (model[j].noPreheat || mjMaxU <= 1e-4) {
              j = -1;
              break;
            }
            if (u[j] < mjMaxU - 1e-4) break;
            decay *= Math.max(0.5, model[j + 1].phi[0][0]);
            j--;
          }
          if (j >= minJ) {
            const mjMaxU = model[j].maxU ?? 1.0;
            decay *= Math.max(0.5, model[j + 1].phi[0][0]);
            const defC = (neededU - maxU) * b0;
            const bJ = Math.max(1e-4, model[j].bU[0]);
            const addU = Math.min(mjMaxU - u[j], defC / (bJ * decay));
            if (addU > 1e-4) {
              u[j] = clamp(u[j] + addU, 0, mjMaxU);
              locked[j] = 1;
              rewinds++;
              k = j;
              continue;
            }
          }
          u[k] = maxU;
        } else {
          u[k] = clamp(neededU, 0, maxU);
        }
      }
    }
    xAir[k + 1] = freeAir + b0 * u[k];
    xEnv[k + 1] = m.phi[1][0] * xAir[k] + m.phi[1][1] * xEnv[k] + m.g0[1] + m.bU[1] * u[k];
    k++;
  }
  return u;
}

/**
 * Exact O(H) analytical adjoint backward pass computing dJ/du_k and free-variable max|grad|.
 */
function computeAdjointGradient(model, simRes, u, grad, { presetCfg, carbonWeight, pMaxNetKw, prevU0 = 0 }) {
  const H = model.length;
  let lam0 = 0;
  let lam1 = 0;
  let maxFreeGrad = 0;
  for (let k = H - 1; k >= 0; k--) {
    const m = model[k];
    const tAirNext = simRes.xAir[k + 1];
    const tMin = m.tMin ?? (m.targetC - presetCfg.lowerTolC);
    const tMax = m.tMax ?? (m.targetC + presetCfg.upperTolC);

    let dComfortDAir = 0;
    if (tAirNext < tMin) {
      dComfortDAir = -2 * presetCfg.comfortLowWeight * (tMin - tAirNext);
    } else if (tAirNext > tMax) {
      const highW = m.highWeight ?? presetCfg.comfortHighWeight;
      dComfortDAir = 2 * highW * (tAirNext - tMax);
    }

    const adj0 = lam0 + dComfortDAir;
    const adj1 = lam1;

    const effUnitPence = m.unitPence + carbonWeight * 0.04 * m.gco2;
    const dCostDU = stepFuelDerivDU(u[k], m, pMaxNetKw) * effUnitPence;

    const duLeft = u[k] - (k === 0 ? prevU0 : u[k - 1]);
    const duRight = k + 1 < H ? (u[k + 1] - u[k]) : 0;
    const dSwDU = 2 * presetCfg.switchWeight * (duLeft - duRight);

    const gk = dCostDU + dSwDU + adj0 * m.bU[0] + adj1 * m.bU[1];
    grad[k] = Number.isFinite(gk) ? gk : 0;
    const maxU = m.maxU ?? 1.0;
    const blockedLow = u[k] <= 1e-6 && grad[k] > 0;
    const blockedHigh = u[k] >= maxU - 1e-6 && grad[k] < 0;
    if (!blockedLow && !blockedHigh) {
      const ag = Math.abs(grad[k]);
      if (ag > maxFreeGrad) maxFreeGrad = ag;
    }

    lam0 = m.phi[0][0] * adj0 + m.phi[1][0] * adj1;
    lam1 = m.phi[0][1] * adj0 + m.phi[1][1] * adj1;
  }
  return maxFreeGrad;
}

/**
 * Simulate a simple reactive thermostat baseline ("priority_rules" counterfactual) over the exact same horizon
 * so Shadow Mode can compute honest counterfactual savings & comfort comparison.
 */
function simulateReactiveBaseline(model, x0, { presetCfg, carbonWeight, pMaxNetKw, prevU0 = 0 }) {
  const H = model.length;
  const uBase = new Float64Array(H);
  let tAir = x0[0];
  let tEnv = x0[1];

  for (let k = 0; k < H; k++) {
    const m = model[k];
    const maxU = m.maxU ?? 1.0;
    const gap = m.targetC - tAir;
    // Proportional TPI-like reactive rule + 45-min naive lookahead pre-heat on upward jumps
    let lookaheadBoost = 0;
    if (!m.noPreheat && maxU > 0 && k + 3 < H && model[k + 3].targetC > m.targetC + 0.8 && tAir < model[k + 3].targetC - 0.5) {
      lookaheadBoost = 0.7;
    }
    const uk = clamp(gap > -0.15 ? (gap + 0.25) / 1.15 : 0, 0, maxU);
    const uEff = clamp(Math.max(uk, lookaheadBoost), 0, maxU);
    uBase[k] = uEff;
    const nextAir = m.phi[0][0] * tAir + m.phi[0][1] * tEnv + m.g0[0] + m.bU[0] * uEff;
    const nextEnv = m.phi[1][0] * tAir + m.phi[1][1] * tEnv + m.g0[1] + m.bU[1] * uEff;
    tAir = nextAir;
    tEnv = nextEnv;
  }

  const sim = simulateControlSequence(model, x0, uBase, { presetCfg, carbonWeight, pMaxNetKw, prevU0 });
  return { ...sim, u: uBase };
}

/**
 * Resolve effective boiler capacity, modulation mode, and precomputed linear 2R2C horizon model.
 * Shared by both solveRecedingHorizonEmpc and evaluateEmpcObjectiveAndGradient.
 */
function prepareEmpcProblem({
  ekfState,
  horizonSteps = [],
  preset = "balanced",
  carbonWeight = 0.15,
  flatProfile = {},
  energyCfg = {},
  boilerBusCfg = null,
  boilerBusHealthy = false,
}) {
  const params = sanitizeEkfParams(ekfState.params || {});
  const specs = resolveBoilerSpecs(energyCfg);
  const flowC = Number(flatProfile?.boilerFlowTempC ?? 58);
  const isBusModulating = Boolean(boilerBusCfg?.enabled && boilerBusCfg?.autoModulateFlow && boilerBusHealthy);
  const effControlType = isBusModulating ? "modulating" : specs.controlType;
  const minFlowC = isBusModulating ? Math.max(30, Math.min(55, Number(boilerBusCfg?.minFlowC ?? 38))) : flowC;
  const maxFlowC = isBusModulating ? clamp(Number(boilerBusCfg?.maxFlowC ?? 68), minFlowC, 80) : flowC;

  const nomEff = specs.heatingSource === "gas_boiler"
    ? computeBoilerCondensingEfficiency(flowC, { controlType: effControlType }) / 100
    : 1.0;
  let pMaxNetKw = Math.min(specs.maxChKw, Math.max(1.5, specs.warmupGasKw * nomEff));
  if (isBusModulating && specs.heatingSource === "gas_boiler" && Math.abs(maxFlowC - flowC) > 0.5) {
    const qRad50 = deriveRadiatorRatedKwAtDt50({ flatProfile, energyCfg });
    const dt1 = Math.max(2, maxFlowC - 20);
    const dt2 = Math.max(1, Math.min(dt1 - 0.5, maxFlowC - 11 - 20));
    const lmtdMax = Math.abs(dt1 - dt2) < 0.01 ? dt1 : (dt1 - dt2) / Math.log(dt1 / dt2);
    const scaledMaxKw = qRad50 * Math.pow(lmtdMax / 50, 1.3);
    if (maxFlowC > flowC) {
      pMaxNetKw = Math.min(specs.maxChKw, Math.max(pMaxNetKw, scaledMaxKw));
    } else {
      pMaxNetKw = Math.max(1.2, Math.min(pMaxNetKw, scaledMaxKw));
    }
  }

  const presetKey = EMPC_PRESETS[preset] ? preset : "balanced";
  const presetCfg = EMPC_PRESETS[presetKey];
  const cWeight = clamp(Number(carbonWeight ?? 0.15), 0, 1);

  const model = buildLinearHorizonModel(params, horizonSteps, {
    flatProfile,
    energyCfg,
    pMaxNetKw,
    effControlType,
    minFlowC,
    maxFlowC,
  });
  const x0 = [Number(ekfState.tAir), Number(ekfState.tEnv)];
  attachComfortBounds(model, x0, presetCfg);

  return { presetKey, presetCfg, cWeight, effControlType, pMaxNetKw, model, x0 };
}

/**
 * Pure read-only evaluator of the live eMPC objective and exact O(H) analytical adjoint gradient
 * for any candidate control sequence u[0..H-1]. Used for finite-difference verification and auditing.
 */
export function evaluateEmpcObjectiveAndGradient({
  ekfState,
  horizonSteps = [],
  u = [],
  preset = "balanced",
  carbonWeight = 0.15,
  flatProfile = {},
  energyCfg = {},
  boilerBusCfg = null,
  boilerBusHealthy = false,
  prevU0 = 0,
} = {}) {
  const { presetCfg, cWeight, effControlType, pMaxNetKw, model, x0 } = prepareEmpcProblem({
    ekfState,
    horizonSteps,
    preset,
    carbonWeight,
    flatProfile,
    energyCfg,
    boilerBusCfg,
    boilerBusHealthy,
  });
  const H = model.length;
  const uVec = new Float64Array(H);
  for (let k = 0; k < H; k++) {
    uVec[k] = clamp(Number(u[k] ?? 0), 0, model[k].maxU ?? 1.0);
  }
  const simOpts = { presetCfg, carbonWeight: cWeight, pMaxNetKw, prevU0 };
  const sim = simulateControlSequence(model, x0, uVec, simOpts);
  const grad = new Float64Array(H);
  const maxFreeGrad = computeAdjointGradient(model, sim, uVec, grad, simOpts);
  return {
    ...sim,
    grad,
    maxFreeGrad,
    effControlType,
    pMaxNetKw,
  };
}

/**
 * Solve the 12–24h Receding-Horizon eMPC via Barzilai-Borwein Spectral Projected Gradient (SPG)
 * with exact O(H) analytical adjoint backpropagation and non-monotone Armijo line search.
 */
export function solveRecedingHorizonEmpc({
  ekfState,
  mState = null,
  horizonSteps = [],
  preset = "balanced",
  carbonWeight = 0.15,
  flatProfile = {},
  energyCfg = {},
  boilerBusCfg = null,
  boilerBusHealthy = false,
  prevU0 = 0,
  prevTargetC = null,
  prevCoastActive = false,
  prevScheduleTargetC = null,
  frostMinC = 8.0,
  iterations = 180,
} = {}) {
  const tStart = performance.now();
  const refNow = Number.isFinite(horizonSteps?.[0]?.ts) ? horizonSteps[0].ts : Date.now();
  const guard = shouldFallbackToPriorityRules({ ekfState, mState, now: refNow });
  if (guard.fallback || !Array.isArray(horizonSteps) || horizonSteps.length < 4) {
    return {
      ok: false,
      fallback: true,
      reason: guard.reason || "Insufficient horizon steps",
      solveMs: Number((performance.now() - tStart).toFixed(2)),
    };
  }

  const { presetKey, presetCfg, cWeight, effControlType, pMaxNetKw, model, x0 } = prepareEmpcProblem({
    ekfState,
    horizonSteps,
    preset,
    carbonWeight,
    flatProfile,
    energyCfg,
    boilerBusCfg,
    boilerBusHealthy,
  });
  const H = model.length;

  const simOpts = { presetCfg, carbonWeight: cWeight, pMaxNetKw, prevU0 };

  // Warm-start from the lowest-objective candidate among:
  //   1) Reactive baseline (preserved untouched for honest counterfactual savings & strict bestSim <= baseline)
  //   2) 2-pass smoothed baseline (damps 15-min high-kW chattering)
  //   3) Causal-rewind 2R2C deadbeat trajectory (eliminates morning ramp lag & post-ramp overshoot)
  const baseline = simulateReactiveBaseline(model, x0, simOpts);
  const curXAir = Float64Array.from(baseline.xAir);
  const curXEnv = Float64Array.from(baseline.xEnv);
  const trialXAir = new Float64Array(H + 1);
  const trialXEnv = new Float64Array(H + 1);
  const bestXAir = Float64Array.from(baseline.xAir);
  const bestXEnv = Float64Array.from(baseline.xEnv);

  let u = Float64Array.from(baseline.u);
  let curSim = { ...baseline, xAir: curXAir, xEnv: curXEnv };
  if (H >= 3) {
    let sPrev = Float64Array.from(baseline.u);
    let sNext = new Float64Array(H);
    for (let pass = 0; pass < 2; pass++) {
      sNext[0] = clamp(0.75 * sPrev[0] + 0.25 * sPrev[1], 0, model[0].maxU ?? 1.0);
      for (let k = 1; k < H - 1; k++) {
        sNext[k] = clamp(0.25 * sPrev[k - 1] + 0.5 * sPrev[k] + 0.25 * sPrev[k + 1], 0, model[k].maxU ?? 1.0);
      }
      sNext[H - 1] = clamp(0.25 * sPrev[H - 2] + 0.75 * sPrev[H - 1], 0, model[H - 1].maxU ?? 1.0);
      const tmp = sPrev;
      sPrev = sNext;
      sNext = tmp;
    }
    const smoothSim = simulateControlSequenceInto(model, x0, sPrev, trialXAir, trialXEnv, simOpts);
    if (Number.isFinite(smoothSim.totalObj) && smoothSim.totalObj < curSim.totalObj) {
      u = sPrev;
      curXAir.set(trialXAir);
      curXEnv.set(trialXEnv);
      curSim = { ...smoothSim, xAir: curXAir, xEnv: curXEnv };
    }
  }
  const deadbeatU = buildDeadbeatWarmStart(model, x0);
  const deadbeatSim = simulateControlSequenceInto(model, x0, deadbeatU, trialXAir, trialXEnv, simOpts);
  if (Number.isFinite(deadbeatSim.totalObj) && deadbeatSim.totalObj < curSim.totalObj) {
    u = deadbeatU;
    curXAir.set(trialXAir);
    curXEnv.set(trialXEnv);
    curSim = { ...deadbeatSim, xAir: curXAir, xEnv: curXEnv };
  }

  const prevU = new Float64Array(H);
  const uTrial = new Float64Array(H);
  const projDir = new Float64Array(H);
  const grad = new Float64Array(H);
  const prevGrad = new Float64Array(H);

  const bestU = Float64Array.from(u);
  bestXAir.set(curXAir);
  bestXEnv.set(curXEnv);
  let bestSim = { ...curSim, xAir: bestXAir, xEnv: bestXEnv };
  const nIter = Math.max(15, Math.min(300, Math.round(Number(iterations) || 180)));

  let maxFreeGrad = computeAdjointGradient(model, curSim, u, grad, simOpts);
  let stepLen = maxFreeGrad > 1e-8 ? Math.min(0.2 / maxFreeGrad, 0.5) : 0.01;
  const recentObjs = [curSim.totalObj];

  for (let it = 0; it < nIter; it++) {
    if (maxFreeGrad < 1e-2) break;

    let dirDeriv = 0;
    for (let k = 0; k < H; k++) {
      const maxU = model[k].maxU ?? 1.0;
      const pk = clamp(u[k] - stepLen * grad[k], 0, maxU);
      projDir[k] = pk - u[k];
      uTrial[k] = pk;
      dirDeriv += grad[k] * projDir[k];
    }
    if (!Number.isFinite(dirDeriv) || dirDeriv >= -1e-9) break;

    // Non-monotone Armijo line search (window M = 5, Birgin-Martinez-Raydan SPG)
    let refObj = recentObjs[0];
    for (let i = 1; i < recentObjs.length; i++) {
      if (recentObjs[i] > refObj) refObj = recentObjs[i];
    }
    let lsAlpha = 1.0;
    let nextSim = simulateControlSequenceInto(model, x0, uTrial, trialXAir, trialXEnv, simOpts);
    let accepted = Number.isFinite(nextSim.totalObj) && nextSim.totalObj <= refObj + 1e-4 * dirDeriv;
    for (let ls = 0; ls < 7 && !accepted; ls++) {
      lsAlpha *= 0.4;
      for (let k = 0; k < H; k++) {
        uTrial[k] = clamp(u[k] + lsAlpha * projDir[k], 0, model[k].maxU ?? 1.0);
      }
      nextSim = simulateControlSequenceInto(model, x0, uTrial, trialXAir, trialXEnv, simOpts);
      if (Number.isFinite(nextSim.totalObj) && nextSim.totalObj <= refObj + 1e-4 * lsAlpha * dirDeriv) {
        accepted = true;
      }
    }
    if (!accepted) {
      stepLen *= 0.25;
      if (stepLen < 1e-5) break;
      continue;
    }

    prevU.set(u);
    prevGrad.set(grad);
    u.set(uTrial);
    curXAir.set(trialXAir);
    curXEnv.set(trialXEnv);
    curSim = { ...nextSim, xAir: curXAir, xEnv: curXEnv };
    if (curSim.totalObj < bestSim.totalObj) {
      bestU.set(u);
      bestXAir.set(curXAir);
      bestXEnv.set(curXEnv);
      bestSim = { ...curSim, xAir: bestXAir, xEnv: bestXEnv };
    }
    recentObjs.push(curSim.totalObj);
    if (recentObjs.length > 5) recentObjs.shift();

    maxFreeGrad = computeAdjointGradient(model, curSim, u, grad, simOpts);

    // Alternating Barzilai-Borwein (BB1 / BB2) spectral step length
    let ss = 0;
    let sy = 0;
    let yy = 0;
    for (let k = 0; k < H; k++) {
      const sk = u[k] - prevU[k];
      const yk = grad[k] - prevGrad[k];
      ss += sk * sk;
      sy += sk * yk;
      yy += yk * yk;
    }
    if (sy > 1e-12 && Number.isFinite(sy)) {
      const bb = (it % 2 === 0) ? (ss / sy) : (sy / Math.max(1e-12, yy));
      stepLen = clamp(bb, 1e-5, 2.0);
    } else {
      stepLen = maxFreeGrad > 1e-8 ? Math.min(0.1 / maxFreeGrad, 0.5) : 0.01;
    }
  }

  // Translate optimal immediate action bestU[0] into a safe, chatter-free quantized thermostat target
  const stepC = normalizeSetpointStepC(mState?.setpointStepC, 0.5);
  const controlStyle = normalizeControlStyle(mState?.controlStyle, effControlType);
  const rawDeadband = Number(mState?.deadbandC);
  const deadbandC = Number.isFinite(rawDeadband) ? clamp(rawDeadband, 0.1, 2.0) : 0.3;

  const u0 = bestU[0];
  const curTarget = model[0].targetC;
  const curTargetStep = roundToStep(curTarget, stepC);
  const tMax0 = model[0].tMax ?? (curTarget + presetCfg.upperTolC);
  const curAir = x0[0];
  const sensorAir = Number.isFinite(Number(mState?.temperatureC)) ? Number(mState.temperatureC) : curAir;
  const nextAir2 = bestSim.xAir[Math.min(2, H)];
  const plannedPeakAir = Math.max(bestSim.xAir[1], nextAir2, bestSim.xAir[Math.min(4, H)]);
  const plannedCeilingC = Math.min(
    Math.max(curTargetStep, roundToStep(tMax0, stepC)),
    Math.max(curTargetStep, roundToStep(plannedPeakAir, stepC))
  );
  const peakUpcoming = Math.max(
    curTarget,
    model[Math.min(4, H - 1)]?.targetC ?? curTarget,
    model[Math.min(8, H - 1)]?.targetC ?? curTarget
  );
  const sameBlock = prevScheduleTargetC == null || Math.abs(Number(prevScheduleTargetC) - curTarget) < 0.25;
  const hystPrevTarget = sameBlock && prevTargetC != null && Number.isFinite(Number(prevTargetC))
    ? roundToStep(Number(prevTargetC), stepC)
    : null;
  const hystPrevCoast = Boolean(sameBlock && prevCoastActive);
  const belowBand = sensorAir < (curTarget - presetCfg.lowerTolC - 0.05);
  const enterCoast = u0 <= 0.04;
  const stayCoast = hystPrevCoast && u0 < 0.08 && !belowBand;

  let desiredMode = "heat";
  let desiredTargetC;
  let coastActive = false;

  if ((model[0].maxU ?? 1.0) <= 1e-4) {
    desiredMode = "off";
    desiredTargetC = frostMinC;
  } else if (enterCoast || stayCoast) {
    // Optimal stop / coast: lower setpoint strictly below measured sensor air by the control-style shutoff margin
    // (relay_tpi: 0.55/0.45°C, relay_hysteresis: max(0.35, deadband+0.10)/max(0.25, deadband), modulating: 0.45/0.35°C)
    // while holding the existing coast setpoint as air cools (no downward chasing) and keeping deep setback targets exact.
    coastActive = true;
    let enterMarginC;
    let holdMarginC;
    if (controlStyle === "relay_hysteresis") {
      enterMarginC = Math.max(0.35, deadbandC + 0.10);
      holdMarginC = Math.max(0.25, deadbandC);
    } else if (controlStyle === "modulating") {
      enterMarginC = 0.45;
      holdMarginC = 0.35;
    } else {
      enterMarginC = 0.55;
      holdMarginC = 0.45;
    }
    const offTargetC = floorToStep(sensorAir - enterMarginC, stepC);
    const tolTargetC = roundToStep(curTarget - presetCfg.lowerTolC, stepC);
    const rawCoastC = Math.max(frostMinC, Math.min(curTargetStep, offTargetC, tolTargetC));
    if (
      hystPrevCoast &&
      hystPrevTarget != null &&
      hystPrevTarget <= Math.min(curTargetStep, tolTargetC) &&
      (sensorAir - hystPrevTarget) >= holdMarginC &&
      hystPrevTarget >= offTargetC - Math.max(0.5, stepC)
    ) {
      desiredTargetC = Math.max(frostMinC, hystPrevTarget);
    } else {
      desiredTargetC = rawCoastC;
    }
  } else if (u0 >= 0.65) {
    // Active pre-heat / tariff pre-charge: aim cleanly at the planned upcoming peak trajectory within plannedCeiling
    const activeCeiling = Math.min(Math.max(curTarget, tMax0), Math.max(curTarget, peakUpcoming, plannedPeakAir));
    const peakPlanned = Math.min(activeCeiling, Math.max(bestSim.xAir[1], bestSim.xAir[Math.min(4, H)], curTarget));
    const activeTarget = Math.min(activeCeiling, Math.max(peakPlanned, curAir + Math.max(0.5, stepC)));
    desiredTargetC = Math.max(frostMinC, Math.min(26.0, roundToStep(activeTarget, stepC)));
  } else if (u0 >= 0.25 && nextAir2 > curAir + 0.08) {
    // Rising pre-heat / Agile pre-charge ramp: allow planned pre-charging up to tMax0 while preventing relay dead-zone
    const maxPlanned = Math.max(
      peakUpcoming,
      Math.min(tMax0, Math.max(bestSim.xAir[1], nextAir2, bestSim.xAir[Math.min(4, H)]))
    );
    const minCallStep = floorToStep(curAir, stepC) + stepC;
    const rampTarget = Math.min(
      Math.max(peakUpcoming, roundToStep(tMax0, stepC)),
      Math.max(Math.min(maxPlanned, Math.max(nextAir2, curAir + Math.max(0.5, stepC))), Math.min(roundToStep(maxPlanned + 0.2, stepC), minCallStep))
    );
    desiredTargetC = Math.max(frostMinC, Math.min(26.0, roundToStep(rampTarget, stepC)));
  } else {
    // Steady modulation / gentle hold: cap maintenance strictly at plannedCeilingC (never jump above curTarget
    // on minor air drift) and apply step-scaled midpoint hysteresis so Balanced holds never chatter.
    const maintPrevTarget = hystPrevCoast ? null : hystPrevTarget;
    let maintTarget = Math.min(plannedCeilingC, roundStepWithHysteresis(nextAir2, maintPrevTarget, 0.10, stepC));
    if (u0 >= 0.08) {
      const minMaintStep = Math.min(plannedCeilingC, ceilToStep(curAir, stepC));
      maintTarget = Math.max(maintTarget, minMaintStep);
    }
    desiredTargetC = Math.max(frostMinC, Math.min(26.0, roundToStep(maintTarget, stepC)));
  }

  if (!Number.isFinite(desiredTargetC) || !Number.isFinite(bestSim.totalObj)) {
    return {
      ok: false,
      fallback: true,
      reason: "eMPC numerical non-finite solution",
      preset: presetKey,
      solveMs: Number((performance.now() - tStart).toFixed(2)),
    };
  }

  const savingsPence = Number((baseline.energyCostP - bestSim.energyCostP).toFixed(2));
  const savingsPct = baseline.energyCostP > 0.5
    ? Number(((savingsPence / baseline.energyCostP) * 100).toFixed(1))
    : 0;

  // Propagate real EKF covariance P along the horizon (including decaying qDist uncertainty when 3x3) for honest 95% bands
  let p00 = Number(ekfState?.P?.[0]?.[0]) || 0.08;
  let p01 = Number(ekfState?.P?.[0]?.[1]) || 0.02;
  let p11 = Number(ekfState?.P?.[1]?.[1]) || 0.8;
  const has3x3 = Array.isArray(ekfState?.P) && ekfState.P.length >= 3 && Array.isArray(ekfState.P[2]);
  let p02 = has3x3 && Number.isFinite(Number(ekfState.P[0]?.[2])) ? Number(ekfState.P[0][2]) : 0;
  let p22 = has3x3 && Number.isFinite(Number(ekfState.P[2]?.[2])) ? Math.max(0, Number(ekfState.P[2][2])) : 0;
  const distDecay = Math.exp(-STEP_HR / 2.5);
  const qStepAir = 0.06 * 2.5 * (1 - Math.exp(-STEP_HR / 2.5));
  const qStepEnv = 0.015 * 12.0 * (1 - Math.exp(-STEP_HR / 12.0));

  // Compact 30-min sampled trajectory stamped at step-end (matching xAir[k + 1] & targetC)
  const trajectory = [];
  for (let k = 0; k < H; k++) {
    const phi = model[k].phi;
    const fp00 = phi[0][0] * p00 + phi[0][1] * p01;
    const fp01 = phi[0][0] * p01 + phi[0][1] * p11;
    const fp10 = phi[1][0] * p00 + phi[1][1] * p01;
    const fp11 = phi[1][0] * p01 + phi[1][1] * p11;
    const cAirPerKw = model[k].bU[0] / Math.max(0.5, pMaxNetKw);
    const distAirVar = p22 > 0 ? Math.max(0, 2 * phi[0][0] * cAirPerKw * p02 + cAirPerKw * cAirPerKw * p22) : 0;
    p00 = Math.max(1e-4, fp00 * phi[0][0] + fp01 * phi[0][1] + distAirVar + qStepAir);
    p01 = fp00 * phi[1][0] + fp01 * phi[1][1];
    p11 = Math.max(1e-4, fp10 * phi[1][0] + fp11 * phi[1][1] + qStepEnv);
    if (p22 > 0) {
      p02 = (phi[0][0] * p02 + cAirPerKw * p22) * distDecay;
      p22 = p22 * distDecay * distDecay;
    }

    if (k % 2 === 0) {
      const ci95 = 1.96 * Math.sqrt(p00);
      const avgDuty = k + 1 < H ? (bestU[k] + bestU[k + 1]) / 2 : bestU[k];
      trajectory.push({
        ts: model[k].ts + STEP_MIN * 60000,
        tAirC: roundTo(bestSim.xAir[k + 1], 2),
        tEnvC: roundTo(bestSim.xEnv[k + 1], 2),
        tAirLow95C: roundTo(bestSim.xAir[k + 1] - ci95, 2),
        tAirHigh95C: roundTo(bestSim.xAir[k + 1] + ci95, 2),
        targetC: roundTo(model[k].targetC, 1),
        u: roundTo(avgDuty, 2),
        unitPence: roundTo(model[k].unitPence, 2),
        gco2: Math.round(model[k].gco2),
      });
    }
  }

  return {
    ok: true,
    fallback: false,
    preset: presetKey,
    presetLabel: presetCfg.label,
    effControlType,
    controlStyle,
    setpointStepC: stepC,
    pMaxNetKw: roundTo(pMaxNetKw, 2),
    solveMs: Number((performance.now() - tStart).toFixed(2)),
    horizonHours: Number(((H * STEP_MIN) / 60).toFixed(1)),
    u0: roundTo(u0, 3),
    coastActive,
    desiredMode,
    desiredTargetC,
    projectedCostPence: roundTo(bestSim.energyCostP, 2),
    baselineCostPence: roundTo(baseline.energyCostP, 2),
    counterfactualSavingsPence: savingsPence,
    counterfactualSavingsPct: savingsPct,
    projectedKwh: roundTo(bestSim.fuelKwh, 2),
    comfortRmseC: roundTo(bestSim.comfortRmseC, 3),
    baselineComfortRmseC: roundTo(baseline.comfortRmseC, 3),
    trajectory,
  };
}

/**
 * Multi-Zone minChKw Load Batching:
 * When total active heating demand across TRV zones is positive but below boiler minChKw (causing short-cycling),
 * gently elevates slightly-under-target secondary rooms (within 0.4°C of calling) so zones burn together in one
 * longer, condensing-efficient cycle above minChKw.
 */
export function batchMultiZoneDemand({ rooms = [], minChKw = 3.0, nominalZoneKw = 1.6 } = {}) {
  const list = Array.isArray(rooms) ? rooms : [];
  if (list.length <= 1) return { batched: false, boostedNodeIds: [], estTotalKw: 0 };

  const calling = list.filter((r) => r.calling && !r.paused);
  const estTotalKw = calling.length * nominalZoneKw;
  if (calling.length === 0 || estTotalKw >= minChKw) {
    return { batched: false, boostedNodeIds: [], estTotalKw: Number(estTotalKw.toFixed(2)) };
  }

  // Find eligible non-paused zones close to needing heat (gap in [0.1, 0.5)°C) to batch into this burn
  const boostedNodeIds = [];
  let runningKw = estTotalKw;
  for (const r of list) {
    if (r.calling || r.paused) continue;
    const gap = Number(r.targetC) - Number(r.temperatureC);
    if (Number.isFinite(gap) && gap >= 0.1 && gap < 0.5) {
      boostedNodeIds.push(r.nodeId);
      runningKw += nominalZoneKw;
      if (runningKw >= minChKw) break;
    }
  }

  return {
    batched: boostedNodeIds.length > 0,
    boostedNodeIds,
    estTotalKw: Number(runningKw.toFixed(2)),
  };
}
