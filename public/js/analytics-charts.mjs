/**
 * Unbound Heat — Zero-Dependency Analytics Canvas & HTML Renderers
 *
 * Pure, WCAG 2.1 AA dark/light renderers for:
 *  1. Direct Boiler Operation Timeline (Flow vs Target vs 54°C condensing + Mod % + DHW)
 *  2. 30-Day System Pressure Trend Sparkline (bar)
 *  3. 14d/30d Stacked Daily Energy & Cost Bar Chart + Outdoor Temp overlay (hybrid DCC-lag aware)
 *  4. 24-Hour Diurnal Electricity & Internal Heat Gains Profile (ToU band color + hatch)
 *  5. Home Energy Signature Scatter Plot (Daily Space Heat kWh vs Outdoor °C + HTC slope)
 *  6. eMPC Counterfactual Cumulative Savings & Comfort RMSE Scorecard
 *  7. HTML builders: Schedule Learned Occupancy Ribbon, Tariff Replay Bars, 3-Regime & Savings Breakdown
 */

import { formatHomeTime } from "./time.mjs";
import { parseMin } from "./timeline.mjs";
import {
  resolveLocale,
  formatCurrency,
  formatMinorRate,
  formatTemp,
  formatDeltaTemp,
  cToDisplay,
  normalizeTempUnit,
} from "./units.mjs";

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function setupCanvas(canvas, defaultW = 460, defaultH = 210) {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const dpr = Math.min(3, Math.max(1, (typeof window !== "undefined" && Number(window.devicePixelRatio)) || 1));
  const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : null;
  const measuredW = rect && rect.width > 10 ? rect.width : (canvas.clientWidth > 10 ? canvas.clientWidth : defaultW);
  const cssW = Math.max(260, Math.min(2000, Math.round(measuredW)));
  // NEVER read canvas.getAttribute("height") or canvas.height here: setting canvas.height = cssH * dpr
  // mutates the HTML height attribute, which would exponentially multiply height by dpr on every redraw!
  const cssH = Math.max(84, Math.min(400, Math.round(defaultH)));
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);
  return { ctx, w: cssW, h: cssH };
}

function drawEmptyCanvasMessage(ctx, w, h, text, isLight) {
  ctx.fillStyle = isLight ? "#334155" : "#a3b2c9";
  ctx.font = "12.5px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, h / 2);
  ctx.textAlign = "start";
  ctx.textBaseline = "alphabetic";
}

function formatShortDate(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = Number(parts[1]) - 1;
  return `${Number(parts[2])} ${months[m] || parts[1]}`;
}

function drawHatchRect(ctx, x, y, w, h, strokeColor, step = 6) {
  if (w < 2 || h < 2 || w > 4000 || h > 1000) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let d = -h; d < w + h; d += step) {
    ctx.moveTo(x + d, y + h);
    ctx.lineTo(x + d + h, y);
  }
  ctx.stroke();
  ctx.restore();
}

// ============================================================================
// 1. Direct Boiler Operation Timeline
// ============================================================================

export const BOILER_CHART_PAD = { left: 38, right: 34, top: 18, bottom: 24 };

export function findNearestBoilerIndex(rows, targetTs) {
  if (!Array.isArray(rows) || rows.length === 0) return -1;
  if (rows.length === 1) return 0;
  let lo = 0;
  let hi = rows.length - 1;
  if (targetTs <= rows[0].ts) return 0;
  if (targetTs >= rows[hi].ts) return hi;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = rows[mid].ts;
    if (t === targetTs) return mid;
    if (t < targetTs) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.abs(targetTs - rows[hi].ts) <= Math.abs(rows[lo].ts - targetTs) ? hi : lo;
}

export function formatBoilerTooltip(row, tz = "Europe/London", locale = null) {
  if (!row) return null;
  const loc = resolveLocale(locale);
  const timeStr = formatHomeTime(row.ts, tz);
  const modeStr = row.dhwActive ? "Hot Water (DHW)" : (row.modPct > 0 ? "Space Heating" : (row.heatingActive ? "Pump Purge" : "Standby"));
  const l1 = [];
  if (row.flowC != null) l1.push(`Flow ${formatTemp(row.flowC, loc)}`);
  if (row.selFlowC != null) l1.push(`Target ${formatTemp(row.selFlowC, loc, { decimals: 0 })}`);
  if (row.estReturnC != null) l1.push(`Ret ~${formatTemp(row.estReturnC, loc)}`);
  const l2 = [`Mod ${Math.round(Number(row.modPct || 0))}%`];
  if (row.pumpModPct != null) l2.push(`Pump ${Math.round(Number(row.pumpModPct))}%`);
  if (row.exhaustC != null) l2.push(`Flue ${formatTemp(row.exhaustC, loc)}`);
  return { title: `${timeStr} · ${modeStr}`, line1: l1.join(" · "), line2: l2.join(" · ") };
}

export function renderBoilerTimelineCanvas(canvas, rows = [], { isLight = false, tz = "Europe/London", hoverIdx = -1, tempUnit = "C" } = {}) {
  const setup = setupCanvas(canvas, 460, 205);
  if (!setup) return null;
  const { ctx, w, h } = setup;
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);

  if (!Array.isArray(rows) || rows.length === 0) {
    drawEmptyCanvasMessage(ctx, w, h, "No direct boiler telemetry logged for this period", isLight);
    ctx.restore();
    return { count: 0 };
  }

  const pad = BOILER_CHART_PAD;
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  let minT = Infinity;
  let maxT = -Infinity;
  for (const r of rows) {
    if (r.flowC != null) { const v = toDisp(r.flowC); minT = Math.min(minT, v); maxT = Math.max(maxT, v); }
    if (r.selFlowC != null) { const v = toDisp(r.selFlowC); minT = Math.min(minT, v); maxT = Math.max(maxT, v); }
    if (r.estReturnC != null) { const v = toDisp(r.estReturnC); minT = Math.min(minT, v); maxT = Math.max(maxT, v); }
  }
  const yMin = unit === "F"
    ? (Number.isFinite(minT) ? Math.max(55, Math.floor((minT - 5) / 10) * 10) : 70)
    : (Number.isFinite(minT) ? Math.max(15, Math.floor((minT - 4) / 5) * 5) : 20);
  const yMax = unit === "F"
    ? (Number.isFinite(maxT) ? Math.min(185, Math.max(140, Math.ceil((maxT + 5) / 10) * 10)) : 160)
    : (Number.isFinite(maxT) ? Math.min(85, Math.max(60, Math.ceil((maxT + 4) / 5) * 5)) : 70);
  const spanY = Math.max(10, yMax - yMin);

  const ts0 = rows[0].ts;
  const ts1 = Math.max(rows[rows.length - 1].ts, ts0 + 60000);
  const spanTs = ts1 - ts0;
  const maxGapMs = Math.max(15 * 60000, Math.min(2 * 3600000, spanTs / 30));

  const xOf = (ts) => pad.left + ((ts - ts0) / spanTs) * plotW;
  const yOf = (tempC) => pad.top + (1 - clamp((toDisp(tempC) - yMin) / spanY, 0, 1)) * plotH;

  const gridCol = isLight ? "rgba(15,23,42,0.09)" : "rgba(255,255,255,0.07)";
  const labelCol = isLight ? "#334155" : "#a3b2c9";
  const flowCol = isLight ? "#c2410c" : "#ff7a45";
  const selCol = isLight ? "#475569" : "#cbd5e1";
  const condCol = isLight ? "#047857" : "#34d399";
  const modFill = isLight ? "rgba(194,65,12,0.22)" : "rgba(255,122,69,0.28)";
  const dhwFill = isLight ? "rgba(3,105,161,0.34)" : "rgba(56,189,248,0.42)";

  // Grid + left temp axis + right mod % axis
  ctx.font = "10.5px system-ui, -apple-system, sans-serif";
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = pad.top + (1 - frac) * plotH;
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = labelCol;
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(yMin + frac * spanY)}°`, pad.left - 5, y + 3);
    ctx.textAlign = "left";
    ctx.fillText(`${Math.round(frac * 100)}%`, w - pad.right + 4, y + 3);
  }

  // Condensing 54°C (129°F) reference line
  const condRefDisp = toDisp(54);
  if (condRefDisp >= yMin && condRefDisp <= yMax) {
    const y54 = yOf(54);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = condCol;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(pad.left, y54);
    ctx.lineTo(w - pad.right, y54);
    ctx.stroke();
    ctx.fillStyle = condCol;
    ctx.font = "bold 9.5px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(condRefDisp)}° Condensing`, w - pad.right - 4, y54 - 4);
    ctx.restore();
  }

  // Modulation % bars (bottom) + DHW spikes (top highlight bar)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const x1 = xOf(r.ts);
    const nextTs = i + 1 < rows.length ? Math.min(rows[i + 1].ts, r.ts + maxGapMs) : Math.min(ts1, r.ts + spanTs / Math.max(10, rows.length));
    const bw = Math.max(1.8, xOf(nextTs) - x1);
    if (r.modPct > 0) {
      const barH = (clamp(r.modPct, 0, 100) / 100) * (plotH * 0.48);
      ctx.fillStyle = r.dhwActive ? dhwFill : modFill;
      ctx.fillRect(x1, pad.top + plotH - barH, bw, barH);
    }
    if (r.dhwActive) {
      ctx.fillStyle = dhwFill;
      ctx.fillRect(x1, pad.top, bw, 5);
    }
  }

  // Gap-aware series helper
  const drawLine = (key, color, { dashed = false, lineWidth = 2 } = {}) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    if (dashed) ctx.setLineDash([4, 4]);
    let drawing = false;
    let prevTs = null;
    ctx.beginPath();
    for (const r of rows) {
      if (r[key] == null) { drawing = false; continue; }
      const x = xOf(r.ts);
      const y = yOf(r[key]);
      if (!drawing || (prevTs != null && (r.ts - prevTs) > maxGapMs)) {
        ctx.moveTo(x, y);
        drawing = true;
      } else {
        ctx.lineTo(x, y);
      }
      prevTs = r.ts;
    }
    ctx.stroke();
    ctx.restore();
  };

  drawLine("selFlowC", selCol, { dashed: true, lineWidth: 1.5 });
  drawLine("flowC", flowCol, { lineWidth: 2.2 });

  // Hover crosshair + highlight dot
  if (hoverIdx >= 0 && rows[hoverIdx]) {
    const hr = rows[hoverIdx];
    const hx = xOf(hr.ts);
    ctx.save();
    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.38)" : "rgba(255,255,255,0.40)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, pad.top);
    ctx.lineTo(hx, pad.top + plotH);
    ctx.stroke();
    if (typeof ctx.arc === "function" && hr.flowC != null) {
      ctx.fillStyle = flowCol;
      ctx.beginPath();
      ctx.arc(hx, yOf(hr.flowC), 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // X-axis time labels
  ctx.fillStyle = labelCol;
  ctx.font = "10.5px system-ui, -apple-system, sans-serif";
  [ts0, (ts0 + ts1) / 2, ts1].forEach((ts, idx) => {
    ctx.textAlign = idx === 0 ? "left" : idx === 1 ? "center" : "right";
    const x = idx === 0 ? pad.left : idx === 1 ? pad.left + plotW / 2 : w - pad.right;
    ctx.fillText(formatHomeTime(ts, tz), x, h - 6);
  });

  ctx.restore();
  return { count: rows.length, yMin, yMax };
}

// ============================================================================
// 2. 30-Day Boiler System Pressure Sparkline
// ============================================================================

export const PRESSURE_CHART_PAD = { left: 36, right: 12, top: 12, bottom: 20 };

export function formatPressureTooltip(pt) {
  if (!pt) return null;
  return {
    title: formatShortDate(pt.dateStr),
    line1: `Avg ${Number(pt.avgBar).toFixed(2)} bar`,
    line2: `Range ${Number(pt.minBar).toFixed(2)}–${Number(pt.maxBar).toFixed(2)} bar`,
  };
}

export function renderPressureSparklineCanvas(canvas, points = [], { isLight = false, hoverIdx = -1 } = {}) {
  const setup = setupCanvas(canvas, 460, 100);
  if (!setup) return null;
  const { ctx, w, h } = setup;

  if (!Array.isArray(points) || points.length === 0) {
    drawEmptyCanvasMessage(ctx, w, h, "Collecting 30-day boiler pressure readings…", isLight);
    ctx.restore();
    return { count: 0 };
  }

  const pad = PRESSURE_CHART_PAD;
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  const vals = points.map((p) => Number(p.avgBar)).filter(Number.isFinite);
  const yMin = Math.min(0.6, Math.floor((Math.min(...vals) - 0.2) * 5) / 5);
  const yMax = Math.max(2.2, Math.ceil((Math.max(...vals) + 0.2) * 5) / 5);
  const spanY = Math.max(0.6, yMax - yMin);

  const xOf = (idx) => pad.left + (points.length === 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW);
  const yOf = (bar) => pad.top + (1 - clamp((bar - yMin) / spanY, 0, 1)) * plotH;

  const labelCol = isLight ? "#334155" : "#a3b2c9";
  const lineCol = isLight ? "#0369a1" : "#38bdf8";
  const safeBand = isLight ? "rgba(4,120,87,0.10)" : "rgba(52,211,153,0.10)";
  const warnCol = isLight ? "#b91c1c" : "#fb7185";

  // Safe 1.0–2.0 bar green band
  const y20 = yOf(Math.min(yMax, 2.0));
  const y10 = yOf(Math.max(yMin, 1.0));
  ctx.fillStyle = safeBand;
  ctx.fillRect(pad.left, y20, plotW, Math.max(0, y10 - y20));

  // Low 0.8 bar dashed line
  if (0.8 >= yMin && 0.8 <= yMax) {
    const y08 = yOf(0.8);
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = warnCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y08);
    ctx.lineTo(w - pad.right, y08);
    ctx.stroke();
    ctx.restore();
  }

  // Left axis ticks
  ctx.fillStyle = labelCol;
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "right";
  for (const tick of [yMin, 1.0, 2.0, yMax]) {
    if (tick < yMin || tick > yMax) continue;
    ctx.fillText(tick.toFixed(1), pad.left - 5, yOf(tick) + 3);
  }

  // Pressure curve
  ctx.strokeStyle = lineCol;
  ctx.lineWidth = 2;
  ctx.beginPath();
  points.forEach((p, idx) => {
    const x = xOf(idx);
    const y = yOf(p.avgBar);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  if (typeof ctx.arc === "function" && points.length === 1) {
    const px = xOf(0);
    const py = yOf(points[0].avgBar);
    ctx.fillStyle = lineCol;
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = labelCol;
    ctx.textAlign = "center";
    ctx.fillText(`${points[0].avgBar.toFixed(2)} bar (Day 1)`, px, Math.max(pad.top + 11, py - 8));
  }

  // Hover highlight
  if (hoverIdx >= 0 && points[hoverIdx]) {
    const hx = xOf(hoverIdx);
    const hy = yOf(points[hoverIdx].avgBar);
    ctx.save();
    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.35)" : "rgba(255,255,255,0.38)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, pad.top);
    ctx.lineTo(hx, pad.top + plotH);
    ctx.stroke();
    if (typeof ctx.arc === "function") {
      ctx.fillStyle = lineCol;
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // X-axis endpoints
  ctx.fillStyle = labelCol;
  ctx.textAlign = "left";
  ctx.fillText(formatShortDate(points[0].dateStr), pad.left, h - 5);
  if (points.length > 1) {
    ctx.textAlign = "right";
    ctx.fillText(formatShortDate(points[points.length - 1].dateStr), w - pad.right, h - 5);
  }

  ctx.restore();
  return { count: points.length };
}

// ============================================================================
// 3. 14d / 30d Stacked Daily Energy & Cost Bar Chart + Outdoor Temp Overlay
// ============================================================================

export const DAILY_ENERGY_PAD = { left: 42, right: 34, top: 16, bottom: 24 };

export function findDailyBarIndex(days, relX) {
  if (!Array.isArray(days) || days.length === 0) return -1;
  return clamp(Math.floor(Number(relX) * days.length), 0, days.length - 1);
}

export function formatDailyEnergyTooltip(day, { metric = "cost", currency = null, locale = null } = {}) {
  if (!day) return null;
  const loc = resolveLocale(locale || currency);
  const tag = day.source === "metered"
    ? "Smart Meter"
    : (day.source === "boiler_live" ? "Live Boiler (awaiting meter)" : (day.source === "estimated" ? "Estimated (awaiting meter)" : "No data"));
  const costStr = formatCurrency(Number(day.totalCostGbp || 0), loc);
  const totStr = metric === "cost"
    ? `${costStr} (${Number(day.totalGasKwh || 0).toFixed(1)} kWh)`
    : `${Number(day.totalGasKwh || 0).toFixed(1)} kWh (${costStr})`;
  const parts = [`Space ${Number(day.spaceKwh || 0).toFixed(1)}`];
  if (Number(day.dhwKwh || 0) > 0.05) parts.push(`HW ${Number(day.dhwKwh).toFixed(1)}`);
  if (Number(day.hobKwh || 0) > 0.05) parts.push(`Hob ${Number(day.hobKwh).toFixed(1)}`);
  if (day.avgOutdoorC != null) parts.push(`Out ${formatTemp(day.avgOutdoorC, loc)}`);
  return {
    title: `${formatShortDate(day.dateStr)} · ${tag}`,
    line1: totStr,
    line2: parts.join(" · "),
  };
}

export function renderDailyEnergyChartCanvas(canvas, days = [], { metric = "cost", currency = null, locale = null, isLight = false, hoverIdx = -1, tempUnit = null } = {}) {
  const setup = setupCanvas(canvas, 460, 215);
  if (!setup) return null;
  const { ctx, w, h } = setup;
  const loc = resolveLocale(locale || currency);
  const unit = normalizeTempUnit(tempUnit || loc.tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);

  const list = Array.isArray(days) ? days : [];
  if (list.length === 0 || list.every((d) => d.source === "empty")) {
    drawEmptyCanvasMessage(ctx, w, h, "No daily energy history recorded yet", isLight);
    ctx.restore();
    return { count: 0 };
  }

  const pad = DAILY_ENERGY_PAD;
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  const valOf = (d) => (metric === "cost" ? Number(d.totalCostGbp || 0) : Number(d.totalGasKwh || 0));
  const rawMax = Math.max(metric === "cost" ? 1 : 5, ...list.map(valOf));
  const yMax = metric === "cost" ? Math.ceil(rawMax * 2) / 2 : Math.ceil(rawMax / 5) * 5;

  const outs = list.map((d) => d.avgOutdoorC).filter((v) => v != null && Number.isFinite(v)).map(toDisp);
  const outMin = outs.length ? Math.floor(Math.min(...outs) - 2) : (unit === "F" ? 32 : 0);
  const outMax = outs.length ? Math.ceil(Math.max(...outs) + 2) : (unit === "F" ? 68 : 20);
  const outSpan = Math.max(4, outMax - outMin);

  const slotW = plotW / list.length;
  const barW = Math.max(4, slotW * 0.72);
  const yOf = (v) => pad.top + (1 - clamp(v / Math.max(0.1, yMax), 0, 1)) * plotH;
  const yOfOut = (tC) => pad.top + (1 - clamp((toDisp(tC) - outMin) / outSpan, 0, 1)) * plotH;

  const gridCol = isLight ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.07)";
  const labelCol = isLight ? "#334155" : "#a3b2c9";
  const spaceCol = isLight ? "#c2410c" : "#ff7a45";
  const dhwCol = isLight ? "#0369a1" : "#38bdf8";
  const hobCol = isLight ? "#9a3412" : "#fbbf24";
  const outCol = isLight ? "#047857" : "#34d399";

  // Horizontal grid + Y axes
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = pad.top + (1 - frac) * plotH;
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = labelCol;
    ctx.textAlign = "right";
    const lv = frac * yMax;
    ctx.fillText(metric === "cost" ? formatCurrency(lv, loc, { decimals: 1 }) : `${Math.round(lv)}`, pad.left - 5, y + 3);
    if (outs.length) {
      ctx.fillStyle = outCol;
      ctx.textAlign = "left";
      ctx.fillText(`${Math.round(outMin + frac * outSpan)}°`, w - pad.right + 4, y + 3);
    }
  }

  // Stacked bars
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    const cx = pad.left + (i + 0.5) * slotW;
    const bx = cx - barW / 2;
    const totKwh = Math.max(0.001, Number(d.totalGasKwh || 0));
    const totalVal = valOf(d);
    const unsettled = d.source === "boiler_live" || d.source === "estimated";

    if (i === hoverIdx) {
      ctx.fillStyle = isLight ? "rgba(15,23,42,0.06)" : "rgba(255,255,255,0.06)";
      ctx.fillRect(pad.left + i * slotW, pad.top, slotW, plotH);
    }

    if (totalVal > 0.005) {
      const segs = [
        { kwh: Number(d.spaceKwh || 0), col: spaceCol, hatch: false },
        { kwh: Number(d.dhwKwh || 0), col: dhwCol, hatch: true },
        { kwh: Number(d.hobKwh || 0), col: hobCol, hatch: false },
      ];
      let curBottom = pad.top + plotH;
      const topY = yOf(totalVal);
      for (const seg of segs) {
        if (seg.kwh <= 0) continue;
        const sh = ((seg.kwh / totKwh) * (pad.top + plotH - topY));
        const sy = curBottom - sh;
        ctx.save();
        ctx.globalAlpha = unsettled ? 0.62 : 0.92;
        ctx.fillStyle = seg.col;
        ctx.fillRect(bx, sy, barW, sh);
        if (seg.hatch) {
          drawHatchRect(ctx, bx, sy, barW, sh, isLight ? "rgba(255,255,255,0.45)" : "rgba(9,12,18,0.45)", 5);
        }
        ctx.restore();
        curBottom = sy;
      }
      if (unsettled) {
        ctx.save();
        ctx.setLineDash([3, 2]);
        ctx.strokeStyle = isLight ? "#0f172a" : "#f4f7fc";
        ctx.lineWidth = 1.25;
        ctx.strokeRect(bx + 0.5, topY + 0.5, barW - 1, Math.max(1, pad.top + plotH - topY - 1));
        ctx.restore();
      }
    }
  }

  // Outdoor temperature line overlay
  if (outs.length >= 2) {
    ctx.save();
    ctx.strokeStyle = outCol;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < list.length; i++) {
      if (list[i].avgOutdoorC == null) { started = false; continue; }
      const x = pad.left + (i + 0.5) * slotW;
      const y = yOfOut(list[i].avgOutdoorC);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
    if (typeof ctx.arc === "function" && hoverIdx >= 0 && list[hoverIdx]?.avgOutdoorC != null) {
      ctx.fillStyle = outCol;
      ctx.beginPath();
      ctx.arc(pad.left + (hoverIdx + 0.5) * slotW, yOfOut(list[hoverIdx].avgOutdoorC), 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // X-axis date ticks (start, middle, end)
  ctx.fillStyle = labelCol;
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  const idxs = [0, Math.floor((list.length - 1) / 2), list.length - 1];
  idxs.forEach((idx, pos) => {
    ctx.textAlign = pos === 0 ? "left" : pos === 1 ? "center" : "right";
    const x = pos === 0 ? pad.left : pos === 1 ? pad.left + plotW / 2 : w - pad.right;
    ctx.fillText(formatShortDate(list[idx].dateStr), x, h - 6);
  });

  ctx.restore();
  return { count: list.length, yMax };
}

// ============================================================================
// 4. 24-Hour Diurnal Electricity & Internal Heat Gains Chart
// ============================================================================

export const DIURNAL_PAD = { left: 38, right: 12, top: 14, bottom: 22 };

export function formatDiurnalElecTooltip(slot) {
  if (!slot) return null;
  const hh = String(slot.hour).padStart(2, "0");
  const bandLabels = { green: "Green Off-Peak", amber: "Amber Standard", red: "Red Peak", standard: "Standard" };
  const kw = Number(slot.kw || 0);
  const heatKw = slot.heatGainKw != null && Number.isFinite(Number(slot.heatGainKw))
    ? Number(slot.heatGainKw)
    : kw * 0.85;
  return {
    title: `${hh}:00–${hh}:59 · ${bandLabels[slot.band] || "Standard"}`,
    line1: `${kw.toFixed(2)} kW elec (${Math.round(kw * 1000)} W)`,
    line2: `~${heatKw.toFixed(2)} kW internal heat gain (85%)`,
  };
}

export function renderDiurnalElecCanvas(canvas, diurnal, { isLight = false, hoverIdx = -1 } = {}) {
  const setup = setupCanvas(canvas, 460, 155);
  if (!setup) return null;
  const { ctx, w, h } = setup;

  const slots = Array.isArray(diurnal?.slots) ? diurnal.slots : [];
  if (!diurnal?.available || slots.length !== 24) {
    drawEmptyCanvasMessage(ctx, w, h, "Connect smart meter to learn 24h electricity & internal gain profile", isLight);
    ctx.restore();
    return { count: 0 };
  }

  const pad = DIURNAL_PAD;
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  const maxKw = Math.max(0.4, ...slots.map((slot) => Number(slot.kw || 0)));
  const yMax = Math.ceil(maxKw * 4) / 4;
  const slotW = plotW / 24;
  const barW = Math.max(4, slotW * 0.72);
  const yOf = (v) => pad.top + (1 - clamp(v / yMax, 0, 1)) * plotH;

  const gridCol = isLight ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.07)";
  const labelCol = isLight ? "#334155" : "#a3b2c9";
  const bandCol = {
    green: isLight ? "#047857" : "#34d399",
    amber: isLight ? "#9a3412" : "#ffb866",
    red: isLight ? "#b91c1c" : "#fb7185",
    standard: isLight ? "#0369a1" : "#38bdf8",
  };

  ctx.font = "10px system-ui, -apple-system, sans-serif";
  for (let i = 0; i <= 2; i++) {
    const frac = i / 2;
    const y = pad.top + (1 - frac) * plotH;
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();
    ctx.fillStyle = labelCol;
    ctx.textAlign = "right";
    ctx.fillText(`${(frac * yMax).toFixed(1)}`, pad.left - 5, y + 3);
  }

  for (let i = 0; i < 24; i++) {
    const slot = slots[i];
    const x = pad.left + i * slotW + (slotW - barW) / 2;
    const topY = yOf(slot.kw);
    const bh = Math.max(1, pad.top + plotH - topY);
    if (i === hoverIdx) {
      ctx.fillStyle = isLight ? "rgba(15,23,42,0.07)" : "rgba(255,255,255,0.08)";
      ctx.fillRect(pad.left + i * slotW, pad.top, slotW, plotH);
    }
    ctx.fillStyle = bandCol[slot.band] || bandCol.standard;
    ctx.fillRect(x, topY, barW, bh);
    if (slot.band === "red" || slot.band === "amber") {
      drawHatchRect(ctx, x, topY, barW, bh, isLight ? "rgba(255,255,255,0.42)" : "rgba(9,12,18,0.42)", 5);
    }
  }

  ctx.fillStyle = labelCol;
  for (const hr of [0, 6, 12, 18, 23]) {
    ctx.textAlign = hr === 0 ? "left" : hr === 23 ? "right" : "center";
    const x = hr === 0 ? pad.left : hr === 23 ? w - pad.right : pad.left + (hr + 0.5) * slotW;
    ctx.fillText(`${String(hr).padStart(2, "0")}:00`, x, h - 5);
  }

  ctx.restore();
  return { count: 24, yMax };
}

// ============================================================================
// 5. Home Energy Signature Scatter Plot (Thermal Lab)
// ============================================================================

export const SIGNATURE_PAD = { left: 40, right: 14, top: 16, bottom: 26 };

function computeSignatureAxisBounds(points, balancePointC = null, tempUnit = "C") {
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);
  const xs = points.map((p) => toDisp(p.avgOutdoorC));
  const ys = points.map((p) => p.spaceKwh);
  const balC = Number.isFinite(Number(balancePointC)) && Number(balancePointC) > 0 ? Number(balancePointC) : 18;
  const balDisp = toDisp(balC);
  return {
    xMin: Math.floor(Math.min(...xs) - 1),
    xMax: Math.ceil(Math.max(...xs, balDisp) + 1),
    yMax: Math.max(5, Math.ceil(Math.max(...ys) / 5) * 5),
  };
}

export function findNearestSignatureIndex(points, clientX, clientY, rect, { balancePointC = null, tempUnit = "C" } = {}) {
  if (!Array.isArray(points) || points.length === 0 || !rect || rect.width <= 0) return -1;
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);
  const pad = SIGNATURE_PAD;
  const plotW = Math.max(60, rect.width - pad.left - pad.right);
  const plotH = Math.max(60, rect.height - pad.top - pad.bottom);
  const { xMin, xMax, yMax } = computeSignatureAxisBounds(points, balancePointC, unit);

  const px = clientX - rect.left;
  const py = clientY - rect.top;
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < points.length; i++) {
    const x = pad.left + ((toDisp(points[i].avgOutdoorC) - xMin) / Math.max(1, xMax - xMin)) * plotW;
    const y = pad.top + (1 - points[i].spaceKwh / Math.max(1, yMax)) * plotH;
    const d = Math.hypot(px - x, py - y);
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return bestDist <= 38 ? best : -1;
}

export function formatEnergySignatureTooltip(pt, locale = null) {
  if (!pt) return null;
  const loc = resolveLocale(locale);
  return {
    title: `${formatShortDate(pt.dateStr)}${pt.outlier ? " · Outlier" : ""}`,
    line1: `${Number(pt.spaceKwh).toFixed(1)} kWh space heat`,
    line2: `Outdoor avg ${formatTemp(pt.avgOutdoorC, loc)}${pt.windKmh != null ? ` · Wind ${Number(pt.windKmh).toFixed(0)} km/h` : ""}`,
  };
}

export function renderEnergySignatureCanvas(canvas, sig, { isLight = false, hoverIdx = -1, tempUnit = "C" } = {}) {
  const setup = setupCanvas(canvas, 440, 200);
  if (!setup) return null;
  const { ctx, w, h } = setup;
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);

  const pts = Array.isArray(sig?.points) ? sig.points : [];
  if (pts.length < 3) {
    drawEmptyCanvasMessage(ctx, w, h, "Need at least 3 heating days across varied weather for Energy Signature", isLight);
    ctx.restore();
    return { count: pts.length };
  }

  const pad = SIGNATURE_PAD;
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  const { xMin, xMax, yMax } = computeSignatureAxisBounds(pts, sig?.balancePointC, unit);

  const xOfDisp = (tDisp) => pad.left + clamp((tDisp - xMin) / Math.max(1, xMax - xMin), 0, 1) * plotW;
  const xOf = (tC) => xOfDisp(toDisp(tC));
  const yOf = (kwh) => pad.top + (1 - clamp(kwh / Math.max(1, yMax), 0, 1)) * plotH;

  const gridCol = isLight ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.07)";
  const labelCol = isLight ? "#334155" : "#a3b2c9";
  const dotCol = isLight ? "#0369a1" : "#38bdf8";
  const outCol = isLight ? "#b91c1c" : "#fb7185";
  const lineCol = isLight ? "#c2410c" : "#ff7a45";
  const balCol = isLight ? "#047857" : "#34d399";

  // Grid + axes
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = pad.top + (1 - frac) * plotH;
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();
    ctx.fillStyle = labelCol;
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(frac * yMax)}`, pad.left - 5, y + 3);
  }

  // Fitted regression slope line & balance-point marker
  if (sig.available && sig.slopeKwhPerC != null && sig.interceptKwh != null) {
    const xMinC = unit === "F" ? ((xMin - 32) * 5) / 9 : xMin;
    const xMaxC = unit === "F" ? ((xMax - 32) * 5) / 9 : xMax;
    const xStart = xMinC;
    const xEnd = sig.balancePointC != null ? Math.min(xMaxC, sig.balancePointC) : xMaxC;
    const yStart = Math.max(0, sig.slopeKwhPerC * xStart + sig.interceptKwh);
    const yEnd = Math.max(0, sig.slopeKwhPerC * xEnd + sig.interceptKwh);
    ctx.save();
    ctx.strokeStyle = lineCol;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xOf(xStart), yOf(yStart));
    ctx.lineTo(xOf(xEnd), yOf(yEnd));
    ctx.stroke();

    const balDisp = sig.balancePointC != null ? toDisp(sig.balancePointC) : null;
    if (balDisp != null && balDisp >= xMin && balDisp <= xMax) {
      const bx = xOf(sig.balancePointC);
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = balCol;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(bx, pad.top);
      ctx.lineTo(bx, pad.top + plotH);
      ctx.stroke();
      ctx.fillStyle = balCol;
      ctx.textAlign = "right";
      ctx.fillText(`Bal ${formatTemp(sig.balancePointC, unit)}`, bx - 4, pad.top + 11);
    }
    ctx.restore();
  }

  // Scatter points
  if (typeof ctx.arc === "function") {
    pts.forEach((p, idx) => {
      const x = xOf(p.avgOutdoorC);
      const y = yOf(p.spaceKwh);
      const isHover = idx === hoverIdx;
      ctx.beginPath();
      ctx.arc(x, y, isHover ? 5.5 : 3.8, 0, Math.PI * 2);
      ctx.fillStyle = p.outlier ? outCol : dotCol;
      ctx.fill();
      if (isHover || p.outlier) {
        ctx.strokeStyle = isLight ? "#0f172a" : "#ffffff";
        ctx.lineWidth = isHover ? 2 : 1.2;
        ctx.stroke();
      }
    });
  }

  // X-axis outdoor temp ticks
  ctx.fillStyle = labelCol;
  for (let i = 0; i <= 3; i++) {
    const val = xMin + (i / 3) * (xMax - xMin);
    ctx.textAlign = i === 0 ? "left" : i === 3 ? "right" : "center";
    ctx.fillText(`${Math.round(val)}°${unit}`, xOfDisp(val), h - 6);
  }

  ctx.restore();
  return { count: pts.length };
}

// ============================================================================
// 6. eMPC Cumulative Savings & Comfort RMSE Scorecard (Thermal Lab)
// ============================================================================

export const SCORECARD_PAD = { left: 42, right: 36, top: 16, bottom: 24 };

export function formatEmpcScorecardTooltip(run, currency = null, tz = "Europe/London", locale = null) {
  if (!run) return null;
  const loc = resolveLocale(locale || currency);
  const cumStr = formatCurrency(Number(run.cumulativeSavingsP || 0) / 100, loc);
  const runSavStr = formatMinorRate(Number(run.savingsP || 0), loc, { decimals: 0, unit: "", signed: true });
  return {
    title: formatHomeTime(run.ts, tz),
    line1: `Cumulative ${cumStr} (${runSavStr} run)`,
    line2: run.shadowComfortRmseC != null
      ? `eMPC RMSE ${formatDeltaTemp(Number(run.shadowComfortRmseC), loc, { decimals: 2, signed: false })}${run.actualComfortRmseC != null ? ` vs ${formatDeltaTemp(Number(run.actualComfortRmseC), loc, { decimals: 2, signed: false })}` : ""}`
      : "Counterfactual run",
  };
}

export function renderEmpcScorecardCanvas(canvas, scorecard, { currency = null, locale = null, isLight = false, hoverIdx = -1, tempUnit = null } = {}) {
  const setup = setupCanvas(canvas, 440, 200);
  if (!setup) return null;
  const { ctx, w, h } = setup;
  const loc = resolveLocale(locale || currency);
  const unit = normalizeTempUnit(tempUnit || loc.tempUnit);

  const runs = Array.isArray(scorecard?.runs) ? scorecard.runs : [];
  if (runs.length < 2) {
    drawEmptyCanvasMessage(ctx, w, h, "Enable eMPC Shadow or Active mode to build counterfactual savings history", isLight);
    ctx.restore();
    return { count: runs.length };
  }

  const pad = SCORECARD_PAD;
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  const cumGbp = runs.map((r) => Number(r.cumulativeSavingsP || 0) / 100);
  const yMin = Math.min(0, Math.floor(Math.min(...cumGbp) * 2) / 2);
  const yMax = Math.max(0.5, Math.ceil(Math.max(...cumGbp) * 2) / 2);
  const spanY = Math.max(0.5, yMax - yMin);

  const rmses = runs.map((r) => r.shadowComfortRmseC).filter((v) => v != null && Number.isFinite(v));
  const rMax = Math.max(0.6, Math.ceil((rmses.length ? Math.max(...rmses) : 0.6) * 5) / 5);

  const xOf = (idx) => pad.left + (idx / (runs.length - 1)) * plotW;
  const yOf = (gbp) => pad.top + (1 - clamp((gbp - yMin) / spanY, 0, 1)) * plotH;
  const yOfRmse = (c) => pad.top + (1 - clamp(c / rMax, 0, 1)) * plotH;

  const gridCol = isLight ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.07)";
  const labelCol = isLight ? "#334155" : "#a3b2c9";
  const savCol = isLight ? "#047857" : "#34d399";
  const savFill = isLight ? "rgba(4,120,87,0.14)" : "rgba(52,211,153,0.16)";
  const rmseCol = isLight ? "#c2410c" : "#ffb866";

  ctx.font = "10px system-ui, -apple-system, sans-serif";
  for (let i = 0; i <= 3; i++) {
    const frac = i / 3;
    const y = pad.top + (1 - frac) * plotH;
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = savCol;
    ctx.textAlign = "right";
    ctx.fillText(formatCurrency(yMin + frac * spanY, loc, { decimals: 1 }), pad.left - 5, y + 3);
    ctx.fillStyle = rmseCol;
    ctx.textAlign = "left";
    ctx.fillText(formatDeltaTemp(frac * rMax, unit, { decimals: 1, signed: false, withUnit: false }), w - pad.right + 4, y + 3);
  }

  // Cumulative savings area + curve
  const yZero = yOf(0);
  ctx.beginPath();
  ctx.moveTo(xOf(0), yZero);
  cumGbp.forEach((v, i) => ctx.lineTo(xOf(i), yOf(v)));
  ctx.lineTo(xOf(cumGbp.length - 1), yZero);
  ctx.closePath();
  ctx.fillStyle = savFill;
  ctx.fill();

  ctx.strokeStyle = savCol;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  cumGbp.forEach((v, i) => {
    if (i === 0) ctx.moveTo(xOf(i), yOf(v));
    else ctx.lineTo(xOf(i), yOf(v));
  });
  ctx.stroke();

  // Comfort RMSE dashed curve
  if (rmses.length >= 2) {
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = rmseCol;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let started = false;
    runs.forEach((r, i) => {
      if (r.shadowComfortRmseC == null) { started = false; return; }
      const x = xOf(i);
      const y = yOfRmse(r.shadowComfortRmseC);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  }

  if (hoverIdx >= 0 && runs[hoverIdx]) {
    const hx = xOf(hoverIdx);
    ctx.save();
    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.35)" : "rgba(255,255,255,0.4)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, pad.top);
    ctx.lineTo(hx, pad.top + plotH);
    ctx.stroke();
    if (typeof ctx.arc === "function") {
      ctx.fillStyle = savCol;
      ctx.beginPath();
      ctx.arc(hx, yOf(cumGbp[hoverIdx]), 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  ctx.fillStyle = labelCol;
  ctx.textAlign = "left";
  ctx.fillText(`Run 1`, pad.left, h - 6);
  ctx.textAlign = "right";
  ctx.fillText(`Run ${runs.length}`, w - pad.right, h - 6);

  ctx.restore();
  return { count: runs.length };
}

// ============================================================================
// 7. Pure Escaped HTML Builders (Occupancy Ribbon, Tariff Bars, Regime/Savings)
// ============================================================================

function scheduledTempAtMinute(blocks, minuteOfDay) {
  const sorted = (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b && typeof b.start === "string" && Number.isFinite(Number(b.targetC)))
    .map((b) => ({ mins: parseMin(b.start), targetC: Number(b.targetC) }))
    .sort((a, b) => a.mins - b.mins);
  if (sorted.length === 0) return null;
  let active = sorted[sorted.length - 1].targetC;
  for (const b of sorted) {
    if (b.mins <= minuteOfDay) active = b.targetC;
    else break;
  }
  return active;
}

/**
 * Render 24-hour Learned Occupancy Probability Ribbon aligned beneath #timelineBar.
 */
export function renderOccupancyRibbonHtml(occupancy, schedKey = "weekday", blocks = [], locale = null) {
  if (!occupancy) return "";
  const loc = resolveLocale(locale);
  const isWe = schedKey === "weekend";
  const slots = isWe ? occupancy.weekendProb : occupancy.weekdayProb;
  const days = Number(occupancy.distinctDays || 0);
  const minDays = Number(occupancy.minHistoryDays || 14);
  if (!Array.isArray(slots) || slots.length < 96) {
    return `<div class="occ-ribbon-head"><span class="muted">Learned Occupancy (${esc(isWe ? "Weekend" : "Weekday")})</span><span class="muted">Collecting presence data (${days}/${minDays}d)</span></div>`;
  }

  let warmEmptyCount = 0;
  const cells = [];
  for (let hr = 0; hr < 24; hr++) {
    const vals = slots.slice(hr * 4, hr * 4 + 4).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
    const prob = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const pct = prob != null ? Math.round(prob * 100) : null;
    const schedC = scheduledTempAtMinute(blocks, hr * 60 + 30);
    const warmEmpty = pct != null && pct < 25 && schedC != null && schedC >= 19.5;
    if (warmEmpty) warmEmptyCount++;
    const cls = warmEmpty
      ? "occ-cell warm-empty"
      : (pct == null ? "occ-cell empty" : (pct >= 65 ? "occ-cell high" : (pct >= 30 ? "occ-cell mid" : "occ-cell low")));
    const hh = String(hr).padStart(2, "0");
    const tip = pct != null
      ? `${hh}:00 · ${pct}% likely home${schedC != null ? ` (scheduled ${formatTemp(schedC, loc)})` : ""}${warmEmpty ? " — potential setback opportunity" : ""}`
      : `${hh}:00 · No data yet`;
    cells.push(`<button type="button" class="${cls}" title="${esc(tip)}" aria-label="${esc(tip)}" data-occ-tip="${esc(tip)}"></button>`);
  }

  const label = isWe ? "Weekend" : (schedKey === "wfh" ? "Weekday baseline" : "Weekday");
  const statusTxt = warmEmptyCount > 0
    ? `${warmEmptyCount}h warm while usually away (<25%)`
    : (days >= minDays ? `${days}d learned` : `Learning ${days}/${minDays}d`);
  return `
    <div class="occ-ribbon-head">
      <span>Learned Occupancy (${esc(label)})</span>
      <span class="${warmEmptyCount > 0 ? "occ-warn-meta" : "muted"}">${esc(statusTxt)}</span>
    </div>
    <div class="occ-bar" role="group" aria-label="Hourly learned occupancy probability">${cells.join("")}</div>
    <div class="occ-legend">
      <span><i class="occ-swatch high"></i>Usually home (&ge;65%)</span>
      <span><i class="occ-swatch mid"></i>Mixed (30–64%)</span>
      <span><i class="occ-swatch low"></i>Usually away (&lt;30%)</span>
      ${warmEmptyCount > 0 ? `<span><i class="occ-swatch warm-empty"></i>Warm while away</span>` : ""}
    </div>
  `;
}

/**
 * Render visual horizontal Tariff Replay comparison bars (Electricity ToU benchmarks & Gas vs Price Cap).
 */
export function renderTariffBenchmarksHtml(tariffReplay, locale = null) {
  if (!tariffReplay) {
    return `<div class="muted" style="font-size:12px;">Sync smart meter data to compare your tariff against benchmarks.</div>`;
  }
  const loc = resolveLocale(locale || tariffReplay.currencyCode || tariffReplay.currency);
  const ukEligible = tariffReplay.ukBenchmarksApplicable !== false;
  const sections = [];

  const elec = tariffReplay.electricity;
  if (elec?.available && Array.isArray(elec.benchmarks) && elec.benchmarks.length > 0) {
    const items = elec.benchmarks.map((b) => ({
      name: b.name || b.label || "Tariff",
      cost: Number(b.periodGbp ?? b.totalGbp ?? b.costGbp ?? 0),
      annualGbp: b.annualGbp != null && Number.isFinite(Number(b.annualGbp)) ? Math.round(Number(b.annualGbp)) : null,
      isCurrent: Boolean(b.id === "current" || b.isCurrent || b.current),
      isBest: Boolean(elec.bestOption && (b.name === elec.bestOption || b.label === elec.bestOption)),
    })).filter((b) => Number.isFinite(b.cost) && b.cost > 0);
    if (items.length > 0) {
      const maxC = Math.max(...items.map((x) => x.cost), 0.1);
      const rows = items.map((it) => {
        const wPct = Math.max(8, Math.round((it.cost / maxC) * 100));
        const cls = it.isBest ? "tariff-fill best" : (it.isCurrent ? "tariff-fill current" : "tariff-fill");
        const annTxt = it.annualGbp != null ? ` (~${esc(formatCurrency(it.annualGbp, loc, { decimals: 0 }))}/yr)` : "";
        return `
          <div class="tariff-bar-row">
            <div class="tariff-bar-top">
              <span>${esc(it.name)}${it.isBest && ukEligible ? " ★" : ""}</span>
              <strong>${esc(formatCurrency(it.cost, loc))}${annTxt}</strong>
            </div>
            <div class="tariff-track"><span class="${cls}" style="width:${wPct}%"></span></div>
          </div>`;
      }).join("");
      const savNote = !ukEligible
        ? "Tracked on your configured tariff"
        : (Number(elec.potentialAnnualSavingGbp || 0) >= 10
          ? `Potential saving ~${esc(formatCurrency(Math.round(elec.potentialAnnualSavingGbp), loc, { decimals: 0 }))}/yr on ${esc(elec.bestOption)}`
          : `Already on or near best electricity option (${esc(elec.bestOption || "current")})`);
      sections.push(`
        <div class="tariff-group">
          <div class="tariff-group-head"><strong>${ukEligible ? "Electricity Benchmarks" : "Electricity Tariff Cost"}</strong><span class="muted">${savNote}</span></div>
          <div class="tariff-bar-list">${rows}</div>
        </div>`);
    }
  }

  const gas = tariffReplay.gas;
  if (gas?.available && Number(gas.currentGbp) > 0 && Number(gas.priceCapGbp) > 0 && ukEligible) {
    const curG = Number(gas.currentGbp);
    const capG = Number(gas.priceCapGbp);
    const maxG = Math.max(curG, capG, 0.1);
    const diff = curG - capG;
    const days = Math.max(1, Number(gas.days || 7));
    const annDiff = Math.round((Math.abs(diff) / days) * 365);
    const gasNote = diff > 0.2
      ? `${esc(formatCurrency(diff, loc))} above Price Cap (~${esc(formatCurrency(annDiff, loc, { decimals: 0 }))}/yr)`
      : (diff < -0.2
        ? `${esc(formatCurrency(Math.abs(diff), loc))} below Price Cap (~${esc(formatCurrency(annDiff, loc, { decimals: 0 }))}/yr saved)`
        : "Matched to UK Price Cap");
    sections.push(`
      <div class="tariff-group">
        <div class="tariff-group-head"><strong>Gas vs UK Price Cap (${days.toFixed(0)}d)</strong><span class="muted">${gasNote}</span></div>
        <div class="tariff-bar-list">
          <div class="tariff-bar-row">
            <div class="tariff-bar-top"><span>Your Gas Tariff</span><strong>${esc(formatCurrency(curG, loc))}</strong></div>
            <div class="tariff-track"><span class="tariff-fill ${diff <= 0 ? "best" : "current"}" style="width:${Math.max(8, Math.round((curG / maxG) * 100))}%"></span></div>
          </div>
          <div class="tariff-bar-row">
            <div class="tariff-bar-top"><span>Ofgem Price Cap</span><strong>${esc(formatCurrency(capG, loc))}</strong></div>
            <div class="tariff-track"><span class="tariff-fill ${diff > 0 ? "best" : ""}" style="width:${Math.max(8, Math.round((capG / maxG) * 100))}%"></span></div>
          </div>
        </div>
      </div>`);
  } else if (gas?.available && Number(gas.currentGbp) > 0 && !ukEligible) {
    const curG = Number(gas.currentGbp);
    const days = Math.max(1, Number(gas.days || 7));
    const annEst = Math.round((curG / days) * 365);
    sections.push(`
      <div class="tariff-group">
        <div class="tariff-group-head"><strong>Gas Tariff Cost (${days.toFixed(0)}d)</strong><span class="muted">~${esc(formatCurrency(annEst, loc, { decimals: 0 }))}/yr at current rate</span></div>
        <div class="tariff-bar-list">
          <div class="tariff-bar-row">
            <div class="tariff-bar-top"><span>Your Gas Tariff</span><strong>${esc(formatCurrency(curG, loc))}</strong></div>
            <div class="tariff-track"><span class="tariff-fill current" style="width:100%"></span></div>
          </div>
        </div>
      </div>`);
  }

  if (sections.length === 0) {
    return `<div class="muted" style="font-size:12px;">Sync smart meter history to benchmark your electricity &amp; gas tariffs.</div>`;
  }
  return sections.join("");
}

/**
 * Render 3-Regime Firing Breakdown bar + Savings Attribution chips inside #energyCostCard.
 */
export function renderRegimeAndSavingsHtml(energy, energy7d = null, locale = null) {
  if (!energy) return "";
  const loc = resolveLocale(locale || energy.currencyCode || energy.currency);
  const reg = energy.regimes || null;
  let regimeHtml = "";
  if (reg) {
    const rKwh = Math.max(0, Number(reg.rampKwh || 0));
    const hKwh = Math.max(0, Number(reg.heatupKwh || 0));
    const mKwh = Math.max(0, Number(reg.maintenanceKwh || 0));
    const tot = rKwh + hKwh + mKwh;
    if (tot > 0.05) {
      const rPct = Math.round((rKwh / tot) * 100);
      const hPct = Math.round((hKwh / tot) * 100);
      const mPct = Math.max(0, 100 - rPct - hPct);
      regimeHtml = `
        <div class="regime-block">
          <div class="regime-head">
            <span>Firing Regimes (${tot.toFixed(1)} kWh)</span>
            <span class="muted">Maint ${mPct}% · Heat-up ${hPct}% · Ramp ${rPct}%</span>
          </div>
          <div class="regime-bar" role="img" aria-label="Boiler firing regimes: Maintenance ${mPct}%, Heat-up ${hPct}%, Cold ramp ${rPct}%">
            <span class="reg-seg maint" style="width:${mPct}%"></span>
            <span class="reg-seg heatup" style="width:${hPct}%"></span>
            <span class="reg-seg ramp" style="width:${rPct}%"></span>
          </div>
        </div>`;
    }
  }

  const ref = energy7d || energy;
  const chips = [];
  if (Number(ref.condensingSavedGbp || 0) > 0.01) {
    chips.push(`Condensing ${formatCurrency(Number(ref.condensingSavedGbp), loc)}`);
  }
  if (Number(ref.automationSavedGbp || 0) > 0.01) {
    chips.push(`Automation ${formatCurrency(Number(ref.automationSavedGbp), loc)}`);
  }
  if (Number(ref.awayMinutes || 0) >= 15) {
    chips.push(`Auto-Away ${(Number(ref.awayMinutes) / 60).toFixed(1)}h`);
  }
  if (Number(ref.windowPausedMinutes || 0) >= 5) {
    chips.push(`Window Pause ${Math.round(Number(ref.windowPausedMinutes))}m`);
  }
  if (Number(ref.optimalStopMinutes || 0) >= 5) {
    chips.push(`Opt. Stop ${Math.round(Number(ref.optimalStopMinutes))}m`);
  }
  if (Number(ref.auxElecCostGbp || 0) > 0.01) {
    chips.push(`Pump/Fan Elec ${formatCurrency(Number(ref.auxElecCostGbp), loc)}`);
  }

  const chipsHtml = chips.length > 0
    ? `<div class="savings-chip-row" aria-label="7-day savings and efficiency breakdown">${chips.map((c) => `<span class="savings-chip">${esc(c)}</span>`).join("")}</div>`
    : "";

  return `${regimeHtml}${chipsHtml}`;
}
