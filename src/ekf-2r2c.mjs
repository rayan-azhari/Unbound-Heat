/**
 * Unbound Heat v3.0.0 (Pillar 1): Continuous-Discrete Grey-Box 2R2C EKF-MLE Engine
 *
 * Implements Bacher & Madsen (2011) / ISO 52016 continuous-discrete 2-node thermal state-space
 * identification with zero external dependencies:
 *
 *  States:
 *    x = [T_i, T_e]^T  (Indoor air temperature °C, Latent thermal-mass envelope/wall temperature °C)
 *
 *  Dynamics (dx/dt = A x + b):
 *    dT_i/dt = (T_e - T_i) / (C_i * R_ie) + (P_heat_net + Q_int + (1 - f_sol) * A_sol * I_sol/1000) / C_i
 *    dT_e/dt = (T_i - T_e) / (C_e * R_ie) + (T_o - T_e) / (C_e * R_ea_eff) + (f_sol * A_sol * I_sol/1000) / C_e
 *
 *  Key Properties:
 *   - Exact closed-form 2x2 matrix exponential Phi(dt) = exp(A*dt) & analytical input integral Gamma(dt)
 *     (unconditionally stable for any irregular gap from 10s to 24h, zero Euler discretization error).
 *   - Joseph-form symmetric positive-definite Kalman covariance updates.
 *   - Event-driven Profile-Likelihood parameter identification (bounded coordinate Nelder-Mead / Gauss-Newton)
 *     with Kulhavy Directional Forgetting so warm summer months (P_heat = 0) never erase winter-learned HTC.
 *   - Honest 95% credible intervals via regularized Fisher information + strictly prequential OOS scoring.
 */

import { computeWindHeatLossMultiplier } from "./weather.mjs";
import {
  INTERNAL_GAIN_W_PER_M2,
  deriveHomeThermalParams,
  resolveBoilerSpecs,
  resolveWallConstruction,
  computeBoilerCondensingEfficiency,
  computeHeatPumpCop,
} from "./energy.mjs";
import {
  DEFAULT_HYDRONIC_TAU_HOURS,
  stepHydronicEmitterKw,
  aggregateBoilerTelemetrySlots,
} from "./boiler-bus.mjs";

const SOLAR_ENV_FRACTION = 0.45;
const MAX_FISHER_INFO = 250; // Realistic log-precision cap (min ~6.3% log-std) so fresh winter/gas/EMS data is never frozen out
export const DEFAULT_DISTURBANCE_TAU_HOURS = 2.5; // Ornstein-Uhlenbeck mean-reversion time constant for unmeasured gains
export const ELEC_TO_HEAT_FRAC = 0.85; // Conservative fraction of indoor electricity load converted to space heat
const PARAM_BOUNDS = {
  rIe: [0.08, 16.0],      // K/kW air-to-envelope thermal resistance (interior across 500 m² / 2000 W/K & all rFrac splits)
  rEa: [0.28, 28.0],      // K/kW envelope-to-ambient thermal resistance
  cI: [0.15, 5.0],        // kWh/K indoor air + light furnishings + inner surface skin capacitance
  cE: [0.6, 30.0],        // kWh/K heavy fabric/wall thermal mass capacitance
  aSol: [0.05, 16.0],     // m² effective glazing solar aperture
  kWind: [0.02, 0.35],    // directional wind sensitivity per 10 km/h
  qIntKw: [0.05, 2.0],    // kW internal heat gains (occupants + appliances)
};

const HOUR_FORMATTER_CACHE = new Map();
function getLocalHourInTimezone(tsMs, timezone = "Europe/London") {
  const tz = timezone || "Europe/London";
  let fmt = HOUR_FORMATTER_CACHE.get(tz);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hour12: false });
    } catch {
      fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", hour12: false });
    }
    HOUR_FORMATTER_CACHE.set(tz, fmt);
  }
  const h = Number(fmt.format(new Date(tsMs)));
  if (!Number.isFinite(h)) return new Date(tsMs).getUTCHours();
  return h === 24 ? 0 : clamp(Math.floor(h), 0, 23);
}

function medianValue(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Physical floor-area-scaled clamp bounds for the real-time unmeasured internal-gain disturbance state qDistKw.
 */
export function resolveDisturbanceBounds(flatProfile = {}) {
  const areaM2 = Math.max(20, finiteOr(flatProfile?.floorAreaM2, 60));
  return {
    minQDistKw: -Math.min(1.2, Math.max(0.4, areaM2 * 0.012)),
    maxQDistKw: Math.min(3.0, Math.max(1.0, areaM2 * 0.025)),
  };
}

/**
 * Learn a 24-hour home-timezone median electricity power profile (kW) from half-hourly SMETS2 meter readings.
 * Strictly disabled on electric / heat-pump homes so space-heating electricity is NEVER double-counted as internal gain!
 */
export function learnDiurnalElecHeatProfile(elecMeterReadings = [], {
  timezone = "Europe/London",
  heatingSource = "gas_boiler",
} = {}) {
  if ((heatingSource || "gas_boiler") !== "gas_boiler") return null;
  if (!Array.isArray(elecMeterReadings) || elecMeterReadings.length < 48) return null;

  const bins = Array.from({ length: 24 }, () => []);
  const allKw = [];
  for (const r of elecMeterReadings) {
    if (!r || !Number.isFinite(Number(r.ts)) || !Number.isFinite(Number(r.kwh))) continue;
    const kwh = Number(r.kwh);
    if (kwh <= 0) continue;
    // Cap per-slot power at 1.5 kW so EV chargers or electric showers cannot distort indoor thermal gains
    const kw = clamp(kwh * 2, 0.03, 1.5);
    const hr = getLocalHourInTimezone(Number(r.ts), timezone);
    bins[hr].push(kw);
    allKw.push(kw);
  }
  if (allKw.length < 48) return null;

  const overallMed = medianValue(allKw) ?? 0.2;
  return bins.map((vals) => roundTo(vals.length > 0 ? (medianValue(vals) ?? overallMed) : overallMed, 3));
}

/**
 * Layer 1 Scheduled Exogenous Internal Gain Q_sched(t) [kW]:
 * Combines learned SMETS2 electricity profile (gas_boiler homes only) or live Glow CAD watts + presence/sleep-weighted
 * metabolic gains, falling back cleanly to a diurnal occupancy curve around params.qIntKw on non-gas or unmetered homes.
 */
export function computeScheduledInternalGainKw({
  ts = Date.now(),
  timezone = "Europe/London",
  flatProfile = {},
  params = null,
  isHome = true,
  occupancyProb = null,
  diurnalElecKw = null,
  liveElecWatts = null,
  heatingSource = "gas_boiler",
} = {}) {
  const areaM2 = Math.max(20, finiteOr(flatProfile?.floorAreaM2, 60));
  const maxCap = Math.min(2.0, Math.max(0.6, areaM2 * 0.025));
  const hr = getLocalHourInTimezone(Number.isFinite(Number(ts)) ? Number(ts) : Date.now(), timezone);
  const isGas = (heatingSource || "gas_boiler") === "gas_boiler";
  const occWeight = isHome === false
    ? 0
    : (occupancyProb != null && Number.isFinite(Number(occupancyProb)) ? clamp(Number(occupancyProb), 0, 1) : 1.0);

  const hasLiveElec = isGas && liveElecWatts != null && Number.isFinite(Number(liveElecWatts)) && Number(liveElecWatts) > 0;
  const hasProfile = isGas && Array.isArray(diurnalElecKw) && diurnalElecKw.length === 24;

  if (hasLiveElec || hasProfile) {
    const rawElecKw = hasLiveElec
      ? clamp(Number(liveElecWatts) / 1000, 0.04, 1.5)
      : clamp(finiteOr(diurnalElecKw[hr], 0.2), 0.04, 1.5);
    const elecHeatKw = ELEC_TO_HEAT_FRAC * rawElecKw;
    if (isHome === false) {
      return roundTo(clamp(elecHeatKw * 0.7, 0.05, maxCap), 3);
    }
    const isNight = hr >= 23 || hr < 7;
    const metabolicKw = ((isNight ? 1.8 : 2.8) * areaM2) / 1000;
    const total = elecHeatKw * (0.7 + 0.3 * occWeight) + metabolicKw * occWeight;
    return roundTo(clamp(total, 0.05, maxCap), 3);
  }

  const baseKw = finiteOr(params?.qIntKw, (INTERNAL_GAIN_W_PER_M2 * areaM2) / 1000);
  const awayMult = 0.45;
  const homeMult = (hr >= 23 || hr < 7) ? 0.70 : (hr >= 17 ? 1.30 : 1.05);
  const mult = isHome === false ? awayMult : (awayMult + (homeMult - awayMult) * occWeight);
  return roundTo(clamp(baseKw * mult, 0.05, maxCap), 3);
}

export function resolveMinEnvelopeMassRatio(wallConstruction = "insulated") {
  const wall = resolveWallConstruction(wallConstruction);
  if (wall.key === "uninsulated_concrete") return 2.2;
  if (wall.key === "solid_brick") return 2.0;
  return 1.8;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function finiteOr(v, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function roundTo(v, d = 3) {
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

/**
 * Physical bounds on the indoor-to-fabric resistance split rIe / (rIe + rEa) by wall class.
 * Preserves total thermal resistance rTotal (HTC = 1000 / rTotal stays unconstrained) while
 * preventing weakly identifiable 2-minute air residuals from collapsing T_env below reality.
 */
export function resolveResistanceSplitBounds(wallConstruction = "insulated") {
  const wall = resolveWallConstruction(wallConstruction);
  if (wall.key === "uninsulated_concrete") return { minRFrac: 0.16, maxRFrac: 0.33 };
  if (wall.key === "solid_brick") return { minRFrac: 0.16, maxRFrac: 0.36 };
  return { minRFrac: 0.15, maxRFrac: 0.40 };
}

export function sanitizeEkfParams(raw = {}, { minMassRatio = 1.5, minRFrac = null, maxRFrac = null } = {}) {
  const ratio = clamp(finiteOr(minMassRatio, 1.5), 1.0, 4.0);
  let cI = clamp(finiteOr(raw.cI, 0.55), PARAM_BOUNDS.cI[0], PARAM_BOUNDS.cI[1]);
  let cE = clamp(finiteOr(raw.cE, 2.4), PARAM_BOUNDS.cE[0], PARAM_BOUNDS.cE[1]);
  if (cE < cI * ratio) {
    cE = clamp(cI * ratio, PARAM_BOUNDS.cE[0], PARAM_BOUNDS.cE[1]);
    if (cE < cI * ratio) {
      cI = clamp(cE / ratio, PARAM_BOUNDS.cI[0], PARAM_BOUNDS.cI[1]);
    }
  }
  let rIe = clamp(finiteOr(raw.rIe, 2.2), PARAM_BOUNDS.rIe[0], PARAM_BOUNDS.rIe[1]);
  let rEa = clamp(finiteOr(raw.rEa, 6.8), PARAM_BOUNDS.rEa[0], PARAM_BOUNDS.rEa[1]);
  if (minRFrac != null && maxRFrac != null && Number.isFinite(minRFrac) && Number.isFinite(maxRFrac)) {
    const rTotal = rIe + rEa;
    const rFrac = clamp(rIe / Math.max(1e-6, rTotal), minRFrac, maxRFrac);
    rIe = clamp(rTotal * rFrac, PARAM_BOUNDS.rIe[0], PARAM_BOUNDS.rIe[1]);
    rEa = clamp(rTotal - rIe, PARAM_BOUNDS.rEa[0], PARAM_BOUNDS.rEa[1]);
  }
  return {
    rIe,
    rEa,
    cI,
    cE,
    aSol: clamp(finiteOr(raw.aSol, 1.2), PARAM_BOUNDS.aSol[0], PARAM_BOUNDS.aSol[1]),
    kWind: clamp(finiteOr(raw.kWind, 0.14), PARAM_BOUNDS.kWind[0], PARAM_BOUNDS.kWind[1]),
    qIntKw: clamp(finiteOr(raw.qIntKw, 0.21), PARAM_BOUNDS.qIntKw[0], PARAM_BOUNDS.qIntKw[1]),
  };
}

/**
 * Derive steady-state calm building HTC (W/K) and exact open-loop eigenmode time constants (hours) from 2R2C params.
 */
export function ekfParamsToPhysicalMetrics(params) {
  const p = sanitizeEkfParams(params);
  const rTotal = p.rIe + p.rEa;
  const htcWPerK = 1000 / rTotal;

  // Exact eigenvalues of calm 2x2 continuous system matrix A
  const a11 = 1 / (p.cI * p.rIe);
  const a21 = 1 / (p.cE * p.rIe);
  const a22 = a21 + 1 / (p.cE * p.rEa);
  const tr = -(a11 + a22);
  const det = a11 * a22 - a11 * a21;
  const disc = Math.max(0, tr * tr - 4 * det);
  const s = Math.sqrt(disc);
  const lamSlow = Math.min(-1e-6, (tr + s) / 2); // Closer to 0 => slow fabric eigenmode
  const lamFast = Math.min(-1e-6, (tr - s) / 2); // More negative => fast air eigenmode
  const tauAirHours = -1 / lamFast;
  const tauEnvHours = -1 / lamSlow;

  const cTotalKwhPerK = p.cI + p.cE;
  return {
    htcWPerK: Number(htcWPerK.toFixed(1)),
    cAirKwhPerK: Number(p.cI.toFixed(2)),
    cEnvKwhPerK: Number(p.cE.toFixed(2)),
    cTotalKwhPerK: Number(cTotalKwhPerK.toFixed(2)),
    tauAirHours: Number(tauAirHours.toFixed(2)),
    tauEnvHours: Number(tauEnvHours.toFixed(1)),
    solarApertureM2: Number(p.aSol.toFixed(2)),
    windSensitivity: Number(p.kWind.toFixed(3)),
    internalGainKw: Number(p.qIntKw.toFixed(3)),
  };
}

/**
 * Warm-start 2R2C parameters cleanly from v2.6.0 calibrated HTC, thermal capacitance, and wall preset.
 * Preserves exact steady-state equivalence: 1000 / (rIe + rEa) === htcWPerK.
 */
export function warmStartEkfParams({ flatProfile = {}, energyCfg = {}, thermal = null } = {}) {
  const rc = deriveHomeThermalParams({ flatProfile, energyCfg, thermal });
  const wall = resolveWallConstruction(flatProfile?.wallConstruction);
  const areaM2 = Math.max(20, finiteOr(flatProfile?.floorAreaM2, 60));

  const htcWPerK = clamp(finiteOr(energyCfg?.boiler?.calibratedHtcWPerK, rc.htcWPerK), 25, 2000);
  const rTotal = 1000 / htcWPerK; // K/kW

  // Split total resistance between indoor-to-mass (rIe) and mass-to-ambient (rEa) by wall mass class
  const rIeFrac = wall.key === "uninsulated_concrete" ? 0.24 : wall.key === "solid_brick" ? 0.27 : 0.30;
  const rIe = clamp(rTotal * rIeFrac, PARAM_BOUNDS.rIe[0], PARAM_BOUNDS.rIe[1]);
  const rEa = clamp(rTotal - rIe, PARAM_BOUNDS.rEa[0], PARAM_BOUNDS.rEa[1]);

  const cTotal = clamp(finiteOr(rc.thermalCapKwhPerK, areaM2 * 0.045), 0.75, 30.0);
  const cIFrac = wall.key === "uninsulated_concrete" ? 0.16 : wall.key === "solid_brick" ? 0.18 : 0.22;
  const cI = clamp(cTotal * cIFrac, PARAM_BOUNDS.cI[0], PARAM_BOUNDS.cI[1]);
  const minMassRatio = resolveMinEnvelopeMassRatio(wall.key);
  const cE = clamp(Math.max(cTotal - cI, cI * minMassRatio), PARAM_BOUNDS.cE[0], PARAM_BOUNDS.cE[1]);

  const aSol = clamp((areaM2 / 60) * 1.2, PARAM_BOUNDS.aSol[0], PARAM_BOUNDS.aSol[1]);
  const kWind = clamp(
    finiteOr(energyCfg?.learned?.windSensitivity, finiteOr(flatProfile?.windLossSensitivity, wall.priorWindSens)),
    PARAM_BOUNDS.kWind[0],
    PARAM_BOUNDS.kWind[1]
  );
  const qIntKw = clamp((INTERNAL_GAIN_W_PER_M2 * areaM2) / 1000, PARAM_BOUNDS.qIntKw[0], PARAM_BOUNDS.qIntKw[1]);

  return sanitizeEkfParams({ rIe, rEa, cI, cE, aSol, kWind, qIntKw }, { minMassRatio });
}

/**
 * Exact closed-form continuous-to-discrete 2x2 matrix exponential Phi(dt) = exp(A*dt)
 * and analytical input response g(dt) = A^{-1} * (Phi(dt) - I) * b.
 *
 * Implements Bacher & Madsen (2011) `TiTeRia` topology: wind infiltration acts directly
 * on the indoor air node via G_ia(wind) = max(0, wMult - 1) / (rIe + rEa) while preserving
 * exact steady-state conductance wMult / (rIe + rEa).
 */
export function discretize2R2CExact(params, {
  dtHours,
  outdoorC,
  pHeatNetKw = 0,
  solarWm2 = 0,
  windMult = 1.0,
  qIntKw = null,
  _sanitized = false,
}) {
  const p = _sanitized ? params : sanitizeEkfParams(params);
  const dt = Math.max(0, Number(dtHours) || 0);
  const wMult = Math.max(0.7, Math.min(2.6, finiteOr(windMult, 1.0)));
  const rTotalCalm = p.rIe + p.rEa;
  // Direct air-to-ambient infiltration conductance (kW/K) driven by wind pressure
  const gIaWind = wMult > 1.0 ? (wMult - 1.0) / rTotalCalm : 0;
  const rEaEff = wMult < 1.0 ? Math.max(PARAM_BOUNDS.rEa[0], p.rEa / wMult) : p.rEa;
  const outC = finiteOr(outdoorC, 7);
  const effQIntKw = qIntKw != null && Number.isFinite(Number(qIntKw))
    ? clamp(Number(qIntKw), -1.5, 5.0)
    : p.qIntKw;

  const a12 = 1 / (p.cI * p.rIe);
  const a11 = a12 + gIaWind / p.cI;
  const a21 = 1 / (p.cE * p.rIe);
  const a22 = a21 + 1 / (p.cE * rEaEff);

  // Continuous-time matrix A = [[-a11, a12], [a21, -a22]]
  const solKw = Math.max(0, finiteOr(solarWm2, 0)) * p.aSol / 1000;
  const b0 = (Math.max(0, finiteOr(pHeatNetKw, 0)) + effQIntKw + (1 - SOLAR_ENV_FRACTION) * solKw + gIaWind * outC) / p.cI;
  const b1 = (outC / (p.cE * rEaEff)) + (SOLAR_ENV_FRACTION * solKw) / p.cE;

  if (dt <= 1e-9) {
    return {
      phi: [[1, 0], [0, 1]],
      g: [0, 0],
    };
  }

  const tr = -(a11 + a22);
  const det = a11 * a22 - a12 * a21; // Strictly > 0: 1 / (cI * cE * rIe * rEaEff)
  const disc = Math.max(0, tr * tr - 4 * det);
  const s = Math.sqrt(disc);

  let phi00;
  let phi01;
  let phi10;
  let phi11;

  if (s < 1e-10) {
    // Degenerate repeated eigenvalue fallback: exp(lam*dt) * (I + dt*(A - lam*I))
    const lam = tr / 2;
    const e = Math.exp(lam * dt);
    phi00 = e * (1 + dt * (-a11 - lam));
    phi01 = e * (dt * a12);
    phi10 = e * (dt * a21);
    phi11 = e * (1 + dt * (-a22 - lam));
  } else {
    const lam1 = (tr + s) / 2;
    const lam2 = (tr - s) / 2;
    const e1 = Math.exp(lam1 * dt);
    const e2 = Math.exp(lam2 * dt);
    const alpha1 = (e1 - e2) / s;
    const alpha0 = (lam1 * e2 - lam2 * e1) / s;
    phi00 = alpha0 - alpha1 * a11;
    phi01 = alpha1 * a12;
    phi10 = alpha1 * a21;
    phi11 = alpha0 - alpha1 * a22;
  }

  // Exact analytical integral g = A^{-1} * (Phi - I) * b
  // A^{-1} = (1 / det) * [[-a22, -a12], [-a21, -a11]]
  const m00 = phi00 - 1;
  const m01 = phi01;
  const m10 = phi10;
  const m11 = phi11 - 1;

  const invDet = 1 / Math.max(1e-12, det);
  const inv00 = -a22 * invDet;
  const inv01 = -a12 * invDet;
  const inv10 = -a21 * invDet;
  const inv11 = -a11 * invDet;

  // M2 = A^{-1} * (Phi - I)
  const k00 = inv00 * m00 + inv01 * m10;
  const k01 = inv00 * m01 + inv01 * m11;
  const k10 = inv10 * m00 + inv11 * m10;
  const k11 = inv10 * m01 + inv11 * m11;

  return {
    phi: [[phi00, phi01], [phi10, phi11]],
    g: [k00 * b0 + k01 * b1, k10 * b0 + k11 * b1],
  };
}

/**
 * Exact closed-form block-triangular 3x3 continuous-discrete discretization for augmented state
 * x = [T_i, T_e, q_dist]^T where unmeasured internal-gain anomaly q_dist follows an Ornstein-Uhlenbeck
 * process dq_dist/dt = -(1/tau_d) * q_dist + w_d(t) driving the air node via (1/C_i) * q_dist.
 */
export function discretize3State2R2C(params, {
  dtHours,
  outdoorC,
  pHeatNetKw = 0,
  qSchedKw = null,
  solarWm2 = 0,
  windMult = 1.0,
  tauDistHr = DEFAULT_DISTURBANCE_TAU_HOURS,
  _sanitized = false,
}) {
  const p = _sanitized ? params : sanitizeEkfParams(params);
  const dt = Math.max(0, Number(dtHours) || 0);
  const d2 = discretize2R2CExact(p, {
    dtHours: dt,
    outdoorC,
    pHeatNetKw,
    solarWm2,
    windMult,
    qIntKw: qSchedKw,
    _sanitized: true,
  });
  if (dt <= 1e-9) {
    return {
      phi: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      g: [0, 0, 0],
    };
  }

  const tauD = Math.max(0.25, finiteOr(tauDistHr, DEFAULT_DISTURBANCE_TAU_HOURS));
  const lamD = 1 / tauD;
  const eD = Math.exp(-lamD * dt);
  const wMult = Math.max(0.7, Math.min(2.6, finiteOr(windMult, 1.0)));
  const rTotalCalm = p.rIe + p.rEa;
  const gIaWind = wMult > 1.0 ? (wMult - 1.0) / rTotalCalm : 0;
  const rEaEff = wMult < 1.0 ? Math.max(PARAM_BOUNDS.rEa[0], p.rEa / wMult) : p.rEa;

  const a12 = 1 / (p.cI * p.rIe);
  const a11 = a12 + gIaWind / p.cI;
  const a21 = 1 / (p.cE * p.rIe);
  const a22 = a21 + 1 / (p.cE * rEaEff);

  // Solve (A_2 + lamD * I) * c = (Phi_2(dt) - exp(-lamD*dt)*I) * [1/cI, 0]^T
  const m00 = -a11 + lamD;
  const m01 = a12;
  const m10 = a21;
  const m11 = -a22 + lamD;
  const detM = m00 * m11 - m01 * m10;
  const rhs0 = (d2.phi[0][0] - eD) / p.cI;
  const rhs1 = d2.phi[1][0] / p.cI;

  let c0;
  let c1;
  if (Math.abs(detM) > 1e-7) {
    c0 = (m11 * rhs0 - m01 * rhs1) / detM;
    c1 = (-m10 * rhs0 + m00 * rhs1) / detM;
  } else {
    // Near-resonance analytic fallback: 8-panel Simpson quadrature over [0, dt]
    const nSub = 8;
    const h = dt / nSub;
    c0 = 0;
    c1 = 0;
    for (let j = 0; j <= nSub; j++) {
      const s = j * h;
      const wSimp = (j === 0 || j === nSub) ? 1 : (j % 2 === 1 ? 4 : 2);
      const dSub = discretize2R2CExact(p, {
        dtHours: dt - s,
        outdoorC,
        pHeatNetKw: 0,
        solarWm2: 0,
        windMult: wMult,
        qIntKw: 0,
        _sanitized: true,
      });
      const coeff = (wSimp * (h / 3) * Math.exp(-lamD * s)) / p.cI;
      c0 += dSub.phi[0][0] * coeff;
      c1 += dSub.phi[1][0] * coeff;
    }
  }

  return {
    phi: [
      [d2.phi[0][0], d2.phi[0][1], c0],
      [d2.phi[1][0], d2.phi[1][1], c1],
      [0, 0, eD],
    ],
    g: [d2.g[0], d2.g[1], 0],
  };
}

/**
 * Create an initial EKF filter state from a starting air temperature & outdoor temperature.
 */
export function createEkfState({
  tAirC = 19.5,
  outdoorC = 7.0,
  ts = Date.now(),
  params = null,
  infoMatrix = null,
  qDistKw = 0,
  qEmitKw = 0,
  enableDisturbance = false,
  _sanitized = false,
} = {}) {
  const p = _sanitized && params ? params : sanitizeEkfParams(params || {});
  const rFrac = p.rEa / (p.rIe + p.rEa);
  const initTs = Math.round(Number(ts || Date.now()));
  const hasAir = tAirC != null && Number.isFinite(Number(tAirC));
  const airVal = hasAir ? Number(tAirC) : 19.5;
  // Steady-state initial wall temperature sits between outdoor and indoor air weighted by R_ea / (R_ie + R_ea)
  const initTEnv = outdoorC + rFrac * (airVal - outdoorC);
  const initQDist = finiteOr(qDistKw, 0);
  const initQEmit = Math.max(0, finiteOr(qEmitKw, 0));
  const initP = enableDisturbance
    ? [[0.16, 0.04, 0], [0.04, 1.5, 0], [0, 0, 0.16]]
    : [[0.16, 0.04], [0.04, 1.5]];
  return {
    ts: initTs,
    lastObsTs: hasAir ? initTs : null,
    tAir: airVal,
    tEnv: Number(initTEnv.toFixed(3)),
    qDistKw: Number(initQDist.toFixed(4)),
    qEmitKw: Number(initQEmit.toFixed(4)),
    P: initP,
    params: p,
    infoMatrix: infoMatrix || null,
    lastInnovationC: 0,
    lastInnovationZ: 0,
    vttMouldIndex: 0,
    vttDryHours: 0,
    vttUpdatedTs: initTs,
  };
}

/**
 * Single continuous-discrete Kalman Predict + Joseph-Form Measurement Update step.
 * When `enableDisturbance: true`, runs the exact 3-state augmented observer [T_air, T_env, qDistKw]
 * to track unscheduled internal heat gains/losses without polluting offline parameter identification.
 */
export function stepEkf2R2C(prevState, obs, paramsOverride = null, {
  flatProfile = {},
  sensorQuantC = 0.05,
  enableDisturbance = false,
  tauDistHr = DEFAULT_DISTURBANCE_TAU_HOURS,
  _sanitized = false,
} = {}) {
  const rawP = paramsOverride || prevState?.params || {};
  const p = _sanitized ? rawP : sanitizeEkfParams(rawP);
  const obsTs = Math.round(Number(obs?.ts ?? Date.now()));
  const outdoorC = finiteOr(obs?.outdoorC, 7.0);
  const solarWm2 = Math.max(0, finiteOr(obs?.solarWm2, 0));
  const pHeatNetKw = Math.max(0, finiteOr(obs?.pHeatNetKw, 0));
  const obsQIntKw = obs?.qIntKw != null && Number.isFinite(Number(obs.qIntKw)) ? Number(obs.qIntKw) : null;

  let windMult = finiteOr(obs?.windMult, null);
  if (windMult === null) {
    const wKmh = finiteOr(obs?.windKmh, 0);
    const wDir = obs?.windDir != null && Number.isFinite(Number(obs.windDir)) ? Number(obs.windDir) : null;
    windMult = computeWindHeatLossMultiplier(wKmh, wDir, { ...flatProfile, windLossSensitivity: p.kWind }).windHeatLossMultiplier;
  }

  const baseState = prevState && Number.isFinite(prevState.tAir) && Number.isFinite(prevState.tEnv)
    ? prevState
    : createEkfState({ tAirC: finiteOr(obs?.tAirObs, 19.5), outdoorC, ts: obsTs, params: p, enableDisturbance });
  const nextQEmitKw = obs?.qEmitKw != null && Number.isFinite(Number(obs.qEmitKw))
    ? Number(Math.max(0, Number(obs.qEmitKw)).toFixed(4))
    : Number(Math.max(0, finiteOr(baseState.qEmitKw, 0)).toFixed(4));

  const dtHours = Math.max(0, Math.min(24, (obsTs - (baseState.ts || obsTs)) / 3600000));
  const qAir = dtHours > 0 ? 0.06 * 2.5 * (1 - Math.exp(-dtHours / 2.5)) : 0;
  const qEnv = dtHours > 0 ? 0.015 * 12.0 * (1 - Math.exp(-dtHours / 12.0)) : 0;
  const tAirObs = obs?.tAirObs != null && Number.isFinite(Number(obs.tAirObs)) ? Number(obs.tAirObs) : null;
  const quantVar = (sensorQuantC * sensorQuantC) / 12;
  const measR = Math.max(0.004, quantVar + 0.008); // ~0.09°C std floor

  if (enableDisturbance) {
    const { minQDistKw, maxQDistKw } = resolveDisturbanceBounds(flatProfile);
    const tauD = Math.max(0.25, finiteOr(tauDistHr, DEFAULT_DISTURBANCE_TAU_HOURS));
    const qDist0 = clamp(finiteOr(baseState.qDistKw, 0), minQDistKw, maxQDistKw);
    const { phi, g } = discretize3State2R2C(p, {
      dtHours,
      outdoorC,
      pHeatNetKw,
      qSchedKw: obsQIntKw,
      solarWm2,
      windMult,
      tauDistHr: tauD,
      _sanitized: true,
    });

    // 1. State Predict: x^- = Phi_3 * x + g_3
    const x0Pred = phi[0][0] * baseState.tAir + phi[0][1] * baseState.tEnv + phi[0][2] * qDist0 + g[0];
    const x1Pred = phi[1][0] * baseState.tAir + phi[1][1] * baseState.tEnv + phi[1][2] * qDist0 + g[1];
    const x2Pred = clamp(phi[2][2] * qDist0, minQDistKw, maxQDistKw);

    // 2. Covariance Predict (auto-upgrades legacy 2x2 P to 3x3 seamlessly)
    const rawCov = Array.isArray(baseState.P) ? baseState.P : [[0.16, 0.04], [0.04, 1.5]];
    const is3x3 = rawCov.length >= 3 && Array.isArray(rawCov[2]) && rawCov[2].length >= 3;
    const P = [
      [Number(rawCov[0]?.[0]) || 0.16, Number(rawCov[0]?.[1]) || 0, is3x3 ? (Number(rawCov[0]?.[2]) || 0) : 0],
      [Number(rawCov[1]?.[0]) || 0, Number(rawCov[1]?.[1]) || 1.5, is3x3 ? (Number(rawCov[1]?.[2]) || 0) : 0],
      [is3x3 ? (Number(rawCov[2]?.[0]) || 0) : 0, is3x3 ? (Number(rawCov[2]?.[1]) || 0) : 0, is3x3 ? Math.max(1e-6, Number(rawCov[2]?.[2]) || 0.16) : 0.16],
    ];

    const fp = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        fp[r][c] = phi[r][0] * P[0][c] + phi[r][1] * P[1][c] + phi[r][2] * P[2][c];
      }
    }
    const pm = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        pm[r][c] = fp[r][0] * phi[c][0] + fp[r][1] * phi[c][1] + fp[r][2] * phi[c][2];
      }
    }
    const isOpenWindow = obs?.reason === "open_window";
    // Damp disturbance process noise during unmetered relay-TPI heating (or relay-TPI boiler bus with residual hydronic lag)
    const qDistScale = isOpenWindow
      ? 0.10
      : ((pHeatNetKw > 0.05 && !obs?.hasMeasuredHeat)
          ? 0.25
          : ((pHeatNetKw > 0.4 && obs?.isRelayTpiBus) ? 0.50 : 1.0));
    const qDistVar = dtHours > 0 ? (0.20 * qDistScale) * (tauD / 2) * (1 - Math.exp((-2 * dtHours) / tauD)) : 0;
    pm[0][0] = Math.max(1e-6, pm[0][0] + qAir);
    pm[1][1] = Math.max(1e-6, pm[1][1] + qEnv);
    pm[2][2] = Math.max(1e-6, pm[2][2] + qDistVar);
    for (let r = 0; r < 3; r++) {
      for (let c = r + 1; c < 3; c++) {
        const sym = 0.5 * (pm[r][c] + pm[c][r]);
        pm[r][c] = sym;
        pm[c][r] = sym;
      }
    }

    if (tAirObs === null) {
      return {
        state: {
          ...baseState,
          ts: obsTs,
          lastObsTs: baseState.lastObsTs ?? null,
          tAir: x0Pred,
          tEnv: x1Pred,
          qDistKw: Number(x2Pred.toFixed(4)),
          qEmitKw: nextQEmitKw,
          P: pm,
          params: p,
        },
        predictedAirC: x0Pred,
        predictedEnvC: x1Pred,
        predictedQDistKw: x2Pred,
        innovationC: 0,
        innovationVar: pm[0][0],
        innovationZ: 0,
        nll: 0,
      };
    }

    // 3. Measurement Update (H = [1, 0, 0])
    const innovationC = tAirObs - x0Pred;
    const S = Math.max(1e-6, pm[0][0] + measR);
    const innovationZ = innovationC / Math.sqrt(S);
    const nll = 0.5 * (Math.log(2 * Math.PI * S) + (innovationC * innovationC) / S);

    const huberScale = Math.abs(innovationZ) > 4.0 ? (4.0 / Math.abs(innovationZ)) : 1.0;
    const K = [
      (pm[0][0] / S) * huberScale,
      (pm[1][0] / S) * huberScale,
      isOpenWindow ? 0 : (pm[2][0] / S) * huberScale,
    ];

    const x0Post = x0Pred + K[0] * innovationC;
    const x1Post = x1Pred + K[1] * innovationC;
    const x2Post = clamp(x2Pred + K[2] * innovationC, minQDistKw, maxQDistKw);

    // Joseph-form 3x3 covariance update: P+ = (I - K H) P- (I - K H)^T + K R K^T
    const ikh = [
      [1 - K[0], 0, 0],
      [-K[1], 1, 0],
      [-K[2], 0, 1],
    ];
    const tmp = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        tmp[r][c] = ikh[r][0] * pm[0][c] + ikh[r][1] * pm[1][c] + ikh[r][2] * pm[2][c];
      }
    }
    const postP = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        postP[r][c] = tmp[r][0] * ikh[c][0] + tmp[r][1] * ikh[c][1] + tmp[r][2] * ikh[c][2] + K[r] * measR * K[c];
      }
    }
    for (let r = 0; r < 3; r++) {
      postP[r][r] = Math.max(1e-6, postP[r][r]);
      for (let c = r + 1; c < 3; c++) {
        const sym = 0.5 * (postP[r][c] + postP[c][r]);
        postP[r][c] = sym;
        postP[c][r] = sym;
      }
    }

    return {
      state: {
        ...baseState,
        ts: obsTs,
        lastObsTs: obsTs,
        tAir: x0Post,
        tEnv: x1Post,
        qDistKw: Number(x2Post.toFixed(4)),
        qEmitKw: nextQEmitKw,
        P: postP,
        params: p,
        lastInnovationC: Number(innovationC.toFixed(3)),
        lastInnovationZ: Number(innovationZ.toFixed(2)),
      },
      predictedAirC: x0Pred,
      predictedEnvC: x1Pred,
      predictedQDistKw: x2Pred,
      innovationC,
      innovationVar: S,
      innovationZ,
      nll,
    };
  }

  const { phi, g } = discretize2R2CExact(p, {
    dtHours,
    outdoorC,
    pHeatNetKw,
    solarWm2,
    windMult,
    qIntKw: obsQIntKw,
    _sanitized: true,
  });

  // 1. State Predict: x^- = Phi * x + g
  const x0Pred = phi[0][0] * baseState.tAir + phi[0][1] * baseState.tEnv + g[0];
  const x1Pred = phi[1][0] * baseState.tAir + phi[1][1] * baseState.tEnv + g[1];

  // 2. Covariance Predict: P^- = Phi * P * Phi^T + Q(dt)
  const P = Array.isArray(baseState.P) ? baseState.P : [[0.16, 0.04], [0.04, 1.5]];
  const p00 = Number(P[0][0]) || 0.16;
  const p01 = Number(P[0][1]) || 0;
  const p10 = Number(P[1][0]) || 0;
  const p11 = Number(P[1][1]) || 1.5;

  const fp00 = phi[0][0] * p00 + phi[0][1] * p10;
  const fp01 = phi[0][0] * p01 + phi[0][1] * p11;
  const fp10 = phi[1][0] * p00 + phi[1][1] * p10;
  const fp11 = phi[1][0] * p01 + phi[1][1] * p11;

  const pm00 = Math.max(1e-6, fp00 * phi[0][0] + fp01 * phi[0][1] + qAir);
  const pm01 = fp00 * phi[1][0] + fp01 * phi[1][1];
  const pm10 = fp10 * phi[0][0] + fp11 * phi[0][1];
  const pm11 = Math.max(1e-6, fp10 * phi[1][0] + fp11 * phi[1][1] + qEnv);

  // If no valid air temperature measurement (prediction-only step), return prior directly without advancing lastObsTs
  if (tAirObs === null) {
    return {
      state: {
        ...baseState,
        ts: obsTs,
        lastObsTs: baseState.lastObsTs ?? null,
        tAir: x0Pred,
        tEnv: x1Pred,
        qDistKw: finiteOr(baseState.qDistKw, 0),
        qEmitKw: nextQEmitKw,
        P: [[pm00, (pm01 + pm10) / 2], [(pm01 + pm10) / 2, pm11]],
        params: p,
      },
      predictedAirC: x0Pred,
      predictedEnvC: x1Pred,
      innovationC: 0,
      innovationVar: pm00,
      innovationZ: 0,
      nll: 0,
    };
  }

  // 3. Measurement Update (H = [1, 0])
  const innovationC = tAirObs - x0Pred;
  const S = Math.max(1e-6, pm00 + measR);
  const innovationZ = innovationC / Math.sqrt(S);
  const nll = 0.5 * (Math.log(2 * Math.PI * S) + (innovationC * innovationC) / S);

  // Robust Huber-like gain damping on extreme sensor spikes (|z| > 4, e.g., sudden open window draught)
  const huberScale = Math.abs(innovationZ) > 4.0 ? (4.0 / Math.abs(innovationZ)) : 1.0;
  const k0 = (pm00 / S) * huberScale;
  const k1 = (pm10 / S) * huberScale;

  const x0Post = x0Pred + k0 * innovationC;
  const x1Post = x1Pred + k1 * innovationC;

  // Joseph-form covariance update: P+ = (I - K H) P- (I - K H)^T + K R K^T
  const a0 = 1 - k0;
  const post00 = Math.max(1e-6, a0 * a0 * pm00 + k0 * k0 * measR);
  const post01 = a0 * (-k1 * pm00 + pm01) + k0 * k1 * measR;
  const post11 = Math.max(1e-6, k1 * k1 * pm00 - 2 * k1 * pm01 + pm11 + k1 * k1 * measR);

  return {
    state: {
      ...baseState,
      ts: obsTs,
      lastObsTs: obsTs,
      tAir: x0Post,
      tEnv: x1Post,
      qDistKw: finiteOr(baseState.qDistKw, 0),
      qEmitKw: nextQEmitKw,
      P: [[post00, post01], [post01, post11]],
      params: p,
      lastInnovationC: Number(innovationC.toFixed(3)),
      lastInnovationZ: Number(innovationZ.toFixed(2)),
    },
    predictedAirC: x0Pred,
    predictedEnvC: x1Pred,
    innovationC,
    innovationVar: S,
    innovationZ,
    nll,
  };
}

/**
 * Estimate instantaneous net thermal heating input (kW) delivered into the air node for a telemetry reading.
 * When Matter PIHeatingDemand is absent (e.g. tado° X), blends weather-dependent steady-state maintenance load
 * at target setpoint so mild and freezing winter days are not given identical constant TPI power.
 */
export function estimateNetHeatingPowerKw(reading, {
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  params = null,
  boilerTelemetry = null,
  qIntKw = null,
  _cached = null,
} = {}) {
  if (!reading || reading.mode === "off" || reading.reason === "open_window" || reading.reason === "system_off") {
    return 0;
  }
  const specs = _cached?.specs || resolveBoilerSpecs(energyCfg);
  const flowC = _cached ? _cached.flowC : finiteOr(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC, 58);
  const nomEff = _cached ? _cached.nomEff : (specs.heatingSource === "gas_boiler"
    ? computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100
    : 1.0);
  const maxWarmupNetKw = _cached ? _cached.maxWarmupNetKw : Math.min(specs.maxChKw, Math.max(1.2, specs.warmupGasKw * nomEff));

  // Prefer live ground-truth boiler / heat-pump bus telemetry when healthy
  let activeBusChFlame = false;
  let busMinNetKw = 0;
  if (boilerTelemetry && typeof boilerTelemetry === "object") {
    if (boilerTelemetry.dhwActive || boilerTelemetry.heatingActive === false || !boilerTelemetry.burnerOn) {
      return 0;
    }
    const measFlow = boilerTelemetry.flowTempC != null && Number.isFinite(Number(boilerTelemetry.flowTempC))
      ? Number(boilerTelemetry.flowTempC)
      : (boilerTelemetry.returnTempC != null && Number.isFinite(Number(boilerTelemetry.returnTempC)) ? Number(boilerTelemetry.returnTempC) + 11 : flowC);
    if (boilerTelemetry.thermalKw != null && Number.isFinite(Number(boilerTelemetry.thermalKw)) && Number(boilerTelemetry.thermalKw) > 0) {
      return clamp(Number(boilerTelemetry.thermalKw), 0, Math.max(specs.maxChKw, 45));
    }
    if (
      specs.heatingSource === "heat_pump" &&
      boilerTelemetry.elecKw != null &&
      Number.isFinite(Number(boilerTelemetry.elecKw)) &&
      Number(boilerTelemetry.elecKw) > 0
    ) {
      const outC = finiteOr(reading.outdoor_c, 7);
      const cop = computeHeatPumpCop(outC, measFlow);
      return clamp(Number(boilerTelemetry.elecKw) * cop, 0, Math.max(specs.maxChKw, 45));
    }
    if (
      specs.heatingSource === "electric_direct" &&
      boilerTelemetry.elecKw != null &&
      Number.isFinite(Number(boilerTelemetry.elecKw)) &&
      Number(boilerTelemetry.elecKw) > 0
    ) {
      return clamp(Number(boilerTelemetry.elecKw), 0, Math.max(specs.maxChKw, 45));
    }
    if (boilerTelemetry.modulationPct != null && Number.isFinite(Number(boilerTelemetry.modulationPct))) {
      const pct = clamp(Number(boilerTelemetry.modulationPct), 0, 100);
      const isOt = boilerTelemetry.protocol === "opentherm";
      const grossKw = isOt
        ? specs.minChKw + ((specs.maxChKw - specs.minChKw) * pct) / 100
        : (pct <= 0 ? 0 : Math.max(specs.minChKw, (specs.maxChKw * pct) / 100));
      if (grossKw <= 0) return 0;
      const measEff = specs.heatingSource === "gas_boiler"
        ? computeBoilerCondensingEfficiency(measFlow, {
            controlType: "modulating",
            regime: pct < 40 ? "tpi_maintenance" : "nominal",
            loadRatio: Math.max(0.15, isOt ? grossKw / Math.max(1, specs.maxChKw) : pct / 100),
          }) / 100
        : 1.0;
      return clamp(grossKw * measEff, 0, specs.maxChKw);
    }
    // OpenTherm gateways omitting MsgID 17 (rel_mod_level) still confirm active CH flame (>= minChKw * measEff)
    const minEff = specs.heatingSource === "gas_boiler"
      ? computeBoilerCondensingEfficiency(measFlow, { controlType: "modulating", regime: "tpi_maintenance", loadRatio: 0.25 }) / 100
      : 1.0;
    activeBusChFlame = true;
    busMinNetKw = clamp(specs.minChKw * minEff, 0, specs.maxChKw);
  }

  // Prefer native Matter 513/8 PIHeatingDemand (0..100%) when reported
  if (reading.pi_heating_demand != null && Number.isFinite(Number(reading.pi_heating_demand))) {
    const pct = clamp(Number(reading.pi_heating_demand), 0, 100) / 100;
    return activeBusChFlame && pct > 0 ? Math.max(busMinNetKw, maxWarmupNetKw * pct) : maxWarmupNetKw * pct;
  }

  const heatingInferred = Boolean(reading.heating_inferred) || activeBusChFlame;
  const indoorC = finiteOr(reading.indoor_c, null);
  const targetC = finiteOr(reading.target_c, null);
  if (indoorC === null || targetC === null) return heatingInferred ? Math.max(busMinNetKw, maxWarmupNetKw * 0.5) : 0;

  const gap = targetC - indoorC;
  if (gap <= -0.35 && !heatingInferred) return 0;

  // Smooth TPI proportional duty estimate across [gap -0.25 .. +tpiBandwidthC]
  const bw = Math.max(0.5, finiteOr(specs.tpiBandwidthC, 1.15));
  if (gap >= bw) return Math.max(busMinNetKw, maxWarmupNetKw);
  if (gap > -0.25 || activeBusChFlame) {
    const frac = clamp((gap + 0.25) / (bw + 0.25), 0.08, 1.0);
    // Weather-aware steady-state maintenance estimate when holding near setpoint (-0.25 < gap < 0.35)
    const outdoorC = finiteOr(reading.outdoor_c, null);
    if (gap < 0.35 && outdoorC !== null) {
      const p = _cached && params ? params : (params ? sanitizeEkfParams(params) : null);
      const rTotal = p ? (p.rIe + p.rEa) : (1000 / Math.max(30, finiteOr(energyCfg?.boiler?.calibratedHtcWPerK, 115)));
      const qInt = qIntKw != null && Number.isFinite(Number(qIntKw)) ? Number(qIntKw) : (p ? p.qIntKw : 0.21);
      const solarKw = p ? (Math.max(0, finiteOr(reading.solar_wm2, 0)) * p.aSol) / 1000 : 0;
      const wMult = _cached?.windMult != null
        ? _cached.windMult
        : computeWindHeatLossMultiplier(
            finiteOr(reading.wind_kmh, 0),
            reading.wind_dir != null && Number.isFinite(Number(reading.wind_dir)) ? Number(reading.wind_dir) : null,
            { ...flatProfile, windLossSensitivity: p?.kWind ?? flatProfile?.windLossSensitivity ?? 0.14 }
          ).windHeatLossMultiplier;
      const steadyNetKw = clamp((indoorC - outdoorC) * (wMult / rTotal) - qInt - solarKw, 0, maxWarmupNetKw);
      if (heatingInferred) {
        return Math.max(busMinNetKw, Math.min(maxWarmupNetKw, Math.max(steadyNetKw, maxWarmupNetKw * frac * 0.45)));
      }
      return Math.min(maxWarmupNetKw * frac, steadyNetKw * 0.85);
    }
    const activeFactor = heatingInferred ? Math.max(frac, 0.35) : frac * 0.6;
    return Math.max(busMinNetKw, maxWarmupNetKw * activeFactor);
  }
  return 0;
}

/**
 * Precompute exact hydronic-lagged interval-average CH emitter power (kW) for every reading interval
 * covered by boiler_telemetry rows (O(N+M), independent of 2R2C params so run once per identification).
 */
function precomputeBoilerStepPowers(readings, boilerTelemetry, {
  energyCfg = {},
  flatProfile = {},
  thermal = null,
  boilerProtocol = "ems_esp",
  tauHours = DEFAULT_HYDRONIC_TAU_HOURS,
} = {}) {
  const n = Array.isArray(readings) ? readings.length : 0;
  if (n < 2 || !Array.isArray(boilerTelemetry) || boilerTelemetry.length === 0) return null;

  const specs = resolveBoilerSpecs(energyCfg);
  const defaultFlowC = finiteOr(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC, 58);
  const isOt = boilerProtocol === "opentherm";
  const btValid = [];
  for (const row of boilerTelemetry) {
    if (!row || !Number.isFinite(Number(row.ts))) continue;
    const dhwActive = Boolean(row.dhw_active ?? row.dhwActive);
    const heatingActive = Boolean(row.heating_active ?? row.heatingActive);
    const explicitOff = row.burnerOn === false || row.burner_on === 0;
    const rawMod = row.mod_pct ?? row.modulationPct;
    const hasMod = rawMod != null && rawMod !== "" && Number.isFinite(Number(rawMod));
    const clampedPct = hasMod ? clamp(Number(rawMod), 0, 100) : null;
    const burnerFiring = !explicitOff && (clampedPct == null || clampedPct > 0 || isOt);

    let burnerNetKw = null;
    if (!heatingActive || dhwActive || !burnerFiring) {
      burnerNetKw = 0;
    } else if (clampedPct != null) {
      const grossKw = isOt
        ? specs.minChKw + ((specs.maxChKw - specs.minChKw) * clampedPct) / 100
        : (clampedPct <= 0 ? 0 : Math.max(specs.minChKw, (specs.maxChKw * clampedPct) / 100));
      if (grossKw <= 0) {
        burnerNetKw = 0;
      } else {
        const rawFlow = row.flow_c ?? row.flowTempC;
        const rawRet = row.return_c ?? row.returnTempC;
        const measFlow = (rawFlow != null && Number.isFinite(Number(rawFlow)))
          ? Number(rawFlow)
          : ((rawRet != null && Number.isFinite(Number(rawRet))) ? Number(rawRet) + 11 : defaultFlowC);
        const measEff = specs.heatingSource === "gas_boiler"
          ? computeBoilerCondensingEfficiency(measFlow, {
              controlType: "modulating",
              regime: clampedPct < 40 ? "tpi_maintenance" : "nominal",
              loadRatio: Math.max(0.15, isOt ? grossKw / Math.max(1, specs.maxChKw) : clampedPct / 100),
            }) / 100
          : 1.0;
        burnerNetKw = clamp(grossKw * measEff, 0, specs.maxChKw);
      }
    }
    if (burnerNetKw !== null) {
      btValid.push({ ts: Number(row.ts), burnerNetKw });
    }
  }
  if (btValid.length === 0) return null;
  btValid.sort((a, b) => a.ts - b.ts);

  const stepEmitKw = new Float64Array(n);
  const stepEndEmitKw = new Float64Array(n);
  stepEmitKw.fill(NaN);
  stepEndEmitKw.fill(NaN);

  const MAX_HOLD_MS = 5 * 60 * 1000;
  let bi = 0;
  let lastSample = null;
  let qEmitKw = 0;

  for (let i = 1; i < n; i++) {
    const prevTs = Number(readings[i - 1]?.ts);
    const curTs = Number(readings[i]?.ts);
    const dtMs = curTs - prevTs;
    while (bi < btValid.length && btValid[bi].ts <= prevTs) {
      lastSample = btValid[bi++];
    }
    if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 6 * 3600000) {
      qEmitKw = 0;
      continue;
    }

    let cursor = prevTs;
    let energyKwh = 0;
    let coveredMs = 0;
    while (bi < btValid.length && btValid[bi].ts <= curTs) {
      const ev = btValid[bi++];
      if (ev.ts > cursor) {
        if (lastSample && (ev.ts - lastSample.ts) <= MAX_HOLD_MS) {
          const segMs = ev.ts - cursor;
          const segHr = segMs / 3600000;
          const s = stepHydronicEmitterKw(qEmitKw, lastSample.burnerNetKw, segHr, tauHours);
          qEmitKw = s.nextEmitKw;
          energyKwh += s.avgEmitKw * segHr;
          coveredMs += segMs;
        } else {
          const s = stepHydronicEmitterKw(qEmitKw, 0, (ev.ts - cursor) / 3600000, tauHours);
          qEmitKw = s.nextEmitKw;
        }
      }
      lastSample = ev;
      cursor = ev.ts;
    }

    if (curTs > cursor) {
      if (lastSample && (curTs - lastSample.ts) <= MAX_HOLD_MS) {
        const segMs = curTs - cursor;
        const segHr = segMs / 3600000;
        const s = stepHydronicEmitterKw(qEmitKw, lastSample.burnerNetKw, segHr, tauHours);
        qEmitKw = s.nextEmitKw;
        energyKwh += s.avgEmitKw * segHr;
        coveredMs += segMs;
      } else {
        const s = stepHydronicEmitterKw(qEmitKw, 0, (curTs - cursor) / 3600000, tauHours);
        qEmitKw = s.nextEmitKw;
      }
    }

    if (coveredMs >= dtMs * 0.5) {
      stepEmitKw[i] = energyKwh / (coveredMs / 3600000);
      stepEndEmitKw[i] = qEmitKw;
    }
  }

  return { stepEmitKw, stepEndEmitKw };
}

/**
 * Evaluate joint 2R2C EKF negative log-likelihood (1-step temperature innovations + 30-min space-heat energy fit)
 * over a historical sequence of thermostat readings and optional smart-meter / boiler-bus gas slots.
 */
function evaluateSequenceNll(params, {
  readings,
  meterBySlot = null,
  boilerSlots = null,
  boilerStepPowers = null,
  maxDccGasSlot = -Infinity,
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  diurnalElecKw = null,
  timezone = "Europe/London",
  dynamicInternalGains = false,
  enableDisturbance = false,
}) {
  if (!Array.isArray(readings) || readings.length < 3) {
    return { totalNll: 0, tempNll: 0, energyNll: 0, rmseC: null, energyAccPct: null, evalPoints: 0, endState: null };
  }

  const specs = resolveBoilerSpecs(energyCfg);
  const flowC = finiteOr(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC, 58);
  const isHeatPump = specs.heatingSource === "heat_pump";
  const isElec = specs.heatingSource === "electric_direct";
  const nomEff = isElec ? 1.0 : (isHeatPump ? 1.0 : computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100);
  const maxWarmupNetKw = Math.min(specs.maxChKw, Math.max(1.2, specs.warmupGasKw * nomEff));
  const fpWind = { ...flatProfile, windLossSensitivity: params.kWind };
  const powerCache = { specs, flowC, nomEff, maxWarmupNetKw, windMult: 1.0 };
  const useDynQInt = Boolean(dynamicInternalGains || (Array.isArray(diurnalElecKw) && diurnalElecKw.length === 24));
  const heatingSource = energyCfg?.heatingSource || "gas_boiler";
  const SLOT_MS = 30 * 60 * 1000;
  const isRelayTpiControl = (specs.controlType || "relay_tpi") === "relay_tpi";

  // Build unified energy reference map (DCC slots + zero-lag post-DCC boiler pure-CH slots)
  const hasDcc = meterBySlot instanceof Map && meterBySlot.size > 0;
  const hasBoilerSlots = boilerSlots instanceof Map && boilerSlots.size > 0;
  const hasEnergyRef = (slot) => {
    if (hasDcc && meterBySlot.has(slot)) return true;
    if (hasBoilerSlots && slot > maxDccGasSlot) {
      const bt = boilerSlots.get(slot);
      return Boolean(bt && bt.coveredMs >= 20 * 60000);
    }
    return false;
  };

  let curState = createEkfState({
    tAirC: finiteOr(readings[0].indoor_c, 19.5),
    outdoorC: finiteOr(readings[0].outdoor_c, 7.0),
    ts: readings[0].ts,
    params,
    enableDisturbance,
    _sanitized: true,
  });

  let tempNll = 0;
  let sqErrSum = 0;
  let evalPoints = 0;

  // Track implied space-heat energy per 30-min slot when gas meter or boiler bus is present (telescoping 2-node storage balance)
  const predSlotKwh = new Map();
  const slotSignedNetKwh = new Map();
  const slotEffWeightedHr = new Map();
  const activeSlotMs = new Map();
  const totalSlotMs = new Map();
  let firstEvalTs = null;
  let lastEvalTs = null;

  for (let i = 1; i < readings.length; i++) {
    const prev = readings[i - 1];
    const r = readings[i];
    if (!Number.isFinite(r?.indoor_c) || !Number.isFinite(r?.ts)) continue;
    const dtMs = r.ts - prev.ts;
    if (dtMs <= 0 || dtMs > 6 * 3600000) {
      curState = createEkfState({
        tAirC: r.indoor_c,
        outdoorC: finiteOr(r.outdoor_c, 7),
        ts: r.ts,
        params,
        enableDisturbance,
        _sanitized: true,
      });
      continue;
    }

    const outC = finiteOr(r.outdoor_c, 7.0);
    const wKmh = finiteOr(r.wind_kmh, 0);
    const wDir = r.wind_dir != null && Number.isFinite(Number(r.wind_dir)) ? Number(r.wind_dir) : null;
    const windMult = computeWindHeatLossMultiplier(wKmh, wDir, fpWind).windHeatLossMultiplier;
    const solarWm2 = Math.max(0, finiteOr(r.solar_wm2, 0));
    const stepQIntKw = useDynQInt
      ? computeScheduledInternalGainKw({
          ts: r.ts,
          timezone,
          flatProfile: fpWind,
          params,
          isHome: r.presence_home === 0 ? false : true,
          diurnalElecKw,
          heatingSource,
        })
      : params.qIntKw;

    powerCache.windMult = windMult;
    const measuredEmitKw = boilerStepPowers && Number.isFinite(boilerStepPowers.stepEmitKw[i])
      ? boilerStepPowers.stepEmitKw[i]
      : null;
    const hasMeasuredHeat = measuredEmitKw !== null;
    const pHeatNetKw = hasMeasuredHeat
      ? measuredEmitKw
      : estimateNetHeatingPowerKw(r, {
          flatProfile: fpWind,
          energyCfg,
          thermal,
          params,
          qIntKw: stepQIntKw,
          _cached: powerCache,
        });
    const endEmitKw = hasMeasuredHeat && Number.isFinite(boilerStepPowers.stepEndEmitKw[i])
      ? boilerStepPowers.stepEndEmitKw[i]
      : pHeatNetKw;
    const midTs = Number.isFinite(prev?.ts) ? 0.5 * (prev.ts + r.ts) : r.ts;
    const slot = Math.floor(midTs / SLOT_MS) * SLOT_MS;
    const dtHr = dtMs / 3600000;
    if (firstEvalTs === null) firstEvalTs = prev.ts;
    lastEvalTs = r.ts;

    const prevTAir = curState.tAir;
    const prevTEnv = curState.tEnv;
    const step = stepEkf2R2C(curState, {
      ts: r.ts,
      tAirObs: r.indoor_c,
      outdoorC: outC,
      solarWm2,
      windMult,
      pHeatNetKw,
      qEmitKw: endEmitKw,
      qIntKw: stepQIntKw,
      reason: r.reason || null,
      hasMeasuredHeat,
      isRelayTpiBus: hasMeasuredHeat && isRelayTpiControl,
    }, params, { flatProfile: fpWind, enableDisturbance, _sanitized: true });

    curState = step.state;

    // Exact telescoping 2-node energy conservation across each 30-min slot:
    // Summing Ti + Te ODEs cancels internal R_ie and telescopes internal 2-min quantization noise without per-tick rectification bias
    if (hasEnergyRef(slot) && r.reason !== "open_window") {
      totalSlotMs.set(slot, (totalSlotMs.get(slot) || 0) + dtMs);
      if (pHeatNetKw > 0.05) {
        activeSlotMs.set(slot, (activeSlotMs.get(slot) || 0) + dtMs);
      }
      const rTot = params.rIe + params.rEa;
      const gIaWind = windMult > 1.0 ? (windMult - 1.0) / rTot : 0;
      const rEaEff = windMult < 1.0 ? Math.max(PARAM_BOUNDS.rEa[0], params.rEa / windMult) : params.rEa;
      const tAirMid = 0.5 * (prevTAir + curState.tAir);
      const tEnvMid = 0.5 * (prevTEnv + curState.tEnv);
      const outLossKw = gIaWind * (tAirMid - outC) + (tEnvMid - outC) / rEaEff;
      const dStorageKwh = params.cI * (curState.tAir - prevTAir) + params.cE * (curState.tEnv - prevTEnv);
      const netFluxKwh = (outLossKw - (solarWm2 * params.aSol) / 1000 - stepQIntKw) * dtHr + dStorageKwh;
      const btSlot = hasBoilerSlots ? boilerSlots.get(slot) : null;
      const eff = isHeatPump
        ? computeHeatPumpCop(outC, flowC)
        : ((btSlot && btSlot.coveredMs >= 20 * 60000 && Number.isFinite(btSlot.avgEff)) ? btSlot.avgEff : nomEff);
      slotSignedNetKwh.set(slot, (slotSignedNetKwh.get(slot) || 0) + netFluxKwh);
      slotEffWeightedHr.set(slot, (slotEffWeightedHr.get(slot) || 0) + eff * dtHr);
    }

    // Exclude open-window anomalies from temperature likelihood
    if (r.reason !== "open_window") {
      tempNll += Math.min(25, step.nll);
      sqErrSum += step.innovationC * step.innovationC;
      evalPoints++;
    }
  }

  for (const [slot, signedNet] of slotSignedNetKwh.entries()) {
    const covMs = totalSlotMs.get(slot) || 0;
    const actMs = activeSlotMs.get(slot) || 0;
    const btSlot = hasBoilerSlots ? boilerSlots.get(slot) : null;
    const boilerActive = Boolean(btSlot && btSlot.coveredMs >= 20 * 60000 && btSlot.chKwhEst >= 0.05);
    const avgEff = covMs > 0 ? (slotEffWeightedHr.get(slot) || 0) / (covMs / 3600000) : nomEff;
    const slotNetKwh = (actMs > 0 || boilerActive) ? Math.max(0, signedNet) : 0;
    predSlotKwh.set(slot, slotNetKwh / Math.max(0.5, avgEff));
  }

  // Energy NLL over clean active heating 1-hour pairs (anti-aliased against 30m TPI boundary jitter)
  // Uses exact boiler-bus CH/DHW separation when available, otherwise subtracts learned DHW/hob baseline + Huber loss
  let energyNll = 0;
  let sumAct = 0;
  let sumAbsErr = 0;
  let activeHeatingMeterSlots = 0;
  const learnedDhwWd = Math.max(0, finiteOr(energyCfg?.learned?.nonHeatingWeekdayKwhPerDay, 0)) / 48;
  const learnedDhwWe = Math.max(0, finiteOr(energyCfg?.learned?.nonHeatingWeekendKwhPerDay, learnedDhwWd * 48)) / 48;
  const standbySlotKwh = Math.max(0, finiteOr(energyCfg?.learned?.standbyTrickleKwhPerDay, 0)) / 48;
  if ((hasDcc || hasBoilerSlots) && predSlotKwh.size >= 4) {
    const hourly = new Map();
    for (const [slot, pred] of predSlotKwh.entries()) {
      const cov = totalSlotMs.get(slot) || 0;
      const actMs = activeSlotMs.get(slot) || 0;
      const bt = hasBoilerSlots ? boilerSlots.get(slot) : null;
      const hasFullBt = Boolean(bt && bt.coveredMs >= 20 * 60000);
      if (cov < 20 * 60000 || (actMs < 10 * 60000 && !(hasFullBt && bt.chKwhEst >= 0.08))) continue;

      let actual = null;
      const hasDccSlot = hasDcc && meterBySlot.has(slot);
      if (hasDccSlot) {
        const rawActual = meterBySlot.get(slot);
        if (!Number.isFinite(rawActual) || rawActual < 0) continue;
        if (hasFullBt) {
          if (bt.dhwKwhEst > 0.05) {
            actual = Math.max(0, rawActual - bt.dhwKwhEst - standbySlotKwh);
          } else if (rawActual > (bt.chKwhEst + bt.dhwKwhEst) * 1.35 + 0.35) {
            // Gas-hob cooking spike on top of CH: prefer clean boiler CH measurement
            actual = Math.max(0, bt.chKwhEst);
          } else {
            actual = Math.max(0, rawActual - standbySlotKwh);
          }
        } else {
          const dow = new Date(slot).getUTCDay();
          const nonHeatBaseline = Math.min(rawActual * 0.35, (dow === 0 || dow === 6 ? learnedDhwWe : learnedDhwWd) * 0.35 + standbySlotKwh);
          actual = Math.max(0, rawActual - nonHeatBaseline);
        }
      } else if (hasFullBt && slot > maxDccGasSlot) {
        // Post-DCC zero-lag pure-CH boiler slot: skip heuristic DHW subtraction!
        actual = Math.max(0, bt.chKwhEst);
      } else {
        continue;
      }

      activeHeatingMeterSlots++;
      // Ignore obvious unmodelled outlier spikes (> 2.2x expected + 1.2 kWh)
      if (pred > 0.1 && actual > pred * 2.2 + 1.2) continue;
      const hr = Math.floor(slot / 3600000) * 3600000;
      const cur = hourly.get(hr) || { act: 0, pred: 0, slots: 0 };
      cur.act += actual;
      cur.pred += pred;
      cur.slots++;
      hourly.set(hr, cur);
    }
    const sigmaE = 0.30; // kWh/hr anti-aliased 1h space-heat energy std
    const huberK = 3.5;  // Huber transition (~1.05 kWh/hr) damps shower/bath outliers without flattening systematic HTC mismatch
    for (const h of hourly.values()) {
      if (h.act <= 0.05 && h.pred <= 0.05) continue;
      const err = h.act - h.pred;
      const z = Math.abs(err) / sigmaE;
      const huberNll = z <= huberK ? 0.5 * z * z : huberK * (z - 0.5 * huberK);
      energyNll += 2.0 * huberNll;
      sumAct += h.act;
      sumAbsErr += Math.abs(err);
    }
  }

  const rmseC = evalPoints > 0 ? Math.sqrt(sqErrSum / evalPoints) : null;
  const energyAccPct = sumAct > 1.0 ? clamp(100 * (1 - sumAbsErr / sumAct), 0, 100) : null;
  // Scale high-frequency correlated temperature ticks (~2m) to effective 30-min thermal degrees of freedom (~2/hr)
  const spanHr = (firstEvalTs !== null && lastEvalTs !== null && lastEvalTs > firstEvalTs)
    ? (lastEvalTs - firstEvalTs) / 3600000
    : evalPoints * 0.25;
  const nEffScale = clamp((spanHr * 2.0) / Math.max(1, evalPoints), 0.06, 1.0);
  const effTempNll = tempNll * nEffScale;

  return {
    totalNll: effTempNll + energyNll,
    tempNll: effTempNll,
    rawTempNll: tempNll,
    nEffScale,
    energyNll,
    rmseC: rmseC != null ? Number(rmseC.toFixed(3)) : null,
    energyAccPct: energyAccPct != null ? Number(energyAccPct.toFixed(1)) : null,
    evalPoints,
    activeHeatingMeterSlots,
    endState: curState,
  };
}

/**
 * One-time warm-start history replay into EKF state on v2.6 -> v3.0 upgrade (or cold boot).
 */
export function replayHistoryIntoEkf({
  readings = [],
  boilerTelemetry = [],
  boilerProtocol = "ems_esp",
  params = null,
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  diurnalElecKw = null,
  timezone = "Europe/London",
  dynamicInternalGains = false,
  enableDisturbance = false,
} = {}) {
  const p = sanitizeEkfParams(params || warmStartEkfParams({ flatProfile, energyCfg, thermal }));
  const sorted = (Array.isArray(readings) ? readings : [])
    .filter((r) => r && Number.isFinite(r.ts) && Number.isFinite(r.indoor_c))
    .sort((a, b) => a.ts - b.ts);

  if (sorted.length === 0) {
    return { state: createEkfState({ params: p, enableDisturbance }), rmseC: null, evalPoints: 0 };
  }

  const boilerStepPowers = precomputeBoilerStepPowers(sorted, boilerTelemetry, {
    energyCfg,
    flatProfile,
    thermal,
    boilerProtocol,
  });

  const res = evaluateSequenceNll(p, {
    readings: sorted,
    boilerStepPowers,
    flatProfile,
    energyCfg,
    thermal,
    diurnalElecKw,
    timezone,
    dynamicInternalGains,
    enableDisturbance,
  });
  return {
    state: res.endState || createEkfState({
      tAirC: sorted[sorted.length - 1].indoor_c,
      outdoorC: finiteOr(sorted[sorted.length - 1].outdoor_c, 7),
      ts: sorted[sorted.length - 1].ts,
      params: p,
      enableDisturbance,
    }),
    rmseC: res.rmseC,
    evalPoints: res.evalPoints,
  };
}

/**
 * Event-Driven 2R2C Grey-Box EKF-MLE Parameter Identification with Kulhavy Directional Forgetting
 * and Regularized Fisher Information 95% Credible Intervals.
 *
 * Optimizes in log-parameter space [ln(rIe), ln(rEa), ln(cI), ln(cE), ln(aSol), ln(kWind)]
 * so all physical parameters remain strictly positive and bounded.
 */
export function identifyEkf2R2C({
  readings = [],
  gasMeterReadings = [],
  boilerTelemetry = [],
  boilerProtocol = "ems_esp",
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  priorEkfState = null,
  diurnalElecKw = null,
  timezone = "Europe/London",
  dynamicInternalGains = false,
  now = Date.now(),
  force = false,
} = {}) {
  const minMassRatio = resolveMinEnvelopeMassRatio(flatProfile?.wallConstruction);
  const { minRFrac, maxRFrac } = resolveResistanceSplitBounds(flatProfile?.wallConstruction);
  const warmPrior = warmStartEkfParams({ flatProfile, energyCfg, thermal });
  const rawPriorParams = priorEkfState?.params || energyCfg?.learned?.ekfParams || null;

  const legacyLocked = Array.isArray(priorEkfState?.infoMatrix)
    && priorEkfState.infoMatrix.some((v) => finiteOr(v, 0) > MAX_FISHER_INFO * 1.25);
  const legacyInverted = Boolean(
    rawPriorParams
    && Number.isFinite(Number(rawPriorParams.cI))
    && Number.isFinite(Number(rawPriorParams.cE))
    && Number(rawPriorParams.cE) < Number(rawPriorParams.cI) * minMassRatio * 0.95
  );
  const rawRFrac = (rawPriorParams && Number.isFinite(Number(rawPriorParams.rIe)) && Number.isFinite(Number(rawPriorParams.rEa)))
    ? Number(rawPriorParams.rIe) / Math.max(1e-6, Number(rawPriorParams.rIe) + Number(rawPriorParams.rEa))
    : null;
  const legacyRFracDrifted = rawRFrac != null && (rawRFrac < minRFrac - 0.01 || rawRFrac > maxRFrac + 0.01);
  const resetPriorLock = Boolean(force || legacyLocked || legacyInverted || legacyRFracDrifted);

  const startParams = sanitizeEkfParams(rawPriorParams || warmPrior, { minMassRatio, minRFrac, maxRFrac });
  if (resetPriorLock) {
    // When resetting a drifted/forced state, restore an interior resistance split (at constant rTotal/HTC)
    // and pull severely drifted wind/solar nuisance params back into the physical prior basin so MAP isn't
    // trapped on a constraint wall or in a local kWind/HTC trade-off trough.
    if (legacyRFracDrifted || force) {
      const rTot = startParams.rIe + startParams.rEa;
      const warmRFrac = warmPrior.rIe / Math.max(1e-6, warmPrior.rIe + warmPrior.rEa);
      const safeFrac = clamp(warmRFrac, minRFrac, maxRFrac);
      startParams.rIe = clamp(rTot * safeFrac, PARAM_BOUNDS.rIe[0], PARAM_BOUNDS.rIe[1]);
      startParams.rEa = clamp(rTot - startParams.rIe, PARAM_BOUNDS.rEa[0], PARAM_BOUNDS.rEa[1]);
    }
    if (startParams.kWind < warmPrior.kWind * 0.5) {
      startParams.kWind = clamp(
        Math.sqrt(startParams.kWind * warmPrior.kWind),
        PARAM_BOUNDS.kWind[0],
        PARAM_BOUNDS.kWind[1]
      );
    }
    if (startParams.aSol > warmPrior.aSol * 2.0) {
      startParams.aSol = clamp(warmPrior.aSol, PARAM_BOUNDS.aSol[0], PARAM_BOUNDS.aSol[1]);
    }
  }

  const sorted = (Array.isArray(readings) ? readings : [])
    .filter((r) => r && Number.isFinite(r.ts) && Number.isFinite(r.indoor_c))
    .sort((a, b) => a.ts - b.ts);

  if (sorted.length < 18) {
    const metrics = ekfParamsToPhysicalMetrics(startParams);
    return {
      ok: false,
      reason: "insufficient_readings",
      params: startParams,
      metrics,
      uncertainty: null,
      prequentialRmseC: null,
      prequentialEnergyAccuracyPct: null,
      endState: priorEkfState || createEkfState({ params: startParams, ts: now }),
    };
  }

  const SLOT_MS = 30 * 60 * 1000;
  const isGasHeating = (energyCfg?.heatingSource || "gas_boiler") === "gas_boiler";
  const meterBySlot = new Map();
  let maxDccGasSlot = -Infinity;
  if (isGasHeating) {
    for (const m of (Array.isArray(gasMeterReadings) ? gasMeterReadings : [])) {
      if (!m || !Number.isFinite(m.ts) || !Number.isFinite(m.kwh) || m.kwh < 0) continue;
      const slot = Math.floor(m.ts / SLOT_MS) * SLOT_MS;
      meterBySlot.set(slot, (meterBySlot.get(slot) || 0) + m.kwh);
      if (slot > maxDccGasSlot) maxDccGasSlot = slot;
    }
  }
  const hasBoilerInput = isGasHeating && Array.isArray(boilerTelemetry) && boilerTelemetry.length > 0;
  const boilerSlots = hasBoilerInput
    ? aggregateBoilerTelemetrySlots(boilerTelemetry, { energyCfg, protocol: boilerProtocol, flatProfile })
    : null;
  const boilerStepPowers = hasBoilerInput
    ? precomputeBoilerStepPowers(sorted, boilerTelemetry, { energyCfg, flatProfile, thermal, boilerProtocol })
    : null;

  // 1. Strictly prequential out-of-sample evaluation BEFORE updating parameters!
  // Offline parameter identification ALWAYS keeps enableDisturbance: false so qDistKw never masks HTC/cE/aSol/kWind.
  const seqEvalBase = {
    readings: sorted,
    meterBySlot: meterBySlot.size > 0 ? meterBySlot : null,
    boilerSlots: boilerSlots && boilerSlots.size > 0 ? boilerSlots : null,
    boilerStepPowers,
    maxDccGasSlot,
    flatProfile,
    energyCfg,
    thermal,
    diurnalElecKw,
    timezone,
    dynamicInternalGains,
    enableDisturbance: false,
  };
  const preEval = evaluateSequenceNll(startParams, seqEvalBase);

  // Parameter keys in log space
  const KEYS = ["rIe", "rEa", "cI", "cE", "aSol", "kWind"];
  const toLogVec = (p) => KEYS.map((k) => Math.log(p[k]));
  const fromLogVec = (vec) => {
    const out = { ...startParams };
    for (let i = 0; i < KEYS.length; i++) {
      const k = KEYS[i];
      out[k] = clamp(Math.exp(vec[i]), PARAM_BOUNDS[k][0], PARAM_BOUNDS[k][1]);
    }
    return sanitizeEkfParams(out, { minMassRatio, minRFrac, maxRFrac });
  };
  // Unconstrained local stencil map (box bounds only, zero coupled minRFrac/maxRFrac/minMassRatio projection kinks)
  const fromLogVecUnconstrained = (vec) => {
    const out = { ...startParams };
    for (let i = 0; i < KEYS.length; i++) {
      const k = KEYS[i];
      out[k] = clamp(Math.exp(vec[i]), PARAM_BOUNDS[k][0], PARAM_BOUNDS[k][1]);
    }
    return out;
  };

  // Base Gaussian prior precision in log-space (e.g. sigma_ln = 0.35 -> info = 8.16)
  const basePriorInfo = [6.0, 4.0, 8.0, 6.0, 5.0, 8.0];
  const prevInfo = !resetPriorLock && Array.isArray(priorEkfState?.infoMatrix) && priorEkfState.infoMatrix.length === KEYS.length
    ? priorEkfState.infoMatrix.map((v, i) => clamp(finiteOr(v, basePriorInfo[i]), basePriorInfo[i], MAX_FISHER_INFO))
    : [...basePriorInfo];

  const computeUncertainty = (p, infoVec, h01 = 0) => {
    const stdLog = infoVec.map((info) => 1 / Math.sqrt(Math.max(1e-3, info)));
    const h00 = infoVec[0];
    const h11 = infoVec[1];
    const maxCross = 0.92 * Math.sqrt(Math.max(1e-6, h00 * h11));
    const safeH01 = Number.isFinite(h01) ? clamp(h01, -maxCross, maxCross) : 0;
    const detH = Math.max(1e-6, h00 * h11 - safeH01 * safeH01);
    const cov00 = h11 / detH;
    const cov11 = h00 / detH;
    const cov01 = -safeH01 / detH;
    const m = ekfParamsToPhysicalMetrics(p);
    const rTotal = p.rIe + p.rEa;
    const g0 = p.rIe / rTotal;
    const g1 = p.rEa / rTotal;
    const htcRelVar = Math.max(1e-6, g0 * g0 * cov00 + 2 * g0 * g1 * cov01 + g1 * g1 * cov11);
    return {
      metrics: m,
      uncertainty: {
        htcCi95: Number(Math.max(3, 1.96 * m.htcWPerK * Math.sqrt(htcRelVar)).toFixed(1)),
        cEnvCi95: Number(Math.max(0.1, 1.96 * p.cE * stdLog[3]).toFixed(2)),
        aSolCi95: Number(Math.max(0.1, 1.96 * p.aSol * stdLog[4]).toFixed(2)),
        kWindCi95: Number(Math.max(0.01, 1.96 * p.kWind * stdLog[5]).toFixed(3)),
        infoMatrix: [...infoVec],
      },
    };
  };

  // Measure fractional window overlap with prior identification BEFORE running Fisher/MAP sweeps:
  // falls back to persisted energyCfg.learned.ekfLastIdentifiedAt across service restarts!
  const winStartTs = sorted[0].ts;
  const winEndTs = sorted[sorted.length - 1].ts;
  const winSpanMs = Math.max(1, winEndTs - winStartTs);
  const priorEndTs = finiteOr(
    priorEkfState?.identifiedWindowEndTs,
    finiteOr(energyCfg?.learned?.ekfLastIdentifiedAt, null)
  );
  let freshFraction = 1.0;
  if (!resetPriorLock && priorEndTs != null && priorEndTs > winStartTs) {
    const overlapMs = Math.max(0, Math.min(winEndTs, priorEndTs) - winStartTs);
    freshFraction = clamp(1 - overlapMs / winSpanMs, 0, 1);
  }

  // Static-batch anti-ratchet gate: < 1.5% new telemetry (~< 5h on a 14d window) preserves parameters identically (0.00% drift)
  const { minQDistKw, maxQDistKw } = resolveDisturbanceBounds(flatProfile);
  const carryQDistKw = clamp(finiteOr(priorEkfState?.qDistKw, 0), minQDistKw, maxQDistKw);
  const preserve3x3Cov = (baseP) => {
    const pPrior = priorEkfState?.P;
    if (!Array.isArray(pPrior) || pPrior.length < 3 || !Array.isArray(pPrior[2])) return baseP;
    const b00 = Number(baseP?.[0]?.[0]) || 0.16;
    const b01 = Number(baseP?.[0]?.[1]) || 0;
    const b11 = Number(baseP?.[1]?.[1]) || 1.5;
    const p02 = Number(pPrior[0]?.[2]) || 0;
    const p12 = Number(pPrior[1]?.[2]) || 0;
    const p22 = Math.max(1e-6, Number(pPrior[2]?.[2]) || 0.09);
    return [[b00, b01, p02], [b01, b11, p12], [p02, p12, p22]];
  };

  if (!resetPriorLock && freshFraction < 0.015) {
    const prevCross = finiteOr(priorEkfState?.lastCrossHessian, 0);
    const { metrics, uncertainty } = computeUncertainty(startParams, prevInfo, prevCross);
    const rawEnd = preEval.endState || createEkfState({ params: startParams, ts: now });
    const endState = {
      ...rawEnd,
      qDistKw: Number(carryQDistKw.toFixed(4)),
      P: preserve3x3Cov(rawEnd.P),
      params: startParams,
      infoMatrix: prevInfo,
      identifiedWindowEndTs: Math.max(priorEndTs ?? 0, winEndTs),
      lastCrossHessian: prevCross,
      vttMouldIndex: priorEkfState?.vttMouldIndex ?? 0,
      vttDryHours: priorEkfState?.vttDryHours ?? 0,
      vttUpdatedTs: priorEkfState?.vttUpdatedTs ?? now,
    };
    return {
      ok: true,
      skippedStaticBatch: true,
      params: startParams,
      metrics,
      uncertainty,
      prequentialRmseC: preEval.rmseC,
      prequentialEnergyAccuracyPct: preEval.energyAccPct,
      postRmseC: preEval.rmseC,
      postEnergyAccuracyPct: preEval.energyAccPct,
      evalPoints: preEval.evalPoints,
      endState,
      identifiedAt: priorEndTs ?? now,
    };
  }

  const phiPrior = toLogVec(startParams);
  const phiWarm = toLogVec(warmPrior);

  // Measure batch Fisher information diagonal around phiPrior BEFORE optimization
  // so Kulhavy directional forgetting knows which parameter directions are actually excited!
  const evalDataNll = (vec) => evaluateSequenceNll(fromLogVec(vec), seqEvalBase).totalNll;
  const evalDataNllUnconstrained = (vec) => evaluateSequenceNll(fromLogVecUnconstrained(vec), seqEvalBase).totalNll;

  // Detect non-heating summer regime BEFORE Fisher evaluation so frozen directions skip redundant NLL passes:
  // freeze thermal resistances (rIe, rEa) & wind sensitivity so unmodelled summer open windows never erode winter HTC!
  let activeHeatCount = 0;
  let absDtSum = 0;
  let dtCount = 0;
  for (const r of sorted) {
    if (r.heating_inferred || (r.pi_heating_demand != null && Number(r.pi_heating_demand) > 5)) activeHeatCount++;
    if (Number.isFinite(r.outdoor_c)) {
      absDtSum += Math.abs(r.indoor_c - r.outdoor_c);
      dtCount++;
    }
  }
  const heatingFrac = activeHeatCount / Math.max(1, sorted.length);
  const avgAbsDt = dtCount > 0 ? absDtSum / dtCount : 10;
  // Check ACTIVE space-heating meter slots (not raw meterBySlot.size, which contains 672 zero/cooking slots on smart-meter homes!)
  const isSummerNonHeating = heatingFrac < 0.03 && avgAbsDt < 6.5 && (preEval.activeHeatingMeterSlots || 0) < 4;

  const baseDataNll = preEval.totalNll;
  const hStep = 0.04;
  const batchFisherDiag = new Array(KEYS.length).fill(0);
  const gradDiag = new Array(KEYS.length).fill(0);

  for (let i = 0; i < KEYS.length; i++) {
    if (isSummerNonHeating && (i === 0 || i === 1 || i === 5)) continue;
    const k = KEYS[i];
    const vp = [...phiPrior];
    const vm = [...phiPrior];
    vp[i] += hStep;
    vm[i] -= hStep;
    const pp = fromLogVecUnconstrained(vp);
    const pm = fromLogVecUnconstrained(vm);
    const dp = Math.log(pp[k]) - phiPrior[i];
    const dm = phiPrior[i] - Math.log(pm[k]);
    const fp = evalDataNllUnconstrained(vp);
    const fm = evalDataNllUnconstrained(vm);
    // Avoid artificial 1/h^2 boundary-kink curvature explosion when a parameter hits an outer PARAM_BOUNDS limit
    if (dp >= hStep * 0.5 && dm >= hStep * 0.5) {
      const curvv = (fp - 2 * baseDataNll + fm) / (hStep * hStep);
      batchFisherDiag[i] = Math.max(0, Number.isFinite(curvv) ? curvv : 0);
    } else {
      batchFisherDiag[i] = 0;
    }
    const denom = Math.max(1e-4, dp + dm);
    gradDiag[i] = (fp - fm) / denom;
  }

  const freshFisherDiag = batchFisherDiag.map((f) => f * freshFraction);

  // Directional Forgetting: retain 100% prior information along unexcited directions!
  // Only apply mild forgetting (max 15%) along directions with genuinely NEW batch excitation.
  const FORGET_RATE = 0.15;
  const retainedPriorInfo = prevInfo.map((info, i) => {
    if (isSummerNonHeating && (i === 0 || i === 1 || i === 5)) return info;
    const excitation = freshFisherDiag[i] / (freshFisherDiag[i] + info + 1e-6);
    const retained = info * (1 - FORGET_RATE * excitation);
    return Math.max(basePriorInfo[i], retained);
  });

  // Penalized MAP objective: exact overlap-weighted batch NLL + prior precision + structural ratio anchors
  // (rIe/rEa resistance split, cE/cI mass ratio, aSol, and kWind; total HTC = 1000/(rIe+rEa) stays 100% unanchored!)
  const dataWeight = resetPriorLock ? 1.0 : freshFraction;
  const warmRFracLog = phiWarm[0] - phiWarm[1];
  const warmRatioLog = phiWarm[3] - phiWarm[2];
  const objective = (vec) => {
    let pen = 0;
    for (let i = 0; i < KEYS.length; i++) {
      const d = vec[i] - phiPrior[i];
      pen += 0.5 * retainedPriorInfo[i] * d * d;
    }
    const dRFracAnchor = (vec[0] - vec[1]) - warmRFracLog;
    const dRatioAnchor = (vec[3] - vec[2]) - warmRatioLog;
    const dSolAnchor = vec[4] - phiWarm[4];
    const dWindAnchor = vec[5] - phiWarm[5];
    const structPen = 0.5 * (
      8.0 * dRFracAnchor * dRFracAnchor +
      1.5 * dRatioAnchor * dRatioAnchor +
      4.0 * dSolAnchor * dSolAnchor +
      3.0 * dWindAnchor * dWindAnchor
    );
    return dataWeight * evalDataNll(vec) + pen + structPen;
  };

  // Bounded damped coordinate Gauss-Newton + pattern refinement (fast, deterministic)
  // Always keep bestVec projected inside the feasible cone so constraint clamping never distorts rTotal or Fisher diffs!
  const projectVec = (vec) => toLogVec(fromLogVec(vec));
  let bestVec = projectVec(phiPrior);
  let bestObj = objective(bestVec);

  for (let pass = 0; pass < 3; pass++) {
    const stepSize = pass === 0 ? 0.14 : pass === 1 ? 0.06 : 0.025;
    let improved = false;

    // Joint (rIe, rEa) scale step moves HTC directly along constant rIe/rEa ridge
    if (!isSummerNonHeating) {
      const vp = [...bestVec];
      const vm = [...bestVec];
      vp[0] += stepSize; vp[1] += stepSize;
      vm[0] -= stepSize; vm[1] -= stepSize;
      const op = objective(vp);
      const om = objective(vm);
      const denom = op - 2 * bestObj + om;
      const maxJointDelta = pass === 0 ? stepSize * 3.0 : stepSize * 1.5;
      if (denom > 1e-4) {
        const delta = clamp(-0.5 * stepSize * (op - om) / denom, -maxJointDelta, maxJointDelta);
        const vq = [...bestVec];
        vq[0] += delta; vq[1] += delta;
        const oq = objective(vq);
        if (oq < bestObj && oq <= op && oq <= om) {
          bestVec = projectVec(vq);
          bestObj = oq;
          improved = true;
        } else if (op < bestObj && op <= om) {
          bestVec = projectVec(vp); bestObj = op; improved = true;
        } else if (om < bestObj) {
          bestVec = projectVec(vm); bestObj = om; improved = true;
        }
      } else if (op < bestObj && op <= om) {
        bestVec = projectVec(vp); bestObj = op; improved = true;
      } else if (om < bestObj) {
        bestVec = projectVec(vm); bestObj = om; improved = true;
      }
    }

    for (let i = 0; i < KEYS.length; i++) {
      // Freeze winter resistance/wind parameters during zero-heating summer batches
      if (isSummerNonHeating && (i === 0 || i === 1 || i === 5)) continue;
      // Skip completely unexcited directions
      if (batchFisherDiag[i] < 0.25 && Math.abs(gradDiag[i]) < 0.5) continue;

      const vp = [...bestVec];
      const vm = [...bestVec];
      vp[i] += stepSize;
      vm[i] -= stepSize;
      const op = objective(vp);
      const om = objective(vm);

      // Quadratic interpolation along coordinate i when convex
      const denom = op - 2 * bestObj + om;
      if (denom > 1e-4) {
        const delta = clamp(-0.5 * stepSize * (op - om) / denom, -stepSize * 1.5, stepSize * 1.5);
        const vq = [...bestVec];
        vq[i] += delta;
        const oq = objective(vq);
        if (oq < bestObj && oq <= op && oq <= om) {
          bestVec = projectVec(vq);
          bestObj = oq;
          improved = true;
          continue;
        }
      }
      if (op < bestObj && op <= om) {
        bestVec = projectVec(vp);
        bestObj = op;
        improved = true;
      } else if (om < bestObj) {
        bestVec = projectVec(vm);
        bestObj = om;
        improved = true;
      }
    }
    if (!improved) break;
  }

  const nextParams = fromLogVec(bestVec);
  bestVec = toLogVec(nextParams);
  const postEval = evaluateSequenceNll(nextParams, seqEvalBase);

  // Update posterior information matrix using Laplace Fisher curvature evaluated at the converged MAP optimum `bestVec`
  // (reuses batchFisherDiag when parameters barely moved to avoid redundant passes on converged/summer windows).
  const postDataNll = postEval.totalNll;
  const maxMove = Math.max(...KEYS.map((k, i) => Math.abs(Math.log(nextParams[k]) - phiPrior[i])));
  const postFisherDiag = new Array(KEYS.length).fill(0);
  if (maxMove < 0.03) {
    for (let i = 0; i < KEYS.length; i++) postFisherDiag[i] = batchFisherDiag[i];
  } else {
    for (let i = 0; i < KEYS.length; i++) {
      if (isSummerNonHeating && (i === 0 || i === 1 || i === 5)) continue;
      const k = KEYS[i];
      const baseLog = Math.log(nextParams[k]);
      const vp = [...bestVec];
      const vm = [...bestVec];
      vp[i] = baseLog + hStep;
      vm[i] = baseLog - hStep;
      const pp = fromLogVecUnconstrained(vp);
      const pm = fromLogVecUnconstrained(vm);
      const dp = Math.log(pp[k]) - baseLog;
      const dm = baseLog - Math.log(pm[k]);
      let curvv = 0;
      if (dp >= hStep * 0.5 && dm >= hStep * 0.5) {
        curvv = (evalDataNllUnconstrained(vp) - 2 * postDataNll + evalDataNllUnconstrained(vm)) / (hStep * hStep);
      } else if (dp >= hStep * 0.5) {
        const vp2 = [...bestVec];
        vp2[i] = baseLog + 2 * hStep;
        curvv = (evalDataNllUnconstrained(vp2) - 2 * evalDataNllUnconstrained(vp) + postDataNll) / (hStep * hStep);
      } else if (dm >= hStep * 0.5) {
        const vm2 = [...bestVec];
        vm2[i] = baseLog - 2 * hStep;
        curvv = (evalDataNllUnconstrained(vm2) - 2 * evalDataNllUnconstrained(vm) + postDataNll) / (hStep * hStep);
      }
      postFisherDiag[i] = Math.max(0, Number.isFinite(curvv) ? curvv : 0);
    }
  }
  const postFreshFisherDiag = postFisherDiag.map((f) => f * freshFraction);
  const nextInfo = retainedPriorInfo.map((info, i) => {
    if (isSummerNonHeating && (i === 0 || i === 1 || i === 5)) {
      return Math.min(MAX_FISHER_INFO, Number(info.toFixed(2)));
    }
    const accum = info + postFreshFisherDiag[i];
    const singleWinFloor = basePriorInfo[i] + postFisherDiag[i];
    return Math.min(MAX_FISHER_INFO, Number(Math.max(accum, singleWinFloor).toFixed(2)));
  });
  // Invert full 2x2 (ln rIe, ln rEa) Hessian block using unconstrained local stencils (eliminating O(1/h) wall-class
  // ratio-projection kinks while bestVec itself stays strictly inside [minRFrac, maxRFrac]).
  let effectiveCross = finiteOr(priorEkfState?.lastCrossHessian, 0);
  if (!isSummerNonHeating) {
    const vpp = [...bestVec]; vpp[0] += hStep; vpp[1] += hStep;
    const vpm = [...bestVec]; vpm[0] += hStep; vpm[1] -= hStep;
    const vmp = [...bestVec]; vmp[0] -= hStep; vmp[1] += hStep;
    const vmm = [...bestVec]; vmm[0] -= hStep; vmm[1] -= hStep;
    const ppp = fromLogVecUnconstrained(vpp);
    const pmm = fromLogVecUnconstrained(vmm);
    const boxInterior =
      (Math.log(ppp.rIe) - bestVec[0]) >= hStep * 0.5 &&
      (bestVec[0] - Math.log(pmm.rIe)) >= hStep * 0.5 &&
      (Math.log(ppp.rEa) - bestVec[1]) >= hStep * 0.5 &&
      (bestVec[1] - Math.log(pmm.rEa)) >= hStep * 0.5;
    const fpp = evalDataNllUnconstrained(vpp);
    const fmm = evalDataNllUnconstrained(vmm);
    const rawCross = boxInterior
      ? (fpp - evalDataNllUnconstrained(vpm) - evalDataNllUnconstrained(vmp) + fmm) / (4 * hStep * hStep)
      : 0;
    const rTotCurv = boxInterior ? Math.max(0, (fpp - 2 * postDataNll + fmm) / (hStep * hStep)) : 0;
    const effRTotInfo = Math.min(MAX_FISHER_INFO, basePriorInfo[0] + basePriorInfo[1] + rTotCurv);
    const rTot = nextParams.rIe + nextParams.rEa;
    const w0 = nextParams.rIe / rTot;
    const w1 = nextParams.rEa / rTot;
    nextInfo[0] = Math.min(MAX_FISHER_INFO, Number(Math.max(nextInfo[0], effRTotInfo * w0).toFixed(2)));
    nextInfo[1] = Math.min(MAX_FISHER_INFO, Number(Math.max(nextInfo[1], effRTotInfo * w1).toFixed(2)));
    const uncapped0 = Math.max(1e-3, basePriorInfo[0] + postFisherDiag[0]);
    const uncapped1 = Math.max(1e-3, basePriorInfo[1] + postFisherDiag[1]);
    const capScale = Math.min(1.0, Math.sqrt((nextInfo[0] * nextInfo[1]) / (uncapped0 * uncapped1)));
    effectiveCross = Number.isFinite(rawCross)
      ? clamp(rawCross * capScale, -MAX_FISHER_INFO, MAX_FISHER_INFO)
      : 0;
  }
  const { metrics, uncertainty } = computeUncertainty(nextParams, nextInfo, effectiveCross);

  const rawPostEnd = postEval.endState || createEkfState({ params: nextParams, ts: now });
  const endState = {
    ...rawPostEnd,
    qDistKw: Number(carryQDistKw.toFixed(4)),
    P: preserve3x3Cov(rawPostEnd.P),
    params: nextParams,
    infoMatrix: nextInfo,
    identifiedWindowEndTs: Math.max(priorEndTs ?? 0, winEndTs),
    lastCrossHessian: Number.isFinite(effectiveCross) ? Number(effectiveCross.toFixed(3)) : 0,
    vttMouldIndex: priorEkfState?.vttMouldIndex ?? 0,
    vttDryHours: priorEkfState?.vttDryHours ?? 0,
    vttUpdatedTs: priorEkfState?.vttUpdatedTs ?? now,
  };

  return {
    ok: true,
    params: nextParams,
    metrics,
    uncertainty,
    prequentialRmseC: preEval.rmseC,
    prequentialEnergyAccuracyPct: preEval.energyAccPct,
    postRmseC: postEval.rmseC,
    postEnergyAccuracyPct: postEval.energyAccPct,
    evalPoints: preEval.evalPoints,
    endState,
    identifiedAt: now,
  };
}

/**
 * Multi-step 2R2C forward prediction with propagated 95% air-temperature uncertainty band.
 * Used by Pillar 2 (Receding-Horizon eMPC) and Pillar 8 (Past 12h -> Next 24h Predictive Timeline).
 */
export function predictTrajectory2R2C({
  startState,
  params = null,
  forecastSteps = [],
  flatProfile = {},
  enableDisturbance = null,
} = {}) {
  const p = sanitizeEkfParams(params || startState?.params || {});
  const hasLiveDist = enableDisturbance != null
    ? Boolean(enableDisturbance)
    : (
        (Number.isFinite(Number(startState?.qDistKw)) && Math.abs(Number(startState.qDistKw)) > 1e-6) ||
        (Array.isArray(startState?.P) && startState.P.length >= 3)
      );
  let cur = startState && Number.isFinite(startState.tAir)
    ? { ...startState, params: p }
    : createEkfState({ params: p, enableDisturbance: hasLiveDist });

  const trajectory = [];
  for (const step of (Array.isArray(forecastSteps) ? forecastSteps : [])) {
    const res = stepEkf2R2C(cur, {
      ts: step.ts,
      tAirObs: null, // Pure open-loop forecast step
      outdoorC: step.outdoorC,
      solarWm2: step.solarWm2 ?? 0,
      windKmh: step.windKmh ?? 0,
      windDir: step.windDir ?? null,
      windMult: step.windMult,
      pHeatNetKw: step.pHeatNetKw ?? 0,
      qIntKw: step.qIntKw ?? null,
    }, p, { flatProfile, enableDisturbance: hasLiveDist });
    cur = res.state;
    const stdAir = Math.sqrt(Math.max(1e-6, cur.P?.[0]?.[0] ?? 0.04));
    trajectory.push({
      ts: cur.ts,
      tAirC: roundTo(cur.tAir, 2),
      tEnvC: roundTo(cur.tEnv, 2),
      tAirLow95C: roundTo(cur.tAir - 1.96 * stdAir, 2),
      tAirHigh95C: roundTo(cur.tAir + 1.96 * stdAir, 2),
      pHeatNetKw: roundTo(step.pHeatNetKw ?? 0, 2),
      ...(hasLiveDist ? { qDistKw: roundTo(cur.qDistKw ?? 0, 3) } : {}),
    });
  }
  return trajectory;
}
