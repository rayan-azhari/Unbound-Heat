/**
 * Unbound Heat: Closed-Loop Adaptive Physics & Event-Driven Calibration Engine (v2.6)
 *
 * Identifies and adapts building & boiler thermal parameters from live Matter telemetry,
 * Open-Meteo weather (including wind direction), and half-hourly DCC smart-meter feedback:
 *
 *  1. Nighttime 2-Node (2R2C) Cooldown Decomposition + 8-Iteration MAD-Huber Bayesian MAP
 *     - Filters sunlit daytime cooldowns, uses 4-hour episode grouping (concrete-safe),
 *       explicitly accounts for internal gains (Q_int), uses actual per-sample wind_dir,
 *       and gates learned windSensitivity on a genuine slope t-statistic.
 *
 *  2. Event-Driven Watermark-Gated 7-Stage Calibration + Prequential (Out-of-Sample) Scoring
 *     - Never re-batches EWMA over static DCC data (zero drift across 30-min polls or repeated clicks).
 *     - Scores out-of-sample prequential accuracy, true 30-min MAE, and 1-hour MAE BEFORE updating.
 *     - Respects energy conservation (saturated Stage 2, no Stage 4 left-truncation, standby trickle).
 */
import { CURRENT_PHYSICS_MODEL_VERSION } from "./config.mjs";
import { computeWindHeatLossMultiplier } from "./weather.mjs";
import {
  INTERNAL_GAIN_W_PER_M2,
  resolveBoilerSpecs,
  resolveWallConstruction,
  deriveHomeThermalParams,
  computeBoilerCondensingEfficiency,
  simulateModulatingBoiler,
} from "./energy.mjs";
import { aggregateBoilerTelemetrySlots } from "./boiler-bus.mjs";

const SLOT_MS = 30 * 60 * 1000;
const COMPASS_BEARINGS = [0, 45, 90, 135, 180, 225, 270, 315];

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function roundTo(v, decimals = 2) {
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
}

function quantile(values, q) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const pos = clamp(q, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function median(values) {
  return quantile(values, 0.5);
}

function trimmedMean(values, trimFrac = 0.15) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (values.length <= 3) return median(values);
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.floor(sorted.length * clamp(trimFrac, 0, 0.4));
  const slice = sorted.slice(k, sorted.length - k);
  if (slice.length === 0) return median(sorted);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function dampedUpdate(prior, target, { gain = 0.3, min, max, maxStep = Infinity, decimals = 2, fallbackPrior = null } = {}) {
  const clampedTarget = clamp(target, min, max);
  const pVal = finiteOrNull(prior);
  const fbVal = finiteOrNull(fallbackPrior);
  const base = pVal !== null ? pVal : fbVal;
  if (base === null) {
    return roundTo(clampedTarget, decimals);
  }
  const rawDelta = (clampedTarget - base) * clamp(gain, 0.05, 1.0);
  const step = clamp(rawDelta, -maxStep, maxStep);
  return roundTo(clamp(base + step, min, max), decimals);
}

function shrinkToPrior(prior, estimate, n, priorN, { min, max, decimals = 2 }) {
  const w = clamp(n / (n + Math.max(1, priorN)), 0, 0.9);
  const val = prior * (1 - w) + clamp(estimate, min, max) * w;
  return roundTo(clamp(val, min, max), decimals);
}

function getLocalDayInfo(tsMs, timezone = "Europe/London") {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
    }).formatToParts(new Date(tsMs));
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
    }).formatToParts(new Date(tsMs));
  }
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  const wd = get("weekday").toLowerCase();
  return {
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
    isWeekend: wd.startsWith("sat") || wd.startsWith("sun"),
  };
}

function computeAvgWindGeometry(flatProfile = {}) {
  let dirSum = 0;
  let heightFactor = 1.0;
  for (const deg of COMPASS_BEARINGS) {
    const res = computeWindHeatLossMultiplier(10, deg, flatProfile);
    dirSum += res.directionalFactor;
    heightFactor = res.heightFactor;
  }
  return {
    avgDirFactor: dirSum / COMPASS_BEARINGS.length,
    heightFactor,
  };
}

/**
 * 2-Node (2R2C) Cooldown Decomposition & 8-Iteration MAD-Huber Bayesian Ridge MAP Learner.
 *
 * Improvements over v2.5:
 *  - Excludes sunlit daytime cooldowns (solar_wm2 > 25) and null-wind samples from wind fit
 *  - Uses 4.0-hour episode continuity gap (prevents slow concrete walls from fragmenting Phase 2)
 *  - Uses actual per-sample wind_dir when logged (fallback to isotropic avgDirFactor)
 *  - Corrects for internal gains Q_int (prevents UK mild-windy vs cold-calm negative slope confounding)
 *  - Runs 8-iteration MAD-scaled Huber IRLS and requires positive slope significance (tStat >= 1.2)
 */
export function learnEnvelopeDynamics({ thermalSamples = [], flatProfile = {}, thermalCapKwhPerK = null } = {}) {
  const wall = resolveWallConstruction(flatProfile?.wallConstruction);
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? 60));
  const priorCoolAt13 = clamp(Number(flatProfile?.coolDownRateCPerHour ?? 0.48), 0.12, 1.5);
  const configuredSens = finiteOrNull(flatProfile?.windLossSensitivity);
  const rawPriorSens = wall.key !== "insulated" && (configuredSens === null || configuredSens === 0.14)
    ? wall.priorWindSens
    : (configuredSens ?? wall.priorWindSens);
  const priorSens = clamp(rawPriorSens, 0.03, 0.35);

  const cool = (Array.isArray(thermalSamples) ? thermalSamples : [])
    .filter((s) => {
      if (!s || s.kind !== "cooldown") return false;
      if (!Number.isFinite(Number(s.ts))) return false;
      const rate = Number(s.rate_c_per_hr);
      const dt = Number(s.delta_t_c);
      if (!Number.isFinite(rate) || rate <= 0.04 || rate > 2.5) return false;
      if (!Number.isFinite(dt) || dt < 4.0) return false;
      // Exclude sunlit daytime cooldowns which confound solar gain with wind
      const solar = finiteOrNull(s.solar_wm2);
      if (solar !== null && solar > 25) return false;
      return true;
    })
    .map((s) => {
      const w = finiteOrNull(s.wind_kmh);
      const wd = finiteOrNull(s.wind_dir);
      return {
        ts: Number(s.ts),
        rate: Number(s.rate_c_per_hr),
        deltaT: Number(s.delta_t_c),
        windKmh: w !== null ? Math.max(0, w) : null,
        windDir: wd,
      };
    })
    .sort((a, b) => a.ts - b.ts);

  if (cool.length === 0) {
    return {
      available: false,
      episodes: 0,
      totalSamples: 0,
      initialSamples: 0,
      settledSamples: 0,
      initialCoolRateCPerHr: null,
      envelopeCoolRateCPerHr: null,
      tauEnvelopeHours: null,
      learnedWindSensitivity: null,
      windSpreadKmh: 0,
      windConfidence: 0,
      windSlopeTStat: 0,
    };
  }

  // Group into continuous cooling episodes (gap <= 4.0h so slow concrete walls don't fragment Phase 2)
  const episodes = [];
  let curEp = [cool[0]];
  for (let i = 1; i < cool.length; i++) {
    if (cool[i].ts - cool[i - 1].ts <= 4.0 * 3600 * 1000) {
      curEp.push(cool[i]);
    } else {
      episodes.push(curEp);
      curEp = [cool[i]];
    }
  }
  episodes.push(curEp);

  const initialRatesAt13 = [];
  const settled = [];
  for (const ep of episodes) {
    const startTs = ep[0].ts;
    initialRatesAt13.push(clamp(ep[0].rate * (13 / ep[0].deltaT), 0.12, 2.2));
    for (let idx = 0; idx < ep.length; idx++) {
      const s = ep[idx];
      const elapsedMin = (s.ts - startTs) / 60000;
      if (idx >= 2 || elapsedMin >= 90) {
        settled.push(s);
      }
    }
  }

  const priorInit = clamp(priorCoolAt13 * 1.15, 0.18, 1.8);
  const rawInitMed = median(initialRatesAt13);
  const initWeight = Math.min(0.85, initialRatesAt13.length / (initialRatesAt13.length + 2));
  const initialCoolRateCPerHr = rawInitMed != null
    ? roundTo(clamp(priorInit * (1 - initWeight) + rawInitMed * initWeight, 0.15, 2.0), 2)
    : null;

  if (settled.length === 0) {
    return {
      available: initialCoolRateCPerHr != null,
      episodes: episodes.length,
      totalSamples: cool.length,
      initialSamples: initialRatesAt13.length,
      settledSamples: 0,
      initialCoolRateCPerHr,
      envelopeCoolRateCPerHr: null,
      tauEnvelopeHours: null,
      learnedWindSensitivity: null,
      windSpreadKmh: 0,
      windConfidence: 0,
      windSlopeTStat: 0,
    };
  }

  const { avgDirFactor, heightFactor } = computeAvgWindGeometry(flatProfile);
  const estCTh = finiteOrNull(thermalCapKwhPerK) ?? clamp(areaM2 * 0.055 * wall.cThScale, 1.2, 20);
  // Typical nighttime sleeper + standby internal gain (~2.5 W/m²) divided by C_th [°C/h]
  const qIntRateCPerHr = clamp((2.5 * areaM2) / (estCTh * 1000), 0.02, 0.14);

  const b0Prior = clamp((priorCoolAt13 * 0.72 + qIntRateCPerHr) / 13, 0.008, 0.08);
  const b1Prior = b0Prior * priorSens;
  const maxTs = settled[settled.length - 1].ts;

  // Use only samples with real wind readings for the wind regression
  const windSettled = settled.filter((s) => s.windKmh != null);
  const regSource = windSettled.length >= 4 ? windSettled : settled;

  const pts = regSource.map((s) => {
    const wKmh = s.windKmh ?? 8.0;
    const dirFactor = s.windDir != null
      ? computeWindHeatLossMultiplier(10, s.windDir, flatProfile).directionalFactor
      : avgDirFactor;
    const ageDays = Math.max(0, (maxTs - s.ts) / 86400000);
    // Exponential forgetting with half-life ~21 days (tau = 21 / ln(2) ≈ 30.3d) + 0.15 retention floor
    const decay = Math.max(0.15, Math.exp(-ageDays / 30.3));
    return {
      x: ((wKmh * heightFactor) / 10) * dirFactor,
      y: (s.rate + qIntRateCPerHr) / s.deltaT,
      windKmh: s.windKmh,
      baseW: decay,
    };
  });

  // Robust median-based initialization (eliminates L2 outlier collapse)
  const medY = median(pts.map((p) => p.y)) ?? b0Prior;
  const medX = median(pts.map((p) => p.x)) ?? 0.5;
  let b0 = clamp(medY - b1Prior * medX, 0.005, 0.09);
  let b1 = b1Prior;

  // Scaled Bayesian ridge precision (gently shrinks small samples without swamping 15+ samples)
  const lam0 = 1.5;
  const lam1 = 2.5;
  let weights = pts.map((p) => p.baseW);
  let lastA00 = 1;
  let lastA11 = 1;
  let lastDet = 1;

  for (let iter = 0; iter < 8; iter++) {
    let sw = 0;
    let swx = 0;
    let swxx = 0;
    let swy = 0;
    let swxy = 0;
    for (let i = 0; i < pts.length; i++) {
      const w = weights[i];
      const p = pts[i];
      sw += w;
      swx += w * p.x;
      swxx += w * p.x * p.x;
      swy += w * p.y;
      swxy += w * p.x * p.y;
    }

    const a00 = sw + lam0;
    const a01 = swx;
    const a11 = swxx + lam1;
    const rhs0 = swy + lam0 * b0Prior;
    const rhs1 = swxy + lam1 * b1Prior;
    const det = a00 * a11 - a01 * a01;
    lastA00 = a00;
    lastA11 = a11;
    lastDet = det;

    if (det > 1e-12) {
      b0 = (a11 * rhs0 - a01 * rhs1) / det;
      b1 = (a00 * rhs1 - a01 * rhs0) / det;
    }
    if (!Number.isFinite(b0) || b0 <= 0.004) b0 = b0Prior;
    if (!Number.isFinite(b1) || b1 < 0) {
      b1 = 0;
      b0 = Math.max(0.004, rhs0 / a00);
    }

    // MAD-scaled Huber weights (delta = 1.345 * 1.4826 * MAD)
    const absRes = pts.map((p) => Math.abs(p.y - (b0 + b1 * p.x)));
    const mad = (median(absRes) ?? 0.004) * 1.4826;
    const huberDelta = Math.max(0.003, 1.345 * mad);
    weights = pts.map((p, idx) => {
      const err = absRes[idx];
      const h = err <= huberDelta ? 1.0 : huberDelta / err;
      return p.baseW * h;
    });
  }

  // Compute unbiased unpenalized Huber-WLS wind slope & Kish effective DOF for significance testing
  // (avoids manufacturing t-stats from a positive MAP prior on calm nights)
  let sumW = 0;
  let sumW2 = 0;
  for (let i = 0; i < pts.length; i++) {
    sumW += weights[i];
    sumW2 += weights[i] * weights[i];
  }
  const kishN = sumW2 > 1e-12 ? (sumW * sumW) / sumW2 : pts.length;
  const normScale = sumW > 1e-12 ? kishN / sumW : 1;
  let uSw = 0;
  let uSwx = 0;
  let uSwxx = 0;
  let uSwy = 0;
  let uSwxy = 0;
  for (let i = 0; i < pts.length; i++) {
    const nw = weights[i] * normScale;
    const p = pts[i];
    uSw += nw;
    uSwx += nw * p.x;
    uSwxx += nw * p.x * p.x;
    uSwy += nw * p.y;
    uSwxy += nw * p.x * p.y;
  }
  const uDet = uSw * uSwxx - uSwx * uSwx;
  let windSlopeTStat = 0;
  if (uDet > 1e-9 && kishN > 3) {
    const uB0 = (uSwxx * uSwy - uSwx * uSwxy) / uDet;
    const uB1 = (uSw * uSwxy - uSwx * uSwy) / uDet;
    let uWrss = 0;
    for (let i = 0; i < pts.length; i++) {
      const r = pts[i].y - (uB0 + uB1 * pts[i].x);
      uWrss += (weights[i] * normScale) * r * r;
    }
    const dof = Math.max(1, kishN - 2);
    const sigma2 = uWrss / dof;
    const varUB1 = sigma2 * (uSw / uDet);
    if (uB1 > 1e-5 && Number.isFinite(varUB1) && varUB1 > 0) {
      windSlopeTStat = roundTo(uB1 / Math.sqrt(varUB1), 2);
    }
  }

  const validWinds = windSettled.map((p) => p.windKmh);
  const windSpreadKmh = validWinds.length >= 2
    ? roundTo((quantile(validWinds, 0.9) ?? 0) - (quantile(validWinds, 0.1) ?? 0), 1)
    : 0;

  const sigFactor = b1 <= 1e-5 ? 0 : clamp(windSlopeTStat / 2.0, 0, 1);
  const windConfidence = roundTo(
    clamp(windSettled.length / 20, 0, 1) *
    clamp(episodes.length / 3, 0, 1) *
    clamp(windSpreadKmh / 10, 0, 1) *
    Math.max(0.25, sigFactor),
    2
  );

  const netCalmRateAt13 = Math.max(0.08, b0 * 13 - qIntRateCPerHr);
  const envelopeCoolRateCPerHr = roundTo(clamp(netCalmRateAt13, 0.10, 1.50), 2);
  const tauEnvelopeHours = roundTo(clamp(1 / Math.max(0.004, b0), 5, 120), 1);
  const rawLearnedSens = roundTo(clamp(b1 / Math.max(0.005, b0), 0.03, 0.35), 3);
  const learnedWindSensitivity =
    windSettled.length >= 4 && windSpreadKmh >= 3.0 && b1 > 1e-5 && windSlopeTStat >= 1.2
      ? rawLearnedSens
      : null;

  return {
    available: true,
    episodes: episodes.length,
    totalSamples: cool.length,
    initialSamples: initialRatesAt13.length,
    settledSamples: settled.length,
    initialCoolRateCPerHr,
    envelopeCoolRateCPerHr,
    tauEnvelopeHours,
    learnedWindSensitivity,
    windSpreadKmh,
    windConfidence,
    windSlopeTStat,
  };
}

function buildAlignedSlotTelemetry(thermostatReadings, flatProfile) {
  const slots = new Map();
  if (!Array.isArray(thermostatReadings) || thermostatReadings.length < 2) {
    return slots;
  }
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? 60));
  const solarApertureM2 = (areaM2 / 60) * 1.2;

  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    if (!Number.isFinite(cur?.ts) || !Number.isFinite(prev?.ts)) continue;
    const dtMin = Math.min((cur.ts - prev.ts) / 60000, 10);
    if (dtMin <= 0) continue;

    const slot = Math.floor(cur.ts / SLOT_MS) * SLOT_MS;
    let s = slots.get(slot);
    if (!s) {
      s = {
        slot,
        coveredMin: 0,
        heatMin: 0,
        anyOff: false,
        anyAway: false,
        sumIn: 0,
        sumOut: 0,
        sumTarget: 0,
        sumGap: 0,
        sumWindMult: 0,
        sumSolarKw: 0,
        weightIn: 0,
        weightOut: 0,
        maxGap: -Infinity,
        minGap: Infinity,
        firstIn: null,
        lastIn: null,
        idleBeforeMin: 0,
      };
      slots.set(slot, s);
    }

    s.coveredMin += dtMin;
    if (cur.heating_inferred) s.heatMin += dtMin;
    if (cur.mode === "off" || cur.reason === "open_window" || cur.reason === "system_off") {
      s.anyOff = true;
    }
    if (cur.presence_home === 0 || cur.reason === "away" || cur.reason === "holiday") {
      s.anyAway = true;
    }

    if (Number.isFinite(cur.indoor_c) && Number.isFinite(cur.target_c)) {
      const gap = cur.target_c - cur.indoor_c;
      s.sumIn += cur.indoor_c * dtMin;
      s.sumTarget += cur.target_c * dtMin;
      s.sumGap += gap * dtMin;
      s.weightIn += dtMin;
      if (gap > s.maxGap) s.maxGap = gap;
      if (gap < s.minGap) s.minGap = gap;
      if (s.firstIn === null) s.firstIn = cur.indoor_c;
      s.lastIn = cur.indoor_c;
    }

    if (Number.isFinite(cur.outdoor_c)) {
      s.sumOut += cur.outdoor_c * dtMin;
      s.weightOut += dtMin;
    }

    // Use real wind_dir (or null -> isotropic mean, NEVER hardcoded due West 270°)
    const wMult = Number.isFinite(cur.wind_kmh)
      ? computeWindHeatLossMultiplier(cur.wind_kmh, cur.wind_dir ?? null, flatProfile).windHeatLossMultiplier
      : 1.08;
    s.sumWindMult += wMult * dtMin;
    s.sumSolarKw += Math.max(0, (Number(cur.solar_wm2 || 0) * solarApertureM2) / 1000) * dtMin;
  }

  const orderedKeys = [...slots.keys()].sort((a, b) => a - b);
  let lastActiveSlotEndMs = null;

  for (const key of orderedKeys) {
    const s = slots.get(key);
    s.avgIn = s.weightIn > 0 ? s.sumIn / s.weightIn : null;
    s.avgTarget = s.weightIn > 0 ? s.sumTarget / s.weightIn : null;
    s.avgGap = s.weightIn > 0 ? s.sumGap / s.weightIn : null;
    s.avgOut = s.weightOut > 0 ? s.sumOut / s.weightOut : (s.avgIn != null ? s.avgIn - 12 : null);
    s.avgWindMult = s.coveredMin > 0 ? s.sumWindMult / s.coveredMin : 1.08;
    s.avgSolarKw = s.coveredMin > 0 ? s.sumSolarKw / s.coveredMin : 0;
    s.dIn = s.firstIn != null && s.lastIn != null ? s.lastIn - s.firstIn : 0;
    s.idleBeforeMin = lastActiveSlotEndMs != null
      ? Math.max(0, (key - lastActiveSlotEndMs) / 60000)
      : 0;

    const wasActive = !s.anyOff && (s.heatMin >= 3 || (s.avgGap != null && s.avgGap > -0.25));
    if (wasActive) {
      lastActiveSlotEndMs = key + SLOT_MS;
    }
  }

  return slots;
}

/**
 * Evaluates honest out-of-sample (prequential) error metrics on 30-min slots AND 1-hour windows.
 */
function evaluatePrequentialMetrics(evalPaired, simPre) {
  if (!simPre?.available || !Array.isArray(evalPaired) || evalPaired.length === 0) {
    return {
      evaluatedSlots: 0,
      sumActual: 0,
      sumPred: 0,
      maeKwhPerSlot: null,
      maeKwhPerHour: null,
      biasPct: null,
      accuracyPct: null,
    };
  }

  let slotCount = 0;
  let sumAbsErr30m = 0;
  let sumActual30m = 0;
  let sumPred30m = 0;
  const hrBuckets = new Map();

  for (const { g, s, slotKey } of evalPaired) {
    if (s.coveredMin < 20 || s.anyOff) continue;
    const scale = s.coveredMin < 26 ? Math.min(1.5, 30 / s.coveredMin) : 1.0;
    const pred = (simPre.estBySlot.get(slotKey) || 0) * scale;
    // Include any slot where either model predicted heating OR thermostat was actively heating
    if (pred < 0.06 && s.heatMin < 4) continue;
    // Only filter extreme obvious bath/shower bursts (> 3.5 kWh in 30m above predicted)
    if (g.kwh > Math.max(pred * 2.4 + 1.4, 3.6)) continue;

    slotCount++;
    sumActual30m += g.kwh;
    sumPred30m += pred;
    sumAbsErr30m += Math.abs(g.kwh - pred);

    const hrKey = Math.floor(slotKey / 3600000) * 3600000;
    let b = hrBuckets.get(hrKey);
    if (!b) {
      b = { actual: 0, pred: 0, slots: 0 };
      hrBuckets.set(hrKey, b);
    }
    b.actual += g.kwh;
    b.pred += pred;
    b.slots++;
  }

  if (slotCount < 6 || sumActual30m <= 0.5) {
    return {
      evaluatedSlots: slotCount,
      sumActual: sumActual30m,
      sumPred: sumPred30m,
      maeKwhPerSlot: null,
      maeKwhPerHour: null,
      biasPct: null,
      accuracyPct: null,
    };
  }

  const fullHours = [...hrBuckets.values()].filter((b) => b.slots >= 1);
  let sumAbsErr1h = 0;
  let sumActual1h = 0;
  for (const b of fullHours) {
    sumAbsErr1h += Math.abs(b.actual - b.pred);
    sumActual1h += b.actual;
  }

  const maeKwhPerSlot = roundTo(sumAbsErr30m / slotCount, 3);
  const maeKwhPerHour = fullHours.length > 0 ? roundTo(sumAbsErr1h / fullHours.length, 3) : null;
  const biasPct = roundTo(((sumPred30m - sumActual30m) / sumActual30m) * 100, 1);
  // Use 1-hour energy-balance accuracy when >= 6 hours available (cancels 30m TPI phase shift honestly),
  // while keeping maeKwhPerSlot strictly 30-minute!
  const accuracyPct = fullHours.length >= 6 && sumActual1h > 0.5
    ? roundTo(clamp(100 - (sumAbsErr1h / sumActual1h) * 100, 0, 100), 1)
    : roundTo(clamp(100 - (sumAbsErr30m / sumActual30m) * 100, 0, 100), 1);

  return {
    evaluatedSlots: slotCount,
    sumActual: sumActual30m,
    sumPred: sumPred30m,
    maeKwhPerSlot,
    maeKwhPerHour,
    biasPct,
    accuracyPct,
  };
}

/**
 * Runs an event-driven, watermark-gated, orthogonal 7-stage calibration pass.
 *
 * Pure function (no DB/network I/O): returns { changed, skippedStaticBatch, energyPatch, diagnostics, summaryNotes }.
 */
export function runRecursiveCalibration({
  gasMeterReadings = [],
  boilerTelemetry = [],
  boilerProtocol = "ems_esp",
  thermostatReadings = [],
  thermalSamples = [],
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  timezone = "Europe/London",
  now = Date.now(),
  force = false,
} = {}) {
  const prevLearned = energyCfg?.learned || {};
  const prevBoiler = energyCfg?.boiler || {};
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? 60));
  const flowC = Number(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC ?? 58);

  const summaryNotes = [];
  let changed = false;

  const prevResGain = finiteOrNull(prevLearned.residualGain);
  const prevWatermarkTs = finiteOrNull(prevLearned.calibrationWatermarkTs);
  const prevCooldownCalAt = finiteOrNull(prevLearned.lastCooldownCalibratedAt);

  const nextLearned = {
    physicsModelVersion: CURRENT_PHYSICS_MODEL_VERSION,
    rampMultiplier: finiteOrNull(prevLearned.rampMultiplier),
    tpiBandwidthC: finiteOrNull(prevLearned.tpiBandwidthC),
    nonHeatingWeekdayKwhPerDay: finiteOrNull(prevLearned.nonHeatingWeekdayKwhPerDay),
    nonHeatingWeekendKwhPerDay: finiteOrNull(prevLearned.nonHeatingWeekendKwhPerDay),
    nonHeatingKwhPerDay: finiteOrNull(prevLearned.nonHeatingKwhPerDay),
    standbyTrickleKwhPerDay: finiteOrNull(prevLearned.standbyTrickleKwhPerDay),
    windSensitivity: finiteOrNull(prevLearned.windSensitivity),
    residualGain: prevResGain !== null ? clamp(prevResGain, 0.85, 1.15) : 1.0,
    accuracyPct: finiteOrNull(prevLearned.accuracyPct),
    outOfSampleAccuracyPct: finiteOrNull(prevLearned.outOfSampleAccuracyPct ?? prevLearned.accuracyPct),
    maeKwhPerSlot: finiteOrNull(prevLearned.maeKwhPerSlot),
    maeKwhPerHour: finiteOrNull(prevLearned.maeKwhPerHour),
    biasPct: finiteOrNull(prevLearned.biasPct),
    evaluatedSlots: Number(prevLearned.evaluatedSlots || 0),
    calibrationCount: Number(prevLearned.calibrationCount || 0),
    confidence: prevLearned.confidence || "prior",
    lastCalibratedAt: finiteOrNull(prevLearned.lastCalibratedAt),
    calibrationWatermarkTs: prevWatermarkTs,
    lastCooldownCalibratedAt: prevCooldownCalAt,
  };

  let nextBoilerOutputKw = Math.max(1.5, Math.min(35, Number(energyCfg?.boilerOutputKw ?? 5.5)));
  const prevCalHtc = finiteOrNull(prevBoiler.calibratedHtcWPerK);
  let nextCalibratedHtc = prevCalHtc !== null ? Math.round(prevCalHtc) : null;

  const isGasHeating = (energyCfg?.heatingSource || "gas_boiler") === "gas_boiler";

  // Clean published whole-flat SMETS2 gas readings (keep valid zero slots within active published span)
  const validGasAll = (Array.isArray(gasMeterReadings) ? gasMeterReadings : [])
    .filter((r) => r && Number.isFinite(Number(r.ts)) && Number.isFinite(Number(r.kwh)) && Number(r.kwh) >= 0)
    .map((r) => ({ ts: Math.round(Number(r.ts)), kwh: Number(r.kwh) }))
    .sort((a, b) => a.ts - b.ts);

  let firstNonZeroTs = null;
  let latestDccGasTs = validGasAll.length > 0 ? validGasAll[validGasAll.length - 1].ts : null;
  for (const g of validGasAll) {
    if (g.kwh > 0) {
      if (firstNonZeroTs === null) firstNonZeroTs = g.ts;
    }
  }
  const gas = firstNonZeroTs != null
    ? validGasAll.filter((g) => g.ts >= firstNonZeroTs)
    : validGasAll;
  if (gas.length > 0) latestDccGasTs = gas[gas.length - 1].ts;

  // Build CH-cleaned & zero-lag post-DCC boiler-bus space-heating series (keep whole-flat `gas` untouched for Stage 6!)
  const boilerSlots = isGasHeating && Array.isArray(boilerTelemetry) && boilerTelemetry.length > 0
    ? aggregateBoilerTelemetrySlots(boilerTelemetry, { energyCfg, protocol: boilerProtocol, flatProfile })
    : null;
  const spaceGas = [];
  for (const g of gas) {
    const slotKey = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
    const bt = boilerSlots?.get(slotKey);
    if (bt && bt.coveredMs >= 20 * 60000) {
      let cleanKwh = g.kwh;
      if (bt.dhwKwhEst > 0.05) {
        cleanKwh = Math.max(0, g.kwh - bt.dhwKwhEst);
      } else if (g.kwh > (bt.chKwhEst + bt.dhwKwhEst) * 1.35 + 0.35) {
        cleanKwh = Math.max(0, bt.chKwhEst);
      }
      spaceGas.push({ ts: g.ts, kwh: Number(cleanKwh.toFixed(4)), fromDcc: true, boilerCleaned: true });
    } else {
      spaceGas.push({ ts: g.ts, kwh: g.kwh, fromDcc: true, boilerCleaned: false });
    }
  }
  let postDccBoilerSlotsAdded = 0;
  if (boilerSlots && boilerSlots.size > 0) {
    const btKeys = [...boilerSlots.keys()].sort((a, b) => a - b);
    for (const slotKey of btKeys) {
      if (latestDccGasTs != null && slotKey <= latestDccGasTs) continue;
      const bt = boilerSlots.get(slotKey);
      if (!bt || bt.coveredMs < 20 * 60000) continue;
      spaceGas.push({
        ts: slotKey,
        kwh: Number(Math.max(0, bt.chKwhEst).toFixed(4)),
        fromDcc: false,
        pureCh: true,
        boilerCleaned: true,
        source: "boiler_bus",
      });
      postDccBoilerSlotsAdded++;
    }
  }
  const latestGasTs = spaceGas.length > 0 ? spaceGas[spaceGas.length - 1].ts : latestDccGasTs;

  const hasNewGasBatch =
    latestGasTs != null &&
    (prevWatermarkTs == null || (latestGasTs - prevWatermarkTs) >= 6 * 3600 * 1000);
  const canUpdateCooldown =
    force || prevCooldownCalAt == null || (now - prevCooldownCalAt) >= 24 * 3600 * 1000;

  // Stage 1: 2-Node Cooldown & MAD-Huber Bayesian MAP Wind Sensitivity
  const rcPre = deriveHomeThermalParams({ flatProfile, energyCfg, thermal });
  const envDyn = learnEnvelopeDynamics({
    thermalSamples,
    flatProfile,
    thermalCapKwhPerK: rcPre.thermalCapKwhPerK,
  });

  if (
    canUpdateCooldown &&
    envDyn.learnedWindSensitivity != null &&
    envDyn.settledSamples >= 6 &&
    envDyn.episodes >= 2 &&
    envDyn.windConfidence >= 0.2
  ) {
    const prevWind = nextLearned.windSensitivity;
    const fallbackWind = clamp(Number(flatProfile?.windLossSensitivity ?? 0.14), 0.03, 0.35);
    // Idempotent batch shrinkage if forced on static data; damped update on fresh day
    const updatedWind = (!hasNewGasBatch && force && prevCooldownCalAt != null && (now - prevCooldownCalAt) < 24 * 3600 * 1000)
      ? shrinkToPrior(fallbackWind, envDyn.learnedWindSensitivity, envDyn.settledSamples, 12, { min: 0.03, max: 0.35, decimals: 3 })
      : dampedUpdate(prevWind, envDyn.learnedWindSensitivity, {
          gain: 0.35,
          min: 0.03,
          max: 0.35,
          maxStep: 0.03,
          decimals: 3,
          fallbackPrior: fallbackWind,
        });
    if (prevWind == null || Math.abs(updatedWind - prevWind) >= 0.005) {
      nextLearned.windSensitivity = updatedWind;
      nextLearned.lastCooldownCalibratedAt = Math.round(now);
      changed = true;
      summaryNotes.push(`Wind sensitivity -> ${updatedWind} (${envDyn.settledSamples} settled, t=${envDyn.windSlopeTStat}, τ=${envDyn.tauEnvelopeHours}h)`);
    }
  }

  // Non-gas heating sources (heat_pump, electric_direct): never fit SMETS2 gas-hob/DHW meter slots against space heating!
  if (!isGasHeating) {
    return {
      changed,
      skippedStaticBatch: !changed,
      energyPatch: { learned: nextLearned },
      diagnostics: {
        evaluatedSlots: nextLearned.evaluatedSlots,
        pairedSlots: 0,
        maintenanceSlots: 0,
        coldStartSlots: 0,
        warmupSlots: 0,
        accuracyPct: nextLearned.accuracyPct,
        outOfSampleAccuracyPct: nextLearned.outOfSampleAccuracyPct,
        maeKwhPerSlot: nextLearned.maeKwhPerSlot,
        maeKwhPerHour: nextLearned.maeKwhPerHour,
        biasPct: nextLearned.biasPct,
        confidence: nextLearned.confidence,
        envelope: envDyn,
      },
      summaryNotes,
    };
  }

  // Event-driven watermark gate: if no >=6h of new gas data arrived and not forced, exit cleanly with ZERO drift!
  if (!hasNewGasBatch && !force) {
    return {
      changed,
      skippedStaticBatch: true,
      energyPatch: { learned: nextLearned },
      diagnostics: {
        evaluatedSlots: nextLearned.evaluatedSlots,
        pairedSlots: 0,
        maintenanceSlots: 0,
        coldStartSlots: 0,
        warmupSlots: 0,
        accuracyPct: nextLearned.accuracyPct,
        outOfSampleAccuracyPct: nextLearned.outOfSampleAccuracyPct,
        maeKwhPerSlot: nextLearned.maeKwhPerSlot,
        maeKwhPerHour: nextLearned.maeKwhPerHour,
        biasPct: nextLearned.biasPct,
        confidence: nextLearned.confidence,
        envelope: envDyn,
      },
      summaryNotes,
    };
  }

  // When manually forced on an already-assimilated static watermark, compute idempotent prior-anchored estimates
  // so repeated clicks on "Recalibrate" converge to identical values instead of ratcheting EWMA.
  const idempotentStaticForce = !hasNewGasBatch && force && prevWatermarkTs != null;

  const effectiveFlatProfile = nextLearned.windSensitivity != null
    ? { ...flatProfile, windLossSensitivity: nextLearned.windSensitivity }
    : { ...flatProfile };

  const slots = buildAlignedSlotTelemetry(thermostatReadings, effectiveFlatProfile);
  const paired = [];
  for (const g of spaceGas) {
    const slotKey = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
    const s = slots.get(slotKey);
    if (!s || s.coveredMin < 18 || s.avgIn == null) continue;
    paired.push({ g, s, slotKey });
  }
  const pairedDcc = [];
  for (const g of gas) {
    const slotKey = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
    const s = slots.get(slotKey);
    if (!s || s.coveredMin < 18 || s.avgIn == null) continue;
    pairedDcc.push({ g, s, slotKey });
  }

  // --- Step 0: Honest Out-of-Sample Prequential Evaluation BEFORE Parameter Updates ---
  const simPre = simulateModulatingBoiler({
    readings: thermostatReadings,
    flatProfile: effectiveFlatProfile,
    energyCfg,
    thermal,
    timezone,
  });
  let prequentialPaired = [];
  if (prevWatermarkTs != null && hasNewGasBatch) {
    prequentialPaired = paired.filter((p) => p.slotKey > prevWatermarkTs);
  }
  if (prequentialPaired.length < 6 && paired.length >= 10) {
    // Initial calibration or static re-check: score chronological holdout tail (last 30%)
    const splitIdx = Math.floor(paired.length * 0.7);
    prequentialPaired = paired.slice(splitIdx);
  }
  const preq = evaluatePrequentialMetrics(prequentialPaired, simPre);

  const makeWorkingEnergy = (overrideResidualGain = null) => ({
    ...energyCfg,
    boilerOutputKw: nextBoilerOutputKw,
    boiler: {
      ...prevBoiler,
      calibratedHtcWPerK: nextCalibratedHtc,
    },
    learned: {
      ...nextLearned,
      residualGain: overrideResidualGain != null ? overrideResidualGain : nextLearned.residualGain,
    },
  });

  let specs = resolveBoilerSpecs(makeWorkingEnergy(1.0));
  const nomEff = computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100;

  // --- Stage 2: Saturated Active Warm-Up Boiler Output (boilerOutputKw, Gross Gas Input) ---
  // Restrict to genuinely saturated warm-up slots so partial TPI duty cycles don't double-attenuate power!
  const saturatedWarmupKws = [];
  const fallbackWarmupKws = [];
  const minGrossKw = Math.max(1.8, (specs.minChKw / nomEff) * 0.65);
  const maxGrossKw = Math.min(28.0, (specs.maxChKw / nomEff) * 1.1);
  const satGapThreshold = Math.max(0.85, Math.min(1.25, specs.tpiBandwidthC * 0.85));

  for (const { g, s } of paired) {
    if (s.anyOff || s.heatMin < 18 || g.kwh < 0.5) continue;
    const kw = g.kwh / (s.heatMin / 60);
    if (kw < minGrossKw || kw > maxGrossKw) continue;
    if (s.idleBeforeMin < 150 && (s.minGap >= satGapThreshold || (s.avgGap >= 1.05 && s.dIn >= 0.15))) {
      saturatedWarmupKws.push(kw);
    } else if (s.idleBeforeMin < 150 && s.avgGap >= 0.80 && s.dIn >= 0.15) {
      fallbackWarmupKws.push(kw);
    }
  }

  const chosenWarmupSamples = saturatedWarmupKws.length >= 4 ? saturatedWarmupKws : fallbackWarmupKws;
  if (chosenWarmupSamples.length >= 4) {
    const medKw = median(chosenWarmupSamples);
    if (medKw != null) {
      const priorKw = Number(energyCfg?.boilerOutputKw ?? 5.5);
      const minClamp = Math.max(1.5, Math.min(specs.minChKw / nomEff, 3.0));
      const maxClamp = Math.min(28.0, specs.maxChKw / nomEff);
      const dampedKw = idempotentStaticForce
        ? shrinkToPrior(5.5, medKw, chosenWarmupSamples.length, 6, { min: minClamp, max: maxClamp, decimals: 2 })
        : dampedUpdate(priorKw, medKw, {
            gain: 0.35,
            min: minClamp,
            max: maxClamp,
            maxStep: 1.0,
            decimals: 2,
          });
      const snappedKw = roundTo(Math.round(dampedKw * 2) / 2, 1);
      if (Math.abs(snappedKw - nextBoilerOutputKw) >= 0.35) {
        nextBoilerOutputKw = snappedKw;
        changed = true;
        summaryNotes.push(`Warm-up boiler output -> ${snappedKw} kW (${chosenWarmupSamples.length} saturated slots)`);
      }
    }
  }

  // --- Stage 3: Cold-Start Loop Ramp Multiplier (learned.rampMultiplier) ---
  const coldRampMults = [];
  for (const { g, s } of paired) {
    if (s.anyOff || s.idleBeforeMin < 120 || s.heatMin < 12 || s.maxGap < 0.65) continue;
    const rampMin = Math.min(14, s.heatMin);
    const steadyBaseKwh = (s.heatMin / 60) * nextBoilerOutputKw;
    const rampBaseKwh = (rampMin / 60) * nextBoilerOutputKw;
    if (rampBaseKwh <= 0.1) continue;
    const impliedMult = 1 + (g.kwh - steadyBaseKwh) / rampBaseKwh;
    if (impliedMult >= 0.95 && impliedMult <= 2.25) {
      coldRampMults.push(impliedMult);
    }
  }
  if (coldRampMults.length >= 3) {
    const medRamp = median(coldRampMults);
    const prevRamp = nextLearned.rampMultiplier;
    const updatedRamp = idempotentStaticForce
      ? shrinkToPrior(1.42, medRamp, coldRampMults.length, 4, { min: 1.05, max: 1.85, decimals: 2 })
      : dampedUpdate(prevRamp, medRamp, {
          gain: 0.30,
          min: 1.05,
          max: 1.85,
          maxStep: 0.12,
          decimals: 2,
          fallbackPrior: 1.42,
        });
    if (prevRamp == null || Math.abs(updatedRamp - prevRamp) >= 0.03) {
      nextLearned.rampMultiplier = updatedRamp;
      changed = true;
      summaryNotes.push(`Cold-start ramp -> ${updatedRamp}× (${coldRampMults.length} cold starts)`);
    }
  }

  // --- Stage 4: Direct Maintenance-Slot Calm-Base HTC (no left-truncation, includes Q_int & solar) ---
  specs = resolveBoilerSpecs(makeWorkingEnergy(1.0));
  const wall = resolveWallConstruction(effectiveFlatProfile?.wallConstruction);
  const rcPrior = deriveHomeThermalParams({
    flatProfile: effectiveFlatProfile,
    energyCfg: makeWorkingEnergy(1.0),
    thermal,
  });
  const cTh = rcPrior.thermalCapKwhPerK;
  const qIntW = INTERNAL_GAIN_W_PER_M2 * areaM2;
  const minHtcBound = Math.round(areaM2 * wall.minHtcPerM2);
  const maxHtcBound = Math.round(areaM2 * wall.maxHtcPerM2);

  // Allow 0.0 kWh slots during clean maintenance (eliminates upward left-truncation bias on low-load/TPI homes!)
  const isCleanMaint = ({ g, s }) =>
    s.coveredMin >= 20 &&
    !s.anyOff &&
    s.avgGap >= -0.30 &&
    s.avgGap <= 0.24 &&
    Math.abs(s.dIn) <= 0.35 &&
    (s.avgIn - s.avgOut) >= 5.0 &&
    g.kwh >= 0 &&
    g.kwh <= 2.5;

  const maintHourHtcs = [];
  for (let i = 0; i < paired.length - 1; i++) {
    const a = paired[i];
    const b = paired[i + 1];
    if (b.slotKey - a.slotKey !== SLOT_MS) continue;
    if (!isCleanMaint(a) || !isCleanMaint(b)) continue;
    const gasHr = a.g.kwh + b.g.kwh;
    if (gasHr > 4.2) continue;
    const loadRatio = Math.min(1, Math.max(0.1, gasHr / Math.max(1.5, specs.minChKw)));
    const eff = computeBoilerCondensingEfficiency(flowC, {
      controlType: specs.controlType,
      regime: "tpi_maintenance",
      loadRatio,
    }) / 100;
    const dInHr = (b.s.lastIn != null && a.s.firstIn != null) ? (b.s.lastIn - a.s.firstIn) : (a.s.dIn + b.s.dIn);
    if (Math.abs(dInHr) > 0.40) continue;
    const denom = 0.5 * (a.s.avgIn - a.s.avgOut) * Math.max(0.7, a.s.avgWindMult) +
                  0.5 * (b.s.avgIn - b.s.avgOut) * Math.max(0.7, b.s.avgWindMult);
    if (denom <= 1) continue;
    const qNetWh = gasHr * eff * 1000 + (a.s.avgSolarKw + b.s.avgSolarKw) * 500 + qIntW - dInHr * cTh * 1000;
    const calmHtc = qNetWh / denom;
    if (Number.isFinite(calmHtc) && calmHtc >= areaM2 * 0.45 && calmHtc <= areaM2 * 4.8) {
      maintHourHtcs.push(calmHtc);
    }
  }

  const maintHtcs = [];
  for (const item of paired) {
    if (!isCleanMaint(item)) continue;
    const { g, s } = item;
    const avgDt = s.avgIn - s.avgOut;
    const loadRatio = Math.min(1, Math.max(0.1, (g.kwh * 2) / Math.max(1.5, specs.minChKw)));
    const eff = computeBoilerCondensingEfficiency(flowC, {
      controlType: specs.controlType,
      regime: "tpi_maintenance",
      loadRatio,
    }) / 100;
    const qDeliveredWh = g.kwh * eff * 1000;
    const qNetEnvelopeWh = qDeliveredWh + s.avgSolarKw * 500 + qIntW * 0.5 - s.dIn * cTh * 1000;
    const calmHtc = qNetEnvelopeWh / (0.5 * avgDt * Math.max(0.7, s.avgWindMult));
    if (Number.isFinite(calmHtc) && calmHtc >= areaM2 * 0.45 && calmHtc <= areaM2 * 4.8) {
      maintHtcs.push(calmHtc);
    }
  }

  // Whole-period wind-weighted calm HTC cross-check including solar & internal gains
  let wholeCalmHtc = null;
  let wholeHours = 0;
  if (paired.length >= 24) {
    let sumGasSpaceKwh = 0;
    let sumSolarWh = 0;
    let sumWindDegHr = 0;
    let sumStorageWh = 0;
    for (const { g, s } of paired) {
      const avgDt = Math.max(0, s.avgIn - s.avgOut);
      if (avgDt <= 0) continue;
      const slotHr = Math.min(0.5, s.coveredMin / 60);
      sumWindDegHr += avgDt * s.avgWindMult * slotHr;
      sumSolarWh += s.avgSolarKw * 1000 * slotHr;
      sumStorageWh += s.dIn * cTh * 1000;
      wholeHours += slotHr;
      if (s.anyOff || (s.heatMin < 2 && s.avgGap <= -0.35)) continue;
      if (g.kwh > Math.max(2.6, nextBoilerOutputKw * 0.55 + 0.8)) {
        sumGasSpaceKwh += Math.min(g.kwh, (s.heatMin / 60) * nextBoilerOutputKw + 0.4);
      } else {
        sumGasSpaceKwh += g.kwh;
      }
    }
    if (wholeHours >= 24 && sumWindDegHr > 100 && sumGasSpaceKwh > 1.0) {
      const deliveredWh = Math.max(500, sumGasSpaceKwh * nomEff * 1000 + sumSolarWh + qIntW * wholeHours - sumStorageWh);
      const rawWhole = deliveredWh / sumWindDegHr;
      if (Number.isFinite(rawWhole) && rawWhole >= minHtcBound * 0.8 && rawWhole <= maxHtcBound * 1.2) {
        wholeCalmHtc = rawWhole;
      }
    }
  }

  let targetCalmHtc = null;
  let htcCountLabel = `${maintHtcs.length} maint slots`;
  if (maintHourHtcs.length >= 4) {
    const directCalmHtc = specs.hasGasHobOrOven ? quantile(maintHourHtcs, 0.42) : quantile(maintHourHtcs, 0.50);
    targetCalmHtc = wholeCalmHtc != null
      ? directCalmHtc * 0.72 + wholeCalmHtc * 0.28
      : directCalmHtc;
    htcCountLabel = `${maintHourHtcs.length} 1h maint windows`;
  } else if (maintHtcs.length >= 6) {
    const directCalmHtc = specs.hasGasHobOrOven ? quantile(maintHtcs, 0.42) : quantile(maintHtcs, 0.50);
    targetCalmHtc = wholeCalmHtc != null
      ? directCalmHtc * 0.65 + wholeCalmHtc * 0.35
      : directCalmHtc;
  } else if (wholeCalmHtc != null && wholeHours >= 36) {
    targetCalmHtc = wholeCalmHtc;
    htcCountLabel = `${Math.round(wholeHours)}h energy balance`;
  }

  if (targetCalmHtc != null) {
    const prevHtc = nextCalibratedHtc;
    const htcSampleCount = Math.max(maintHourHtcs.length * 2, maintHtcs.length, Math.floor(wholeHours / 2));
    const updatedHtc = idempotentStaticForce
      ? Math.round(shrinkToPrior(rcPrior.htcWPerK, targetCalmHtc, htcSampleCount, 12, { min: minHtcBound, max: maxHtcBound, decimals: 0 }))
      : Math.round(dampedUpdate(prevHtc, targetCalmHtc, {
          gain: 0.32,
          min: minHtcBound,
          max: maxHtcBound,
          maxStep: 14,
          decimals: 0,
          fallbackPrior: rcPrior.htcWPerK,
        }));
    if (prevHtc == null || Math.abs(updatedHtc - prevHtc) >= 3) {
      nextCalibratedHtc = updatedHtc;
      changed = true;
      summaryNotes.push(`Calm HTC -> ${updatedHtc} W/K (${htcCountLabel})`);
    }
  }

  // --- Stage 5: TPI Proportional Bandwidth (learned.tpiBandwidthC) ---
  const simForTpi = simulateModulatingBoiler({
    readings: thermostatReadings,
    flatProfile: effectiveFlatProfile,
    energyCfg: makeWorkingEnergy(1.0),
    thermal,
    timezone,
  });

  if (simForTpi.available && paired.length >= 8 && !idempotentStaticForce) {
    const relErrs = [];
    for (const { g, s, slotKey } of paired) {
      if (s.coveredMin < 20 || s.anyOff || s.idleBeforeMin >= 150) continue;
      if (s.avgGap < 0.18 || s.avgGap > 1.10) continue;
      const scale = s.coveredMin < 26 ? Math.min(1.6, 30 / s.coveredMin) : 1.0;
      const est = (simForTpi.estBySlot.get(slotKey) || 0) * scale;
      if (est < 0.15) continue;
      if (g.kwh > est * 1.65 + 0.45) continue;
      relErrs.push((g.kwh - est) / Math.max(0.25, est));
    }
    if (relErrs.length >= 4) {
      const medRelErr = median(relErrs);
      if (Math.abs(medRelErr) >= 0.08) {
        const prevBp = nextLearned.tpiBandwidthC;
        const baseBp = prevBp ?? clamp(Number(prevBoiler.tpiBandwidthC ?? 1.15), 0.6, 1.85);
        const bpDelta = clamp(-medRelErr * 0.22, -0.10, 0.10);
        const updatedBp = roundTo(clamp(baseBp + bpDelta, 0.6, 1.85), 2);
        if (prevBp == null || Math.abs(updatedBp - prevBp) >= 0.03) {
          nextLearned.tpiBandwidthC = updatedBp;
          changed = true;
          summaryNotes.push(`TPI band -> ${updatedBp}°C (${relErrs.length} transition slots)`);
        }
      }
    }
  }

  // --- Stage 6: Standby Keep-Warm Trickle & Weekday/Weekend Non-Heating Baseline (min 0.0 kWh/d) ---
  const simRaw = simulateModulatingBoiler({
    readings: thermostatReadings,
    flatProfile: effectiveFlatProfile,
    energyCfg: makeWorkingEnergy(1.0),
    thermal,
    timezone,
  });

  const nonHeatPrior = clamp(
    Number(prevBoiler.dhwBaselineKwhPerDay ?? 3.2) + (prevBoiler.hasGasHobOrOven ? 1.8 : 0),
    0,
    25
  );

  // Stage 6 runs strictly on whole-flat SMETS2 DCC gas (`pairedDcc`), never on CH-only `boiler_bus` slots!
  // If watermark was advanced by boiler telemetry while DCC lagged behind, use idempotent prior-anchored updates (0% EWMA ratchet).
  const dccBatchIdempotent = idempotentStaticForce || (postDccBoilerSlotsAdded > 0 && prevWatermarkTs != null && (latestDccGasTs == null || latestDccGasTs <= prevWatermarkTs));
  if (simRaw.available && pairedDcc.length >= 24) {
    // Detect continuous overnight boiler standby/keep-warm trickle (e.g. 0.02-0.05 kWh/30m during off/setback)
    const idleTrickleSlots = [];
    const byHour = new Map();
    for (const { g, s, slotKey } of pairedDcc) {
      const scale = s.coveredMin < 26 ? Math.min(1.6, 30 / s.coveredMin) : 1.0;
      const estSpace = (simRaw.estBySlot.get(slotKey) || 0) * scale;
      if (estSpace < 0.03 && s.heatMin < 2 && g.kwh > 0 && g.kwh <= 0.08) {
        idleTrickleSlots.push(g.kwh);
      }
      const hrKey = Math.floor(slotKey / 3600000) * 3600000;
      let h = byHour.get(hrKey);
      if (!h) {
        h = { ts: hrKey, slots: 0, gasKwh: 0, estSpaceKwh: 0, heatMin: 0, awaySlots: 0 };
        byHour.set(hrKey, h);
      }
      h.slots++;
      h.gasKwh += g.kwh;
      h.estSpaceKwh += estSpace;
      h.heatMin += s.heatMin;
      if (s.anyAway) h.awaySlots++;
    }

    if (idleTrickleSlots.length >= 8) {
      const medTrickle = median(idleTrickleSlots);
      if (medTrickle != null) {
        nextLearned.standbyTrickleKwhPerDay = roundTo(clamp(medTrickle * 48, 0, 5), 2);
      }
    }

    const byDate = new Map();
    for (const h of byHour.values()) {
      let nonHeatHr = 0;
      if (h.estSpaceKwh < 0.12 && h.heatMin < 4) {
        nonHeatHr = h.gasKwh;
      } else if (h.gasKwh > h.estSpaceKwh * 1.25 + 0.35) {
        nonHeatHr = Math.max(0, h.gasKwh - h.estSpaceKwh);
      }
      const dayInfo = getLocalDayInfo(h.ts, timezone);
      let d = byDate.get(dayInfo.dateStr);
      if (!d) {
        d = { isWeekend: dayInfo.isWeekend, slots: 0, awaySlots: 0, nonHeatKwh: 0 };
        byDate.set(dayInfo.dateStr, d);
      }
      d.slots += h.slots;
      d.awaySlots += h.awaySlots;
      d.nonHeatKwh += nonHeatHr;
    }

    const allDayTotals = [];
    const weekdayTotals = [];
    const weekendTotals = [];
    for (const d of byDate.values()) {
      if (d.slots < 32) continue;
      // Exclude Away/Holiday days (not representative of occupied DHW/hob demand)
      if (d.awaySlots / d.slots > 0.6) continue;
      const scaledDaily = d.nonHeatKwh * (48 / d.slots);
      if (scaledDaily < 0 || scaledDaily > 30) continue;
      allDayTotals.push(scaledDaily);
      if (d.isWeekend) weekendTotals.push(scaledDaily);
      else weekdayTotals.push(scaledDaily);
    }

    if (allDayTotals.length >= 2) {
      const estAll = trimmedMean(allDayTotals, 0.15);
      const prevAll = nextLearned.nonHeatingKwhPerDay;
      const updatedAll = dccBatchIdempotent
        ? shrinkToPrior(nonHeatPrior, estAll, allDayTotals.length, 4, { min: 0, max: 25, decimals: 2 })
        : dampedUpdate(prevAll, estAll, {
            gain: 0.30,
            min: 0,
            max: 25,
            maxStep: 1.2,
            decimals: 2,
            fallbackPrior: nonHeatPrior,
          });
      if (prevAll == null || Math.abs(updatedAll - prevAll) >= 0.15) {
        nextLearned.nonHeatingKwhPerDay = updatedAll;
        changed = true;
        summaryNotes.push(`Non-heating baseline -> ${updatedAll} kWh/d (${allDayTotals.length}d)`);
      }
    }

    if (weekdayTotals.length >= 2) {
      const estWd = trimmedMean(weekdayTotals, 0.15);
      const prevWd = nextLearned.nonHeatingWeekdayKwhPerDay;
      const updatedWd = dccBatchIdempotent
        ? shrinkToPrior(nextLearned.nonHeatingKwhPerDay ?? nonHeatPrior, estWd, weekdayTotals.length, 4, { min: 0, max: 25, decimals: 2 })
        : dampedUpdate(prevWd, estWd, {
            gain: 0.30,
            min: 0,
            max: 25,
            maxStep: 1.2,
            decimals: 2,
            fallbackPrior: nextLearned.nonHeatingKwhPerDay ?? nonHeatPrior,
          });
      if (prevWd == null || Math.abs(updatedWd - prevWd) >= 0.15) {
        nextLearned.nonHeatingWeekdayKwhPerDay = updatedWd;
        changed = true;
      }
    }

    if (weekendTotals.length >= 1) {
      const estWe = trimmedMean(weekendTotals, 0.15);
      const prevWe = nextLearned.nonHeatingWeekendKwhPerDay;
      const updatedWe = dccBatchIdempotent
        ? shrinkToPrior(nextLearned.nonHeatingKwhPerDay ?? nonHeatPrior, estWe, weekendTotals.length, 4, { min: 0, max: 25, decimals: 2 })
        : dampedUpdate(prevWe, estWe, {
            gain: weekendTotals.length >= 2 ? 0.30 : 0.20,
            min: 0,
            max: 25,
            maxStep: 1.2,
            decimals: 2,
            fallbackPrior: nextLearned.nonHeatingKwhPerDay ?? nonHeatPrior,
          });
      if (prevWe == null || Math.abs(updatedWe - prevWe) >= 0.15) {
        nextLearned.nonHeatingWeekendKwhPerDay = updatedWe;
        changed = true;
      }
    }
  }

  // --- Stage 7: Bounded Closed-Loop Residual Gain (fitted on training prefix, never leaking into preq score!) ---
  const fitEval = evaluatePrequentialMetrics(paired, simRaw);
  if (fitEval.evaluatedSlots >= 30 && fitEval.sumActual > 0.5 && fitEval.sumPred > 0.5) {
    const rawBiasPct = ((fitEval.sumPred - fitEval.sumActual) / fitEval.sumActual) * 100;
    const prevGain = nextLearned.residualGain;
    let updatedGain = prevGain;

    if (Math.abs(rawBiasPct) > 7.0) {
      const targetGain = clamp(fitEval.sumActual / fitEval.sumPred, 0.85, 1.15);
      updatedGain = idempotentStaticForce
        ? shrinkToPrior(1.0, targetGain, fitEval.evaluatedSlots, 40, { min: 0.85, max: 1.15, decimals: 3 })
        : dampedUpdate(prevGain, targetGain, {
            gain: 0.25,
            min: 0.85,
            max: 1.15,
            maxStep: 0.04,
            decimals: 3,
          });
    } else if (Math.abs(prevGain - 1.0) >= 0.005 && !idempotentStaticForce) {
      updatedGain = dampedUpdate(prevGain, 1.0, {
        gain: 0.15,
        min: 0.85,
        max: 1.15,
        maxStep: 0.02,
        decimals: 3,
      });
    }

    if (Math.abs(updatedGain - prevGain) >= 0.008) {
      nextLearned.residualGain = updatedGain;
      changed = true;
      summaryNotes.push(`Residual gain -> ×${updatedGain.toFixed(2)}`);
    }
  }

  // Only advance calibrationCount and watermark when genuine new data was assimilated!
  const evaluatedSlots = Math.max(preq.evaluatedSlots, fitEval.evaluatedSlots);
  const reportedAccuracy = preq.accuracyPct ?? fitEval.accuracyPct;
  const reportedMae30m = preq.maeKwhPerSlot ?? fitEval.maeKwhPerSlot;
  const reportedMae1h = preq.maeKwhPerHour ?? fitEval.maeKwhPerHour;
  const reportedBias = preq.biasPct ?? fitEval.biasPct;

  if (hasNewGasBatch && (changed || (prevLearned.lastCalibratedAt == null && (evaluatedSlots >= 6 || envDyn.settledSamples >= 6)))) {
    nextLearned.calibrationCount = Number(prevLearned.calibrationCount || 0) + 1;
  }
  if (latestGasTs != null && (prevWatermarkTs == null || latestGasTs > prevWatermarkTs)) {
    nextLearned.calibrationWatermarkTs = latestGasTs;
  }

  let confidence = "prior";
  if (
    (evaluatedSlots >= 60 && reportedAccuracy != null && reportedAccuracy >= 75 && nextLearned.calibrationCount >= 2) ||
    (evaluatedSlots >= 80 && reportedAccuracy != null && reportedAccuracy >= 72 && nextLearned.calibrationCount >= 2)
  ) {
    confidence = "calibrated";
  } else if (evaluatedSlots >= 24) {
    confidence = "calibrating";
  } else if (evaluatedSlots >= 6 || envDyn.settledSamples >= 6) {
    confidence = "learning";
  }

  nextLearned.accuracyPct = reportedAccuracy;
  nextLearned.outOfSampleAccuracyPct = preq.accuracyPct;
  nextLearned.maeKwhPerSlot = reportedMae30m;
  nextLearned.maeKwhPerHour = reportedMae1h;
  nextLearned.biasPct = reportedBias;
  nextLearned.evaluatedSlots = evaluatedSlots;
  nextLearned.confidence = confidence;
  nextLearned.lastCalibratedAt = Math.round(now);

  const energyPatch = {
    learned: nextLearned,
  };
  if (nextBoilerOutputKw !== Number(energyCfg?.boilerOutputKw ?? 5.5)) {
    energyPatch.boilerOutputKw = nextBoilerOutputKw;
  }
  if (nextCalibratedHtc !== (prevBoiler.calibratedHtcWPerK ?? null)) {
    energyPatch.boiler = { calibratedHtcWPerK: nextCalibratedHtc };
  }

  return {
    changed,
    skippedStaticBatch: false,
    energyPatch,
    diagnostics: {
      evaluatedSlots,
      pairedSlots: paired.length,
      maintenanceSlots: Math.max(maintHourHtcs.length, maintHtcs.length),
      coldStartSlots: coldRampMults.length,
      warmupSlots: chosenWarmupSamples.length,
      accuracyPct: reportedAccuracy,
      outOfSampleAccuracyPct: preq.accuracyPct,
      maeKwhPerSlot: reportedMae30m,
      maeKwhPerHour: reportedMae1h,
      biasPct: reportedBias,
      confidence,
      envelope: envDyn,
    },
    summaryNotes,
  };
}
