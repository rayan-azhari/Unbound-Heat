import { EventEmitter } from "node:events";

/**
 * Unbound Heat: Zero-dependency UK National Grid ESO (NESO) Carbon Intensity Client.
 * Fetches regional live & 24-hour forward gCO2/kWh from the same DNO region for
 * Great Britain postcodes, cleanly disables itself for non-GB locations (including
 * Northern Ireland / Channel Islands / international), and supports look-ahead
 * thermal-mass shifting for electric / heat-pump heating systems.
 */

const NON_GB_PREFIX_RE = /^(BT|IM|JE|GY)\d/i;
const FULL_UK_POSTCODE_RE = /^([A-Z]{1,2}\d[A-Z\d]?)\d[A-Z]{2}$/;
const OUTCODE_UK_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/;
const MAX_GRID_STALE_MS = 90 * 60 * 1000;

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
}) {
  if (!gridCfg?.enabled) {
    return { deltaC: 0, state: "disabled", reason: "" };
  }

  const rawBoost = Number(gridCfg.preheatBoostC ?? 0.5);
  const rawTrim = Number(gridCfg.peakTrimC ?? 0.5);
  const boostC = Number.isFinite(rawBoost) ? Math.max(0, Math.min(2.0, rawBoost)) : 0.5;
  const trimC = Number.isFinite(rawTrim) ? Math.max(0, Math.min(2.0, rawTrim)) : 0.5;

  // 1. Dynamic half-hourly or 3-band static Time-of-Use electricity tariff takes priority if active
  if (energyTariff?.isDynamicElec && Number.isFinite(energyTariff.unitRatePence)) {
    const rate = energyTariff.unitRatePence;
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
        reason: `Off-peak electricity window (${rate.toFixed(1)}p/kWh) · pre-warming +${boostC}°C`,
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
        reason: `Peak electricity tariff (${rate.toFixed(1)}p/kWh) · coasting -${trimC}°C`,
      };
    }
  }

  // Do not pre-heat a gas boiler during low-carbon electricity (increases natural gas burn & CO2)
  if (heatingSource === "gas_boiler") {
    return {
      deltaC: 0,
      state: "skipped_gas",
      reason: "Grid carbon shifting skipped for gas boiler (electric / heat-pump only)",
    };
  }

  // 2. UK National Grid Carbon Intensity signal (reject stale data > 90m)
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
        reason: `High-carbon peak grid (${g} gCO₂/kWh · ${gridData.index}) · coasting -${trimC}°C`,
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
        reason: `Low-carbon grid (${g} gCO₂/kWh · ${gridData.index}) · thermal shift +${boostC}°C`,
      };
    }
  }

  return { deltaC: 0, state: "neutral", reason: "" };
}

export class GridCarbonService extends EventEmitter {
  constructor(getConfig) {
    super();
    this.getConfig = getConfig;
    this.timer = null;
    this.retryTimer = null;
    this.data = null;
    this.lastError = null;
  }

  start() {
    this.refresh().catch(() => {});
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, 30 * 60 * 1000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  getData() {
    return this.data;
  }

  async refresh() {
    try {
      const cfg = this.getConfig();
      const loc = cfg?.location || {};
      const parsed = parseGbOutcode(loc.postcode);
      const inGb = parsed.isGb || (!String(loc.postcode || "").trim() && isWithinGbBounds(loc));

      if (!inGb) {
        this.data = {
          supported: false,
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
