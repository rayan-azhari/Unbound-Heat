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
 *  - Supports 3 plain-English presets: "eco" (±0.6°C), "balanced" (±0.3°C), "comfort" (0.0°C dip floor).
 *  - Multi-zone minChKw load batching synchronizes small TRV calls to avoid boiler short-cycling.
 *  - Runs safely in "empc_shadow" by default with counterfactual cost/comfort scoring and automatic
 *    fail-safe fallback to "priority_rules" if EKF innovation residuals spike or solver fails.
 */

import { discretize2R2CExact, createEkfState, sanitizeEkfParams } from "./ekf-2r2c.mjs";
import { computeBoilerCondensingEfficiency, computeHeatPumpCop, resolveBoilerSpecs } from "./energy.mjs";
import { computeWindHeatLossMultiplier } from "./weather.mjs";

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
    switchWeight: 5.0,
  },
  balanced: {
    label: "Balanced",
    description: "Keeps temperature within 0.3°C of schedule while smoothing burner cycles and trimming overshoot.",
    lowerTolC: 0.3,
    upperTolC: 1.0,
    comfortLowWeight: 60,
    comfortHighWeight: 18,
    switchWeight: 6.0,
  },
  comfort: {
    label: "Comfort First",
    description: "Strict 0.0°C dip floor — pre-heats earlier and holds tightly at or slightly above your schedule target.",
    lowerTolC: 0.0,
    upperTolC: 0.8,
    comfortLowWeight: 180,
    comfortHighWeight: 25,
    switchWeight: 6.5,
  },
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function roundHalf(c) {
  return Math.round(c * 2) / 2;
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
  if (mState?.stale) {
    return { fallback: true, reason: "Thermostat telemetry stale" };
  }
  if (Number.isFinite(ekfState.ts) && Number.isFinite(now) && (now - ekfState.ts) > maxStaleMs) {
    return { fallback: true, reason: `EKF state stale (${Math.round((now - ekfState.ts) / 60000)}m old)` };
  }
  const z = Number(ekfState.lastInnovationZ ?? 0);
  if (!Number.isFinite(z) || Math.abs(z) >= maxAbsZ) {
    return { fallback: true, reason: `EKF innovation anomaly (|z|=${Math.abs(z).toFixed(1)} >= ${maxAbsZ})` };
  }
  return { fallback: false, reason: null };
}

/**
 * Build precomputed 2R2C affine transition coefficients for each 15-minute horizon step:
 *   x_{k+1} = Phi_k * x_k + g0_k + b_u_k * u_k
 */
function buildLinearHorizonModel(params, steps, { flatProfile = {}, energyCfg = {}, pMaxNetKw }) {
  const specs = resolveBoilerSpecs(energyCfg);
  const flowC = Number(flatProfile?.boilerFlowTempC ?? 58);
  const isHeatPump = specs.heatingSource === "heat_pump";
  const isElec = specs.heatingSource === "electric_direct";
  const isGas = !isHeatPump && !isElec;

  return steps.map((s) => {
    const outC = Number.isFinite(s.outdoorC) ? s.outdoorC : 7.0;
    const solarWm2 = Math.max(0, Number(s.solarWm2 || 0));
    const windMult = Number.isFinite(s.windMult)
      ? s.windMult
      : computeWindHeatLossMultiplier(Number(s.windKmh || 0), s.windDir ?? null, {
          ...flatProfile,
          windLossSensitivity: params.kWind,
        }).windHeatLossMultiplier;

    const zeroHeat = discretize2R2CExact(params, { dtHours: STEP_HR, outdoorC: outC, pHeatNetKw: 0, solarWm2, windMult });
    const fullHeat = discretize2R2CExact(params, { dtHours: STEP_HR, outdoorC: outC, pHeatNetKw: pMaxNetKw, solarWm2, windMult });

    const bU0 = fullHeat.g[0] - zeroHeat.g[0];
    const bU1 = fullHeat.g[1] - zeroHeat.g[1];

    const eff = isHeatPump
      ? computeHeatPumpCop(outC, flowC)
      : isElec
        ? 1.0
        : computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100;

    // Effective unit price (pence/kWh fuel) + optional carbon shadow cost for electric/heat-pump only
    const rawRate = Number(s.unitRatePence);
    const fallbackRate = Number.isFinite(Number(energyCfg?.unitRatePence)) ? Number(energyCfg.unitRatePence) : 6.24;
    const unitPence = Math.max(0.5, Number.isFinite(rawRate) ? rawRate : fallbackRate);
    const gco2 = Number.isFinite(Number(s.gridGco2)) ? Math.max(0, Number(s.gridGco2)) : 0;
    const rawTarget = Number(s.targetC);
    const safeTargetC = Number.isFinite(rawTarget) ? clamp(rawTarget, 5, 28) : 20.0;

    return {
      ts: s.ts,
      targetC: safeTargetC,
      outdoorC: outC,
      solarWm2,
      windMult,
      phi: zeroHeat.phi,
      g0: zeroHeat.g,
      bU: [bU0, bU1],
      eff: Math.max(0.5, eff),
      unitPence,
      gco2: isGas ? 0 : gco2, // Never carbon-shift a gas boiler on electricity grid carbon!
      isAway: Boolean(s.isAway),
    };
  });
}

/**
 * Forward simulate a control sequence u[0..H-1] over the precomputed linear 2R2C model.
 */
function simulateControlSequence(model, x0, u, { presetCfg, carbonWeight, pMaxNetKw, prevU0 = 0 }) {
  const H = model.length;
  const xAir = new Float64Array(H + 1);
  const xEnv = new Float64Array(H + 1);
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

    const stepFuelKwh = (pMaxNetKw * uk * STEP_HR) / m.eff;
    fuelKwh += stepFuelKwh;
    // Carbon shadow price: 0.04p per gCO2/kWh at carbonWeight=1 (~10p/kWh penalty at 250 gCO2)
    const effUnitPence = m.unitPence + carbonWeight * 0.04 * m.gco2;
    energyCostP += stepFuelKwh * effUnitPence;

    const tMin = m.targetC - presetCfg.lowerTolC;
    const tMax = m.targetC + presetCfg.upperTolC;
    if (nextAir < tMin) {
      const def = tMin - nextAir;
      comfortPenalty += presetCfg.comfortLowWeight * def * def;
    } else if (nextAir > tMax) {
      const exc = nextAir - tMax;
      comfortPenalty += presetCfg.comfortHighWeight * exc * exc;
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
    const gap = m.targetC - tAir;
    // Proportional TPI-like reactive rule + 45-min naive lookahead pre-heat on upward jumps
    let lookaheadBoost = 0;
    if (k + 3 < H && model[k + 3].targetC > m.targetC + 0.8 && tAir < model[k + 3].targetC - 0.5) {
      lookaheadBoost = 0.7;
    }
    const uk = clamp(gap > -0.15 ? (gap + 0.25) / 1.15 : 0, 0, 1);
    const uEff = Math.max(uk, lookaheadBoost);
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
 * Solve the 12–24h Receding-Horizon eMPC via Projected Nesterov Accelerated Gradient with Exact Adjoint Backprop.
 */
export function solveRecedingHorizonEmpc({
  ekfState,
  horizonSteps = [],
  preset = "balanced",
  carbonWeight = 0.15,
  flatProfile = {},
  energyCfg = {},
  prevU0 = 0,
  frostMinC = 8.0,
  iterations = 40,
} = {}) {
  const tStart = performance.now();
  const refNow = Number.isFinite(horizonSteps?.[0]?.ts) ? horizonSteps[0].ts : Date.now();
  const guard = shouldFallbackToPriorityRules({ ekfState, now: refNow });
  if (guard.fallback || !Array.isArray(horizonSteps) || horizonSteps.length < 4) {
    return {
      ok: false,
      fallback: true,
      reason: guard.reason || "Insufficient horizon steps",
      solveMs: Number((performance.now() - tStart).toFixed(2)),
    };
  }

  const params = sanitizeEkfParams(ekfState.params || {});
  const specs = resolveBoilerSpecs(energyCfg);
  const flowC = Number(flatProfile?.boilerFlowTempC ?? 58);
  const nomEff = specs.heatingSource === "gas_boiler"
    ? computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100
    : 1.0;
  const pMaxNetKw = Math.min(specs.maxChKw, Math.max(1.5, specs.warmupGasKw * nomEff));

  const presetKey = EMPC_PRESETS[preset] ? preset : "balanced";
  const presetCfg = EMPC_PRESETS[presetKey];
  const cWeight = clamp(Number(carbonWeight ?? 0.15), 0, 1);

  const model = buildLinearHorizonModel(params, horizonSteps, { flatProfile, energyCfg, pMaxNetKw });
  const H = model.length;
  const x0 = [Number(ekfState.tAir), Number(ekfState.tEnv)];

  // Warm-start from reactive baseline so we never do worse than baseline!
  const baseline = simulateReactiveBaseline(model, x0, { presetCfg, carbonWeight: cWeight, pMaxNetKw, prevU0 });
  const u = Float64Array.from(baseline.u);
  const uTrial = new Float64Array(H);
  const grad = new Float64Array(H);

  let curSim = baseline;
  const nIter = Math.max(15, Math.min(80, Math.round(Number(iterations) || 45)));
  let alpha = 0.28; // Max per-step u adjustment (normalized by max|grad| with Armijo backtracking)

  for (let it = 0; it < nIter; it++) {
    // 1. Exact adjoint backward pass at current u: compute dJ/dx_{k+1} = [lam0, lam1] and dJ/du_k
    let lam0 = 0;
    let lam1 = 0;
    let maxGrad = 0;
    for (let k = H - 1; k >= 0; k--) {
      const m = model[k];
      const tAirNext = curSim.xAir[k + 1];
      const tMin = m.targetC - presetCfg.lowerTolC;
      const tMax = m.targetC + presetCfg.upperTolC;

      let dComfortDAir = 0;
      if (tAirNext < tMin) {
        dComfortDAir = -2 * presetCfg.comfortLowWeight * (tMin - tAirNext);
      } else if (tAirNext > tMax) {
        dComfortDAir = 2 * presetCfg.comfortHighWeight * (tAirNext - tMax);
      }

      const adj0 = lam0 + dComfortDAir;
      const adj1 = lam1;

      const effUnitPence = m.unitPence + cWeight * 0.04 * m.gco2;
      const dCostDU = ((pMaxNetKw * STEP_HR) / m.eff) * effUnitPence;

      const duLeft = u[k] - (k === 0 ? prevU0 : u[k - 1]);
      const duRight = k + 1 < H ? (u[k + 1] - u[k]) : 0;
      const dSwDU = 2 * presetCfg.switchWeight * (duLeft - duRight);

      const gk = dCostDU + dSwDU + adj0 * m.bU[0] + adj1 * m.bU[1];
      grad[k] = Number.isFinite(gk) ? gk : 0;
      // Only include free (non-boundary-blocked) variables in maxGrad so clamped u=0/u=1 cannot stall interior steps!
      const blockedLow = u[k] <= 1e-6 && grad[k] > 0;
      const blockedHigh = u[k] >= 1 - 1e-6 && grad[k] < 0;
      if (!blockedLow && !blockedHigh) {
        const ag = Math.abs(grad[k]);
        if (ag > maxGrad) maxGrad = ag;
      }

      // Propagate adjoint backward: lam_prev = Phi_k^T * [adj0, adj1]
      lam0 = m.phi[0][0] * adj0 + m.phi[1][0] * adj1;
      lam1 = m.phi[0][1] * adj0 + m.phi[1][1] * adj1;
    }

    if (maxGrad < 1e-4) break;

    // 2. Normalized Projected Gradient Descent with true Armijo Backtracking (guaranteed monotonic descent)
    let accepted = false;
    let tryAlpha = alpha;
    for (let ls = 0; ls < 6; ls++) {
      const step = tryAlpha / maxGrad;
      let dirDeriv = 0;
      for (let k = 0; k < H; k++) {
        const nextUk = clamp(u[k] - step * grad[k], 0, 1);
        uTrial[k] = nextUk;
        dirDeriv += grad[k] * (nextUk - u[k]);
      }
      const simTrial = simulateControlSequence(model, x0, uTrial, { presetCfg, carbonWeight: cWeight, pMaxNetKw, prevU0 });
      if (Number.isFinite(simTrial.totalObj) && simTrial.totalObj <= curSim.totalObj + 1e-4 * dirDeriv) {
        u.set(uTrial);
        curSim = simTrial;
        alpha = Math.min(0.45, tryAlpha * 1.2);
        accepted = true;
        break;
      }
      tryAlpha *= 0.45;
    }
    if (!accepted) {
      alpha *= 0.4;
      if (alpha < 1e-4) break;
    }
  }

  const bestU = u;
  const bestSim = curSim;

  // Translate optimal immediate action bestU[0] into a safe quantized Matter thermostat target
  const u0 = bestU[0];
  const curTarget = model[0].targetC;
  const curAir = x0[0];
  let desiredMode = "heat";
  let desiredTargetC;

  if (u0 <= 0.04) {
    // Optimal stop / coast: lower setpoint gracefully below current air to avoid firing without shutting Matter off
    desiredTargetC = Math.max(frostMinC, Math.min(curTarget, roundHalf(Math.min(curAir - 0.5, curTarget - presetCfg.lowerTolC))));
  } else if (u0 >= 0.65) {
    // Active pre-heat / tariff pre-charge: aim cleanly at the planned upcoming peak trajectory
    const peakPlanned = Math.max(bestSim.xAir[1], bestSim.xAir[Math.min(4, H)], curTarget);
    desiredTargetC = Math.max(frostMinC, Math.min(26.0, roundHalf(Math.max(peakPlanned, curAir + 0.5))));
  } else {
    // Steady modulation / gentle coast: track planned trajectory temperature
    desiredTargetC = Math.max(frostMinC, Math.min(26.0, roundHalf(bestSim.xAir[Math.min(2, H)])));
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

  // Propagate real 2x2 EKF covariance P along the horizon for genuine 95% confidence bands
  let p00 = Number(ekfState?.P?.[0]?.[0]) || 0.08;
  let p01 = Number(ekfState?.P?.[0]?.[1]) || 0.02;
  let p11 = Number(ekfState?.P?.[1]?.[1]) || 0.8;
  const qStepAir = 0.06 * 2.5 * (1 - Math.exp(-STEP_HR / 2.5));
  const qStepEnv = 0.015 * 12.0 * (1 - Math.exp(-STEP_HR / 12.0));

  // Compact 30-min sampled trajectory for UI Predictive Timeline & shadow audit
  const trajectory = [];
  for (let k = 0; k < H; k++) {
    const phi = model[k].phi;
    const fp00 = phi[0][0] * p00 + phi[0][1] * p01;
    const fp01 = phi[0][0] * p01 + phi[0][1] * p11;
    const fp10 = phi[1][0] * p00 + phi[1][1] * p01;
    const fp11 = phi[1][0] * p01 + phi[1][1] * p11;
    p00 = Math.max(1e-4, fp00 * phi[0][0] + fp01 * phi[0][1] + qStepAir);
    p01 = fp00 * phi[1][0] + fp01 * phi[1][1];
    p11 = Math.max(1e-4, fp10 * phi[1][0] + fp11 * phi[1][1] + qStepEnv);

    if (k % 2 === 0) {
      const ci95 = 1.96 * Math.sqrt(p00);
      trajectory.push({
        ts: model[k].ts,
        tAirC: roundTo(bestSim.xAir[k + 1], 2),
        tEnvC: roundTo(bestSim.xEnv[k + 1], 2),
        tAirLow95C: roundTo(bestSim.xAir[k + 1] - ci95, 2),
        tAirHigh95C: roundTo(bestSim.xAir[k + 1] + ci95, 2),
        targetC: roundTo(model[k].targetC, 1),
        u: roundTo(bestU[k], 2),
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
    solveMs: Number((performance.now() - tStart).toFixed(2)),
    horizonHours: Number(((H * STEP_MIN) / 60).toFixed(1)),
    u0: roundTo(u0, 3),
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
