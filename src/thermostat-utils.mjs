/**
 * Unbound Heat v4.0.0 (Phase A): Hardware-Agnostic Thermostat Utilities
 *
 * Pure zero-dependency helpers shared across ThermostatHub, HaClimateDriver,
 * MqttClimateDriver, and eMPC quantization (strictly acyclic).
 */

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const THERMOSTAT_STALE_THRESHOLD_MS = 60 * 60 * 1000;

export function normalizeSetpointStepC(rawStep, fallback = 0.5) {
  const n = Number(rawStep);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  if (n <= 0.2) return 0.1;
  if (n >= 0.8) return 1.0;
  return 0.5;
}

export function quantizeSetpoint(celsius, stepC = 0.5) {
  const step = normalizeSetpointStepC(stepC);
  return Number((Math.round(Number(celsius) / step) * step).toFixed(2));
}

export function normalizeControlStyle(rawStyle, fallback = "relay_tpi") {
  const s = String(rawStyle || "").trim().toLowerCase();
  if (s === "relay_tpi" || s === "relay_hysteresis" || s === "modulating") return s;
  return fallback;
}

export function normalizeExternalOverrideMode(rawMode) {
  return String(rawMode || "").trim().toLowerCase() === "enforce" ? "enforce" : "manual_hold";
}

export function fahrenheitToCelsius(f) {
  const n = Number(f);
  if (!Number.isFinite(n)) return null;
  return Number((((n - 32) * 5) / 9).toFixed(2));
}

export function celsiusToFahrenheit(c) {
  const n = Number(c);
  if (!Number.isFinite(n)) return null;
  return Number(((n * 9) / 5 + 32).toFixed(2));
}

export function isFahrenheitUnit(rawUnit) {
  const u = String(rawUnit || "").trim().toLowerCase();
  return u === "°f" || u === "f" || u === "degf" || u === "fahrenheit";
}

export function isCelsiusUnit(rawUnit) {
  const u = String(rawUnit || "").trim().toLowerCase();
  return u === "°c" || u === "c" || u === "degc" || u === "celsius";
}

/**
 * Determine whether incoming temperature attributes use Fahrenheit or Celsius.
 * Respects explicit unit markers first; falls back to >45 numeric heuristic when unit is absent.
 */
export function detectTemperatureUnit(unitHint = null, numericSamples = []) {
  if (isFahrenheitUnit(unitHint)) return "F";
  if (isCelsiusUnit(unitHint)) return "C";
  for (const val of numericSamples) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 45 && n <= 140) return "F";
  }
  return "C";
}

/**
 * Prototype-pollution-safe dot-path reader (blocks __proto__, constructor, prototype at every segment).
 */
export function safeGetPath(obj, dotPath) {
  if (!obj || typeof obj !== "object") return undefined;
  const raw = String(dotPath || "").trim();
  if (!raw) return undefined;
  const segments = raw.split(".");
  let cur = obj;
  for (const seg of segments) {
    if (!seg || FORBIDDEN_PATH_KEYS.has(seg)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = cur[seg];
    }
  }
  return cur;
}

export function isValidDotPath(dotPath) {
  const raw = String(dotPath || "").trim();
  if (!raw || raw.length > 128) return false;
  const segments = raw.split(".");
  for (const seg of segments) {
    if (!seg || FORBIDDEN_PATH_KEYS.has(seg)) return false;
    if (!/^[a-zA-Z0-9_-]+$/.test(seg)) return false;
  }
  return true;
}

export function isThermostatStateStale(st, now = Date.now(), thresholdMs = THERMOSTAT_STALE_THRESHOLD_MS) {
  if (!st?.available) return false;
  if (st.tempFault || (st.lastTempReportAt != null && st.temperatureC == null)) {
    return true;
  }
  const refTs = st.lastTempReportAt ?? st.firstSeenAt ?? st.lastReportAt;
  return Boolean(refTs && now - refTs > thresholdMs);
}

/**
 * Shared Write-Echo Tracker (default 15 s window).
 * Tracks `{ targetC, mode, ts }` writes per integer nodeId so Unbound Heat's own
 * setpoints and mode transitions are never misclassified as manual overrides.
 */
export function createWriteEchoTracker(windowMs = 15000) {
  const defaultWindowMs = Math.max(1000, Number(windowMs) || 15000);
  const defaultStaleFlightMs = 3000;
  let entries = [];

  function prune(now = Date.now()) {
    entries = entries.filter((w) => now < w.expiresAt);
  }

  function normalizeKindValue(kind, val) {
    if (val === undefined || val === null) return null;
    if (kind === "target" || kind === "target_after_mode") {
      const n = Number(val);
      return Number.isFinite(n) ? n : null;
    }
    return String(val).toLowerCase();
  }

  function matchesValue(kind, expected, actual, toleranceC) {
    if (expected === null || actual === null) return false;
    if (kind === "target" || kind === "target_after_mode") {
      return Number.isFinite(expected) && Number.isFinite(actual) && Math.abs(expected - actual) <= toleranceC;
    }
    return expected === actual;
  }

  function recordWrite(nodeId, kindOrObj, value = undefined, opts = {}) {
    const id = Number(nodeId);
    const now = Number.isFinite(opts?.now) ? opts.now : Date.now();
    const win = Math.max(500, Number(opts?.windowMs ?? defaultWindowMs));
    const staleMs = Math.max(0, Number(opts?.staleFlightMs ?? defaultStaleFlightMs));
    prune(now);

    if (kindOrObj && typeof kindOrObj === "object") {
      const created = [];
      const ts = Number.isFinite(kindOrObj.ts) ? kindOrObj.ts : now;
      if (kindOrObj.targetC != null && Number.isFinite(Number(kindOrObj.targetC))) {
        const prevVal = normalizeKindValue("target", kindOrObj.prevTargetC ?? opts?.prevTargetC);
        const e = {
          nodeId: id,
          kind: "target",
          value: Number(kindOrObj.targetC),
          prevValue: prevVal,
          ts,
          expiresAt: ts + win,
          staleUntil: ts + staleMs,
        };
        entries.push(e);
        created.push(e);
      }
      if (kindOrObj.mode != null) {
        const prevVal = normalizeKindValue("mode", kindOrObj.prevMode ?? opts?.prevMode);
        const e = {
          nodeId: id,
          kind: "mode",
          value: String(kindOrObj.mode).toLowerCase(),
          prevValue: prevVal,
          ts,
          expiresAt: ts + win,
          staleUntil: ts + staleMs,
        };
        entries.push(e);
        created.push(e);
      }
      return created;
    }

    const kind = String(kindOrObj);
    const normVal = normalizeKindValue(kind, value);
    const prevVal = normalizeKindValue(kind, opts?.prevValue);
    const entry = {
      nodeId: id,
      kind,
      value: normVal,
      prevValue: prevVal,
      ts: now,
      expiresAt: now + win,
      staleUntil: now + staleMs,
    };
    entries.push(entry);
    return entry;
  }

  function removeWrite(entry) {
    if (!entry) return;
    if (Array.isArray(entry)) {
      const set = new Set(entry);
      entries = entries.filter((w) => !set.has(w));
    } else {
      entries = entries.filter((w) => w !== entry);
    }
  }

  function extendWrite(entry, extraMs, now = Date.now()) {
    if (!entry) return;
    const list = Array.isArray(entry) ? entry : [entry];
    for (const item of list) {
      item.expiresAt = now + Math.max(500, Number(extraMs) || defaultWindowMs);
    }
  }

  function consumeMatchedEntry(idx, id, kind) {
    const matched = entries[idx];
    entries.splice(idx, 1);
    // Drop older unconsumed entries of the same (nodeId, kind) once a newer write is confirmed,
    // so stale echoes from prior commands never swallow subsequent manual user adjustments.
    entries = entries.filter((w) => !(w.nodeId === id && w.kind === kind && w.ts < matched.ts));
  }

  function isEcho(nodeId, kind, value, { now = Date.now(), consume = true, toleranceC = 0.08 } = {}) {
    const id = Number(nodeId);
    prune(now);

    if (kind === "target") {
      const numVal = Number(value);
      if (!Number.isFinite(numVal)) return false;

      // Suppress thermostat-restored target echo immediately following an off -> heat mode transition
      const graceIdx = entries.findIndex(
        (w) => w.nodeId === id && w.kind === "target_after_mode" && (w.value == null || Math.abs(w.value - numVal) <= toleranceC)
      );
      if (graceIdx >= 0) {
        if (consume) entries.splice(graceIdx, 1);
        return true;
      }

      // Prefer the newest matching entry so confirming a newer write clears any older pending writes
      let exactIdx = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        const w = entries[i];
        if (w.nodeId === id && w.kind === "target" && Number.isFinite(w.value) && Math.abs(w.value - numVal) <= toleranceC) {
          exactIdx = i;
          break;
        }
      }
      if (exactIdx >= 0) {
        if (consume) consumeMatchedEntry(exactIdx, id, "target");
        return true;
      }
      return false;
    }

    const norm = String(value ?? "").toLowerCase();
    let idx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      const w = entries[i];
      if (w.nodeId === id && w.kind === kind && w.value === norm) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      if (consume) consumeMatchedEntry(idx, id, kind);
      return true;
    }
    return false;
  }

  function confirmEcho(nodeId, kind, value, opts = {}) {
    return isEcho(nodeId, kind, value, { ...opts, consume: true });
  }

  /**
   * Detect stale in-flight packets (HTTP poll initiated before our write, or MQTT/WS packet
   * already in flight during the brief pre-confirmation window) carrying the pre-write value.
   * Automatically stops matching as soon as the write echo is confirmed or staleUntil expires.
   */
  function isStalePreWrite(nodeId, kind, value, { now = Date.now(), fetchedAt = null, toleranceC = 0.08 } = {}) {
    const id = Number(nodeId);
    prune(now);
    const actual = normalizeKindValue(kind, value);
    if (actual === null) return false;
    for (let i = entries.length - 1; i >= 0; i--) {
      const w = entries[i];
      if (w.nodeId !== id || w.kind !== kind) continue;
      if (w.prevValue === null) continue;
      if (!matchesValue(kind, w.prevValue, actual, toleranceC)) continue;
      const preWritePoll =
        fetchedAt != null &&
        Number.isFinite(Number(fetchedAt)) &&
        Number(fetchedAt) < w.ts &&
        Math.abs(now - Number(fetchedAt)) <= 60000;
      const inFlightWindow = now >= w.ts - 500 && now <= w.staleUntil;
      if (preWritePoll || inFlightWindow) return true;
    }
    return false;
  }

  function clear(nodeId = null) {
    if (nodeId == null) {
      entries = [];
    } else {
      const id = Number(nodeId);
      entries = entries.filter((w) => w.nodeId !== id);
    }
  }

  function size(now = Date.now()) {
    prune(now);
    return entries.length;
  }

  return { recordWrite, removeWrite, extendWrite, isEcho, confirmEcho, isStalePreWrite, prune, clear, size };
}
