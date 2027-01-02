/**
 * Unbound Heat: Transparent Behavioural Schedule Suggestions, Boiler Maintenance Tracker,
 * HDD Performance, Tariff Replay, CIBSE TM59 Overheating Advisor, Hydraulic Balance,
 * 30-Day What-If Replay Coach & Optimal Settings Advisor.
 */

import { simulateFlowTemperature, computeHeatPumpCop } from "./energy.mjs";
import { disaggregateMultiFuelUsage } from "./fdd.mjs";
import { isBoilerSlotCovered } from "./boiler-bus.mjs";
import {
  resolveLocale,
  formatCurrency,
  formatMinorRate,
  formatTemp,
  formatDeltaTemp,
  isUkLocale,
} from "./units.mjs";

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

export function computeScheduleSuggestions({ events = [], schedules = {}, dismissedIds = [], timezone = "Europe/London", locale = null }) {
  const loc = resolveLocale(locale);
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
      reason: `You ${verb} heating to ${formatTemp(medianTarget, loc)} around ${startHHMM} (${items.length} times across ${distinctDays} days on ${scheduleKey}s). Update ${scheduleKey} schedule?`,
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

// Replay metered consumption against benchmark tariffs (honoring live Agile/Cosy/ToU/HA & historical Tracker;
// UK Ofgem Price Cap & UK Flat/Off-Peak benchmarks strictly gated to GBP + Great Britain locations).
export function computeTariffReplay({
  gasKwh = 0,
  gasReadings = [],
  gasDays = null,
  elecReadings = [],
  elecDays = null,
  energyCfg = {},
  energyService = null,
  locale = null,
  location = null,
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
  const haElecStanding =
    energyCfg?.tariffMode === "ha_tariff_sensor" &&
    energyCfg?.haTariff?.entityId &&
    energyCfg?.haTariff?.standingChargePence != null
      ? Number(energyCfg.haTariff.standingChargePence)
      : null;
  const currentElecStanding = Math.max(0, Number(haElecStanding ?? tou.standingChargePence ?? 36.0));
  const tz = energyCfg?.timezone || location?.timezone || "Europe/London";
  const loc = resolveLocale({ locale: locale || energyCfg?.locale, energy: energyCfg });
  const currency = loc.symbol;
  const locForUkCheck = location || energyCfg?.location || null;
  const hasExplicitLocaleOrLocation = Boolean(locale || energyCfg?.locale || locForUkCheck);
  const ukBenchmarksApplicable = locForUkCheck
    ? isUkLocale({ locale: loc, location: locForUkCheck })
    : (hasExplicitLocaleOrLocation ? loc.currency === "GBP" : true);

  let elecResult = {
    available: false,
    currency,
    currencyCode: loc.currency,
    ukBenchmarksApplicable,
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
    const benchmarks = [
      { id: "current", name: currentLabel, periodGbp: currentGbp, annualGbp: Math.round((currentGbp / eDays) * 365) },
    ];
    if (ukBenchmarksApplicable) {
      const flatGbp = Number(((totalKwh * 24.5 + 60.0 * eDays) / 100).toFixed(2));
      const offPeakGbp = Number(((nightKwh * 14.0 + dayKwh * 27.5 + 50.0 * eDays) / 100).toFixed(2));
      benchmarks.push(
        { id: "uk_flat", name: "UK Standard Flat (24.5p)", periodGbp: flatGbp, annualGbp: Math.round((flatGbp / eDays) * 365) },
        { id: "uk_offpeak", name: "Off-Peak Night (14p/27.5p)", periodGbp: offPeakGbp, annualGbp: Math.round((offPeakGbp / eDays) * 365) }
      );
    }
    const best = [...benchmarks].sort((a, b) => a.periodGbp - b.periodGbp)[0];
    const potentialAnnualSavingGbp = ukBenchmarksApplicable
      ? Math.max(0, Math.round(((currentGbp - best.periodGbp) / eDays) * 365))
      : 0;

    elecResult = {
      available: true,
      currency,
      currencyCode: loc.currency,
      ukBenchmarksApplicable,
      currentGbp,
      benchmarks,
      bestOption: best.name,
      potentialAnnualSavingGbp,
    };
  }

  let gasResult = {
    available: false,
    currency,
    currencyCode: loc.currency,
    ukBenchmarksApplicable,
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
    const priceCapGbp = ukBenchmarksApplicable
      ? Number(((gasKwh * 6.34 + 31.65 * gDays) / 100).toFixed(2))
      : null;
    gasResult = {
      available: true,
      currency,
      currencyCode: loc.currency,
      ukBenchmarksApplicable,
      days: Number(gDays.toFixed(2)),
      currentGbp,
      priceCapGbp,
      diffGbp: priceCapGbp != null ? Number((currentGbp - priceCapGbp).toFixed(2)) : null,
    };
  }

  return { currency, currencyCode: loc.currency, ukBenchmarksApplicable, electricity: elecResult, gas: gasResult };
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
  locale = null,
} = {}) {
  if (!Number.isFinite(indoorC)) {
    return { active: false, level: "normal", headline: "", advice: "" };
  }
  const loc = resolveLocale(locale);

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
      advice: `Indoor is ${formatTemp(indoorC, loc)} while outdoor is ${formatTemp(outdoorC, loc)}. Open windows for cross-ventilation to purge heat naturally.`,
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
      advice: `Indoor has reached ${formatTemp(indoorC, loc)} (CIBSE TM59 threshold ${formatTemp(adaptiveMaxC, loc)}). Keep windows and blinds closed until outdoor air drops below indoor temperature.${modeNote}`,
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
export function computeHydraulicBalance({ rooms = [], riseRatesByNode = new Map(), locale = null } = {}) {
  const loc = resolveLocale(locale);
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
        ? `Not warming (${formatDeltaTemp(e.riseRateCPerHr, loc, { decimals: 2, signed: false, suffix: "/h" })} with ${formatDeltaTemp(e.gapC, loc, { signed: false })} gap) — check airlock, stuck TRV pin, or boiler call`
        : `Lagging ${formatDeltaTemp(e.gapC, loc, { signed: false })} behind target (${formatDeltaTemp(e.riseRateCPerHr, loc, { decimals: 2, signed: true, suffix: "/h" })})`;
      flaggedCount++;
    } else if (fastestCallingRate >= 0.8 && e.riseRateCPerHr < fastestCallingRate * 0.45) {
      e.flagged = true;
      e.note = `Warming slowly (${formatDeltaTemp(e.riseRateCPerHr, loc, { decimals: 2, signed: false, suffix: "/h" })} vs ${formatDeltaTemp(fastestCallingRate, loc, { decimals: 2, signed: false, suffix: "/h" })} fastest room)`;
      flaggedCount++;
    } else if (e.gapC >= 1.0 && anySatisfied && e.riseRateCPerHr < 0.5) {
      e.flagged = true;
      e.note = `Lagging ${formatDeltaTemp(e.gapC, loc, { signed: false })} behind target while another zone is satisfied`;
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
  locale = null,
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
  const loc = resolveLocale({ locale: locale || energyCfg?.locale, energy: energyCfg });
  const currency = loc.symbol;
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
    ? `Save ~${formatCurrency(Math.abs(deltaMonthlyGbp), loc)}/mo (${Math.abs(deltaPct).toFixed(1)}%)`
    : deltaMonthlyGbp >= 0.2
      ? `Add ~${formatCurrency(deltaMonthlyGbp, loc)}/mo (+${deltaPct.toFixed(1)}%)`
      : `Roughly cost-neutral (~${formatCurrency(0, loc, { decimals: 0 })}/mo)`;

  const effSuffix = isHp
    ? `${simSeasonalCop.toFixed(2)} est. seasonal COP`
    : (isElec ? "100% direct electric eff" : `${simEffPct}% est. condensing eff`);

  return {
    available: true,
    heatingSource,
    daysCovered: Number(daysCovered.toFixed(1)),
    currency,
    currencyCode: loc.currency,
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
  const loc = resolveLocale(config);
  const currency = loc.symbol;
  const ukEligible = isUkLocale(config) && tariffReplay?.ukBenchmarksApplicable !== false;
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
            title: `Lower boiler CH flow dial to ${formatTemp(best.flowC, loc, { decimals: 0 })}`,
            detail: `Raises condensing efficiency from ${best.sim.currentEffPct.toFixed(1)}% to ${best.sim.efficiencyPct.toFixed(1)}% HHV (${formatTemp(best.sim.estReturnC, loc)} return) while keeping ${formatDeltaTemp(best.sim.heatUpRateCPerHr, loc, { decimals: 2, signed: false, suffix: "/hr" })} warm-up (${formatDeltaTemp(best.designNetRise, loc, { decimals: 2, signed: false, suffix: "/hr" })} at ${formatTemp(0, loc, { decimals: 0 })} outside).`,
            actionLabel: `I've set dial to ${formatTemp(best.flowC, loc, { decimals: 0 })}`,
            confirmTitle: `Sync Boiler Flow Temp to ${formatTemp(best.flowC, loc, { decimals: 0 })}`,
            confirmBody: `First turn your physical boiler central-heating flow dial from ${formatTemp(currentFlowC, loc, { decimals: 0 })} to ${formatTemp(best.flowC, loc, { decimals: 0 })}, then confirm to update Unbound Heat's physics model.`,
            monthlySavingsGbp,
            fingerprint: `flow:${currentFlowC}->${best.flowC}`,
            applyPatch: { flatProfile: { boilerFlowTempC: best.flowC } },
          });
        } else {
          alreadyOptimal.push(`Boiler flow ${formatTemp(currentFlowC, loc, { decimals: 0 })} already near peak condensing`);
        }
      } else {
        alreadyOptimal.push(`Boiler flow ${formatTemp(currentFlowC, loc, { decimals: 0 })} optimal for ${formatTemp(0, loc, { decimals: 0 })} morning warm-up`);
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
      detail: `Your 2R2C thermal twin is converged (RMSE ${formatDeltaTemp(Number(ekf.rmseC), loc, { decimals: 2, signed: false })}, HTC ${ekf.htcWPerK} W/K). Shadow mode projects ~${formatMinorRate(empcDailySavP, loc, { decimals: 0, unit: "/day" })} cheaper than reactive rules with automatic fail-safe fallback.`,
      actionLabel: "Promote Active eMPC",
      monthlySavingsGbp,
      fingerprint: `empc:${strategy}:${targetPreset}`,
      applyStrategy: { strategy: "empc_active", empcPreset: targetPreset },
    });
  } else {
    if (distinctDays < 3) {
      learningNotes.push(`eMPC Shadow warming up (${distinctDays}/3 days telemetry needed before recommending Active promotion).`);
    } else if (!ekfHealthy) {
      learningNotes.push(`eMPC Shadow waiting for 2R2C EKF twin convergence (RMSE ≤ ${formatDeltaTemp(0.35, loc, { decimals: 2, signed: false })}) before recommending promotion.`);
    } else if (empcPlan?.ok && !empcComfortOk) {
      learningNotes.push(`eMPC Shadow tracking RMSE (${formatDeltaTemp(Number(empcPlan.comfortRmseC), loc, { decimals: 2, signed: false })}) exceeds ${targetPreset} comfort bound (≤ ${formatDeltaTemp(maxComfortRmseC, loc, { decimals: 2, signed: false })}); withholding Active promotion.`);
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
        detail: `Stops firing 15–30 min before night setback so passive cooling coasts gently (~${formatDeltaTemp(0.4, loc, { signed: false })}) without wasting a late boiler cycle.`,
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
        detail: `Trims target by ${formatDeltaTemp(0.5, loc, { signed: false })} on bright sunny afternoons so free solar gain finishes warming the room instead of the boiler.`,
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
      detail: `Automatically drops to ${formatTemp(currentAwayC, loc)} when all tracked household phones leave Wi-Fi, with overnight Sleep Lock protection.`,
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
        title: `Keep night setback ≥ ${formatTemp(17.5, loc)} for cold-wall moisture safety`,
        detail: `Cold-wall moisture is elevated (VTT ${vttIdx.toFixed(2)}). Avoid lowering setbacks below ${formatTemp(17.5, loc)} to prevent condensation on external walls.`,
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
      locale: loc,
    });
    const awaySav = awayReplay.available ? Math.max(0, -awayReplay.deltaMonthlyGbp) : 0;
    if (awaySav >= 1.0) {
      recommendedAwayC = 16.0;
      rawItems.push({
        id: "setback_away",
        category: "setback",
        kind: "software",
        title: `Lower Away setback to ${formatTemp(16.0, loc)}`,
        detail: `Replaying your telemetry shows dropping Away from ${formatTemp(currentAwayC, loc)} to ${formatTemp(16.0, loc)} saves ~${formatCurrency(awaySav, loc)}/mo after recovery reheat.`,
        actionLabel: `Set Away to ${formatTemp(16.0, loc)}`,
        monthlySavingsGbp: Number(awaySav.toFixed(2)),
        fingerprint: `away:${currentAwayC}->16`,
        applyPatch: { temperatures: { awayC: 16.0 } },
      });
    } else {
      alreadyOptimal.push(`Away (${formatTemp(currentAwayC, loc)}) & Night (${formatTemp(nightSchedC, loc)}) setbacks well-tuned`);
    }
  } else {
    alreadyOptimal.push(`Night (${formatTemp(nightSchedC, loc)}) & Away (${formatTemp(currentAwayC, loc)}) setbacks optimal for ${formatDeltaTemp(rCoolCur, loc, { decimals: 2, signed: false, suffix: "/hr" })} cooldown`);
  }

  // 5. Tariff Rate Check (from shared Tariff Replay — UK Price Cap / UK benchmarks strictly gated to GBP + GB)
  if (ukEligible && tariffReplay?.gas?.available && tariffReplay.gas.currentGbp > 0 && tariffReplay.gas.priceCapGbp > 0) {
    const excessRatio = (tariffReplay.gas.currentGbp - tariffReplay.gas.priceCapGbp) / tariffReplay.gas.priceCapGbp;
    const gasDays = Math.max(1, Number(tariffReplay.gas.days ?? 7));
    const monthlyGasExcess = ((tariffReplay.gas.currentGbp - tariffReplay.gas.priceCapGbp) / gasDays) * 30;
    if (excessRatio >= 0.10 && monthlyGasExcess >= 2.0) {
      rawItems.push({
        id: "tariff_gas",
        category: "tariff",
        kind: "settings_link",
        settingsTarget: "tariff",
        title: `Review gas tariff (${formatMinorRate(gasRatePence, loc, { decimals: 2 })} is ${Math.round(excessRatio * 100)}% above UK cap)`,
        detail: `Configured gas rate costs ~${formatCurrency(monthlyGasExcess, loc)}/mo more than the UK Price Cap benchmark. Update your rate in Settings if outdated, or compare UK Price Cap / Octopus Tracker.`,
        actionLabel: "Open Tariff Settings",
        monthlySavingsGbp: Number(monthlyGasExcess.toFixed(2)),
        fingerprint: `gas_tariff:${gasRatePence.toFixed(2)}`,
      });
    }
  }
  if (ukEligible && tariffReplay?.electricity?.available && Number(tariffReplay.electricity.potentialAnnualSavingGbp || 0) >= 24) {
    const monthlyElecSav = Number((Number(tariffReplay.electricity.potentialAnnualSavingGbp) / 12).toFixed(2));
    rawItems.push({
      id: "tariff_elec",
      category: "tariff",
      kind: "settings_link",
      settingsTarget: "tariff",
      title: `Electricity tariff opportunity (${tariffReplay.electricity.bestOption})`,
      detail: `Tariff Replay estimates ~${formatCurrency(monthlyElecSav, loc)}/mo savings by switching electricity to ${tariffReplay.electricity.bestOption}.`,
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
    currencyCode: loc.currency,
    dataReadiness: distinctDays >= 3 ? "ready" : "warming_up",
    daysAnalysed: distinctDays,
    scheduleSummary: `${formatTemp(peakSchedC, loc)} Day / ${formatTemp(nightSchedC, loc)} Night`,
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
          text: `Optional comfort trade-off: trimming daytime target by ${formatDeltaTemp(-0.5, loc)} would save an extra ~${formatCurrency(optionalTrimSavingsGbp, loc)}/mo.`,
        }
      : null,
    summary: activeItems.length > 0
      ? `${activeItems.length} optimisation${activeItems.length === 1 ? "" : "s"} found (~${formatCurrency(combinedMonthlySavingsGbp, loc)}/mo) keeping your ${formatTemp(peakSchedC, loc)} schedule.`
      : `Your settings are already near-optimal for your ${formatTemp(peakSchedC, loc)} schedule.`,
  };
}

// ============================================================================
// Rich Telemetry & Analytics Dashboard Builders (Boiler, Daily Energy,
// Pressure Trend, Energy Signature, eMPC Scorecard & Diurnal Electricity)
// ============================================================================

function estimateBoilerReturnFromRow(row, isOt = false) {
  const ret = row?.return_c ?? row?.returnTempC ?? row?.returnC;
  if (ret != null && Number.isFinite(Number(ret))) return Number(ret);
  const flow = row?.flow_c ?? row?.flowTempC ?? row?.flowC;
  const mod = row?.mod_pct ?? row?.modulationPct ?? row?.modPct;
  const hasMod = mod != null && Number.isFinite(Number(mod));
  const isDhw = Boolean(row?.dhw_active ?? row?.dhwActive);
  const isHeat = Boolean(row?.heating_active ?? row?.heatingActive);
  const burning = (hasMod && Number(mod) > 0) || Boolean(row?.burnerOn) || (isOt && (isHeat || isDhw));
  if (!burning || flow == null || !Number.isFinite(Number(flow))) return null;
  const loadRatio = hasMod
    ? Math.max(0.15, Math.min(1, Number(mod) / 100))
    : 0.4;
  const dt = isDhw ? 12 : 11 * Math.max(0.55, Math.min(1, 0.55 + 0.45 * loadRatio));
  return Number(Math.max(18, Number(flow) - dt).toFixed(1));
}

function normalizeBoilerRowForChart(row, isOt = false) {
  if (!row || !Number.isFinite(Number(row.ts))) return null;
  const flowRaw = row.flow_c ?? row.flowTempC ?? row.flowC;
  const retRaw = row.return_c ?? row.returnTempC ?? row.returnC;
  const selRaw = row.sel_flow_c ?? row.selFlowTempC ?? row.selFlowC;
  const modRaw = row.mod_pct ?? row.modulationPct ?? row.modPct;
  const pumpRaw = row.pump_mod_pct ?? row.pumpModPct;
  const exhRaw = row.exhaust_c ?? row.exhaustTempC ?? row.exhaustC;
  const pressRaw = row.pressure_bar ?? row.pressureBar;
  const startsRaw = row.heat_starts ?? row.heatStarts;
  const flowC = flowRaw != null && Number.isFinite(Number(flowRaw)) ? Number(Number(flowRaw).toFixed(1)) : null;
  const returnC = retRaw != null && Number.isFinite(Number(retRaw)) ? Number(Number(retRaw).toFixed(1)) : null;
  const estReturnC = returnC != null ? returnC : estimateBoilerReturnFromRow(row, isOt);
  const hasMod = modRaw != null && Number.isFinite(Number(modRaw));
  return {
    ts: Math.round(Number(row.ts)),
    flowC,
    returnC,
    estReturnC,
    selFlowC: selRaw != null && Number.isFinite(Number(selRaw)) ? Number(Number(selRaw).toFixed(1)) : null,
    modPct: hasMod ? Math.max(0, Math.min(100, Math.round(Number(modRaw)))) : 0,
    hasMod,
    pumpModPct: pumpRaw != null && Number.isFinite(Number(pumpRaw)) ? Math.max(0, Math.min(100, Math.round(Number(pumpRaw)))) : null,
    exhaustC: exhRaw != null && Number.isFinite(Number(exhRaw)) ? Number(Number(exhRaw).toFixed(1)) : null,
    pressureBar: pressRaw != null && Number.isFinite(Number(pressRaw)) ? Number(Number(pressRaw).toFixed(2)) : null,
    heatingActive: Boolean(row.heating_active ?? row.heatingActive),
    dhwActive: Boolean(row.dhw_active ?? row.dhwActive),
    heatStarts: startsRaw != null && Number.isFinite(Number(startsRaw)) ? Math.round(Number(startsRaw)) : null,
  };
}

/**
 * Downsample boiler_telemetry rows while preserving burner/DHW transitions and peak modulation.
 */
export function downsampleBoilerTelemetry(rows = [], maxPoints = 360) {
  const norm = (Array.isArray(rows) ? rows : [])
    .map((r) => normalizeBoilerRowForChart(r, false))
    .filter(Boolean)
    .sort((a, b) => a.ts - b.ts);
  const limit = Math.max(16, Math.min(1000, Number(maxPoints) || 360));
  if (norm.length <= limit) return norm;

  const step = norm.length / limit;
  const out = [];
  for (let i = 0; i < limit; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(norm.length, Math.max(start + 1, Math.floor((i + 1) * step)));
    let pick = norm[start];
    for (let j = start + 1; j < end; j++) {
      const r = norm[j];
      if (r.dhwActive && !pick.dhwActive) {
        pick = r;
      } else if (r.modPct > pick.modPct) {
        pick = r;
      }
    }
    out.push(pick);
  }
  return out;
}

/**
 * Compute condensing %, burner starts/hr, and CH/DHW runtime stats from boiler_telemetry rows.
 */
export function computeBoilerPeriodStats(rows = [], { protocol = "ems_esp" } = {}) {
  const isOt = protocol === "opentherm";
  const norm = (Array.isArray(rows) ? rows : [])
    .map((r) => normalizeBoilerRowForChart(r, isOt))
    .filter(Boolean)
    .sort((a, b) => a.ts - b.ts);
  if (norm.length === 0) {
    return {
      sampleCount: 0,
      condensingPct: null,
      heatStartsDelta: 0,
      startsPerHour: null,
      avgFlowC: null,
      avgModPct: null,
      chMinutes: 0,
      dhwMinutes: 0,
    };
  }
  // Infer nominal cadence for the first sample instead of hardcoding 60s
  const sampleDts = [];
  for (let i = 1; i < Math.min(norm.length, 40); i++) {
    const d = norm[i].ts - norm[i - 1].ts;
    if (d > 0 && d <= 5 * 60000) sampleDts.push(d);
  }
  sampleDts.sort((a, b) => a - b);
  const nominalDtMs = sampleDts.length > 0 ? sampleDts[Math.floor(sampleDts.length / 2)] : 30000;

  let chBurnSamples = 0;
  let condensingSamples = 0;
  let sumFlow = 0;
  let flowN = 0;
  let sumMod = 0;
  let modN = 0;
  let chMs = 0;
  let dhwMs = 0;
  let firstStarts = null;
  let lastStarts = null;
  let transitionStarts = 0;
  let prevHeating = false;

  for (let i = 0; i < norm.length; i++) {
    const r = norm[i];
    const dtMs = i > 0 ? Math.min(10 * 60000, Math.max(0, r.ts - norm[i - 1].ts)) : nominalDtMs;
    // On EMS-ESP, modPct === 0 means burner OFF (pump overrun / standby); on OpenTherm, 0% with active flame is minChKw.
    const isBurning = !r.hasMod || r.modPct > 0 || isOt;
    const isDhwBurn = isBurning && r.dhwActive;
    const isChBurn = isBurning && r.heatingActive && !r.dhwActive;
    if (isChBurn) {
      chBurnSamples++;
      chMs += dtMs;
      if (r.estReturnC != null && r.estReturnC < 54.0) condensingSamples++;
      if (r.flowC != null) {
        sumFlow += r.flowC;
        flowN++;
      }
      sumMod += r.modPct;
      modN++;
    } else if (isDhwBurn) {
      dhwMs += dtMs;
    }
    // Guard against transient 0 counter glitches (matches aggregateBoilerTelemetrySlots)
    if (r.heatStarts != null && r.heatStarts >= 0) {
      if (firstStarts == null && r.heatStarts > 0) firstStarts = r.heatStarts;
      if (r.heatStarts > 0 && (lastStarts == null || r.heatStarts >= lastStarts)) lastStarts = r.heatStarts;
    }
    if (isChBurn && !prevHeating) transitionStarts++;
    prevHeating = isChBurn;
  }

  const spanHours = norm.length >= 2 ? Math.max(0.25, (norm[norm.length - 1].ts - norm[0].ts) / 3600000) : 0.25;
  const heatStartsDelta = (firstStarts != null && lastStarts != null && lastStarts >= firstStarts)
    ? (lastStarts - firstStarts)
    : transitionStarts;
  return {
    sampleCount: norm.length,
    condensingPct: chBurnSamples > 0 ? Math.round((condensingSamples / chBurnSamples) * 100) : null,
    heatStartsDelta,
    startsPerHour: spanHours >= 0.5 ? Number((heatStartsDelta / spanHours).toFixed(1)) : null,
    avgFlowC: flowN > 0 ? Number((sumFlow / flowN).toFixed(1)) : null,
    avgModPct: modN > 0 ? Math.round(sumMod / modN) : null,
    chMinutes: Math.round(chMs / 60000),
    dhwMinutes: Math.round(dhwMs / 60000),
  };
}

/**
 * Build chronological 14d/30d daily stacked energy series (Space / DHW / Hob + Outdoor Temp / HDD)
 * with seamless hybrid fallback to live EMS-ESP boiler telemetry or thermal estimate on unsettled DCC days.
 */
export function buildDailyEnergySeries({
  days = 30,
  timezone = "Europe/London",
  readings = [],
  gasRows = [],
  elecRows = [],
  boilerSlots = null,
  expectedSpaceBySlot = null,
  energyCfg = {},
  energyService = null,
  now = Date.now(),
} = {}) {
  const nDays = Math.max(7, Math.min(30, Math.round(Number(days) || 30)));
  const isElectricHeat = energyCfg?.heatingSource === "heat_pump" || energyCfg?.heatingSource === "electric_direct";
  const staticRatePence = Number(energyCfg?.unitRatePence ?? (isElectricHeat ? 25.0 : 6.24));
  const standingPence = isElectricHeat
    ? Math.max(0, Number(energyCfg?.tou?.standingChargePence ?? energyCfg?.standingChargePence ?? 36.0))
    : Math.max(0, Number(energyCfg?.standingChargePence ?? energyCfg?.gasStandingChargePence ?? 31.65));
  const boilerKw = Math.max(2, Number(energyCfg?.boilerOutputKw ?? 8));
  const hasGasHob = Boolean(energyCfg?.boiler?.hasGasHobOrOven ?? energyCfg?.hasGasHob);
  const SLOT_MS = 30 * 60 * 1000;

  const ratePenceAt = (ts) => {
    if (energyService) {
      const r = isElectricHeat
        ? energyService.getActiveElectricityUnitRatePence?.(ts)?.unitRatePence
        : energyService.getActiveGasUnitRatePence?.(ts)?.unitRatePence;
      if (r != null && Number.isFinite(Number(r))) return Number(r);
    }
    return staticRatePence;
  };

  // DST-safe calendar-day buckets anchored to UTC noon of the local today date
  const todayStr = localParts(now, timezone).dateStr;
  const [ty, tm, td] = todayStr.split("-").map(Number);
  const buckets = new Map();
  for (let i = nDays - 1; i >= 0; i--) {
    const noonUtc = Date.UTC(ty, tm - 1, td - i, 12, 0, 0);
    const dateStr = new Date(noonUtc).toISOString().slice(0, 10);
    buckets.set(dateStr, {
      dateStr,
      noonUtc,
      sumOut: 0, outN: 0,
      sumIn: 0, inN: 0,
      sumWind: 0, windN: 0,
      heatMin: 0,
      readN: 0,
      readSlotSet: new Set(),
      gasRows: [],
      elecRows: [],
      meteredGasKwh: 0,
      meteredSlots: 0,
      boilerChKwh: 0,
      boilerDhwKwh: 0,
      boilerCoveredSlots: new Set(),
      expectedSlots: new Map(),
    });
  }

  let prevReadTs = null;
  const slotHeatStats = new Map();
  const sortedReadings = (Array.isArray(readings) ? readings : [])
    .filter((r) => r && Number.isFinite(r.ts))
    .sort((a, b) => a.ts - b.ts);
  for (const r of sortedReadings) {
    const slotTs = Math.floor(r.ts / SLOT_MS) * SLOT_MS;
    const st = slotHeatStats.get(slotTs) || { n: 0, h: 0, holdN: 0, heatMin: 0 };
    st.n++;
    if (r.heating_inferred) st.h++;
    const tgt = r.target_c != null ? Number(r.target_c) : null;
    const ind = r.indoor_c != null ? Number(r.indoor_c) : null;
    if (r.mode !== "off" && tgt != null && ind != null && tgt >= 17.5 && (tgt - ind) >= -0.6) {
      st.holdN++;
    }
    const dtMin = prevReadTs != null ? Math.min(15, Math.max(0.5, (r.ts - prevReadTs) / 60000)) : 1;
    if (r.heating_inferred) st.heatMin += dtMin;
    slotHeatStats.set(slotTs, st);

    const dStr = localParts(r.ts, timezone).dateStr;
    const b = buckets.get(dStr);
    if (!b) { prevReadTs = r.ts; continue; }
    b.readN++;
    b.readSlotSet.add(slotTs);
    if (r.outdoor_c != null && Number.isFinite(Number(r.outdoor_c))) {
      b.sumOut += Number(r.outdoor_c);
      b.outN++;
    }
    if (r.indoor_c != null && Number.isFinite(Number(r.indoor_c))) {
      b.sumIn += Number(r.indoor_c);
      b.inN++;
    }
    if (r.wind_kmh != null && Number.isFinite(Number(r.wind_kmh))) {
      b.sumWind += Number(r.wind_kmh);
      b.windN++;
    }
    if (r.heating_inferred) b.heatMin += dtMin;
    prevReadTs = r.ts;
  }

  if (expectedSpaceBySlot instanceof Map) {
    for (const [slotTs, estKwh] of expectedSpaceBySlot.entries()) {
      const sTs = Number(slotTs);
      const val = Math.max(0, Number(estKwh || 0));
      if (!Number.isFinite(sTs)) continue;
      const b = buckets.get(localParts(sTs, timezone).dateStr);
      if (b) b.expectedSlots.set(sTs, val);
    }
  }

  if (boilerSlots && typeof boilerSlots.entries === "function") {
    for (const [slotTs, slot] of boilerSlots.entries()) {
      const sTs = Number(slotTs);
      const dStr = localParts(sTs, timezone).dateStr;
      const b = buckets.get(dStr);
      if (!b || !slot) continue;
      // Enforce coverage gate when coveredMs is present (matches computeEnergySummary)
      const covered = slot.coveredMs != null ? isBoilerSlotCovered(slot, sTs, null, now) : true;
      if (!covered) continue;
      b.boilerCoveredSlots.add(sTs);
      b.boilerChKwh += Math.max(0, Number(slot.chKwhEst ?? slot.chGrossKwh ?? 0));
      b.boilerDhwKwh += Math.max(0, Number(slot.dhwKwhEst ?? slot.dhwGrossKwh ?? 0));
    }
  }

  for (const e of (Array.isArray(elecRows) ? elecRows : [])) {
    if (!e || !Number.isFinite(e.ts)) continue;
    const b = buckets.get(localParts(e.ts, timezone).dateStr);
    if (b) b.elecRows.push(e);
  }

  for (const g of (Array.isArray(gasRows) ? gasRows : [])) {
    if (!g || !Number.isFinite(g.ts)) continue;
    const b = buckets.get(localParts(g.ts, timezone).dateStr);
    if (!b) continue;
    const kwh = Math.max(0, Number(g.kwh || 0));
    b.meteredSlots++;
    b.meteredGasKwh += kwh;
    b.gasRows.push({ ts: g.ts, kwh });
  }

  const learnedNonHeat = Number(energyCfg?.learned?.nonHeatingWeekdayKwhPerDay);
  const fallbackNonHeatDaily = Number.isFinite(learnedNonHeat) && learnedNonHeat > 0.5 ? learnedNonHeat : 6.5;

  const out = [];
  for (const b of buckets.values()) {
    const avgOutdoorC = b.outN > 0 ? Number((b.sumOut / b.outN).toFixed(1)) : null;
    const avgIndoorC = b.inN > 0 ? Number((b.sumIn / b.inN).toFixed(1)) : null;
    const windKmh = b.windN > 0 ? Number((b.sumWind / b.windN).toFixed(1)) : null;
    const hdd = avgOutdoorC != null ? Number(Math.max(0, 15.5 - avgOutdoorC).toFixed(2)) : null;

    let source = "empty";
    let spaceKwh = 0;
    let dhwKwh = 0;
    let hobKwh = 0;
    let totalCostGbp = 0;
    let isPartialDay = b.dateStr === todayStr;

    if (b.meteredSlots >= 16) {
      source = "metered";
      const coveredGas = [];
      let uncoveredKwh = 0;
      let uncoveredCount = 0;
      const hasSim = expectedSpaceBySlot instanceof Map && expectedSpaceBySlot.size > 0;

      for (const g of b.gasRows) {
        const slotTs = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
        totalCostGbp += (g.kwh * ratePenceAt(g.ts)) / 100;
        const hasCov = b.boilerCoveredSlots.has(slotTs)
          || (hasSim && b.expectedSlots.has(slotTs))
          || (!hasSim && slotHeatStats.has(slotTs));
        if (hasCov) {
          coveredGas.push(g);
        } else {
          uncoveredKwh += g.kwh;
          uncoveredCount++;
        }
      }

      if (coveredGas.length > 0) {
        if (hasSim || b.boilerCoveredSlots.size > 0) {
          // Single-source disaggregation matching FDD (src/fdd.mjs)
          const dayDisagg = disaggregateMultiFuelUsage({
            gasMeterReadings: coveredGas,
            elecMeterReadings: b.elecRows,
            expectedSpaceBySlot: hasSim ? b.expectedSlots : new Map(),
            boilerTelemetryBySlot: boilerSlots,
            hasGasHobOrOven: hasGasHob,
            timezone,
          });
          spaceKwh += dayDisagg.spaceHeatingKwh;
          dhwKwh += dayDisagg.dhwKwh + dayDisagg.standbyTrickleKwh;
          hobKwh += dayDisagg.hobOvenKwh;
        } else {
          // Lightweight fallback when buildDailyEnergySeries is called standalone without expectedSpaceBySlot
          for (const g of coveredGas) {
            if (g.kwh <= 0.005) continue;
            const slotTs = Math.floor(g.ts / SLOT_MS) * SLOT_MS;
            const lp = localParts(g.ts, timezone);
            const st = slotHeatStats.get(slotTs);
            const heatFrac = st && st.n > 0 ? st.h / st.n : 0;
            const holdFrac = st && st.n > 0 ? st.holdN / st.n : 0;
            let spaceShare = 0;
            if (heatFrac > 0) {
              spaceShare = heatFrac >= 0.3 ? 1.0 : Math.min(1.0, 0.35 + heatFrac * 2.2);
            } else if (holdFrac >= 0.5) {
              spaceShare = 0.78;
            }
            spaceKwh += g.kwh * spaceShare;
            const rem = g.kwh * (1 - spaceShare);
            if (rem > 0) {
              const isMeal = (lp.minutesOfDay >= 660 && lp.minutesOfDay < 900) || (lp.minutesOfDay >= 1020 && lp.minutesOfDay < 1320);
              const hobFrac = hasGasHob ? (isMeal ? 0.45 : 0.15) : 0;
              hobKwh += rem * hobFrac;
              dhwKwh += rem * (1 - hobFrac);
            }
          }
        }
      }

      if (uncoveredKwh > 0.005) {
        // Pre-telemetry backfill slots: separate proportional daily non-heating baseline without distorting covered slots
        const fracOfDay = Math.min(1, uncoveredCount / 48);
        const nonHeat = Math.min(uncoveredKwh, fallbackNonHeatDaily * fracOfDay);
        spaceKwh += Math.max(0, uncoveredKwh - nonHeat);
        dhwKwh += hasGasHob ? nonHeat * 0.72 : nonHeat;
        hobKwh += hasGasHob ? nonHeat * 0.28 : 0;
      }
    } else if (b.boilerCoveredSlots.size >= 4 && (b.boilerChKwh + b.boilerDhwKwh) > 0.02) {
      source = "boiler_live";
      spaceKwh = b.boilerChKwh;
      dhwKwh = b.boilerDhwKwh;
      hobKwh = 0;
      // Blend uncovered earlier/later slots of the same day so mid-day installs or outages don't truncate the bar
      let blendedSlots = 0;
      for (const [slotTs, estKwh] of b.expectedSlots.entries()) {
        if (b.boilerCoveredSlots.has(slotTs)) continue;
        blendedSlots++;
        spaceKwh += estKwh;
      }
      if (blendedSlots === 0 && b.expectedSlots.size === 0) {
        for (const slotTs of b.readSlotSet) {
          if (b.boilerCoveredSlots.has(slotTs)) continue;
          const st = slotHeatStats.get(slotTs);
          if (st) {
            blendedSlots++;
            spaceKwh += (st.heatMin / 60) * boilerKw * 0.55;
          }
        }
      }
      if (b.boilerCoveredSlots.size + blendedSlots < 20) isPartialDay = true;
      totalCostGbp = ((spaceKwh + dhwKwh) * ratePenceAt(b.noonUtc)) / 100;
    } else if (b.readN > 0) {
      source = "estimated";
      if (b.expectedSlots.size > 0) {
        for (const [slotTs, estKwh] of b.expectedSlots.entries()) {
          spaceKwh += estKwh;
          totalCostGbp += (estKwh * ratePenceAt(slotTs)) / 100;
        }
        if (b.expectedSlots.size < 20) isPartialDay = true;
      } else {
        spaceKwh = (b.heatMin / 60) * boilerKw * 0.55;
        totalCostGbp = (spaceKwh * ratePenceAt(b.noonUtc)) / 100;
        if (b.readSlotSet.size < 18) isPartialDay = true;
      }
      dhwKwh = 0;
      hobKwh = 0;
    }

    const totalGasKwh = spaceKwh + dhwKwh + hobKwh;
    const standingGbp = standingPence / 100;
    out.push({
      dateStr: b.dateStr,
      source,
      spaceKwh: Number(spaceKwh.toFixed(2)),
      dhwKwh: Number(dhwKwh.toFixed(2)),
      hobKwh: Number(hobKwh.toFixed(2)),
      totalGasKwh: Number(totalGasKwh.toFixed(2)),
      totalCostGbp: Number(totalCostGbp.toFixed(2)),
      standingGbp: Number(standingGbp.toFixed(2)),
      avgOutdoorC,
      avgIndoorC,
      hdd,
      windKmh,
      readingCount: b.readN,
      isPartialDay,
    });
  }
  return out;
}

/**
 * Aggregate 30-day boiler system pressure trend (bar) to catch slow leaks before lockout.
 */
export function buildPressureHistorySeries(boilerRows = [], { days = 30, timezone = "Europe/London", now = Date.now() } = {}) {
  const nDays = Math.max(7, Math.min(30, Math.round(Number(days) || 30)));
  const cutoff = now - nDays * 86400000;
  const byDay = new Map();
  for (const r of (Array.isArray(boilerRows) ? boilerRows : [])) {
    if (!r || !Number.isFinite(Number(r.ts)) || Number(r.ts) < cutoff) continue;
    const p = Number(r.pressure_bar ?? r.pressureBar);
    if (!Number.isFinite(p) || p <= 0.1 || p > 4.5) continue;
    const dateStr = localParts(Number(r.ts), timezone).dateStr;
    const cur = byDay.get(dateStr) || { dateStr, ts: Number(r.ts), sum: 0, n: 0, min: p, max: p };
    cur.ts = Math.max(cur.ts, Number(r.ts));
    cur.sum += p;
    cur.n++;
    if (p < cur.min) cur.min = p;
    if (p > cur.max) cur.max = p;
    byDay.set(dateStr, cur);
  }
  const points = [...byDay.values()]
    .sort((a, b) => a.dateStr.localeCompare(b.dateStr))
    .map((d) => ({
      dateStr: d.dateStr,
      ts: d.ts,
      avgBar: Number((d.sum / d.n).toFixed(2)),
      minBar: Number(d.min.toFixed(2)),
      maxBar: Number(d.max.toFixed(2)),
      samples: d.n,
    }));

  let barPer30d = null;
  if (points.length >= 3) {
    const t0 = points[0].ts;
    const xs = points.map((p) => (p.ts - t0) / 86400000);
    const ys = points.map((p) => p.avgBar);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      den += (xs[i] - mx) ** 2;
    }
    if (den > 0.25) barPer30d = Number(((num / den) * 30).toFixed(2));
  }

  const latestBar = points.length > 0 ? points[points.length - 1].avgBar : null;
  let status = "nodata";
  if (latestBar != null) {
    if (latestBar < 0.8) status = "low";
    else if (latestBar > 2.5) status = "high";
    else if (barPer30d != null && barPer30d <= -0.15) status = "falling";
    else status = "stable";
  }
  return { points, latestBar, barPer30d, status };
}

/**
 * Compute Home Energy Signature (Daily Space Heat kWh vs Outdoor Temp °C) OLS regression.
 */
export function computeEnergySignature(dailySeries = [], {
  ekfHtcWPerK = null,
  avgEfficiency = null,
  heatingSource = "gas_boiler",
} = {}) {
  const arr = Array.isArray(dailySeries) ? dailySeries : [];
  const positiveCounts = arr
    .map((d) => Number(d?.readingCount || 0))
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianReads = positiveCounts.length > 0 ? positiveCounts[Math.floor(positiveCounts.length / 2)] : 0;
  const minFullReads = medianReads >= 36 ? Math.floor(medianReads * 0.45) : 0;

  const pts = arr
    .filter((d) => {
      if (!d || d.source === "empty" || d.isPartialDay === true || d.avgOutdoorC == null || d.spaceKwh <= 0.1) return false;
      if (minFullReads > 0 && d.readingCount != null && d.readingCount > 0 && d.readingCount < minFullReads) return false;
      return true;
    })
    .map((d) => ({
      dateStr: d.dateStr,
      avgOutdoorC: Number(d.avgOutdoorC),
      spaceKwh: Number(d.spaceKwh),
      source: d.source,
      windKmh: d.windKmh ?? null,
      outlier: false,
    }));

  if (pts.length < 3) {
    return {
      available: false,
      points: pts,
      slopeKwhPerC: null,
      slopeWPerK: null,
      interceptKwh: null,
      balancePointC: null,
      r2: null,
      ekfHtcWPerK: ekfHtcWPerK != null && Number.isFinite(Number(ekfHtcWPerK)) ? Number(ekfHtcWPerK) : null,
    };
  }

  const xs = pts.map((p) => p.avgOutdoorC);
  const ys = pts.map((p) => p.spaceKwh);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }

  if (spanX < 1.5 || sxx <= 1e-6 || sxy >= 0) {
    return {
      available: false,
      points: pts,
      slopeKwhPerC: null,
      slopeWPerK: null,
      interceptKwh: null,
      balancePointC: null,
      r2: null,
      ekfHtcWPerK: ekfHtcWPerK != null && Number.isFinite(Number(ekfHtcWPerK)) ? Number(ekfHtcWPerK) : null,
    };
  }

  const slopeKwhPerC = sxy / sxx;
  const interceptKwh = my - slopeKwhPerC * mx;
  const r2 = syy > 1e-6 ? Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy))) : 0;
  const resids = pts.map((p) => p.spaceKwh - (slopeKwhPerC * p.avgOutdoorC + interceptKwh));
  const sigma = Math.sqrt(resids.reduce((a, r) => a + r * r, 0) / Math.max(1, resids.length - 1));
  const thresh = Math.max(2.5, 2 * sigma);
  for (let i = 0; i < pts.length; i++) {
    pts[i].outlier = Math.abs(resids[i]) > thresh;
  }
  const balancePointC = Math.max(10, Math.min(24, -interceptKwh / slopeKwhPerC));
  // Convert gross fuel slope to net delivered thermal W/K for apples-to-apples comparison with EKF calm HTC
  const thermalFactor = heatingSource === "gas_boiler"
    ? Math.max(0.75, Math.min(0.99, Number.isFinite(Number(avgEfficiency)) && Number(avgEfficiency) > 0 ? Number(avgEfficiency) : 0.91))
    : 1.0;
  return {
    available: true,
    points: pts,
    slopeKwhPerC: Number(slopeKwhPerC.toFixed(3)),
    slopeWPerK: Math.round((-slopeKwhPerC * thermalFactor * 1000) / 24),
    interceptKwh: Number(interceptKwh.toFixed(2)),
    balancePointC: Number(balancePointC.toFixed(1)),
    r2: Number(r2.toFixed(2)),
    ekfHtcWPerK: ekfHtcWPerK != null && Number.isFinite(Number(ekfHtcWPerK)) ? Number(ekfHtcWPerK) : null,
  };
}

/**
 * Build chronological eMPC Shadow/Active counterfactual savings & comfort RMSE scorecard.
 */
export function buildEmpcScorecardSeries(shadowRuns = []) {
  const valid = (Array.isArray(shadowRuns) ? shadowRuns : [])
    .filter((r) => r && Number.isFinite(Number(r.ts)) && Number.isFinite(Number(r.shadow_cost_p)) && Number.isFinite(Number(r.actual_cost_p)))
    .sort((a, b) => Number(a.ts) - Number(b.ts));

  let cumSavP = 0;
  let sumShadow = 0;
  let sumBase = 0;
  let sumShadowErr = 0;
  let sumBaseErr = 0;
  let baseErrN = 0;

  const runs = valid.map((r, idx) => {
    const ts = Math.round(Number(r.ts));
    const prevTs = idx > 0 ? Math.round(Number(valid[idx - 1].ts)) : null;
    const nextTs = idx + 1 < valid.length ? Math.round(Number(valid[idx + 1].ts)) : null;
    const dtHours = prevTs != null
      ? Math.max(0.05, (ts - prevTs) / 3600000)
      : (nextTs != null ? Math.max(0.05, (nextTs - ts) / 3600000) : 24);
    // Each shadow run is a 24h counterfactual forecast: integrate proportionally by elapsed dt / 24h to avoid double-counting 15m overlapping runs
    const horizonWeight = Math.min(1, Math.max(1 / 96, dtHours / 24));
    const shP = Number(r.shadow_cost_p);
    const acP = Number(r.actual_cost_p);
    const savP = acP - shP;
    cumSavP += savP * horizonWeight;
    sumShadow += shP * horizonWeight;
    sumBase += acP * horizonWeight;
    const shErr = Number.isFinite(Number(r.shadow_comfort_err)) ? Number(r.shadow_comfort_err) : null;
    const acErr = Number.isFinite(Number(r.actual_comfort_err)) ? Number(r.actual_comfort_err) : null;
    if (shErr != null) sumShadowErr += shErr;
    if (acErr != null) { sumBaseErr += acErr; baseErrN++; }
    return {
      ts,
      shadowCostP: Number(shP.toFixed(1)),
      actualCostP: Number(acP.toFixed(1)),
      savingsP: Number(savP.toFixed(1)),
      cumulativeSavingsP: Number(cumSavP.toFixed(1)),
      shadowComfortRmseC: shErr != null ? Number(shErr.toFixed(3)) : null,
      actualComfortRmseC: acErr != null ? Number(acErr.toFixed(3)) : null,
    };
  });

  return {
    runsCount: runs.length,
    runs,
    totalSavingsP: Number(cumSavP.toFixed(1)),
    avgSavingsPct: sumBase > 0.5 ? Number((((sumBase - sumShadow) / sumBase) * 100).toFixed(1)) : 0,
    avgShadowRmseC: runs.length > 0 ? Number((sumShadowErr / runs.length).toFixed(3)) : null,
    avgBaselineRmseC: baseErrN > 0 ? Number((sumBaseErr / baseErrN).toFixed(3)) : null,
  };
}

/**
 * Build 24-hour electricity usage & internal heat gain profile tagged with active ToU bands.
 */
export function buildDiurnalElectricityProfile({
  elecRows = [],
  learnedDiurnalKw = null,
  energyCfg = {},
  timezone = "Europe/London",
} = {}) {
  const tou = energyCfg?.tou || {};
  const touActive = Boolean(tou.enabled || energyCfg?.tariffMode === "tou_static");
  const gStart = parseHHMM(tou.greenStart || "23:00");
  const gEnd = parseHHMM(tou.greenEnd || "06:00");
  const rStart = parseHHMM(tou.redStart || "16:00");
  const rEnd = parseHHMM(tou.redEnd || "19:00");

  const inWindow = (mins, s, e) => (s <= e ? (mins >= s && mins < e) : (mins >= s || mins < e));
  const bandForHour = (h) => {
    if (!touActive) return "standard";
    const m = h * 60 + 30;
    if (inWindow(m, gStart, gEnd)) return "green";
    if (inWindow(m, rStart, rEnd)) return "red";
    return "amber";
  };

  // Consistent electrical kW units across both branches (energy.learned.diurnalElecKw stores 0.85x thermal heat gain)
  const ELEC_HEAT_GAIN_FRACTION = 0.85;
  let kwArr = null;
  let heatGainArr = null;
  let source = "none";

  if (Array.isArray(elecRows) && elecRows.length >= 24) {
    const byHour = Array.from({ length: 24 }, () => []);
    for (const r of elecRows) {
      if (!r || !Number.isFinite(r.ts) || !Number.isFinite(Number(r.kwh))) continue;
      const hr = Math.floor(localParts(r.ts, timezone).minutesOfDay / 60) % 24;
      // Half-hourly kWh -> average electrical kW (* 2)
      byHour[hr].push(Math.max(0, Number(r.kwh) * 2));
    }
    if (byHour.some((a) => a.length > 0)) {
      kwArr = byHour.map((vals) => {
        if (!vals.length) return 0;
        const sorted = vals.slice().sort((a, b) => a - b);
        const mid = sorted[Math.floor(sorted.length / 2)];
        return Number(mid.toFixed(3));
      });
      heatGainArr = kwArr.map((kw) => Number((kw * ELEC_HEAT_GAIN_FRACTION).toFixed(3)));
      source = "metered";
    }
  } else if (Array.isArray(learnedDiurnalKw) && learnedDiurnalKw.length === 24 && learnedDiurnalKw.every((v) => Number.isFinite(Number(v)))) {
    heatGainArr = learnedDiurnalKw.map((v) => Math.max(0, Number(Number(v).toFixed(3))));
    kwArr = heatGainArr.map((hg) => Number((hg / ELEC_HEAT_GAIN_FRACTION).toFixed(3)));
    source = "learned";
  }

  if (!kwArr) {
    return { available: false, source: "none", slots: [], totalDailyKwh: 0, totalDailyHeatGainKwh: 0 };
  }
  const slots = kwArr.map((kw, hour) => ({
    hour,
    kw,
    heatGainKw: heatGainArr[hour],
    kwhPerDay: Number(kw.toFixed(3)),
    band: bandForHour(hour),
  }));
  const totalDailyKwh = Number(slots.reduce((a, s) => a + s.kwhPerDay, 0).toFixed(2));
  const totalDailyHeatGainKwh = Number(slots.reduce((a, s) => a + s.heatGainKw, 0).toFixed(2));
  return { available: true, source, slots, totalDailyKwh, totalDailyHeatGainKwh };
}
