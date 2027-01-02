/**
 * Unbound Heat v3.0.0 (Pillar 4): Local Real-Time Smart Meter, Octopus GraphQL,
 * Solar PV Export Thermal-Mass Dumping & Heat-Pump Legionella Scheduler.
 *
 * 100% zero external npm dependencies.
 */

import { EventEmitter } from "node:events";
import { safeGetPath } from "./thermostat-utils.mjs";
import { formatDeltaTemp } from "./units.mjs";

export const DEFAULT_GAS_M3_TO_KWH = 11.1868; // UK Volume * 1.02264 * 39.4 / 3.6
const UK_GAS_M3_TO_KWH = DEFAULT_GAS_M3_TO_KWH;
const HA_UNAVAILABLE_STATES = new Set(["", "unknown", "unavailable", "none", "null"]);

/**
 * Convert an energy or gas-volume reading into kWh using a configurable gas calorific factor.
 * Supports kWh, Wh, MWh, MJ, GJ, m³/m3, ft³/ft3, ccf, and therms.
 * Rejects non-energy / instantaneous power units (e.g. W, kW, °C, %) so misconfigured sensors
 * cannot corrupt cumulative kWh meter_readings.
 */
export function convertEnergyValueToKwh(rawVal, unit = "kwh", gasM3ToKwh = DEFAULT_GAS_M3_TO_KWH) {
  if (rawVal === null || rawVal === undefined || rawVal === "" || typeof rawVal === "boolean") return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0) return null;
  const m3Factor = Number.isFinite(Number(gasM3ToKwh)) && Number(gasM3ToKwh) >= 5 && Number(gasM3ToKwh) <= 20
    ? Number(gasM3ToKwh)
    : DEFAULT_GAS_M3_TO_KWH;
  const u = String(unit || "kwh").trim().toLowerCase().replace(/\s+/g, "");
  let mult = null;
  if (!u || u === "kwh") mult = 1.0;
  else if (u === "wh") mult = 0.001;
  else if (u === "mwh") mult = 1000.0;
  else if (u === "mj") mult = 1 / 3.6;
  else if (u === "gj") mult = 1000 / 3.6;
  else if (u === "m3" || u === "m³" || u === "cbm" || u.includes("cubicmeter") || u.includes("cubicmetre")) {
    mult = m3Factor;
  } else if (u === "ft3" || u === "ft³" || u === "cf" || u.includes("cubicf")) {
    mult = m3Factor * 0.0283168466;
  } else if (u === "ccf") {
    mult = m3Factor * 2.83168466;
  } else if (u === "therm" || u === "therms") {
    mult = 29.3071;
  }
  if (mult === null) return null;
  return Number((n * mult).toFixed(4));
}

/**
 * Convert a live power reading (W or kW) into integer Watts.
 */
export function convertPowerToWatts(rawVal, unit = "w") {
  if (rawVal === null || rawVal === undefined || rawVal === "" || typeof rawVal === "boolean") return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return null;
  const u = String(unit || "w").trim().toLowerCase().replace(/\s+/g, "");
  const mult = u === "kw" || u === "kilowatt" || u === "kilowatts"
    ? 1000
    : (u === "mw" ? 1e6 : 1);
  return Math.round(n * mult);
}

/**
 * Parse a Home Assistant `entity_state` payload for `bridges.haEnergy`
 * (cumulative gas/electricity sensors + optional live power & solar export sensors).
 */
export function parseHaEnergyEntityState(evt, cfg = {}, now = Date.now()) {
  if (!evt || typeof evt !== "object" || !evt.entityId) return null;
  const entityId = String(evt.entityId).trim().toLowerCase();
  const rawState = String(evt.state ?? "").trim();
  if (evt.missing || HA_UNAVAILABLE_STATES.has(rawState.toLowerCase())) return null;

  const ts = Number.isFinite(Number(evt.ts)) ? Number(evt.ts) : now;
  const attrs = evt.attributes && typeof evt.attributes === "object" ? evt.attributes : {};
  const attrUnit = String(attrs.unit_of_measurement || "").trim();
  const stateClass = String(attrs.state_class || "").trim().toLowerCase();
  const meterPeriod = String(attrs.meter_period || "").trim().toLowerCase();
  const isDailyCounter = meterPeriod === "daily" || Boolean(attrs.last_reset && meterPeriod === "day");
  const lastReset = attrs.last_reset != null && String(attrs.last_reset).trim()
    ? String(attrs.last_reset).trim()
    : null;

  const gasEnt = String(cfg.gasEntityId || "").trim().toLowerCase();
  const elecEnt = String(cfg.elecEntityId || "").trim().toLowerCase();
  const elecPowerEnt = String(cfg.elecPowerEntityId || "").trim().toLowerCase();
  const exportEnt = String(cfg.solarExportEntityId || "").trim().toLowerCase();

  if (gasEnt && entityId === gasEnt) {
    const unit = cfg.gasUnit && cfg.gasUnit !== "auto" ? cfg.gasUnit : (attrUnit || "kWh");
    const kwh = convertEnergyValueToKwh(rawState, unit, cfg.gasM3ToKwh ?? DEFAULT_GAS_M3_TO_KWH);
    if (kwh === null) return null;
    return {
      ts,
      fuel: "gas",
      source: "ha_energy",
      entityId,
      unit,
      cumulativeKwh: isDailyCounter ? null : kwh,
      dayKwh: isDailyCounter ? kwh : null,
      deltaKwh: null,
      powerWatts: null,
      lastReset,
      allowMeterReset: stateClass === "total_increasing" || stateClass === "total" || Boolean(lastReset),
    };
  }

  if (elecEnt && entityId === elecEnt) {
    const unit = cfg.elecUnit && cfg.elecUnit !== "auto" ? cfg.elecUnit : (attrUnit || "kWh");
    const kwh = convertEnergyValueToKwh(rawState, unit, cfg.gasM3ToKwh ?? DEFAULT_GAS_M3_TO_KWH);
    if (kwh === null) return null;
    return {
      ts,
      fuel: "electricity",
      source: "ha_energy",
      entityId,
      unit,
      cumulativeKwh: isDailyCounter ? null : kwh,
      dayKwh: isDailyCounter ? kwh : null,
      deltaKwh: null,
      powerWatts: null,
      lastReset,
      allowMeterReset: stateClass === "total_increasing" || stateClass === "total" || Boolean(lastReset),
    };
  }

  if (elecPowerEnt && entityId === elecPowerEnt) {
    const powerWatts = convertPowerToWatts(rawState, attrUnit || "W");
    if (powerWatts === null) return null;
    // Signed net-import sensor: negative Watts = solar export; >= 0 MUST emit exportWatts: 0 so peak export never latches when clouds pass!
    const exportWatts = !exportEnt ? Math.max(0, -powerWatts) : null;
    return {
      ts,
      fuel: "electricity",
      source: "ha_energy",
      entityId,
      unit: attrUnit || "W",
      cumulativeKwh: null,
      dayKwh: null,
      deltaKwh: null,
      powerWatts,
      ...(exportWatts != null ? { exportWatts } : {}),
    };
  }

  if (exportEnt && entityId === exportEnt) {
    const watts = convertPowerToWatts(rawState, attrUnit || "W");
    if (watts === null) return null;
    return {
      ts,
      kind: "solar_export",
      source: "ha_energy",
      entityId,
      exportWatts: Math.max(0, watts),
    };
  }

  return null;
}

function extractMqttValue(rawPayload, parsedObj, dotPath) {
  const pathStr = String(dotPath || "").trim();
  if (pathStr) {
    if (!parsedObj || typeof parsedObj !== "object") return undefined;
    return safeGetPath(parsedObj, pathStr);
  }
  if (typeof rawPayload === "number") return rawPayload;
  if (typeof rawPayload === "string") {
    const trimmed = rawPayload.trim();
    if (trimmed !== "" && Number.isFinite(Number(trimmed))) return Number(trimmed);
  }
  if (parsedObj && typeof parsedObj === "object") {
    for (const key of ["value", "kwh", "energy", "total", "reading", "power", "watts"]) {
      if (Object.prototype.hasOwnProperty.call(parsedObj, key) && parsedObj[key] != null && parsedObj[key] !== "") {
        return parsedObj[key];
      }
    }
  }
  return undefined;
}

/**
 * Parse a local MQTT message for `bridges.genericMqttMeter` (EU P1/DSMR, Shelly EM,
 * Emporia, Tibber Pulse, CT clamps). Supports both raw scalar payloads and nested JSON
 * payloads extracted via prototype-pollution-safe `safeGetPath()`.
 * Returns an array of normalized reading / solar_export objects (supports shared JSON topics).
 */
export function parseGenericMqttMeterMessages(topic, payloadStr, cfg = {}, now = Date.now()) {
  const t = String(topic || "").trim();
  if (!t || !cfg || typeof cfg !== "object") return [];

  const gasTopic = String(cfg.gasTopic || "").trim();
  const elecTopic = String(cfg.elecTopic || "").trim();
  const exportTopic = String(cfg.exportTopic || "").trim();
  if (t !== gasTopic && t !== elecTopic && t !== exportTopic) return [];

  let parsedObj = null;
  if (payloadStr && typeof payloadStr === "object") {
    parsedObj = payloadStr;
  } else if (typeof payloadStr === "string") {
    const trimmed = payloadStr.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const j = JSON.parse(trimmed);
        if (j && typeof j === "object") parsedObj = j;
      } catch {
        return [];
      }
    }
  }

  const out = [];
  const gasFactor = cfg.gasM3ToKwh ?? DEFAULT_GAS_M3_TO_KWH;

  if (gasTopic && t === gasTopic) {
    const rawVal = extractMqttValue(payloadStr, parsedObj, cfg.gasValuePath);
    const kwh = convertEnergyValueToKwh(rawVal, cfg.gasUnit || "kwh", gasFactor);
    if (kwh !== null) {
      const mode = String(cfg.gasCounterMode || "cumulative").trim().toLowerCase();
      out.push({
        ts: now,
        fuel: "gas",
        source: "generic_mqtt_meter",
        cumulativeKwh: mode === "cumulative" ? kwh : null,
        dayKwh: mode === "day" ? kwh : null,
        deltaKwh: mode === "delta" ? kwh : null,
        powerWatts: null,
        allowMeterReset: mode === "cumulative",
      });
    }
  }

  if (elecTopic && t === elecTopic) {
    const rawEnergy = extractMqttValue(payloadStr, parsedObj, cfg.elecValuePath);
    const kwh = convertEnergyValueToKwh(rawEnergy, cfg.elecUnit || "kwh", gasFactor);
    const rawPower = cfg.elecPowerPath
      ? extractMqttValue(payloadStr, parsedObj, cfg.elecPowerPath)
      : undefined;
    const powerWatts = rawPower !== undefined
      ? convertPowerToWatts(rawPower, cfg.elecPowerUnit || "w")
      : null;

    if (kwh !== null || powerWatts !== null) {
      const mode = String(cfg.elecCounterMode || "cumulative").trim().toLowerCase();
      // Signed net-import sensor: always emit exportWatts (0 when importing) so peak export never latches when clouds pass
      const exportWatts = (!exportTopic && powerWatts != null)
        ? Math.max(0, -powerWatts)
        : undefined;
      out.push({
        ts: now,
        fuel: "electricity",
        source: "generic_mqtt_meter",
        cumulativeKwh: kwh !== null && mode === "cumulative" ? kwh : null,
        dayKwh: kwh !== null && mode === "day" ? kwh : null,
        deltaKwh: kwh !== null && mode === "delta" ? kwh : null,
        powerWatts,
        ...(exportWatts !== undefined ? { exportWatts } : {}),
        allowMeterReset: mode === "cumulative",
      });
    }
  }

  if (exportTopic && t === exportTopic) {
    const rawExp = extractMqttValue(payloadStr, parsedObj, cfg.exportValuePath);
    const watts = convertPowerToWatts(rawExp, cfg.exportUnit || "w");
    if (watts !== null) {
      out.push({
        ts: now,
        kind: "solar_export",
        source: "generic_mqtt_meter",
        exportWatts: Math.max(0, watts),
      });
    }
  }

  return out;
}

export function parseGenericMqttMeterPayload(topic, payloadStr, cfg = {}, now = Date.now()) {
  const list = parseGenericMqttMeterMessages(topic, payloadStr, cfg, now);
  return list.length > 0 ? list[0] : null;
}

/**
 * Parse a Hildebrand Glow CAD Local MQTT JSON payload (`SENSOR/gasmeter` or `SENSOR/electricitymeter`).
 */
export function parseGlowCadPayload(topic, payloadStr, now = Date.now()) {
  let obj;
  try {
    obj = typeof payloadStr === "string" ? JSON.parse(payloadStr) : payloadStr;
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  const tLower = String(topic || "").toLowerCase();
  const isGas = tLower.includes("gas") || obj.gasmeter != null;
  const isElec = tLower.includes("elec") || obj.electricitymeter != null;

  const numOrNaN = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

  if (isGas) {
    const gm = obj.gasmeter || obj;
    const energy = gm.energy?.import || gm;
    const units = String(energy.units || gm.energy?.units || "kWh").trim().toLowerCase();
    const mult = (units.includes("m3") || units.includes("m³"))
      ? UK_GAS_M3_TO_KWH
      : (units === "wh" ? 0.001 : 1);
    const hasRawDay = energy.day != null && energy.day !== "";
    const rawDay = numOrNaN(hasRawDay ? energy.day : energy.dayKwh);
    const dayMult = hasRawDay ? mult : 1;
    const hasRawCum = energy.cumulative != null && energy.cumulative !== "";
    const rawCum = numOrNaN(hasRawCum ? energy.cumulative : energy.cumulativeKwh);
    const cumMult = hasRawCum ? mult : 1;
    const rawVol = numOrNaN(energy.cumulativevol);
    const dayKwh = Number.isFinite(rawDay) ? Number((rawDay * dayMult).toFixed(3)) : null;
    const cumulativeKwh = Number.isFinite(rawCum) && (rawCum > 0 || !Number.isFinite(rawVol) || rawVol <= 0)
      ? Number((rawCum * cumMult).toFixed(3))
      : (Number.isFinite(rawVol) ? Number((rawVol * UK_GAS_M3_TO_KWH).toFixed(3)) : null);
    const hasNestedGasPwr = gm.power && typeof gm.power === "object" && gm.power.value != null && gm.power.value !== "";
    const hasExplicitGasPwrW = !hasNestedGasPwr && gm.powerWatts != null && gm.powerWatts !== "";
    const gasPwrRaw = hasNestedGasPwr ? gm.power.value : (hasExplicitGasPwrW ? gm.powerWatts : (typeof gm.power === "number" ? gm.power : null));
    const gasPwrUnits = hasExplicitGasPwrW ? "w" : String(gm.power?.units || "kW").trim().toLowerCase();
    const gasPwrNum = numOrNaN(gasPwrRaw);
    const powerWatts = Number.isFinite(gasPwrNum)
      ? Math.round(gasPwrUnits === "kw" ? gasPwrNum * 1000 : gasPwrNum)
      : null;
    return {
      ts: now,
      fuel: "gas",
      source: "glow_cad_mqtt",
      dayKwh,
      cumulativeKwh,
      powerWatts,
    };
  }

  if (isElec) {
    const em = obj.electricitymeter || obj;
    const hasNestedPower = em.power && typeof em.power === "object" && em.power.value != null && em.power.value !== "";
    const hasExplicitPowerWatts = !hasNestedPower && em.powerWatts != null && em.powerWatts !== "";
    const pwr = hasNestedPower ? em.power.value : (hasExplicitPowerWatts ? em.powerWatts : (typeof em.power === "number" ? em.power : null));
    const pwrUnits = hasExplicitPowerWatts ? "w" : String(em.power?.units || "kW").trim().toLowerCase();
    const pwrNum = numOrNaN(pwr);
    const powerWatts = Number.isFinite(pwrNum)
      ? Math.round(pwrUnits === "kw" ? pwrNum * 1000 : pwrNum)
      : null;

    const impEnergy = em.energy?.import || {};
    const impUnits = String(impEnergy.units || em.energy?.units || "kWh").trim().toLowerCase();
    const impMult = impUnits === "wh" ? 0.001 : 1;
    const hasImpDay = impEnergy.day != null && impEnergy.day !== "";
    const hasImpCum = impEnergy.cumulative != null && impEnergy.cumulative !== "";
    const impDay = numOrNaN(hasImpDay ? impEnergy.day : em.dayKwh);
    const impCum = numOrNaN(hasImpCum ? impEnergy.cumulative : em.cumulativeKwh);
    const impDayMult = hasImpDay ? impMult : 1;
    const impCumMult = hasImpCum ? impMult : 1;

    const hasNestedExport = em.power && typeof em.power === "object" && em.power.export != null && em.power.export !== "";
    const hasExplicitExportWatts = !hasNestedExport && em.exportWatts != null && em.exportWatts !== "";
    const expPower = hasNestedExport ? em.power.export : (hasExplicitExportWatts ? em.exportWatts : null);
    const hasExplicitExportUnits = !hasExplicitExportWatts && em.power?.exportUnits != null && String(em.power.exportUnits).trim() !== "";
    const expUnits = hasExplicitExportWatts
      ? "w"
      : String(em.power?.exportUnits || em.power?.units || "kW").trim().toLowerCase();
    // Derive export watts from explicit export field OR signed negative import power (standard Glow CAD JSON).
    // Note: some Glow CAD bridges report `power.units = "kW"` while still emitting `power.export` in raw Watts (> 50).
    const expNum = numOrNaN(expPower);
    const scaleExpAsKw = expUnits === "kw" && (hasExplicitExportUnits || Math.abs(expNum) <= 50);
    const derivedExportW = Number.isFinite(expNum)
      ? Math.max(0, Math.round(scaleExpAsKw ? expNum * 1000 : expNum))
      : (powerWatts != null && powerWatts < 0 ? Math.abs(powerWatts) : 0);
    return {
      ts: now,
      fuel: "electricity",
      source: "glow_cad_mqtt",
      powerWatts,
      exportWatts: derivedExportW,
      dayKwh: Number.isFinite(impDay) ? Number((impDay * impDayMult).toFixed(3)) : null,
      cumulativeKwh: Number.isFinite(impCum) ? Number((impCum * impCumMult).toFixed(3)) : null,
    };
  }

  return null;
}

/**
 * Evaluate Solar PV / Home Battery excess export thermal-mass dumping.
 * When sustained surplus PV export exceeds threshold (default >= 1200W) and indoor temp has
 * thermal headroom below maxDumpTargetC, recommends storing free solar energy in building fabric.
 */
export function evaluateSolarPvDump({
  exportWatts = 0,
  indoorC = 20.0,
  targetC = 20.0,
  heatingSource = "heat_pump",
  solarCfg = {},
  locale = null,
} = {}) {
  if (!solarCfg?.enabled) {
    return { active: false, boostC: 0, reason: "Solar PV thermal dump disabled" };
  }
  if (heatingSource === "gas_boiler") {
    return { active: false, boostC: 0, reason: "Skipped: gas boiler cannot convert solar PV electricity to heat" };
  }
  const minExportW = Math.max(400, Number(solarCfg.minExportWatts ?? 1200));
  const maxBoostC = Math.min(2.0, Math.max(0.5, Number(solarCfg.maxBoostC ?? 1.5)));
  const maxIndoorC = Math.min(25.0, Number(solarCfg.maxIndoorC ?? 23.0));
  const exp = Math.max(0, Number(exportWatts || 0));

  if (exp < minExportW) {
    return { active: false, boostC: 0, reason: `Export ${Math.round(exp)}W below ${minExportW}W threshold` };
  }
  if (indoorC >= Math.min(maxIndoorC, targetC + maxBoostC)) {
    return { active: false, boostC: 0, reason: "Building thermal mass already charged" };
  }
  const boostC = exp >= minExportW * 2 ? maxBoostC : Math.min(maxBoostC, 1.0);
  return {
    active: true,
    boostC: Number(boostC.toFixed(1)),
    exportWatts: Math.round(exp),
    reason: `Storing ${Math.round(exp)}W surplus Solar PV export in thermal mass (${formatDeltaTemp(boostC, locale)})`,
  };
}

/**
 * Plan weekly Heat-Pump DHW Legionella pasteurization cycle (60°C) during cheapest/cleanest window.
 */
export function planHeatPumpLegionellaCycle({
  heatingSource = "gas_boiler",
  lastCycleAt = null,
  intervalDays = 7,
  upcomingSlots = [],
  now = Date.now(),
} = {}) {
  if (heatingSource !== "heat_pump") {
    return { applicable: false, due: false, recommendedSlot: null };
  }
  const daysSince = lastCycleAt ? (now - lastCycleAt) / 86400000 : intervalDays + 1;
  const due = daysSince >= Math.max(3, Number(intervalDays || 7));

  let bestSlot = null;
  if (due && Array.isArray(upcomingSlots) && upcomingSlots.length > 0) {
    for (const s of upcomingSlots) {
      const score = Number(s.unitRatePence ?? 20) + Number(s.gco2 ?? 150) * 0.03;
      if (!bestSlot || score < bestSlot._score) {
        bestSlot = { ...s, _score: score };
      }
    }
  }
  return {
    applicable: true,
    due,
    daysSinceLastCycle: Number(daysSince.toFixed(1)),
    targetDhwC: 60,
    recommendedSlot: bestSlot ? { fromMs: bestSlot.fromMs, unitRatePence: bestSlot.unitRatePence, gco2: bestSlot.gco2 } : null,
  };
}

/**
 * Octopus Energy Account GraphQL Auto-Tariff Sync (zero dependencies, uses native fetch).
 */
export async function syncOctopusAccountTariffs({
  apiKey,
  accountNumber,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey || !accountNumber) {
    return { ok: false, error: "Octopus API key and account number required" };
  }
  const endpoint = "https://api.octopus.energy/v1/graphql/";
  try {
    // 1. Obtain Kraken JWT
    const tokenRes = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "mutation($apiKey: String!) { obtainKrakenToken(input: { APIKey: $apiKey }) { token } }",
        variables: { apiKey },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!tokenRes.ok) throw new Error(`Kraken token HTTP ${tokenRes.status}`);
    const tokenJson = await tokenRes.json();
    if (Array.isArray(tokenJson?.errors) && tokenJson.errors.length > 0) {
      throw new Error(`Kraken auth error: ${tokenJson.errors[0]?.message || "GraphQL error"}`);
    }
    const jwt = tokenJson?.data?.obtainKrakenToken?.token;
    if (!jwt) throw new Error("Kraken token missing from response");

    // 2. Query active agreements (gas + electricity tariff codes)
    const acctRes = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: jwt },
      body: JSON.stringify({
        query: `query($acct: String!) {
          account(accountNumber: $acct) {
            electricityAgreements(active: true) { tariff { ... on StandardTariff { tariffCode } ... on DayNightTariff { tariffCode } ... on ThreeRateTariff { tariffCode } ... on HalfHourlyTariff { tariffCode } ... on PrepayTariff { tariffCode } } }
            gasAgreements(active: true) { tariff { ... on StandardTariff { tariffCode } ... on HalfHourlyTariff { tariffCode } ... on PrepayTariff { tariffCode } } }
          }
        }`,
        variables: { acct: accountNumber },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!acctRes.ok) throw new Error(`Octopus account HTTP ${acctRes.status}`);
    const acctJson = await acctRes.json();
    if (Array.isArray(acctJson?.errors) && acctJson.errors.length > 0) {
      throw new Error(`Octopus account error: ${acctJson.errors[0]?.message || "GraphQL error"}`);
    }
    const acct = acctJson?.data?.account;
    const elecList = Array.isArray(acct?.electricityAgreements) ? acct.electricityAgreements : [];
    const gasList = Array.isArray(acct?.gasAgreements) ? acct.gasAgreements : [];
    const elecCode = elecList.find((a) => a?.tariff?.tariffCode)?.tariff?.tariffCode || null;
    const gasCode = gasList.find((a) => a?.tariff?.tariffCode)?.tariff?.tariffCode || null;
    return { ok: true, elecTariffCode: elecCode, gasTariffCode: gasCode, syncedAt: Date.now() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Local Meter & Prosumer Bridge Service:
 *  - Glow CAD MQTT (`glow_cad_mqtt`)
 *  - Home Assistant Energy & Solar Export entities (`ha_energy`)
 *  - Generic MQTT Meters: EU P1/DSMR, Shelly EM, Emporia, Tibber Pulse (`generic_mqtt_meter`)
 *  - Solar PV Export MQTT (`solarPv`)
 */
export class LocalMeterBridgeService extends EventEmitter {
  constructor({ getConfig, mqtt = null, haBridge = null, fetchImpl = globalThis.fetch } = {}) {
    super();
    this.getConfig = getConfig;
    this.mqtt = mqtt;
    this.haBridge = haBridge;
    this.fetchImpl = fetchImpl;
    this.latestGas = null;
    this.latestElec = null;
    this.latestExportWatts = 0;
    this.octopusSync = null;
    this._mqttHandler = null;
    this._haHandler = null;
    this._subscribedTopics = [];
  }

  _cfg() {
    return this.getConfig?.()?.bridges || {};
  }

  _handleNormalizedEvent(evt) {
    if (!evt) return;
    if (evt.kind === "solar_export") {
      this.latestExportWatts = Math.max(0, Math.round(Number(evt.exportWatts || 0)));
      this.emit("solar_export", {
        ts: evt.ts || Date.now(),
        exportWatts: this.latestExportWatts,
        source: evt.source || "local_meter",
      });
      return;
    }
    if (evt.fuel === "gas") {
      this.latestGas = evt;
    } else if (evt.fuel === "electricity") {
      this.latestElec = evt;
      if (evt.exportWatts != null && Number.isFinite(Number(evt.exportWatts))) {
        this.latestExportWatts = Math.max(0, Math.round(Number(evt.exportWatts)));
        this.emit("solar_export", {
          ts: evt.ts || Date.now(),
          exportWatts: this.latestExportWatts,
          source: evt.source || "local_meter",
        });
      }
    }
    this.emit("reading", evt);
  }

  reconcileHaSubscriptions() {
    if (!this.haBridge) return;
    const he = this._cfg().haEnergy || {};
    if (!he.enabled) {
      this.haBridge.setSubscribedEntities?.("ha_energy", []);
      return;
    }
    const entities = [
      he.gasEntityId,
      he.elecEntityId,
      he.elecPowerEntityId,
      he.solarExportEntityId,
    ]
      .map((id) => String(id || "").trim().toLowerCase())
      .filter(Boolean);
    this.haBridge.setSubscribedEntities?.("ha_energy", entities);
  }

  start() {
    this.stop();
    const b = this._cfg();

    // 1. Home Assistant Energy sensors (`ha_energy`)
    if (this.haBridge) {
      this.reconcileHaSubscriptions();
      if (b.haEnergy?.enabled) {
        const he = b.haEnergy;
        const subscribedIds = [
          he.gasEntityId,
          he.elecEntityId,
          he.elecPowerEntityId,
          he.solarExportEntityId,
        ]
          .map((id) => String(id || "").trim().toLowerCase())
          .filter(Boolean);

        this._haHandler = (evt) => {
          const curHe = this._cfg().haEnergy || {};
          if (!curHe.enabled) return;
          const parsed = parseHaEnergyEntityState(evt, curHe, evt?.ts || Date.now());
          if (parsed) this._handleNormalizedEvent(parsed);
        };
        this.haBridge.on("entity_state", this._haHandler);

        // Immediately replay already-cached HA states so counters don't wait for next poll
        for (const eid of subscribedIds) {
          const cached = this.haBridge.getEntityState?.(eid);
          if (cached) {
            const parsed = parseHaEnergyEntityState(cached, he, cached.ts || Date.now());
            if (parsed) this._handleNormalizedEvent(parsed);
          }
        }
      }
    }

    // 2. MQTT local meters (Glow CAD, Solar PV, Generic MQTT Meter)
    if (!this.mqtt) return;
    const topicSet = new Set();
    if (b.glowCad?.enabled) {
      const prefix = String(b.glowCad.topicPrefix || "glow/CAD/SENSOR").replace(/\/+$/, "");
      topicSet.add(`${prefix}/gasmeter`);
      topicSet.add(`${prefix}/electricitymeter`);
    }
    if (b.solarPv?.enabled && b.solarPv.exportTopic) {
      topicSet.add(String(b.solarPv.exportTopic).trim());
    }
    if (b.genericMqttMeter?.enabled) {
      const gm = b.genericMqttMeter;
      if (gm.gasTopic) topicSet.add(String(gm.gasTopic).trim());
      if (gm.elecTopic) topicSet.add(String(gm.elecTopic).trim());
      if (gm.exportTopic) topicSet.add(String(gm.exportTopic).trim());
    }
    if (topicSet.size === 0) return;

    for (const t of topicSet) this.mqtt.subscribe(t);
    this._subscribedTopics = [...topicSet];
    this._mqttHandler = (topic, payloadStr) => {
      const liveB = this._cfg();
      let handledByGeneric = false;

      if (liveB.genericMqttMeter?.enabled) {
        const msgs = parseGenericMqttMeterMessages(topic, payloadStr, liveB.genericMqttMeter);
        if (msgs.length > 0) {
          handledByGeneric = true;
          for (const msg of msgs) this._handleNormalizedEvent(msg);
        }
      }

      if (liveB.solarPv?.enabled && topic === liveB.solarPv.exportTopic) {
        const w = Number(payloadStr);
        if (Number.isFinite(w)) {
          this.latestExportWatts = Math.max(0, Math.round(w));
          this.emit("solar_export", { ts: Date.now(), exportWatts: this.latestExportWatts, source: "solar_pv_mqtt" });
        }
        return;
      }

      if (!handledByGeneric && liveB.glowCad?.enabled) {
        const parsed = parseGlowCadPayload(topic, payloadStr);
        if (!parsed) return;
        if (parsed.fuel === "gas") {
          this.latestGas = parsed;
        } else if (parsed.fuel === "electricity") {
          this.latestElec = parsed;
          // Update export watts unconditionally (never latch peak export forever when clouds pass!)
          this.latestExportWatts = parsed.exportWatts;
        }
        this.emit("reading", parsed);
      }
    };
    this.mqtt.on("message", this._mqttHandler);
  }

  stop() {
    if (this.mqtt && this._mqttHandler) {
      this.mqtt.off("message", this._mqttHandler);
      this._mqttHandler = null;
    }
    if (this.mqtt && this._subscribedTopics?.length) {
      for (const t of this._subscribedTopics) this.mqtt.unsubscribe?.(t);
      this._subscribedTopics = [];
    }
    if (this.haBridge && this._haHandler) {
      this.haBridge.off("entity_state", this._haHandler);
      this._haHandler = null;
    }
    if (this.haBridge) {
      this.haBridge.setSubscribedEntities?.("ha_energy", []);
    }
  }

  async syncOctopus() {
    const oct = this._cfg().octopus || {};
    if (!oct.enabled) return { ok: false, error: "Octopus GraphQL sync disabled" };
    const res = await syncOctopusAccountTariffs({
      apiKey: oct.apiKey,
      accountNumber: oct.accountNumber,
      fetchImpl: this.fetchImpl,
    });
    this.octopusSync = res;
    return res;
  }

  getStatus() {
    const b = this._cfg();
    const activeSources = [];
    if (b.glowCad?.enabled) activeSources.push("glow_cad_mqtt");
    if (b.haEnergy?.enabled) activeSources.push("ha_energy");
    if (b.genericMqttMeter?.enabled) activeSources.push("generic_mqtt_meter");
    return {
      glowCadEnabled: Boolean(b.glowCad?.enabled),
      haEnergyEnabled: Boolean(b.haEnergy?.enabled),
      genericMqttMeterEnabled: Boolean(b.genericMqttMeter?.enabled),
      activeSources,
      latestGas: this.latestGas,
      latestElec: this.latestElec,
      solarPvEnabled: Boolean(b.solarPv?.enabled || (b.haEnergy?.enabled && b.haEnergy?.solarExportEntityId) || (b.genericMqttMeter?.enabled && b.genericMqttMeter?.exportTopic)),
      latestExportWatts: this.latestExportWatts,
      octopusSync: this.octopusSync,
    };
  }
}
