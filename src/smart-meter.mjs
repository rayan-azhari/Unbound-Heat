import { EventEmitter } from "node:events";

export const GLOWMARKT_BASE_URL = "https://api.glowmarkt.com/api/v0-1";
export const BRIGHT_APPLICATION_ID = "b0f1b774-a586-4f72-9edd-27ead8aa7a8d";

function formatGlowmarktUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19);
}

export function extractGlowmarktResources(virtualEntities) {
  const list = Array.isArray(virtualEntities) ? virtualEntities : [];
  let gasResourceId = "";
  let elecResourceId = "";
  let gasName = "";
  let elecName = "";

  for (const ve of list) {
    const resources = Array.isArray(ve?.resources) ? ve.resources : [];
    for (const r of resources) {
      const id = String(r?.resourceId || "").trim();
      if (!id) continue;
      const classifier = String(r?.classifier || "").toLowerCase();
      const name = String(r?.name || "").toLowerCase();

      // Skip monetary cost resources (gas.consumption.cost, electricity.consumption.cost, etc.)
      if (classifier.includes("cost") || name.includes("cost")) continue;

      if (!gasResourceId && (classifier === "gas.consumption" || (classifier.includes("gas") && classifier.includes("consumption")) || name === "gas consumption")) {
        gasResourceId = id;
        gasName = r?.name || "Gas consumption";
      }
      if (!elecResourceId && (classifier === "electricity.consumption" || (classifier.includes("elec") && classifier.includes("consumption")) || name === "electricity consumption")) {
        elecResourceId = id;
        elecName = r?.name || "Electricity consumption";
      }
    }
  }

  return { gasResourceId, elecResourceId, gasName, elecName };
}

export function parseGlowmarktReadings(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const parsed = [];
  for (const tuple of rows) {
    if (!Array.isArray(tuple) || tuple.length < 2) continue;
    const rawTs = tuple[0];
    const rawVal = tuple[1];
    if (rawVal === null || rawVal === undefined) continue;
    const kwh = Number(rawVal);
    if (!Number.isFinite(kwh) || kwh < 0) continue;

    let ts;
    if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
      ts = rawTs < 1e12 ? rawTs * 1000 : rawTs;
    } else {
      ts = Date.parse(String(rawTs));
    }
    if (!Number.isFinite(ts)) continue;
    parsed.push({ ts: Math.round(ts), kwh: Number(kwh.toFixed(4)) });
  }
  return parsed;
}

export function computeElectricityMeterCost({ readings = [], energyService = null, energyCfg = {}, days = 1 }) {
  const tou = energyCfg?.tou || {};
  const fallbackRatePence = Number(tou.amberRatePence ?? 25.0);
  const standingPencePerDay = Math.max(0, Number(tou.standingChargePence ?? 36.0));

  let totalKwh = 0;
  let greenKwh = 0;
  let amberKwh = 0;
  let redKwh = 0;
  let unitCostPence = 0;

  for (const r of readings) {
    const kwh = Number(r?.kwh || 0);
    if (!Number.isFinite(kwh) || kwh <= 0) continue;
    totalKwh += kwh;
    const bandInfo = tou.enabled && energyService?.getActiveElectricityBand
      ? energyService.getActiveElectricityBand(new Date(r.ts))
      : null;

    if (bandInfo) {
      unitCostPence += kwh * bandInfo.ratePence;
      if (bandInfo.band === "green") greenKwh += kwh;
      else if (bandInfo.band === "red") redKwh += kwh;
      else amberKwh += kwh;
    } else {
      unitCostPence += kwh * fallbackRatePence;
      amberKwh += kwh;
    }
  }

  const unitCostGbp = Number((unitCostPence / 100).toFixed(2));
  const standingGbp = Number(((standingPencePerDay * Math.max(0.25, days)) / 100).toFixed(2));
  const totalGbp = Number((unitCostGbp + standingGbp).toFixed(2));
  const avgRatePence = totalKwh > 0 ? Number((unitCostPence / totalKwh).toFixed(2)) : fallbackRatePence;

  return {
    kwh: Number(totalKwh.toFixed(2)),
    intervals: readings.length,
    unitCostGbp,
    standingGbp,
    totalGbp,
    avgRatePence,
    bands: {
      greenKwh: Number(greenKwh.toFixed(2)),
      amberKwh: Number(amberKwh.toFixed(2)),
      redKwh: Number(redKwh.toFixed(2)),
    },
  };
}

// Calibrate boiler modulated output (kW) using median of clean 30-min heating intervals
// Median automatically rejects isolated hot-water (shower/tap) spikes during a heating window
export function calibrateBoilerOutputKw({ gasMeterReadings = [], thermostatReadings = [] }) {
  if (gasMeterReadings.length === 0 || thermostatReadings.length < 10) {
    return { calibratedKw: null, sampleIntervals: 0 };
  }

  // Bucket thermostat heating duration into 30-minute slots aligned to epoch half-hours
  const slotHeatMs = new Map();
  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    if (!cur?.heating_inferred) continue;
    const dt = Math.min(cur.ts - prev.ts, 5 * 60 * 1000);
    if (dt <= 0) continue;
    const slot = Math.floor(cur.ts / (30 * 60 * 1000)) * (30 * 60 * 1000);
    slotHeatMs.set(slot, (slotHeatMs.get(slot) || 0) + dt);
  }

  const impliedKws = [];
  for (const m of gasMeterReadings) {
    const slot = Math.floor(m.ts / (30 * 60 * 1000)) * (30 * 60 * 1000);
    const heatMs = slotHeatMs.get(slot) || 0;
    const heatHours = heatMs / 3600000;
    if (heatHours < 0.25) continue; // Need >= 15 min firing in this 30-min slot
    if (m.kwh < 0.4) continue;
    const kw = m.kwh / heatHours;
    if (kw >= 2.5 && kw <= 24.0) {
      impliedKws.push(kw);
    }
  }

  if (impliedKws.length < 3) {
    return { calibratedKw: null, sampleIntervals: impliedKws.length };
  }

  impliedKws.sort((a, b) => a - b);
  const mid = Math.floor(impliedKws.length / 2);
  const medianKw = impliedKws.length % 2 === 0
    ? (impliedKws[mid - 1] + impliedKws[mid]) / 2
    : impliedKws[mid];

  return {
    calibratedKw: Number((Math.round(medianKw * 2) / 2).toFixed(1)), // Rounded to nearest 0.5 kW
    rawMedianKw: Number(medianKw.toFixed(2)),
    sampleIntervals: impliedKws.length,
  };
}

// Disaggregate half-hourly gas meter readings into space heating vs domestic hot water (DHW)
export function disaggregateGasUsage({ gasMeterReadings = [], thermostatReadings = [] }) {
  const slotMs = 30 * 60 * 1000;
  const slots = new Map();
  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    const dt = Math.min(cur.ts - prev.ts, 5 * 60 * 1000);
    if (dt <= 0) continue;
    const slot = Math.floor(cur.ts / slotMs) * slotMs;
    let entry = slots.get(slot);
    if (!entry) {
      entry = { coveredMs: 0, heatMs: 0 };
      slots.set(slot, entry);
    }
    entry.coveredMs += dt;
    if (cur?.heating_inferred) entry.heatMs += dt;
  }

  const cal = calibrateBoilerOutputKw({ gasMeterReadings, thermostatReadings });
  const medianKw = cal.rawMedianKw ?? cal.calibratedKw ?? null;

  let totalGasKwh = 0;
  let spaceHeatingKwh = 0;
  let dhwKwh = 0;
  let unclassifiedKwh = 0;
  let coveredSlots = 0;

  for (const m of gasMeterReadings) {
    const kwh = Number(m?.kwh || 0);
    if (!Number.isFinite(kwh) || kwh < 0) continue;
    totalGasKwh += kwh;
    const slot = Math.floor(m.ts / slotMs) * slotMs;
    const info = slots.get(slot);
    if (!info || info.coveredMs < 5 * 60 * 1000) {
      unclassifiedKwh += kwh;
      continue;
    }
    coveredSlots++;
    const duty = info.heatMs / info.coveredMs;
    if (duty < 0.1) {
      dhwKwh += kwh;
    } else if (medianKw != null) {
      const heatHours = info.heatMs / 3600000;
      const expectedSpace = heatHours * medianKw;
      if (kwh > expectedSpace * 2.0 + 0.5) {
        spaceHeatingKwh += expectedSpace;
        dhwKwh += kwh - expectedSpace;
      } else {
        spaceHeatingKwh += kwh;
      }
    } else {
      spaceHeatingKwh += kwh;
    }
  }

  const dhwPct = totalGasKwh > 0 ? Number(((dhwKwh / totalGasKwh) * 100).toFixed(1)) : 0;
  const coveredDays = Math.max(0.25, (coveredSlots * 30) / 1440);
  const dhwDailyAvgKwh = coveredSlots > 0 ? Number((dhwKwh / coveredDays).toFixed(2)) : 0;

  return {
    totalGasKwh: Number(totalGasKwh.toFixed(2)),
    spaceHeatingKwh: Number(spaceHeatingKwh.toFixed(2)),
    dhwKwh: Number(dhwKwh.toFixed(2)),
    unclassifiedKwh: Number(unclassifiedKwh.toFixed(2)),
    dhwPct,
    dhwDailyAvgKwh,
    coveredSlots,
  };
}

// Compute empirical Home Heat Transfer Coefficient (HTC, W/K) from metered gas and indoor-outdoor delta-T
export function computeEmpiricalHTC({ gasMeterReadings = [], thermostatReadings = [], boilerEfficiencyPct = 91, disaggregation = null }) {
  if (gasMeterReadings.length < 24 || thermostatReadings.length < 30) {
    return { htcWPerK: null, avgDeltaTC: null, hoursAnalysed: 0 };
  }

  const minTs = gasMeterReadings[0].ts;
  const maxTs = gasMeterReadings[gasMeterReadings.length - 1].ts + 30 * 60 * 1000;
  const totalGasKwh = gasMeterReadings.reduce((acc, r) => acc + (Number(r.kwh) || 0), 0);
  const spanHours = (gasMeterReadings.length * 30) / 60;
  if (spanHours < 12 || totalGasKwh <= 1.0) {
    return { htcWPerK: null, avgDeltaTC: null, hoursAnalysed: Number(spanHours.toFixed(1)) };
  }

  // Integrate indoor-outdoor degree-hours across thermostat readings overlapping the meter span
  let degreeHours = 0;
  let coveredHours = 0;
  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    if (cur.ts < minTs || cur.ts > maxTs) continue;
    if (cur.indoor_c == null || cur.outdoor_c == null) continue;
    const dtHours = Math.min(cur.ts - prev.ts, 10 * 60 * 1000) / 3600000;
    if (dtHours <= 0) continue;
    const dT = cur.indoor_c - cur.outdoor_c;
    if (dT <= 0) continue;
    degreeHours += dT * dtHours;
    coveredHours += dtHours;
  }

  if (coveredHours < 10 || degreeHours <= 0) {
    return { htcWPerK: null, avgDeltaTC: null, hoursAnalysed: Number(coveredHours.toFixed(1)) };
  }

  const avgDeltaTC = degreeHours / coveredHours;
  if (avgDeltaTC < 4.0) {
    return { htcWPerK: null, avgDeltaTC: Number(avgDeltaTC.toFixed(1)), hoursAnalysed: Number(coveredHours.toFixed(1)) };
  }

  // Use measured DHW vs space-heating disaggregation when coverage is strong; otherwise fall back to 2.2 kWh/day
  const disagg = disaggregation || disaggregateGasUsage({ gasMeterReadings, thermostatReadings });
  let spaceHeatGasKwh;
  if (disagg.coveredSlots >= 16 && disagg.spaceHeatingKwh > 0.5) {
    spaceHeatGasKwh = disagg.spaceHeatingKwh;
  } else {
    const coverageRatio = Math.min(1, coveredHours / spanHours);
    const dhwAllowanceKwh = 2.2 * (coveredHours / 24);
    spaceHeatGasKwh = Math.max(0.5, totalGasKwh * coverageRatio - dhwAllowanceKwh);
  }
  const eff = Math.max(0.75, Math.min(0.98, Number(boilerEfficiencyPct || 91) / 100));
  const deliveredHeatWh = spaceHeatGasKwh * eff * 1000;
  const rawHtc = deliveredHeatWh / degreeHours;

  if (!Number.isFinite(rawHtc) || rawHtc < 20 || rawHtc > 600) {
    return { htcWPerK: null, avgDeltaTC: Number(avgDeltaTC.toFixed(1)), hoursAnalysed: Number(coveredHours.toFixed(1)) };
  }

  return {
    htcWPerK: Math.round(rawHtc),
    avgDeltaTC: Number(avgDeltaTC.toFixed(1)),
    hoursAnalysed: Number(coveredHours.toFixed(1)),
  };
}

export class SmartMeterService extends EventEmitter {
  constructor({ getConfig, saveConfig, db, energyService, fetchImpl = fetch }) {
    super();
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.db = db;
    this.energyService = energyService;
    this.fetchImpl = fetchImpl;
    this.timer = null;
    this.token = null;
    this.tokenExpMs = 0;
    this.lastSyncAt = null;
    this.lastError = null;
    this.syncPromise = null;
  }

  start() {
    const cfg = this.getConfig().smartMeter || {};
    if (cfg.enabled && cfg.username && cfg.password) {
      this.syncNow().catch(() => {});
    }
    const mins = Math.max(15, Math.min(180, Number(cfg.pollIntervalMinutes ?? 30)));
    this.timer = setInterval(() => {
      const latest = this.getConfig().smartMeter || {};
      if (latest.enabled && latest.username && latest.password) {
        this.syncNow().catch(() => {});
      }
    }, mins * 60 * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  invalidateToken() {
    this.token = null;
    this.tokenExpMs = 0;
  }

  async authenticate(username, password) {
    const res = await this.fetchImpl(`${GLOWMARKT_BASE_URL}/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        applicationId: BRIGHT_APPLICATION_ID,
      },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(15000),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.token) {
      throw new Error(data?.error || data?.message || `Glowmarkt auth failed (HTTP ${res.status})`);
    }
    this.token = String(data.token);
    const expSec = Number(data.exp);
    this.tokenExpMs = Number.isFinite(expSec) && expSec > 0
      ? (expSec < 1e12 ? expSec * 1000 : expSec) - 60000
      : Date.now() + 20 * 60 * 1000;
    return this.token;
  }

  async getValidToken(cfg) {
    if (this.token && Date.now() < this.tokenExpMs) {
      return this.token;
    }
    return this.authenticate(cfg.username, cfg.password);
  }

  async glowGet(endpointPath, cfg, retried = false) {
    const token = await this.getValidToken(cfg);
    const res = await this.fetchImpl(`${GLOWMARKT_BASE_URL}${endpointPath}`, {
      headers: {
        "Content-Type": "application/json",
        applicationId: BRIGHT_APPLICATION_ID,
        token,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 && !retried) {
      this.invalidateToken();
      return this.glowGet(endpointPath, cfg, true);
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json?.error || json?.message || `Glowmarkt API HTTP ${res.status}`);
    }
    return json;
  }

  async syncNow({ days = null } = {}) {
    if (this.syncPromise) {
      return this.syncPromise;
    }
    this.syncPromise = this._runSync({ days }).finally(() => {
      this.syncPromise = null;
    });
    return this.syncPromise;
  }

  async _runSync({ days = null } = {}) {
    const fullCfg = this.getConfig();
    const sm = fullCfg.smartMeter || {};
    if (!sm.username || !sm.password) {
      this.lastError = "Enter your Hildebrand Bright email and password first";
      return { ok: false, error: this.lastError };
    }

    try {
      let gasId = String(sm.gasResourceId || "").trim();
      let elecId = String(sm.elecResourceId || "").trim();

      if (!gasId || !elecId) {
        const ves = await this.glowGet("/virtualentity", sm);
        const found = extractGlowmarktResources(ves);
        let changed = false;
        if (!gasId && found.gasResourceId) { gasId = found.gasResourceId; changed = true; }
        if (!elecId && found.elecResourceId) { elecId = found.elecResourceId; changed = true; }
        if (changed && typeof this.saveConfig === "function") {
          this.saveConfig({
            smartMeter: {
              gasResourceId: gasId,
              elecResourceId: elecId,
            },
          });
        }
      }

      if (!gasId && !elecId) {
        this.lastError = "Bright account verified, but no gas or electricity smart-meter resources found yet (DCC verification may still be pending)";
        this.emit("update");
        return { ok: false, error: this.lastError, gasResourceId: "", elecResourceId: "" };
      }

      // First sync pulls 7 days of half-hourly readings; routine syncs backfill the last 48 hours.
      // Chunk requests into windows of at most 7 days to respect Glowmarkt PT30M query caps.
      const existing = this.db.getMeterSummary(0);
      const lookbackDays = days != null ? days : (existing.gasIntervals === 0 && existing.elecIntervals === 0 ? 7 : 2);
      const nowMs = Date.now();
      const totalStartMs = nowMs - lookbackDays * 86400 * 1000;
      const CHUNK_MS = 7 * 86400 * 1000;

      const windows = [];
      for (let wStart = totalStartMs; wStart < nowMs; wStart += CHUNK_MS) {
        windows.push({ fromMs: wStart, toMs: Math.min(nowMs, wStart + CHUNK_MS) });
      }

      let gasCount = 0;
      let elecCount = 0;
      for (const win of windows) {
        const fromStr = formatGlowmarktUtc(win.fromMs);
        const toStr = formatGlowmarktUtc(win.toMs);
        const qs = `from=${encodeURIComponent(fromStr)}&to=${encodeURIComponent(toStr)}&period=PT30M&offset=0&function=sum`;
        if (gasId) {
          const gasJson = await this.glowGet(`/resource/${encodeURIComponent(gasId)}/readings?${qs}`, sm);
          const gasItems = parseGlowmarktReadings(gasJson);
          gasCount += this.db.upsertMeterReadings("gas", gasItems, "glowmarkt");
        }
        if (elecId) {
          const elecJson = await this.glowGet(`/resource/${encodeURIComponent(elecId)}/readings?${qs}`, sm);
          const elecItems = parseGlowmarktReadings(elecJson);
          elecCount += this.db.upsertMeterReadings("electricity", elecItems, "glowmarkt");
        }
      }

      // Auto-calibrate energy.boilerOutputKw when enough clean heating intervals exist
      let calibratedKw = null;
      if (sm.autoCalibrateBoilerKw !== false && gasId) {
        const since7d = nowMs - 7 * 86400 * 1000;
        const gas7d = this.db.getMeterReadingsSince("gas", since7d);
        const th7d = this.db.getReadingsSince(since7d, 6000, fullCfg.matter?.nodeId || 1);
        const cal = calibrateBoilerOutputKw({ gasMeterReadings: gas7d, thermostatReadings: th7d });
        if (cal.calibratedKw != null && cal.sampleIntervals >= 6) {
          calibratedKw = cal.calibratedKw;
          const currentKw = Number(fullCfg.energy?.boilerOutputKw ?? 5.5);
          if (Math.abs(calibratedKw - currentKw) >= 0.4 && typeof this.saveConfig === "function") {
            this.saveConfig({ energy: { boilerOutputKw: calibratedKw } });
            this.db.logEvent(
              "system",
              `Calibrated boiler output to ${calibratedKw} kW`,
              `Learned from ${cal.sampleIntervals} metered gas heating intervals (was ${currentKw} kW)`
            );
          }
        }
      }

      this.lastSyncAt = nowMs;
      this.lastError = null;
      this.emit("update");
      return {
        ok: true,
        syncedAt: nowMs,
        gasIntervals: gasCount,
        elecIntervals: elecCount,
        gasResourceId: gasId,
        elecResourceId: elecId,
        calibratedKw,
      };
    } catch (err) {
      this.lastError = err.message;
      this.emit("error_log", `Smart meter sync failed: ${err.message}`);
      this.emit("update");
      return { ok: false, error: err.message };
    }
  }

  getMeteredSummary({ sinceMs, hours = 24, nodeId = 1, thermal = null }) {
    const cfg = this.getConfig();
    const sm = cfg.smartMeter || {};
    const eCfg = cfg.energy || {};
    const currency = eCfg.currencySymbol || "£";
    const days = Math.max(0.25, Number(hours || 24) / 24);

    const gasReadings = this.db.getMeterReadingsSince("gas", sinceMs);
    const elecReadings = this.db.getMeterReadingsSince("electricity", sinceMs);

    const gasKwh = Number(gasReadings.reduce((s, r) => s + (Number(r.kwh) || 0), 0).toFixed(2));
    const { unitRatePence } = this.energyService?.getActiveGasUnitRatePence
      ? this.energyService.getActiveGasUnitRatePence()
      : this.energyService?.getActiveUnitRatePence
        ? this.energyService.getActiveUnitRatePence()
        : { unitRatePence: Number(eCfg.unitRatePence ?? 6.24) };
    const gasStandingPence = Math.max(0, Number(eCfg.standingChargePence ?? 31.6));
    const gasUnitCostGbp = Number(((gasKwh * unitRatePence) / 100).toFixed(2));
    const gasStandingGbp = Number(((gasStandingPence * days) / 100).toFixed(2));
    const gasTotalGbp = Number((gasUnitCostGbp + gasStandingGbp).toFixed(2));

    const elec = computeElectricityMeterCost({
      readings: elecReadings,
      energyService: this.energyService,
      energyCfg: eCfg,
      days,
    });

    const thWindow = gasReadings.length > 0 ? this.db.getReadingsSince(sinceMs, 6000, nodeId) : [];
    const disaggregation = gasReadings.length > 0
      ? disaggregateGasUsage({ gasMeterReadings: gasReadings, thermostatReadings: thWindow })
      : null;

    // 7-day rolling calibration & empirical HTC
    const since7d = Date.now() - 7 * 86400 * 1000;
    const gas7d = this.db.getMeterReadingsSince("gas", since7d);
    const th7d = gas7d.length >= 3 ? this.db.getReadingsSince(since7d, 5000, nodeId) : [];
    const calibration = calibrateBoilerOutputKw({ gasMeterReadings: gas7d, thermostatReadings: th7d });
    const disagg7d = gas7d.length >= 24 ? disaggregateGasUsage({ gasMeterReadings: gas7d, thermostatReadings: th7d }) : null;
    const htc = computeEmpiricalHTC({
      gasMeterReadings: gas7d,
      thermostatReadings: th7d,
      boilerEfficiencyPct: thermal?.estimatedEfficiencyPct ?? 91,
      disaggregation: disagg7d,
    });

    return {
      enabled: Boolean(sm.enabled),
      configured: Boolean(sm.username && sm.password),
      provider: sm.provider || "glowmarkt",
      hasGasResource: Boolean(sm.gasResourceId),
      hasElecResource: Boolean(sm.elecResourceId),
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      currency,
      gas: {
        kwh: gasKwh,
        intervals: gasReadings.length,
        latestTs: gasReadings.at(-1)?.ts || null,
        unitCostGbp: gasUnitCostGbp,
        standingGbp: gasStandingGbp,
        totalGbp: gasTotalGbp,
      },
      electricity: elec,
      disaggregation,
      calibration,
      htc,
    };
  }
}
