/**
 * Thermostat Rotary Dial Geometry, Per-Room Step / °F Conversion & Monotonic Request Guard.
 */
import { cToDisplay, displayToC, normalizeTempUnit } from "./units.mjs";

function normalizeDialStepC(rawStep) {
  const n = Number(rawStep);
  if (!Number.isFinite(n) || n <= 0) return 0.5;
  if (n <= 0.2) return 0.1;
  if (n >= 0.8) return 1.0;
  return 0.5;
}

export function polarPoint(tempC, radius = 112, minC = 5, maxC = 30) {
  const span = Math.max(1, maxC - minC);
  const pct = Math.max(0, Math.min(1, (Number(tempC) - minC) / span));
  const angleDeg = 135 + pct * 270;
  const rad = (angleDeg * Math.PI) / 180;
  return {
    pct,
    x: 140 + radius * Math.cos(rad),
    y: 140 + radius * Math.sin(rad),
  };
}

export function pointerToDialTemp({
  clientX,
  clientY,
  rect,
  minC = 5,
  maxC = 30,
  innerDeadRadius = 42,
  stepC = 0.5,
  tempUnit = "C",
}) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = clientX - cx;
  const dy = clientY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist < innerDeadRadius) return null; // Ignore taps on the central readout

  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  let rel = (deg - 135 + 360) % 360;
  if (rel > 270) {
    rel = rel > 315 ? 0 : 270;
  }
  const rawC = minC + (rel / 270) * (maxC - minC);
  const unit = normalizeTempUnit(tempUnit);
  if (unit === "F") {
    const minF = Math.ceil(cToDisplay(minC, "F"));
    const maxF = Math.floor(cToDisplay(maxC, "F"));
    const snappedF = Math.max(minF, Math.min(maxF, Math.round(cToDisplay(rawC, "F"))));
    return Math.max(minC, Math.min(maxC, Number(displayToC(snappedF, "F").toFixed(1))));
  }
  const step = normalizeDialStepC(stepC);
  const snapped = Math.round(rawC / step) * step;
  return Math.max(minC, Math.min(maxC, Number(snapped.toFixed(2))));
}

/**
 * Step a thermostat setpoint up or down by one discrete device increment (`0.1`/`0.5`/`1.0°C`,
 * or `1°F` when `tempUnit === "F"`), returning exact rounded SI °C for `/api/target`.
 */
export function stepDialTemp(
  currentC,
  direction = 1,
  { minC = 5, maxC = 30, stepC = 0.5, tempUnit = "C", largeStep = false } = {}
) {
  const cur = Number.isFinite(Number(currentC)) ? Number(currentC) : 20.0;
  const dir = Number(direction) >= 0 ? 1 : -1;
  const unit = normalizeTempUnit(tempUnit);
  if (unit === "F") {
    const minF = Math.ceil(cToDisplay(minC, "F"));
    const maxF = Math.floor(cToDisplay(maxC, "F"));
    const curF = Math.round(cToDisplay(cur, "F"));
    const deltaF = largeStep ? 4 : 1;
    const nextF = Math.max(minF, Math.min(maxF, curF + dir * deltaF));
    return Math.max(minC, Math.min(maxC, Number(displayToC(nextF, "F").toFixed(1))));
  }
  const step = normalizeDialStepC(stepC);
  const delta = largeStep ? Math.max(2.0, step * 4) : step;
  const next = Math.round((cur + dir * delta) / step) * step;
  return Math.max(minC, Math.min(maxC, Number(next.toFixed(2))));
}

export function createDialRequestGuard() {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    isLatest(token) {
      return token === seq;
    },
    current() {
      return seq;
    },
  };
}
