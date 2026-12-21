/**
 * Unbound Heat: Transparent Behavioural Schedule Suggestions & Boiler Maintenance Tracker.
 * Analyses recurring manual overrides and boosts logged in SQLite to propose
 * 1-tap schedule improvements (never silently mutating schedules), and tracks
 * annual boiler servicing and runtime radiator-bleed / pressure checks.
 */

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
      hour12: false,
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
      hour12: false,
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
  const m = ((Math.round(totalMins / 15) * 15) % 1440 + 1440) % 1440;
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

  // Bucket nudges by weekday/weekend + 30-minute slot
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
  const targetMins = parseHHMM(suggestion.startHHMM);
  const existingIdx = next[key].findIndex((b) => {
    if (Math.abs(parseHHMM(b.start) - targetMins) > 30) return false;
    // Protect cooler Night setback blocks from being overwritten by a warmer late-evening boost suggestion
    const isCoolSetback = Number(b.targetC) <= 18.5 && clampedTarget - Number(b.targetC) >= 2.0;
    if (isCoolSetback) return false;
    return true;
  });
  if (existingIdx >= 0) {
    next[key][existingIdx] = {
      ...next[key][existingIdx],
      start: suggestion.startHHMM,
      targetC: clampedTarget,
    };
  } else {
    next[key].push({
      start: suggestion.startHHMM,
      targetC: clampedTarget,
      label: suggestion.label || "Learned",
    });
  }

  // Deduplicate identical start times (keeping the latest/updated entry) and sort ascending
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
      ? `${daysSinceLastHeating}d idle: running monthly 3-minute TRV anti-seize pin exercise.`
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

// Heating Degree Days (UK CIBSE 15.5°C base) energy efficiency normalisation
export function computeHddPerformance({
  readings = [],
  summary = null,
  gasKwh = null,
  estKwh = 0,
  baseTempC = 15.5,
  floorAreaM2 = 60,
} = {}) {
  let hdd = Number.isFinite(summary?.hdd) && summary.hdd > 0 ? Number(summary.hdd) : 0;
  if (hdd <= 0 && Array.isArray(readings) && readings.length > 1) {
    for (let i = 1; i < readings.length; i++) {
      const r = readings[i];
      if (r?.outdoor_c == null) continue;
      const dtHours = Math.min(r.ts - readings[i - 1].ts, 5 * 60 * 1000) / 3600000;
      if (dtHours <= 0) continue;
      hdd += (Math.max(0, baseTempC - r.outdoor_c) * dtHours) / 24;
    }
  }
  hdd = Number(hdd.toFixed(2));

  const useMetered = gasKwh != null && Number(gasKwh) > 0;
  const energyKwh = Number((useMetered ? Number(gasKwh) : Number(estKwh || 0)).toFixed(2));
  const source = useMetered ? "metered" : "estimated";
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

// Replay metered consumption against UK benchmark tariffs (Standard Flat, Off-Peak Night, Gas Price Cap)
export function computeTariffReplay({
  gasKwh = 0,
  gasDays = 1,
  elecReadings = [],
  elecDays = 1,
  energyCfg = {},
  energyService = null,
} = {}) {
  const gDays = Math.max(0.25, Number(gasDays || 1));
  const eDays = Math.max(0.25, Number(elecDays || 1));
  const tou = energyCfg?.tou || {};
  const fallbackRatePence = Number(tou.amberRatePence ?? 25.0);
  const currentElecStanding = Math.max(0, Number(tou.standingChargePence ?? 36.0));
  const tz = energyCfg?.timezone || "Europe/London";

  let elecResult = {
    available: false,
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

    for (const r of elecReadings) {
      const kwh = Number(r?.kwh || 0);
      if (!Number.isFinite(kwh) || kwh <= 0) continue;
      totalKwh += kwh;
      const dt = new Date(r.ts);
      const bandInfo = tou.enabled && energyService?.getActiveElectricityBand
        ? energyService.getActiveElectricityBand(dt)
        : null;
      curUnitPence += kwh * (bandInfo ? bandInfo.ratePence : fallbackRatePence);

      let hr = dt.getUTCHours();
      try {
        const hp = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hour12: false }).formatToParts(dt);
        hr = Number(hp.find((p) => p.type === "hour")?.value || 0) % 24;
      } catch {}
      if (hr >= 0 && hr < 7) nightKwh += kwh;
      else dayKwh += kwh;
    }

    const currentGbp = Number(((curUnitPence + currentElecStanding * eDays) / 100).toFixed(2));
    const flatGbp = Number(((totalKwh * 24.5 + 60.0 * eDays) / 100).toFixed(2));
    const offPeakGbp = Number(((nightKwh * 14.0 + dayKwh * 27.5 + 50.0 * eDays) / 100).toFixed(2));

    const benchmarks = [
      { id: "current", name: tou.name || "Current Tariff", periodGbp: currentGbp, annualGbp: Math.round((currentGbp / eDays) * 365) },
      { id: "uk_flat", name: "UK Standard Flat (24.5p)", periodGbp: flatGbp, annualGbp: Math.round((flatGbp / eDays) * 365) },
      { id: "uk_offpeak", name: "Off-Peak Night (14p/27.5p)", periodGbp: offPeakGbp, annualGbp: Math.round((offPeakGbp / eDays) * 365) },
    ];
    const best = [...benchmarks].sort((a, b) => a.periodGbp - b.periodGbp)[0];
    const potentialAnnualSavingGbp = Math.max(0, Math.round(((currentGbp - best.periodGbp) / eDays) * 365));

    elecResult = {
      available: true,
      currentGbp,
      benchmarks,
      bestOption: best.name,
      potentialAnnualSavingGbp,
    };
  }

  let gasResult = {
    available: false,
    currentGbp: null,
    priceCapGbp: null,
    diffGbp: null,
  };

  if (Number(gasKwh) > 0) {
    const gasRate = energyService?.getActiveGasUnitRatePence
      ? energyService.getActiveGasUnitRatePence().unitRatePence
      : Number(energyCfg?.unitRatePence ?? 6.24);
    const gasStanding = Math.max(0, Number(energyCfg?.standingChargePence ?? 31.6));
    const currentGbp = Number(((gasKwh * gasRate + gasStanding * gDays) / 100).toFixed(2));
    const priceCapGbp = Number(((gasKwh * 6.34 + 31.65 * gDays) / 100).toFixed(2));
    gasResult = {
      available: true,
      currentGbp,
      priceCapGbp,
      diffGbp: Number((currentGbp - priceCapGbp).toFixed(2)),
    };
  }

  return { electricity: elecResult, gas: gasResult };
}

// Summer overheating and night-purge ventilation advisor
export function computeOverheatingAdvisor({
  indoorC = null,
  outdoorC = null,
  weather = null,
  flatProfile = {},
  activeMode = "auto",
} = {}) {
  if (!Number.isFinite(indoorC)) {
    return { active: false, level: "normal", headline: "", advice: "" };
  }
  const directWm2 = Number(weather?.exposure?.currentDirectWm2 || 0);
  const next2hWm2 = Number(weather?.exposure?.next2hMaxDirectWm2 || 0);
  const isWarmConditions = (Number.isFinite(outdoorC) && outdoorC >= 20) || directWm2 >= 250 || next2hWm2 >= 300;
  if (indoorC < 23.5 || !isWarmConditions) {
    return { active: false, level: "normal", headline: "", advice: "" };
  }

  const walls = Array.isArray(flatProfile?.exposedWalls) && flatProfile.exposedWalls.length
    ? flatProfile.exposedWalls.join(", ")
    : "sun-facing";

  if (Number.isFinite(outdoorC) && outdoorC <= indoorC - 1.5) {
    return {
      active: true,
      level: "night_purge",
      headline: "Cooler outside: ventilate now",
      advice: `Indoor is ${indoorC.toFixed(1)}°C while outdoor is ${outdoorC.toFixed(1)}°C. Open windows for cross-ventilation to purge heat naturally.`,
    };
  }

  if (indoorC >= 25.0) {
    const modeNote = activeMode === "off" ? "" : " Switch heating Off if not needed.";
    return {
      active: true,
      level: "overheating",
      headline: "Peak heat: keep blinds & windows shut",
      advice: `Indoor has reached ${indoorC.toFixed(1)}°C during warm conditions. Keep windows and blinds closed until outdoor air drops below indoor temperature.${modeNote}`,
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

// Multi-room hydraulic balance hint comparing room warm-up speeds and lagging zones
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
    if (e.gapC >= 1.0 && anySatisfied) {
      e.flagged = true;
      e.note = `Lagging ${e.gapC.toFixed(1)}°C behind target while another zone is satisfied`;
      flaggedCount++;
    } else if (fastestCallingRate >= 0.8 && e.riseRateCPerHr > 0 && e.riseRateCPerHr < fastestCallingRate * 0.45) {
      e.flagged = true;
      e.note = `Warming slowly (${e.riseRateCPerHr}°C/h vs ${fastestCallingRate.toFixed(2)}°C/h fastest room)`;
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
