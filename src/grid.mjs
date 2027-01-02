import { EventEmitter } from "node:events";
import { resolveLocale, formatMinorRate, formatDeltaTemp } from "./units.mjs";

/**
 * Unbound Heat: Zero-dependency Grid Carbon Intensity Client.
 * Supports:
 *  - UK National Grid ESO (NESO) regional live & 24h forward gCO2/kWh for GB postcodes
 *  - `ha_carbon_sensor`: Any Home Assistant gCO2/kWh entity (e.g. Electricity Maps HA integration)
 *    for global non-GB heat-pump / electric homes
 * Cleanly disables itself for non-GB locations without an HA carbon sensor, and enforces
 * the gas-boiler safety guard on thermal-mass shifting.
 */

const NON_GB_PREFIX_RE = /^(BT|IM|JE|GY)\d/i;
const FULL_UK_POSTCODE_RE = /^([A-Z]{1,2}\d[A-Z\d]?)\d[A-Z]{2}$/;
const OUTCODE_UK_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/;
const MAX_GRID_STALE_MS = 90 * 60 * 1000;
const HA_UNAVAILABLE_STATES = new Set(["", "unknown", "unavailable", "none", "null"]);

function classifyCarbonIndex(gco2) {
  if (gco2 < 50) return "very low";
  if (gco2 < 120) return "low";
  if (gco2 < 220) return "moderate";
  if (gco2 < 320) return "high";
  return "very high";
}

function parseCarbonTimestamp(raw) {
  if (raw === null || raw === undefined || raw === "") return NaN;
  if (typeof raw === "number") return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  const s = String(raw).trim();
  if (!s) return NaN;
  const norm = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? s.replace(/\s+/, "T") : s;
  return Date.parse(norm);
}

/**
 * Parse a Home Assistant carbon intensity entity (e.g. Electricity Maps `sensor.*co2_intensity*`)
 * into the canonical GridCarbonService payload (`gCO2/kWh`, optional forward slots, p30/p80).
 */
export function parseHaCarbonEntityState(evt, { nowMs = Date.now() } = {}) {
  if (!evt || typeof evt !== "object" || !evt.entityId) return null;
  const entityId = String(evt.entityId).trim().toLowerCase();
  const rawState = String(evt.state ?? "").trim();
  if (evt.missing || HA_UNAVAILABLE_STATES.has(rawState.toLowerCase())) return null;

  const rawNum = Number(rawState);
  if (!Number.isFinite(rawNum) || rawNum < 0) return null;

  const attrs = evt.attributes && typeof evt.attributes === "object" ? evt.attributes : {};
  const unitStr = String(attrs.unit_of_measurement || "").trim().toLowerCase();
  // Convert kgCO2/kWh -> gCO2/kWh if reported in kg
  const mult = unitStr.includes("kg") ? 1000 : 1;
  const currentGco2 = Math.round(rawNum * mult);
  if (!Number.isFinite(currentGco2) || currentGco2 < 0 || currentGco2 > 2500) return null;

  const upcomingSlots = [];
  const forecastValues = [];
  for (const key of ["forecast", "forecasts", "upcoming", "data"]) {
    const arr = attrs[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const fromMs = parseCarbonTimestamp(item.from ?? item.start ?? item.datetime ?? item.time ?? item.ts);
      const explicitToMs = parseCarbonTimestamp(item.to ?? item.end);
      const rawVal = item.gco2 ?? item.carbonIntensity ?? item.carbon_intensity ?? item.intensity ?? item.value;
      if (!Number.isFinite(fromMs) || rawVal === null || rawVal === undefined || rawVal === "") continue;
      const v = Number(rawVal) * mult;
      if (!Number.isFinite(v) || v < 0 || v > 2500) continue;
      const rounded = Math.round(v);
      const slot = { fromMs, gco2: rounded };
      if (Number.isFinite(explicitToMs) && explicitToMs > fromMs) slot.toMs = explicitToMs;
      upcomingSlots.push(slot);
      forecastValues.push(rounded);
    }
    if (upcomingSlots.length > 0) break;
  }

  upcomingSlots.sort((a, b) => a.fromMs - b.fromMs);
  for (let i = 0; i < upcomingSlots.length; i++) {
    if (!Number.isFinite(upcomingSlots[i].toMs)) {
      const nextFrom = upcomingSlots[i + 1]?.fromMs;
      const prevGap = i > 0 ? upcomingSlots[i].fromMs - upcomingSlots[i - 1].fromMs : NaN;
      const inferredStep = Number.isFinite(nextFrom) && nextFrom > upcomingSlots[i].fromMs && (nextFrom - upcomingSlots[i].fromMs) <= 4 * 3600000
        ? nextFrom - upcomingSlots[i].fromMs
        : (Number.isFinite(prevGap) && prevGap > 0 && prevGap <= 4 * 3600000 ? prevGap : 60 * 60000);
      upcomingSlots[i].toMs = upcomingSlots[i].fromMs + inferredStep;
    }
  }
  const sortedVals = [...forecastValues].sort((a, b) => a - b);
  const p30Gco2 = sortedVals.length >= 4 ? sortedVals[Math.floor(sortedVals.length * 0.3)] : null;
  const p80Gco2 = sortedVals.length >= 4 ? sortedVals[Math.floor(sortedVals.length * 0.8)] : null;
  const regionName = String(
    attrs.zone_name || attrs.country_code || attrs.friendly_name || entityId
  ).trim().slice(0, 80);

  return {
    supported: true,
    provider: "ha_carbon_sensor",
    entityId,
    currentGco2,
    index: classifyCarbonIndex(currentGco2),
    regionName,
    p30Gco2,
    p80Gco2,
    upcomingSlots: upcomingSlots.slice(0, 48),
    fetchedAt: Number.isFinite(Number(evt.ts)) ? Number(evt.ts) : nowMs,
  };
}

export function parseGbOutcode(rawPostcode = "") {
  const cleaned = String(rawPostcode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned) return { isGb: false, outcode: "", reason: "empty" };
  if (NON_GB_PREFIX_RE.test(cleaned)) {
    return { isGb: false, outcode: "", reason: "non_gb_territory" };
  }
  const fullMatch = cleaned.match(FULL_UK_POSTCODE_RE);
  if (fullMatch) return { isGb: true, outcode: fullMatch[1], reason: "ok" };
  if (OUTCODE_UK_RE.test(cleaned)) return { isGb: true, outcode: cleaned, reason: "ok" };
  return { isGb: false, outcode: "", reason: "non_uk_postcode" };
}

function isWithinGbBounds(loc = {}) {
  const lat = Number(loc?.latitude);
  const lon = Number(loc?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return lat >= 49.8 && lat <= 60.9 && lon >= -8.2 && lon <= 1.8;
}

export function computeGridShift({
  gridData,
  gridCfg,
  energyTariff = null,
  heatingSource = null,
  localHour = 12,
  nowMs = Date.now(),
  locale = null,
}) {
  if (!gridCfg?.enabled) {
    return { deltaC: 0, state: "disabled", reason: "" };
  }

  const loc = resolveLocale(locale);
  const fmtShiftDelta = (d) => formatDeltaTemp(d, loc, {
    decimals: loc.tempUnit === "C" && Number.isInteger(d) ? 0 : 1,
    signed: true,
  });

  const rawBoost = Number(gridCfg.preheatBoostC ?? 0.5);
  const rawTrim = Number(gridCfg.peakTrimC ?? 0.5);
  const boostC = Number.isFinite(rawBoost) ? Math.max(0, Math.min(2.0, rawBoost)) : 0.5;
  const trimC = Number.isFinite(rawTrim) ? Math.max(0, Math.min(2.0, rawTrim)) : 0.5;

  // Never shift or pre-heat a gas boiler on electricity ToU or grid carbon signals!
  if (heatingSource === "gas_boiler") {
    return {
      deltaC: 0,
      state: "skipped_gas",
      reason: "Grid / electricity ToU shifting skipped for gas boiler (electric / heat-pump only)",
    };
  }

  // 1. Dynamic half-hourly or 3-band static Time-of-Use electricity tariff takes priority if active
  if (energyTariff?.isDynamicElec && Number.isFinite(energyTariff.unitRatePence)) {
    const rate = energyTariff.unitRatePence;
    const rateLabel = formatMinorRate(rate, loc, { decimals: 1 });
    const isOvernight = localHour >= 22 || localHour < 6;
    // Avoid baking sleeping bedrooms all night unless a peak window approaches or daytime off-peak
    const slots = Array.isArray(energyTariff.slots) ? energyTariff.slots : [];
    const peakSoon = !isOvernight || slots.length === 0 || slots.some(
      (s) => s.fromMs > nowMs && s.fromMs <= nowMs + 3 * 3600 * 1000 &&
        (energyTariff.p80Pence != null ? s.ratePence >= energyTariff.p80Pence : s.ratePence >= 30)
    );

    if (
      peakSoon &&
      (energyTariff.touBand === "green" ||
        rate <= 14 ||
        (energyTariff.p30Pence != null && rate <= energyTariff.p30Pence))
    ) {
      return {
        deltaC: boostC,
        state: "preheat",
        reason: `Off-peak electricity window (${rateLabel}) · pre-warming ${fmtShiftDelta(boostC)}`,
      };
    }
    if (
      energyTariff.touBand === "red" ||
      rate >= 30 ||
      (energyTariff.p80Pence != null && rate >= energyTariff.p80Pence && localHour >= 16 && localHour < 19)
    ) {
      return {
        deltaC: -trimC,
        state: "coast",
        reason: `Peak electricity tariff (${rateLabel}) · coasting ${fmtShiftDelta(-trimC)}`,
      };
    }
  }

  // 2. Grid Carbon Intensity signal (UK NESO or Home Assistant carbon entity; reject stale data > 90m)
  if (gridData && gridData.supported !== false && Number.isFinite(gridData.currentGco2)) {
    if (Number.isFinite(gridData.fetchedAt) && (nowMs - gridData.fetchedAt) > MAX_GRID_STALE_MS) {
      return { deltaC: 0, state: "stale", reason: "Grid carbon telemetry stale (>90m)" };
    }
    const g = gridData.currentGco2;
    const lowThresh = Number.isFinite(Number(gridCfg.lowCarbonThresholdGco2)) ? Number(gridCfg.lowCarbonThresholdGco2) : 140;
    const highThresh = Number.isFinite(Number(gridCfg.highCarbonThresholdGco2)) ? Number(gridCfg.highCarbonThresholdGco2) : 240;

    if (g >= highThresh || (localHour >= 16 && localHour < 19 && gridData.p80Gco2 != null && g >= gridData.p80Gco2)) {
      return {
        deltaC: -trimC,
        state: "coast",
        reason: `High-carbon peak grid (${g} gCO₂/kWh · ${gridData.index}) · coasting ${fmtShiftDelta(-trimC)}`,
      };
    }

    const isOvernight = localHour >= 22 || localHour < 6;
    const upcoming = Array.isArray(gridData.upcomingSlots) ? gridData.upcomingSlots : [];
    const dirtyPeakSoon = !isOvernight || upcoming.length === 0 || upcoming.some(
      (s) => s.fromMs > nowMs && s.fromMs <= nowMs + 3 * 3600 * 1000 &&
        (s.gco2 >= highThresh || (gridData.p80Gco2 != null && s.gco2 >= gridData.p80Gco2))
    );

    if (dirtyPeakSoon && (g <= lowThresh || (gridData.p30Gco2 != null && g <= gridData.p30Gco2 && g < highThresh))) {
      return {
        deltaC: boostC,
        state: "preheat",
        reason: `Low-carbon grid (${g} gCO₂/kWh · ${gridData.index}) · thermal shift ${fmtShiftDelta(boostC)}`,
      };
    }
  }

  return { deltaC: 0, state: "neutral", reason: "" };
}

export class GridCarbonService extends EventEmitter {
  constructor(getConfig, { haBridge = null } = {}) {
    super();
    this.getConfig = getConfig;
    this.haBridge = haBridge || null;
    this._haHandler = null;
    this.timer = null;
    this.retryTimer = null;
    this.data = null;
    this.lastError = null;
    if (this.haBridge) {
      this.attachHaBridge(this.haBridge);
    }
  }

  _haCarbonTarget() {
    const gCfg = this.getConfig?.()?.gridOpt || {};
    const provider = String(gCfg.provider || "auto").trim().toLowerCase();
    const entityId = String(gCfg.haCarbonEntity || "").trim().toLowerCase();
    const useHa = Boolean(entityId && (provider === "ha_carbon_sensor" || provider === "auto"));
    return { provider, entityId, useHa, strictHa: provider === "ha_carbon_sensor" };
  }

  attachHaBridge(haBridge) {
    if (this.haBridge && this._haHandler) {
      this.haBridge.off?.("entity_state", this._haHandler);
    }
    this.haBridge = haBridge || null;
    this._haHandler = null;
    if (this.haBridge) {
      this._haHandler = (evt) => this.ingestHaCarbonState(evt);
      this.haBridge.on?.("entity_state", this._haHandler);
      this.reconcileHaSubscriptions();
    }
  }

  reconcileHaSubscriptions() {
    if (!this.haBridge) return;
    const { entityId, useHa } = this._haCarbonTarget();
    this.haBridge.setSubscribedEntities?.("grid_carbon", useHa ? [entityId] : []);
  }

  ingestHaCarbonState(evt, nowMs = Date.now()) {
    const { entityId, useHa } = this._haCarbonTarget();
    if (!useHa || !evt?.entityId) return null;
    if (String(evt.entityId).trim().toLowerCase() !== entityId) return null;
    const parsed = parseHaCarbonEntityState(evt, { nowMs });
    if (!parsed) return null;
    this.data = parsed;
    this.lastError = null;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.emit("update", this.data);
    return this.data;
  }

  start() {
    if (this.haBridge && !this._haHandler) {
      this.attachHaBridge(this.haBridge);
    } else {
      this.reconcileHaSubscriptions();
    }
    this.refresh().catch(() => {});
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, 30 * 60 * 1000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.haBridge && this._haHandler) {
      this.haBridge.off?.("entity_state", this._haHandler);
      this._haHandler = null;
    }
    if (this.haBridge) {
      this.haBridge.setSubscribedEntities?.("grid_carbon", []);
    }
  }

  getData() {
    return this.data;
  }

  async refresh() {
    try {
      const cfg = this.getConfig();
      const loc = cfg?.location || {};
      this.reconcileHaSubscriptions();

      const { entityId, useHa, strictHa } = this._haCarbonTarget();
      if (useHa) {
        const cached = this.haBridge?.getEntityState?.(entityId);
        if (cached) {
          const parsed = this.ingestHaCarbonState(cached);
          if (parsed) return parsed;
        }
        // Preserve already-received live HA carbon data across periodic refreshes
        if (
          this.data?.provider === "ha_carbon_sensor" &&
          this.data.entityId === entityId &&
          Number.isFinite(this.data.currentGco2)
        ) {
          return this.data;
        }
        const parsedLoc = parseGbOutcode(loc.postcode);
        const inGbForAuto = parsedLoc.isGb || (!String(loc.postcode || "").trim() && isWithinGbBounds(loc));
        if (strictHa || !inGbForAuto) {
          if (!this.data || this.data.provider !== "ha_carbon_sensor" || this.data.entityId !== entityId) {
            this.data = {
              supported: true,
              provider: "ha_carbon_sensor",
              entityId,
              currentGco2: null,
              index: "pending",
              regionName: entityId || "HA Carbon Sensor",
              p30Gco2: null,
              p80Gco2: null,
              upcomingSlots: [],
              fetchedAt: Date.now(),
            };
          }
          this.lastError = null;
          this.emit("update", this.data);
          return this.data;
        }
      } else if (strictHa) {
        this.data = {
          supported: false,
          provider: "ha_carbon_sensor",
          entityId: "",
          currentGco2: null,
          index: "unconfigured",
          regionName: "HA Carbon Sensor not configured",
          p30Gco2: null,
          p80Gco2: null,
          upcomingSlots: [],
          fetchedAt: Date.now(),
        };
        this.lastError = null;
        this.emit("update", this.data);
        return this.data;
      }

      const parsed = parseGbOutcode(loc.postcode);
      const inGb = parsed.isGb || (!String(loc.postcode || "").trim() && isWithinGbBounds(loc));

      if (!inGb) {
        this.data = {
          supported: false,
          provider: "uk_neso",
          currentGco2: null,
          index: "unsupported",
          regionName: parsed.reason === "non_gb_territory" ? "Outside GB Grid" : "Non-GB Location",
          p30Gco2: null,
          p80Gco2: null,
          upcomingSlots: [],
          fetchedAt: Date.now(),
        };
        this.lastError = null;
        this.emit("update", this.data);
        return this.data;
      }

      const nowIso = new Date().toISOString().slice(0, 16) + "Z";
      let currentGco2 = null;
      let index = "moderate";
      let regionName = "Great Britain";
      let forecastValues = [];
      let upcomingSlots = [];

      const extractNum = (item) => {
        const raw = item?.intensity?.actual ?? item?.intensity?.forecast;
        if (raw === null || raw === undefined) return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : null;
      };

      // Primary: single regional 24h forward-curve endpoint so current & percentiles match the same DNO region
      // Note: NESO Carbon Intensity API requires unencoded ":" in YYYY-MM-DDThh:mmZ path segments (rejects %3A with 400).
      if (parsed.outcode) {
        const regFwRes = await fetch(
          `https://api.carbonintensity.org.uk/regional/intensity/${nowIso}/fw24h/postcode/${encodeURIComponent(parsed.outcode)}`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (regFwRes.ok) {
          const regJson = await regFwRes.json();
          const entry = Array.isArray(regJson.data) ? regJson.data[0] : regJson.data;
          const list = Array.isArray(entry?.data) ? entry.data : [];
          if (entry?.shortname) regionName = entry.shortname;
          for (const item of list) {
            const val = extractNum(item);
            if (val === null) continue;
            forecastValues.push(val);
            const fromMs = item.from ? Date.parse(item.from) : NaN;
            if (Number.isFinite(fromMs)) upcomingSlots.push({ fromMs, gco2: Math.round(val) });
          }
          if (list[0]) {
            const firstVal = extractNum(list[0]);
            if (firstVal !== null) {
              currentGco2 = Math.round(firstVal);
              index = list[0].intensity?.index || "moderate";
            }
          }
        }
      }

      // Fallback to national GB forward curve ONLY for valid GB locations when regional lookup fails
      if (currentGco2 == null) {
        const fwRes = await fetch(
          `https://api.carbonintensity.org.uk/intensity/${nowIso}/fw24h`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (fwRes.ok) {
          const fwJson = await fwRes.json();
          const list = Array.isArray(fwJson.data) ? fwJson.data : [];
          forecastValues = [];
          upcomingSlots = [];
          for (const d of list) {
            const val = extractNum(d);
            if (val === null) continue;
            forecastValues.push(val);
            const fromMs = d.from ? Date.parse(d.from) : NaN;
            if (Number.isFinite(fromMs)) upcomingSlots.push({ fromMs, gco2: Math.round(val) });
          }
          if (list[0]) {
            const firstVal = extractNum(list[0]);
            if (firstVal !== null) {
              currentGco2 = Math.round(firstVal);
              index = list[0].intensity?.index || "moderate";
            }
          }
        }
      }

      if (currentGco2 == null) {
        throw new Error("No valid carbon intensity readings returned");
      }

      const sorted = [...forecastValues].sort((a, b) => a - b);
      const p30Gco2 = sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.3)]) : null;
      const p80Gco2 = sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.8)]) : null;

      this.data = {
        supported: true,
        provider: "uk_neso",
        currentGco2,
        index,
        regionName,
        p30Gco2,
        p80Gco2,
        upcomingSlots: upcomingSlots.slice(0, 48),
        fetchedAt: Date.now(),
      };
      this.lastError = null;
      if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
      this.emit("update", this.data);
      return this.data;
    } catch (err) {
      this.lastError = err.message;
      this.emit("error_log", `Grid carbon fetch failed: ${err.message}`);
      if (!this.data && !this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.refresh().catch(() => {});
        }, 5 * 60 * 1000);
        this.retryTimer.unref?.();
      }
      return this.data;
    }
  }
}
