/**
 * Unbound Heat v3.0.0 (Pillar 4): Local Real-Time Smart Meter, Octopus GraphQL,
 * Solar PV Export Thermal-Mass Dumping & Heat-Pump Legionella Scheduler.
 *
 * 100% zero external npm dependencies.
 */

import { EventEmitter } from "node:events";

const UK_GAS_M3_TO_KWH = 11.1868; // Volume * 1.02264 * 39.4 / 3.6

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

  if (isGas) {
    const gm = obj.gasmeter || obj;
    const energy = gm.energy?.import || gm;
    const rawDay = Number(energy.day ?? energy.dayKwh ?? NaN);
    const rawCum = Number(energy.cumulative ?? energy.cumulativeKwh ?? NaN);
    const rawVol = Number(energy.cumulativevol ?? NaN);
    const units = String(energy.units || "kWh").toLowerCase();
    const mult = units.includes("m3") || units.includes("m³") ? UK_GAS_M3_TO_KWH : 1;
    const dayKwh = Number.isFinite(rawDay) ? Number((rawDay * mult).toFixed(3)) : null;
    const cumulativeKwh = Number.isFinite(rawCum)
      ? Number((rawCum * mult).toFixed(3))
      : (Number.isFinite(rawVol) ? Number((rawVol * UK_GAS_M3_TO_KWH).toFixed(3)) : null);
    return {
      ts: now,
      fuel: "gas",
      source: "glow_cad_mqtt",
      dayKwh,
      cumulativeKwh,
      powerWatts: Number.isFinite(Number(gm.power?.value)) ? Math.round(Number(gm.power.value) * 1000) : null,
    };
  }

  if (isElec) {
    const em = obj.electricitymeter || obj;
    const pwr = em.power?.value ?? em.powerWatts ?? em.power;
    const pwrUnits = String(em.power?.units || "kW").toLowerCase();
    const powerWatts = Number.isFinite(Number(pwr))
      ? Math.round(pwrUnits === "kw" ? Number(pwr) * 1000 : Number(pwr))
      : null;
    const impDay = Number(em.energy?.import?.day ?? NaN);
    const impCum = Number(em.energy?.import?.cumulative ?? NaN);
    const expPower = em.power?.export ?? em.exportWatts ?? null;
    // Derive export watts from explicit export field OR signed negative import power (standard Glow CAD JSON)
    const derivedExportW = expPower != null && Number.isFinite(Number(expPower))
      ? Math.max(0, Math.round(Number(expPower)))
      : (powerWatts != null && powerWatts < 0 ? Math.abs(powerWatts) : 0);
    return {
      ts: now,
      fuel: "electricity",
      source: "glow_cad_mqtt",
      powerWatts,
      exportWatts: derivedExportW,
      dayKwh: Number.isFinite(impDay) ? Number(impDay.toFixed(3)) : null,
      cumulativeKwh: Number.isFinite(impCum) ? Number(impCum.toFixed(3)) : null,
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
    reason: `Storing ${Math.round(exp)}W surplus Solar PV export in thermal mass (+${boostC.toFixed(1)}°C)`,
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
 * Local Meter & Prosumer Bridge Service (subscribes to Glow CAD MQTT + Solar PV MQTT).
 */
export class LocalMeterBridgeService extends EventEmitter {
  constructor({ getConfig, mqtt = null, fetchImpl = globalThis.fetch } = {}) {
    super();
    this.getConfig = getConfig;
    this.mqtt = mqtt;
    this.fetchImpl = fetchImpl;
    this.latestGas = null;
    this.latestElec = null;
    this.latestExportWatts = 0;
    this.octopusSync = null;
    this._mqttHandler = null;
  }

  _cfg() {
    return this.getConfig?.()?.bridges || {};
  }

  start() {
    this.stop();
    const b = this._cfg();
    if (!this.mqtt) return;
    const topics = [];
    if (b.glowCad?.enabled) {
      const prefix = String(b.glowCad.topicPrefix || "glow/CAD/SENSOR").replace(/\/+$/, "");
      topics.push(`${prefix}/gasmeter`, `${prefix}/electricitymeter`);
    }
    if (b.solarPv?.enabled && b.solarPv.exportTopic) {
      topics.push(String(b.solarPv.exportTopic));
    }
    if (topics.length === 0) return;

    for (const t of topics) this.mqtt.subscribe(t);
    this._mqttHandler = (topic, payloadStr) => {
      if (b.solarPv?.enabled && topic === b.solarPv.exportTopic) {
        const w = Number(payloadStr);
        if (Number.isFinite(w)) {
          this.latestExportWatts = Math.max(0, Math.round(w));
          this.emit("solar_export", { ts: Date.now(), exportWatts: this.latestExportWatts });
        }
        return;
      }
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
    };
    this.mqtt.on("message", this._mqttHandler);
  }

  stop() {
    if (this.mqtt && this._mqttHandler) {
      this.mqtt.off("message", this._mqttHandler);
      this._mqttHandler = null;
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
    return {
      glowCadEnabled: Boolean(b.glowCad?.enabled),
      latestGas: this.latestGas,
      latestElec: this.latestElec,
      solarPvEnabled: Boolean(b.solarPv?.enabled),
      latestExportWatts: this.latestExportWatts,
      octopusSync: this.octopusSync,
    };
  }
}
