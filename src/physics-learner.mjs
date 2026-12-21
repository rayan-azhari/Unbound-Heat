/**
 * Unbound Heat: Closed-Loop Adaptive Physics & Recursive Calibration Engine
 *
 * Continuously identifies and adapts building & boiler thermal parameters from
 * live Matter telemetry, Open-Meteo weather, and half-hourly DCC gas smart-meter feedback:
 *
 *  1. 2-Node (2R2C) Cooldown Decomposition + Huber-IRLS Bayesian Ridge MAP Regression
 *     - Separates each overnight setback into Phase 1 (fast room-air node for Optimal Stop)
 *       and Phase 2 (settled structural envelope mass τ_env) to avoid fast-transient confounding.
 *     - Solves non-negative regularized 2×2 normal equations (y = b0 + b1*x, b1 >= 0) to
 *       jointly learn calm envelope time constant τ_env and wind infiltration sensitivity.
 *
 *  2. Orthogonal 7-Stage Damped Recursive Calibration (Zero-Circularity Cascade)
 *     - Wind sensitivity (from 2-node cooldown MAP regression)
 *     - Sustained warm-up gas power (energy.boilerOutputKw)
 *     - Cold-start primary loop ramp multiplier (energy.learned.rampMultiplier)
 *     - Direct steady-state maintenance calm-base HTC (energy.boiler.calibratedHtcWPerK)
 *     - TPI proportional bandwidth inverse-sensitivity adaptation (energy.learned.tpiBandwidthC)
 *     - Weekday / Weekend non-heating baseline (DHW + Gas Hob/Oven)
 *     - Bounded closed-loop residual gain [0.85, 1.15] & rolling slot accuracy diagnostics
 */
import { computeWindHeatLossMultiplier } from "./weather.mjs";
import {
  resolveBoilerSpecs,
  resolveWallConstruction,
  deriveHomeThermalParams,
  computeBoilerCondensingEfficiency,
  simulateModulatingBoiler,
} from "./energy.mjs";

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
 * 2-Node (2R2C) Cooldown Decomposition & Huber-IRLS Bayesian Ridge MAP Learner.
 *
 * Separates overnight cooling episodes into:
 *  - Phase 1 (initial_air): fast room-air drop in first ~45-60 min after heating stops
 *  - Phase 2 (settled_envelope): structural wall/slab decay (>=90m elapsed or >=3rd sample)
 *
 * Fits y_i = b0 + b1 * x_i (b1 >= 0) where y = rate/ΔT [1/h] and x = scaled wind exposure,
 * yielding calm envelope time constant τ_env = 1/b0 [h] and wind sensitivity s = b1/b0.
 */
export function learnEnvelopeDynamics({ thermalSamples = [], flatProfile = {} } = {}) {
  const wall = resolveWallConstruction(flatProfile?.wallConstruction);
  const priorCoolAt13 = clamp(Number(flatProfile?.coolDownRateCPerHour ?? 0.48), 0.15, 1.5);
  const configuredSens = finiteOrNull(flatProfile?.windLossSensitivity);
  const rawPriorSens = wall.key !== "insulated" && (configuredSens === null || configuredSens === 0.14)
    ? wall.priorWindSens
    : (configuredSens ?? wall.priorWindSens);
  const priorSens = clamp(rawPriorSens, 0.03, 0.35);

  const cool = (Array.isArray(thermalSamples) ? thermalSamples : [])
    .filter((s) =>
      s &&
      s.kind === "cooldown" &&
      Number.isFinite(Number(s.ts)) &&
      Number.isFinite(Number(s.rate_c_per_hr)) &&
      Number(s.rate_c_per_hr) > 0.05 &&
      Number(s.rate_c_per_hr) <= 2.5 &&
      Number.isFinite(Number(s.delta_t_c)) &&
      Number(s.delta_t_c) >= 4.0
    )
    .map((s) => {
      const w = finiteOrNull(s.wind_kmh);
      return {
        ts: Number(s.ts),
        rate: Number(s.rate_c_per_hr),
        deltaT: Number(s.delta_t_c),
        windKmh: w !== null ? Math.max(0, w) : null,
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
    };
  }

  // Group into continuous cooling episodes (gap <= 2.5 hours)
  const episodes = [];
  let curEp = [cool[0]];
  for (let i = 1; i < cool.length; i++) {
    if (cool[i].ts - cool[i - 1].ts <= 2.5 * 3600 * 1000) {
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

  // Shrink Phase-1 air-node rate toward physical prior (1.15× average prior) for smooth stability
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
    };
  }

  const { avgDirFactor, heightFactor } = computeAvgWindGeometry(flatProfile);
  const b0Prior = clamp((priorCoolAt13 * 0.72) / 13, 0.008, 0.08);
  const b1Prior = b0Prior * priorSens;
  const maxTs = settled[settled.length - 1].ts;

  const pts = settled.map((s) => {
    const wKmh = s.windKmh ?? 8.0;
    const ageDays = Math.max(0, (maxTs - s.ts) / 86400000);
    return {
      x: ((wKmh * heightFactor) / 10) * avgDirFactor,
      y: s.rate / s.deltaT,
      windKmh: s.windKmh,
      baseW: Math.exp(-ageDays / 21),
    };
  });

  // 2-iteration Huber-IRLS regularized 2×2 Bayesian Ridge MAP regression with b1 >= 0
  const lam0 = 4.0;
  const lam1 = 8.0;
  let b0 = b0Prior;
  let b1 = b1Prior;
  let weights = pts.map((p) => p.baseW);

  for (let iter = 0; iter < 2; iter++) {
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

    if (det > 1e-12) {
      b0 = (a11 * rhs0 - a01 * rhs1) / det;
      b1 = (a00 * rhs1 - a01 * rhs0) / det;
    }
    if (!Number.isFinite(b0) || b0 <= 0.004) b0 = b0Prior;
    if (!Number.isFinite(b1) || b1 < 0) {
      b1 = 0;
      b0 = Math.max(0.004, rhs0 / a00);
    }

    // Huber down-weighting for next iteration (delta = 0.008 /h ≈ 0.10°C/h at ΔT=13°C)
    const huberDelta = 0.008;
    weights = pts.map((p) => {
      const err = Math.abs(p.y - (b0 + b1 * p.x));
      const h = err <= huberDelta ? 1.0 : huberDelta / err;
      return p.baseW * h;
    });
  }

  const validWinds = pts.filter((p) => p.windKmh != null).map((p) => p.windKmh);
  const windSpreadKmh = validWinds.length >= 2
    ? roundTo((quantile(validWinds, 0.9) ?? 0) - (quantile(validWinds, 0.1) ?? 0), 1)
    : 0;

  const windConfidence = roundTo(
    clamp(settled.length / 25, 0, 1) *
    clamp(episodes.length / 4, 0, 1) *
    clamp(windSpreadKmh / 12, 0, 1),
    2
  );

  const envelopeCoolRateCPerHr = roundTo(clamp(b0 * 13, 0.10, 1.50), 2);
  const tauEnvelopeHours = roundTo(clamp(1 / Math.max(0.004, b0), 5, 120), 1);
  const rawLearnedSens = roundTo(clamp(b1 / Math.max(0.005, b0), 0.03, 0.35), 3);
  const learnedWindSensitivity = settled.length >= 4 && windSpreadKmh >= 3.0 ? rawLearnedSens : null;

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
  };
}

/**
 * Aggregates thermostat readings into 30-minute slots aligned to DCC smart-meter epochs,
 * tracking exact heating duration, idle history (for cold-start detection), temperature slope,
 * indoor-outdoor ΔT, solar gain, and wind-weighted infiltration multiplier.
 */
function buildAlignedSlotTelemetry(thermostatReadings, flatProfile) {
  const slots = new Map();
  if (!Array.isArray(thermostatReadings) || thermostatReadings.length < 2) {
    return slots;
  }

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

    const wMult = Number.isFinite(cur.wind_kmh)
      ? computeWindHeatLossMultiplier(cur.wind_kmh, cur.wind_dir ?? 270, flatProfile).windHeatLossMultiplier
      : 1.08;
    s.sumWindMult += wMult * dtMin;
    s.sumSolarKw += Math.max(0, Number(cur.solar_wm2 || 0) * 0.0012) * dtMin;
  }

  // Finalize slot averages & compute continuous idle time preceding each slot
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
 * Runs a full orthogonal 7-stage damped recursive calibration pass over stored telemetry,
 * thermal_samples, and half-hourly DCC gas smart-meter readings.
 *
 * Pure function (no direct DB or network I/O): returns { changed, energyPatch, diagnostics, summaryNotes }.
 */
export function runRecursiveCalibration({
  gasMeterReadings = [],
  thermostatReadings = [],
  thermalSamples = [],
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  timezone = "Europe/London",
  now = Date.now(),
} = {}) {
  const prevLearned = energyCfg?.learned || {};
  const prevBoiler = energyCfg?.boiler || {};
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? 60));
  const flowC = Number(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC ?? 58);

  const summaryNotes = [];
  let changed = false;

  // Working copies updated sequentially along the orthogonal causal cascade
  const prevResGain = finiteOrNull(prevLearned.residualGain);
  const nextLearned = {
    rampMultiplier: finiteOrNull(prevLearned.rampMultiplier),
    tpiBandwidthC: finiteOrNull(prevLearned.tpiBandwidthC),
    nonHeatingWeekdayKwhPerDay: finiteOrNull(prevLearned.nonHeatingWeekdayKwhPerDay),
    nonHeatingWeekendKwhPerDay: finiteOrNull(prevLearned.nonHeatingWeekendKwhPerDay),
    nonHeatingKwhPerDay: finiteOrNull(prevLearned.nonHeatingKwhPerDay),
    windSensitivity: finiteOrNull(prevLearned.windSensitivity),
    residualGain: prevResGain !== null ? clamp(prevResGain, 0.85, 1.15) : 1.0,
    accuracyPct: finiteOrNull(prevLearned.accuracyPct),
    maeKwhPerSlot: finiteOrNull(prevLearned.maeKwhPerSlot),
    biasPct: finiteOrNull(prevLearned.biasPct),
    evaluatedSlots: Number(prevLearned.evaluatedSlots || 0),
    calibrationCount: Number(prevLearned.calibrationCount || 0),
    confidence: prevLearned.confidence || "prior",
    lastCalibratedAt: finiteOrNull(prevLearned.lastCalibratedAt),
  };

  let nextBoilerOutputKw = Math.max(1.5, Math.min(35, Number(energyCfg?.boilerOutputKw ?? 5.5)));
  const prevCalHtc = finiteOrNull(prevBoiler.calibratedHtcWPerK);
  let nextCalibratedHtc = prevCalHtc !== null ? Math.round(prevCalHtc) : null;

  // --- Stage 1: 2-Node Cooldown & Bayesian MAP Wind Sensitivity ---
  const envDyn = learnEnvelopeDynamics({ thermalSamples, flatProfile });
  if (envDyn.learnedWindSensitivity != null && envDyn.settledSamples >= 6 && envDyn.episodes >= 2 && envDyn.windConfidence >= 0.2) {
    const prevWind = nextLearned.windSensitivity;
    const fallbackWind = clamp(Number(flatProfile?.windLossSensitivity ?? 0.14), 0.03, 0.35);
    const updatedWind = dampedUpdate(prevWind, envDyn.learnedWindSensitivity, {
      gain: 0.35,
      min: 0.03,
      max: 0.35,
      maxStep: 0.03,
      decimals: 3,
      fallbackPrior: fallbackWind,
    });
    if (prevWind == null || Math.abs(updatedWind - prevWind) >= 0.005) {
      nextLearned.windSensitivity = updatedWind;
      changed = true;
      summaryNotes.push(`Wind sensitivity -> ${updatedWind} (${envDyn.settledSamples} settled samples, τ=${envDyn.tauEnvelopeHours}h)`);
    }
  }

  const effectiveFlatProfile = nextLearned.windSensitivity != null
    ? { ...flatProfile, windLossSensitivity: nextLearned.windSensitivity }
    : { ...flatProfile };

  // Filter published gas readings (trim leading & trailing unpublished 0.0 slots outside active meter span)
  const validGasAll = (Array.isArray(gasMeterReadings) ? gasMeterReadings : [])
    .filter((r) => r && Number.isFinite(Number(r.ts)) && Number.isFinite(Number(r.kwh)) && Number(r.kwh) >= 0)
    .map((r) => ({ ts: Math.round(Number(r.ts)), kwh: Number(r.kwh) }))
    .sort((a, b) => a.ts - b.ts);
  let firstNonZeroTs = null;
  let latestNonZeroTs = null;
  for (const g of validGasAll) {
    if (g.kwh > 0) {
      if (firstNonZeroTs === null) firstNonZeroTs = g.ts;
      latestNonZeroTs = g.ts;
    }
  }
  const gas = firstNonZeroTs != null && latestNonZeroTs != null
    ? validGasAll.filter((g) => g.ts >= firstNonZeroTs && g.ts <= latestNonZeroTs)
    : [];

  const slots = buildAlignedSlotTelemetry(thermostatReadings, effectiveFlatProfile);
  const paired = [];
  for (const g of gas) {
    const slotKey = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
    const s = slots.get(slotKey);
    if (!s || s.coveredMin < 18 || s.avgIn == null) continue;
    paired.push({ g, s, slotKey });
  }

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

  // --- Stage 2: Sustained Active Warm-Up Boiler Output (boilerOutputKw) ---
  const steadyWarmupKws = [];
  const fallbackWarmupKws = [];
  const minPlausibleKw = Math.max(2.0, specs.minChKw * 0.8);
  const maxPlausibleKw = Math.min(24.0, specs.maxChKw * 1.15);

  for (const { g, s } of paired) {
    if (s.anyOff || s.heatMin < 14 || g.kwh < 0.4) continue;
    const kw = g.kwh / (s.heatMin / 60);
    if (kw < minPlausibleKw || kw > maxPlausibleKw) continue;
    if (s.idleBeforeMin < 150 && s.avgGap >= 0.45) {
      steadyWarmupKws.push(kw);
    }
    fallbackWarmupKws.push(kw);
  }

  const chosenWarmupSamples = steadyWarmupKws.length >= 4 ? steadyWarmupKws : fallbackWarmupKws;
  if (chosenWarmupSamples.length >= 4) {
    let medKw = median(chosenWarmupSamples);
    if (steadyWarmupKws.length < 4 && medKw != null) {
      // Gently discount mixed fallback pool so morning cold-starts don't inflate steady warm-up kW
      medKw *= 0.94;
    }
    if (medKw != null) {
      const dampedKw = dampedUpdate(nextBoilerOutputKw, medKw, {
        gain: 0.35,
        min: Math.max(2.0, specs.minChKw),
        max: Math.min(24.0, specs.maxChKw),
        maxStep: 1.0,
        decimals: 2,
      });
      const snappedKw = roundTo(Math.round(dampedKw * 2) / 2, 1);
      if (Math.abs(snappedKw - nextBoilerOutputKw) >= 0.35) {
        nextBoilerOutputKw = snappedKw;
        changed = true;
        summaryNotes.push(`Warm-up boiler output -> ${snappedKw} kW (${chosenWarmupSamples.length} active slots)`);
      }
    }
  }

  // --- Stage 3: Cold-Start Loop Ramp Multiplier (learned.rampMultiplier) ---
  const coldRampMults = [];
  for (const { g, s } of paired) {
    if (s.anyOff || s.idleBeforeMin < 150 || s.heatMin < 12 || s.maxGap < 0.65) continue;
    const rampMin = Math.min(14, s.heatMin);
    const steadyBaseKwh = (s.heatMin / 60) * nextBoilerOutputKw;
    const rampBaseKwh = (rampMin / 60) * nextBoilerOutputKw;
    if (rampBaseKwh <= 0.1) continue;
    const impliedMult = 1 + (g.kwh - steadyBaseKwh) / rampBaseKwh;
    // Reject obvious shower/bath overlaps (> 2.25x) or partial non-firing (< 0.95x)
    if (impliedMult >= 0.95 && impliedMult <= 2.25) {
      coldRampMults.push(impliedMult);
    }
  }
  if (coldRampMults.length >= 2) {
    const medRamp = median(coldRampMults);
    const prevRamp = nextLearned.rampMultiplier;
    const updatedRamp = dampedUpdate(prevRamp, medRamp, {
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

  // --- Stage 4: Direct Maintenance-Slot Calm-Base HTC (calibratedHtcWPerK) ---
  specs = resolveBoilerSpecs(makeWorkingEnergy(1.0));
  const wall = resolveWallConstruction(effectiveFlatProfile?.wallConstruction);
  const rcPrior = deriveHomeThermalParams({
    flatProfile: effectiveFlatProfile,
    energyCfg: makeWorkingEnergy(1.0),
    thermal,
  });
  const cTh = rcPrior.thermalCapKwhPerK;
  const minHtcBound = Math.round(areaM2 * wall.minHtcPerM2);
  const maxHtcBound = Math.round(areaM2 * wall.maxHtcPerM2);

  const isCleanMaint = ({ g, s }) =>
    s.coveredMin >= 20 &&
    !s.anyOff &&
    s.avgGap >= -0.30 &&
    s.avgGap <= 0.24 &&
    Math.abs(s.dIn) <= 0.35 &&
    (s.avgIn - s.avgOut) >= 5.0 &&
    g.kwh >= 0.08 &&
    g.kwh <= 2.5;

  // Prefer 1-hour paired maintenance windows to cancel TPI relay cycling & SMETS2 wakeup boundary aliasing
  const maintHourHtcs = [];
  for (let i = 0; i < paired.length - 1; i++) {
    const a = paired[i];
    const b = paired[i + 1];
    if (b.slotKey - a.slotKey !== SLOT_MS) continue;
    if (!isCleanMaint(a) || !isCleanMaint(b)) continue;
    const gasHr = a.g.kwh + b.g.kwh;
    if (gasHr < 0.25 || gasHr > 4.2) continue;
    const loadRatio = Math.min(1, gasHr / Math.max(1.5, specs.minChKw));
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
    const qNetWh = gasHr * eff * 1000 + (a.s.avgSolarKw + b.s.avgSolarKw) * 500 - dInHr * cTh * 1000;
    const calmHtc = qNetWh / denom;
    if (Number.isFinite(calmHtc) && calmHtc >= areaM2 * 0.45 && calmHtc <= areaM2 * 4.5) {
      maintHourHtcs.push(calmHtc);
    }
  }

  const maintHtcs = [];
  for (const item of paired) {
    if (!isCleanMaint(item)) continue;
    const { g, s } = item;
    if (g.kwh < 0.12) continue;
    const avgDt = s.avgIn - s.avgOut;
    const loadRatio = Math.min(1, (g.kwh * 2) / Math.max(1.5, specs.minChKw));
    const eff = computeBoilerCondensingEfficiency(flowC, {
      controlType: specs.controlType,
      regime: "tpi_maintenance",
      loadRatio,
    }) / 100;
    const qDeliveredWh = g.kwh * eff * 1000;
    const qNetEnvelopeWh = qDeliveredWh + s.avgSolarKw * 500 - s.dIn * cTh * 1000;
    const calmHtc = qNetEnvelopeWh / (0.5 * avgDt * Math.max(0.7, s.avgWindMult));
    if (Number.isFinite(calmHtc) && calmHtc >= areaM2 * 0.45 && calmHtc <= areaM2 * 4.5) {
      maintHtcs.push(calmHtc);
    }
  }

  // Whole-period wind-weighted calm HTC cross-check over non-spike slots
  let wholeCalmHtc = null;
  let wholeHours = 0;
  if (paired.length >= 24) {
    let sumGasSpaceKwh = 0;
    let sumWindDegHr = 0;
    const nomEff = computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100;
    for (const { g, s } of paired) {
      const avgDt = Math.max(0, s.avgIn - s.avgOut);
      if (avgDt <= 0) continue;
      const slotHr = Math.min(0.5, s.coveredMin / 60);
      sumWindDegHr += avgDt * s.avgWindMult * slotHr;
      wholeHours += slotHr;
      // Exclude unmistakable DHW/hob spikes during idle or oversized bursts
      if (s.anyOff || (s.heatMin < 2 && s.avgGap <= -0.35)) continue;
      if (g.kwh > Math.max(2.6, nextBoilerOutputKw * 0.55 + 0.8)) {
        sumGasSpaceKwh += Math.min(g.kwh, (s.heatMin / 60) * nextBoilerOutputKw + 0.4);
      } else {
        sumGasSpaceKwh += g.kwh;
      }
    }
    if (wholeHours >= 24 && sumWindDegHr > 100 && sumGasSpaceKwh > 1.0) {
      const storageCorrectionWh = (paired[paired.length - 1].s.avgIn - paired[0].s.avgIn) * cTh * 1000;
      const deliveredWh = Math.max(500, sumGasSpaceKwh * nomEff * 1000 - storageCorrectionWh);
      const rawWhole = deliveredWh / sumWindDegHr;
      if (Number.isFinite(rawWhole) && rawWhole >= minHtcBound * 0.8 && rawWhole <= maxHtcBound * 1.2) {
        wholeCalmHtc = rawWhole;
      }
    }
  }

  let targetCalmHtc = null;
  if (maintHourHtcs.length >= 4) {
    // 1-hour paired windows eliminate TPI/SMETS2 boundary sawtooth; slightly lower quantile rejects gas-hob spikes
    const directCalmHtc = specs.hasGasHobOrOven ? quantile(maintHourHtcs, 0.42) : quantile(maintHourHtcs, 0.50);
    targetCalmHtc = wholeCalmHtc != null
      ? directCalmHtc * 0.72 + wholeCalmHtc * 0.28
      : directCalmHtc;
  } else if (maintHtcs.length >= 6) {
    const directCalmHtc = specs.hasGasHobOrOven ? quantile(maintHtcs, 0.42) : quantile(maintHtcs, 0.50);
    targetCalmHtc = wholeCalmHtc != null
      ? directCalmHtc * 0.65 + wholeCalmHtc * 0.35
      : directCalmHtc;
  } else if (wholeCalmHtc != null && wholeHours >= 36) {
    targetCalmHtc = wholeCalmHtc;
  }

  if (targetCalmHtc != null) {
    const prevHtc = nextCalibratedHtc;
    const updatedHtc = Math.round(dampedUpdate(prevHtc, targetCalmHtc, {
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
      summaryNotes.push(`Calm HTC -> ${updatedHtc} W/K (${maintHtcs.length} maint slots)`);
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

  if (simForTpi.available && paired.length >= 8) {
    const relErrs = [];
    for (const { g, s, slotKey } of paired) {
      if (s.coveredMin < 20 || s.anyOff || s.idleBeforeMin >= 150) continue;
      if (s.avgGap < 0.18 || s.avgGap > 1.10) continue;
      const scale = s.coveredMin < 26 ? Math.min(1.6, 30 / s.coveredMin) : 1.0;
      const est = (simForTpi.estBySlot.get(slotKey) || 0) * scale;
      if (est < 0.15) continue;
      if (g.kwh > est * 1.65 + 0.45) continue; // Skip shower/hob overlaps
      relErrs.push((g.kwh - est) / Math.max(0.25, est));
    }
    if (relErrs.length >= 4) {
      const medRelErr = median(relErrs);
      if (Math.abs(medRelErr) >= 0.08) {
        const prevBp = nextLearned.tpiBandwidthC;
        const baseBp = prevBp ?? clamp(Number(prevBoiler.tpiBandwidthC ?? 1.15), 0.6, 1.85);
        // Positive gas residual (actual > est) means real TPI ramps faster -> narrower proportional band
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

  // --- Stage 6: Weekday / Weekend Non-Heating Baseline (DHW + Gas Hob/Oven) ---
  const simRaw = simulateModulatingBoiler({
    readings: thermostatReadings,
    flatProfile: effectiveFlatProfile,
    energyCfg: makeWorkingEnergy(1.0),
    thermal,
    timezone,
  });

  const nonHeatPrior = clamp(
    Number(prevBoiler.dhwBaselineKwhPerDay ?? 3.2) + (prevBoiler.hasGasHobOrOven ? 1.8 : 0),
    0.5,
    25
  );

  if (simRaw.available && paired.length >= 24) {
    // Group into 1-hour blocks first so TPI/SMETS2 30-min boundary swings don't masquerade as DHW bursts
    const byHour = new Map();
    for (const { g, s, slotKey } of paired) {
      const scale = s.coveredMin < 26 ? Math.min(1.6, 30 / s.coveredMin) : 1.0;
      const estSpace = (simRaw.estBySlot.get(slotKey) || 0) * scale;
      const hrKey = Math.floor(slotKey / 3600000) * 3600000;
      let h = byHour.get(hrKey);
      if (!h) {
        h = { ts: hrKey, slots: 0, gasKwh: 0, estSpaceKwh: 0, heatMin: 0 };
        byHour.set(hrKey, h);
      }
      h.slots++;
      h.gasKwh += g.kwh;
      h.estSpaceKwh += estSpace;
      h.heatMin += s.heatMin;
    }

    const byDate = new Map();
    for (const h of byHour.values()) {
      let nonHeatHr = 0;
      if (h.estSpaceKwh < 0.12 && h.heatMin < 4) {
        nonHeatHr = h.gasKwh;
      } else if (h.gasKwh > h.estSpaceKwh * 1.40 + 0.55) {
        nonHeatHr = Math.max(0, h.gasKwh - h.estSpaceKwh);
      }
      const dayInfo = getLocalDayInfo(h.ts, timezone);
      let d = byDate.get(dayInfo.dateStr);
      if (!d) {
        d = { isWeekend: dayInfo.isWeekend, slots: 0, nonHeatKwh: 0 };
        byDate.set(dayInfo.dateStr, d);
      }
      d.slots += h.slots;
      d.nonHeatKwh += nonHeatHr;
    }

    const allDayTotals = [];
    const weekdayTotals = [];
    const weekendTotals = [];
    for (const d of byDate.values()) {
      if (d.slots < 32) continue; // Require >= 16h of overlapping data for a clean daily total
      const scaledDaily = d.nonHeatKwh * (48 / d.slots);
      if (scaledDaily < 0.2 || scaledDaily > 30) continue;
      allDayTotals.push(scaledDaily);
      if (d.isWeekend) weekendTotals.push(scaledDaily);
      else weekdayTotals.push(scaledDaily);
    }

    if (allDayTotals.length >= 2) {
      const estAll = trimmedMean(allDayTotals, 0.15);
      const prevAll = nextLearned.nonHeatingKwhPerDay;
      const updatedAll = dampedUpdate(prevAll, estAll, {
        gain: 0.30,
        min: 0.5,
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
      const updatedWd = dampedUpdate(prevWd, estWd, {
        gain: 0.30,
        min: 0.5,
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
      const updatedWe = dampedUpdate(prevWe, estWe, {
        gain: weekendTotals.length >= 2 ? 0.30 : 0.20,
        min: 0.5,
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

  // --- Stage 7: Bounded Closed-Loop Residual Gain & 1-Hour Energy-Balance Accuracy Diagnostics ---
  let evaluatedSlots = 0;
  let sumActual = 0;
  let sumPredRaw = 0;
  const cleanEvalUnits = [];

  if (simRaw.available && paired.length > 0) {
    // Aggregate into 1-hour energy-balance windows when >= 6 hours available so TPI/SMETS2 half-hour jitter cancels
    const hrBuckets = new Map();
    for (const { g, s, slotKey } of paired) {
      if (s.coveredMin < 20 || s.anyOff) continue;
      const scale = s.coveredMin < 26 ? Math.min(1.5, 30 / s.coveredMin) : 1.0;
      const predRaw = (simRaw.estBySlot.get(slotKey) || 0) * scale;
      const hrKey = Math.floor(slotKey / 3600000) * 3600000;
      let b = hrBuckets.get(hrKey);
      if (!b) {
        b = { actual: 0, predRaw: 0, slots: 0 };
        hrBuckets.set(hrKey, b);
      }
      b.actual += g.kwh;
      b.predRaw += predRaw;
      b.slots++;
    }

    const hourlyCandidates = [];
    for (const b of hrBuckets.values()) {
      if (b.predRaw < 0.14) continue;
      // Reject unambiguous shower/bath bursts (> 2x predicted + 1.0 kWh/h, min 4.8 kWh/h)
      if (b.actual > Math.max(b.predRaw * 2.0 + 1.0, 4.8)) continue;
      hourlyCandidates.push(b);
    }

    if (hourlyCandidates.length >= 6) {
      for (const b of hourlyCandidates) {
        cleanEvalUnits.push(b);
        sumActual += b.actual;
        sumPredRaw += b.predRaw;
        evaluatedSlots += b.slots;
      }
    } else {
      for (const { g, s, slotKey } of paired) {
        if (s.coveredMin < 20 || s.anyOff) continue;
        const scale = s.coveredMin < 26 ? Math.min(1.5, 30 / s.coveredMin) : 1.0;
        const predRaw = (simRaw.estBySlot.get(slotKey) || 0) * scale;
        if (predRaw < 0.08) continue;
        if (g.kwh > Math.max(predRaw * 1.9 + 0.65, 2.8)) continue;
        cleanEvalUnits.push({ actual: g.kwh, predRaw, slots: 1 });
        sumActual += g.kwh;
        sumPredRaw += predRaw;
        evaluatedSlots += 1;
      }
    }
  }

  let maeKwhPerSlot = null;
  let biasPct = null;
  let accuracyPct = null;

  if (evaluatedSlots >= 6 && sumActual > 0.5 && sumPredRaw > 0.5) {
    const rawBiasPct = ((sumPredRaw - sumActual) / sumActual) * 100;
    const prevGain = nextLearned.residualGain;
    let updatedGain = prevGain;

    if (evaluatedSlots >= 30 && Math.abs(rawBiasPct) > 7.0) {
      const targetGain = clamp(sumActual / sumPredRaw, 0.85, 1.15);
      updatedGain = dampedUpdate(prevGain, targetGain, {
        gain: 0.25,
        min: 0.85,
        max: 1.15,
        maxStep: 0.04,
        decimals: 3,
      });
    } else if (Math.abs(rawBiasPct) <= 7.0 && Math.abs(prevGain - 1.0) >= 0.005) {
      // Relax residual trim gently back toward 1.0 when physical parameters explain the load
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

    let sumPredGain = 0;
    let sumAbsErrGain = 0;
    for (const unit of cleanEvalUnits) {
      const pred = unit.predRaw * nextLearned.residualGain;
      sumPredGain += pred;
      sumAbsErrGain += Math.abs(unit.actual - pred);
    }

    maeKwhPerSlot = roundTo(sumAbsErrGain / evaluatedSlots, 3);
    biasPct = roundTo(((sumPredGain - sumActual) / sumActual) * 100, 1);
    accuracyPct = roundTo(clamp(100 - (sumAbsErrGain / sumActual) * 100, 0, 100), 1);
  }

  if (changed || (prevLearned.lastCalibratedAt == null && (evaluatedSlots >= 6 || envDyn.settledSamples >= 6))) {
    nextLearned.calibrationCount = Number(prevLearned.calibrationCount || 0) + 1;
  }

  let confidence = "prior";
  if (
    (evaluatedSlots >= 60 && accuracyPct != null && accuracyPct >= 75 && nextLearned.calibrationCount >= 2) ||
    (evaluatedSlots >= 80 && accuracyPct != null && accuracyPct >= 72)
  ) {
    confidence = "calibrated";
  } else if (evaluatedSlots >= 24) {
    confidence = "calibrating";
  } else if (evaluatedSlots >= 6 || envDyn.settledSamples >= 6) {
    confidence = "learning";
  }

  nextLearned.accuracyPct = accuracyPct;
  nextLearned.maeKwhPerSlot = maeKwhPerSlot;
  nextLearned.biasPct = biasPct;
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
    energyPatch,
    diagnostics: {
      evaluatedSlots,
      pairedSlots: paired.length,
      maintenanceSlots: maintHtcs.length,
      coldStartSlots: coldRampMults.length,
      warmupSlots: chosenWarmupSamples.length,
      accuracyPct,
      maeKwhPerSlot,
      biasPct,
      confidence,
      envelope: envDyn,
    },
    summaryNotes,
  };
}
