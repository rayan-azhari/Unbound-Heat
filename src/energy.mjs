/**
 * Unbound Heat: UK Gas & Electricity Cost/Savings Estimator + Dew-Point / Condensation Physics.
 * Supports fixed p/kWh tariffs, 3-band static Time-of-Use electricity tariffs,
 * live Octopus Energy UK Tracker gas, and cached half-hourly Agile / Cosy electricity slots.
 */

const MAGNUS_A = 17.625;
const MAGNUS_B = 243.04;

function calcDewPointC(tempC, humidityPct) {
  const rh = Math.max(1, Math.min(100, humidityPct));
  const gamma = (MAGNUS_A * tempC) / (MAGNUS_B + tempC) + Math.log(rh / 100);
  return Number(((MAGNUS_B * gamma) / (MAGNUS_A - gamma)).toFixed(1));
}

// Alduchov & Eskridge (1996) Magnus saturation vapour pressure & dew-point calculation
export function computeAirHealth({ indoorC, humidityPct, outdoorC, outdoorHumidityPct = null, isTopFloor = true }) {
  if (!Number.isFinite(indoorC) || !Number.isFinite(humidityPct)) {
    return null;
  }
  const rh = Math.max(1, Math.min(100, humidityPct));
  const dewPointC = calcDewPointC(indoorC, rh);

  // Outdoor dew point determines whether opening windows actually purges moisture in absolute terms
  const outdoorDewPointC = Number.isFinite(outdoorC) && Number.isFinite(outdoorHumidityPct)
    ? calcDewPointC(outdoorC, outdoorHumidityPct)
    : null;
  const outdoorDrier = outdoorDewPointC != null
    ? outdoorDewPointC < dewPointC - 1.5
    : null;

  // Estimate cold external corner surface temperature via BS EN ISO 13788 / BRE IP 1/06 temperature factor (fRsi).
  // Statutory UK dwelling minimum is 0.75; 0.72 is a conservative exposed-corner proxy for top-floor junctions.
  const outC = Number.isFinite(outdoorC) ? outdoorC : indoorC - 12;
  const fRsi = isTopFloor ? 0.72 : 0.78;
  const estWallTempC = Number((outC + fRsi * (indoorC - outC)).toFixed(1));

  // Relative humidity at the cold wall surface (BS EN ISO 13788: sustained >= 80% surface RH risks mould growth)
  const satVp = (t) => Math.exp((MAGNUS_A * t) / (MAGNUS_B + t));
  const actualVp = (rh / 100) * satVp(indoorC);
  const wallRhPct = Math.min(100, Math.round((actualVp / satVp(estWallTempC)) * 100));

  const marginToDewC = Number((estWallTempC - dewPointC).toFixed(1));

  let riskLevel = "low";
  let riskLabel = "Healthy air";
  let advice = "Indoor humidity and cold-wall margin are in a healthy comfort zone.";

  if (wallRhPct >= 80 || marginToDewC <= 1.5 || rh >= 70) {
    riskLevel = "high";
    riskLabel = "Condensation / mould risk";
    if (outdoorDrier === false) {
      advice = `Cold external corners are near dew point (sustained >=80% surface RH risks mould). Use extractor / dehumidifier (outdoor air is humid, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else if (outdoorDrier === true) {
      advice = `Cold external corners are near dew point (sustained >=80% surface RH risks mould). Open windows for 5 minutes to purge moisture (outdoor air is drier, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else {
      advice = "Cold external corners are near dew point (sustained >=80% surface RH risks mould). Ventilate for 5 minutes to purge moisture.";
    }
  } else if (wallRhPct >= 68 || marginToDewC <= 3.5 || rh >= 62) {
    riskLevel = "moderate";
    riskLabel = "Elevated moisture";
    if (outdoorDrier === false) {
      advice = `Humidity is climbing near colder external walls. Use extractor / dehumidifier after cooking or showering (outdoor air is humid, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else if (outdoorDrier === true) {
      advice = `Humidity is climbing near colder external walls. Brief ventilation will help (outdoor air is drier, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else {
      advice = "Humidity is climbing near colder external walls. Consider brief ventilation after cooking or showering.";
    }
  }

  return {
    dewPointC,
    outdoorDewPointC,
    outdoorDrier,
    estWallTempC,
    wallRhPct,
    marginToDewC,
    riskLevel,
    riskLabel,
    advice,
  };
}

function estimateAdaptiveMaxGapMin(readings) {
  if (!Array.isArray(readings) || readings.length < 3) return 5;
  const gaps = [];
  for (let i = 1; i < readings.length; i++) {
    const g = (readings[i].ts - readings[i - 1].ts) / 60000;
    if (g > 0 && g <= 60) gaps.push(g);
  }
  if (gaps.length === 0) return 5;
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return Math.max(5, Math.min(30, median * 1.5));
}

export class EnergyCostService {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.timer = null;
    this.liveTariff = null;
    this.liveGasTariff = null;  // { unitRatePence, source, fetchedAt, validFromMs, validToMs }
    this.liveElecTariff = null; // { unitRatePence, source, isDynamicElec, slots, p30Pence, p80Pence, fetchedAt }
  }

  start() {
    this.refreshTariff();
    this.timer = setInterval(() => this.refreshTariff(), 3 * 60 * 60 * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async refreshTariff() {
    const eCfg = this.getConfig().energy || {};
    const mode = eCfg.tariffMode || "fixed";
    if (!["octopus", "octopus_agile", "octopus_cosy"].includes(mode)) {
      this.liveGasTariff = null;
      this.liveElecTariff = null;
      this.liveTariff = null;
      return null;
    }

    const region = String(eCfg.octopusRegion || "C").toUpperCase().replace(/[^A-Z]/g, "") || "C";

    // Octopus Agile / Cosy half-hourly electricity tariffs (cache all slots for exact time lookup)
    if (mode === "octopus_agile" || mode === "octopus_cosy") {
      const product = mode === "octopus_cosy" ? "COSY-22-12-08" : "AGILE-24-10-01";
      const tariffCode = `E-1R-${product}-${region}`;
      const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/electricity-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=48`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const nowMs = Date.now();
        const slots = (json.results || [])
          .filter((r) => Number.isFinite(Number(r.value_inc_vat)))
          .map((r) => ({
            fromMs: Date.parse(r.valid_from),
            toMs: r.valid_to ? Date.parse(r.valid_to) : Infinity,
            ratePence: Number(Number(r.value_inc_vat).toFixed(2)),
          }))
          .filter((s) => Number.isFinite(s.fromMs))
          .sort((a, b) => a.fromMs - b.fromMs);

        if (slots.length > 0) {
          const active = slots.find((s) => nowMs >= s.fromMs && nowMs < s.toMs) || slots[0];
          const rates = slots.map((s) => s.ratePence).sort((a, b) => a - b);
          this.liveElecTariff = {
            unitRatePence: active.ratePence,
            source: `Octopus ${mode === "octopus_cosy" ? "Cosy" : "Agile"} (${region})`,
            isDynamicElec: true,
            slots,
            p30Pence: rates.length ? rates[Math.floor(rates.length * 0.3)] : null,
            p80Pence: rates.length ? rates[Math.floor(rates.length * 0.8)] : null,
            fetchedAt: nowMs,
          };
          this.liveTariff = this.liveElecTariff;
          return this.liveElecTariff;
        }
      } catch {}
      return this.liveElecTariff;
    }

    // Fetch Octopus Tracker Gas unit rates and select the slot valid right now
    const product = String(eCfg.octopusProduct || "SILVER-24-12-31").replace(/[^A-Za-z0-9-]/g, "");
    const tariffCode = `G-1R-${product}-${region}`;
    const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/gas-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=4`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const nowMs = Date.now();
      const items = (json.results || []).filter((r) => Number.isFinite(Number(r.value_inc_vat)));
      const matched = items.find((r) => {
        const from = r.valid_from ? Date.parse(r.valid_from) : -Infinity;
        const to = r.valid_to ? Date.parse(r.valid_to) : Infinity;
        return Number.isFinite(from) && nowMs >= from && nowMs < to;
      }) || items[0];

      if (matched) {
        this.liveGasTariff = {
          unitRatePence: Number(Number(matched.value_inc_vat).toFixed(2)),
          source: `Octopus ${product} (Region ${region})`,
          isDynamicElec: false,
          validFromMs: matched.valid_from ? Date.parse(matched.valid_from) : null,
          validToMs: matched.valid_to ? Date.parse(matched.valid_to) : null,
          fetchedAt: nowMs,
        };
        this.liveTariff = this.liveGasTariff;
        return this.liveGasTariff;
      }
    } catch {
      // Fall back gracefully to configured manual unitRatePence
    }
    return this.liveGasTariff;
  }

  getActiveElectricityBand(dateObj = new Date()) {
    const cfg = this.getConfig();
    const tou = cfg.energy?.tou;
    if (!tou?.enabled) return null;

    const tz = cfg.location?.timezone || "Europe/London";
    let parts;
    try {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(dateObj);
    } catch {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(dateObj);
    }
    const hh = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
    const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
    const mins = hh * 60 + mm;

    const toMin = (str, def) => {
      const [h, m] = String(str || def).split(":").map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const inRange = (m, start, end) => (start > end ? (m >= start || m < end) : (m >= start && m < end));

    const gStart = toMin(tou.greenStart, "23:00");
    const gEnd = toMin(tou.greenEnd, "06:00");
    const rStart = toMin(tou.redStart, "16:00");
    const rEnd = toMin(tou.redEnd, "19:00");

    const greenRate = Number(tou.greenRatePence ?? 16.0);
    const amberRate = Number(tou.amberRatePence ?? 25.0);
    const redRate = Number(tou.redRatePence ?? 45.0);

    let band = "amber";
    let label = "Amber (Standard)";
    let ratePence = amberRate;
    let nextLabel = "";

    if (inRange(mins, gStart, gEnd)) {
      band = "green";
      label = "Green (Off-Peak)";
      ratePence = greenRate;
      nextLabel = `Amber (${amberRate}p) at ${tou.greenEnd || "06:00"}`;
    } else if (inRange(mins, rStart, rEnd)) {
      band = "red";
      label = "Red (Peak)";
      ratePence = redRate;
      nextLabel = `Amber (${amberRate}p) at ${tou.redEnd || "19:00"} · Green (${greenRate}p) at ${tou.greenStart || "23:00"}`;
    } else if (mins < rStart) {
      nextLabel = `Red Peak (${redRate}p) at ${tou.redStart || "16:00"}`;
    } else {
      nextLabel = `Green Off-Peak (${greenRate}p) at ${tou.greenStart || "23:00"}`;
    }

    return {
      enabled: true,
      tariffName: tou.name || "3-Band Time-of-Use",
      band,
      label,
      ratePence: Number(ratePence.toFixed(2)),
      greenRatePence: greenRate,
      amberRatePence: amberRate,
      redRatePence: redRate,
      standingChargePence: Number(tou.standingChargePence ?? 36.0),
      nextLabel,
    };
  }

  // Strictly returns the gas unit rate (never Agile/Cosy/ToU electricity rates)
  getActiveGasUnitRatePence(_dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    if (eCfg.tariffMode === "octopus" && this.liveGasTariff?.unitRatePence != null) {
      return {
        unitRatePence: this.liveGasTariff.unitRatePence,
        source: this.liveGasTariff.source,
        isDynamicElec: false,
        p30Pence: null,
        p80Pence: null,
      };
    }
    return {
      unitRatePence: Number(eCfg.unitRatePence ?? 6.24),
      source: "Fixed tariff",
      isDynamicElec: false,
      p30Pence: null,
      p80Pence: null,
    };
  }

  // Resolves the electricity unit rate at any timestamp from cached Agile/Cosy slots or ToU bands
  getActiveElectricityUnitRatePence(dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    const atMs = dateObj instanceof Date ? dateObj.getTime() : Number(dateObj);
    if (["octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode) && this.liveElecTariff) {
      const slots = Array.isArray(this.liveElecTariff.slots) ? this.liveElecTariff.slots : [];
      const slot = slots.find((s) => atMs >= s.fromMs && atMs < s.toMs);
      const rate = slot ? slot.ratePence : this.liveElecTariff.unitRatePence;
      if (rate != null) {
        return {
          unitRatePence: rate,
          source: this.liveElecTariff.source,
          isDynamicElec: true,
          p30Pence: this.liveElecTariff.p30Pence ?? null,
          p80Pence: this.liveElecTariff.p80Pence ?? null,
        };
      }
    }
    if (eCfg.tariffMode === "tou_static" || eCfg.tou?.enabled) {
      const b = this.getActiveElectricityBand(dateObj instanceof Date ? dateObj : new Date(atMs));
      if (b) {
        return {
          unitRatePence: b.ratePence,
          source: `${b.tariffName} (${b.band.toUpperCase()})`,
          isDynamicElec: true,
          touBand: b.band,
          p30Pence: b.greenRatePence,
          p80Pence: b.redRatePence,
        };
      }
    }
    return {
      unitRatePence: Number(eCfg.tou?.amberRatePence ?? 25.0),
      source: "Standard electricity",
      isDynamicElec: false,
      p30Pence: null,
      p80Pence: null,
    };
  }

  getActiveUnitRatePence(dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    if (["tou_static", "octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode)) {
      return this.getActiveElectricityUnitRatePence(dateObj);
    }
    return this.getActiveGasUnitRatePence(dateObj);
  }

  computeEnergySummary({ summary, readings, thermal, hours = 24 }) {
    const eCfg = this.getConfig().energy || {};
    const { unitRatePence, source } = this.getActiveGasUnitRatePence();
    const boilerKw = Math.max(1.5, Math.min(35, Number(eCfg.boilerOutputKw ?? 5.5)));
    const currency = eCfg.currencySymbol || "£";
    const standingPencePerDay = Math.max(0, Number(eCfg.standingChargePence ?? 31.6));
    const days = Math.max(0.25, Number(hours || 24) / 24);

    const heatingHours = (summary?.heatingMinutes || 0) / 60;
    const estKwh = Number((heatingHours * boilerKw).toFixed(2));
    const estCost = Number(((estKwh * unitRatePence) / 100).toFixed(2));
    const standingChargeGbp = Number(((standingPencePerDay * days) / 100).toFixed(2));
    const totalWithStandingGbp = Number((estCost + standingChargeGbp).toFixed(2));

    // Estimate boiler auxiliary electricity (pump + fan ~40W heating, ~2W standby)
    const elecBand = this.getActiveElectricityBand();
    const avgElecPence = elecBand ? elecBand.amberRatePence : 25.0;
    const standbyHours = Math.max(0, Number(hours || 24) - heatingHours);
    const auxElecKwh = Number((heatingHours * 0.04 + standbyHours * 0.002).toFixed(3));
    const auxElecCostGbp = Number(((auxElecKwh * avgElecPence) / 100).toFixed(2));

    // Condensing efficiency savings compared to 70°C non-condensing baseline (84% gross HHV, Salford Energy House)
    const effPct = thermal?.estimatedEfficiencyPct ?? 91;
    const baselineEffPct = 84;
    const condensingFraction = Math.max(0, (effPct - baselineEffPct) / effPct);
    const baselineKwhIf70C = condensingFraction > 0 ? estKwh / (1 - condensingFraction) : estKwh;
    const condensingSavedKwh = Math.max(0, baselineKwhIf70C - estKwh);
    const condensingSavedGbp = Number(((condensingSavedKwh * unitRatePence) / 100).toFixed(2));

    // Prefer exact raw-row durations from summary to avoid down-sampling truncation on 7-day windows
    let savedAwayMin = 0;
    let savedWindowMin = 0;
    let savedOptimalStopMin = Number.isFinite(summary?.optimalStopMinutes) ? summary.optimalStopMinutes : 0;

    if (Number.isFinite(summary?.awayMinutes) && Number.isFinite(summary?.windowPausedMinutes)) {
      savedAwayMin = summary.awayMinutes;
      savedWindowMin = summary.windowPausedMinutes;
    } else if (Array.isArray(readings)) {
      const maxGapMin = estimateAdaptiveMaxGapMin(readings);
      for (let i = 1; i < readings.length; i++) {
        const dtMin = Math.min((readings[i].ts - readings[i - 1].ts) / 60000, maxGapMin);
        if (dtMin <= 0) continue;
        if (readings[i].reason === "away") savedAwayMin += dtMin;
        else if (readings[i].reason === "open_window") savedWindowMin += dtMin;
        else if (readings[i].reason === "optimal_stop") savedOptimalStopMin += dtMin;
      }
    }

    // Conservative duty-cycle equivalent: Away saves ~25%, Open Window ~70%, Optimal Stop ~45%
    const automationSavedKwh = ((savedAwayMin * 0.25 + savedWindowMin * 0.7 + savedOptimalStopMin * 0.45) / 60) * boilerKw;
    const automationSavedGbp = Number(((automationSavedKwh * unitRatePence) / 100).toFixed(2));
    const totalSavedGbp = Number((condensingSavedGbp + automationSavedGbp).toFixed(2));

    return {
      currency,
      unitRatePence,
      tariffSource: source,
      boilerOutputKw: boilerKw,
      heatingMinutes: summary?.heatingMinutes || 0,
      estKwh,
      estCost,
      standingChargePence: standingPencePerDay,
      standingChargeGbp,
      totalWithStandingGbp,
      auxElecKwh,
      auxElecCostGbp,
      condensingSavedGbp,
      automationSavedGbp,
      totalSavedGbp,
      awayMinutes: Math.round(savedAwayMin),
      windowPausedMinutes: Math.round(savedWindowMin),
      optimalStopMinutes: Math.round(savedOptimalStopMin),
    };
  }
}
