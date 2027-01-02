/**
 * Unbound Heat v3.0.0 (Pillar 8): Continuous Past 12h -> Now -> Next 24h Predictive Timeline
 *
 * Renders historical readings on the left seamlessly stitched into the 2R2C EKF/eMPC
 * predicted air & latent wall/fabric curves on the right, with 95% confidence band,
 * dual-coded ToU/Agile price shading (color + diagonal hatch pattern for accessibility),
 * and planned burner modulation bars.
 */

import { formatHomeTime } from "./time.mjs";
import {
  resolveLocale,
  formatCurrency,
  formatMinorRate,
  formatTemp,
  formatTempRange,
  cToDisplay,
  normalizeTempUnit,
} from "./units.mjs";

export const PREDICTIVE_PAD = { left: 36, right: 14, top: 22, bottom: 26 };

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function fmtHour(ts, tz = "Europe/London") {
  return formatHomeTime(ts, tz);
}

function findNearestByTs(list, targetTs) {
  if (!Array.isArray(list) || list.length === 0) return null;
  if (list.length === 1) return list[0];
  let lo = 0;
  let hi = list.length - 1;
  if (targetTs <= list[0].ts) return list[0];
  if (targetTs >= list[hi].ts) return list[hi];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = list[mid].ts;
    if (t === targetTs) return list[mid];
    if (t < targetTs) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.abs(targetTs - list[hi].ts) <= Math.abs(list[lo].ts - targetTs) ? list[hi] : list[lo];
}

/**
 * Resolve pointer X coordinate on the Past 12h -> Next 24h predictive canvas to the nearest point.
 */
export function findPredictiveHoverPoint({
  clientX,
  rect,
  historyReadings = [],
  trajectory = [],
  nowMs = Date.now(),
} = {}) {
  if (!rect || rect.width <= 0 || !Number.isFinite(clientX)) return null;
  const plotW = Math.max(1, rect.width - PREDICTIVE_PAD.left - PREDICTIVE_PAD.right);
  const relX = clamp((clientX - rect.left - PREDICTIVE_PAD.left) / plotW, 0, 1);
  const pastSpanMs = 12 * 3600000;
  const futureSpanMs = 24 * 3600000;
  const tMin = nowMs - pastSpanMs;
  const tMax = nowMs + futureSpanMs;
  const targetTs = tMin + relX * (tMax - tMin);

  const hist = (Array.isArray(historyReadings) ? historyReadings : [])
    .filter((r) => r && Number.isFinite(r.ts) && r.ts >= tMin && r.ts <= nowMs && Number.isFinite(r.indoor_c))
    .sort((a, b) => a.ts - b.ts);
  const traj = (Array.isArray(trajectory) ? trajectory : [])
    .filter((p) => p && Number.isFinite(p.ts) && p.ts >= nowMs - 15 * 60000 && p.ts <= tMax + 30 * 60000)
    .sort((a, b) => a.ts - b.ts);

  if (hist.length === 0 && traj.length === 0) return null;

  if ((targetTs <= nowMs && hist.length > 0) || traj.length === 0) {
    const pt = findNearestByTs(hist, targetTs);
    return pt ? { kind: "past", ts: pt.ts, relX, point: pt } : null;
  }
  const pt = findNearestByTs(traj, targetTs);
  return pt ? { kind: "future", ts: pt.ts, relX, point: pt } : null;
}

/**
 * Format structured plain-text tooltip lines for a predictive timeline hover hit.
 */
export function formatPredictiveTooltip(hit, { tz = "Europe/London", currency = null, locale = null } = {}) {
  if (!hit || !hit.point) return null;
  const loc = resolveLocale(locale || currency);
  const timeStr = fmtHour(hit.ts, tz);
  const p = hit.point;
  if (hit.kind === "past") {
    const l1 = [`Air ${formatTemp(p.indoor_c, loc)}`];
    if (Number.isFinite(p.target_c)) l1.push(`Target ${formatTemp(p.target_c, loc)}`);
    const l2 = [p.heating_inferred ? "Heating active" : "Burner idle"];
    return { title: `${timeStr} · Past`, line1: l1.join(" · "), line2: l2.join(" · ") };
  }
  const l1 = [];
  if (Number.isFinite(p.tAirC)) {
    const ci = Number.isFinite(p.tAirLow95C) && Number.isFinite(p.tAirHigh95C)
      ? ` (${formatTempRange(p.tAirLow95C, p.tAirHigh95C, loc, { withUnit: false })})`
      : "";
    l1.push(`Air ${formatTemp(p.tAirC, loc)}${ci}`);
  }
  if (Number.isFinite(p.targetC)) l1.push(`Target ${formatTemp(p.targetC, loc)}`);
  const l2 = [];
  if (Number.isFinite(p.tEnvC)) l2.push(`Wall ${formatTemp(p.tEnvC, loc)}`);
  if (Number.isFinite(p.u)) l2.push(`Heat ${Math.round(clamp(Number(p.u), 0, 1) * 100)}%`);
  if (p.unitPence != null && Number.isFinite(Number(p.unitPence))) {
    if (locale != null || loc.currency === "GBP") {
      l2.push(formatMinorRate(p.unitPence, loc, { decimals: 1 }));
    } else {
      l2.push(`${formatCurrency(Number(p.unitPence) / 100, loc, { decimals: 2 })}/kWh`);
    }
  }
  return { title: `${timeStr} · Forecast`, line1: l1.join(" · "), line2: l2.join(" · ") };
}

/**
 * Summarize next-24h predictive trajectory for plain-English card subtitle.
 */
export function summarizePredictiveTimeline(plan, currency = null, tz = "Europe/London", locale = null) {
  if (!plan || !plan.ok || !Array.isArray(plan.trajectory) || plan.trajectory.length === 0) {
    return {
      ready: false,
      headline: "Collecting thermal state for 24h forecast…",
      minAirC: null,
      maxAirC: null,
      projectedCostText: "--",
      savingsText: "",
    };
  }
  const loc = resolveLocale(locale || currency);
  const traj = plan.trajectory;
  let minAir = Infinity;
  let maxAir = -Infinity;
  let maxPrice = -Infinity;
  let minPrice = Infinity;
  for (const pt of traj) {
    if (Number.isFinite(pt.tAirC)) {
      minAir = Math.min(minAir, pt.tAirC);
      maxAir = Math.max(maxAir, pt.tAirC);
    }
    if (Number.isFinite(pt.unitPence)) {
      maxPrice = Math.max(maxPrice, pt.unitPence);
      minPrice = Math.min(minPrice, pt.unitPence);
    }
  }
  const costText = formatCurrency(Number(plan.projectedCostPence || 0) / 100, loc);
  const savP = Number(plan.counterfactualSavingsPence || 0);
  const savPct = Number(plan.counterfactualSavingsPct || 0);
  const fMode = plan.forecastMode || "auto";
  const untilMs = plan.forecastModeUntil ? Date.parse(String(plan.forecastModeUntil)) : NaN;
  const untilLabel = Number.isFinite(untilMs) ? fmtHour(untilMs, tz) : null;

  let modePrefix = "";
  let savingsText = "Tracking schedule with smooth burner modulation";
  if (fMode === "eco") {
    modePrefix = untilLabel ? `Eco until ${untilLabel} · ` : "Eco mode · ";
    savingsText = untilLabel
      ? `Holding Eco until ${untilLabel}, then resuming Auto schedule`
      : `Holding Eco setpoint${Number.isFinite(Number(plan.forecastTargetC)) ? ` (${formatTemp(Number(plan.forecastTargetC), loc)})` : ""}`;
  } else if (fMode === "off") {
    modePrefix = untilLabel ? `Off until ${untilLabel} · ` : "Heating Off · ";
    savingsText = untilLabel
      ? `Heating paused until ${untilLabel}, then resuming Auto schedule`
      : "Heating paused (Frost Guard armed)";
  } else if (fMode === "holiday") {
    modePrefix = untilLabel ? `Holiday until ${untilLabel} · ` : "Holiday mode · ";
    savingsText = untilLabel
      ? `Holiday frost-guard until ${untilLabel}, then resuming Auto`
      : "Holding Holiday frost-guard setpoint";
  } else if (fMode === "away_forced") {
    modePrefix = "Forced Away · ";
    savingsText = "Holding Away setback until presence is returned to Auto";
  } else if (fMode === "open_window") {
    modePrefix = untilLabel ? `Window pause until ${untilLabel} · ` : "Window pause · ";
    savingsText = "Heating paused for open window, then resuming automatically";
  } else if (fMode === "boost") {
    modePrefix = untilLabel ? `Boost until ${untilLabel} · ` : "Boost active · ";
    savingsText = untilLabel ? `Warming until ${untilLabel}, then resuming schedule` : "Quick boost active";
  } else if (fMode === "manual_hold") {
    modePrefix = untilLabel ? `Manual hold until ${untilLabel} · ` : "Manual hold · ";
    savingsText = untilLabel ? `Holding manual target until ${untilLabel}` : "Manual hold active";
  } else if (savP >= 2) {
    savingsText = `${formatMinorRate(savP, loc, { decimals: 0, unit: "" })} (${savPct.toFixed(0)}%) cheaper vs. rules (forecast weather)`;
  } else if (savP <= -2) {
    savingsText = `+${formatMinorRate(Math.abs(savP), loc, { decimals: 0, unit: "" })} (+${Math.abs(savPct).toFixed(0)}%) vs. rules for tighter comfort`;
  }

  const touNote = (maxPrice - minPrice) >= 4
    ? ` · Shifting away from ${formatMinorRate(maxPrice, loc, { decimals: 0, unit: "" })} peak`
    : "";

  return {
    ready: true,
    headline: `${modePrefix}Next 24h: ${formatTempRange(minAir, maxAir, loc)} · Forecast ${costText}${touNote}`,
    minAirC: Number(minAir.toFixed(1)),
    maxAirC: Number(maxAir.toFixed(1)),
    projectedCostText: costText,
    savingsText,
  };
}

/**
 * Draw continuous Past 12h -> Now -> Next 24h canvas.
 */
export function renderPredictiveTimelineCanvas(
  canvas,
  { historyReadings = [], trajectory = [], nowMs = Date.now(), isDark = true, tz = "Europe/London", hoverTs = null, tempUnit = "C" } = {}
) {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);

  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const cssW = Math.max(280, Math.round(canvas.clientWidth || canvas.width || 460));
  const cssH = Math.max(180, Math.round(canvas.clientHeight || canvas.height || 215));
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const padL = PREDICTIVE_PAD.left;
  const padR = PREDICTIVE_PAD.right;
  const padT = PREDICTIVE_PAD.top;
  const padB = PREDICTIVE_PAD.bottom;
  const plotW = cssW - padL - padR;
  const plotH = cssH - padT - padB;

  const pastSpanMs = 12 * 3600000;
  const futureSpanMs = 24 * 3600000;
  const tMin = nowMs - pastSpanMs;
  const tMax = nowMs + futureSpanMs;
  const tSpan = tMax - tMin;

  const hist = (Array.isArray(historyReadings) ? historyReadings : [])
    .filter((r) => r && Number.isFinite(r.ts) && r.ts >= tMin && r.ts <= nowMs && Number.isFinite(r.indoor_c))
    .sort((a, b) => a.ts - b.ts);
  const traj = (Array.isArray(trajectory) ? trajectory : [])
    .filter((p) => p && Number.isFinite(p.ts) && p.ts >= nowMs - 15 * 60000 && p.ts <= tMax + 30 * 60000)
    .sort((a, b) => a.ts - b.ts);

  // Determine vertical temperature bounds across both past and predicted series (including 95% CI ribbon)
  // and snap [yMin, yMax] to exact integer multiples of yStep so gridline labels never drift via rounding.
  const temps = [];
  for (const r of hist) {
    temps.push(r.indoor_c);
    if (Number.isFinite(r.target_c)) temps.push(r.target_c);
  }
  for (const p of traj) {
    if (Number.isFinite(p.tAirC)) temps.push(p.tAirC);
    if (Number.isFinite(p.tEnvC)) temps.push(p.tEnvC);
    if (Number.isFinite(p.targetC)) temps.push(p.targetC);
    if (Number.isFinite(p.tAirLow95C)) temps.push(p.tAirLow95C);
    if (Number.isFinite(p.tAirHigh95C)) temps.push(p.tAirHigh95C);
  }
  const dataMin = temps.length ? Math.min(...temps.map(toDisp)) : (unit === "F" ? 59 : 15);
  const dataMax = temps.length ? Math.max(...temps.map(toDisp)) : (unit === "F" ? 73 : 23);
  const padMin = unit === "F"
    ? clamp(dataMin - 1.2, 38, 72)
    : clamp(dataMin - 0.6, 4, 22);
  const padMax = unit === "F"
    ? Math.max(padMin + 6, clamp(dataMax + 1.2, 60, 84))
    : Math.max(padMin + 3.5, clamp(dataMax + 0.6, 16, 28));
  const rawSpan = padMax - padMin;
  const yStep = rawSpan <= 5 ? 1 : rawSpan <= 11 ? 2 : rawSpan <= 16 ? 3 : rawSpan <= 22 ? 4 : 5;
  const yMin = Math.floor(padMin / yStep) * yStep;
  const yMax = Math.max(yMin + yStep * 3, Math.ceil(padMax / yStep) * yStep);

  const xOf = (ts) => padL + clamp((ts - tMin) / tSpan, 0, 1) * plotW;
  const yOf = (tempC) => padT + (1 - clamp((toDisp(tempC) - yMin) / (yMax - yMin), 0, 1)) * plotH;
  const yOfDisp = (dispVal) => padT + (1 - clamp((dispVal - yMin) / (yMax - yMin), 0, 1)) * plotH;
  const nowX = xOf(nowMs);

  const gridCol = isDark ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.09)";
  const textCol = isDark ? "rgba(226,232,240,0.78)" : "#334155";
  const futureBg = isDark ? "rgba(56,189,248,0.035)" : "rgba(3,105,161,0.045)";
  const pastAirCol = isDark ? "#ff7a3d" : "#c2410c";
  const forecastAirCol = isDark ? "#ffb347" : "#b45309";
  const fabricCol = isDark ? "#38bdf8" : "#0369a1";
  const nowCol = isDark ? "#38bdf8" : "#0369a1";
  const nowLineCol = isDark ? "rgba(56,189,248,0.75)" : "rgba(3,105,161,0.78)";
  const maxPastGapMs = 45 * 60 * 1000;

  // 1. Subtle future horizon backdrop
  ctx.fillStyle = futureBg;
  ctx.fillRect(nowX, padT, padL + plotW - nowX, plotH);

  // 2. Dual-coded ToU price peak bands (tint + diagonal hatch for color-blind accessibility)
  if (traj.length >= 2) {
    const prices = traj.map((p) => Number(p.unitPence || 0)).filter(Number.isFinite);
    const avgP = prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : 0;
    const peakThresh = avgP * 1.28;
    const cheapThresh = avgP * 0.82;
    for (let i = 0; i < traj.length; i++) {
      const p = traj[i];
      const x1 = xOf(p.ts);
      const x2 = i + 1 < traj.length ? xOf(traj[i + 1].ts) : Math.min(padL + plotW, x1 + plotW / 48);
      const bw = Math.max(1, x2 - x1);
      if (avgP > 1 && p.unitPence >= peakThresh) {
        ctx.fillStyle = isDark ? "rgba(248,113,113,0.14)" : "rgba(220,38,38,0.10)";
        ctx.fillRect(x1, padT, bw, plotH);
        // Accessible diagonal hatch line
        ctx.strokeStyle = isDark ? "rgba(248,113,113,0.28)" : "rgba(220,38,38,0.22)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1, padT + plotH);
        ctx.lineTo(x2, padT);
        ctx.stroke();
      } else if (avgP > 1 && p.unitPence <= cheapThresh) {
        ctx.fillStyle = isDark ? "rgba(52,211,153,0.10)" : "rgba(16,185,129,0.09)";
        ctx.fillRect(x1, padT, bw, plotH);
      }
    }
  }

  // 3. Horizontal grid lines + exact integer Y temperature labels
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const ySteps = Math.round((yMax - yMin) / yStep);
  for (let i = 0; i <= ySteps; i++) {
    const val = yMin + i * yStep;
    const y = yOfDisp(val);
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = textCol;
    ctx.fillText(`${val}°`, padL - 5, y);
  }

  // 4. Historical heating shading (gap-aware so outages don't paint solid bars) + planned eMPC modulation bars
  for (let i = 1; i < hist.length; i++) {
    const gap = hist[i].ts - hist[i - 1].ts;
    if (hist[i].heating_inferred && gap <= maxPastGapMs) {
      const x1 = xOf(hist[i - 1].ts);
      const x2 = xOf(hist[i].ts);
      ctx.fillStyle = isDark ? "rgba(255,107,53,0.18)" : "rgba(194,65,12,0.15)";
      ctx.fillRect(x1, padT + plotH - 18, Math.max(1, x2 - x1), 18);
    }
  }
  for (let i = 0; i < traj.length; i++) {
    const u = clamp(Number(traj[i].u || 0), 0, 1);
    if (u <= 0.04) continue;
    const x1 = xOf(traj[i].ts);
    const x2 = i + 1 < traj.length ? xOf(traj[i + 1].ts) : Math.min(padL + plotW, x1 + plotW / 48);
    const barH = Math.max(3, u * 22);
    ctx.fillStyle = isDark ? "rgba(255,138,76,0.34)" : "rgba(194,65,12,0.28)";
    ctx.fillRect(x1, padT + plotH - barH, Math.max(1, x2 - x1 - 0.5), barH);
  }

  // 5. Predicted 95% EKF confidence ribbon around tAirC (uses propagated EKF covariance P when present)
  if (traj.length >= 2) {
    ctx.beginPath();
    for (let i = 0; i < traj.length; i++) {
      const hi = Number.isFinite(traj[i].tAirHigh95C)
        ? traj[i].tAirHigh95C
        : traj[i].tAirC + (0.25 + (i / Math.max(1, traj.length - 1)) * 0.45);
      const x = xOf(traj[i].ts);
      const y = yOf(hi);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = traj.length - 1; i >= 0; i--) {
      const lo = Number.isFinite(traj[i].tAirLow95C)
        ? traj[i].tAirLow95C
        : traj[i].tAirC - (0.25 + (i / Math.max(1, traj.length - 1)) * 0.45);
      const x = xOf(traj[i].ts);
      const y = yOf(lo);
      ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = isDark ? "rgba(255,159,67,0.16)" : "rgba(180,83,9,0.14)";
    ctx.fill();
  }

  // 6. Target setpoint step-line (past gap-aware + future)
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = isDark ? "rgba(255,255,255,0.48)" : "rgba(15,23,42,0.52)";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  let prevTargetTs = null;
  for (const r of hist) {
    if (!Number.isFinite(r.target_c)) continue;
    const x = xOf(r.ts);
    const y = yOf(r.target_c);
    if (prevTargetTs == null || r.ts - prevTargetTs > maxPastGapMs) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    prevTargetTs = r.ts;
  }
  for (const p of traj) {
    if (!Number.isFinite(p.targetC)) continue;
    const x = xOf(p.ts);
    const y = yOf(p.targetC);
    if (prevTargetTs == null || p.ts - prevTargetTs > maxPastGapMs) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    prevTargetTs = p.ts;
  }
  ctx.stroke();
  ctx.restore();

  // 7. Latent building wall/fabric curve (T_env) in future horizon
  if (traj.length >= 2) {
    ctx.save();
    ctx.setLineDash([6, 3]);
    ctx.strokeStyle = fabricCol;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    traj.forEach((p, i) => {
      const x = xOf(p.ts);
      const y = yOf(p.tEnvC);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  }

  // 8. Historical indoor air temperature (gap-aware segments so telemetry outages break cleanly)
  if (hist.length >= 1) {
    const pastSegments = [];
    let curSeg = [];
    let prevTs = null;
    for (const r of hist) {
      if (prevTs != null && r.ts - prevTs > maxPastGapMs && curSeg.length > 0) {
        pastSegments.push(curSeg);
        curSeg = [];
      }
      curSeg.push(r);
      prevTs = r.ts;
    }
    if (curSeg.length > 0) pastSegments.push(curSeg);

    ctx.strokeStyle = pastAirCol;
    ctx.fillStyle = pastAirCol;
    ctx.lineWidth = 2.2;
    for (const seg of pastSegments) {
      if (seg.length === 1) {
        ctx.fillRect(xOf(seg[0].ts) - 2, yOf(seg[0].indoor_c) - 2, 4, 4);
      } else {
        ctx.beginPath();
        seg.forEach((r, i) => {
          const x = xOf(r.ts);
          const y = yOf(r.indoor_c);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      }
    }
  }

  // 9. Predicted indoor air temperature (high-contrast amber-ochre in light, warm gold in dark)
  if (traj.length >= 2) {
    ctx.strokeStyle = forecastAirCol;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    const lastHist = hist.length > 0 ? hist[hist.length - 1] : null;
    const bridgeHist = Boolean(lastHist && Math.abs(traj[0].ts - lastHist.ts) <= maxPastGapMs);
    if (bridgeHist) {
      ctx.moveTo(xOf(lastHist.ts), yOf(lastHist.indoor_c));
    }
    traj.forEach((p, i) => {
      const x = xOf(p.ts);
      const y = yOf(p.tAirC);
      if (i === 0 && !bridgeHist) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  // 10. "NOW" vertical divider + pill tag
  ctx.save();
  ctx.strokeStyle = nowLineCol;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(nowX, padT - 4);
  ctx.lineTo(nowX, padT + plotH);
  ctx.stroke();
  ctx.fillStyle = nowCol;
  ctx.font = "bold 9.5px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("NOW", nowX, padT - 10);
  ctx.restore();

  // 10b. Interactive scrub crosshair & highlight dots (only when hovering/scrubbing)
  if (Number.isFinite(hoverTs)) {
    const hx = xOf(hoverTs);
    ctx.save();
    ctx.strokeStyle = isDark ? "rgba(255,255,255,0.45)" : "rgba(15,23,42,0.40)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, padT);
    ctx.lineTo(hx, padT + plotH);
    ctx.stroke();

    if (typeof ctx.arc === "function") {
      const drawDot = (yVal, color) => {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(hx, yVal, 4, 0, Math.PI * 2);
        ctx.fill();
      };
      if (hoverTs <= nowMs && hist.length > 0) {
        const hp = findNearestByTs(hist, hoverTs);
        if (hp && Number.isFinite(hp.indoor_c)) drawDot(yOf(hp.indoor_c), pastAirCol);
      } else if (traj.length > 0) {
        const tp = findNearestByTs(traj, hoverTs);
        if (tp && Number.isFinite(tp.tAirC)) drawDot(yOf(tp.tAirC), forecastAirCol);
        if (tp && Number.isFinite(tp.tEnvC)) drawDot(yOf(tp.tEnvC), fabricCol);
      }
    }
    ctx.restore();
  }

  // 11. X-axis time ticks (adaptive density on narrow <=375px phones so outer labels never crowd)
  ctx.fillStyle = textCol;
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  ctx.textBaseline = "top";
  const tickOffsets = plotW < 340 ? [-12, 0, 12, 24] : [-12, -6, 0, 6, 12, 18, 24];
  for (const hOff of tickOffsets) {
    const ts = nowMs + hOff * 3600000;
    const x = xOf(ts);
    const lbl = hOff === 0 ? "Now" : fmtHour(ts, tz);
    if (hOff === -12) {
      ctx.textAlign = "left";
      ctx.fillText(lbl, padL, padT + plotH + 7);
    } else if (hOff === 24) {
      ctx.textAlign = "right";
      ctx.fillText(lbl, padL + plotW, padT + plotH + 7);
    } else {
      ctx.textAlign = "center";
      ctx.fillText(lbl, x, padT + plotH + 7);
    }
  }

  ctx.restore();
  return { width: cssW, height: cssH, yMin, yMax, yStep, histCount: hist.length, trajCount: traj.length };
}
