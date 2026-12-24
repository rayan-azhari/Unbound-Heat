/**
 * Unbound Heat v3.0.0 (Pillar 8): Continuous Past 12h -> Now -> Next 24h Predictive Timeline
 *
 * Renders historical readings on the left seamlessly stitched into the 2R2C EKF/eMPC
 * predicted air & latent wall/fabric curves on the right, with 95% confidence band,
 * dual-coded ToU/Agile price shading (color + diagonal hatch pattern for accessibility),
 * and planned burner modulation bars.
 */

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function fmtHour(ts, tz = "Europe/London") {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
}

/**
 * Summarize next-24h predictive trajectory for plain-English card subtitle.
 */
export function summarizePredictiveTimeline(plan, currency = "£", tz = "Europe/London") {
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
  const costGbp = (Number(plan.projectedCostPence || 0) / 100).toFixed(2);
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
      : `Holding Eco setpoint${Number.isFinite(Number(plan.forecastTargetC)) ? ` (${Number(plan.forecastTargetC).toFixed(1)}°C)` : ""}`;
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
    savingsText = `Est. ${savP.toFixed(0)}p (${savPct.toFixed(0)}%) cheaper than reactive rules`;
  } else if (savP <= -2) {
    savingsText = `Est. +${Math.abs(savP).toFixed(0)}p (+${Math.abs(savPct).toFixed(0)}%) for tighter comfort`;
  }

  const touNote = (maxPrice - minPrice) >= 4
    ? ` · Shifting away from ${maxPrice.toFixed(0)}p peak`
    : "";

  return {
    ready: true,
    headline: `${modePrefix}Next 24h: ${minAir.toFixed(1)}–${maxAir.toFixed(1)}°C · Est. ${currency}${costGbp}${touNote}`,
    minAirC: Number(minAir.toFixed(1)),
    maxAirC: Number(maxAir.toFixed(1)),
    projectedCostText: `${currency}${costGbp}`,
    savingsText,
  };
}

/**
 * Draw continuous Past 12h -> Now -> Next 24h canvas.
 */
export function renderPredictiveTimelineCanvas(
  canvas,
  { historyReadings = [], trajectory = [], nowMs = Date.now(), isDark = true, tz = "Europe/London" } = {}
) {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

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

  const padL = 36;
  const padR = 14;
  const padT = 22;
  const padB = 26;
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
  const dataMin = temps.length ? Math.min(...temps) : 15;
  const dataMax = temps.length ? Math.max(...temps) : 23;
  const padMin = clamp(dataMin - 0.6, 4, 22);
  const padMax = Math.max(padMin + 3.5, clamp(dataMax + 0.6, 16, 28));
  const rawSpan = padMax - padMin;
  const yStep = rawSpan <= 5 ? 1 : rawSpan <= 11 ? 2 : rawSpan <= 16 ? 3 : rawSpan <= 22 ? 4 : 5;
  const yMin = Math.floor(padMin / yStep) * yStep;
  const yMax = Math.max(yMin + yStep * 3, Math.ceil(padMax / yStep) * yStep);

  const xOf = (ts) => padL + clamp((ts - tMin) / tSpan, 0, 1) * plotW;
  const yOf = (temp) => padT + (1 - clamp((temp - yMin) / (yMax - yMin), 0, 1)) * plotH;
  const nowX = xOf(nowMs);

  const gridCol = isDark ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.08)";
  const textCol = isDark ? "rgba(226,232,240,0.68)" : "rgba(30,41,59,0.68)";
  const futureBg = isDark ? "rgba(56,189,248,0.035)" : "rgba(14,165,233,0.045)";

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
    const y = yOf(val);
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = textCol;
    ctx.fillText(`${val}°`, padL - 5, y);
  }

  // 4. Historical heating shading + planned eMPC modulation bars at bottom
  for (let i = 1; i < hist.length; i++) {
    if (hist[i].heating_inferred) {
      const x1 = xOf(hist[i - 1].ts);
      const x2 = xOf(hist[i].ts);
      ctx.fillStyle = isDark ? "rgba(255,107,53,0.18)" : "rgba(234,88,12,0.14)";
      ctx.fillRect(x1, padT + plotH - 18, Math.max(1, x2 - x1), 18);
    }
  }
  for (let i = 0; i < traj.length; i++) {
    const u = clamp(Number(traj[i].u || 0), 0, 1);
    if (u <= 0.04) continue;
    const x1 = xOf(traj[i].ts);
    const x2 = i + 1 < traj.length ? xOf(traj[i + 1].ts) : Math.min(padL + plotW, x1 + plotW / 48);
    const barH = Math.max(3, u * 22);
    ctx.fillStyle = isDark ? "rgba(255,138,76,0.34)" : "rgba(234,88,12,0.26)";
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
    ctx.fillStyle = isDark ? "rgba(255,159,67,0.16)" : "rgba(234,88,12,0.13)";
    ctx.fill();
  }

  // 6. Target setpoint step-line (past + future)
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = isDark ? "rgba(255,255,255,0.45)" : "rgba(15,23,42,0.40)";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  let started = false;
  for (const r of hist) {
    if (!Number.isFinite(r.target_c)) continue;
    const x = xOf(r.ts);
    const y = yOf(r.target_c);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  }
  for (const p of traj) {
    if (!Number.isFinite(p.targetC)) continue;
    const x = xOf(p.ts);
    const y = yOf(p.targetC);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();

  // 7. Latent building wall/fabric curve (T_env) in future horizon
  if (traj.length >= 2) {
    ctx.save();
    ctx.setLineDash([6, 3]);
    ctx.strokeStyle = isDark ? "#38bdf8" : "#0284c7";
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

  // 8. Historical indoor air temperature (solid warm amber)
  if (hist.length >= 2) {
    ctx.strokeStyle = "#ff7a3d";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    hist.forEach((r, i) => {
      const x = xOf(r.ts);
      const y = yOf(r.indoor_c);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  // 9. Predicted indoor air temperature (bright glowing amber-gold)
  if (traj.length >= 2) {
    ctx.strokeStyle = "#ffb347";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    if (hist.length > 0) {
      ctx.moveTo(xOf(hist[hist.length - 1].ts), yOf(hist[hist.length - 1].indoor_c));
    }
    traj.forEach((p, i) => {
      const x = xOf(p.ts);
      const y = yOf(p.tAirC);
      if (i === 0 && hist.length === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  // 10. "NOW" vertical divider + pill tag
  ctx.save();
  ctx.strokeStyle = isDark ? "rgba(56,189,248,0.75)" : "rgba(2,132,199,0.75)";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(nowX, padT - 4);
  ctx.lineTo(nowX, padT + plotH);
  ctx.stroke();
  ctx.fillStyle = isDark ? "#38bdf8" : "#0284c7";
  ctx.font = "bold 9.5px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("NOW", nowX, padT - 10);
  ctx.restore();

  // 11. X-axis time ticks (-12h, -6h, Now, +6h, +12h, +18h, +24h)
  ctx.fillStyle = textCol;
  ctx.font = "10px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const tickOffsets = [-12, -6, 0, 6, 12, 18, 24];
  for (const hOff of tickOffsets) {
    const ts = nowMs + hOff * 3600000;
    const x = xOf(ts);
    const lbl = hOff === 0 ? "Now" : fmtHour(ts, tz);
    ctx.fillText(lbl, clamp(x, padL + 16, cssW - padR - 16), padT + plotH + 7);
  }

  ctx.restore();
  return { width: cssW, height: cssH, yMin, yMax, yStep, histCount: hist.length, trajCount: traj.length };
}
