/**
 * Unbound Heat v3.0.0 (Pillar 5): Cross-Fuel Probabilistic Disaggregation & CUSUM Fault Diagnostics (FDD)
 *
 * Implements:
 *  1. Cross-Fuel Probabilistic Disaggregation:
 *     Uses all-room 2R2C expected space-heat demand + electricity smart-meter co-occurrence
 *     (oven/extractor/kettle/shower-pump spikes) + overnight standby trickle to split gas into
 *     4 clean components: Space Heating, DHW, Gas Hob/Oven, and Boiler Standby Trickle.
 *  2. CUSUM / EWMA Automated Fault Detection & Diagnostics (FDD):
 *     - radiator_sludge (slow drift -> Insights + Weekly Digest)
 *     - boiler_scale (slow drift -> Insights + Weekly Digest)
 *     - envelope_leak (slow drift -> Insights + Weekly Digest)
 *     - passing_trv (acute waste -> Insights + immediate push alert)
 *     - short_cycling (acute boiler wear -> Insights + immediate push alert)
 */

import { computeWindHeatLossMultiplier } from "./weather.mjs";
import { formatTemp, formatDeltaTemp } from "./units.mjs";

const SLOT_MS = 30 * 60 * 1000;

function finiteOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function roundTo(v, d = 2) {
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

function getLocalHourForTz(tsMs, timezone = "Europe/London") {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date(tsMs));
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    if (Number.isFinite(h)) return h % 24;
  } catch {}
  return new Date(tsMs).getUTCHours();
}

/**
 * Cross-fuel probabilistic gas disaggregation into Space Heating, DHW, Gas Hob/Oven, and Standby Trickle.
 */
export function disaggregateMultiFuelUsage({
  gasMeterReadings = [],
  elecMeterReadings = [],
  expectedSpaceBySlot = new Map(),
  boilerTelemetryBySlot = null,
  hasGasHobOrOven = false,
  timezone = "Europe/London",
} = {}) {
  const elecBySlot = new Map();
  const elecValues = [];
  for (const e of (Array.isArray(elecMeterReadings) ? elecMeterReadings : [])) {
    if (!e || !Number.isFinite(e.ts) || !Number.isFinite(e.kwh) || e.kwh < 0) continue;
    const slot = Math.floor(e.ts / SLOT_MS) * SLOT_MS;
    elecBySlot.set(slot, (elecBySlot.get(slot) || 0) + e.kwh);
    elecValues.push(e.kwh);
  }
  const elecBaseline = elecValues.length >= 8 ? median(elecValues) : 0.22;

  // Estimate overnight standby trickle from idle gas slots in [0.008, 0.06] kWh/30m
  const idleTrickleSamples = [];
  for (const g of (Array.isArray(gasMeterReadings) ? gasMeterReadings : [])) {
    if (!g || !Number.isFinite(g.ts) || !Number.isFinite(g.kwh) || g.kwh < 0) continue;
    const slot = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
    const expSpace = Number(expectedSpaceBySlot?.get?.(slot) || 0);
    if (expSpace < 0.04 && g.kwh >= 0.008 && g.kwh <= 0.06) {
      idleTrickleSamples.push(g.kwh);
    }
  }
  const standbySlotKwh = idleTrickleSamples.length >= 6 ? median(idleTrickleSamples) : 0;

  let totalGasKwh = 0;
  let spaceHeatingKwh = 0;
  let dhwKwh = 0;
  let hobOvenKwh = 0;
  let standbyTrickleKwh = 0;

  for (const g of (Array.isArray(gasMeterReadings) ? gasMeterReadings : [])) {
    if (!g || !Number.isFinite(g.ts) || !Number.isFinite(g.kwh) || g.kwh < 0) continue;
    const slot = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
    const kwh = Number(g.kwh);
    totalGasKwh += kwh;

    const trickle = Math.min(kwh, standbySlotKwh);
    standbyTrickleKwh += trickle;
    const rem = Math.max(0, kwh - trickle);
    if (rem <= 0.005) continue;

    // Ground-truth boiler bus telemetry takes priority when connected (Pillar 3)
    const bt = boilerTelemetryBySlot?.get?.(slot);
    if (bt && (bt.chKwhEst != null || bt.dhwKwhEst != null || bt.dhwFrac != null || bt.heatFrac != null)) {
      const chEst = Math.max(0, Number(bt.chKwhEst ?? 0));
      const dhwEst = Math.max(0, Number(bt.dhwKwhEst ?? 0));
      const hActive = Math.max(0, Number(bt.hActive ?? bt.heatFrac ?? 0));
      const dActive = Math.max(0, Number(bt.dActive ?? bt.dhwFrac ?? 0));
      const boilerCapKwh = chEst + dhwEst;
      const anyFiring = boilerCapKwh > 0.005 || hActive > 0 || dActive > 0;

      if (!anyFiring) {
        if (hasGasHobOrOven) {
          hobOvenKwh += rem;
        } else {
          standbyTrickleKwh += rem;
        }
        continue;
      }

      let boilerFuelKwh = rem;
      if (hasGasHobOrOven && boilerCapKwh > 0.005 && rem > boilerCapKwh * 1.25) {
        const hobExcess = Math.max(0, rem - boilerCapKwh * 1.15);
        hobOvenKwh += hobExcess;
        boilerFuelKwh = Math.max(0, rem - hobExcess);
      }

      const chShare = boilerCapKwh > 0.005
        ? chEst / boilerCapKwh
        : (hActive + dActive > 0 ? hActive / (hActive + dActive) : 0);
      spaceHeatingKwh += boilerFuelKwh * chShare;
      dhwKwh += boilerFuelKwh * (1 - chShare);
      continue;
    }

    const expSpace = Math.max(0, Number(expectedSpaceBySlot?.get?.(slot) || 0));
    const elecKwh = elecBySlot.get(slot) ?? null;
    const localHour = getLocalHourForTz(slot, timezone);

    // Space heating absorbs up to 1.2x expected 2R2C space demand (or all of rem when clearly space heating)
    const spaceAlloc = expSpace >= 0.05 ? Math.min(rem, expSpace * 1.15) : 0;
    spaceHeatingKwh += spaceAlloc;

    const nonSpace = Math.max(0, rem - spaceAlloc);
    if (nonSpace <= 0.005) continue;

    // Probabilistic split of non-space gas between Gas Hob/Oven vs DHW using electricity co-occurrence & local meal hours
    if (!hasGasHobOrOven) {
      dhwKwh += nonSpace;
    } else {
      const isMealHour = (localHour >= 11 && localHour <= 14) || (localHour >= 17 && localHour <= 21);
      const elecSpike = elecKwh != null && elecKwh > elecBaseline + 0.35; // Oven/extractor/kettle co-occurrence
      const pHob = clamp(
        (isMealHour ? 0.45 : 0.12) + (elecSpike ? 0.35 : 0) + (nonSpace <= 0.9 ? 0.1 : -0.15),
        0.05,
        0.92
      );
      hobOvenKwh += nonSpace * pHob;
      dhwKwh += nonSpace * (1 - pHob);
    }
  }

  return {
    totalGasKwh: roundTo(totalGasKwh, 2),
    spaceHeatingKwh: roundTo(spaceHeatingKwh, 2),
    dhwKwh: roundTo(dhwKwh, 2),
    hobOvenKwh: roundTo(hobOvenKwh, 2),
    standbyTrickleKwh: roundTo(standbyTrickleKwh, 2),
    standbyDailyKwh: roundTo(standbySlotKwh * 48, 2),
    spacePct: totalGasKwh > 0 ? roundTo((spaceHeatingKwh / totalGasKwh) * 100, 1) : 0,
    dhwPct: totalGasKwh > 0 ? roundTo((dhwKwh / totalGasKwh) * 100, 1) : 0,
    hobPct: totalGasKwh > 0 ? roundTo((hobOvenKwh / totalGasKwh) * 100, 1) : 0,
    standbyPct: totalGasKwh > 0 ? roundTo((standbyTrickleKwh / totalGasKwh) * 100, 1) : 0,
  };
}

/**
 * One-sided upper CUSUM statistic over standardized residuals.
 */
export function computeCusumUpper(values = [], { target = 0, slack = 0.5 } = {}) {
  let s = 0;
  let maxS = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    s = Math.max(0, s + (v - target - slack));
    if (s > maxS) maxS = s;
  }
  return { current: roundTo(s, 2), peak: roundTo(maxS, 2) };
}

/**
 * Automated Fault Detection & Diagnostics (FDD) Suite:
 * Evaluates 5 physical fault signatures and separates acute push-worthy faults from slow Weekly Digest drift.
 */
export function evaluateCusumFdd({
  readings = [],
  boilerTelemetry6h = [],
  boilerProtocol = "ems_esp",
  rooms = [],
  thermalSamples = [],
  gasRatioSamples = [], // Array of actual/expected heating gas ratios over clean heating hours
  baselineHeatUpRate = 1.5,
  baselineCoolRate = 0.45,
  baselineEnvelopeCoolRate = null,
  flatProfile = null,
  learnedWindSensitivity = null,
  locale = null,
  now = Date.now(),
} = {}) {
  const incidents = [];

  // 1. Short-Cycling Stress (acute -> immediatePush: true)
  // Prefer direct boiler bus telemetry (`heat_starts` monotonic counter or 30s burner transitions) when >= 1h span is available;
  // otherwise fall back to 2-min `readings` heating_inferred 0->1 transitions over last 6 hours.
  const bt6h = (Array.isArray(boilerTelemetry6h) ? boilerTelemetry6h : [])
    .filter((r) => r && Number.isFinite(Number(r.ts)) && (now - Number(r.ts)) <= 6 * 3600000 && Number(r.ts) <= now)
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  let evaluatedShortCyclingViaBus = false;
  if (bt6h.length >= 12 && (Number(bt6h[bt6h.length - 1].ts) - Number(bt6h[0].ts)) >= 55 * 60000) {
    const isOt = boilerProtocol === "opentherm";
    const isRowChFiring = (r) => {
      const explicitOff = r.burnerOn === false || r.burner_on === 0;
      const dhw = Boolean(r.dhw_active ?? r.dhwActive);
      const ch = Boolean(r.heating_active ?? r.heatingActive);
      const rawMod = r.mod_pct ?? r.modulationPct;
      const pct = rawMod != null && rawMod !== "" && Number.isFinite(Number(rawMod)) ? Number(rawMod) : null;
      return !explicitOff && !dhw && ch && (pct == null || pct > 0 || isOt);
    };
    let transitionCycles = 0;
    let startsDelta = 0;
    let prevStarts = finiteOrNull(bt6h[0].heat_starts ?? bt6h[0].heatStarts);
    let hasStartsCounter = prevStarts !== null && prevStarts >= 0;
    let totalOnMs = 0;
    let firstOnTs = null;
    let lastOnTs = null;
    let prevOn = isRowChFiring(bt6h[0]);
    if (prevOn) {
      firstOnTs = Number(bt6h[0].ts);
      lastOnTs = Number(bt6h[0].ts);
    }
    for (let i = 1; i < bt6h.length; i++) {
      const ts = Number(bt6h[i].ts);
      const curOn = isRowChFiring(bt6h[i]);
      const dt = Math.min(5 * 60000, Math.max(0, ts - Number(bt6h[i - 1].ts)));
      if (curOn) {
        totalOnMs += dt;
        if (firstOnTs === null) firstOnTs = ts;
        lastOnTs = ts;
      }
      if (curOn && !prevOn) transitionCycles++;
      prevOn = curOn;

      const curStarts = finiteOrNull(bt6h[i].heat_starts ?? bt6h[i].heatStarts);
      if (curStarts !== null && curStarts >= 0) {
        if (prevStarts !== null) {
          const ds = curStarts - prevStarts;
          if (ds >= 0 && ds <= 20) {
            startsDelta += ds;
            hasStartsCounter = true;
          }
        }
        prevStarts = curStarts;
      }
    }
    evaluatedShortCyclingViaBus = true;
    const cycles = hasStartsCounter ? Math.max(startsDelta, transitionCycles) : transitionCycles;
    const activeSpanHrs = firstOnTs != null && lastOnTs != null
      ? Math.max(1, (lastOnTs - firstOnTs) / 3600000)
      : Math.max(1, (Number(bt6h[bt6h.length - 1].ts) - Number(bt6h[0].ts)) / 3600000);
    const cyclesPerHr = cycles / activeSpanHrs;
    const avgBurnMin = cycles > 0 ? (totalOnMs / 60000) / cycles : 99;
    if (cyclesPerHr >= 5.5 && avgBurnMin <= 5.5 && cycles >= 6) {
      incidents.push({
        id: "fdd:short_cycling:1",
        kind: "short_cycling",
        nodeId: 1,
        severity: "warning",
        immediatePush: true,
        score: roundTo(cyclesPerHr, 2),
        title: "Boiler short-cycling detected",
        detail: `${cyclesPerHr.toFixed(1)} burner cycles/hr (avg burn ${avgBurnMin.toFixed(1)}m, boiler bus). Increase minimum dwell time or check boiler bypass/TRV balance.`,
      });
    }
  }

  const recent6h = !evaluatedShortCyclingViaBus
    ? (Array.isArray(readings) ? readings : [])
        .filter((r) => r && Number.isFinite(r.ts) && (now - r.ts) <= 6 * 3600000 && r.ts <= now)
        .sort((a, b) => a.ts - b.ts)
    : [];
  if (recent6h.length >= 12) {
    let cycles = 0;
    let totalOnMs = 0;
    let firstOnTs = null;
    let lastOnTs = null;
    let prevOn = Boolean(recent6h[0].heating_inferred);
    if (prevOn) { firstOnTs = recent6h[0].ts; lastOnTs = recent6h[0].ts; }
    for (let i = 1; i < recent6h.length; i++) {
      const curOn = Boolean(recent6h[i].heating_inferred);
      const dt = Math.min(10 * 60000, Math.max(0, recent6h[i].ts - recent6h[i - 1].ts));
      if (curOn) {
        totalOnMs += dt;
        if (firstOnTs === null) firstOnTs = recent6h[i].ts;
        lastOnTs = recent6h[i].ts;
      }
      if (curOn && !prevOn) cycles++;
      prevOn = curOn;
    }
    const activeSpanHrs = firstOnTs != null && lastOnTs != null
      ? Math.max(1, (lastOnTs - firstOnTs) / 3600000)
      : Math.max(1, (recent6h[recent6h.length - 1].ts - recent6h[0].ts) / 3600000);
    const cyclesPerHr = cycles / activeSpanHrs;
    const avgBurnMin = cycles > 0 ? (totalOnMs / 60000) / cycles : 99;
    if (cyclesPerHr >= 5.5 && avgBurnMin <= 5.5 && cycles >= 6) {
      incidents.push({
        id: "fdd:short_cycling:1",
        kind: "short_cycling",
        nodeId: 1,
        severity: "warning",
        immediatePush: true,
        score: roundTo(cyclesPerHr, 2),
        title: "Boiler short-cycling detected",
        detail: `${cyclesPerHr.toFixed(1)} burner cycles/hr (avg burn ${avgBurnMin.toFixed(1)}m). Increase minimum dwell time or check boiler bypass/TRV balance.`,
      });
    }
  }

  // 2. Passing / Stuck-Open TRV Valve (acute -> immediatePush: true)
  const anyOtherZoneHeating = (Array.isArray(rooms) ? rooms : []).some(
    (rm) => rm?.thermostat?.heatingActive || rm?.thermostat?.heatingInferred || (rm?.thermostat?.mode === "heat" && rm?.thermostat?.targetC != null && rm?.thermostat?.temperatureC != null && rm.thermostat.targetC > rm.thermostat.temperatureC + 0.2)
  );
  for (const room of (Array.isArray(rooms) ? rooms : [])) {
    const t = room?.thermostat;
    if (!t || !t.available || t.temperatureC == null || t.targetC == null) continue;
    const isSupposedOff = t.mode === "off" || (t.targetC <= t.temperatureC - 1.5);
    const solarActive = Boolean(room.solarGainActive);
    const riseRate = Number(room.riseRateCPerHr ?? 0);
    // Avoid false alarms from cooking/oven heat when boiler is idle unless rise is unusually steep (>= 0.85°C/h) or another zone is calling
    const boilerLikelyRunning = room.boilerActive !== undefined ? Boolean(room.boilerActive) : anyOtherZoneHeating;
    const riseThreshold = boilerLikelyRunning ? 0.45 : 0.85;
    if (isSupposedOff && !solarActive && t.temperatureC >= t.targetC + 1.5 && riseRate >= riseThreshold) {
      incidents.push({
        id: `fdd:passing_trv:${room.nodeId}`,
        kind: "passing_trv",
        nodeId: room.nodeId,
        severity: "warning",
        immediatePush: true,
        score: roundTo(t.temperatureC - t.targetC, 2),
        title: `${room.name}: Passing or stuck-open radiator valve`,
        detail: `Room climbed to ${formatTemp(t.temperatureC, locale)} (${formatDeltaTemp(riseRate, locale, { decimals: 2, signed: true, suffix: "/h" })}) while target is ${formatTemp(t.targetC, locale)} (${t.mode}). Inspect TRV pin/seating.`,
      });
    }
  }

  // 3. Radiator Sludge / Airlock Drift (slow -> Weekly Digest / Insights; ΔT-normalised so cold snaps don't false-alarm!)
  const heatSamples = (Array.isArray(thermalSamples) ? thermalSamples : [])
    .filter((s) => s && s.kind === "heatup" && Number.isFinite(s.rate_c_per_hr))
    .sort((a, b) => a.ts - b.ts);
  if (heatSamples.length >= 8 && baselineHeatUpRate > 0.4) {
    const deficits = heatSamples.slice(-12).map((s) => {
      // Expected net heat-up rate scales mildly downward at extreme cold ΔT > 13°C
      const dtFactor = Number.isFinite(s.delta_t_c) && s.delta_t_c >= 5
        ? clamp(1 - 0.015 * (s.delta_t_c - 13), 0.72, 1.15)
        : 1.0;
      const expectedRate = baselineHeatUpRate * dtFactor;
      return (expectedRate - s.rate_c_per_hr) / Math.max(0.25, expectedRate * 0.25);
    });
    const cusum = computeCusumUpper(deficits, { target: 0, slack: 0.6 });
    if (cusum.current >= 5.0) {
      const recentAvg = heatSamples.slice(-5).reduce((a, b) => a + b.rate_c_per_hr, 0) / Math.min(5, heatSamples.length);
      incidents.push({
        id: "fdd:radiator_sludge:1",
        kind: "radiator_sludge",
        nodeId: 1,
        severity: "info",
        immediatePush: false,
        score: cusum.current,
        title: "Gradual warm-up slowdown (possible radiator air/sludge)",
        detail: `Recent warm-up rate (${formatDeltaTemp(recentAvg, locale, { decimals: 2, signed: false, suffix: "/h" })}) drifted below baseline (${formatDeltaTemp(baselineHeatUpRate, locale, { decimals: 2, signed: false, suffix: "/h" })}, CUSUM=${cusum.current}). Consider bleeding radiators or checking flow temp.`,
      });
    }
  }

  // 4. Boiler Scale / Combustion Efficiency Drift (slow -> Weekly Digest / Insights)
  if (Array.isArray(gasRatioSamples) && gasRatioSamples.length >= 10) {
    const zRatios = gasRatioSamples.slice(-24).map((r) => (Number(r) - 1.0) / 0.12);
    const cusum = computeCusumUpper(zRatios, { target: 0, slack: 0.75 });
    if (cusum.current >= 6.0) {
      const avgRatio = gasRatioSamples.slice(-10).reduce((a, b) => a + Number(b || 1), 0) / 10;
      incidents.push({
        id: "fdd:boiler_scale:1",
        kind: "boiler_scale",
        nodeId: 1,
        severity: "info",
        immediatePush: false,
        score: cusum.current,
        title: "Rising fuel-per-degree ratio (boiler efficiency drift)",
        detail: `Metered fuel is averaging ${Math.round((avgRatio - 1) * 100)}% above modeled heat demand (CUSUM=${cusum.current}). Check boiler service, scale, or return temperature.`,
      });
    }
  }

  // 5. Envelope / Draught Degradation (slow -> Weekly Digest / Insights)
  // Evaluates nocturnal settled (>= 2h post-shutoff) directional-wind-normalized nightly medians
  // so post-boost 2-node air-flush transients, mild nights, brief dark-evening Away trips, and high-rise gales never false-alarm.
  const learnedWind = finiteOrNull(learnedWindSensitivity);
  let effFlatProfile = null;
  if (flatProfile && typeof flatProfile === "object") {
    if (learnedWind !== null && learnedWind >= 0.02 && learnedWind <= 0.35) {
      effFlatProfile = { ...flatProfile, windLossSensitivity: learnedWind };
    } else if (finiteOrNull(flatProfile.windLossSensitivity) === null) {
      effFlatProfile = { ...flatProfile, windLossSensitivity: 0.14 };
    } else {
      effFlatProfile = flatProfile;
    }
  }

  const coolSamples = [];
  for (const s of (Array.isArray(thermalSamples) ? thermalSamples : [])) {
    if (!s || s.kind !== "cooldown") continue;
    const ts = finiteOrNull(s.ts);
    const rate = finiteOrNull(s.rate_c_per_hr);
    const deltaT = finiteOrNull(s.delta_t_c);
    if (ts === null || rate === null || rate <= 0.04 || rate > 2.5) continue;
    if (deltaT === null || deltaT < 5) continue;
    const solar = finiteOrNull(s.solar_wm2);
    if (solar !== null && solar > 25) continue;
    const windKmh = finiteOrNull(s.wind_kmh);
    const windDir = finiteOrNull(s.wind_dir);
    coolSamples.push({
      ts,
      rate,
      deltaT,
      windKmh: windKmh !== null ? Math.max(0, windKmh) : null,
      windDir,
    });
  }
  coolSamples.sort((a, b) => a.ts - b.ts);

  // Group into continuous nightly episodes using the same 4.0h gap as learnEnvelopeDynamics()
  const episodes = [];
  if (coolSamples.length > 0) {
    let curEp = [coolSamples[0]];
    for (let i = 1; i < coolSamples.length; i++) {
      if (coolSamples[i].ts - coolSamples[i - 1].ts <= 4.0 * 3600000) {
        curEp.push(coolSamples[i]);
      } else {
        episodes.push(curEp);
        curEp = [coolSamples[i]];
      }
    }
    episodes.push(curEp);
  }

  // Classify each episode by 2-node settling depth (preserving chronological order):
  //  - "settled": has samples >= 120m post-shutoff (works for both dense nights and slow 2-sample flats)
  //  - "shortMulti": span < 120m but >= 3 samples (or 2 samples spanning >= 90m) -> second-half fallback
  //  - "sparse": 1–2 samples spanning < 90m (pure Phase-1 air-flush; excluded whenever settled/multi episodes exist,
  //    kept intact only for sparse legacy fixtures or homes with exclusively brief setbacks)
  const classified = episodes.map((ep) => {
    const epStartTs = ep[0].ts;
    const afterTransient = ep.filter((s) => s.ts - epStartTs >= 120 * 60000);
    if (afterTransient.length > 0) {
      return { tier: "settled", samples: afterTransient };
    }
    if (ep.length >= 3 || (ep.length === 2 && ep[1].ts - epStartTs >= 90 * 60000)) {
      return { tier: "shortMulti", samples: ep.slice(Math.floor(ep.length / 2)) };
    }
    return { tier: "sparse", samples: ep };
  });

  const settledCount = classified.filter((c) => c.tier === "settled").length;
  const shortMultiCount = classified.filter((c) => c.tier === "shortMulti").length;
  const useSettledOnly = settledCount >= 3 || (settledCount > 0 && settledCount * 2 >= classified.length);
  const useMultiOnly = !useSettledOnly && (settledCount + shortMultiCount > 0);
  const activeEpisodes = useSettledOnly
    ? classified.filter((c) => c.tier === "settled")
    : (useMultiOnly
      ? classified.filter((c) => c.tier !== "sparse")
      : classified);

  const nightly = activeEpisodes.map(({ samples: settledEp }) => {
    const normVals = settledEp.map((s) => {
      const wMult = effFlatProfile && s.windKmh !== null
        ? Math.max(1.0, computeWindHeatLossMultiplier(s.windKmh, s.windDir, effFlatProfile).windHeatLossMultiplier)
        : 1.0;
      return (s.rate * (13 / s.deltaT)) / wMult;
    });
    return median(normVals);
  });

  const envRef = finiteOrNull(baselineEnvelopeCoolRate);
  const coolRef = finiteOrNull(baselineCoolRate);
  const extRef = (envRef !== null && envRef > 0.10) ? envRef : coolRef;

  if (nightly.length >= 6 && extRef !== null && extRef > 0.12) {
    let refRate = extRef;
    if (nightly.length >= 10) {
      const recentCount = Math.min(10, Math.max(5, Math.floor(nightly.length / 2)));
      const older = nightly.slice(0, nightly.length - recentCount);
      refRate = Math.min(extRef, Math.max(0.10, median(older)));
    }
    const evalNights = nightly.slice(-24);
    const sigma = Math.max(0.065, refRate * 0.22);
    const normRates = evalNights.map((r) => (r - refRate) / sigma);
    const cusum = computeCusumUpper(normRates, { target: 0, slack: 0.85 });
    const recentSlice = nightly.slice(-4);
    const recentAvg = recentSlice.reduce((sum, v) => sum + v, 0) / recentSlice.length;
    if (cusum.current >= 4.5 && recentAvg >= refRate * 1.25) {
      incidents.push({
        id: "fdd:envelope_leak:1",
        kind: "envelope_leak",
        nodeId: 1,
        severity: "info",
        immediatePush: false,
        score: cusum.current,
        title: "Faster passive heat loss detected (possible draught/seal leak)",
        detail: `Settled nighttime cooling (${formatDeltaTemp(recentAvg, locale, { decimals: 2, signed: false, suffix: "/h" })} calm-equiv at ΔT=${formatDeltaTemp(13, locale, { decimals: 0, signed: false })}) drifted above baseline (${formatDeltaTemp(refRate, locale, { decimals: 2, signed: false, suffix: "/h" })}, CUSUM=${cusum.current}). Check trickle vents and window seals.`,
      });
    }
  }

  return {
    evaluatedAt: now,
    healthy: incidents.length === 0,
    incidentCount: incidents.length,
    acuteCount: incidents.filter((i) => i.immediatePush).length,
    incidents,
  };
}
