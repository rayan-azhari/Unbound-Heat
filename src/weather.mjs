import { EventEmitter } from "node:events";

const WMO_CODES = {
  0: { text: "Clear sky", icon: "☀️" },
  1: { text: "Mainly clear", icon: "🌤️" },
  2: { text: "Partly cloudy", icon: "⛅" },
  3: { text: "Overcast", icon: "☁️" },
  45: { text: "Foggy", icon: "🌫️" },
  48: { text: "Rime fog", icon: "🌫️" },
  51: { text: "Light drizzle", icon: "🌦️" },
  53: { text: "Drizzle", icon: "🌦️" },
  55: { text: "Heavy drizzle", icon: "🌧️" },
  61: { text: "Light rain", icon: "🌧️" },
  63: { text: "Rain", icon: "🌧️" },
  65: { text: "Heavy rain", icon: "🌧️" },
  71: { text: "Light snow", icon: "❄️" },
  73: { text: "Snow", icon: "❄️" },
  75: { text: "Heavy snow", icon: "❄️" },
  80: { text: "Rain showers", icon: "🌦️" },
  81: { text: "Showers", icon: "🌧️" },
  82: { text: "Heavy showers", icon: "⛈️" },
  95: { text: "Thunderstorm", icon: "⛈️" },
};

function compassFromDeg(deg) {
  if (deg == null) return "-";
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round(((deg % 360) / 45)) % 8];
}

// Compute wind exposure factor specifically for a 12th (top) floor flat with:
// - Long wall facing West (270°)
// - Narrow wall facing North (0°/360°)
// - Exposed roof (top floor)
export function computeFlatExposure(current, hourly, flatProfile, localHour) {
  const windKmh = current?.wind_speed_10m ?? 0;
  const windDir = current?.wind_direction_10m ?? 0;

  // Angular proximity to West (270°) and North (0°)
  const angDiff = (a, b) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  };
  const westAlign = Math.max(0, Math.cos((angDiff(windDir, 270) * Math.PI) / 180));
  const northAlign = Math.max(0, Math.cos((angDiff(windDir, 0) * Math.PI) / 180));

  // Long West wall gets weight 1.0, narrow North wall gets 0.72, top-floor roof baseline 0.45
  const directionalFactor = Math.max(0.45, westAlign * 1.0, northAlign * 0.72);
  const sensitivity = flatProfile?.windLossSensitivity ?? 0.18;
  // Extra heat-loss multiplier on 12th floor: 1.0 calm -> up to ~1.55 in strong W/N gale
  const windHeatLossMultiplier = Number(
    (1 + (windKmh / 10) * sensitivity * directionalFactor).toFixed(2)
  );

  // West-facing afternoon solar gain (sun in SW/W/NW sky roughly 11:30–19:30 London time)
  const currentDirect = current?.direct_radiation ?? 0;
  const currentShortwave = current?.shortwave_radiation ?? 0;
  const next2hMaxDirect = Array.isArray(hourly)
    ? Math.max(currentDirect, ...hourly.slice(0, 2).map((h) => h.direct_radiation ?? 0))
    : currentDirect;

  const isAfternoonWindow = localHour >= 11.5 && localHour <= 19.5;
  const threshold = flatProfile?.westSolarThresholdWm2 ?? 260;
  const solarGainActive = Boolean(
    flatProfile?.westSolarGainEnabled &&
    isAfternoonWindow &&
    (currentDirect >= threshold || next2hMaxDirect >= threshold * 1.15)
  );

  let windExposureLabel = "Calm";
  if (windKmh >= 30) windExposureLabel = `Strong ${compassFromDeg(windDir)} wind (12F high loss)`;
  else if (windKmh >= 18) windExposureLabel = `Breezy ${compassFromDeg(windDir)} (12F elevated loss)`;
  else if (windKmh >= 8) windExposureLabel = `Light ${compassFromDeg(windDir)} breeze`;

  return {
    windCompass: compassFromDeg(windDir),
    directionalFactor: Number(directionalFactor.toFixed(2)),
    windHeatLossMultiplier,
    windExposureLabel,
    currentDirectWm2: currentDirect,
    currentShortwaveWm2: currentShortwave,
    next2hMaxDirectWm2: next2hMaxDirect,
    solarGainActive,
  };
}

export class WeatherService extends EventEmitter {
  constructor(getConfig) {
    super();
    this.getConfig = getConfig;
    this.timer = null;
    this.data = null;
    this.lastError = null;
  }

  start() {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 15 * 60 * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh() {
    const cfg = this.getConfig();
    const { latitude, longitude, timezone } = cfg.location;
    const url =
      `https://api.open-meteo.com/v1/forecast` +
      `?latitude=${encodeURIComponent(latitude)}` +
      `&longitude=${encodeURIComponent(longitude)}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,cloud_cover,shortwave_radiation,direct_radiation,weather_code` +
      `&hourly=temperature_2m,wind_speed_10m,wind_direction_10m,shortwave_radiation,direct_radiation,cloud_cover` +
      `&forecast_days=2` +
      `&timezone=${encodeURIComponent(timezone || "Europe/London")}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();

      const cur = json.current || {};
      const wmo = WMO_CODES[cur.weather_code] || { text: "Fair", icon: "🌡️" };

      // Build upcoming 18 hours from current local time
      const h = json.hourly || {};
      const nowIsoPrefix = (cur.time || "").slice(0, 13);
      let startIdx = Array.isArray(h.time)
        ? h.time.findIndex((t) => t.slice(0, 13) >= nowIsoPrefix)
        : 0;
      if (startIdx < 0) startIdx = 0;

      const upcoming = [];
      for (let i = startIdx; i < Math.min(startIdx + 18, (h.time || []).length); i++) {
        upcoming.push({
          time: h.time[i],
          temp_c: h.temperature_2m?.[i] ?? null,
          wind_kmh: h.wind_speed_10m?.[i] ?? null,
          wind_dir: h.wind_direction_10m?.[i] ?? null,
          shortwave_radiation: h.shortwave_radiation?.[i] ?? 0,
          direct_radiation: h.direct_radiation?.[i] ?? 0,
          cloud_cover: h.cloud_cover?.[i] ?? null,
        });
      }

      const localHour = this.getLocalHour(timezone);
      const exposure = computeFlatExposure(cur, upcoming, cfg.flatProfile, localHour);

      this.data = {
        fetchedAt: Date.now(),
        location: cfg.location,
        current: {
          tempC: cur.temperature_2m ?? null,
          apparentC: cur.apparent_temperature ?? null,
          humidityPct: cur.relative_humidity_2m ?? null,
          windKmh: cur.wind_speed_10m ?? 0,
          windDir: cur.wind_direction_10m ?? 0,
          windCompass: exposure.windCompass,
          cloudCoverPct: cur.cloud_cover ?? null,
          shortwaveWm2: cur.shortwave_radiation ?? 0,
          directWm2: cur.direct_radiation ?? 0,
          weatherCode: cur.weather_code ?? 0,
          condition: wmo.text,
          icon: wmo.icon,
        },
        exposure,
        upcoming,
      };
      this.lastError = null;
      this.emit("update", this.data);
    } catch (err) {
      this.lastError = err.message;
      this.emit("error_log", `Weather fetch failed: ${err.message}`);
    }
  }

  getLocalHour(timezone = "Europe/London") {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date());
    const hh = Number(parts.find((p) => p.type === "hour")?.value || 0);
    const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
    return hh + mm / 60;
  }

  getData() {
    if (!this.data) return null;
    // Recompute exposure dynamically for current time of day
    const cfg = this.getConfig();
    const localHour = this.getLocalHour(cfg.location.timezone);
    const exposure = computeFlatExposure(
      {
        wind_speed_10m: this.data.current.windKmh,
        wind_direction_10m: this.data.current.windDir,
        direct_radiation: this.data.current.directWm2,
        shortwave_radiation: this.data.current.shortwaveWm2,
      },
      this.data.upcoming,
      cfg.flatProfile,
      localHour
    );
    return { ...this.data, exposure };
  }
}
