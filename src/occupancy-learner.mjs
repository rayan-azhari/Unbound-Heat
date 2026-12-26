/**
 * Unbound Heat v3.0.0 (Pillar 7): Probabilistic Occupancy Pattern Learner
 *
 * Passively learns exponentially-weighted weekday & weekend 15-minute presence histograms
 * P(home | dayType, slot) from historical readings & geofence transitions.
 *
 * Opt-in Predictive Pre-Arrival:
 *  - Triggers ONLY when occupancy.predictivePreheatEnabled === true,
 *    distinctDays >= minHistoryDays (default 14), and conditional arrival probability
 *    P(arrive within lead window | currently away) >= minConfidence (default 0.75).
 *  - Automatically cancels after autoCancelMinutes (default 30m) if nobody arrives.
 */

const SLOTS_PER_DAY = 96; // 15-minute bins

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function getLocalDaySlot(tsMs, timezone = "Europe/London") {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(tsMs));
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(tsMs));
  }
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  const wd = get("weekday").toLowerCase();
  const h = Number(get("hour")) % 24;
  const m = Number(get("minute"));
  const slot = clamp(Math.floor((h * 60 + m) / 15), 0, SLOTS_PER_DAY - 1);
  return {
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
    isWeekend: wd.startsWith("sat") || wd.startsWith("sun"),
    slot,
  };
}

/**
 * Build/update exponentially-weighted weekday & weekend 96-slot occupancy histograms from readings.
 */
export function buildOccupancyHistograms({
  readings = [],
  timezone = "Europe/London",
  now = Date.now(),
  halfLifeDays = 21,
} = {}) {
  const wdHome = new Float64Array(SLOTS_PER_DAY);
  const wdTot = new Float64Array(SLOTS_PER_DAY);
  const weHome = new Float64Array(SLOTS_PER_DAY);
  const weTot = new Float64Array(SLOTS_PER_DAY);

  // Deduplicate to one observation per (dateStr, slot) so high-frequency bursts don't outweigh normal days
  const seenDaySlots = new Map();
  const distinctDays = new Set();

  for (const r of (Array.isArray(readings) ? readings : [])) {
    if (!r || !Number.isFinite(r.ts) || r.presence_home == null) continue;
    const info = getLocalDaySlot(r.ts, timezone);
    distinctDays.add(info.dateStr);
    const key = `${info.dateStr}|${info.slot}`;
    const prev = seenDaySlots.get(key);
    // If home at any point in the 15-min slot, mark slot as home
    seenDaySlots.set(key, {
      ...info,
      ts: r.ts,
      home: prev ? (prev.home || Boolean(r.presence_home)) : Boolean(r.presence_home),
    });
  }

  const decayTau = Math.max(7, Number(halfLifeDays) || 21) / Math.LN2;
  for (const obs of seenDaySlots.values()) {
    const ageDays = Math.max(0, (now - obs.ts) / 86400000);
    const w = Math.exp(-ageDays / decayTau);
    if (obs.isWeekend) {
      weTot[obs.slot] += w;
      if (obs.home) weHome[obs.slot] += w;
    } else {
      wdTot[obs.slot] += w;
      if (obs.home) wdHome[obs.slot] += w;
    }
  }

  const toProb = (homeArr, totArr) => {
    const out = new Array(SLOTS_PER_DAY);
    for (let s = 0; s < SLOTS_PER_DAY; s++) {
      // Mild Beta(0.5, 0.5) posterior mean so sparse slots stay cautious
      out[s] = totArr[s] > 0.25 ? Number(((homeArr[s] + 0.5) / (totArr[s] + 1.0)).toFixed(3)) : null;
    }
    return out;
  };

  return {
    timezone,
    distinctDays: distinctDays.size,
    weekdayProb: toProb(wdHome, wdTot),
    weekendProb: toProb(weHome, weTot),
    updatedAt: now,
  };
}

/**
 * Evaluate whether an Away home is highly likely to see an arrival within the next leadMinutes.
 */
export function evaluatePredictiveArrival({
  histogram,
  isHome = true,
  occupancyCfg = {},
  timezone = "Europe/London",
  leadMinutes = 45,
  now = Date.now(),
} = {}) {
  const minDays = Math.max(7, Number(occupancyCfg?.minHistoryDays ?? 14));
  const minConf = clamp(Number(occupancyCfg?.minConfidence ?? 0.75), 0.5, 0.99);
  const enabled = Boolean(occupancyCfg?.predictivePreheatEnabled);

  if (!histogram || (histogram.distinctDays || 0) < minDays) {
    return {
      ready: false,
      shouldPreheat: false,
      enabled,
      distinctDays: histogram?.distinctDays || 0,
      minHistoryDays: minDays,
      confidence: 0,
      expectedArrivalSlot: null,
      expectedArrivalOffsetMin: null,
      reason: `Learning occupancy (${histogram?.distinctDays || 0}/${minDays} days)`,
    };
  }

  const info = getLocalDaySlot(now, timezone);
  const curve = info.isWeekend ? histogram.weekendProb : histogram.weekdayProb;
  const curProb = curve?.[info.slot] ?? 0;

  // Look ahead in real UTC epoch milliseconds aligned to upcoming 15-min slot boundaries so midnight
  // day-type transitions (Sun->Mon, Fri->Sat), DST transitions (UK BST spring-forward/fall-back),
  // and mid-slot timestamps (e.g. 17:12 -> 48m to 18:00) always report the exact local slot and lead minutes.
  const maxLookMs = Math.max(15, Math.min(180, Number(leadMinutes) || 45)) * 60000;
  const SLOT_MS = 15 * 60000;
  const nextSlotBoundaryMs = (Math.floor(now / SLOT_MS) + 1) * SLOT_MS;
  let firstArrivalOffsetMin = null;
  let firstArrivalSlot = null;
  let firstArrivalProb = 0;
  let peakProb = 0;
  let peakSlot = null;
  let peakOffsetMin = null;

  for (let stepTs = nextSlotBoundaryMs; stepTs <= now + maxLookMs; stepTs += SLOT_MS) {
    const stepInfo = getLocalDaySlot(stepTs, timezone);
    const stepCurve = stepInfo.isWeekend ? histogram.weekendProb : histogram.weekdayProb;
    const p = stepCurve?.[stepInfo.slot];
    if (p == null) continue;
    const offsetMin = Math.max(1, Math.round((stepTs - now) / 60000));
    if (p > peakProb) {
      peakProb = p;
      peakSlot = stepInfo.slot;
      peakOffsetMin = offsetMin;
    }
    if (firstArrivalOffsetMin == null && p >= minConf && curProb <= 0.55 && (p - curProb) >= 0.20) {
      firstArrivalOffsetMin = offsetMin;
      firstArrivalSlot = stepInfo.slot;
      firstArrivalProb = p;
    }
  }

  // Genuine rising arrival transition: typically away right now (curProb <= 0.55) AND sharp jump to high home probability soon
  const risingEdge = firstArrivalOffsetMin != null;
  const shouldPreheat = Boolean(enabled && !isHome && risingEdge);
  const chosenSlot = risingEdge ? firstArrivalSlot : peakSlot;
  const chosenProb = risingEdge ? firstArrivalProb : peakProb;
  const expectedArrivalOffsetMin = risingEdge ? firstArrivalOffsetMin : peakOffsetMin;

  const fmtSlot = (s) => {
    if (s == null) return null;
    const h = String(Math.floor((s * 15) / 60)).padStart(2, "0");
    const m = String((s * 15) % 60).padStart(2, "0");
    return `${h}:${m}`;
  };

  return {
    ready: true,
    shouldPreheat,
    enabled,
    distinctDays: histogram.distinctDays,
    minHistoryDays: minDays,
    currentHomeProb: Number((curProb || 0).toFixed(2)),
    confidence: Number(chosenProb.toFixed(2)),
    expectedArrivalTime: fmtSlot(chosenSlot),
    expectedArrivalSlot: chosenSlot,
    expectedArrivalOffsetMin,
    reason: shouldPreheat
      ? `Likely arrival around ${fmtSlot(chosenSlot)} (${Math.round(chosenProb * 100)}% confidence)`
      : (risingEdge && !isHome
          ? `Habitual arrival around ${fmtSlot(chosenSlot)} (${Math.round(chosenProb * 100)}%) — predictive pre-heat opt-in is off`
          : "No imminent arrival pattern"),
  };
}
