/**
 * Unbound Heat v4.0.0 (Phase B): Universal 5-Protocol Boiler & Heat-Pump Bus Bridge
 *
 * Unified zero-dependency adapter architecture supporting:
 *  1. `ems_esp`        — EMS-ESP (Bosch / Worcester / Buderus / Junkers / Nefit) via HTTP or MQTT
 *  2. `opentherm`      — OpenTherm Gateway (OTGW / OpenTherm-ESP) via HTTP or MQTT
 *  3. `ebusd`          — ebusd (Vaillant / Saunier Duval / Glow-worm) via HTTP `/data` or MQTT `ebusd/bai/...`
 *  4. `ha_heat_source` — Home Assistant heat-pump / boiler entities + `number.set_value` / `climate.set_temperature`
 *  5. `generic_json`   — Prototype-pollution-safe dot-path mapper over local HTTP or MQTT
 *
 * Shared invariants across all 5 protocols:
 *  - Closed-loop Inverse-EN442 Flow-Temperature computation keeping return temp < 54°C (condensing).
 *  - Normalizes real telemetry (flowTempC, returnTempC, modulationPct, burnerOn, heatingActive,
 *    dhwActive, pressureBar, faultCode, elecKw, thermalKw) for deterministic DHW separation & SQLite storage.
 *  - 15–30s startup grace, automatic fail-safe reversion on stale telemetry/disconnect, and retryable flow reset.
 *  - Local-only RFC 1918 / loopback SSRF guard by default.
 */

import { EventEmitter } from "node:events";
import { isLocalLanHost, pinnedLocalHttpRequest } from "./mqtt-client.mjs";
import { resolveBoilerSpecs, computeBoilerCondensingEfficiency } from "./energy.mjs";
import {
  safeGetPath,
  isValidDotPath,
  fahrenheitToCelsius,
  celsiusToFahrenheit,
  isFahrenheitUnit,
} from "./thermostat-utils.mjs";

export const DEFAULT_HYDRONIC_TAU_HOURS = 10 / 60; // 10-min water/radiator loop emission lag
export const BOILER_BUS_PROTOCOLS = ["ems_esp", "opentherm", "ebusd", "ha_heat_source", "generic_json"];

/**
 * Exact energy-conserving 1st-order hydronic emitter buffer:
 *   dQ_emit/dt = (Q_burner_net - Q_emit) / tau_rad
 * Smooths 230V Relay-TPI burner bursts (e.g. 7.4 kW for 4.5m -> 0 kW for 10m) into realistic
 * radiator heat delivery into room air while strictly conserving total cycle energy.
 */
export function stepHydronicEmitterKw(prevEmitKw, burnerNetKw, dtHours, tauHours = DEFAULT_HYDRONIC_TAU_HOURS) {
  const prev = Number.isFinite(Number(prevEmitKw)) ? Math.max(0, Number(prevEmitKw)) : 0;
  const target = Number.isFinite(Number(burnerNetKw)) ? Math.max(0, Number(burnerNetKw)) : 0;
  const dt = Number.isFinite(Number(dtHours)) ? Math.max(0, Number(dtHours)) : 0;
  const tau = Number.isFinite(Number(tauHours)) && Number(tauHours) > 1e-4 ? Number(tauHours) : DEFAULT_HYDRONIC_TAU_HOURS;
  if (dt <= 0) return { nextEmitKw: prev, avgEmitKw: prev };
  const alpha = 1 - Math.exp(-dt / tau);
  const nextEmitKw = prev + alpha * (target - prev);
  // Exact integral average over [0, dt] for constant burnerNetKw: target + (prev - target) * (1 - exp(-dt/tau)) / (dt/tau)
  const ratio = dt / tau;
  const avgEmitKw = ratio > 1e-5
    ? target + (prev - target) * (alpha / ratio)
    : 0.5 * (prev + nextEmitKw);
  return {
    nextEmitKw: Math.max(0, nextEmitKw),
    avgEmitKw: Math.max(0, avgEmitKw),
  };
}

/**
 * Single-source-of-truth 30-minute boiler_telemetry slot aggregator shared by
 * FDD gas disaggregation, offline 14-day EKF identification, and adaptive physics calibration.
 */
export function aggregateBoilerTelemetrySlots(btRows = [], {
  energyCfg = {},
  protocol = "ems_esp",
  flatProfile = {},
} = {}) {
  const result = new Map();
  if (!Array.isArray(btRows) || btRows.length === 0) return result;

  const sorted = [...btRows]
    .filter((r) => r && Number.isFinite(Number(r.ts)))
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  if (sorted.length === 0) return result;

  const specs = resolveBoilerSpecs(energyCfg);
  const isOt = protocol === "opentherm";
  const defaultFlowC = Number.isFinite(Number(flatProfile?.boilerFlowTempC)) ? Number(flatProfile.boilerFlowTempC) : 55;
  const SLOT_MS = 30 * 60 * 1000;
  const slotAgg = new Map();

  for (let i = 0; i < sorted.length; i++) {
    const row = sorted[i];
    const ts = Number(row.ts);
    const slot = Math.floor(ts / SLOT_MS) * SLOT_MS;
    const nextDt = i + 1 < sorted.length ? Number(sorted[i + 1].ts) - ts : null;
    const prevDt = i > 0 ? ts - Number(sorted[i - 1].ts) : null;
    const rawDtMs = (nextDt != null && nextDt > 0 && nextDt <= 5 * 60 * 1000)
      ? nextDt
      : ((prevDt != null && prevDt > 0 && prevDt <= 5 * 60 * 1000) ? prevDt : 30000);
    const dtMs = Math.min(5 * 60 * 1000, Math.max(1000, rawDtMs));
    const dtHr = dtMs / 3600000;

    let a = slotAgg.get(slot);
    if (!a) {
      a = {
        n: 0,
        coveredMs: 0,
        h: 0,
        d: 0,
        chBurnMs: 0,
        dhwBurnMs: 0,
        chGrossKwh: 0,
        chNetKwh: 0,
        dhwGrossKwh: 0,
        dhwNetKwh: 0,
        flowSum: 0,
        flowCount: 0,
        exhaustSum: 0,
        exhaustCount: 0,
        effWeightedHr: 0,
        effHr: 0,
        dhwEffWeightedHr: 0,
        dhwEffHr: 0,
        nrgHeatDelta: 0,
        nrgHeatCount: 0,
        prevNrgHeat: null,
        nrgDhwDelta: 0,
        nrgDhwCount: 0,
        prevNrgDhw: null,
        heatStartsFirst: null,
        heatStartsLast: null,
      };
      slotAgg.set(slot, a);
    }
    a.n++;
    a.coveredMs += dtMs;

    const flowVal = numOrNull(row.flow_c ?? row.flowTempC);
    if (flowVal != null) {
      a.flowSum += flowVal;
      a.flowCount++;
    }
    const exhaustVal = numOrNull(row.exhaust_c ?? row.exhaustTempC);
    if (exhaustVal != null && exhaustVal > 5) {
      a.exhaustSum += exhaustVal;
      a.exhaustCount++;
    }

    const nrgHeatVal = numOrNull(row.nrg_heat_kwh ?? row.nrgHeatKwh);
    if (nrgHeatVal != null && nrgHeatVal >= 0) {
      if (a.prevNrgHeat != null) {
        const dNrg = nrgHeatVal - a.prevNrgHeat;
        // Ignore negative midnight counter resets or unrealistic single-tick jumps (> 4 kWh in <= 5m)
        if (dNrg >= 0 && dNrg <= 4.0) {
          a.nrgHeatDelta += dNrg;
          a.nrgHeatCount++;
        }
      }
      a.prevNrgHeat = nrgHeatVal;
    }

    const nrgDhwVal = numOrNull(row.nrg_dhw_kwh ?? row.nrgDhwKwh);
    if (nrgDhwVal != null && nrgDhwVal >= 0) {
      if (a.prevNrgDhw != null) {
        const dNrg = nrgDhwVal - a.prevNrgDhw;
        if (dNrg >= 0 && dNrg <= 4.5) {
          a.nrgDhwDelta += dNrg;
          a.nrgDhwCount++;
        }
      }
      a.prevNrgDhw = nrgDhwVal;
    }

    const startsVal = numOrNull(row.heat_starts ?? row.heatStarts);
    if (startsVal != null && startsVal >= 0) {
      if (a.heatStartsFirst == null) a.heatStartsFirst = startsVal;
      if (a.heatStartsLast == null || startsVal >= a.heatStartsLast) a.heatStartsLast = startsVal;
    }

    const pct = numOrNull(row.mod_pct ?? row.modulationPct);
    const clampedPct = pct != null ? clamp(pct, 0, 100) : null;
    const dhwActive = Boolean(row.dhw_active ?? row.dhwActive);
    const heatingActive = Boolean(row.heating_active ?? row.heatingActive);
    // On EMS-ESP, mod_pct === 0 means burner OFF (pump overrun / standby); on OpenTherm, 0% with active flame is minChKw.
    const burnerFiring = clampedPct == null || clampedPct > 0 || isOt;
    const effFlow = flowVal ?? defaultFlowC;
    const slotEff = specs.heatingSource === "gas_boiler"
      ? computeBoilerCondensingEfficiency(effFlow, {
          controlType: "modulating",
          regime: clampedPct != null && clampedPct < 40 ? "tpi_maintenance" : "nominal",
          loadRatio: clampedPct != null ? Math.max(0.15, clampedPct / 100) : 0.4,
        }) / 100
      : 1.0;

    if (dhwActive && burnerFiring) {
      a.d++;
      a.dhwBurnMs += dtMs;
      const grossKw = clampedPct != null
        ? (isOt
            ? specs.minChKw + ((specs.maxDhwKw - specs.minChKw) * clampedPct) / 100
            : Math.max(specs.minChKw, (specs.maxDhwKw * clampedPct) / 100))
        : specs.maxDhwKw * 0.7;
      a.dhwGrossKwh += grossKw * dtHr;
      a.dhwNetKwh += grossKw * slotEff * dtHr;
      a.dhwEffWeightedHr += slotEff * dtHr;
      a.dhwEffHr += dtHr;
    } else if (heatingActive && burnerFiring) {
      a.h++;
      a.chBurnMs += dtMs;
      const grossKw = clampedPct != null
        ? (isOt
            ? specs.minChKw + ((specs.maxChKw - specs.minChKw) * clampedPct) / 100
            : Math.max(specs.minChKw, (specs.maxChKw * clampedPct) / 100))
        : (specs.minChKw + specs.maxChKw) * 0.35;
      a.chGrossKwh += grossKw * dtHr;
      a.chNetKwh += grossKw * slotEff * dtHr;
      a.effWeightedHr += slotEff * dtHr;
      a.effHr += dtHr;
    }
  }

  for (const [slot, a] of slotAgg.entries()) {
    if (a.n <= 0) continue;
    const avgEff = a.effHr > 0 ? clamp(a.effWeightedHr / a.effHr, 0.72, 0.99) : 0.90;
    const avgDhwEff = a.dhwEffHr > 0 ? clamp(a.dhwEffWeightedHr / a.dhwEffHr, 0.72, 0.99) : 0.88;
    let chNetKwhEst = a.chNetKwh;
    let chKwhEst = a.chGrossKwh;
    let chEnergySource = "modulation";

    // Prefer fine-resolution (0.01 kWh) hardware nrg_heat_kwh deltas when cross-checked against modulation integration
    if (a.nrgHeatCount >= 2 && a.nrgHeatDelta > 0.01) {
      const modNet = a.chNetKwh;
      const consistent = modNet <= 0.08 || (a.nrgHeatDelta >= modNet * 0.55 - 0.08 && a.nrgHeatDelta <= modNet * 1.55 + 0.12);
      if (consistent) {
        chNetKwhEst = a.nrgHeatDelta;
        chKwhEst = a.nrgHeatDelta / avgEff;
        chEnergySource = "nrg_counter";
      }
    }

    let dhwNetKwhEst = a.dhwNetKwh;
    let dhwKwhEst = a.dhwGrossKwh;
    let dhwEnergySource = "modulation";
    if (a.nrgDhwCount >= 2 && a.nrgDhwDelta > 0.01) {
      const modDhwNet = a.dhwNetKwh;
      const consistentDhw = modDhwNet <= 0.08 || (a.nrgDhwDelta >= modDhwNet * 0.55 - 0.08 && a.nrgDhwDelta <= modDhwNet * 1.55 + 0.15);
      if (consistentDhw) {
        dhwNetKwhEst = a.nrgDhwDelta;
        dhwKwhEst = a.nrgDhwDelta / avgDhwEff;
        dhwEnergySource = "nrg_counter";
      }
    }

    const energySource = (chEnergySource === "nrg_counter" || dhwEnergySource === "nrg_counter")
      ? "nrg_counter"
      : "modulation";

    result.set(slot, {
      samples: a.n,
      coveredMs: Math.min(SLOT_MS, a.coveredMs),
      chBurnMs: Math.min(SLOT_MS, a.chBurnMs),
      dhwBurnMs: Math.min(SLOT_MS, a.dhwBurnMs),
      heatFrac: a.h / a.n,
      dhwFrac: a.d / a.n,
      hActive: a.h,
      dActive: a.d,
      chKwhEst,
      chNetKwhEst,
      dhwKwhEst,
      dhwNetKwhEst,
      avgEff,
      avgDhwEff,
      avgFlowC: a.flowCount > 0 ? Number((a.flowSum / a.flowCount).toFixed(1)) : null,
      avgExhaustC: a.exhaustCount > 0 ? Number((a.exhaustSum / a.exhaustCount).toFixed(1)) : null,
      heatStartsDelta: a.heatStartsFirst != null && a.heatStartsLast != null
        ? Math.max(0, Math.round(a.heatStartsLast - a.heatStartsFirst))
        : null,
      energySource,
      chEnergySource,
      dhwEnergySource,
    });
  }
  return result;
}

/**
 * Determine whether a 30-minute boiler_telemetry slot has sufficient live coverage
 * to override the simulated estimate. Completed 30-min slots require >= 20 min;
 * in-progress or window-clipped boundary slots require >= 60% of their active span (>= 1 min).
 */
export function isBoilerSlotCovered(btSlot, slotStartMs, winStartMs = null, winEndMs = null) {
  if (!btSlot || !Number.isFinite(Number(btSlot.coveredMs))) return false;
  const SLOT_MS = 30 * 60 * 1000;
  const sStart = Number(slotStartMs);
  const effStart = winStartMs != null && Number.isFinite(Number(winStartMs)) ? Math.max(sStart, Number(winStartMs)) : sStart;
  const effEnd = winEndMs != null && Number.isFinite(Number(winEndMs)) ? Math.min(sStart + SLOT_MS, Number(winEndMs)) : (sStart + SLOT_MS);
  const slotSpanMs = Math.max(60000, effEnd - effStart);
  const minCoverMs = slotSpanMs >= 29 * 60 * 1000
    ? 20 * 60 * 1000
    : Math.min(20 * 60 * 1000, Math.max(60000, slotSpanMs * 0.6));
  return Number(btSlot.coveredMs) >= minCoverMs;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function safeClampFlow(v, minF, maxF) {
  const rawMax = Number.isFinite(Number(maxF)) ? Number(maxF) : 68;
  const rawMin = Number.isFinite(Number(minF)) ? Number(minF) : 38;
  const hi = clamp(rawMax, 30, 80);
  const lo = Math.min(hi, Math.max(30, rawMin));
  return clamp(Number(v), lo, hi);
}

function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isTruthyFlag(v) {
  if (v === true || v === 1 || v === "1") return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "on" || s === "true" || s === "yes" || s === "active";
  }
  return false;
}

function isTruthyFaultField(v) {
  if (v == null || v === "" || v === false || v === 0) return false;
  if (isTruthyFlag(v)) return true;
  if (typeof v === "number") return Number.isFinite(v) && v > 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return ![
      "off", "0", "false", "no", "none", "ok", "normal",
      "no error", "no_error", "no fault", "no_fault", "healthy",
      "-", "--", "---", "unavailable", "unknown", "",
    ].includes(s);
  }
  return false;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Normal operating Worcester Bosch / Buderus / Junkers EMS & EMS-plus status codes (not faults)
const EMS_NORMAL_SERVICE_CODES = new Set([
  "0H", "=H", "-H", "~H", "0A", "0C", "0E", "0L", "0P", "0U", "0Y",
  "200", "201", "202", "203", "204", "205", "208", "265", "270", "283", "284", "305",
  "--", "---", "-", "",
]);

const HA_HEAT_SOURCE_ROLES = [
  ["flowTempEntity", "flowTemp"],
  ["returnTempEntity", "returnTemp"],
  ["modulationEntity", "modulation"],
  ["powerKwEntity", "powerKw"],
  ["thermalKwEntity", "thermalKw"],
  ["heatingActiveEntity", "heatingActive"],
  ["dhwActiveEntity", "dhwActive"],
  ["pressureEntity", "pressure"],
  ["faultEntity", "fault"],
  ["targetFlowEntity", "targetFlow"],
  ["exhaustTempEntity", "exhaustTemp"],
  ["pumpModEntity", "pumpMod"],
  ["heatStartsEntity", "heatStarts"],
];

const HA_HEATING_ON_STATES = new Set(["on", "true", "1", "yes", "active", "heating", "heat", "ch", "space_heating", "running"]);
const HA_DHW_ON_STATES = new Set(["on", "true", "1", "yes", "active", "dhw", "hot_water", "hot water", "hwc", "tap_water", "water", "charging", "legionella"]);

function sanitizeExhaustTemp(rawVal, burnerOn) {
  const ex = numOrNull(rawVal);
  return ex != null && (ex > 5 || (burnerOn && ex > 0)) ? ex : null;
}

function nonNegIntOrNull(v) {
  const n = numOrNull(v);
  return n != null && n >= 0 ? Math.round(n) : null;
}

function nonNegNumOrNull(v) {
  const n = numOrNull(v);
  return n != null && n >= 0 ? Number(n.toFixed(3)) : null;
}

function isHaUnavailable(v) {
  if (v === null || v === undefined || v === "") return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "" || s === "unavailable" || s === "unknown" || s === "none";
  }
  return false;
}

function unwrapHaEntry(entry) {
  if (entry && typeof entry === "object" && ("state" in entry || "attributes" in entry)) {
    return {
      entityId: String(entry.entityId || entry.entity_id || "").toLowerCase(),
      state: entry.state,
      attributes: entry.attributes && typeof entry.attributes === "object" ? entry.attributes : {},
    };
  }
  return { entityId: "", state: entry, attributes: {} };
}

function parseHaTempC(entry, { preferAttr = null, defaultUnit = "°C" } = {}) {
  if (entry == null) return null;
  const { entityId, state, attributes } = unwrapHaEntry(entry);
  if (isHaUnavailable(state)) return null;
  let rawVal = state;
  if (entityId.startsWith("climate.") && preferAttr && attributes[preferAttr] != null) {
    rawVal = attributes[preferAttr];
  }
  const n = numOrNull(rawVal);
  if (n == null) return null;
  const unit = attributes.unit_of_measurement || attributes.temperature_unit || defaultUnit;
  return isFahrenheitUnit(unit) ? fahrenheitToCelsius(n) : n;
}

function parseHaPowerKw(entry) {
  if (entry == null) return null;
  const { state, attributes } = unwrapHaEntry(entry);
  if (isHaUnavailable(state)) return null;
  const n = numOrNull(state);
  if (n == null || n < -0.05) return null;
  const rawUnit = String(attributes.unit_of_measurement || "kW").trim();
  const unit = rawUnit.toLowerCase();
  let kw = n;
  if (rawUnit === "MW") kw = n * 1000;
  else if (unit === "w" || unit === "watt" || unit === "watts") kw = n / 1000;
  else if (unit === "mw") kw = n / 1e6;
  return Number(Math.max(0, kw).toFixed(3));
}

function parseHaPressureBar(entry) {
  if (entry == null) return null;
  const { state, attributes } = unwrapHaEntry(entry);
  if (isHaUnavailable(state)) return null;
  const n = numOrNull(state);
  if (n == null) return null;
  const unit = String(attributes.unit_of_measurement || "bar").trim().toLowerCase();
  if (unit === "kpa") return Number((n / 100).toFixed(2));
  if (unit === "psi") return Number((n * 0.0689476).toFixed(2));
  if (unit === "mbar" || unit === "hpa") return Number((n / 1000).toFixed(2));
  return n;
}

function parseHaModeActive(entry, kind) {
  if (entry == null) return null;
  const { entityId, state, attributes } = unwrapHaEntry(entry);
  if (isHaUnavailable(state)) return null;
  if (entityId.startsWith("climate.") && kind === "heating" && attributes.hvac_action != null) {
    const act = String(attributes.hvac_action).trim().toLowerCase();
    return act === "heating" || act === "preheating";
  }
  if (typeof state === "boolean") return state;
  if (typeof state === "number") return state > 0;
  const s = String(state).trim().toLowerCase();
  return kind === "dhw" ? HA_DHW_ON_STATES.has(s) : HA_HEATING_ON_STATES.has(s);
}

function parseHaFaultCode(entry) {
  if (entry == null) return null;
  const { entityId, state } = unwrapHaEntry(entry);
  if (isHaUnavailable(state)) return null;
  if (entityId.startsWith("binary_sensor.")) {
    return isTruthyFlag(state) ? "HA_FAULT" : null;
  }
  return isTruthyFaultField(state) ? String(state).trim() : null;
}

const EBUSD_FIELD_PRIORITY = ["temp", "temp1", "press", "value", "0", "onoff", "state", "count", "power", "mod", "modulation", "status"];
const EBUSD_SENSOR_ERR_STATES = new Set(["err", "cutoff", "error"]);

function hasEbusdSensorError(obj) {
  if (!obj || typeof obj !== "object") return false;
  const directSensor = obj.sensor?.value ?? obj.sensor;
  if (typeof directSensor === "string" && EBUSD_SENSOR_ERR_STATES.has(directSensor.trim().toLowerCase())) {
    return true;
  }
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const child = obj[k];
    if (child && typeof child === "object" && !Array.isArray(child)) {
      const cname = typeof child.name === "string" ? child.name.trim().toLowerCase() : "";
      if (cname === "sensor") {
        const val = child.value;
        if (typeof val === "string" && EBUSD_SENSOR_ERR_STATES.has(val.trim().toLowerCase())) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractEbusdValue(entry) {
  if (entry == null) return null;
  if (typeof entry === "number" || typeof entry === "boolean") return entry;
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    if (trimmed.includes(";")) {
      const parts = trimmed.split(";").map((p) => p.trim());
      if (parts[1] && EBUSD_SENSOR_ERR_STATES.has(parts[1].toLowerCase())) return null;
      return parts[0] === "" || parts[0] === "-" ? null : parts[0];
    }
    return trimmed === "-" ? null : trimmed;
  }
  if (typeof entry === "object" && !Array.isArray(entry)) {
    const container = (entry.fields && typeof entry.fields === "object") ? entry.fields : entry;
    if (container === entry && Object.prototype.hasOwnProperty.call(entry, "value")) {
      return extractEbusdValue(entry.value);
    }
    if (hasEbusdSensorError(container)) return null;
    for (const k of EBUSD_FIELD_PRIORITY) {
      if (Object.prototype.hasOwnProperty.call(container, k)) {
        const v = extractEbusdValue(container[k]);
        if (v != null) return v;
      }
    }
    for (const k of Object.keys(container)) {
      if (FORBIDDEN_KEYS.has(k) || k === "sensor") continue;
      const child = container[k];
      if (child && typeof child === "object" && String(child.name || "").trim().toLowerCase() === "sensor") continue;
      const v = extractEbusdValue(child);
      if (v != null) return v;
    }
  }
  return null;
}

function collectEbusdMessages(raw, circuit = "bai") {
  const out = Object.create(null);
  const addObj = (obj, skipKeys = null) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (skipKeys && skipKeys.has(k.toLowerCase())) continue;
      out[k.toLowerCase()] = obj[k];
    }
  };
  const circLower = String(circuit || "bai").trim().toLowerCase() || "bai";
  addObj(raw, new Set(["global", "messages", circLower, "bai"]));
  if (raw.messages && typeof raw.messages === "object") addObj(raw.messages);
  const circKey = Object.keys(raw).find((k) => !FORBIDDEN_KEYS.has(k) && k.toLowerCase() === circLower);
  if (circKey && raw[circKey] && typeof raw[circKey] === "object") {
    addObj(raw[circKey], new Set(["messages"]));
    if (raw[circKey].messages && typeof raw[circKey].messages === "object") {
      addObj(raw[circKey].messages);
    }
  }
  return out;
}

function resolveSafeEndpointUrl(baseUrlObj, relativePath = "/") {
  const rel = String(relativePath || "/").trim() || "/";
  if (!rel.startsWith("/") || rel.startsWith("//") || rel.includes("\\") || rel.includes("..") || /%2e%2e/i.test(rel) || /[\r\n\0]/.test(rel)) {
    throw new Error(`Unsafe boiler bridge relative path "${rel}"`);
  }
  const resolved = new URL(rel, baseUrlObj);
  if (resolved.origin !== baseUrlObj.origin) {
    throw new Error("Boiler bridge path must stay on the same origin");
  }
  return resolved.toString();
}

function buildGenericCommandPayload(targetC, fieldMap = {}) {
  const fm = fieldMap && typeof fieldMap === "object" ? fieldMap : {};
  const tpl = typeof fm.commandTemplate === "string" ? fm.commandTemplate.trim() : "";
  if (tpl) {
    const rendered = tpl.replace(/\{\{\s*(?:flowTempC|value)\s*\}\}/g, String(targetC));
    try {
      JSON.parse(rendered);
      return { bodyStr: rendered, contentType: "application/json" };
    } catch {
      return { bodyStr: rendered, contentType: "text/plain" };
    }
  }
  const keyPath = typeof fm.commandKey === "string" ? fm.commandKey.trim() : "";
  if (keyPath && isValidDotPath(keyPath)) {
    const segs = keyPath.split(".");
    const root = {};
    let cur = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i];
      cur[seg] = {};
      cur = cur[seg];
    }
    cur[segs[segs.length - 1]] = targetC;
    return { bodyStr: JSON.stringify(root), contentType: "application/json" };
  }
  return { bodyStr: JSON.stringify({ value: targetC }), contentType: "application/json" };
}

function startHttpPollTimer(svc, cfg) {
  if (!cfg.baseUrl) return;
  const pollMs = Math.max(10000, Number(cfg.pollIntervalSec ?? 30) * 1000);
  svc.poll().catch(() => {});
  svc.timer = setInterval(() => svc.poll().catch(() => {}), pollMs);
  svc.timer.unref?.();
}

function subscribeBoilerMqttTopic(svc, topic) {
  if (!topic || !svc.mqtt) return;
  svc.mqtt.subscribe(topic);
  svc._subscribedMqttTopics.add(topic);
}

function subscribeExactJsonMqtt(svc, topic) {
  if (!topic || !svc.mqtt) return;
  subscribeBoilerMqttTopic(svc, topic);
  svc._mqttHandler = (rxTopic, payloadStr) => {
    if (rxTopic !== topic) return;
    try {
      const raw = JSON.parse(payloadStr);
      svc._ingest(raw);
    } catch {}
  };
  svc.mqtt.on("message", svc._mqttHandler);
}

/**
 * Unified 5-Protocol Adapter Table (`ems_esp`, `opentherm`, `ebusd`, `ha_heat_source`, `generic_json`).
 */
export const PROTOCOL_ADAPTERS = {
  ems_esp: {
    protocol: "ems_esp",
    normalize(raw, now) {
      // Note: curburnpow is 0-100% burner modulation; never let Stage-2 flag burngas2 mask it!
      const modulationPct = numOrNull(raw.curburnpow ?? raw.burnpow ?? raw.modulationPct);
      const burnerRaw = raw.burngas ?? raw.burner ?? raw.flame;
      const dhwRaw = raw.wwactive ?? raw.dhwactive ?? raw.tapwateractive ?? raw.dhw?.active;
      const heatRaw = raw.heatingactive ?? raw.heatingActive;
      const dhwActive = isTruthyFlag(dhwRaw);
      const burnerOn = burnerRaw != null
        ? (isTruthyFlag(burnerRaw) || Number(modulationPct ?? 0) > 0)
        : (Number(modulationPct ?? 0) > 0);
      const heatingActive = heatRaw != null
        ? isTruthyFlag(heatRaw)
        : Boolean(burnerOn && !dhwActive);
      const svcCode = raw.servicecode != null ? String(raw.servicecode).trim() : "";
      const isNormalServiceCode = EMS_NORMAL_SERVICE_CODES.has(svcCode.toUpperCase());
      const explicitFault = raw.faultCode != null && isTruthyFaultField(raw.faultCode)
        ? String(raw.faultCode).trim()
        : null;
      return {
        ts: now,
        protocol: "ems_esp",
        flowTempC: numOrNull(raw.curflowtemp ?? raw.flowtemp ?? raw.flowTempC),
        returnTempC: numOrNull(raw.rettemp ?? raw.returntemp ?? raw.returnTempC),
        selFlowTempC: numOrNull(raw.selflowtemp ?? raw.selFlowTempC),
        exhaustTempC: sanitizeExhaustTemp(raw.exhausttemp ?? raw.flueTempC ?? raw.exhaustTempC, burnerOn),
        pumpModPct: numOrNull(raw.heatingpumpmod ?? raw.pumpmod ?? raw.pumpModPct),
        gasMeterHeatKwh: numOrNull(raw.gasmeterheat ?? raw.gasMeterHeatKwh),
        gasMeterDhwKwh: numOrNull(raw.dhw?.gasmeter ?? raw.wwgasmeter ?? raw.gasMeterDhwKwh),
        nrgHeatKwh: numOrNull(raw.nrgheat ?? raw.nrgHeatKwh),
        nrgDhwKwh: numOrNull(raw.dhw?.nrg ?? raw.wwnrg ?? raw.nrgDhwKwh),
        heatStarts: nonNegIntOrNull(raw.heatstarts ?? raw.heatStarts),
        modulationPct,
        burnerOn,
        heatingActive,
        dhwActive,
        pressureBar: numOrNull(raw.syspress ?? raw.pressure ?? raw.pressureBar),
        faultCode: !isNormalServiceCode ? svcCode : explicitFault,
        elecKw: null,
        thermalKw: null,
      };
    },
    start(svc, cfg) {
      if (cfg.transport === "mqtt" && svc.mqtt) {
        subscribeExactJsonMqtt(svc, cfg.mqttTelemetryTopic || "ems-esp/boiler_data");
      } else {
        startHttpPollTimer(svc, cfg);
      }
    },
    async poll(svc, cfg) {
      if (!cfg.baseUrl) return null;
      const base = svc._validateLocalUrl(cfg.baseUrl);
      const headers = { Accept: "application/json" };
      if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
      // Inspect /api/system/info first so a disconnected physical EMS bus is caught immediately
      // instead of ingesting frozen cached /api/boiler snapshots forever.
      try {
        const infoUrl = resolveSafeEndpointUrl(base, "/api/system/info");
        const infoRes = await svc._httpRequest(infoUrl, { method: "GET", headers, timeoutMs: 4000 });
        if (infoRes.ok) {
          const sysInfo = await infoRes.json();
          const bus = sysInfo?.bus;
          if (bus && typeof bus === "object") {
            const rawStatus = bus.busStatus;
            svc.busStatus = rawStatus != null ? String(rawStatus).trim().toLowerCase() : null;
            svc.busRxQuality = numOrNull(bus.busRxLineQuality);
            svc.busTxQuality = numOrNull(bus.busTxLineQuality);
            const isBusDown = rawStatus === false || svc.busStatus === "disconnected" || svc.busStatus === "offline";
            if (isBusDown) {
              svc.busDisconnected = true;
              svc.lastError = "EMS bus disconnected on controller — check boiler bus wiring or boiler power";
              svc.checkFailSafe();
              return null;
            }
            if (svc.busStatus === "connected") {
              svc.busDisconnected = false;
            }
          }
        }
      } catch {
        // Tolerate minimal EMS-ESP mocks or firmware without /api/system/info
      }
      const url = resolveSafeEndpointUrl(base, "/api/boiler");
      const res = await svc._httpRequest(url, { method: "GET", headers, timeoutMs: 5000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return svc._ingest(await res.json());
    },
    async writeFlow(svc, cfg, targetC) {
      if (cfg.transport === "mqtt" && svc.mqtt?.connected) {
        const cmdTopic = cfg.mqttCommandTopic || "ems-esp/boiler/selflowtemp";
        svc.mqtt.publish(cmdTopic, String(targetC));
        return { ok: true };
      }
      if (cfg.baseUrl) {
        const base = svc._validateLocalUrl(cfg.baseUrl);
        const url = resolveSafeEndpointUrl(base, "/api/boiler/selflowtemp");
        const headers = { "Content-Type": "application/json" };
        if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
        const res = await svc._httpRequest(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ value: targetC }),
          timeoutMs: 5000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { ok: true };
      }
      return { ok: false, reason: "No boiler transport connected" };
    },
  },

  opentherm: {
    protocol: "opentherm",
    normalize(raw, now) {
      const modulationPct = numOrNull(raw.modulationPct ?? raw.rel_mod_level ?? raw.modulation);
      const rawBurner = raw.burnerOn ?? raw.flame ?? raw.flame_on;
      const burnerOn = rawBurner != null ? isTruthyFlag(rawBurner) : (Number(modulationPct ?? 0) > 0);
      const rawDhw = raw.dhwActive ?? raw.dhw_active ?? raw.dhw_mode;
      const dhwActive = isTruthyFlag(rawDhw);
      const rawHeat = raw.heatingActive ?? raw.ch_active ?? raw.ch_mode;
      const heatingActive = rawHeat != null
        ? isTruthyFlag(rawHeat)
        : Boolean(burnerOn && !dhwActive);
      const rawFaultCode = raw.faultCode ?? raw.oem_fault;
      const cleanFaultCode = rawFaultCode != null && isTruthyFaultField(rawFaultCode)
        ? String(rawFaultCode).trim()
        : (isTruthyFaultField(raw.fault) ? "OT_FAULT" : null);
      return {
        ts: now,
        protocol: "opentherm",
        flowTempC: numOrNull(raw.flowTempC ?? raw.boiler_temp ?? raw.tBoiler ?? raw.ch_temp),
        returnTempC: numOrNull(raw.returnTempC ?? raw.return_temp ?? raw.tRet),
        selFlowTempC: numOrNull(raw.selFlowTempC ?? raw.ch_setpoint ?? raw.tSet),
        exhaustTempC: sanitizeExhaustTemp(raw.exhaustTempC ?? raw.exhaust_temp ?? raw.tExhaust, burnerOn),
        pumpModPct: numOrNull(raw.pumpModPct ?? raw.pump_mod),
        gasMeterHeatKwh: numOrNull(raw.gasMeterHeatKwh),
        gasMeterDhwKwh: numOrNull(raw.gasMeterDhwKwh),
        nrgHeatKwh: numOrNull(raw.nrgHeatKwh),
        nrgDhwKwh: numOrNull(raw.nrgDhwKwh),
        heatStarts: nonNegIntOrNull(raw.heatStarts ?? raw.burner_starts),
        modulationPct,
        burnerOn,
        heatingActive,
        dhwActive,
        pressureBar: numOrNull(raw.pressureBar ?? raw.ch_pressure ?? raw.pressure),
        faultCode: cleanFaultCode,
        elecKw: null,
        thermalKw: null,
      };
    },
    start(svc, cfg) {
      if (cfg.transport === "mqtt" && svc.mqtt) {
        const topic = (cfg.mqttTelemetryTopic && cfg.mqttTelemetryTopic !== "ems-esp/boiler_data")
          ? cfg.mqttTelemetryTopic
          : "opentherm/status";
        subscribeExactJsonMqtt(svc, topic);
      } else {
        startHttpPollTimer(svc, cfg);
      }
    },
    async poll(svc, cfg) {
      if (!cfg.baseUrl) return null;
      const base = svc._validateLocalUrl(cfg.baseUrl);
      const url = resolveSafeEndpointUrl(base, "/api/status");
      const headers = { Accept: "application/json" };
      if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
      const res = await svc._httpRequest(url, { method: "GET", headers, timeoutMs: 5000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return svc._ingest(await res.json());
    },
    async writeFlow(svc, cfg, targetC) {
      if (cfg.transport === "mqtt" && svc.mqtt?.connected) {
        const cmdTopic = (cfg.mqttCommandTopic && cfg.mqttCommandTopic !== "ems-esp/boiler/selflowtemp")
          ? cfg.mqttCommandTopic
          : "opentherm/cmd/ch_setpoint";
        svc.mqtt.publish(cmdTopic, String(targetC));
        return { ok: true };
      }
      if (cfg.baseUrl) {
        const base = svc._validateLocalUrl(cfg.baseUrl);
        const url = resolveSafeEndpointUrl(base, "/api/ch_setpoint");
        const headers = { "Content-Type": "application/json" };
        if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
        const res = await svc._httpRequest(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ value: targetC }),
          timeoutMs: 5000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { ok: true };
      }
      return { ok: false, reason: "No boiler transport connected" };
    },
  },

  ebusd: {
    protocol: "ebusd",
    normalize(raw, now, opts = {}) {
      const msgs = collectEbusdMessages(raw, opts.circuit || "bai");
      const getVal = (...names) => {
        for (const name of names) {
          const key = name.toLowerCase();
          if (key in msgs) {
            const val = extractEbusdValue(msgs[key]);
            if (val != null) return val;
          }
        }
        return null;
      };
      const modulationPct = numOrNull(getVal("Modulation", "ModulationTempDesired", "CompressorModulation", "ModulationLevel", "ModulationTemp", "modulationPct"));
      const flameRaw = getVal("Flame", "Burner", "Compressor", "burnerOn");
      const dhwRaw = getVal("HwcActive", "DhwActive", "WaterActive", "HwcDemand", "dhwActive");
      const heatRaw = getVal("HeatingActive", "ChActive", "HcActive", "heatingActive");
      const dhwActive = isTruthyFlag(dhwRaw);
      const explicitHeat = heatRaw != null ? isTruthyFlag(heatRaw) : null;
      const burnerOn = flameRaw != null
        ? isTruthyFlag(flameRaw)
        : Boolean(explicitHeat || dhwActive || Number(modulationPct ?? 0) > 0);
      const heatingActive = explicitHeat !== null
        ? explicitHeat
        : Boolean(burnerOn && !dhwActive);
      const rawFault = getVal("FaultCode", "ErrorCode", "StatusError", "Fault", "faultCode");
      const faultCode = rawFault != null && isTruthyFaultField(rawFault)
        ? String(rawFault).trim()
        : null;
      return {
        ts: now,
        protocol: "ebusd",
        flowTempC: numOrNull(getVal("FlowTemp", "FlowTempSensor", "Hc1FlowTemp", "ActualFlowTemp", "flowTempC")),
        returnTempC: numOrNull(getVal("ReturnTemp", "ReturnTempSensor", "returnTempC")),
        selFlowTempC: numOrNull(getVal("FlowTempDesired", "Hc1FlowTempDesired", "SetModeFlowTempDesired", "selFlowTempC")),
        exhaustTempC: sanitizeExhaustTemp(getVal("ExhaustTemp", "FlueTemp", "exhaustTempC"), burnerOn),
        pumpModPct: numOrNull(getVal("PumpPower", "PumpMod", "pumpModPct")),
        gasMeterHeatKwh: nonNegNumOrNull(getVal("GasMeterHeatKwh", "gasMeterHeatKwh")),
        gasMeterDhwKwh: nonNegNumOrNull(getVal("GasMeterDhwKwh", "gasMeterDhwKwh")),
        nrgHeatKwh: nonNegNumOrNull(getVal("EnergyHeatKwh", "nrgHeatKwh")),
        nrgDhwKwh: nonNegNumOrNull(getVal("EnergyDhwKwh", "nrgDhwKwh")),
        heatStarts: nonNegIntOrNull(getVal("HeatingStarts", "BurnerStarts", "CompressorStarts", "heatStarts")),
        modulationPct: modulationPct != null ? clamp(modulationPct, 0, 100) : null,
        burnerOn,
        heatingActive,
        dhwActive,
        pressureBar: numOrNull(getVal("WaterPressure", "Pressure", "pressureBar")),
        faultCode,
        elecKw: null,
        thermalKw: null,
      };
    },
    start(svc, cfg) {
      if (cfg.transport === "mqtt") {
        if (!svc.mqtt) return;
        const prefix = String(cfg.ebusdTopicPrefix || "ebusd").trim().replace(/\/+$/, "") || "ebusd";
        const circuit = String(cfg.ebusdCircuit || "bai").trim().replace(/^\/+|\/+$/g, "") || "bai";
        const defaultTopic = `${prefix}/${circuit}/#`;
        const topic = (cfg.mqttTelemetryTopic && cfg.mqttTelemetryTopic !== "ems-esp/boiler_data")
          ? cfg.mqttTelemetryTopic
          : defaultTopic;
        if (topic.endsWith("/#")) {
          const basePrefix = topic.slice(0, -1);
          const signalTopic = topic === defaultTopic ? `${prefix}/global/signal` : null;
          svc._ebusdMqttState = Object.create(null);
          subscribeBoilerMqttTopic(svc, topic);
          if (signalTopic) subscribeBoilerMqttTopic(svc, signalTopic);
          svc._mqttHandler = (rxTopic, payloadStr) => {
            if (signalTopic && rxTopic === signalTopic) {
              const rawSig = String(payloadStr ?? "").trim().toLowerCase();
              const hasSignal = rawSig === "true" || rawSig === "1" || rawSig === "on";
              svc.busStatus = hasSignal ? "connected" : "disconnected";
              if (!hasSignal) {
                svc.busDisconnected = true;
                svc.lastError = "eBUS signal lost on ebusd — check boiler bus wiring or boiler power";
                svc.checkFailSafe();
              } else {
                svc.busDisconnected = false;
              }
              return;
            }
            if (!rxTopic.startsWith(basePrefix)) return;
            const sub = rxTopic.slice(basePrefix.length);
            if (!sub || sub.includes("/") || FORBIDDEN_KEYS.has(sub)) return;
            let parsed = String(payloadStr ?? "").trim();
            try {
              parsed = JSON.parse(parsed);
            } catch {}
            svc._ebusdMqttState[sub] = parsed;
            svc._ingest(svc._ebusdMqttState);
          };
          svc.mqtt.on("message", svc._mqttHandler);
        } else {
          subscribeExactJsonMqtt(svc, topic);
        }
      } else {
        startHttpPollTimer(svc, cfg);
      }
    },
    async poll(svc, cfg) {
      if (!cfg.baseUrl) return null;
      const base = svc._validateLocalUrl(cfg.baseUrl);
      const url = resolveSafeEndpointUrl(base, "/data");
      const headers = { Accept: "application/json" };
      if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
      const res = await svc._httpRequest(url, { method: "GET", headers, timeoutMs: 5000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.global && typeof json.global === "object" && "signal" in json.global) {
        const hasSignal = Boolean(json.global.signal);
        svc.busStatus = hasSignal ? "connected" : "disconnected";
        if (!hasSignal) {
          svc.busDisconnected = true;
          svc.lastError = "eBUS signal lost on ebusd — check boiler bus wiring or boiler power";
          svc.checkFailSafe();
          return null;
        }
        svc.busDisconnected = false;
      }
      return svc._ingest(json);
    },
    async writeFlow(svc, cfg, targetC) {
      const prefix = String(cfg.ebusdTopicPrefix || "ebusd").trim().replace(/\/+$/, "") || "ebusd";
      const circuit = String(cfg.ebusdCircuit || "bai").trim().replace(/^\/+|\/+$/g, "") || "bai";
      if (cfg.transport === "mqtt") {
        if (!svc.mqtt?.connected) return { ok: false, reason: "No boiler transport connected" };
        const cmdTopic = (cfg.mqttCommandTopic && cfg.mqttCommandTopic !== "ems-esp/boiler/selflowtemp")
          ? cfg.mqttCommandTopic
          : `${prefix}/${circuit}/FlowTempDesired/set`;
        svc.mqtt.publish(cmdTopic, String(targetC));
        return { ok: true };
      }
      if (cfg.baseUrl) {
        const base = svc._validateLocalUrl(cfg.baseUrl);
        const url = resolveSafeEndpointUrl(base, `/data/${encodeURIComponent(circuit)}/FlowTempDesired`);
        const headers = { "Content-Type": "application/json" };
        if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
        const res = await svc._httpRequest(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ value: targetC }),
          timeoutMs: 5000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { ok: true };
      }
      return { ok: false, reason: "No boiler transport connected" };
    },
  },

  ha_heat_source: {
    protocol: "ha_heat_source",
    normalize(raw, now, opts = {}) {
      const defaultUnit = opts.temperatureUnit || "°C";
      const flowTempC = parseHaTempC(raw.flowTemp ?? raw.flowTempC, { preferAttr: "current_temperature", defaultUnit });
      const returnTempC = parseHaTempC(raw.returnTemp ?? raw.returnTempC, { defaultUnit });
      const selFlowTempC = parseHaTempC(raw.targetFlow ?? raw.selFlowTempC, { preferAttr: "temperature", defaultUnit });
      const modEntry = unwrapHaEntry(raw.modulation ?? raw.modulationPct);
      const rawMod = isHaUnavailable(modEntry.state) ? null : numOrNull(modEntry.state);
      const modulationPct = rawMod != null ? clamp(rawMod, 0, 100) : null;
      const elecKw = parseHaPowerKw(raw.powerKw ?? raw.elecKw);
      const thermalKw = parseHaPowerKw(raw.thermalKw);
      const explicitDhw = parseHaModeActive(raw.dhwActive ?? raw.dhw_active, "dhw");
      const explicitHeat = parseHaModeActive(raw.heatingActive ?? raw.heating_active, "heating");
      const dhwActive = Boolean(explicitDhw);
      const powerIndicatesRun = (thermalKw != null && thermalKw > 0.15) || (elecKw != null && elecKw > 0.2);
      const modIndicatesRun = modulationPct != null && modulationPct > 0;
      let burnerOn;
      let heatingActive;
      if (explicitHeat !== null) {
        heatingActive = Boolean(explicitHeat);
        burnerOn = Boolean(heatingActive || dhwActive || modIndicatesRun);
      } else if (explicitDhw !== null) {
        burnerOn = Boolean(dhwActive || modIndicatesRun || powerIndicatesRun);
        heatingActive = Boolean(burnerOn && !dhwActive);
      } else {
        burnerOn = Boolean(modIndicatesRun || powerIndicatesRun);
        heatingActive = Boolean(burnerOn && !dhwActive);
      }
      const pumpEntry = unwrapHaEntry(raw.pumpMod ?? raw.pumpModPct);
      const pumpModPct = isHaUnavailable(pumpEntry.state) ? null : numOrNull(pumpEntry.state);
      const startsEntry = unwrapHaEntry(raw.heatStarts);
      const heatStarts = isHaUnavailable(startsEntry.state) ? null : nonNegIntOrNull(startsEntry.state);
      const exhaustTempC = sanitizeExhaustTemp(
        parseHaTempC(raw.exhaustTemp ?? raw.exhaustTempC, { defaultUnit }),
        burnerOn
      );
      return {
        ts: now,
        protocol: "ha_heat_source",
        flowTempC,
        returnTempC,
        selFlowTempC,
        exhaustTempC,
        pumpModPct: pumpModPct != null ? clamp(pumpModPct, 0, 100) : null,
        gasMeterHeatKwh: null,
        gasMeterDhwKwh: null,
        nrgHeatKwh: null,
        nrgDhwKwh: null,
        heatStarts,
        modulationPct,
        burnerOn,
        heatingActive,
        dhwActive,
        pressureBar: parseHaPressureBar(raw.pressure ?? raw.pressureBar),
        faultCode: parseHaFaultCode(raw.fault ?? raw.faultCode),
        elecKw,
        thermalKw,
      };
    },
    start(svc, cfg) {
      if (!svc.haBridge) return;
      const entityIds = svc._getHaEntityIds(cfg);
      svc.haBridge.setSubscribedEntities?.("boiler_bus", entityIds);
      if (entityIds.length === 0) return;
      const entitySet = new Set(entityIds);
      svc._haSnapshot.clear();
      let maxCachedTs = 0;
      for (const id of entityIds) {
        const cached = svc.haBridge.getEntityState?.(id);
        if (cached && !cached.missing && !isHaUnavailable(cached.state)) {
          svc._haSnapshot.set(id, cached);
          const cts = Number(cached.ts ?? cached.updatedAt ?? 0);
          if (Number.isFinite(cts) && cts > maxCachedTs) maxCachedTs = cts;
        }
      }
      svc._haHandler = (payload) => {
        if (!payload?.entityId) return;
        const id = String(payload.entityId).trim().toLowerCase();
        if (!entitySet.has(id)) return;
        if (payload.missing || isHaUnavailable(payload.state)) {
          svc._haSnapshot.delete(id);
          if (svc.latest) {
            const preservedTs = svc.latest.ts;
            const updated = normalizeBoilerTelemetry(svc._buildHaRawPayload(), "ha_heat_source", preservedTs, {
              temperatureUnit: svc.haBridge?.temperatureUnit || "°C",
            });
            if (updated) svc.latest = updated;
          }
          if (svc._haSnapshot.size === 0) {
            svc.checkFailSafe(payload.ts || Date.now());
          }
          return;
        }
        svc._haSnapshot.set(id, payload);
        svc._ingest(svc._buildHaRawPayload(), payload.ts || Date.now());
      };
      svc.haBridge.on("entity_state", svc._haHandler);
      const staleMs = Math.max(30000, Number(cfg.staleAfterSec ?? 120) * 1000);
      const now = Date.now();
      const seedTs = maxCachedTs > 0 ? maxCachedTs : now;
      if (svc._haSnapshot.size > 0 && (now - seedTs) <= staleMs) {
        svc._ingest(svc._buildHaRawPayload(), seedTs);
      }
    },
    async poll(svc, cfg) {
      if (!svc.haBridge) return null;
      const ok = await svc.haBridge.poll();
      if (!ok) {
        svc.lastError = svc.haBridge.lastError || "Home Assistant heat-source poll failed";
        svc.checkFailSafe();
        return null;
      }
      if (svc._getHaEntityIds(cfg).length > 0 && svc._haSnapshot.size === 0) {
        svc.lastError = svc.haBridge.lastError || "All configured Home Assistant heat-source entities are unavailable";
        svc.checkFailSafe();
        return null;
      }
      return svc.latest;
    },
    async writeFlow(svc, cfg, targetC) {
      if (!svc.haBridge) return { ok: false, reason: "No boiler transport connected" };
      const targetEntity = String(cfg.haEntities?.targetFlowEntity || "").trim().toLowerCase();
      if (!targetEntity) return { ok: false, reason: "No HA targetFlowEntity configured" };
      const dotIdx = targetEntity.indexOf(".");
      const domain = dotIdx > 0 ? targetEntity.slice(0, dotIdx) : "";
      const cached = svc._haSnapshot.get(targetEntity) || svc.haBridge.getEntityState?.(targetEntity);
      const unitHint = cached?.attributes?.unit_of_measurement || cached?.attributes?.temperature_unit || svc.haBridge.temperatureUnit;
      const writeVal = isFahrenheitUnit(unitHint) ? Math.round(celsiusToFahrenheit(targetC)) : targetC;
      if (domain === "number" || domain === "input_number") {
        await svc.haBridge.callService(domain, "set_value", { entity_id: targetEntity, value: writeVal });
        return { ok: true };
      }
      if (domain === "climate") {
        await svc.haBridge.callService("climate", "set_temperature", { entity_id: targetEntity, temperature: writeVal });
        return { ok: true };
      }
      return { ok: false, reason: `Unsupported HA targetFlowEntity domain "${domain}"` };
    },
  },

  generic_json: {
    protocol: "generic_json",
    normalize(raw, now, opts = {}) {
      const fm = opts.fieldMap && typeof opts.fieldMap === "object" ? opts.fieldMap : {};
      const readField = (mapKey, fallbacks = []) => {
        if (typeof fm[mapKey] === "string" && fm[mapKey].trim()) {
          return safeGetPath(raw, fm[mapKey]);
        }
        for (const k of fallbacks) {
          if (Object.prototype.hasOwnProperty.call(raw, k) && raw[k] !== undefined) {
            return raw[k];
          }
        }
        return undefined;
      };
      const rawMod = numOrNull(readField("modulationPath", ["modulationPct", "modulation"]));
      const modulationPct = rawMod != null ? clamp(rawMod, 0, 100) : null;
      const elecKw = nonNegNumOrNull(readField("powerKwPath", ["elecKw", "powerKw"]));
      const thermalKw = nonNegNumOrNull(readField("thermalKwPath", ["thermalKw"]));
      const burnerRaw = readField("burnerOnPath", ["burnerOn", "flame"]);
      const dhwRaw = readField("dhwActivePath", ["dhwActive", "dhw_active"]);
      const heatRaw = readField("heatingActivePath", ["heatingActive", "heating_active"]);
      const dhwActive = isTruthyFlag(dhwRaw);
      const explicitHeat = heatRaw !== undefined && heatRaw !== null ? isTruthyFlag(heatRaw) : null;
      const powerIndicatesRun = (thermalKw != null && thermalKw > 0.15) || (elecKw != null && elecKw > 0.2);
      const burnerOn = burnerRaw !== undefined && burnerRaw !== null
        ? isTruthyFlag(burnerRaw)
        : Boolean(explicitHeat || dhwActive || (modulationPct != null && modulationPct > 0) || powerIndicatesRun);
      const heatingActive = explicitHeat !== null
        ? explicitHeat
        : Boolean(burnerOn && !dhwActive);
      const rawFault = readField("faultCodePath", ["faultCode", "fault"]);
      const faultCode = rawFault != null && isTruthyFaultField(rawFault)
        ? String(rawFault).trim()
        : null;
      return {
        ts: now,
        protocol: "generic_json",
        flowTempC: numOrNull(readField("flowTempPath", ["flowTempC", "flow_temp"])),
        returnTempC: numOrNull(readField("returnTempPath", ["returnTempC", "return_temp"])),
        selFlowTempC: numOrNull(readField("selFlowTempPath", ["selFlowTempC", "targetFlowC"])),
        exhaustTempC: sanitizeExhaustTemp(readField("exhaustTempPath", ["exhaustTempC"]), burnerOn),
        pumpModPct: numOrNull(readField("pumpModPath", ["pumpModPct"])),
        gasMeterHeatKwh: nonNegNumOrNull(readField("gasMeterHeatKwhPath", ["gasMeterHeatKwh"])),
        gasMeterDhwKwh: nonNegNumOrNull(readField("gasMeterDhwKwhPath", ["gasMeterDhwKwh"])),
        nrgHeatKwh: nonNegNumOrNull(readField("nrgHeatKwhPath", ["nrgHeatKwh"])),
        nrgDhwKwh: nonNegNumOrNull(readField("nrgDhwKwhPath", ["nrgDhwKwh"])),
        heatStarts: nonNegIntOrNull(readField("heatStartsPath", ["heatStarts"])),
        modulationPct,
        burnerOn,
        heatingActive,
        dhwActive,
        pressureBar: numOrNull(readField("pressurePath", ["pressureBar", "pressure"])),
        faultCode,
        elecKw,
        thermalKw,
      };
    },
    start(svc, cfg) {
      if (cfg.transport === "mqtt") {
        if (!svc.mqtt) return;
        const rawTopic = String(cfg.mqttTelemetryTopic || "").trim();
        const topic = rawTopic && rawTopic !== "ems-esp/boiler_data" ? rawTopic : "";
        if (topic) subscribeExactJsonMqtt(svc, topic);
      } else {
        startHttpPollTimer(svc, cfg);
      }
    },
    async poll(svc, cfg) {
      if (!cfg.baseUrl) return null;
      const base = svc._validateLocalUrl(cfg.baseUrl);
      const telPath = String(cfg.fieldMap?.telemetryPath || "").trim();
      const url = telPath ? resolveSafeEndpointUrl(base, telPath) : base.toString();
      const headers = { Accept: "application/json" };
      if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
      const res = await svc._httpRequest(url, { method: "GET", headers, timeoutMs: 5000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return svc._ingest(await res.json());
    },
    async writeFlow(svc, cfg, targetC) {
      const fm = cfg.fieldMap || {};
      const keyPath = typeof fm.commandKey === "string" ? fm.commandKey.trim() : "";
      if (keyPath && !isValidDotPath(keyPath)) {
        return { ok: false, reason: "Unsafe generic_json commandKey" };
      }
      const { bodyStr, contentType } = buildGenericCommandPayload(targetC, fm);
      if (cfg.transport === "mqtt") {
        if (!svc.mqtt?.connected) return { ok: false, reason: "No boiler transport connected" };
        const rawTopic = String(cfg.mqttCommandTopic || "").trim();
        const cmdTopic = rawTopic && rawTopic !== "ems-esp/boiler/selflowtemp" ? rawTopic : "";
        if (!cmdTopic) return { ok: false, reason: "No generic_json mqttCommandTopic configured" };
        const pubPayload = (fm.commandTemplate || keyPath) ? bodyStr : String(targetC);
        svc.mqtt.publish(cmdTopic, pubPayload);
        return { ok: true };
      }
      if (cfg.baseUrl) {
        const cmdPath = String(fm.commandPath || "").trim();
        if (!cmdPath) return { ok: false, reason: "No generic_json commandPath configured" };
        const base = svc._validateLocalUrl(cfg.baseUrl);
        const url = resolveSafeEndpointUrl(base, cmdPath);
        const method = String(fm.commandMethod || "POST").toUpperCase() === "PUT" ? "PUT" : "POST";
        const headers = { "Content-Type": contentType };
        if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
        const res = await svc._httpRequest(url, {
          method,
          headers,
          body: bodyStr,
          timeoutMs: 5000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { ok: true };
      }
      return { ok: false, reason: "No boiler transport connected" };
    },
  },
};

/**
 * Closed-loop Inverse-EN442 Optimal Boiler Flow Temperature Calculator.
 *
 * Given target indoor temp, outdoor temp, heat demand ratio u in [0, 1], building HTC,
 * wind heat-loss multiplier, and rated radiator output at ΔT=50K, computes the lowest
 * condensing-safe flow temperature sufficient to meet the required heat output using LMTD inversion:
 *   Q_req = HTC * windMult * max(2, T_room - T_out) * (0.70 + 0.90 * u)   (covers >= 1.0 * steadyLoss at u >= 0.34)
 *   ΔT_ln = 50 * (Q_req / Q_rad50)^(1 / 1.3)
 */
export function computeOptimalFlowTempC({
  roomTempC = 20.0,
  outdoorTempC = 5.0,
  demandRatio = 0.5,
  requiredKw = null,
  htcWPerK = 115,
  windMult = 1.0,
  radiatorRatedKwAtDt50 = 6.5,
  minFlowC = 38,
  maxFlowC = 68,
  radDeltaTC = 11,
} = {}) {
  const hasDirectKw = requiredKw != null && Number.isFinite(Number(requiredKw));
  const wMult = clamp(Number.isFinite(Number(windMult)) ? Number(windMult) : 1.0, 0.85, 2.0);
  const u = clamp(Number(demandRatio ?? 0), 0, 1);
  if ((hasDirectKw && Number(requiredKw) <= 0.05) || (!hasDirectKw && u <= 0.02)) {
    const idleFlow = Math.round(safeClampFlow(minFlowC, minFlowC, maxFlowC));
    return {
      flowTempC: idleFlow,
      estReturnTempC: Math.round(Math.max(Number(roomTempC) + 0.5, idleFlow - radDeltaTC * 0.4)),
      condensing: true,
      requiredKw: 0,
      windMult: Number(wMult.toFixed(2)),
    };
  }
  const deltaHome = Math.max(2, Number(roomTempC) - Number(outdoorTempC));
  const steadyLossKw = (Math.max(30, Number(htcWPerK)) * wMult * deltaHome) / 1000;
  // Direct net kW from eMPC or thermal-mass ramp (avoids double-counting steadyLossKw) OR wind/weather-compensated demandRatio
  const reqKw = hasDirectKw ? Math.max(0.1, Number(requiredKw)) : steadyLossKw * (0.70 + 0.90 * u);
  const ratio = clamp(reqKw / Math.max(1.5, Number(radiatorRatedKwAtDt50)), 0.08, 1.35);
  const dtLmtd = 50 * Math.pow(ratio, 1 / 1.3);
  const effDeltaT = radDeltaTC * clamp(0.5 + 0.5 * ratio, 0.45, 1.0);
  // Invert LMTD = effDeltaT / ln((dt1) / (dt1 - effDeltaT)) => dt1 = effDeltaT / (1 - exp(-effDeltaT / dtLmtd))
  const denom = 1 - Math.exp(-effDeltaT / Math.max(2, dtLmtd));
  const dt1 = denom > 1e-4 ? (effDeltaT / denom) : (dtLmtd + effDeltaT * 0.5);
  const rawFlow = Number(roomTempC) + dt1;
  const flowTempC = Math.round(safeClampFlow(rawFlow, minFlowC, maxFlowC));
  const estReturnTempC = Number(Math.max(Number(roomTempC) + 0.5, flowTempC - effDeltaT).toFixed(1));

  return {
    flowTempC,
    estReturnTempC,
    condensing: estReturnTempC < 54.0,
    requiredKw: Number(reqKw.toFixed(2)),
    windMult: Number(wMult.toFixed(2)),
  };
}

/**
 * Normalize raw telemetry across all 5 supported boiler & heat-pump bus protocols:
 * `ems_esp`, `opentherm`, `ebusd`, `ha_heat_source`, and `generic_json`.
 */
export function normalizeBoilerTelemetry(raw = {}, protocol = "ems_esp", now = Date.now(), options = {}) {
  if (!raw || typeof raw !== "object") return null;
  const protoKey = String(protocol || "ems_esp").trim().toLowerCase();
  const adapter = PROTOCOL_ADAPTERS[protoKey] || PROTOCOL_ADAPTERS.ems_esp;
  return adapter.normalize(raw, now, options);
}

/**
 * Local 5-Protocol Boiler & Heat-Pump Bus Service with shared startup grace & fail-safe reversion.
 */
export class BoilerBusService extends EventEmitter {
  constructor({
    getConfig,
    db = null,
    mqtt = null,
    haBridge = null,
    fetchImpl = globalThis.fetch,
    onPersistCommandedFlow = null,
  } = {}) {
    super();
    this.getConfig = getConfig;
    this.db = db;
    this.mqtt = mqtt;
    this.haBridge = haBridge;
    this.fetchImpl = fetchImpl;
    this.onPersistCommandedFlow = onPersistCommandedFlow;
    this.timer = null;
    this.failSafeTimer = null;
    this.startedAt = null;
    this.latest = null;
    this.lastPersistedAt = 0;
    this.lastPersistedKey = "";
    this.lastCommandedFlowC = null;
    this.lastCommandAt = null;
    this._commandGen = 0;
    this.failSafeReverted = false;
    this.pendingFailSafeReset = false;
    this._failSafeResetInFlight = false;
    this._lastFailSafeAttemptAt = 0;
    this.lastError = null;
    this.busStatus = null;
    this.busDisconnected = false;
    this.busRxQuality = null;
    this.busTxQuality = null;
    this._mqttHandler = null;
    this._subscribedMqttTopics = new Set();
    this._haHandler = null;
    this._haSnapshot = new Map();
    this._ebusdMqttState = Object.create(null);
  }

  _cfg() {
    return this.getConfig?.()?.bridges?.boilerBus || {};
  }

  _adapter(cfg = this._cfg()) {
    const key = String(cfg.protocol || "ems_esp").trim().toLowerCase();
    return PROTOCOL_ADAPTERS[key] || PROTOCOL_ADAPTERS.ems_esp;
  }

  _getHaEntityIds(cfg = this._cfg()) {
    const entities = cfg.haEntities && typeof cfg.haEntities === "object" ? cfg.haEntities : {};
    const ids = new Set();
    for (const [cfgKey] of HA_HEAT_SOURCE_ROLES) {
      const id = String(entities[cfgKey] || "").trim().toLowerCase();
      if (id) ids.add(id);
    }
    return [...ids];
  }

  _buildHaRawPayload(cfg = this._cfg()) {
    const entities = cfg.haEntities && typeof cfg.haEntities === "object" ? cfg.haEntities : {};
    const raw = {};
    for (const [cfgKey, roleKey] of HA_HEAT_SOURCE_ROLES) {
      const id = String(entities[cfgKey] || "").trim().toLowerCase();
      if (!id) continue;
      const entry = this._haSnapshot.get(id);
      if (entry) raw[roleKey] = entry;
    }
    return raw;
  }

  _validateLocalUrl(urlStr) {
    const cfg = this._cfg();
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new Error("Invalid boiler bridge URL");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Boiler bridge URL must use http or https");
    }
    if (!cfg.allowRemote && !isLocalLanHost(parsed.hostname)) {
      throw new Error(`Blocked non-local boiler bridge host "${parsed.hostname}"`);
    }
    return parsed;
  }

  start() {
    this.stop();
    const cfg = this._cfg();
    if (!cfg.enabled) return;
    this.startedAt = Date.now();
    this._adapter(cfg).start(this, cfg);

    // Periodic fail-safe watchdog runs across ALL 5 protocols & transports
    const staleMs = Math.max(30000, Number(cfg.staleAfterSec ?? 120) * 1000);
    this.failSafeTimer = setInterval(() => {
      this.checkFailSafe();
    }, Math.min(30000, Math.max(10000, Math.floor(staleMs / 2))));
    this.failSafeTimer.unref?.();
  }

  stop() {
    this.startedAt = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.failSafeTimer) {
      clearInterval(this.failSafeTimer);
      this.failSafeTimer = null;
    }
    if (this.mqtt) {
      if (this._mqttHandler) {
        this.mqtt.off("message", this._mqttHandler);
        this._mqttHandler = null;
      }
      for (const topic of this._subscribedMqttTopics) {
        try { this.mqtt.unsubscribe?.(topic); } catch {}
      }
    }
    this._subscribedMqttTopics.clear();
    if (this.haBridge && this._haHandler) {
      this.haBridge.off("entity_state", this._haHandler);
      this._haHandler = null;
    }
    this.haBridge?.setSubscribedEntities?.("boiler_bus", []);
    this._haSnapshot.clear();
    this._ebusdMqttState = Object.create(null);
  }

  resetTelemetryState() {
    this.latest = null;
    this.busStatus = null;
    this.busDisconnected = false;
    this.busRxQuality = null;
    this.busTxQuality = null;
    this.failSafeReverted = false;
    this.lastError = null;
    this.lastPersistedKey = "";
    this._haSnapshot.clear();
    this._ebusdMqttState = Object.create(null);
  }

  _ingest(raw, now = Date.now()) {
    const cfg = this._cfg();
    const norm = normalizeBoilerTelemetry(raw, cfg.protocol || "ems_esp", now, {
      circuit: cfg.ebusdCircuit || "bai",
      fieldMap: cfg.fieldMap,
      temperatureUnit: this.haBridge?.temperatureUnit || "°C",
    });
    if (!norm) return null;
    const wasReverted = Boolean(this.failSafeReverted || this.busDisconnected);
    this.latest = norm;
    this.failSafeReverted = false;
    this.busDisconnected = false;
    this.lastError = null;
    // Throttle SQLite telemetry inserts while tolerating HTTP poll round-trip jitter
    // (30s HTTP polls use 24s threshold so ±1s latency jitter never drops alternating rows; MQTT/HA stay 30s)
    const pollMs = Math.max(10000, Number(cfg.pollIntervalSec ?? 30) * 1000);
    const isPushTransport = cfg.transport === "mqtt" || cfg.protocol === "ha_heat_source";
    const minPersistMs = isPushTransport
      ? 30 * 1000
      : Math.max(10000, Math.min(25000, Math.floor(pollMs * 0.8)));
    const stateKey = `${norm.burnerOn ? 1 : 0}:${norm.heatingActive ? 1 : 0}:${norm.dhwActive ? 1 : 0}:${norm.faultCode || ""}`;
    if (stateKey !== this.lastPersistedKey || (now - this.lastPersistedAt >= minPersistMs)) {
      this.lastPersistedKey = stateKey;
      this.lastPersistedAt = now;
      try {
        this.db?.insertBoilerTelemetry?.(norm);
      } catch {}
    }
    if (wasReverted) {
      this.emit("recovered", { reason: "Direct boiler bus connectivity restored." });
    }
    this.emit("telemetry", norm);
    return norm;
  }

  async _httpRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 5000 } = {}) {
    const cfg = this._cfg();
    if (this.fetchImpl && this.fetchImpl !== globalThis.fetch) {
      const opts = { method, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
      if (body != null) opts.body = typeof body === "string" ? body : JSON.stringify(body);
      return this.fetchImpl(url, opts);
    }
    return pinnedLocalHttpRequest(url, {
      method,
      headers,
      body,
      timeoutMs,
      allowRemote: Boolean(cfg.allowRemote),
    });
  }

  async poll() {
    const cfg = this._cfg();
    if (!cfg.enabled) return null;
    try {
      return await this._adapter(cfg).poll(this, cfg);
    } catch (err) {
      this.lastError = err.message;
      this.checkFailSafe();
      return null;
    }
  }

  /**
   * Command absolute flow temperature setpoint across all 5 protocols.
   * Refuses safely if bridge is disabled or unhealthy (unless allowDisabled is set for fail-safe reset).
   */
  async setFlowTemperature(flowTempC, { allowDisabled = false, isFailSafeReset = false, detached = false, now = Date.now() } = {}) {
    const cfg = this._cfg();
    if (!cfg.enabled && !allowDisabled) return { ok: false, reason: "Boiler bridge disabled" };
    const targetC = Math.round(safeClampFlow(flowTempC, cfg.minFlowC ?? 38, cfg.maxFlowC ?? 68));
    const adapter = this._adapter(cfg);

    try {
      const writeRes = await adapter.writeFlow(this, cfg, targetC);
      if (!writeRes?.ok) {
        return { ok: false, reason: writeRes?.reason || "No boiler transport connected" };
      }
      if (!detached) {
        if (!isFailSafeReset) {
          this._commandGen++;
          this.lastCommandedFlowC = targetC;
          this.pendingFailSafeReset = false;
          try { this.onPersistCommandedFlow?.(this.lastCommandedFlowC); } catch {}
        }
        this.lastCommandAt = now;
        this.lastError = null;
      }
      return { ok: true, flowTempC: targetC };
    } catch (err) {
      if (!detached) {
        this.lastError = err.message;
        if (!isFailSafeReset) {
          this.failSafeReverted = true;
          if (this.lastCommandedFlowC != null) {
            this.pendingFailSafeReset = true;
          }
          this.emit("failsafe", { reason: err.message });
        }
      }
      return { ok: false, revertedToFailSafe: true, reason: err.message };
    }
  }

  /**
   * Best-effort hardware fail-safe reset: writes safe baseline flow temperature (e.g. flatProfile.boilerFlowTempC = 55°C)
   * back to the heat-source controller so it is never left pinned at a low modulated setpoint on stale telemetry or shutdown.
   */
  async revertToFailSafeFlow(fallbackFlowC = null, { allowDisabled = false, retryOnFailure = true, now = Date.now() } = {}) {
    const cfg = this._cfg();
    if ((!cfg.enabled && !allowDisabled) || this.lastCommandedFlowC == null) {
      return { ok: false, skipped: true };
    }
    if (retryOnFailure && this._failSafeResetInFlight) {
      return { ok: false, skipped: true };
    }
    const safeFlow = Math.round(safeClampFlow(
      Number(fallbackFlowC ?? this.getConfig?.()?.flatProfile?.boilerFlowTempC ?? 55),
      cfg.minFlowC ?? 38,
      cfg.maxFlowC ?? 68
    ));
    if (!retryOnFailure) {
      // Switching away to a different hardware target: kick off best-effort write synchronously
      // against the OLD config/snapshot, then immediately detach state so the new target starts clean.
      const writePromise = this.setFlowTemperature(safeFlow, { allowDisabled, isFailSafeReset: true, detached: true, now });
      this._commandGen++;
      this.lastCommandedFlowC = null;
      this.pendingFailSafeReset = false;
      try { this.onPersistCommandedFlow?.(null); } catch {}
      const res = await writePromise;
      return { ...res, revertedFlowC: safeFlow };
    }
    const startGen = this._commandGen;
    this._failSafeResetInFlight = true;
    try {
      const res = await this.setFlowTemperature(safeFlow, { allowDisabled, isFailSafeReset: true, now });
      if (res.reason !== "No boiler transport connected") {
        this._lastFailSafeAttemptAt = now;
      }
      if (this._commandGen === startGen) {
        if (res.ok) {
          this.lastCommandedFlowC = null;
          this.pendingFailSafeReset = false;
          try { this.onPersistCommandedFlow?.(null); } catch {}
        } else {
          this.pendingFailSafeReset = true;
        }
      }
      return { ...res, revertedFlowC: safeFlow };
    } finally {
      this._failSafeResetInFlight = false;
    }
  }

  /**
   * Deterministic fail-safe check: if telemetry is stale (> staleAfterSec), revert flow control
   * and retry hardware flow reset across transient outages until it succeeds.
   */
  checkFailSafe(now = Date.now()) {
    const cfg = this._cfg();
    if (!cfg.enabled) {
      if (
        this.pendingFailSafeReset &&
        this.lastCommandedFlowC != null &&
        !this._failSafeResetInFlight &&
        (now - this._lastFailSafeAttemptAt >= 15000)
      ) {
        this.revertToFailSafeFlow(null, { allowDisabled: true, now }).catch(() => {});
      }
      return { healthy: false, reverted: false };
    }
    const staleMs = Math.max(30000, Number(cfg.staleAfterSec ?? 120) * 1000);
    const startupGraceMs = Math.min(30000, Math.max(15000, Math.floor(staleMs / 4)));
    // Suppress spurious disconnect alerts during the brief initial boot window before the first poll returns
    if (
      !this.latest &&
      !this.busDisconnected &&
      !this.lastError &&
      this.startedAt != null &&
      (now - this.startedAt) < startupGraceMs
    ) {
      return { healthy: false, reverted: false, warmingUp: true };
    }
    const stale = !this.latest || (now - this.latest.ts > staleMs);
    const unhealthy = stale || this.busDisconnected;
    if (unhealthy && !this.failSafeReverted) {
      this.failSafeReverted = true;
      if (this.lastCommandedFlowC != null) {
        this.pendingFailSafeReset = true;
      }
      const reason = this.busDisconnected
        ? (this.lastError || "Heat-source bus disconnected — check wiring or power; reverted to local baseline")
        : (this.lastError
          ? `Boiler controller unreachable (${this.lastError}) — reverted to local relay / built-in curve`
          : "Boiler telemetry stale — reverted to local relay / built-in curve");
      this.emit("failsafe", { reason, busDisconnected: this.busDisconnected });
    }
    if (
      this.pendingFailSafeReset &&
      this.lastCommandedFlowC != null &&
      !this._failSafeResetInFlight &&
      (now - this._lastFailSafeAttemptAt >= 15000)
    ) {
      this.revertToFailSafeFlow(null, { allowDisabled: true, now }).catch(() => {});
    }
    return { healthy: !unhealthy, reverted: this.failSafeReverted };
  }

  getStatus(now = Date.now()) {
    const cfg = this._cfg();
    const fs = this.checkFailSafe(now);
    const protocol = cfg.protocol || "ems_esp";
    return {
      enabled: Boolean(cfg.enabled),
      protocol,
      transport: protocol === "ha_heat_source" ? "ha" : (cfg.transport || "http"),
      healthy: Boolean(cfg.enabled && fs.healthy),
      failSafeReverted: Boolean(cfg.enabled && fs.reverted),
      busStatus: this.busStatus,
      busDisconnected: Boolean(cfg.enabled && this.busDisconnected),
      busRxQuality: this.busRxQuality,
      busTxQuality: this.busTxQuality,
      latest: this.latest,
      lastCommandedFlowC: this.lastCommandedFlowC,
      lastCommandAt: this.lastCommandAt,
      lastError: this.lastError,
    };
  }
}
