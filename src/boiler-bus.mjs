/**
 * Unbound Heat v3.0.0 (Pillar 3): Direct Boiler Bus Modulation & Telemetry Bridge
 *
 * Supports local EMS-ESP (Worcester Bosch Greenstar / Junkers / Buderus) via HTTP or MQTT,
 * and OpenTherm Gateway (OTGW / OpenTherm-ESP) via HTTP or MQTT — 100% zero external deps.
 *
 * Features:
 *  - Closed-loop Inverse-EN442 Flow-Temperature computation keeping return temp < 54°C (condensing).
 *  - Normalizes real boiler telemetry (flowTempC, returnTempC, modulationPct, burnerOn, dhwActive,
 *    pressureBar, faultCode) for deterministic DHW separation & SQLite `boiler_telemetry` storage.
 *  - Automatic fail-safe reversion if telemetry goes stale or the bridge disconnects.
 *  - Local-only RFC 1918 / loopback SSRF guard by default.
 */

import { EventEmitter } from "node:events";
import { isLocalLanHost, pinnedLocalHttpRequest } from "./mqtt-client.mjs";
import { resolveBoilerSpecs, computeBoilerCondensingEfficiency } from "./energy.mjs";

export const DEFAULT_HYDRONIC_TAU_HOURS = 10 / 60; // 10-min water/radiator loop emission lag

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
    return !["off", "0", "false", "no", "none", "ok", "normal", ""].includes(s);
  }
  return false;
}

// Normal operating Worcester Bosch / Buderus / Junkers EMS & EMS-plus status codes (not faults)
const EMS_NORMAL_SERVICE_CODES = new Set([
  "0H", "=H", "-H", "~H", "0A", "0C", "0E", "0L", "0P", "0U", "0Y",
  "200", "201", "202", "203", "204", "205", "208", "265", "270", "283", "284", "305",
  "--", "---", "-", "",
]);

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
 * Normalize raw EMS-ESP (`/api/boiler` or MQTT `ems-esp/boiler_data`) OR OpenTherm JSON payload.
 */
export function normalizeBoilerTelemetry(raw = {}, protocol = "ems_esp", now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  if (protocol === "opentherm") {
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
      exhaustTempC: (() => {
        const ex = numOrNull(raw.exhaustTempC ?? raw.exhaust_temp ?? raw.tExhaust);
        return ex != null && (ex > 5 || (burnerOn && ex > 0)) ? ex : null;
      })(),
      pumpModPct: numOrNull(raw.pumpModPct ?? raw.pump_mod),
      gasMeterHeatKwh: numOrNull(raw.gasMeterHeatKwh),
      gasMeterDhwKwh: numOrNull(raw.gasMeterDhwKwh),
      nrgHeatKwh: numOrNull(raw.nrgHeatKwh),
      nrgDhwKwh: numOrNull(raw.nrgDhwKwh),
      heatStarts: numOrNull(raw.heatStarts ?? raw.burner_starts),
      modulationPct,
      burnerOn,
      heatingActive,
      dhwActive,
      pressureBar: numOrNull(raw.pressureBar ?? raw.ch_pressure ?? raw.pressure),
      faultCode: cleanFaultCode,
    };
  }
  // EMS-ESP (Worcester Bosch / Buderus / Junkers)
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
  // Worcester Bosch Greenstar reports exhausttemp = 0 when burner is standby; sanitize to null so idle 0°C is never logged
  const rawExhaust = numOrNull(raw.exhausttemp ?? raw.flueTempC ?? raw.exhaustTempC);
  const exhaustTempC = rawExhaust != null && (rawExhaust > 5 || (burnerOn && rawExhaust > 0)) ? rawExhaust : null;
  const rawHeatStarts = numOrNull(raw.heatstarts ?? raw.heatStarts);
  return {
    ts: now,
    protocol: "ems_esp",
    flowTempC: numOrNull(raw.curflowtemp ?? raw.flowtemp ?? raw.flowTempC),
    returnTempC: numOrNull(raw.rettemp ?? raw.returntemp ?? raw.returnTempC),
    selFlowTempC: numOrNull(raw.selflowtemp ?? raw.selFlowTempC),
    exhaustTempC,
    pumpModPct: numOrNull(raw.heatingpumpmod ?? raw.pumpmod ?? raw.pumpModPct),
    gasMeterHeatKwh: numOrNull(raw.gasmeterheat ?? raw.gasMeterHeatKwh),
    gasMeterDhwKwh: numOrNull(raw.dhw?.gasmeter ?? raw.wwgasmeter ?? raw.gasMeterDhwKwh),
    nrgHeatKwh: numOrNull(raw.nrgheat ?? raw.nrgHeatKwh),
    nrgDhwKwh: numOrNull(raw.dhw?.nrg ?? raw.wwnrg ?? raw.nrgDhwKwh),
    heatStarts: rawHeatStarts != null && rawHeatStarts >= 0 ? Math.round(rawHeatStarts) : null,
    modulationPct,
    burnerOn,
    heatingActive,
    dhwActive,
    pressureBar: numOrNull(raw.syspress ?? raw.pressure ?? raw.pressureBar),
    faultCode: !isNormalServiceCode ? svcCode : explicitFault,
  };
}

/**
 * Local Boiler Bus Service (EMS-ESP HTTP/MQTT or OpenTherm HTTP/MQTT) with automatic fail-safe reversion.
 */
export class BoilerBusService extends EventEmitter {
  constructor({ getConfig, db = null, mqtt = null, fetchImpl = globalThis.fetch, onPersistCommandedFlow = null } = {}) {
    super();
    this.getConfig = getConfig;
    this.db = db;
    this.mqtt = mqtt;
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
  }

  _cfg() {
    return this.getConfig?.()?.bridges?.boilerBus || {};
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

    if (cfg.transport === "mqtt" && this.mqtt) {
      const topic = cfg.mqttTelemetryTopic || (cfg.protocol === "opentherm" ? "opentherm/status" : "ems-esp/boiler_data");
      this.mqtt.subscribe(topic);
      this._mqttHandler = (rxTopic, payloadStr) => {
        if (rxTopic !== topic) return;
        try {
          const raw = JSON.parse(payloadStr);
          this._ingest(raw);
        } catch {}
      };
      this.mqtt.on("message", this._mqttHandler);
    } else if (cfg.baseUrl) {
      const pollMs = Math.max(10000, Number(cfg.pollIntervalSec ?? 30) * 1000);
      this.poll().catch(() => {});
      this.timer = setInterval(() => this.poll().catch(() => {}), pollMs);
      this.timer.unref?.();
    }

    // Periodic fail-safe watchdog runs on BOTH HTTP and MQTT transports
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
    if (this.mqtt && this._mqttHandler) {
      this.mqtt.off("message", this._mqttHandler);
      this._mqttHandler = null;
    }
  }

  _ingest(raw, now = Date.now()) {
    const cfg = this._cfg();
    const norm = normalizeBoilerTelemetry(raw, cfg.protocol || "ems_esp", now);
    if (!norm) return null;
    const wasReverted = Boolean(this.failSafeReverted || this.busDisconnected);
    this.latest = norm;
    this.failSafeReverted = false;
    this.busDisconnected = false;
    this.lastError = null;
    // Throttle SQLite telemetry inserts while tolerating HTTP poll round-trip jitter
    // (30s HTTP polls use 24s threshold so ±1s latency jitter never drops alternating rows; 10s MQTT stays 30s)
    const pollMs = Math.max(10000, Number(cfg.pollIntervalSec ?? 30) * 1000);
    const minPersistMs = cfg.transport === "mqtt"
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
    if (!cfg.enabled || !cfg.baseUrl) return null;
    const base = this._validateLocalUrl(cfg.baseUrl);
    const endpoint = cfg.protocol === "opentherm" ? "/api/status" : "/api/boiler";
    const url = new URL(endpoint, base).toString();
    const headers = { Accept: "application/json" };
    if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;

    try {
      // On EMS-ESP, inspect /api/system/info first so a disconnected physical EMS bus
      // (e.g. loose 3.3V/TX/RX/P1 wire while ESP32 Wi-Fi is still up) is caught immediately
      // instead of ingesting frozen cached /api/boiler snapshots forever.
      if (cfg.protocol !== "opentherm") {
        try {
          const infoUrl = new URL("/api/system/info", base).toString();
          const infoRes = await this._httpRequest(infoUrl, { method: "GET", headers, timeoutMs: 4000 });
          if (infoRes.ok) {
            const sysInfo = await infoRes.json();
            const bus = sysInfo?.bus;
            if (bus && typeof bus === "object") {
              const rawStatus = bus.busStatus;
              this.busStatus = rawStatus != null ? String(rawStatus).trim().toLowerCase() : null;
              this.busRxQuality = numOrNull(bus.busRxLineQuality);
              this.busTxQuality = numOrNull(bus.busTxLineQuality);
              const isBusDown = rawStatus === false || this.busStatus === "disconnected" || this.busStatus === "offline";
              if (isBusDown) {
                this.busDisconnected = true;
                this.lastError = "EMS bus disconnected on controller — check BBQKees wiring (3.3V/GND/TX/RX/P1) or boiler power";
                this.checkFailSafe();
                return null;
              }
              if (this.busStatus === "connected") {
                this.busDisconnected = false;
              }
            }
          }
        } catch {
          // Tolerate minimal EMS-ESP mocks or firmware without /api/system/info
        }
      }
      const res = await this._httpRequest(url, { method: "GET", headers, timeoutMs: 5000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return this._ingest(json);
    } catch (err) {
      this.lastError = err.message;
      this.checkFailSafe();
      return null;
    }
  }

  /**
   * Command modulated flow temperature setpoint over EMS-ESP / OpenTherm.
   * Refuses safely if bridge is disabled or unhealthy (unless allowDisabled is set for fail-safe reset).
   */
  async setFlowTemperature(flowTempC, { allowDisabled = false, isFailSafeReset = false, now = Date.now() } = {}) {
    const cfg = this._cfg();
    if (!cfg.enabled && !allowDisabled) return { ok: false, reason: "Boiler bridge disabled" };
    const targetC = Math.round(safeClampFlow(flowTempC, cfg.minFlowC ?? 38, cfg.maxFlowC ?? 68));

    try {
      if (cfg.transport === "mqtt" && this.mqtt?.connected) {
        const cmdTopic = cfg.mqttCommandTopic || (cfg.protocol === "opentherm" ? "opentherm/cmd/ch_setpoint" : "ems-esp/boiler/selflowtemp");
        this.mqtt.publish(cmdTopic, String(targetC));
      } else if (cfg.baseUrl) {
        const base = this._validateLocalUrl(cfg.baseUrl);
        const endpoint = cfg.protocol === "opentherm" ? "/api/ch_setpoint" : "/api/boiler/selflowtemp";
        const url = new URL(endpoint, base).toString();
        const headers = { "Content-Type": "application/json" };
        if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;
        const res = await this._httpRequest(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ value: targetC }),
          timeoutMs: 5000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        return { ok: false, reason: "No boiler transport connected" };
      }

      if (!isFailSafeReset) {
        this.lastCommandedFlowC = targetC;
        this.pendingFailSafeReset = false;
        try { this.onPersistCommandedFlow?.(this.lastCommandedFlowC); } catch {}
      }
      this.lastCommandAt = now;
      this.lastError = null;
      return { ok: true, flowTempC: targetC };
    } catch (err) {
      this.lastError = err.message;
      if (!isFailSafeReset) {
        this.failSafeReverted = true;
        if (this.lastCommandedFlowC != null) {
          this.pendingFailSafeReset = true;
        }
        this.emit("failsafe", { reason: err.message });
      }
      return { ok: false, revertedToFailSafe: true, reason: err.message };
    }
  }

  /**
   * Best-effort hardware fail-safe reset: writes safe baseline flow temperature (e.g. flatProfile.boilerFlowTempC = 55°C)
   * back to EMS-ESP / OpenTherm so the boiler is never left pinned at a low modulated setpoint on stale telemetry or shutdown.
   */
  async revertToFailSafeFlow(fallbackFlowC = null, { allowDisabled = false, now = Date.now() } = {}) {
    const cfg = this._cfg();
    if ((!cfg.enabled && !allowDisabled) || this.lastCommandedFlowC == null) {
      return { ok: false, skipped: true };
    }
    const safeFlow = Math.round(safeClampFlow(
      Number(fallbackFlowC ?? this.getConfig?.()?.flatProfile?.boilerFlowTempC ?? 55),
      cfg.minFlowC ?? 38,
      cfg.maxFlowC ?? 68
    ));
    this._failSafeResetInFlight = true;
    try {
      const res = await this.setFlowTemperature(safeFlow, { allowDisabled, isFailSafeReset: true, now });
      if (res.reason !== "No boiler transport connected") {
        this._lastFailSafeAttemptAt = now;
      }
      if (res.ok) {
        this.lastCommandedFlowC = null;
        this.pendingFailSafeReset = false;
        try { this.onPersistCommandedFlow?.(null); } catch {}
      } else {
        this.pendingFailSafeReset = true;
      }
      return { ...res, revertedFlowC: safeFlow };
    } finally {
      this._failSafeResetInFlight = false;
    }
  }

  /**
   * Deterministic fail-safe check: if telemetry is stale (> staleAfterSec), revert boiler control
   * and retry hardware flow reset across transient Wi-Fi outages until it succeeds.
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
        ? (this.lastError || "EMS bus disconnected — check wiring or boiler power; reverted to local boiler dial")
        : (this.lastError
          ? `Boiler controller unreachable (${this.lastError}) — reverted to local relay / built-in boiler curve`
          : "Boiler telemetry stale — reverted to local relay / built-in boiler curve");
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
    return {
      enabled: Boolean(cfg.enabled),
      protocol: cfg.protocol || "ems_esp",
      transport: cfg.transport || "http",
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
