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
    if (eCfg.tariffMode !== "octopus") {
      this.liveTariff = null;
      return null;
    }

    // Fetch current Octopus Tracker Gas unit rate for configured UK region (default C = London)
    const region = String(eCfg.octopusRegion || "C").toUpperCase().replace(/[^A-Z]/g, "") || "C";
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
          fetchedAt: Date.now(),
        };
        return this.liveTariff;
      }
    } catch {
      // Fall back gracefully to configured manual unitRatePence
    }
    return this.liveTariff;
  }

  getActiveUnitRatePence() {
    const eCfg = this.getConfig().energy || {};
    if (eCfg.tariffMode === "octopus" && this.liveTariff?.unitRatePence) {
      return {
        unitRatePence: this.liveTariff.unitRatePence,
        source: this.liveTariff.source,
      };
    }
    return {
      unitRatePence: Number(eCfg.unitRatePence ?? 6.24),
      source: "Fixed tariff",
    };
  }

  computeEnergySummary({ summary, readings, thermal }) {
    const eCfg = this.getConfig().energy || {};
    const { unitRatePence, source } = this.getActiveUnitRatePence();
    const boilerKw = Math.max(1.5, Math.min(35, Number(eCfg.boilerOutputKw ?? 5.5)));
    const currency = eCfg.currencySymbol || "£";

    const heatingHours = (summary?.heatingMinutes || 0) / 60;
    const estKwh = Number((heatingHours * boilerKw).toFixed(2));
    const estCost = Number(((estKwh * unitRatePence) / 100).toFixed(2));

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
      condensingSavedGbp,
      automationSavedGbp,
      totalSavedGbp,
      awayMinutes: Math.round(savedAwayMin),
      windowPausedMinutes: Math.round(savedWindowMin),
    };
  }
}
