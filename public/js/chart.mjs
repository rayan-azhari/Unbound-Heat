/**
 * Climate & Boiler Activity Chart Engine
 * - Loop min/max (never overflows call stack on large series)
 * - Timestamp binary search hover (accurate across telemetry gaps)
 * - Gap-aware polyline segmentation + single-point markers
 * - Date-aware multi-day X-axis labels in home timezone
 */
import { formatHomeTime } from "./time.mjs";
import { cToDisplay, normalizeTempUnit } from "./units.mjs";

export function computeAxisBounds(readings, series = {}, tempUnit = "C") {
  const showIndoor = Boolean(series.indoor);
  const showTarget = Boolean(series.target);
  const showOutdoor = Boolean(series.outdoor);
  const showHumidity = Boolean(series.humidity);
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);

  let minTemp = Infinity;
  let maxTemp = -Infinity;
  let minHumRaw = Infinity;
  let maxHumRaw = -Infinity;

  for (const r of readings || []) {
    if (showIndoor && r.indoor_c != null) {
      const v = toDisp(r.indoor_c);
      if (v < minTemp) minTemp = v;
      if (v > maxTemp) maxTemp = v;
    }
    if (showTarget && r.target_c != null) {
      const v = toDisp(r.target_c);
      if (v < minTemp) minTemp = v;
      if (v > maxTemp) maxTemp = v;
    }
    if (showOutdoor && r.outdoor_c != null) {
      const v = toDisp(r.outdoor_c);
      if (v < minTemp) minTemp = v;
      if (v > maxTemp) maxTemp = v;
    }
    if (showHumidity && r.humidity_pct != null) {
      if (r.humidity_pct < minHumRaw) minHumRaw = r.humidity_pct;
      if (r.humidity_pct > maxHumRaw) maxHumRaw = r.humidity_pct;
    }
  }

  let minY = Number.isFinite(minTemp) ? Math.floor(minTemp - 1) : (unit === "F" ? 50 : 10);
  let maxY = Number.isFinite(maxTemp) ? Math.ceil(maxTemp + 1) : (unit === "F" ? 72 : 22);
  // Snap temperature bounds so all 4 grid intervals fall on exact integer degrees (zero label rounding drift)
  const rawSpanY = Math.max(4, maxY - minY);
  const stepY = Math.max(1, Math.ceil(rawSpanY / 4));
  const remY = 4 * stepY - (maxY - minY);
  if (remY > 0) {
    let addBottom = Math.floor(remY / 2);
    if (stepY % 2 === 0 && Math.abs(minY - addBottom) % 2 === 1) {
      addBottom = addBottom > 0 ? addBottom - 1 : (remY >= 1 ? 1 : 0);
    }
    minY -= addBottom;
    maxY = minY + 4 * stepY;
  }
  const spanY = maxY - minY;

  let minHum = Number.isFinite(minHumRaw) ? Math.max(0, Math.min(20, Math.floor((minHumRaw - 5) / 10) * 10)) : 20;
  const maxHum = Number.isFinite(maxHumRaw) ? Math.min(100, Math.max(80, Math.ceil((maxHumRaw + 5) / 10) * 10)) : 80;
  if ((maxHum - minHum) % 4 !== 0) {
    minHum = Math.max(0, minHum - 10);
  }
  const spanHum = Math.max(20, maxHum - minHum);

  return { minY, maxY, spanY, stepY, minHum, maxHum, spanHum };
}

export function findNearestReadingIndex(readings, targetTs) {
  if (!Array.isArray(readings) || readings.length === 0) return -1;
  if (readings.length === 1) return 0;
  let lo = 0;
  let hi = readings.length - 1;
  if (targetTs <= readings[0].ts) return 0;
  if (targetTs >= readings[hi].ts) return hi;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = readings[mid].ts;
    if (t === targetTs) return mid;
    if (t < targetTs) lo = mid + 1;
    else hi = mid - 1;
  }
  const leftDist = Math.abs(targetTs - readings[hi].ts);
  const rightDist = Math.abs(readings[lo].ts - targetTs);
  return leftDist <= rightDist ? hi : lo;
}

export function splitContiguousSegments(readings, key, maxGapMs = 20 * 60 * 1000) {
  const segments = [];
  let current = [];
  let prevTs = null;
  for (const r of readings || []) {
    if (r[key] == null) continue;
    if (prevTs != null && r.ts - prevTs > maxGapMs && current.length > 0) {
      segments.push(current);
      current = [];
    }
    current.push(r);
    prevTs = r.ts;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

export function formatChartAxisLabel(ts, spanMs, timezone = "Europe/London") {
  if (spanMs > 30 * 3600 * 1000) {
    try {
      return new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone || "Europe/London",
        day: "numeric",
        month: "short",
      }).format(new Date(ts));
    } catch {
      return new Date(ts).toISOString().slice(5, 10);
    }
  }
  return formatHomeTime(ts, timezone);
}

/**
 * Choose tooltip anchor side so it never obscures the active crosshair.
 */
export function computeChartTooltipSide(relX) {
  return Number(relX) < 0.52 ? "right" : "left";
}

export function renderTempChartCanvas(canvas, readings, { chartSeries, hoverIdx = -1, isLight = false, timezone = "Europe/London", emptyMessage = "", roomSeries = [], showRoomCompare = false, tempUnit = "C" }) {
  if (!canvas) return;
  const unit = normalizeTempUnit(tempUnit);
  const toDisp = (c) => (unit === "F" ? cToDisplay(c, "F") : c);
  const dpr = (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(280, rect.width || 340);
  const h = 245;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const gridCol = isLight ? "rgba(15,23,42,0.09)" : "rgba(255,255,255,0.06)";
  const labelCol = isLight ? "#334155" : "#9aa8bf";
  const humAxisCol = isLight ? "#065f46" : "#34d399";
  const indoorCol = isLight ? "#c2410c" : "#f97316";
  const outdoorCol = isLight ? "#0369a1" : "#0ea5e9";
  const targetCol = isLight ? "#334155" : "#e5e7eb";
  const crossCol = isLight ? "rgba(15,23,42,0.40)" : "rgba(255,255,255,0.35)";

  if (!readings || readings.length < 1) {
    ctx.fillStyle = labelCol;
    ctx.font = "13px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(emptyMessage || "No telemetry recorded for this period", w / 2, h / 2);
    ctx.textAlign = "start";
    return;
  }

  const showIndoor = Boolean(chartSeries.indoor);
  const showTarget = Boolean(chartSeries.target);
  const showOutdoor = Boolean(chartSeries.outdoor);
  const showHumidity = Boolean(chartSeries.humidity);
  const showHeating = Boolean(chartSeries.heating);
  const activeRooms = showRoomCompare && Array.isArray(roomSeries) ? roomSeries.filter((r) => Array.isArray(r?.points) && r.points.length > 0) : [];
  const hasAnyTemp = showIndoor || showTarget || showOutdoor || activeRooms.length > 0;

  const pad = {
    top: 16,
    right: showHumidity ? 38 : 12,
    bottom: 26,
    left: hasAnyTemp ? 36 : 14,
  };
  const plotW = Math.max(100, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  const boundsInput = activeRooms.length > 0
    ? [...readings, ...activeRooms.flatMap((r) => r.points)]
    : readings;
  const { minY, spanY, minHum, maxHum, spanHum } = computeAxisBounds(
    boundsInput,
    activeRooms.length > 0 ? { ...chartSeries, indoor: true } : chartSeries,
    unit
  );

  const minT = readings[0].ts;
  const maxT = Math.max(readings[readings.length - 1].ts, minT + 60000);
  const spanT = maxT - minT;
  // Adaptive gap threshold: 20m for intraday views, up to 3h for 7d downsampled views
  const maxGapMs = Math.max(20 * 60 * 1000, Math.min(3 * 3600 * 1000, spanT / 40));

  const xOf = (ts) => pad.left + ((ts - minT) / spanT) * plotW;
  const yOf = (v) => pad.top + (1 - (toDisp(v) - minY) / spanY) * plotH;
  const yOfHum = (v) => pad.top + (1 - (v - minHum) / spanHum) * plotH;

  ctx.strokeStyle = gridCol;
  ctx.font = "10.5px sans-serif";
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = pad.top + (1 - frac) * plotH;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    if (hasAnyTemp) {
      const tVal = minY + spanY * frac;
      ctx.fillStyle = labelCol;
      ctx.textAlign = "left";
      ctx.fillText(`${Math.round(tVal)}°`, 4, y + 3);
    }
    if (showHumidity) {
      const hVal = minHum + spanHum * frac;
      ctx.fillStyle = humAxisCol;
      ctx.textAlign = "right";
      ctx.fillText(`${Math.round(hVal)}%`, w - 4, y + 3);
    }
  }
  ctx.textAlign = "left";

  if (showHumidity && !showIndoor) {
    const y60 = yOfHum(Math.min(maxHum, 60));
    const y40 = yOfHum(Math.max(minHum, 40));
    ctx.fillStyle = "rgba(52, 211, 153, 0.08)";
    ctx.fillRect(pad.left, y60, plotW, Math.max(0, y40 - y60));
  }

  // Heating active shading (respects telemetry gaps so outages don't paint solid heat blocks)
  if (showHeating) {
    for (let i = 1; i < readings.length; i++) {
      const gap = readings[i].ts - readings[i - 1].ts;
      if (readings[i].heating_inferred && gap <= maxGapMs) {
        const x0 = xOf(readings[i - 1].ts);
        const x1 = xOf(readings[i].ts);
        const bw = Math.max(2, x1 - x0);
        ctx.fillStyle = "rgba(255, 107, 53, 0.12)";
        ctx.fillRect(x0, pad.top, bw, plotH);
        ctx.fillStyle = "rgba(255, 107, 53, 0.72)";
        ctx.fillRect(x0, pad.top + plotH - 3, bw, 3);
      }
    }
  }

  // Gradient area under indoor temp per contiguous segment
  if (showIndoor) {
    const segs = splitContiguousSegments(readings, "indoor_c", maxGapMs);
    for (const seg of segs) {
      if (seg.length < 2) continue;
      const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
      grad.addColorStop(0, "rgba(255, 140, 66, 0.24)");
      grad.addColorStop(1, "rgba(255, 140, 66, 0.0)");
      ctx.beginPath();
      ctx.moveTo(xOf(seg[0].ts), pad.top + plotH);
      for (const r of seg) ctx.lineTo(xOf(r.ts), yOf(r.indoor_c));
      ctx.lineTo(xOf(seg[seg.length - 1].ts), pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }
  }

  const drawSeries = (key, yMapper, color, { dashed = false, lineWidth = 2.2 } = {}) => {
    const segs = splitContiguousSegments(readings, key, maxGapMs);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = lineWidth;
    if (dashed) ctx.setLineDash([4, 4]);
    for (const seg of segs) {
      if (seg.length === 1) {
        // Draw explicit dot for single-point datasets instead of an invisible 0-length stroke
        ctx.beginPath();
        ctx.arc(xOf(seg[0].ts), yMapper(seg[0][key]), 3.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(xOf(seg[0].ts), yMapper(seg[0][key]));
        for (let i = 1; i < seg.length; i++) {
          ctx.lineTo(xOf(seg[i].ts), yMapper(seg[i][key]));
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  };

  if (showOutdoor) drawSeries("outdoor_c", yOf, outdoorCol, { lineWidth: 2.1 });
  if (showHumidity) drawSeries("humidity_pct", yOfHum, humAxisCol, { lineWidth: 1.9 });
  if (showTarget) drawSeries("target_c", yOf, targetCol, { dashed: true, lineWidth: 1.5 });
  if (activeRooms.length > 0) {
    const roomPalette = isLight
      ? ["#6d28d9", "#0f766e", "#be123c", "#4338ca"]
      : ["#a78bfa", "#2dd4bf", "#f472b6", "#818cf8"];
    activeRooms.forEach((rm, rIdx) => {
      const col = roomPalette[rIdx % roomPalette.length];
      const segs = splitContiguousSegments(rm.points, "indoor_c", maxGapMs);
      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([6, 3]);
      for (const seg of segs) {
        if (seg.length === 1) {
          ctx.beginPath();
          ctx.arc(xOf(seg[0].ts), yOf(seg[0].indoor_c), 3, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(xOf(seg[0].ts), yOf(seg[0].indoor_c));
          for (let i = 1; i < seg.length; i++) ctx.lineTo(xOf(seg[i].ts), yOf(seg[i].indoor_c));
          ctx.stroke();
        }
      }
      ctx.restore();
    });
  }
  if (showIndoor) drawSeries("indoor_c", yOf, indoorCol, { lineWidth: 2.3 });

  if (hoverIdx >= 0 && readings[hoverIdx]) {
    const hr = readings[hoverIdx];
    const hx = xOf(hr.ts);
    ctx.strokeStyle = crossCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, pad.top);
    ctx.lineTo(hx, pad.top + plotH);
    ctx.stroke();

    const drawDot = (yVal, color) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(hx, yVal, 4, 0, Math.PI * 2);
      ctx.fill();
    };
    if (showIndoor && hr.indoor_c != null) drawDot(yOf(hr.indoor_c), indoorCol);
    if (showTarget && hr.target_c != null) drawDot(yOf(hr.target_c), targetCol);
    if (showOutdoor && hr.outdoor_c != null) drawDot(yOf(hr.outdoor_c), outdoorCol);
    if (showHumidity && hr.humidity_pct != null) drawDot(yOfHum(hr.humidity_pct), humAxisCol);
  }

  const tLabels = [minT, (minT + maxT) / 2, maxT];
  ctx.fillStyle = labelCol;
  tLabels.forEach((ts, idx) => {
    const label = formatChartAxisLabel(ts, spanT, timezone);
    ctx.textAlign = idx === 0 ? "left" : idx === 1 ? "center" : "right";
    const x = idx === 0 ? pad.left : idx === 1 ? pad.left + plotW / 2 : w - pad.right;
    ctx.fillText(label, x, h - 6);
  });
  ctx.textAlign = "left";
}
