/**
 * Unbound Heat: Transparent Behavioural Schedule Suggestions, Boiler Maintenance Tracker,
 * HDD Performance, Tariff Replay, CIBSE TM59 Overheating Advisor, Hydraulic Balance,
 * 30-Day What-If Replay Coach & Optimal Settings Advisor.
 */

import { simulateFlowTemperature, computeHeatPumpCop } from "./energy.mjs";

function localParts(ts, timezone = "Europe/London") {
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
    }).formatToParts(new Date(ts));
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
    }).formatToParts(new Date(ts));
  }
  const weekday = parts.find((p) => p.type === "weekday")?.value || "Mon";
  const hour = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value || 0);
  const year = parts.find((p) => p.type === "year")?.value || "2026";
  const month = parts.find((p) => p.type === "month")?.value || "01";
  const day = parts.find((p) => p.type === "day")?.value || "01";
  return {
    dateStr: `${year}-${month}-${day}`,
    isWeekend: weekday === "Sat" || weekday === "Sun",
    minutesOfDay: hour * 60 + minute,
  };
}

function parseHHMM(str) {
  const [h, m] = String(str || "00:00").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function formatHHMM(totalMins) {
  const m = Math.max(0, Math.min(1425, Math.round(totalMins / 15) * 15));
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function roundHalf(c) {
  return Math.round(c * 2) / 2;
}

function extractTargetFromEvent(ev) {
  const txt = `${ev.title || ""} ${ev.detail || ""}`;
  const m = txt.match(/(\d{1,2}(?:\.\d)?)\s*°C/i);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) && val >= 10 && val <= 26 ? roundHalf(val) : null;
}

function scheduledTargetAt(blocks, minutesOfDay) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const sorted = [...blocks]
    .filter((b) => b && typeof b.start === "string" && Number.isFinite(Number(b.targetC)))
    .map((b) => ({ ...b, mins: parseHHMM(b.start), targetC: Number(b.targetC) }))
    .sort((a, b) => a.mins - b.mins);
  if (!sorted.length) return null;
  let active = sorted[sorted.length - 1];
  for (const b of sorted) {
    if (b.mins <= minutesOfDay) active = b;
  }
  return active.targetC;
}

export function computeScheduleSuggestions({ events = [], schedules = {}, dismissedIds = [], timezone = "Europe/London" }) {
  const dismissed = new Set(Array.isArray(dismissedIds) ? dismissedIds : []);
  const relevant = events.filter((e) => ["manual", "boost", "override"].includes(e.category));

  const buckets = new Map();
  for (const ev of relevant) {
    const targetC = extractTargetFromEvent(ev);
    if (targetC == null) continue;
    const lp = localParts(ev.ts, timezone);
    const schedKey = lp.isWeekend ? "weekend" : "weekday";
    const slot = Math.floor(lp.minutesOfDay / 30) * 30;
    const key = `${schedKey}:${slot}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ targetC, minutesOfDay: lp.minutesOfDay, dateStr: lp.dateStr, category: ev.category });
  }

  const suggestions = [];
  for (const [key, items] of buckets.entries()) {
    if (items.length < 3) continue;
    const distinctDays = new Set(items.map((i) => i.dateStr)).size;
    if (distinctDays < 3) continue;
    const [scheduleKey] = key.split(":");
    const sortedTemps = items.map((i) => i.targetC).sort((a, b) => a - b);
    const medianTarget = sortedTemps[Math.floor(sortedTemps.length / 2)];
    const avgMin = Math.round(items.reduce((s, i) => s + i.minutesOfDay, 0) / items.length);
    const startHHMM = formatHHMM(avgMin);
    const currentTarget = scheduledTargetAt(schedules[scheduleKey], avgMin);

    if (currentTarget != null && Math.abs(medianTarget - currentTarget) < 0.5) continue;

    const id = `${scheduleKey}:${startHHMM}:${medianTarget.toFixed(1)}`;
    if (dismissed.has(id)) continue;

    const verb = currentTarget == null || medianTarget > currentTarget ? "raised or boosted" : "lowered";
    const periodLabel = avgMin < 600 ? "Morning" : avgMin < 1020 ? "Day" : avgMin < 1320 ? "Evening" : "Late Evening";

    suggestions.push({
      id,
      scheduleKey,
      startHHMM,
      suggestedTargetC: medianTarget,
      currentTargetC: currentTarget,
      count: items.length,
      distinctDays,
      label: periodLabel,
      reason: `You ${verb} heating to ${medianTarget.toFixed(1)}°C around ${startHHMM} (${items.length} times across ${distinctDays} days on ${scheduleKey}s). Update ${scheduleKey} schedule?`,
    });
  }

  return suggestions.sort((a, b) => b.count - a.count).slice(0, 3);
}

export function applyScheduleSuggestion(schedules, suggestion, { frostMinC = 8 } = {}) {
  const next = structuredClone(schedules || {});
  const key = suggestion.scheduleKey;
  if (!Array.isArray(next[key])) next[key] = [];

  const minC = Math.max(5, Number(frostMinC ?? 8));
  const clampedTarget = Math.max(minC, Math.min(26, roundHalf(Number(suggestion.suggestedTargetC))));
  const rawTargetMins = parseHHMM(suggestion.startHHMM);
  const targetStart = rawTargetMins > 1425 ? "23:45" : (rawTargetMins < 0 ? "00:00" : String(suggestion.startHHMM || "00:00"));
  const targetMins = parseHHMM(targetStart);
  const isCoolSetbackBlock = (b) => Number(b?.targetC) <= 18.5 && clampedTarget - Number(b?.targetC) >= 2.0;

  const prevCoolSetbacks = next[key].filter((b) => b && isCoolSetbackBlock(b));
  const ensureOvernightSetback = (templateBlk) => {
    const hasOvernightSetback = next[key].some((b) => {
      const m = parseHHMM(b?.start);
      return m >= 0 && m <= 60 && Number(b?.targetC) <= 18.5;
    });
    if (hasOvernightSetback) return;
    const occupied = new Set(next[key].map((b) => b?.start));
    const recoveryStart = ["00:00", "00:30", "00:15", "00:45"].find((s) => !occupied.has(s)) || "00:00";
    next[key].push({
      ...templateBlk,
      start: recoveryStart,
    });
  };

  // Preserve any cool Night setback block whose start time collides with targetStart (regardless of whether an existing warm block is updated or inserted)
  const collidingSetbackIdx = next[key].findIndex((b) => b && b.start === targetStart && isCoolSetbackBlock(b));
  if (collidingSetbackIdx >= 0) {
    const setbackBlk = next[key][collidingSetbackIdx];
    const occupied = new Set(
      next[key]
        .filter((_, idx) => idx !== collidingSetbackIdx)
        .map((b) => b?.start)
    );
    occupied.add(targetStart);
    let candidateMins = parseHHMM(setbackBlk.start) + 60;
    let chosenStart = null;
    while (candidateMins <= 1425) {
      const hhmm = formatHHMM(candidateMins);
      if (!occupied.has(hhmm)) {
        chosenStart = hhmm;
        break;
      }
      candidateMins += 15;
    }
    if (chosenStart) {
      next[key][collidingSetbackIdx] = {
        ...setbackBlk,
        start: chosenStart,
      };
    } else {
      // Pushed past midnight (or all late slots occupied): remove exact-slot collision and guarantee a 00:00/00:30 overnight setback recovery block
      next[key].splice(collidingSetbackIdx, 1);
      ensureOvernightSetback(setbackBlk);
    }
  }

  const existingIdx = next[key].findIndex((b) => {
    if (Math.abs(parseHHMM(b.start) - targetMins) > 30) return false;
    if (isCoolSetbackBlock(b)) return false;
    return true;
  });

  if (existingIdx >= 0) {
    next[key][existingIdx] = {
      ...next[key][existingIdx],
      start: targetStart,
      targetC: clampedTarget,
    };
  } else {
    next[key].push({
      start: targetStart,
      targetC: clampedTarget,
      label: suggestion.label || "Learned",
    });
  }

  // If a late-evening warm suggestion (>= 22:00) becomes the last block of the day on a schedule
  // that previously had a cool Night setback and lacks an overnight 00:00..01:00 setback, add a recovery setback
  if (targetMins >= 22 * 60 && prevCoolSetbacks.length > 0) {
    const latestAfter = [...next[key]]
      .filter((b) => b && typeof b.start === "string")
      .sort((a, b) => parseHHMM(a.start) - parseHHMM(b.start))
      .at(-1);
    if (latestAfter && latestAfter.start === targetStart && Number(latestAfter.targetC) > 18.5) {
      ensureOvernightSetback(prevCoolSetbacks[prevCoolSetbacks.length - 1]);
    }
  }

  const byStart = new Map();
  for (const blk of next[key]) {
    if (!blk || typeof blk.start !== "string") continue;
    byStart.set(blk.start, blk);
  }
  next[key] = Array.from(byStart.values()).sort((a, b) => parseHHMM(a.start) - parseHHMM(b.start));
  return next;
}

export function computeMaintenanceStatus({ maintenanceCfg = {}, totalHeatingHours = 0, lastHeatingTs = null, now = Date.now() }) {
  const enabled = maintenanceCfg.enabled !== false;
  const intervalMonths = Math.max(3, Math.min(36, Number(maintenanceCfg.serviceIntervalMonths ?? 12)));
  const bleedIntervalHours = Math.max(100, Math.min(3000, Number(maintenanceCfg.bleedCheckHours ?? 500)));
  const lastBleedHours = Number(maintenanceCfg.lastBleedHours ?? 0);
  const hoursSinceBleed = Math.max(0, Number((totalHeatingHours - lastBleedHours).toFixed(1)));
  const bleedCheckDue = enabled && hoursSinceBleed >= bleedIntervalHours;

  const valveExerciseEnabled = Boolean(maintenanceCfg.valveExerciseEnabled);
  const valveExerciseIntervalDays = Math.max(7, Math.min(90, Number(maintenanceCfg.valveExerciseIntervalDays ?? 30)));
  const lastValveExerciseAt = Number.isFinite(Number(maintenanceCfg.lastValveExerciseAt))
    ? Number(maintenanceCfg.lastValveExerciseAt)
    : null;
  const daysSinceLastHeating = Number.isFinite(Number(lastHeatingTs)) && Number(lastHeatingTs) > 0
    ? Math.max(0, Math.floor((now - Number(lastHeatingTs)) / 86400000))
    : null;
  const daysSinceValveExercise = lastValveExerciseAt
    ? Math.max(0, Math.floor((now - lastValveExerciseAt) / 86400000))
    : null;
  const valveExerciseDue = Boolean(
    enabled &&
    daysSinceLastHeating !== null &&
    daysSinceLastHeating >= valveExerciseIntervalDays &&
    (daysSinceValveExercise === null || daysSinceValveExercise >= valveExerciseIntervalDays)
  );

  let daysUntilService = null;
  let serviceDue = false;
  let serviceOverdue = false;
  let nextServiceDate = null;

  if (maintenanceCfg.lastServiceDate && /^\d{4}-\d{2}-\d{2}$/.test(maintenanceCfg.lastServiceDate)) {
    const dt = new Date(`${maintenanceCfg.lastServiceDate}T09:00:00Z`);
    if (!Number.isNaN(dt.getTime())) {
      const nextDt = new Date(dt);
      nextDt.setUTCMonth(nextDt.getUTCMonth() + intervalMonths);
      nextServiceDate = nextDt.toISOString().slice(0, 10);
      daysUntilService = Math.ceil((nextDt.getTime() - now) / 86400000);
      serviceOverdue = enabled && daysUntilService < 0;
      serviceDue = enabled && daysUntilService <= 30;
    }
  }

  let summary = "Set your last boiler service date in Settings for annual reminders.";
  if (serviceOverdue) {
    summary = `Annual Gas Safe boiler service is overdue by ${Math.abs(daysUntilService)} days (due ${nextServiceDate}).`;
  } else if (serviceDue) {
    summary = `Annual boiler service due in ${daysUntilService} days (${nextServiceDate}).`;
  } else if (bleedCheckDue) {
    summary = `${hoursSinceBleed.toFixed(0)}h of heating logged since last check: inspect boiler pressure (1.0 to 1.5 bar) and bleed radiators.`;
  } else if (valveExerciseDue) {
    summary = valveExerciseEnabled
      ? `${daysSinceLastHeating}d idle: monthly 3-minute TRV anti-seize pin exercise queued (runs daytime 10:00–16:00).`
      : `${daysSinceLastHeating}d without heating: exercise radiator valves briefly or enable monthly anti-seize in Settings.`;
  } else if (nextServiceDate) {
    summary = `Next boiler service due ${nextServiceDate} (${daysUntilService} days) · ${hoursSinceBleed.toFixed(0)}/${bleedIntervalHours}h until radiator check.`;
  }

  return {
    enabled,
    totalHeatingHours: Number(totalHeatingHours.toFixed(1)),
    hoursSinceBleed,
    bleedIntervalHours,
    bleedCheckDue,
    lastServiceDate: maintenanceCfg.lastServiceDate || null,
    nextServiceDate,
    daysUntilService,
    serviceDue,
    serviceOverdue,
    valveExerciseEnabled,
    valveExerciseIntervalDays,
    lastValveExerciseAt,
    daysSinceLastHeating,
    valveExerciseDue,
    summary,
  };
}

// Heating Degree Days (UK CIBSE 15.5°C base) energy efficiency normalisation.
// Prefers space-heating-only kWh and strictly overlapping telemetry window to avoid DHW & DCC-lag distortion.
export function computeHddPerformance({
  readings = [],
  summary = null,
  spaceHeatingKwh = null,
  gasKwh = null,
  estKwh = 0,
  windowStartMs = null,
  windowEndMs = null,
  coveredSlots = null,
  baseTempC = 15.5,
  floorAreaM2 = 60,
} = {}) {
  const hasCoveredSlots = coveredSlots instanceof Set && coveredSlots.size > 0;
  const hasExplicitBounds = Number.isFinite(windowStartMs) || Number.isFinite(windowEndMs) || hasCoveredSlots;
  let hdd = (!hasExplicitBounds && Number.isFinite(summary?.hdd) && summary.hdd > 0)
    ? Number(summary.hdd)
    : 0;

  if (hdd <= 0 && Array.isArray(readings) && readings.length > 1) {
    // Adaptive gap cap so downsampled arrays never lose elapsed time
    const gaps = [];
    for (let i = 1; i < readings.length; i++) {
      const g = (readings[i].ts - readings[i - 1].ts) / 60000;
      if (g > 0 && g <= 60) gaps.push(g);
    }
    gaps.sort((a, b) => a - b);
    const maxGapMs = gaps.length
      ? Math.max(5, Math.min(30, gaps[Math.floor(gaps.length / 2)] * 1.5)) * 60000
      : 5 * 60000;

    for (let i = 1; i < readings.length; i++) {
      const r = readings[i];
      if (r?.outdoor_c == null) continue;
      if (Number.isFinite(windowStartMs) && r.ts < windowStartMs) continue;
      if (Number.isFinite(windowEndMs) && r.ts > windowEndMs) continue;
      if (hasCoveredSlots) {
        const slotKey = Math.floor(r.ts / 1800000) * 1800000;
        if (!coveredSlots.has(slotKey)) continue;
      }
      const dtHours = Math.min(r.ts - readings[i - 1].ts, maxGapMs) / 3600000;
      if (dtHours <= 0) continue;
      hdd += (Math.max(0, baseTempC - r.outdoor_c) * dtHours) / 24;
    }
  }
  hdd = Number(hdd.toFixed(2));

  const hasSpaceDisagg = spaceHeatingKwh !== null && spaceHeatingKwh !== undefined && spaceHeatingKwh !== "" && Number.isFinite(Number(spaceHeatingKwh)) && Number(spaceHeatingKwh) >= 0;
  const useSpaceMetered = hasSpaceDisagg;
  const useTotalMetered = !hasSpaceDisagg && gasKwh != null && Number(gasKwh) > 0;
  const energyKwh = Number((useSpaceMetered ? Number(spaceHeatingKwh) : useTotalMetered ? Number(gasKwh) : Number(estKwh || 0)).toFixed(2));
  const source = useSpaceMetered ? "metered_space" : useTotalMetered ? "metered" : "estimated";
  const area = Math.max(20, Number(floorAreaM2 || 60));

  if (hdd < 0.5 || energyKwh <= 0) {
    return {
      available: false,
      baseTempC,
      hdd,
      energyKwh,
      source,
      kwhPerHdd: null,
      whPerHddPerM2: null,
      rating: null,
    };
  }

  const kwhPerHdd = Number((energyKwh / hdd).toFixed(2));
  const whPerHddPerM2 = Math.round((kwhPerHdd * 1000) / area);
  const rating =
    whPerHddPerM2 <= 45 ? "Excellent" :
    whPerHddPerM2 <= 75 ? "Good" :
    whPerHddPerM2 <= 115 ? "Average" :
    "High loss";

  return {
    available: true,
    baseTempC,
    hdd,
    energyKwh,
    source,
    kwhPerHdd,
    whPerHddPerM2,
    rating,
  };
}

// Replay metered consumption against benchmark tariffs (honoring live Agile/Cosy/ToU & historical Tracker)
export function computeTariffReplay({
  gasKwh = 0,
  gasReadings = [],
  gasDays = null,
  elecReadings = [],
  elecDays = null,
  energyCfg = {},
  energyService = null,
} = {}) {
  const inferredElecDays = Array.isArray(elecReadings) && elecReadings.length > 0
    ? (elecReadings.length * 0.5) / 24
    : 1;
  const inferredGasDays = Array.isArray(gasReadings) && gasReadings.length > 0
    ? (gasReadings.length * 0.5) / 24
    : 1;
  const gDays = Math.max(0.25, Number(gasDays ?? inferredGasDays) || 1);
  const eDays = Math.max(0.25, Number(elecDays ?? inferredElecDays) || 1);
  const tou = energyCfg?.tou || {};
  const isElectricHeat = energyCfg?.heatingSource === "heat_pump" || energyCfg?.heatingSource === "electric_direct";
  const isFixedMode = !energyCfg?.tariffMode || energyCfg?.tariffMode === "fixed";
  const hasExplicitUnitRate = energyCfg?.unitRatePence != null && energyCfg?.unitRatePence !== "" && Number.isFinite(Number(energyCfg.unitRatePence)) && Number(energyCfg.unitRatePence) > 0;
  const fallbackRatePence = (isElectricHeat && isFixedMode && hasExplicitUnitRate)
    ? Number(energyCfg.unitRatePence)
    : Number(tou.amberRatePence ?? 25.0);
  const currentElecStanding = Math.max(0, Number(tou.standingChargePence ?? 36.0));
  const tz = energyCfg?.timezone || "Europe/London";
  const currency = energyCfg?.currencySymbol || "£";

  let elecResult = {
    available: false,
    currency,
    currentGbp: null,
    benchmarks: [],
    bestOption: null,
    potentialAnnualSavingGbp: 0,
  };

  if (Array.isArray(elecReadings) && elecReadings.length > 0) {
    let curUnitPence = 0;
    let totalKwh = 0;
    let nightKwh = 0;
    let dayKwh = 0;
    let currentLabel = tou.name || "Current Tariff";

    for (const r of elecReadings) {
      const kwh = Number(r?.kwh || 0);
      if (!Number.isFinite(kwh) || kwh <= 0) continue;
      totalKwh += kwh;
      const dt = new Date(r.ts);
      let ratePence = fallbackRatePence;
      if (energyService?.getActiveElectricityUnitRatePence) {
        const res = energyService.getActiveElectricityUnitRatePence(dt);
        if (Number.isFinite(res?.unitRatePence)) {
          ratePence = res.unitRatePence;
          if (res.source) currentLabel = res.source;
        }
      } else if ((tou.enabled || energyCfg?.tariffMode === "tou_static") && energyService?.getActiveElectricityBand) {
        const bandInfo = energyService.getActiveElectricityBand(dt);
        if (bandInfo) ratePence = bandInfo.ratePence;
      }
      curUnitPence += kwh * ratePence;

      let hr = dt.getUTCHours();
      try {
        const hp = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).formatToParts(dt);
        hr = Number(hp.find((p) => p.type === "hour")?.value || 0) % 24;
      } catch {}
      if (hr >= 0 && hr < 7) nightKwh += kwh;
      else dayKwh += kwh;
    }

    const currentGbp = Number(((curUnitPence + currentElecStanding * eDays) / 100).toFixed(2));
    const flatGbp = Number(((totalKwh * 24.5 + 60.0 * eDays) / 100).toFixed(2));
    const offPeakGbp = Number(((nightKwh * 14.0 + dayKwh * 27.5 + 50.0 * eDays) / 100).toFixed(2));

    const benchmarks = [
      { id: "current", name: currentLabel, periodGbp: currentGbp, annualGbp: Math.round((currentGbp / eDays) * 365) },
      { id: "uk_flat", name: "UK Standard Flat (24.5p)", periodGbp: flatGbp, annualGbp: Math.round((flatGbp / eDays) * 365) },
      { id: "uk_offpeak", name: "Off-Peak Night (14p/27.5p)", periodGbp: offPeakGbp, annualGbp: Math.round((offPeakGbp / eDays) * 365) },
    ];
    const best = [...benchmarks].sort((a, b) => a.periodGbp - b.periodGbp)[0];
    const potentialAnnualSavingGbp = Math.max(0, Math.round(((currentGbp - best.periodGbp) / eDays) * 365));

    elecResult = {
      available: true,
      currency,
      currentGbp,
      benchmarks,
      bestOption: best.name,
      potentialAnnualSavingGbp,
    };
  }

  let gasResult = {
    available: false,
    currency,
    currentGbp: null,
    priceCapGbp: null,
    diffGbp: null,
  };

  if (Number(gasKwh) > 0) {
    const gasStanding = Math.max(0, Number(energyCfg?.standingChargePence ?? 31.6));
    let curGasUnitPence = 0;
    if (Array.isArray(gasReadings) && gasReadings.length > 0 && energyService?.getActiveGasUnitRatePence) {
      for (const r of gasReadings) {
        const kwh = Number(r?.kwh || 0);
        if (!Number.isFinite(kwh) || kwh <= 0) continue;
        const rate = energyService.getActiveGasUnitRatePence(new Date(r.ts)).unitRatePence;
        curGasUnitPence += kwh * rate;
      }
    } else {
      const gasRate = energyService?.getActiveGasUnitRatePence
        ? energyService.getActiveGasUnitRatePence().unitRatePence
        : Number(energyCfg?.unitRatePence ?? 6.24);
      curGasUnitPence = gasKwh * gasRate;
    }
    const currentGbp = Number(((curGasUnitPence + gasStanding * gDays) / 100).toFixed(2));
    const priceCapGbp = Number(((gasKwh * 6.34 + 31.65 * gDays) / 100).toFixed(2));
    gasResult = {
      available: true,
      currency,
      days: Number(gDays.toFixed(2)),
      currentGbp,
      priceCapGbp,
      diffGbp: Number((currentGbp - priceCapGbp).toFixed(2)),
    };
  }

  return { currency, electricity: elecResult, gas: gasResult };
}

// Summer overheating and night-purge ventilation advisor (CIBSE TM59 adaptive limits)
export function computeOverheatingAdvisor({
  indoorC = null,
  outdoorC = null,
  outdoorDewPointC = null,
  runningMeanOutdoorC = null,
  localHour = null,
  weather = null,
  flatProfile = {},
  activeMode = "auto",
} = {}) {
  if (!Number.isFinite(indoorC)) {
    return { active: false, level: "normal", headline: "", advice: "" };
  }

  const directWm2 = Number(weather?.exposure?.currentDirectWm2 || 0);
  const next2hWm2 = Number(weather?.exposure?.next2hMaxDirectWm2 || 0);
  const walls = Array.isArray(flatProfile?.exposedWalls) && flatProfile.exposedWalls.length
    ? flatProfile.exposedWalls.join(", ")
    : "sun-facing";

  // 1. Night-purge cooling does NOT require outdoorC >= 20°C (normal UK summer nights are 12–18°C!)
  if (
    indoorC >= 23.5 &&
    Number.isFinite(outdoorC) &&
    outdoorC <= indoorC - 1.5 &&
    outdoorC >= 8.0 &&
    (outdoorDewPointC == null || outdoorDewPointC < 17.5)
  ) {
    return {
      active: true,
      level: "night_purge",
      headline: "Cooler outside: ventilate now",
      advice: `Indoor is ${indoorC.toFixed(1)}°C while outdoor is ${outdoorC.toFixed(1)}°C. Open windows for cross-ventilation to purge heat naturally.`,
    };
  }

  // CIBSE TM59 / BS EN 15251 Cat II Criterion (a): T_max = 0.33 * T_rm + 18.8 + 3.0 = 0.33 * T_rm + 21.8°C
  // Criterion (b): bedrooms overnight (22:00-07:00) capped at 26.0°C
  const isOvernight = Number.isFinite(localHour) && (localHour >= 22 || localHour < 7);
  const rawAdaptiveMax = Number.isFinite(runningMeanOutdoorC)
    ? Math.max(25.0, Math.min(29.0, Number((0.33 * runningMeanOutdoorC + 21.8).toFixed(1))))
    : 25.0;
  const adaptiveMaxC = isOvernight ? Math.min(26.0, rawAdaptiveMax) : rawAdaptiveMax;

  const isWarmConditions = (Number.isFinite(outdoorC) && outdoorC >= 20) || directWm2 >= 250 || next2hWm2 >= 300;
  if (indoorC < 23.5 || !isWarmConditions) {
    return { active: false, level: "normal", headline: "", advice: "" };
  }

  if (indoorC >= adaptiveMaxC) {
    const modeNote = activeMode === "off" ? "" : " Switch heating Off if not needed.";
    return {
      active: true,
      level: "overheating",
      headline: "Peak heat: keep blinds & windows shut",
      advice: `Indoor has reached ${indoorC.toFixed(1)}°C (CIBSE TM59 threshold ${adaptiveMaxC.toFixed(1)}°C). Keep windows and blinds closed until outdoor air drops below indoor temperature.${modeNote}`,
    };
  }

  if (directWm2 >= 250 || next2hWm2 >= 300) {
    return {
      active: true,
      level: "pre_shade",
      headline: "Strong sun ahead: pre-shade windows",
      advice: `Direct solar load is ${Math.round(Math.max(directWm2, next2hWm2))} W/m² on ${walls} walls. Closing blinds early reduces afternoon overheating.`,
    };
  }

  return { active: false, level: "normal", headline: "", advice: "" };
}

// Multi-room hydraulic balance hint comparing room warm-up speeds, stalled/airlocked radiators, and lagging zones
export function computeHydraulicBalance({ rooms = [], riseRatesByNode = new Map() } = {}) {
  if (!Array.isArray(rooms) || rooms.length <= 1) {
    return {
      status: "single_zone",
      rooms: [],
      summary: "Single-zone controller; multi-room radiator balance checks activate when 2+ Matter rooms are paired.",
    };
  }

  const entries = rooms.map((r) => {
    const t = r.thermostat || {};
    const gapC = t.temperatureC != null && t.targetC != null ? Number((t.targetC - t.temperatureC).toFixed(2)) : null;
    const calling = t.mode === "heat" && gapC != null && gapC >= 0.5;
    const satisfied = t.mode === "heat" && gapC != null && gapC <= 0.2;
    const riseRate = Number(riseRatesByNode.get(r.nodeId) ?? 0);
    return {
      nodeId: r.nodeId,
      name: r.name,
      gapC,
      calling,
      satisfied,
      riseRateCPerHr: Number(riseRate.toFixed(2)),
      flagged: false,
      note: "",
    };
  });

  const anySatisfied = entries.some((e) => e.satisfied);
  const fastestCallingRate = Math.max(0, ...entries.filter((e) => e.calling).map((e) => e.riseRateCPerHr));

  let flaggedCount = 0;
  for (const e of entries) {
    if (!e.calling) continue;
    // Flag dead/airlocked/stuck-closed radiators even when riseRate <= 0!
    if (e.gapC >= 1.0 && e.riseRateCPerHr <= 0.15 && (anySatisfied || fastestCallingRate >= 0.6)) {
      e.flagged = true;
      e.note = e.riseRateCPerHr <= 0
        ? `Not warming (${e.riseRateCPerHr}°C/h with ${e.gapC.toFixed(1)}°C gap) — check airlock, stuck TRV pin, or boiler call`
        : `Lagging ${e.gapC.toFixed(1)}°C behind target (+${e.riseRateCPerHr}°C/h)`;
      flaggedCount++;
    } else if (fastestCallingRate >= 0.8 && e.riseRateCPerHr < fastestCallingRate * 0.45) {
      e.flagged = true;
      e.note = `Warming slowly (${e.riseRateCPerHr}°C/h vs ${fastestCallingRate.toFixed(2)}°C/h fastest room)`;
      flaggedCount++;
    } else if (e.gapC >= 1.0 && anySatisfied && e.riseRateCPerHr < 0.5) {
      e.flagged = true;
      e.note = `Lagging ${e.gapC.toFixed(1)}°C behind target while another zone is satisfied`;
      flaggedCount++;
    }
  }

  return {
    status: flaggedCount > 0 ? "check_suggested" : "balanced",
    rooms: entries,
    summary: flaggedCount > 0
      ? `${flaggedCount} room(s) warming slower than other zones. Check TRV pin, air bleed, or lockshield valve balance.`
      : "All active rooms are warming in balance.",
  };
}

/**
 * Unbound Heat v3.0.0 (Pillar 8): 30-Day What-If Replay Coach
 * Replays stored telemetry under counterfactual schedule offset, boiler flow temp, and away setback
 * to quantify realistic monthly £ savings before changing settings.
 */
export function computeWhatIfReplay({
  readings = [],
  flatProfile = {},
  energyCfg = {},
  deltaTargetC = 0,
  simFlowTempC = null,
  awaySetbackC = null,
} = {}) {
  const list = Array.isArray(readings) ? readings : [];
  const dTarget = Math.max(-3.0, Math.min(2.0, Number(deltaTargetC) || 0));
  const heatingSource = energyCfg?.heatingSource || "gas_boiler";
  const isHp = heatingSource === "heat_pump";
  const isElec = heatingSource === "electric_direct";
  const minAllowedFlow = isHp ? 30 : 40;
  const baseFlowC = Number(flatProfile?.boilerFlowTempC ?? (isHp ? 45 : 58));
  const hasSimFlow = simFlowTempC !== null && simFlowTempC !== undefined && simFlowTempC !== "" && Number.isFinite(Number(simFlowTempC));
  const flowC = hasSimFlow
    ? Math.max(minAllowedFlow, Math.min(80, Number(simFlowTempC)))
    : baseFlowC;
  const baseAwayC = Number(energyCfg?.awayC ?? 16);
  const hasSimAway = awaySetbackC !== null && awaySetbackC !== undefined && awaySetbackC !== "" && Number.isFinite(Number(awaySetbackC));
  const simAwayC = hasSimAway
    ? Math.max(10, Math.min(20, Number(awaySetbackC)))
    : baseAwayC;
  const hasUnitRate = energyCfg?.unitRatePence != null && energyCfg.unitRatePence !== "" && Number.isFinite(Number(energyCfg.unitRatePence));
  const unitRateP = Math.max(
    1,
    Number((isHp || isElec)
      ? (hasUnitRate ? energyCfg.unitRatePence : (energyCfg?.tou?.amberRatePence ?? 24.5))
      : (hasUnitRate ? energyCfg.unitRatePence : 6.24))
  );
  const currency = energyCfg?.currencySymbol || energyCfg?.currency || "£";
  const htcWPerK = Math.max(30, Number(energyCfg?.learned?.ekfHtcWPerK ?? energyCfg?.boiler?.calibratedHtcWPerK ?? energyCfg?.learned?.htcWPerK ?? 115));
  const cTotalKwhPerK = Math.max(0.8, Number(energyCfg?.learned?.ekfParams ? (energyCfg.learned.ekfParams.cI + energyCfg.learned.ekfParams.cE) : (Number(flatProfile?.floorAreaM2 ?? 60) * 0.045)));

  const effAt = (fC) => {
    // Condensing curve aligned with energy.mjs (return ~ fC - 11°C)
    const ret = fC - 11;
    if (ret <= 35) return 0.96;
    if (ret <= 54) return 0.96 - ((ret - 35) / 19) * 0.08;
    return Math.max(0.81, 0.88 - ((ret - 54) / 20) * 0.06);
  };
  const conversionFactorAt = (outC, fC) => {
    if (isHp) return Math.max(1.2, computeHeatPumpCop(outC, fC));
    if (isElec) return 1.0;
    return effAt(fC);
  };

  if (list.length < 4) {
    const fallbackConv = conversionFactorAt(7.0, flowC);
    const fallbackEffPct = Math.round(fallbackConv * 100);
    return {
      available: false,
      heatingSource,
      daysCovered: 0,
      currency,
      deltaTargetC: dTarget,
      simFlowTempC: flowC,
      awaySetbackC: simAwayC,
      baselineKwh: 0,
      simKwh: 0,
      baselineCostGbp: 0,
      simCostGbp: 0,
      deltaMonthlyGbp: 0,
      deltaPct: 0,
      simEffPct: fallbackEffPct,
      simSeasonalCop: isHp ? Number(fallbackConv.toFixed(2)) : null,
      summary: "Need at least a few hours of telemetry to replay What-If scenarios.",
    };
  }

  const sorted = [...list].filter((r) => Number.isFinite(r?.ts)).sort((a, b) => a.ts - b.ts);
  let baseNetKwh = 0;
  let simNetKwh = 0;
  let baseFuelKwh = 0;
  let simFuelKwh = 0;
  let coveredHours = 0;

  const awayDeltaC = simAwayC - baseAwayC;
  let awayDurationHr = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const dtHr = Math.min(0.5, Math.max(0, (cur.ts - prev.ts) / 3600000));
    if (dtHr <= 0) continue;
    coveredHours += dtHr;

    const outC = Number.isFinite(cur.outdoor_c) ? cur.outdoor_c : 8.0;
    const baseT = Number.isFinite(cur.indoor_c) ? cur.indoor_c : 19.5;
    const isAway = cur.presence_home === 0;
    const wasAway = prev.presence_home === 0;

    const isSystemOff = cur.mode === "off" && baseT > 8.5;
    const isPassiveAwayCoast = isAway && !cur.heating_inferred && baseT > Math.max(baseAwayC, simAwayC) + 0.3;
    if (isAway && !isSystemOff && !isPassiveAwayCoast) awayDurationHr += dtHr;

    // Delta relative to baseAwayC so a 0°C no-op replay is strictly cost-neutral (no phantom savings!)
    const simT = isPassiveAwayCoast
      ? baseT
      : isAway
        ? Math.max(8, Math.min(25, baseT + awayDeltaC))
        : Math.max(8, baseT + dTarget);

    // Steady-state fabric loss net of ~0.22 kW internal gains when heating is active or target > outdoor + 2
    const baseLossKw = Math.max(0, (htcWPerK * Math.max(0, baseT - outC)) / 1000 - 0.22);
    const simLossKw = Math.max(0, (htcWPerK * Math.max(0, simT - outC)) / 1000 - 0.22);

    const activeWeight = isSystemOff || isPassiveAwayCoast
      ? 0
      : (cur.heating_inferred || (Number(cur.target_c ?? baseT) > outC + 2)) ? 1 : 0.25;

    const stepBaseNet = baseLossKw * dtHr * activeWeight;
    const stepSimNet = simLossKw * dtHr * activeWeight;
    const baseConv = conversionFactorAt(outC, baseFlowC);
    const simConv = conversionFactorAt(outC, flowC);
    baseNetKwh += stepBaseNet;
    simNetKwh += stepSimNet;
    baseFuelKwh += stepBaseNet / baseConv;
    simFuelKwh += stepSimNet / simConv;

    // Account for thermal-mass recovery reheat energy proportional to actual Away duration (bounded by lost mass energy)
    if (wasAway && !isAway) {
      if (!isSystemOff && awayDeltaC < -0.1 && awayDurationHr >= 1.5) {
        const lostMassDropC = Math.min(Math.abs(awayDeltaC), awayDurationHr * 0.25);
        const reheatNet = Math.min(2.0, 0.30 * cTotalKwhPerK * lostMassDropC);
        simNetKwh += reheatNet;
        simFuelKwh += reheatNet / simConv;
      }
      awayDurationHr = 0;
    }
  }

  const daysCovered = Math.max(0.25, coveredHours / 24);
  const baselineKwh = baseFuelKwh;
  const simKwh = simFuelKwh;
  const baselineCostGbp = (baselineKwh * unitRateP) / 100;
  const simCostGbp = (simKwh * unitRateP) / 100;
  const deltaCostGbp = simCostGbp - baselineCostGbp;
  const deltaMonthlyGbp = (deltaCostGbp / daysCovered) * 30;
  const deltaPct = baselineKwh > 0.1 ? ((simKwh - baselineKwh) / baselineKwh) * 100 : 0;

  const simSeasonalCop = isHp
    ? Number((simFuelKwh > 0.01 ? simNetKwh / simFuelKwh : conversionFactorAt(7.0, flowC)).toFixed(2))
    : null;
  const simEffPct = isHp
    ? Math.round(simSeasonalCop * 100)
    : (isElec ? 100 : Math.round(effAt(flowC) * 100));

  const verb = deltaMonthlyGbp <= -0.2
    ? `Save ~${currency}${Math.abs(deltaMonthlyGbp).toFixed(2)}/mo (${Math.abs(deltaPct).toFixed(1)}%)`
    : deltaMonthlyGbp >= 0.2
      ? `Add ~${currency}${deltaMonthlyGbp.toFixed(2)}/mo (+${deltaPct.toFixed(1)}%)`
      : "Roughly cost-neutral (~£0/mo)";

  const effSuffix = isHp
    ? `${simSeasonalCop.toFixed(2)} est. seasonal COP`
    : (isElec ? "100% direct electric eff" : `${simEffPct}% est. condensing eff`);

  return {
    available: true,
    heatingSource,
    daysCovered: Number(daysCovered.toFixed(1)),
    currency,
    deltaTargetC: dTarget,
    simFlowTempC: flowC,
    awaySetbackC: simAwayC,
    baselineKwh: Number(baselineKwh.toFixed(1)),
    simKwh: Number(simKwh.toFixed(1)),
    baselineCostGbp: Number(baselineCostGbp.toFixed(2)),
    simCostGbp: Number(simCostGbp.toFixed(2)),
    deltaCostGbp: Number(deltaCostGbp.toFixed(2)),
    deltaMonthlyGbp: Number(deltaMonthlyGbp.toFixed(2)),
    deltaPct: Number(deltaPct.toFixed(1)),
    simEffPct,
    simSeasonalCop,
    summary: `${verb} over last ${daysCovered.toFixed(1)}d replay (${effSuffix}).`,
  };
}

/**
 * Unbound Heat v3.1.0+: Unified Optimal Settings Advisor
 * Sweeps boiler flow temperature (0°C design-day guarded), Active eMPC readiness,
 * zero-comfort-loss features, VTT-guarded setbacks, and tariff rates — respecting the
 * user's fixed schedule temperatures as a hard comfort constraint.
 */
export function computeOptimalSettingsAdvisor({
  config = {},
  readings = [],
  thermal = {},
  ekf = null,
  empcPlan = null,
  hygrothermal = null,
  tariffReplay = null,
  bridges = null,
  energy7d = null,
  snoozedAdvice = {},
  now = Date.now(),
} = {}) {
  const fp = config?.flatProfile || {};
  const en = config?.energy || {};
  const temps = config?.temperatures || {};
  const ctrl = config?.control || {};
  const pres = config?.presence || {};
  const currency = en.currencySymbol || en.currency || "£";
  const heatingSource = en.heatingSource || "gas_boiler";
  const currentFlowC = Number(fp.boilerFlowTempC ?? thermal?.boilerFlowTempC ?? 58);
  const currentAwayC = Number(temps.awayC ?? 16);
  const gasRatePence = Math.max(1, Number(en.unitRatePence ?? 6.24));
  const controlType = en.boiler?.controlType ?? "relay_tpi";
  const list = Array.isArray(readings) ? readings.filter((r) => Number.isFinite(r?.ts)) : [];

  const tz = config?.location?.timezone || "Europe/London";
  const distinctDaySet = new Set(list.map((r) => localParts(r.ts, tz).dateStr));
  const distinctDays = distinctDaySet.size;
  const weekdayBlocks = Array.isArray(config?.schedules?.weekday) ? config.schedules.weekday : [];
  const blockTargets = weekdayBlocks.map((b) => Number(b?.targetC)).filter(Number.isFinite);
  const peakSchedC = blockTargets.length ? Math.max(...blockTargets) : Number(temps.dayC ?? 21.0);
  const nightSchedC = blockTargets.length ? Math.min(...blockTargets) : 17.5;

  const rHeatCur = Math.max(0.25, Number(thermal?.heatUpRateCPerHour ?? 1.4));
  const rCoolCur = Math.max(0.10, Number(thermal?.coolDownRateCPerHour ?? 0.45));
  const refDeltaT = Math.max(8, Number(thermal?.heatupRefDeltaT ?? 13));
  const weeklyGasKwh = Math.max(15, Number(energy7d?.estKwh ?? 90));
  const energyCfgForReplay = { ...en, awayC: currentAwayC };

  const baselineReplay = computeWhatIfReplay({
    readings: list,
    flatProfile: fp,
    energyCfg: energyCfgForReplay,
    deltaTargetC: 0,
    simFlowTempC: currentFlowC,
    awaySetbackC: currentAwayC,
  });
  const estMonthlySpendGbp = baselineReplay.available && baselineReplay.daysCovered > 0
    ? (baselineReplay.baselineCostGbp / baselineReplay.daysCovered) * 30
    : ((weeklyGasKwh * gasRatePence) / 100) * 4.33;

  const rawItems = [];
  const alreadyOptimal = [];
  const learningNotes = [];
  let recommendedFlowC = currentFlowC;
  let recommendedAwayC = currentAwayC;

  // 1. Boiler Flow Temperature Sweep (Gas Boilers, 0°C design-morning guarded)
  const boilerBusModActive = Boolean(
    config?.bridges?.boilerBus?.enabled &&
    config?.bridges?.boilerBus?.autoModulateFlow &&
    bridges?.boilerBus?.healthy !== false
  );

  if (heatingSource === "gas_boiler") {
    if (boilerBusModActive) {
      alreadyOptimal.push("Direct EMS-ESP/OpenTherm dynamic flow modulation active");
    } else {
      const candidates = [45, 48, 50, 52, 55, 58, 60];
      const designDeltaT = Math.max(15, peakSchedC - 0); // 0°C design morning
      const designCoolRate = rCoolCur * (designDeltaT / refDeltaT);
      const grossCur = rHeatCur + rCoolCur;
      let best = null;

      for (const candFlow of candidates) {
        if (candFlow >= currentFlowC - 1.5) continue;
        const sim = simulateFlowTemperature({
          currentFlowC,
          simFlowC: candFlow,
          currentHeatUpRate: rHeatCur,
          coolDownRate: rCoolCur,
          weeklyGasKwh,
          gasRatePence,
          controlType,
          roomTempC: peakSchedC,
        });
        const designNetRise = Number((grossCur * sim.emissionRatio - designCoolRate).toFixed(2));
        if (!sim.underpowered && sim.heatUpRateCPerHr >= 0.85 && designNetRise >= 0.65) {
          best = { flowC: candFlow, sim, designNetRise };
          break;
        }
      }

      if (best) {
        const flowReplay = computeWhatIfReplay({
          readings: list,
          flatProfile: fp,
          energyCfg: energyCfgForReplay,
          deltaTargetC: 0,
          simFlowTempC: best.flowC,
          awaySetbackC: currentAwayC,
        });
        const monthlySavingsGbp = Number(Math.max(
          0,
          flowReplay.available ? -flowReplay.deltaMonthlyGbp : best.sim.monthlySavingsGbp
        ).toFixed(2));
        if (monthlySavingsGbp >= 0.5) {
          recommendedFlowC = best.flowC;
          rawItems.push({
            id: "boiler_flow",
            category: "boiler",
            kind: "dial_sync",
            title: `Lower boiler CH flow dial to ${best.flowC}°C`,
            detail: `Raises condensing efficiency from ${best.sim.currentEffPct.toFixed(1)}% to ${best.sim.efficiencyPct.toFixed(1)}% HHV (${best.sim.estReturnC}°C return) while keeping ${best.sim.heatUpRateCPerHr.toFixed(2)}°C/hr warm-up (${best.designNetRise.toFixed(2)}°C/hr at 0°C outside).`,
            actionLabel: `I've set dial to ${best.flowC}°C`,
            confirmTitle: `Sync Boiler Flow Temp to ${best.flowC}°C`,
            confirmBody: `First turn your physical boiler central-heating flow dial from ${currentFlowC}°C to ${best.flowC}°C, then confirm to update Unbound Heat's physics model.`,
            monthlySavingsGbp,
            fingerprint: `flow:${currentFlowC}->${best.flowC}`,
            applyPatch: { flatProfile: { boilerFlowTempC: best.flowC } },
          });
        } else {
          alreadyOptimal.push(`Boiler flow ${currentFlowC}°C already near peak condensing`);
        }
      } else {
        alreadyOptimal.push(`Boiler flow ${currentFlowC}°C optimal for 0°C morning warm-up`);
      }
    }
  } else {
    alreadyOptimal.push(`${heatingSource === "heat_pump" ? "Heat pump" : "Electric"} source — gas condensing dial check N/A`);
  }

  // 2. Active Economic MPC Promotion Gate
  const strategy = ctrl.strategy || "priority_rules";
  const ekfHealthy = Boolean(
    ekf?.healthy &&
    Number.isFinite(Number(ekf.rmseC)) && Number(ekf.rmseC) <= 0.35 &&
    Math.abs(Number(ekf.lastInnovationZ ?? 99)) < 2.0
  );
  const empcDailySavP = Number(empcPlan?.counterfactualSavingsPence ?? 0);
  const targetPreset = ctrl.empcPreset || "balanced";
  const presetTolC = targetPreset === "eco" ? 0.6 : targetPreset === "comfort" ? 0.0 : 0.2;
  const maxComfortRmseC = Math.max(0.25, presetTolC + 0.15);
  const empcComfortOk =
    empcPlan?.comfortRmseC == null ||
    !Number.isFinite(Number(empcPlan.comfortRmseC)) ||
    Number(empcPlan.comfortRmseC) <= maxComfortRmseC;

  if (strategy === "empc_active") {
    alreadyOptimal.push(`Active eMPC (${ctrl.empcPreset || "balanced"}) running autonomously`);
  } else if (ekfHealthy && distinctDays >= 3 && empcPlan?.ok && empcComfortOk && empcDailySavP >= 2) {
    const monthlySavingsGbp = Number(((empcDailySavP * 30) / 100).toFixed(2));
    const presetName = targetPreset === "eco" ? "Eco Saver" : targetPreset === "comfort" ? "Comfort First" : "Balanced";
    rawItems.push({
      id: "empc_promote",
      category: "control",
      kind: "software",
      title: `Promote Active eMPC (${presetName})`,
      detail: `Your 2R2C thermal twin is converged (RMSE ${Number(ekf.rmseC).toFixed(2)}°C, HTC ${ekf.htcWPerK} W/K). Shadow mode projects ~${empcDailySavP.toFixed(0)}p/day cheaper than reactive rules with automatic fail-safe fallback.`,
      actionLabel: "Promote Active eMPC",
      monthlySavingsGbp,
      fingerprint: `empc:${strategy}:${targetPreset}`,
      applyStrategy: { strategy: "empc_active", empcPreset: targetPreset },
    });
  } else {
    if (distinctDays < 3) {
      learningNotes.push(`eMPC Shadow warming up (${distinctDays}/3 days telemetry needed before recommending Active promotion).`);
    } else if (!ekfHealthy) {
      learningNotes.push("eMPC Shadow waiting for 2R2C EKF twin convergence (RMSE ≤ 0.35°C) before recommending promotion.");
    } else if (empcPlan?.ok && !empcComfortOk) {
      learningNotes.push(`eMPC Shadow tracking RMSE (${Number(empcPlan.comfortRmseC).toFixed(2)}°C) exceeds ${targetPreset} comfort bound (≤ ${maxComfortRmseC.toFixed(2)}°C); withholding Active promotion.`);
    }
  }

  // 3. Zero-Comfort-Loss Automation Features
  const allZeroLossActive =
    fp.optimalStopEnabled !== false &&
    fp.antiOvershootEnabled !== false &&
    fp.westSolarGainEnabled !== false;
  if (allZeroLossActive) {
    alreadyOptimal.push("Optimal Stop, Coast-In & Facade Solar Trim active");
  } else {
    if (fp.optimalStopEnabled === false) {
      rawItems.push({
        id: "feature_optimal_stop",
        category: "control",
        kind: "software",
        title: "Enable Optimal Stop (pre-setback coast)",
        detail: "Stops firing 15–30 min before night setback so passive cooling coasts gently (~0.4°C) without wasting a late boiler cycle.",
        actionLabel: "Enable Optimal Stop",
        monthlySavingsGbp: Number(Math.max(0.8, estMonthlySpendGbp * 0.025).toFixed(2)),
        fingerprint: "optstop:off",
        applyPatch: { flatProfile: { optimalStopEnabled: true } },
      });
    }
    if (fp.antiOvershootEnabled === false) {
      rawItems.push({
        id: "feature_anti_overshoot",
        category: "control",
        kind: "software",
        title: "Enable Anti-Overshoot Coast-In",
        detail: "Trims setpoint early during brisk warm-ups so radiator thermal inertia lands right on target without overshooting.",
        actionLabel: "Enable Coast-In",
        monthlySavingsGbp: Number(Math.max(0.6, estMonthlySpendGbp * 0.02).toFixed(2)),
        fingerprint: "coastin:off",
        applyPatch: { flatProfile: { antiOvershootEnabled: true } },
      });
    }
    if (fp.westSolarGainEnabled === false) {
      rawItems.push({
        id: "feature_west_solar",
        category: "control",
        kind: "software",
        title: "Enable Facade Solar Trim",
        detail: "Trims target by 0.5°C on bright sunny afternoons so free solar gain finishes warming the room instead of the boiler.",
        actionLabel: "Enable Solar Trim",
        monthlySavingsGbp: Number(Math.max(0.5, estMonthlySpendGbp * 0.015).toFixed(2)),
        fingerprint: "solar:off",
        applyPatch: { flatProfile: { westSolarGainEnabled: true } },
      });
    }
  }

  const hasPhones = Array.isArray(pres.devices) && pres.devices.length > 0;
  if (hasPhones && pres.enabled === false) {
    rawItems.push({
      id: "feature_auto_away",
      category: "presence",
      kind: "software",
      title: "Enable Local Wi-Fi Auto-Away",
      detail: `Automatically drops to ${currentAwayC.toFixed(1)}°C when all tracked household phones leave Wi-Fi, with overnight Sleep Lock protection.`,
      actionLabel: "Enable Auto-Away",
      monthlySavingsGbp: Number(Math.max(2.0, estMonthlySpendGbp * 0.06).toFixed(2)),
      fingerprint: "presence:off",
      applyPatch: { presence: { enabled: true } },
    });
  }

  // 4. VTT Cold-Wall Moisture Guard & Away / Night Setback Evaluation
  const vttIdx = Number(hygrothermal?.vttMouldIndex ?? 0);
  const moistureElevated = vttIdx >= 0.5 || (hygrothermal?.mouldRiskLevel && hygrothermal.mouldRiskLevel !== "safe");
  if (moistureElevated) {
    if (nightSchedC < 17.0) {
      rawItems.push({
        id: "setback_moisture_guard",
        category: "health",
        kind: "info",
        title: "Keep night setback ≥ 17.5°C for cold-wall moisture safety",
        detail: `Cold-wall moisture is elevated (VTT ${vttIdx.toFixed(2)}). Avoid lowering setbacks below 17.5°C to prevent condensation on external walls.`,
        actionLabel: null,
        monthlySavingsGbp: 0,
        fingerprint: `vtt:${nightSchedC}:${hygrothermal?.mouldRiskLevel || "watch"}`,
      });
    } else {
      alreadyOptimal.push(`Setback protected by VTT cold-wall moisture floor (VTT ${vttIdx.toFixed(2)})`);
    }
  } else if (currentAwayC > 16.5) {
    const awayReplay = computeWhatIfReplay({
      readings: list,
      flatProfile: fp,
      energyCfg: energyCfgForReplay,
      deltaTargetC: 0,
      simFlowTempC: currentFlowC,
      awaySetbackC: 16.0,
    });
    const awaySav = awayReplay.available ? Math.max(0, -awayReplay.deltaMonthlyGbp) : 0;
    if (awaySav >= 1.0) {
      recommendedAwayC = 16.0;
      rawItems.push({
        id: "setback_away",
        category: "setback",
        kind: "software",
        title: "Lower Away setback to 16.0°C",
        detail: `Replaying your telemetry shows dropping Away from ${currentAwayC.toFixed(1)}°C to 16.0°C saves ~${currency}${awaySav.toFixed(2)}/mo after recovery reheat.`,
        actionLabel: "Set Away to 16.0°C",
        monthlySavingsGbp: Number(awaySav.toFixed(2)),
        fingerprint: `away:${currentAwayC}->16`,
        applyPatch: { temperatures: { awayC: 16.0 } },
      });
    } else {
      alreadyOptimal.push(`Away (${currentAwayC.toFixed(1)}°C) & Night (${nightSchedC.toFixed(1)}°C) setbacks well-tuned`);
    }
  } else {
    alreadyOptimal.push(`Night (${nightSchedC.toFixed(1)}°C) & Away (${currentAwayC.toFixed(1)}°C) setbacks optimal for ${rCoolCur.toFixed(2)}°C/hr cooldown`);
  }

  // 5. Tariff Rate Check (from shared Tariff Replay)
  if (tariffReplay?.gas?.available && tariffReplay.gas.currentGbp > 0 && tariffReplay.gas.priceCapGbp > 0) {
    const excessRatio = (tariffReplay.gas.currentGbp - tariffReplay.gas.priceCapGbp) / tariffReplay.gas.priceCapGbp;
    const gasDays = Math.max(1, Number(tariffReplay.gas.days ?? 7));
    const monthlyGasExcess = ((tariffReplay.gas.currentGbp - tariffReplay.gas.priceCapGbp) / gasDays) * 30;
    if (excessRatio >= 0.10 && monthlyGasExcess >= 2.0) {
      rawItems.push({
        id: "tariff_gas",
        category: "tariff",
        kind: "settings_link",
        settingsTarget: "tariff",
        title: `Review gas tariff (${gasRatePence.toFixed(2)}p/kWh is ${Math.round(excessRatio * 100)}% above UK cap)`,
        detail: `Configured gas rate costs ~${currency}${monthlyGasExcess.toFixed(2)}/mo more than the UK Price Cap benchmark. Update your rate in Settings if outdated, or compare UK Price Cap / Octopus Tracker.`,
        actionLabel: "Open Tariff Settings",
        monthlySavingsGbp: Number(monthlyGasExcess.toFixed(2)),
        fingerprint: `gas_tariff:${gasRatePence.toFixed(2)}`,
      });
    }
  }
  if (tariffReplay?.electricity?.available && Number(tariffReplay.electricity.potentialAnnualSavingGbp || 0) >= 24) {
    const monthlyElecSav = Number((Number(tariffReplay.electricity.potentialAnnualSavingGbp) / 12).toFixed(2));
    rawItems.push({
      id: "tariff_elec",
      category: "tariff",
      kind: "settings_link",
      settingsTarget: "tariff",
      title: `Electricity tariff opportunity (${tariffReplay.electricity.bestOption})`,
      detail: `Tariff Replay estimates ~${currency}${monthlyElecSav.toFixed(2)}/mo savings by switching electricity to ${tariffReplay.electricity.bestOption}.`,
      actionLabel: "Open Tariff Settings",
      monthlySavingsGbp: monthlyElecSav,
      fingerprint: `elec_tariff:${tariffReplay.electricity.bestOption}`,
    });
  }

  // Apply 14-day SQLite snooze filter (auto-un-snoozes if fingerprint changed or expired)
  const snoozeMap = snoozedAdvice && typeof snoozedAdvice === "object" ? snoozedAdvice : {};
  const activeItems = [];
  let snoozedCount = 0;
  for (const item of rawItems) {
    const sn = snoozeMap[item.id];
    const isSnoozed = Boolean(
      sn &&
      Number(sn.snoozedUntil) > now &&
      sn.fingerprint === item.fingerprint
    );
    if (isSnoozed) snoozedCount++;
    else activeItems.push(item);
  }
  activeItems.sort((a, b) => (b.monthlySavingsGbp || 0) - (a.monthlySavingsGbp || 0));

  // Combined non-double-counted monthly savings across active items
  const hasJointPhysics = activeItems.some((it) => it.id === "boiler_flow" || it.id === "setback_away");
  let physicsJointSavings = 0;
  if (hasJointPhysics) {
    const jointFlow = activeItems.some((it) => it.id === "boiler_flow") ? recommendedFlowC : currentFlowC;
    const jointAway = activeItems.some((it) => it.id === "setback_away") ? recommendedAwayC : currentAwayC;
    const jointReplay = computeWhatIfReplay({
      readings: list,
      flatProfile: fp,
      energyCfg: energyCfgForReplay,
      deltaTargetC: 0,
      simFlowTempC: jointFlow,
      awaySetbackC: jointAway,
    });
    physicsJointSavings = jointReplay.available
      ? Math.max(0, -jointReplay.deltaMonthlyGbp)
      : activeItems
        .filter((it) => it.id === "boiler_flow" || it.id === "setback_away")
        .reduce((s, it) => s + (it.monthlySavingsGbp || 0), 0);
  }
  const nonPhysicsSavings = activeItems
    .filter((it) => it.id !== "boiler_flow" && it.id !== "setback_away")
    .reduce((s, it) => s + (it.monthlySavingsGbp || 0), 0);
  const combinedMonthlySavingsGbp = Number((physicsJointSavings + nonPhysicsSavings).toFixed(2));

  // Optional comfort-tradeoff footnote (-0.5°C daytime trim, clearly separated from hard-constraint plan)
  const trimReplay = computeWhatIfReplay({
    readings: list,
    flatProfile: fp,
    energyCfg: energyCfgForReplay,
    deltaTargetC: -0.5,
    simFlowTempC: currentFlowC,
    awaySetbackC: currentAwayC,
  });
  const optionalTrimSavingsGbp = trimReplay.available && trimReplay.deltaMonthlyGbp < -0.2
    ? Number(Math.abs(trimReplay.deltaMonthlyGbp).toFixed(2))
    : null;

  return {
    available: true,
    currency,
    dataReadiness: distinctDays >= 3 ? "ready" : "warming_up",
    daysAnalysed: distinctDays,
    scheduleSummary: `${peakSchedC.toFixed(1)}°C Day / ${nightSchedC.toFixed(1)}°C Night`,
    combinedMonthlySavingsGbp,
    recommendations: activeItems,
    allRecommendations: rawItems,
    alreadyOptimal,
    learningNotes,
    snoozedCount,
    optionalSensitivity: optionalTrimSavingsGbp != null
      ? {
          deltaTargetC: -0.5,
          monthlySavingsGbp: optionalTrimSavingsGbp,
          text: `Optional comfort trade-off: trimming daytime target by -0.5°C would save an extra ~${currency}${optionalTrimSavingsGbp.toFixed(2)}/mo.`,
        }
      : null,
    summary: activeItems.length > 0
      ? `${activeItems.length} optimisation${activeItems.length === 1 ? "" : "s"} found (~${currency}${combinedMonthlySavingsGbp.toFixed(2)}/mo) keeping your ${peakSchedC.toFixed(1)}°C schedule.`
      : `Your settings are already near-optimal for your ${peakSchedC.toFixed(1)}°C schedule.`,
  };
}
