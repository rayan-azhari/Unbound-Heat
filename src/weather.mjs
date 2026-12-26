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
  56: { text: "Freezing drizzle", icon: "🌧️" },
  57: { text: "Heavy freezing drizzle", icon: "🌧️" },
  61: { text: "Light rain", icon: "🌧️" },
  63: { text: "Rain", icon: "🌧️" },
  65: { text: "Heavy rain", icon: "🌧️" },
  66: { text: "Freezing rain", icon: "🌧️" },
  67: { text: "Heavy freezing rain", icon: "🌧️" },
  71: { text: "Light snow", icon: "❄️" },
  73: { text: "Snow", icon: "❄️" },
  75: { text: "Heavy snow", icon: "❄️" },
  77: { text: "Snow grains", icon: "❄️" },
  80: { text: "Rain showers", icon: "🌦️" },
  81: { text: "Showers", icon: "🌧️" },
  82: { text: "Heavy showers", icon: "⛈️" },
  85: { text: "Light snow showers", icon: "🌨️" },
  86: { text: "Heavy snow showers", icon: "🌨️" },
  95: { text: "Thunderstorm", icon: "⛈️" },
  96: { text: "Thunderstorm with hail", icon: "⛈️" },
  99: { text: "Severe thunderstorm with hail", icon: "⛈️" },
};

const COMPASS_8 = [0, 45, 90, 135, 180, 225, 270, 315];

export function compassFromDeg(deg) {
  if (deg === null || deg === undefined || deg === "") return "-";
  const n = Number(deg);
  if (!Number.isFinite(n)) return "-";
  const norm = ((n % 360) + 360) % 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round(norm / 45) % 8];
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const WALL_RULES = [
  { re: /\bnne\b|\bnorth[\s-]*north[\s-]*east\b/, bearing: 22.5 },
  { re: /\bene\b|\beast[\s-]*north[\s-]*east\b/, bearing: 67.5 },
  { re: /\bese\b|\beast[\s-]*south[\s-]*east\b/, bearing: 112.5 },
  { re: /\bsse\b|\bsouth[\s-]*south[\s-]*east\b/, bearing: 157.5 },
  { re: /\bssw\b|\bsouth[\s-]*south[\s-]*west\b/, bearing: 202.5 },
  { re: /\bwsw\b|\bwest[\s-]*south[\s-]*west\b/, bearing: 247.5 },
  { re: /\bwnw\b|\bwest[\s-]*north[\s-]*west\b/, bearing: 292.5 },
  { re: /\bnnw\b|\bnorth[\s-]*north[\s-]*west\b/, bearing: 337.5 },
  { re: /\bnorth[\s-]*east\b|\bne\b/, bearing: 45 },
  { re: /\bsouth[\s-]*east\b|\bse\b/, bearing: 135 },
  { re: /\bsouth[\s-]*west\b|\bsw\b/, bearing: 225 },
  { re: /\bnorth[\s-]*west\b|\bnw\b/, bearing: 315 },
  { re: /\bnorth\b|\bn\b/, bearing: 0 },
  { re: /\beast\b|\be\b/, bearing: 90 },
  { re: /\bsouth\b|\bs\b/, bearing: 180 },
  { re: /\bwest\b|\bw\b/, bearing: 270 },
];

export function parseExposedWalls(exposedWalls) {
  const list = Array.isArray(exposedWalls) && exposedWalls.length > 0
    ? exposedWalls
    : ["West (long)", "North (narrow)"];
  const parsed = [];
  for (const raw of list) {
    const str = String(raw || "");
    const low = str.toLowerCase();
    const weight = low.includes("long") ? 1.0 : low.includes("narrow") ? 0.72 : 0.85;
    // Split slash/ampersand-joined labels like "North/West" into distinct walls
    const parts = low.split(/[\/&,]+/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      let bearing = null;
      for (const rule of WALL_RULES) {
        if (rule.re.test(part)) {
          bearing = rule.bearing;
          break;
        }
      }
      if (bearing !== null) {
        parsed.push({ bearing, weight, label: raw });
      }
    }
  }
  return parsed.length > 0 ? parsed : [{ bearing: 270, weight: 1.0 }, { bearing: 0, weight: 0.72 }];
}

/**
 * Computes solar elevation and compass azimuth (0=N, 90=E, 180=S, 270=W) in degrees
 * from latitude, longitude, and UTC epoch milliseconds (NOAA simplified equations, <0.5° accuracy).
 */
export function computeSolarPosition(latDeg, lonDeg, utcMs) {
  const lat = Number(latDeg);
  const lon = Number(lonDeg);
  const ms = Number(utcMs);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(ms)) {
    return { elevationDeg: 0, azimuthDeg: 180 };
  }
  const d = new Date(ms);
  const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((ms - startOfYear) / 86400000) + 1;
  const utcHours = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  const gamma = (2 * Math.PI / 365) * (dayOfYear - 1 + (utcHours - 12) / 24);

  const eqTimeMin = 229.18 * (
    0.000075 +
    0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma) -
    0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma)
  );
  const declRad =
    0.006918 -
    0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma);

  const trueSolarMin = (((utcHours * 60 + eqTimeMin + 4 * lon) % 1440) + 1440) % 1440;
  const hourAngleDeg = trueSolarMin / 4 - 180;
  const haRad = (hourAngleDeg * Math.PI) / 180;
  const latRad = (lat * Math.PI) / 180;

  const sinElev = Math.sin(latRad) * Math.sin(declRad) + Math.cos(latRad) * Math.cos(declRad) * Math.cos(haRad);
  const elevRad = Math.asin(Math.max(-1, Math.min(1, sinElev)));
  const elevationDeg = (elevRad * 180) / Math.PI;

  const cosElev = Math.cos(elevRad);
  let azimuthDeg = 180;
  if (cosElev > 1e-6) {
    const cosAz = (Math.sin(declRad) - Math.sin(latRad) * sinElev) / (Math.cos(latRad) * cosElev);
    const azBase = (Math.acos(Math.max(-1, Math.min(1, cosAz))) * 180) / Math.PI;
    azimuthDeg = hourAngleDeg > 0 ? (360 - azBase) % 360 : azBase;
  }
  return {
    elevationDeg: Number(elevationDeg.toFixed(2)),
    azimuthDeg: Number(azimuthDeg.toFixed(2)),
  };
}

/**
 * Computes hemisphere-agnostic vertical incident irradiance (W/m²) across ALL exposed facades
 * from DNI, DHI, and GHI using exact solar geometry.
 */
export function computeMultiFacadeVerticalIrradiance({
  dni = null,
  dhi = null,
  ghi = null,
  directHoriz = null,
  latitude = null,
  longitude = null,
  utcMs = null,
  walls = [],
}) {
  if (
    latitude === null || latitude === undefined || latitude === "" ||
    longitude === null || longitude === undefined || longitude === "" ||
    utcMs === null || utcMs === undefined || utcMs === ""
  ) {
    return null;
  }
  const latNum = Number(latitude);
  const lonNum = Number(longitude);
  const tsNum = Number(utcMs);
  if (!Number.isFinite(latNum) || !Number.isFinite(lonNum) || !Number.isFinite(tsNum)) {
    return null;
  }
  const { elevationDeg, azimuthDeg } = computeSolarPosition(latNum, lonNum, tsNum);
  if (elevationDeg <= 1.0) return 0;

  const elevRad = (elevationDeg * Math.PI) / 180;
  const sinElev = Math.sin(elevRad);
  const cosElev = Math.cos(elevRad);

  const g = finiteOrNull(ghi) ?? 0;
  let effDni = finiteOrNull(dni);
  if (effDni === null && finiteOrNull(directHoriz) !== null) {
    effDni = Math.min(1100, Math.max(0, finiteOrNull(directHoriz) / Math.max(0.12, sinElev)));
  }
  if (effDni === null) return null;

  const effDhi = finiteOrNull(dhi) ?? Math.max(0, g - effDni * sinElev);
  const wallList = Array.isArray(walls) && walls.length > 0 ? walls : [{ bearing: 270, weight: 1.0 }];

  // Sum area-weighted irradiance across simultaneously sunlit facades (e.g. corner South + West glazing)
  // while preserving single-facade W/m² scale cleanly via max-weight normalization
  let sumWeightedWm2 = 0;
  let maxWeight = 0;
  for (const w of wallList) {
    const wt = Math.max(0.1, Number(w.weight ?? 0.85));
    if (wt > maxWeight) maxWeight = wt;
    const dAz = ((azimuthDeg - w.bearing + 540) % 360) - 180;
    const cosIncidence = Math.max(0, cosElev * Math.cos((dAz * Math.PI) / 180));
    const directPart = effDni * cosIncidence;
    const diffusePart = 0.5 * effDhi + 0.1 * g;
    sumWeightedWm2 += (directPart + diffusePart) * wt;
  }
  const normFactor = Math.max(0.85, maxWeight);
  const totalFacadeWm2 = wallList.length === 1
    ? sumWeightedWm2
    : Math.min(1200, sumWeightedWm2 / normFactor);
  return Math.round(Math.max(0, totalFacadeWm2));
}

export function computeWindHeatLossMultiplier(windKmh = 0, windDir = null, flatProfile = {}) {
  const walls = parseExposedWalls(flatProfile?.exposedWalls);
  const angDiff = (a, b) => {
    const d = Math.abs((((a % 360) + 360) % 360) - (((b % 360) + 360) % 360));
    return d > 180 ? 360 - d : d;
  };

  const roofBaseline = flatProfile?.isTopFloor === false ? 0.25 : 0.45;
  const dirForBearing = (deg) => {
    let f = roofBaseline;
    for (const w of walls) {
      const align = Math.max(0, Math.cos((angDiff(deg, w.bearing) * Math.PI) / 180));
      f = Math.max(f, align * w.weight);
    }
    return f;
  };

  let directionalFactor;
  const dirNum = finiteOrNull(windDir);
  if (dirNum === null) {
    // Unknown wind bearing -> isotropic mean across 8 compass points (never fabricate due North)
    directionalFactor = COMPASS_8.reduce((s, deg) => s + dirForBearing(deg), 0) / COMPASS_8.length;
  } else {
    directionalFactor = dirForBearing(dirNum);
  }

  // Urban atmospheric boundary-layer height profile (CIBSE Guide A / BS EN 12831):
  // Ground floor (0) and low storeys (1-3) stay at 1.0; upper high-rise storeys scale smoothly.
  const floorRaw = Number(flatProfile?.floor ?? 1);
  const floorNum = Number.isFinite(floorRaw) && floorRaw >= 0 ? floorRaw : 1;
  const heightFactor = floorNum >= 4
    ? Math.min(1.35, Math.pow((floorNum * 3) / 10, 0.22))
    : 1.0;

  const sensitivity = Number.isFinite(Number(flatProfile?.windLossSensitivity))
    ? Number(flatProfile.windLossSensitivity)
    : 0.14;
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
export function computeForecastWindowWeather(
  wData,
  flatProfile,
  { minutesUntilTarget = 60, windowMinutes = 90, nowMs = Date.now() } = {}
) {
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

  const endMin = Math.max(15, Number(minutesUntilTarget) || 60);
  const winMin = Math.max(30, Number(windowMinutes) || 90);
  const startMin = Math.max(0, endMin - winMin);

  // Prefer timestamp-based matching (survives multi-hour offline periods); fall back to array index if no timestamps
  const hasTimestamps = upcoming.some((h) => Number.isFinite(Number(h?.ts)));
  let slice = [];
  if (hasTimestamps) {
    const winStartMs = nowMs + startMin * 60000 - 30 * 60000;
    const winEndMs = nowMs + endMin * 60000 + 30 * 60000;
    slice = upcoming.filter(
      (h) => h && Number.isFinite(Number(h.ts)) && h.ts >= winStartMs && h.ts <= winEndMs && finiteOrNull(h.temp_c) !== null
    );
  }
  if (slice.length === 0 && !hasTimestamps) {
    const startIdx = Math.floor(startMin / 60);
    const endIdx = Math.min(upcoming.length - 1, Math.ceil(endMin / 60));
    if (startIdx < upcoming.length && endIdx >= startIdx) {
      slice = upcoming.slice(startIdx, endIdx + 1).filter((h) => h && finiteOrNull(h.temp_c) !== null);
    }
  }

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
    const wDir = wDirVal !== null ? wDirVal : finiteOrNull(wData?.current?.windDir);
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
export function computeSolarFacadeAzimuth(flatProfile = {}, latitude = 51.5) {
  const walls = parseExposedWalls(flatProfile?.exposedWalls);
  const southernHemisphere = Number.isFinite(Number(latitude)) && Number(latitude) < 0;
  const solarScore = (w) => {
    const targetBearing = southernHemisphere ? 0 : 180;
    const diff = Math.abs((((w.bearing - targetBearing + 540) % 360) - 180));
    // Prefer equator-facing & E/W facades over pole-facing walls, weighted by facade length
    return Math.max(0.05, Math.cos((diff * Math.PI) / 180) + 0.5) * w.weight;
  };
  const ranked = [...walls].sort((a, b) => solarScore(b) - solarScore(a));
  const primary = ranked[0] || { bearing: southernHemisphere ? 0 : 270 };
  const az = ((primary.bearing - 180 + 540) % 360) - 180;
  return az;
}

// Compute wind exposure and multi-facade solar gain dynamically from flatProfile.exposedWalls and location
export function computeFlatExposure(current, hourly, flatProfile, localHour, { location = null, nowMs = Date.now() } = {}) {
  const windKmh = finiteOrNull(current?.wind_speed_10m) ?? 0;
  const windDir = finiteOrNull(current?.wind_direction_10m);
  const { directionalFactor, windHeatLossMultiplier, walls } = computeWindHeatLossMultiplier(windKmh, windDir, flatProfile);

  const lat = finiteOrNull(location?.latitude);
  const lon = finiteOrNull(location?.longitude);
  const southernHemisphere = lat !== null && lat < 0;

  // Compute exact multi-facade vertical irradiance whenever DNI/DHI + coordinates are available
  const curMultiFacade = computeMultiFacadeVerticalIrradiance({
    dni: current?.direct_normal_irradiance_instant ?? current?.direct_normal_irradiance,
    dhi: current?.diffuse_radiation_instant ?? current?.diffuse_radiation,
    ghi: current?.shortwave_radiation_instant ?? current?.shortwave_radiation,
    directHoriz: current?.direct_radiation,
    latitude: lat,
    longitude: lon,
    utcMs: nowMs,
    walls,
  });

  const curTilted = curMultiFacade !== null
    ? curMultiFacade
    : finiteOrNull(current?.global_tilted_irradiance_instant ?? current?.global_tilted_irradiance);
  const currentDirect = curTilted !== null ? curTilted : (finiteOrNull(current?.direct_radiation) ?? 0);
  const currentShortwave = finiteOrNull(current?.shortwave_radiation_instant ?? current?.shortwave_radiation) ?? 0;

  // Build future-only 2-hour lookahead (skip past-hour buckets when timestamps exist)
  let futureHourly = Array.isArray(hourly) ? hourly : [];
  const hasTs = futureHourly.some((h) => Number.isFinite(Number(h?.ts)));
  if (hasTs) {
    futureHourly = futureHourly.filter((h) => Number.isFinite(Number(h.ts)) && h.ts >= nowMs && h.ts <= nowMs + 2 * 3600000);
  } else {
    futureHourly = futureHourly.slice(0, 2);
  }

  const next2hVals = futureHourly.map((h) => {
    const hTs = h?.dni_is_instant === false && Number.isFinite(Number(h?.ts))
      ? Number(h.ts) - 1800000
      : h?.ts;
    const mf = computeMultiFacadeVerticalIrradiance({
      dni: h?.dni,
      dhi: h?.dhi,
      ghi: h?.shortwave_radiation,
      directHoriz: h?.direct_radiation,
      latitude: lat,
      longitude: lon,
      utcMs: hTs,
      walls,
    });
    if (mf !== null) return mf;
    const t = finiteOrNull(h?.tilted_irradiance ?? h?.global_tilted_irradiance);
    return t !== null ? t : (finiteOrNull(h?.direct_radiation) ?? 0);
  });
  const next2hMaxDirect = Math.max(currentDirect, ...next2hVals);

  // When multi-facade solar geometry ran, incident irradiance already encodes facade orientation & hemisphere.
  // Otherwise use hemisphere-aware orientation time windows.
  let inSolarWindow;
  if (curMultiFacade !== null) {
    inSolarWindow = currentDirect >= 50 || next2hMaxDirect >= 80;
  } else {
    const hasWest = walls.some((w) => w.bearing >= 225 && w.bearing <= 315);
    const hasEast = walls.some((w) => w.bearing >= 45 && w.bearing <= 135);
    const hasEquatorWall = southernHemisphere
      ? walls.some((w) => w.bearing <= 45 || w.bearing >= 315)
      : walls.some((w) => w.bearing >= 135 && w.bearing <= 225);
    inSolarWindow =
      (hasWest && localHour >= 11.5 && localHour <= 19.5) ||
      (hasEquatorWall && localHour >= 10.0 && localHour <= 16.5) ||
      (hasEast && localHour >= 7.0 && localHour <= 12.0);
  }

  const threshold = flatProfile?.westSolarThresholdWm2 ?? 260;
  const solarGainActive = Boolean(
    flatProfile?.westSolarGainEnabled &&
    inSolarWindow &&
    (currentDirect >= threshold || next2hMaxDirect >= threshold * 1.15)
  );

  const windCompass = compassFromDeg(windDir);
  let windExposureLabel = "Calm";
  if (windKmh >= 30) windExposureLabel = `Strong ${windCompass} wind (high loss)`;
  else if (windKmh >= 18) windExposureLabel = `Breezy ${windCompass} (elevated loss)`;
  else if (windKmh >= 8) windExposureLabel = `Light ${windCompass} breeze`;

  return {
    windCompass,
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
    this.retryTimer = null;
    this.refreshPromise = null;
    this.data = null;
    this.lastError = null;
  }

  start() {
    this.refresh().catch(() => {});
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, 15 * 60 * 1000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  async refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this._doRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async _doRefresh() {
    try {
      const cfg = this.getConfig();
      const loc = cfg?.location || {};
      const latitude = Number(loc.latitude ?? 51.5014);
      const longitude = Number(loc.longitude ?? -0.1419);
      const timezone = loc.timezone || "Europe/London";
      const facadeAzimuth = computeSolarFacadeAzimuth(cfg?.flatProfile, latitude);
      const url =
        `https://api.open-meteo.com/v1/forecast` +
        `?latitude=${encodeURIComponent(latitude)}` +
        `&longitude=${encodeURIComponent(longitude)}` +
        `&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,cloud_cover,shortwave_radiation,direct_radiation,global_tilted_irradiance,direct_normal_irradiance_instant,diffuse_radiation_instant,shortwave_radiation_instant,weather_code` +
        `&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,shortwave_radiation,direct_radiation,global_tilted_irradiance,direct_normal_irradiance_instant,diffuse_radiation_instant,cloud_cover` +
        `&tilt=90&azimuth=${encodeURIComponent(facadeAzimuth)}` +
        `&timeformat=unixtime` +
        `&forecast_days=2` +
        `&timezone=${encodeURIComponent(timezone)}`;

      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();

      const cur = json.current || {};
      const wmo = WMO_CODES[cur.weather_code] || { text: "Fair", icon: "🌡️" };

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

      const effFp = resolveEffectiveFlatProfile(cfg);
      const walls = parseExposedWalls(effFp?.exposedWalls);
      const upcoming = [];
      for (let i = startIdx; i < Math.min(startIdx + 26, times.length); i++) {
        const rawTime = times[i];
        const isNum = typeof rawTime === "number" && Number.isFinite(rawTime);
        const tsMs = isNum ? rawTime * 1000 : Date.parse(String(rawTime).endsWith("Z") ? String(rawTime) : `${rawTime}Z`);
        const hasInstantDni = finiteOrNull(h.direct_normal_irradiance_instant?.[i]) !== null;
        const hasInstantDirect = finiteOrNull(h.direct_radiation_instant?.[i]) !== null;
        const dniVal = hasInstantDni
          ? finiteOrNull(h.direct_normal_irradiance_instant?.[i])
          : finiteOrNull(h.direct_normal_irradiance?.[i]);
        const dhiVal = finiteOrNull(h.diffuse_radiation_instant?.[i] ?? h.diffuse_radiation?.[i]);
        const rawDirVal = finiteOrNull(h.direct_radiation_instant?.[i] ?? h.direct_radiation?.[i]);
        const swVal = finiteOrNull(h.shortwave_radiation_instant?.[i] ?? h.shortwave_radiation?.[i]) ?? 0;
        const dirVal = rawDirVal ?? 0;
        const isInstantSolar = hasInstantDni || (dniVal === null && hasInstantDirect);
        const solarEvalTs = Number.isFinite(tsMs) ? (isInstantSolar ? tsMs : tsMs - 1800000) : null;
        const canEvalMultiFacade = dniVal !== null || (walls.length > 1 && rawDirVal !== null);
        const multiFacadeTilted = walls.length > 0 && solarEvalTs !== null && canEvalMultiFacade
          ? computeMultiFacadeVerticalIrradiance({
              dni: dniVal,
              dhi: dhiVal,
              ghi: swVal,
              directHoriz: rawDirVal,
              latitude,
              longitude,
              utcMs: solarEvalTs,
              walls,
            })
          : null;
        upcoming.push({
          time: isNum ? new Date(rawTime * 1000).toISOString() : String(rawTime),
          ts: Number.isFinite(tsMs) ? tsMs : null,
          temp_c: finiteOrNull(h.temperature_2m?.[i]),
          humidity_pct: finiteOrNull(h.relative_humidity_2m?.[i]),
          wind_kmh: finiteOrNull(h.wind_speed_10m?.[i]),
          wind_dir: finiteOrNull(h.wind_direction_10m?.[i]),
          shortwave_radiation: swVal,
          direct_radiation: dirVal,
          tilted_irradiance: multiFacadeTilted !== null ? multiFacadeTilted : finiteOrNull(h.global_tilted_irradiance?.[i]),
          dni: dniVal,
          dhi: dhiVal,
          dni_is_instant: isInstantSolar,
          cloud_cover: finiteOrNull(h.cloud_cover?.[i]),
        });
      }

      const nowMs = Date.now();
      const localHour = this.getLocalHour(timezone);
      const exposure = computeFlatExposure(cur, upcoming, effFp, localHour, {
        location: { latitude, longitude },
        nowMs,
      });

      this.data = {
        fetchedAt: nowMs,
        stale: false,
        location: cfg.location,
        current: {
          tempC: finiteOrNull(cur.temperature_2m),
          apparentC: finiteOrNull(cur.apparent_temperature),
          humidityPct: finiteOrNull(cur.relative_humidity_2m),
          windKmh: finiteOrNull(cur.wind_speed_10m) ?? 0,
          windDir: finiteOrNull(cur.wind_direction_10m),
          windCompass: exposure.windCompass,
          cloudCoverPct: finiteOrNull(cur.cloud_cover),
          shortwaveWm2: exposure.currentShortwaveWm2,
          directWm2: finiteOrNull(cur.direct_radiation) ?? 0,
          tiltedWm2: exposure.currentTiltedWm2,
          dniWm2: finiteOrNull(cur.direct_normal_irradiance_instant),
          dhiWm2: finiteOrNull(cur.diffuse_radiation_instant),
          weatherCode: cur.weather_code ?? 0,
          condition: wmo.text,
          icon: wmo.icon,
        },
        exposure,
        upcoming,
      };
      this.lastError = null;
      if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
      this.emit("update", this.data);
    } catch (err) {
      this.lastError = err.message;
      this.emit("error_log", `Weather fetch failed: ${err.message}`);
      // Fast retry on initial startup outage instead of waiting 15 minutes
      if (!this.data && !this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.refresh().catch(() => {});
        }, 60 * 1000);
        this.retryTimer.unref?.();
      }
    }
  }

  getLocalHour(timezone = "Europe/London") {
    const tz = timezone || "Europe/London";
    let parts;
    try {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date());
    } catch {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date());
    }
    const hh = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
    const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
    return hh + mm / 60;
  }

  getData() {
    if (!this.data) return null;
    const nowMs = Date.now();
    const ageMs = nowMs - (this.data.fetchedAt || 0);
    if (ageMs > 18 * 3600 * 1000) return null;

    const cfg = this.getConfig();
    const loc = cfg?.location || this.data.location || {};
    const localHour = this.getLocalHour(loc.timezone);
    const stale = ageMs > 45 * 60 * 1000;

    // If weather API is temporarily offline (>45m stale), advance current conditions from cached hourly forecast
    let current = this.data.current;
    if (stale && Array.isArray(this.data.upcoming) && this.data.upcoming.length > 0) {
      let best = null;
      let bestDiff = Infinity;
      for (const h of this.data.upcoming) {
        if (!Number.isFinite(Number(h?.ts))) continue;
        const diff = Math.abs(h.ts - nowMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = h;
        }
      }
      if (best && bestDiff <= 2 * 3600 * 1000) {
        current = {
          ...current,
          tempC: best.temp_c ?? current.tempC,
          humidityPct: best.humidity_pct ?? current.humidityPct,
          windKmh: best.wind_kmh ?? current.windKmh,
          windDir: best.wind_dir ?? current.windDir,
          shortwaveWm2: best.shortwave_radiation ?? current.shortwaveWm2,
          directWm2: best.direct_radiation ?? current.directWm2,
          tiltedWm2: best.tilted_irradiance ?? current.tiltedWm2,
          dniWm2: best.dni ?? current.dniWm2,
          dhiWm2: best.dhi ?? current.dhiWm2,
          cloudCoverPct: best.cloud_cover ?? current.cloudCoverPct,
        };
      }
    }

    const exposure = computeFlatExposure(
      {
        wind_speed_10m: current.windKmh,
        wind_direction_10m: current.windDir,
        direct_radiation: current.directWm2,
        global_tilted_irradiance: current.tiltedWm2,
        shortwave_radiation: current.shortwaveWm2,
        direct_normal_irradiance_instant: current.dniWm2,
        diffuse_radiation_instant: current.dhiWm2,
      },
      this.data.upcoming,
      resolveEffectiveFlatProfile(cfg),
      localHour,
      { location: loc, nowMs }
    );
    return {
      ...this.data,
      stale,
      current: { ...current, windCompass: exposure.windCompass, tiltedWm2: exposure.currentTiltedWm2 },
      exposure,
    };
  }
}
