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

function finiteOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const WALL_RULES = [
  { re: /\bnorth[\s-]*east\b|\bne\b/, bearing: 45 },
  { re: /\bsouth[\s-]*east\b|\bse\b/, bearing: 135 },
  { re: /\bsouth[\s-]*west\b|\bsw\b/, bearing: 225 },
  { re: /\bnorth[\s-]*west\b|\bnw\b/, bearing: 315 },
  { re: /\bnorth\b/, bearing: 0 },
  { re: /\beast\b/, bearing: 90 },
  { re: /\bsouth\b/, bearing: 180 },
  { re: /\bwest\b/, bearing: 270 },
];

function parseExposedWalls(exposedWalls) {
  const list = Array.isArray(exposedWalls) && exposedWalls.length > 0
    ? exposedWalls
    : ["West (long)", "North (narrow)"];
  const parsed = [];
  for (const raw of list) {
    const low = String(raw || "").toLowerCase();
    let bearing = null;
    for (const rule of WALL_RULES) {
      if (rule.re.test(low)) {
        bearing = rule.bearing;
        break;
      }
    }
    if (bearing === null) continue;
    const weight = low.includes("long") ? 1.0 : low.includes("narrow") ? 0.72 : 0.85;
    parsed.push({ bearing, weight, label: raw });
  }
  return parsed.length > 0 ? parsed : [{ bearing: 270, weight: 1.0 }, { bearing: 0, weight: 0.72 }];
}

export function computeWindHeatLossMultiplier(windKmh = 0, windDir = 0, flatProfile = {}) {
  const walls = parseExposedWalls(flatProfile?.exposedWalls);
  const angDiff = (a, b) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  };

  // Wind-driven infiltration (ASHRAE Fundamentals / CIBSE Guide A) dominates over external surface
  // resistance changes (BS EN ISO 6946 Annex C), especially on exposed high-rise upper floors where
  // boundary-layer wind speeds exceed 10 m weather-station readings.
  const roofBaseline = flatProfile?.isTopFloor === false ? 0.25 : 0.45;
  let directionalFactor = roofBaseline;
  for (const w of walls) {
    const align = Math.max(0, Math.cos((angDiff(windDir, w.bearing) * Math.PI) / 180));
    directionalFactor = Math.max(directionalFactor, align * w.weight);
  }

  // Urban atmospheric boundary-layer height profile (CIBSE Guide A / BS EN 12831):
  // Scales 10 m station wind speed to upper high-rise storeys (floor >= 4, z ≈ floor * 3 m).
  const floorNum = Math.max(1, Number(flatProfile?.floor ?? 1) || 1);
  const heightFactor = floorNum >= 4
    ? Math.min(1.35, Math.pow((floorNum * 3) / 10, 0.22))
    : 1.0;

  const sensitivity = flatProfile?.windLossSensitivity ?? 0.14;
  const localWindKmh = Math.max(0, Number(windKmh) || 0) * heightFactor;
  const windHeatLossMultiplier = Number(
    (1 + (localWindKmh / 10) * sensitivity * directionalFactor).toFixed(2)
  );

  return {
    directionalFactor: Number(directionalFactor.toFixed(2)),
    heightFactor: Number(heightFactor.toFixed(2)),
    windHeatLossMultiplier,
    walls,
  };
}

// Average Open-Meteo hourly forecast temperature and directional wind across the upcoming warm-up window
export function computeForecastWindowWeather(wData, flatProfile, { minutesUntilTarget = 60, windowMinutes = 90 } = {}) {
  const fallbackTempC = wData?.current?.tempC ?? 10;
  const fallbackWindMult = wData?.exposure?.windHeatLossMultiplier ?? 1.0;
  const fallbackWindKmh = wData?.current?.windKmh ?? 0;

  const upcoming = Array.isArray(wData?.upcoming) ? wData.upcoming : [];
  if (upcoming.length === 0) {
    return {
      tempC: fallbackTempC,
      windHeatLossMultiplier: fallbackWindMult,
      windKmh: Math.round(fallbackWindKmh),
      hoursUsed: 0,
      source: "current",
    };
  }

  const endMin = Math.max(30, Number(minutesUntilTarget) || 60);
  const winMin = Math.max(30, Number(windowMinutes) || 90);
  const startMin = Math.max(0, endMin - winMin);

  const startIdx = Math.floor(startMin / 60);
  const endIdx = Math.min(upcoming.length - 1, Math.ceil(endMin / 60));

  if (startIdx >= upcoming.length || endIdx < startIdx) {
    return {
      tempC: fallbackTempC,
      windHeatLossMultiplier: fallbackWindMult,
      windKmh: Math.round(fallbackWindKmh),
      hoursUsed: 0,
      source: "current",
    };
  }

  const slice = upcoming
    .slice(startIdx, endIdx + 1)
    .filter((h) => h && finiteOrNull(h.temp_c) !== null);

  if (slice.length === 0) {
    return {
      tempC: fallbackTempC,
      windHeatLossMultiplier: fallbackWindMult,
      windKmh: Math.round(fallbackWindKmh),
      hoursUsed: 0,
      source: "current",
    };
  }

  let tempSum = 0;
  let windMultSum = 0;
  let windKmhSum = 0;
  for (const h of slice) {
    tempSum += finiteOrNull(h.temp_c);
    const wKmhVal = finiteOrNull(h.wind_kmh);
    const wDirVal = finiteOrNull(h.wind_dir);
    const wKmh = wKmhVal !== null ? wKmhVal : fallbackWindKmh;
    const wDir = wDirVal !== null ? wDirVal : (wData?.current?.windDir ?? 0);
    windKmhSum += wKmh;
    windMultSum += computeWindHeatLossMultiplier(wKmh, wDir, flatProfile).windHeatLossMultiplier;
  }

  return {
    tempC: Number((tempSum / slice.length).toFixed(1)),
    windHeatLossMultiplier: Number((windMultSum / slice.length).toFixed(2)),
    windKmh: Math.round(windKmhSum / slice.length),
    hoursUsed: slice.length,
    source: "forecast",
  };
}

// Convert primary sunlit wall bearing (0=N, 90=E, 180=S, 270=W) into Open-Meteo azimuth (0=S, -90=E, 90=W)
export function computeSolarFacadeAzimuth(flatProfile = {}) {
  const walls = parseExposedWalls(flatProfile?.exposedWalls);
  const sunlit = walls
    .filter((w) => w.bearing >= 45 && w.bearing <= 315)
    .sort((a, b) => b.weight - a.weight);
  const primary = sunlit[0] || walls[0] || { bearing: 270 };
  const az = ((primary.bearing - 180 + 540) % 360) - 180;
  return az;
}

// Compute wind exposure and solar gain dynamically from flatProfile.exposedWalls and isTopFloor
export function computeFlatExposure(current, hourly, flatProfile, localHour) {
  const windKmh = current?.wind_speed_10m ?? 0;
  const windDir = current?.wind_direction_10m ?? 0;
  const { directionalFactor, windHeatLossMultiplier, walls } = computeWindHeatLossMultiplier(windKmh, windDir, flatProfile);

  // Solar gain window adapts to exposed facade orientation (South midday, West afternoon, East morning)
  const hasWest = walls.some((w) => w.bearing >= 225 && w.bearing <= 315);
  const hasSouth = walls.some((w) => w.bearing >= 135 && w.bearing <= 225);
  const hasEast = walls.some((w) => w.bearing >= 45 && w.bearing <= 135);
  const inSolarWindow =
    (hasWest && localHour >= 11.5 && localHour <= 19.5) ||
    (hasSouth && localHour >= 10.0 && localHour <= 16.5) ||
    (hasEast && localHour >= 7.0 && localHour <= 12.0);

  const curTilted = finiteOrNull(current?.global_tilted_irradiance);
  const currentDirect = curTilted !== null ? curTilted : (current?.direct_radiation ?? 0);
  const currentShortwave = current?.shortwave_radiation ?? 0;
  const next2hMaxDirect = Array.isArray(hourly)
    ? Math.max(
        currentDirect,
        ...hourly.slice(0, 2).map((h) => {
          const t = finiteOrNull(h?.tilted_irradiance ?? h?.global_tilted_irradiance);
          return t !== null ? t : (h?.direct_radiation ?? 0);
        })
      )
    : currentDirect;

  const threshold = flatProfile?.westSolarThresholdWm2 ?? 260;
  const solarGainActive = Boolean(
    flatProfile?.westSolarGainEnabled &&
    inSolarWindow &&
    (currentDirect >= threshold || next2hMaxDirect >= threshold * 1.15)
  );

  let windExposureLabel = "Calm";
  if (windKmh >= 30) windExposureLabel = `Strong ${compassFromDeg(windDir)} wind (high loss)`;
  else if (windKmh >= 18) windExposureLabel = `Breezy ${compassFromDeg(windDir)} (elevated loss)`;
  else if (windKmh >= 8) windExposureLabel = `Light ${compassFromDeg(windDir)} breeze`;

  return {
    windCompass: compassFromDeg(windDir),
    directionalFactor: Number(directionalFactor.toFixed(2)),
    windHeatLossMultiplier,
    effectiveWindSensitivity: Number((flatProfile?.windLossSensitivity ?? 0.14).toFixed(3)),
    windExposureLabel,
    currentDirectWm2: currentDirect,
    currentTiltedWm2: curTilted,
    currentShortwaveWm2: currentShortwave,
    next2hMaxDirectWm2: next2hMaxDirect,
    solarGainActive,
  };
}

function resolveEffectiveFlatProfile(cfg) {
  const fp = cfg?.flatProfile || {};
  const learnedSens = cfg?.energy?.learned?.windSensitivity;
  if (learnedSens != null && Number.isFinite(Number(learnedSens)) && Number(learnedSens) >= 0.02 && Number(learnedSens) <= 0.35) {
    return { ...fp, windLossSensitivity: Number(learnedSens) };
  }
  return fp;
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
    const facadeAzimuth = computeSolarFacadeAzimuth(cfg.flatProfile);
    const url =
      `https://api.open-meteo.com/v1/forecast` +
      `?latitude=${encodeURIComponent(latitude)}` +
      `&longitude=${encodeURIComponent(longitude)}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,cloud_cover,shortwave_radiation,direct_radiation,global_tilted_irradiance,weather_code` +
      `&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,shortwave_radiation,direct_radiation,global_tilted_irradiance,cloud_cover` +
      `&tilt=90&azimuth=${encodeURIComponent(facadeAzimuth)}` +
      `&timeformat=unixtime` +
      `&forecast_days=2` +
      `&timezone=${encodeURIComponent(timezone || "Europe/London")}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();

      const cur = json.current || {};
      const wmo = WMO_CODES[cur.weather_code] || { text: "Fair", icon: "🌡️" };

      // Build upcoming 18 hours from current epoch (with ISO string fallback for mocks)
      const h = json.hourly || {};
      const times = Array.isArray(h.time) ? h.time : [];
      let startIdx = 0;
      const curEpoch = finiteOrNull(cur.time);
      if (times.length > 0 && typeof times[0] === "number") {
        const refSec = curEpoch !== null ? curEpoch : Math.floor(Date.now() / 1000);
        startIdx = times.findIndex((t) => Number(t) >= refSec - 1800);
      } else if (times.length > 0) {
        const nowIsoPrefix = String(cur.time || "").slice(0, 13);
        startIdx = times.findIndex((t) => String(t).slice(0, 13) >= nowIsoPrefix);
      }
      if (startIdx < 0) startIdx = 0;

      const upcoming = [];
      for (let i = startIdx; i < Math.min(startIdx + 18, times.length); i++) {
        const rawTime = times[i];
        const isNum = typeof rawTime === "number" && Number.isFinite(rawTime);
        const tsMs = isNum ? rawTime * 1000 : Date.parse(String(rawTime));
        upcoming.push({
          time: isNum ? new Date(rawTime * 1000).toISOString() : String(rawTime),
          ts: Number.isFinite(tsMs) ? tsMs : null,
          temp_c: finiteOrNull(h.temperature_2m?.[i]),
          humidity_pct: finiteOrNull(h.relative_humidity_2m?.[i]),
          wind_kmh: finiteOrNull(h.wind_speed_10m?.[i]),
          wind_dir: finiteOrNull(h.wind_direction_10m?.[i]),
          shortwave_radiation: finiteOrNull(h.shortwave_radiation?.[i]) ?? 0,
          direct_radiation: finiteOrNull(h.direct_radiation?.[i]) ?? 0,
          tilted_irradiance: finiteOrNull(h.global_tilted_irradiance?.[i]),
          cloud_cover: finiteOrNull(h.cloud_cover?.[i]),
        });
      }

      const localHour = this.getLocalHour(timezone);
      const exposure = computeFlatExposure(cur, upcoming, resolveEffectiveFlatProfile(cfg), localHour);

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
          tiltedWm2: finiteOrNull(cur.global_tilted_irradiance),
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
    let tz = timezone || "Europe/London";
    let parts;
    try {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(new Date());
    } catch {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(new Date());
    }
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
        global_tilted_irradiance: this.data.current.tiltedWm2,
        shortwave_radiation: this.data.current.shortwaveWm2,
      },
      this.data.upcoming,
      resolveEffectiveFlatProfile(cfg),
      localHour
    );
    return { ...this.data, exposure };
  }
}
