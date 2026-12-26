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

const SLOT_MS = 30 * 60 * 1000;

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
  rooms = [],
  thermalSamples = [],
  gasRatioSamples = [], // Array of actual/expected heating gas ratios over clean heating hours
  baselineHeatUpRate = 1.5,
  baselineCoolRate = 0.45,
  now = Date.now(),
} = {}) {
  const incidents = [];

  // 1. Short-Cycling Stress (acute -> immediatePush: true)
  // Count heating_inferred 0->1 transitions over last 6 hours
  const recent6h = (Array.isArray(readings) ? readings : [])
    .filter((r) => r && Number.isFinite(r.ts) && (now - r.ts) <= 6 * 3600000 && r.ts <= now)
    .sort((a, b) => a.ts - b.ts);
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
        detail: `Room climbed to ${t.temperatureC.toFixed(1)}°C (+${riseRate.toFixed(2)}°C/h) while target is ${t.targetC.toFixed(1)}°C (${t.mode}). Inspect TRV pin/seating.`,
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
        detail: `Recent warm-up rate (${recentAvg.toFixed(2)}°C/h) drifted below baseline (${baselineHeatUpRate.toFixed(2)}°C/h, CUSUM=${cusum.current}). Consider bleeding radiators or checking flow temp.`,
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
  const coolSamples = (Array.isArray(thermalSamples) ? thermalSamples : [])
    .filter((s) => s && s.kind === "cooldown" && Number.isFinite(s.rate_c_per_hr) && Number.isFinite(s.delta_t_c) && s.delta_t_c >= 5)
    .sort((a, b) => a.ts - b.ts);
  if (coolSamples.length >= 8 && baselineCoolRate > 0.15) {
    const normRates = coolSamples.slice(-12).map((s) => (s.rate_c_per_hr * (13 / s.delta_t_c) - baselineCoolRate) / Math.max(0.1, baselineCoolRate * 0.25));
    const cusum = computeCusumUpper(normRates, { target: 0, slack: 0.65 });
    if (cusum.current >= 5.5) {
      incidents.push({
        id: "fdd:envelope_leak:1",
        kind: "envelope_leak",
        nodeId: 1,
        severity: "info",
        immediatePush: false,
        score: cusum.current,
        title: "Faster passive heat loss detected (possible draught/seal leak)",
        detail: `Nighttime cooling drifted consistently faster than baseline (${baselineCoolRate.toFixed(2)}°C/h at ΔT=13°C, CUSUM=${cusum.current}). Check trickle vents and window seals.`,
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
