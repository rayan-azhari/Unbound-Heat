/**
 * Unbound Heat: UK Gas Cost & Savings Estimator + Dew-Point / Condensation Physics.
 * Supports fixed p/kWh tariffs and live Octopus Energy UK Tracker gas unit rates.
 */

// Alduchov & Eskridge (1996) Magnus saturation vapour pressure & dew-point calculation
export function computeAirHealth({ indoorC, humidityPct, outdoorC, isTopFloor = true }) {
  if (!Number.isFinite(indoorC) || !Number.isFinite(humidityPct)) {
    return null;
  }
  const rh = Math.max(1, Math.min(100, humidityPct));
  const a = 17.625;
  const b = 243.04;
  const gamma = (a * indoorC) / (b + indoorC) + Math.log(rh / 100);
  const dewPointC = Number(((b * gamma) / (a - gamma)).toFixed(1));

  // Estimate cold external corner surface temperature via BS EN ISO 13788 / BRE IP 1/06 temperature factor (fRsi).
  // Statutory UK dwelling minimum is 0.75; 0.72 is a conservative exposed-corner proxy for top-floor junctions.
  const outC = Number.isFinite(outdoorC) ? outdoorC : indoorC - 12;
  const fRsi = isTopFloor ? 0.72 : 0.78;
  const estWallTempC = Number((outC + fRsi * (indoorC - outC)).toFixed(1));

  // Relative humidity at the cold wall surface (BS EN ISO 13788: sustained >= 80% surface RH risks mould growth)
  const satVp = (t) => Math.exp((a * t) / (b + t));
  const actualVp = (rh / 100) * satVp(indoorC);
  const wallRhPct = Math.min(100, Math.round((actualVp / satVp(estWallTempC)) * 100));

  const marginToDewC = Number((estWallTempC - dewPointC).toFixed(1));

  let riskLevel = "low";
  let riskLabel = "Healthy air";
  let advice = "Indoor humidity and cold-wall margin are in a healthy comfort zone.";

  if (wallRhPct >= 80 || marginToDewC <= 1.5 || rh >= 70) {
    riskLevel = "high";
    riskLabel = "Condensation / mould risk";
    advice = "Cold external corners are near dew point (sustained >=80% surface RH risks mould). Ventilate for 5 minutes to purge moisture.";
  } else if (wallRhPct >= 68 || marginToDewC <= 3.5 || rh >= 62) {
    riskLevel = "moderate";
    riskLabel = "Elevated moisture";
    advice = "Humidity is climbing near colder external walls. Consider brief ventilation after cooking or showering.";
  }

  return {
    dewPointC,
    estWallTempC,
    wallRhPct,
    marginToDewC,
    riskLevel,
    riskLabel,
    advice,
  };
}

export class EnergyCostService {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.timer = null;
    this.liveTariff = null; // { unitRatePence, source, fetchedAt, productCode }
  }

  start() {
    this.refreshTariff();
    this.timer = setInterval(() => this.refreshTariff(), 6 * 60 * 60 * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async refreshTariff() {
    const eCfg = this.getConfig().energy || {};
    const mode = eCfg.tariffMode || "fixed";
    if (!["octopus", "octopus_agile", "octopus_cosy"].includes(mode)) {
      this.liveTariff = null;
      return null;
    }

    const region = String(eCfg.octopusRegion || "C").toUpperCase().replace(/[^A-Z]/g, "") || "C";

    // Octopus Agile / Cosy half-hourly electricity tariffs (for heat pump / electric shifting)
    if (mode === "octopus_agile" || mode === "octopus_cosy") {
      const product = mode === "octopus_cosy" ? "COSY-22-12-08" : "AGILE-24-10-01";
      const tariffCode = `E-1R-${product}-${region}`;
      const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/electricity-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=48`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const nowMs = Date.now();
        const items = (json.results || []).filter((r) => Number.isFinite(Number(r.value_inc_vat)));
        const active = items.find((r) => {
          const from = Date.parse(r.valid_from);
          const to = Date.parse(r.valid_to);
          return nowMs >= from && nowMs < to;
        }) || items[0];
        if (active) {
          const rates = items.map((r) => Number(r.value_inc_vat)).sort((a, b) => a - b);
          this.liveTariff = {
            unitRatePence: Number(Number(active.value_inc_vat).toFixed(2)),
            source: `Octopus ${mode === "octopus_cosy" ? "Cosy" : "Agile"} (${region})`,
            isDynamicElec: true,
            p30Pence: rates.length ? rates[Math.floor(rates.length * 0.3)] : null,
            p80Pence: rates.length ? rates[Math.floor(rates.length * 0.8)] : null,
            fetchedAt: nowMs,
          };
          return this.liveTariff;
        }
      } catch {}
      return this.liveTariff;
    }

    // Fetch current Octopus Tracker Gas unit rate for configured UK region (default C = London)
    const product = String(eCfg.octopusProduct || "SILVER-24-12-31").replace(/[^A-Za-z0-9-]/g, "");
    const tariffCode = `G-1R-${product}-${region}`;
    const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/gas-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=1`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const latest = json.results?.[0];
      if (latest && Number.isFinite(Number(latest.value_inc_vat))) {
        this.liveTariff = {
          unitRatePence: Number(Number(latest.value_inc_vat).toFixed(2)),
          source: `Octopus ${product} (Region ${region})`,
          isDynamicElec: false,
          fetchedAt: Date.now(),
        };
        return this.liveTariff;
      }
    } catch {
      // Fall back gracefully to configured manual unitRatePence
    }
    return this.liveTariff;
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

  getActiveUnitRatePence(dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    if (eCfg.tariffMode === "tou_static") {
      const b = this.getActiveElectricityBand(dateObj);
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
    if (["octopus", "octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode) && this.liveTariff?.unitRatePence != null) {
      return {
        unitRatePence: this.liveTariff.unitRatePence,
        source: this.liveTariff.source,
        isDynamicElec: Boolean(this.liveTariff.isDynamicElec),
        p30Pence: this.liveTariff.p30Pence ?? null,
        p80Pence: this.liveTariff.p80Pence ?? null,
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

  computeEnergySummary({ summary, readings, thermal, hours = 24 }) {
    const eCfg = this.getConfig().energy || {};
    const { unitRatePence, source } = this.getActiveUnitRatePence();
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

    // Estimate avoided heating from Away & Open-Window intervals logged in readings
    let savedAwayMin = 0;
    let savedWindowMin = 0;
    if (Array.isArray(readings)) {
      for (let i = 1; i < readings.length; i++) {
        const dtMin = Math.min((readings[i].ts - readings[i - 1].ts) / 60000, 5);
        if (dtMin <= 0) continue;
        if (readings[i].reason === "away") savedAwayMin += dtMin;
        else if (readings[i].reason === "open_window") savedWindowMin += dtMin;
      }
    }
    // Conservative duty-cycle equivalent: Away saves ~25% boiler duty; Open Window saves ~70%
    const automationSavedKwh = ((savedAwayMin * 0.25 + savedWindowMin * 0.7) / 60) * boilerKw;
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
    };
  }
}
