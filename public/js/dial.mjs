/**
 * Thermostat Rotary Dial Geometry & Monotonic Request Guard.
 */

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

export function pointerToDialTemp({ clientX, clientY, rect, minC = 5, maxC = 30, innerDeadRadius = 42 }) {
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
  return Math.max(minC, Math.min(maxC, Math.round(rawC * 2) / 2));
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
