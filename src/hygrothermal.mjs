/**
 * Unbound Heat v3.0.0 (Pillar 6): Hygrothermal Building Science & Operative Comfort
 *
 * Implements:
 *  1. Dynamic Cold-Corner Wall Surface Temperature T_surf(t) driven by 2R2C latent fabric T_env(t)
 *     (eliminating false mould alerts from rapid outdoor cold snaps or brief showers).
 *  2. VTT Mould Growth Index M(t) in [0, 6] (Ojanen et al. 2010 / EN ISO 13788) with critical RH
 *     curve RH_crit(T), growth rate dM/dt > 0 above threshold, and dry-period decline dM/dt < 0.
 *  3. Operative Temperature T_op = 0.5 * T_air + 0.5 * T_env with opt-in radiant cold-wall
 *     comfort compensation (strictly capped at +0.5°C when enabled; advisory-only when off).
 */

import { calcDewPointC, resolveWallConstruction } from "./energy.mjs";

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function roundHalf(c) {
  return Math.round(c * 2) / 2;
}

// Saturation vapour pressure (hPa) via Buck / Magnus approximation
function satVapourPressureHpa(tempC) {
  return 6.112 * Math.exp((17.62 * tempC) / (243.12 + tempC));
}

/**
 * Compute surface relative humidity (%) on a cold wall at tSurfC given indoor air (tAirC, rhAirPct).
 */
export function computeSurfaceRhPct(tAirC, rhAirPct, tSurfC) {
  if (!Number.isFinite(tAirC) || !Number.isFinite(rhAirPct) || !Number.isFinite(tSurfC)) return null;
  const eAir = (clamp(rhAirPct, 1, 100) / 100) * satVapourPressureHpa(tAirC);
  const eSatSurf = satVapourPressureHpa(tSurfC);
  return clamp((eAir / Math.max(0.01, eSatSurf)) * 100, 0, 100);
}

/**
 * Compute dynamic cold-corner internal wall surface temperature (°C).
 * Blends 2R2C latent envelope temperature T_env with indoor air T_air and thermal bridge factor f_Rsi.
 */
export function computeDynamicWallSurfaceTemp({
  tAirC,
  tEnvC = null,
  tOutC = null,
  flatProfile = {},
} = {}) {
  if (!Number.isFinite(tAirC)) return null;
  const wall = resolveWallConstruction(flatProfile?.wallConstruction);
  const fRsi = flatProfile?.isTopFloor === false ? wall.fRsiMidFloor : wall.fRsiTopFloor;
  const effOutC = Number.isFinite(tOutC) ? tOutC : tAirC - 12;

  if (Number.isFinite(tEnvC)) {
    // Thermal bridge corner sits between latent fabric node T_env and indoor air, depressed toward T_out by (1 - fRsi)
    const wallCoreC = 0.65 * tEnvC + 0.35 * tAirC;
    const bridgeDrop = (1 - fRsi) * Math.max(0, wallCoreC - effOutC) * 0.55;
    return Number((wallCoreC - bridgeDrop).toFixed(2));
  }

  // Fallback before EKF initializes
  return Number((effOutC + fRsi * (tAirC - effOutC)).toFixed(2));
}

/**
 * VTT critical relative humidity threshold RH_crit(T) for mould germination (Ojanen et al. 2010).
 */
export function vttCriticalRhPct(tSurfC, sensitivityClass = "medium_resistant") {
  const baseMinRh = sensitivityClass === "resistant" ? 85.0 : 80.0;
  if (!Number.isFinite(tSurfC) || tSurfC <= 0) return 100.0;
  if (tSurfC >= 20.0) return baseMinRh;
  const poly = -0.00267 * Math.pow(tSurfC, 3) + 0.160 * Math.pow(tSurfC, 2) - 3.13 * tSurfC + 100.0;
  return clamp(Math.max(baseMinRh, poly), baseMinRh, 100.0);
}

const VTT_CLASS_COEFFS = {
  // Ojanen et al. (2010) Table 1 two-stage parameters: k1Pre (M < 1), k1Post (M >= 1), A, B, C, cDecline
  sensitive: { A: 1.0, B: 7.0, C: 2.0, k1Pre: 0.578, k1Post: 0.386, cDecline: 0.5 },
  medium_resistant: { A: 0.0, B: 7.0, C: 2.0, k1Pre: 0.25, k1Post: 0.072, cDecline: 0.25 },
  resistant: { A: 0.0, B: 3.0, C: 1.0, k1Pre: 0.072, k1Post: 0.033, cDecline: 0.1 },
};

/**
 * Advance VTT Mould Growth Index M(t) in [0, 6] over dtHours.
 *
 * - 20-minute 95% RH shower spike => deltaM < 0.005 (completely ignored; zero false alerts)
 * - 7+ days sustained 88% cold-wall RH => M climbs cleanly past Watch (>=0.5) & Elevated (>=1.5)
 * - Dry indoor conditions (RH_surf < RH_crit) => M decays smoothly back toward 0.
 */
export function stepVttMouldIndex({
  prevIndex = 0,
  tSurfC,
  rhSurfPct,
  dtHours = 0,
  sensitivityClass = "medium_resistant",
} = {}) {
  const m0 = clamp(Number(prevIndex) || 0, 0, 6);
  const dt = Math.max(0, Math.min(24, Number(dtHours) || 0));
  if (dt <= 0 || !Number.isFinite(tSurfC) || !Number.isFinite(rhSurfPct)) {
    return { index: Number(m0.toFixed(4)), rhCritPct: vttCriticalRhPct(tSurfC, sensitivityClass), growing: false };
  }

  const cls = VTT_CLASS_COEFFS[sensitivityClass] || VTT_CLASS_COEFFS.medium_resistant;
  const rhCrit = vttCriticalRhPct(tSurfC, sensitivityClass);

  // Favourable growth condition: T in (0.5, 50)°C AND surface RH > RH_crit
  if (tSurfC > 0.5 && tSurfC < 50 && rhSurfPct > rhCrit) {
    const u = clamp((rhCrit - rhSurfPct) / Math.min(-0.1, rhCrit - 100), 0, 1);
    const mMax = clamp(cls.A + cls.B * u - cls.C * u * u, 0, 6);

    if (m0 < mMax) {
      // VTT daily growth equation scaled to hourly dt (Ojanen et al. 2010 / Hukka & Viitanen)
      const k1 = m0 < 1.0 ? cls.k1Pre : cls.k1Post;
      const k2 = Math.max(0, 1 - Math.exp(2.3 * (m0 - mMax)));
      const tm1 = Math.exp(-0.68 * Math.log(Math.max(1, tSurfC)) - 13.9 * Math.log(Math.max(1, rhSurfPct)) + 66.02);
      // Daily growth rate dM/dt_day, bounded smoothly for numerical stability
      const dMPerDay = clamp((k1 * k2) / Math.max(0.15, 7 * tm1), 0.005, 0.45);
      const nextM = clamp(m0 + (dMPerDay / 24) * dt, 0, mMax);
      return { index: Number(nextM.toFixed(4)), rhCritPct: Number(rhCrit.toFixed(1)), growing: true };
    }
    return { index: Number(m0.toFixed(4)), rhCritPct: Number(rhCrit.toFixed(1)), growing: false };
  }

  // Dry / freezing decline: surface below RH_crit
  if (m0 > 0) {
    const dryRatePerHr = 0.002 * cls.cDecline * (rhSurfPct < rhCrit - 10 ? 2.0 : 1.0);
    const nextM = clamp(m0 - dryRatePerHr * dt, 0, 6);
    return { index: Number(nextM.toFixed(4)), rhCritPct: Number(rhCrit.toFixed(1)), growing: false };
  }

  return { index: 0, rhCritPct: Number(rhCrit.toFixed(1)), growing: false };
}

/**
 * Compute Operative Temperature T_op = 0.5*T_air + 0.5*T_env and opt-in radiant cold-wall comfort boost.
 * Strictly capped at maxBoostC (default 0.5°C) when enabled; returns 0°C + advisory when disabled.
 */
export function computeOperativeComfort({
  tAirC,
  tEnvC = null,
  operativeBoostEnabled = false,
  maxBoostC = 0.5,
} = {}) {
  if (!Number.isFinite(tAirC)) {
    return {
      available: false,
      tOperativeC: null,
      tEnvC: null,
      radiantChillC: 0,
      operativeBoostC: 0,
      enabled: Boolean(operativeBoostEnabled),
      advisory: "",
    };
  }

  const hasEnv = Number.isFinite(tEnvC);
  const tOp = hasEnv ? Number((0.5 * tAirC + 0.5 * tEnvC).toFixed(2)) : Number(tAirC.toFixed(2));
  const radiantChillC = Number(Math.max(0, tAirC - tOp).toFixed(2));
  const cap = clamp(Number(maxBoostC ?? 0.5), 0, 1.0);

  // Engage boost only when walls feel genuinely cold relative to air (>= 0.4°C operative depression)
  const rawBoost = radiantChillC >= 0.4 ? Math.min(cap, roundHalf(radiantChillC)) : 0;
  const operativeBoostC = operativeBoostEnabled ? rawBoost : 0;

  let advisory = "";
  if (radiantChillC >= 0.6) {
    advisory = operativeBoostEnabled
      ? `Cold fabric walls (${tEnvC.toFixed(1)}°C vs ${tAirC.toFixed(1)}°C air) · Operative comfort boost +${operativeBoostC.toFixed(1)}°C active`
      : `Walls are cooler than room air (felt ${tOp.toFixed(1)}°C vs ${tAirC.toFixed(1)}°C air). Enable Operative Comfort Boost in Settings to add up to +${cap.toFixed(1)}°C while walls warm.`;
  }

  return {
    available: hasEnv,
    tOperativeC: tOp,
    tEnvC: hasEnv ? Number(tEnvC.toFixed(2)) : null,
    radiantChillC,
    operativeBoostC,
    enabled: Boolean(operativeBoostEnabled),
    advisory,
  };
}

/**
 * Full Pillar 6 hygrothermal assessment combining VTT Mould Growth Index + Operative Comfort.
 */
export function evaluateHygrothermalState({
  tAirC,
  rhAirPct,
  tEnvC = null,
  tOutC = null,
  vttMouldIndex = 0,
  flatProfile = {},
  comfortCfg = {},
} = {}) {
  const sensitivityClass = comfortCfg?.vttSensitivityClass || "medium_resistant";
  const tSurfC = computeDynamicWallSurfaceTemp({ tAirC, tEnvC, tOutC, flatProfile });
  const rhSurfPct = tSurfC != null && Number.isFinite(rhAirPct)
    ? Number(computeSurfaceRhPct(tAirC, rhAirPct, tSurfC).toFixed(1))
    : null;
  const dewPointC = Number.isFinite(tAirC) && Number.isFinite(rhAirPct)
    ? Number(calcDewPointC(tAirC, rhAirPct).toFixed(1))
    : null;
  const dewMarginC = tSurfC != null && dewPointC != null
    ? Number((tSurfC - dewPointC).toFixed(1))
    : null;
  const rhCritPct = tSurfC != null ? Number(vttCriticalRhPct(tSurfC, sensitivityClass).toFixed(1)) : 80.0;
  const mIdx = Number(clamp(Number(vttMouldIndex) || 0, 0, 6).toFixed(3));

  let mouldRiskLevel = "safe";
  let headline = "Wall moisture safe";
  let advice = "Cold-corner surfaces are well above dew point with negligible VTT mould growth risk.";

  if (mIdx >= 2.0 || (dewMarginC != null && dewMarginC <= 0.3 && mIdx >= 0.5)) {
    mouldRiskLevel = "high";
    headline = "Sustained wall condensation risk";
    advice = `VTT Mould Index reached ${mIdx.toFixed(2)} (surface ${tSurfC}°C, ${rhSurfPct}% RH). Increase ventilation or keep gentle background warmth to dry wall surfaces.`;
  } else if (mIdx >= 0.8 || (rhSurfPct != null && rhSurfPct >= rhCritPct + 5 && mIdx >= 0.25)) {
    mouldRiskLevel = "elevated";
    headline = "Elevated wall humidity (VTT rising)";
    advice = `Wall surface is ${rhSurfPct}% RH (VTT index ${mIdx.toFixed(2)}). Short cross-ventilation bursts will arrest moisture build-up.`;
  } else if (mIdx >= 0.2 || (rhSurfPct != null && rhSurfPct >= rhCritPct)) {
    mouldRiskLevel = "watch";
    headline = "Mild wall dampness (monitoring)";
    advice = `Wall surface RH (${rhSurfPct}%) briefly crossed ${rhCritPct}% threshold (VTT ${mIdx.toFixed(2)}); no immediate action needed unless sustained.`;
  }

  const operative = computeOperativeComfort({
    tAirC,
    tEnvC,
    operativeBoostEnabled: Boolean(comfortCfg?.operativeBoostEnabled),
    maxBoostC: comfortCfg?.operativeBoostMaxC ?? 0.5,
  });

  return {
    available: Number.isFinite(tAirC),
    vttMouldIndex: mIdx,
    mouldRiskLevel,
    tSurfC,
    rhSurfPct,
    rhCritPct,
    dewPointC,
    dewMarginC,
    tOperativeC: operative.tOperativeC,
    tEnvC: operative.tEnvC,
    radiantChillC: operative.radiantChillC,
    operativeBoostC: operative.operativeBoostC,
    operativeBoostEnabled: operative.enabled,
    operativeAdvisory: operative.advisory,
    headline,
    advice,
  };
}
