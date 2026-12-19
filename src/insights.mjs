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
    const [scheduleKey] = key.split(":");
    const sortedTemps = items.map((i) => i.targetC).sort((a, b) => a - b);
    const medianTarget = sortedTemps[Math.floor(sortedTemps.length / 2)];
    const avgMin = Math.round(items.reduce((s, i) => s + i.minutesOfDay, 0) / items.length);
    const startHHMM = formatHHMM(avgMin);
    const currentTarget = scheduledTargetAt(schedules[scheduleKey], avgMin);

    if (currentTarget != null && Math.abs(medianTarget - currentTarget) < 0.5) continue;

    const id = `${scheduleKey}:${startHHMM}:${medianTarget.toFixed(1)}`;
    if (dismissed.has(id)) continue;

    const distinctDays = new Set(items.map((i) => i.dateStr)).size;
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
      reason: `You ${verb} heating to ${medianTarget.toFixed(1)}°C around ${startHHMM} (${items.length} times on ${scheduleKey}s). Update ${scheduleKey} schedule?`,
    });
  }

  return suggestions.sort((a, b) => b.count - a.count).slice(0, 3);
}

export function applyScheduleSuggestion(schedules, suggestion) {
  const next = structuredClone(schedules || {});
  const key = suggestion.scheduleKey;
  if (!Array.isArray(next[key])) next[key] = [];

  const targetMins = parseHHMM(suggestion.startHHMM);
  const existingIdx = next[key].findIndex((b) => Math.abs(parseHHMM(b.start) - targetMins) <= 45);
  if (existingIdx >= 0) {
    next[key][existingIdx] = {
      ...next[key][existingIdx],
      start: suggestion.startHHMM,
      targetC: roundHalf(Number(suggestion.suggestedTargetC)),
    };
  } else {
    next[key].push({
      start: suggestion.startHHMM,
      targetC: roundHalf(Number(suggestion.suggestedTargetC)),
      label: suggestion.label || "Learned",
    });
  }
  next[key].sort((a, b) => parseHHMM(a.start) - parseHHMM(b.start));
  return next;
}

export function computeMaintenanceStatus({ maintenanceCfg = {}, totalHeatingHours = 0, now = Date.now() }) {
  const enabled = maintenanceCfg.enabled !== false;
  const intervalMonths = Math.max(3, Math.min(36, Number(maintenanceCfg.serviceIntervalMonths ?? 12)));
  const bleedIntervalHours = Math.max(100, Math.min(3000, Number(maintenanceCfg.bleedCheckHours ?? 500)));
  const lastBleedHours = Number(maintenanceCfg.lastBleedHours ?? 0);
  const hoursSinceBleed = Math.max(0, Number((totalHeatingHours - lastBleedHours).toFixed(1)));
  const bleedCheckDue = enabled && hoursSinceBleed >= bleedIntervalHours;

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
    summary,
  };
}
