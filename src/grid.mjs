import { EventEmitter } from "node:events";

/**
 * Unbound Heat: Zero-dependency UK National Grid ESO Carbon Intensity Client.
 * Fetches live and 24-hour forecast gCO2/kWh by postcode outcode (falling back
 * to national GB intensity) to support optional low-carbon / peak-avoidance
 * thermal-mass shifting.
 */

export function computeGridShift({ gridData, gridCfg, energyTariff = null, localHour = 12 }) {
  if (!gridCfg?.enabled) {
    return { deltaC: 0, state: "disabled", reason: "" };
  }

  const boostC = Math.max(0.5, Math.min(1.5, Number(gridCfg.preheatBoostC ?? 0.5)));
  const trimC = Math.max(0.5, Math.min(1.5, Number(gridCfg.peakTrimC ?? 0.5)));

  // 1. Dynamic half-hourly or 3-band static Time-of-Use electricity tariff takes priority if active
  if (energyTariff?.isDynamicElec && Number.isFinite(energyTariff.unitRatePence)) {
    const rate = energyTariff.unitRatePence;
    if (energyTariff.touBand === "green" || rate <= 14 || (energyTariff.p30Pence != null && rate <= energyTariff.p30Pence)) {
      return {
        deltaC: boostC,
        state: "preheat",
        reason: `Off-peak electricity window (${rate.toFixed(1)}p/kWh) · pre-warming +${boostC}°C`,
      };
    }
    if (energyTariff.touBand === "red" || rate >= 30 || (energyTariff.p80Pence != null && rate >= energyTariff.p80Pence && localHour >= 16 && localHour < 19)) {
      return {
        deltaC: -trimC,
        state: "coast",
        reason: `Peak electricity tariff (${rate.toFixed(1)}p/kWh) · coasting -${trimC}°C`,
      };
    }
  }

  // 2. UK National Grid Carbon Intensity signal
  if (gridData && Number.isFinite(gridData.currentGco2)) {
    const g = gridData.currentGco2;
    const lowThresh = Number(gridCfg.lowCarbonThresholdGco2 ?? 140);
    const highThresh = Number(gridCfg.highCarbonThresholdGco2 ?? 240);

    if (g <= lowThresh || (gridData.p30Gco2 != null && g <= gridData.p30Gco2 && g < highThresh)) {
      return {
        deltaC: boostC,
        state: "preheat",
        reason: `Low-carbon grid (${g} gCO₂/kWh · ${gridData.index}) · thermal shift +${boostC}°C`,
      };
    }
    if (g >= highThresh || (localHour >= 16 && localHour < 19 && gridData.p80Gco2 != null && g >= gridData.p80Gco2)) {
      return {
        deltaC: -trimC,
        state: "coast",
        reason: `High-carbon peak grid (${g} gCO₂/kWh · ${gridData.index}) · coasting -${trimC}°C`,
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
    this.data = null;
  }

  start() {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 30 * 60 * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  getData() {
    return this.data;
  }

  async refresh() {
    const cfg = this.getConfig();
    const rawPostcode = String(cfg.location?.postcode || "").trim().toUpperCase();
    const outcode = rawPostcode.split(/\s+/)[0]?.replace(/[^A-Z0-9]/g, "") || "";
    const isUkOutcode = /^[A-Z]{1,2}\d[A-Z\d]?$/.test(outcode);

    try {
      let currentGco2 = null;
      let index = "moderate";
      let regionName = "Great Britain";
      let forecastValues = [];

      if (isUkOutcode) {
        const regRes = await fetch(
          `https://api.carbonintensity.org.uk/regional/postcode/${encodeURIComponent(outcode)}`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (regRes.ok) {
          const regJson = await regRes.json();
          const entry = regJson.data?.[0];
          const item = entry?.data?.[0];
          if (item?.intensity?.forecast != null) {
            currentGco2 = Math.round(Number(item.intensity.forecast));
            index = item.intensity.index || "moderate";
            regionName = entry.shortname || regionName;
          }
        }
      }

      // Fetch 24-hour national forward curve for percentile thresholds (and fallback current)
      const nowIso = new Date().toISOString().slice(0, 16) + "Z";
      const fwRes = await fetch(
        `https://api.carbonintensity.org.uk/intensity/${encodeURIComponent(nowIso)}/fw24h`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (fwRes.ok) {
        const fwJson = await fwRes.json();
        const list = fwJson.data || [];
        forecastValues = list
          .map((d) => Number(d.intensity?.actual ?? d.intensity?.forecast))
          .filter((v) => Number.isFinite(v));
        if (currentGco2 == null && list[0]?.intensity) {
          currentGco2 = Math.round(Number(list[0].intensity.actual ?? list[0].intensity.forecast));
          index = list[0].intensity.index || "moderate";
        }
      }

      if (currentGco2 == null) return this.data;

      const sorted = [...forecastValues].sort((a, b) => a - b);
      const p30Gco2 = sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.3)]) : null;
      const p80Gco2 = sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.8)]) : null;

      this.data = {
        currentGco2,
        index,
        regionName,
        p30Gco2,
        p80Gco2,
        fetchedAt: Date.now(),
      };
      this.emit("update", this.data);
      return this.data;
    } catch {
      return this.data;
    }
  }
}
