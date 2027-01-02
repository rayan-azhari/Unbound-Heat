/**
 * Unbound Heat v4.0.0 (Phase C): Shared Multi-Currency & Temperature Locale Formatter
 *
 * Strictly a presentation / prose boundary module (zero external dependencies).
 * Internal physics, SQLite tables, EKF states, eMPC trajectories, and numeric API
 * fields remain strictly SI (°C, kW, kWh, minor currency units).
 */

export const CURRENCY_REGISTRY = Object.freeze({
  GBP: Object.freeze({
    code: "GBP",
    symbol: "£",
    minorSymbol: "p",
    symbolPosition: "prefix",
    spaceAfterSymbol: false,
    spaceBeforeMinor: false,
    name: "British Pound",
  }),
  EUR: Object.freeze({
    code: "EUR",
    symbol: "€",
    minorSymbol: "c",
    symbolPosition: "prefix",
    spaceAfterSymbol: false,
    spaceBeforeMinor: false,
    name: "Euro",
  }),
  USD: Object.freeze({
    code: "USD",
    symbol: "$",
    minorSymbol: "¢",
    symbolPosition: "prefix",
    spaceAfterSymbol: false,
    spaceBeforeMinor: false,
    name: "US Dollar",
  }),
  CAD: Object.freeze({
    code: "CAD",
    symbol: "C$",
    minorSymbol: "¢",
    symbolPosition: "prefix",
    spaceAfterSymbol: false,
    spaceBeforeMinor: false,
    name: "Canadian Dollar",
  }),
  AUD: Object.freeze({
    code: "AUD",
    symbol: "A$",
    minorSymbol: "¢",
    symbolPosition: "prefix",
    spaceAfterSymbol: false,
    spaceBeforeMinor: false,
    name: "Australian Dollar",
  }),
  CHF: Object.freeze({
    code: "CHF",
    symbol: "CHF",
    minorSymbol: "Rp",
    symbolPosition: "prefix",
    spaceAfterSymbol: true,
    spaceBeforeMinor: true,
    name: "Swiss Franc",
  }),
  SEK: Object.freeze({
    code: "SEK",
    symbol: "kr",
    minorSymbol: "öre",
    symbolPosition: "suffix",
    spaceAfterSymbol: true,
    spaceBeforeMinor: true,
    name: "Swedish Krona",
  }),
  NOK: Object.freeze({
    code: "NOK",
    symbol: "kr",
    minorSymbol: "øre",
    symbolPosition: "suffix",
    spaceAfterSymbol: true,
    spaceBeforeMinor: true,
    name: "Norwegian Krone",
  }),
  DKK: Object.freeze({
    code: "DKK",
    symbol: "kr",
    minorSymbol: "øre",
    symbolPosition: "suffix",
    spaceAfterSymbol: true,
    spaceBeforeMinor: true,
    name: "Danish Krone",
  }),
});

export const SUPPORTED_CURRENCIES = Object.freeze([...Object.keys(CURRENCY_REGISTRY), "CUSTOM"]);

const SYMBOL_TO_CODE = Object.freeze({
  "£": "GBP",
  "€": "EUR",
  "$": "USD",
  "C$": "CAD",
  "A$": "AUD",
  "CHF": "CHF",
  "kr": "SEK",
});

const NON_GB_PREFIX_RE = /^(BT|IM|JE|GY)\d/i;
const FULL_UK_POSTCODE_RE = /^([A-Z]{1,2}\d[A-Z\d]?)\d[A-Z]{2}$/;
const OUTCODE_UK_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/;

export function normalizeTempUnit(raw) {
  if (raw && typeof raw === "object") {
    const nested = raw.tempUnit ?? raw.locale?.tempUnit ?? raw.config?.locale?.tempUnit;
    return normalizeTempUnit(nested);
  }
  const s = String(raw || "").trim().toUpperCase();
  if (s === "F" || s === "°F" || s === "DEGF" || s === "FAHRENHEIT") return "F";
  return "C";
}

const WORD_UNIT_RE = /^[\p{L}.]+$/u;

function resolveCurrencyFromSymbol(rawSym, customMinor = "") {
  const sym = String(rawSym || "").trim().slice(0, 6);
  if (!sym) return { ...CURRENCY_REGISTRY.GBP };
  const upperSym = sym.toUpperCase();
  if (CURRENCY_REGISTRY[upperSym] && !customMinor) {
    return { ...CURRENCY_REGISTRY[upperSym] };
  }
  const mappedCode = SYMBOL_TO_CODE[sym] || SYMBOL_TO_CODE[upperSym];
  if (mappedCode && !customMinor) {
    return { ...CURRENCY_REGISTRY[mappedCode] };
  }
  const minor = String(customMinor || "").trim().slice(0, 8);
  return {
    code: "CUSTOM",
    symbol: sym,
    minorSymbol: minor,
    symbolPosition: "prefix",
    spaceAfterSymbol: sym.length > 2 && WORD_UNIT_RE.test(sym),
    spaceBeforeMinor: minor.length > 1 && WORD_UNIT_RE.test(minor),
    name: "Custom Currency",
  };
}

/**
 * Resolve normalized locale metadata from:
 *  - Full config `{ locale, energy, location }`
 *  - Status payload `{ config: { locale, energy }, energy24h }`
 *  - Locale object `{ currency, currencySymbol, symbol, minorSymbol, tempUnit }`
 *  - Currency code string (`"GBP"`, `"EUR"`, `"USD"`, `"CHF"`, `"NOK"`, ...)
 *  - Raw currency symbol (`"£"`, `"€"`, `"$"`, `"kr"`, `"zł"`, ...)
 */
export function resolveLocale(input = null) {
  if (!input) {
    return {
      currency: "GBP",
      symbol: "£",
      minorSymbol: "p",
      symbolPosition: "prefix",
      spaceAfterSymbol: false,
      spaceBeforeMinor: false,
      tempUnit: "C",
    };
  }

  if (typeof input === "string") {
    const trimmed = input.trim();
    const upper = trimmed.toUpperCase();
    if (upper === "C" || upper === "°C" || upper === "F" || upper === "°F") {
      return {
        currency: "GBP",
        symbol: "£",
        minorSymbol: "p",
        symbolPosition: "prefix",
        spaceAfterSymbol: false,
        spaceBeforeMinor: false,
        tempUnit: normalizeTempUnit(upper),
      };
    }
    if (CURRENCY_REGISTRY[upper]) {
      const reg = CURRENCY_REGISTRY[upper];
      return {
        currency: reg.code,
        symbol: reg.symbol,
        minorSymbol: reg.minorSymbol,
        symbolPosition: reg.symbolPosition,
        spaceAfterSymbol: reg.spaceAfterSymbol,
        spaceBeforeMinor: reg.spaceBeforeMinor,
        tempUnit: "C",
      };
    }
    const fromSym = resolveCurrencyFromSymbol(trimmed);
    return {
      currency: fromSym.code,
      symbol: fromSym.symbol,
      minorSymbol: fromSym.minorSymbol,
      symbolPosition: fromSym.symbolPosition,
      spaceAfterSymbol: fromSym.spaceAfterSymbol,
      spaceBeforeMinor: fromSym.spaceBeforeMinor,
      tempUnit: "C",
    };
  }

  // Unwrap full /api/status objects seamlessly
  const root = input.config && typeof input.config === "object" ? input.config : input;
  const hasExplicitLocaleObj = Boolean(root.locale && typeof root.locale === "object");
  const locObj = hasExplicitLocaleObj ? root.locale : root;
  const energyObj = root.energy && typeof root.energy === "object" ? root.energy : null;

  const tempUnit = normalizeTempUnit(locObj.tempUnit ?? root.tempUnit ?? "C");
  const rawCur = String(locObj.currency ?? "").trim();
  const rawCurUpper = rawCur.toUpperCase();
  const rawCodeField = String(locObj.currencyCode ?? "").trim().toUpperCase();
  const rawCode = (rawCodeField && (rawCodeField === "CUSTOM" || CURRENCY_REGISTRY[rawCodeField]))
    ? rawCodeField
    : ((rawCurUpper && (rawCurUpper === "CUSTOM" || CURRENCY_REGISTRY[rawCurUpper])) ? rawCurUpper : "");
  const explicitSym = String(locObj.currencySymbol ?? locObj.symbol ?? "").trim().slice(0, 6);
  const explicitMinor = String(locObj.minorSymbol ?? "").trim().slice(0, 8);
  const legacyEnergySym = String(
    energyObj?.currencySymbol ??
    energyObj?.currency ??
    (!hasExplicitLocaleObj ? input.currency : "") ??
    ""
  ).trim().slice(0, 6);

  let spec = null;

  if (rawCode && rawCode !== "CUSTOM" && CURRENCY_REGISTRY[rawCode]) {
    // Backwards compatibility: if locale.currency stayed at default "GBP" while user previously
    // customized legacy energy.currencySymbol to a non-£ symbol (e.g. "€" or "$"), honor legacy symbol.
    if (
      rawCode === "GBP" &&
      !explicitSym &&
      !explicitMinor &&
      legacyEnergySym &&
      legacyEnergySym !== "£" &&
      legacyEnergySym.toUpperCase() !== "GBP"
    ) {
      spec = resolveCurrencyFromSymbol(legacyEnergySym);
    } else {
      spec = { ...CURRENCY_REGISTRY[rawCode] };
      if (explicitSym) {
        spec.symbol = explicitSym;
        if (explicitSym !== CURRENCY_REGISTRY[rawCode].symbol) {
          spec.spaceAfterSymbol = locObj.spaceAfterSymbol ?? (explicitSym.length > 2 && WORD_UNIT_RE.test(explicitSym));
        }
      }
      if (explicitMinor) {
        spec.minorSymbol = explicitMinor;
        if (explicitMinor !== CURRENCY_REGISTRY[rawCode].minorSymbol) {
          spec.spaceBeforeMinor = locObj.spaceBeforeMinor ?? (explicitMinor.length > 1 && WORD_UNIT_RE.test(explicitMinor));
        }
      }
    }
  } else if (rawCode === "CUSTOM") {
    const fallbackRawSym = rawCur && rawCurUpper !== "CUSTOM" ? rawCur.slice(0, 6) : "";
    const sym = explicitSym || fallbackRawSym || legacyEnergySym || "£";
    spec = {
      code: "CUSTOM",
      symbol: sym,
      minorSymbol: explicitMinor,
      symbolPosition: locObj.symbolPosition === "suffix" ? "suffix" : "prefix",
      spaceAfterSymbol: locObj.spaceAfterSymbol ?? (sym.length > 2 && WORD_UNIT_RE.test(sym)),
      spaceBeforeMinor: locObj.spaceBeforeMinor ?? (explicitMinor.length > 1 && WORD_UNIT_RE.test(explicitMinor)),
    };
  } else if (explicitSym || legacyEnergySym) {
    spec = resolveCurrencyFromSymbol(explicitSym || legacyEnergySym, explicitMinor);
  } else {
    spec = { ...CURRENCY_REGISTRY.GBP };
  }

  return {
    currency: spec.code,
    symbol: spec.symbol,
    minorSymbol: spec.minorSymbol,
    symbolPosition: spec.symbolPosition || "prefix",
    spaceAfterSymbol: Boolean(spec.spaceAfterSymbol),
    spaceBeforeMinor: Boolean(spec.spaceBeforeMinor),
    tempUnit,
  };
}

/**
 * Format a major-unit monetary value (e.g. 12.34 -> "£12.34", "€12.34", "CHF 12.34", "12.34 kr").
 */
export function formatCurrency(amount, localeOrCurrency = null, { decimals = 2, signed = false, fallback = "--" } = {}) {
  if (amount === null || amount === undefined || amount === "") return fallback;
  const n = Number(amount);
  if (!Number.isFinite(n)) return fallback;
  const loc = resolveLocale(localeOrCurrency);
  const d = Math.max(0, Math.min(4, Math.round(Number(decimals ?? 2))));
  const absVal = Math.abs(n);
  const numStr = absVal.toFixed(d);
  // Avoid "-£0.00" on tiny negative floats that round to zero
  const isNeg = n < 0 && Number(numStr) !== 0;
  const sign = isNeg ? "-" : (signed && n > 0 && Number(numStr) !== 0 ? "+" : "");

  if (loc.symbolPosition === "suffix") {
    return `${sign}${numStr}${loc.spaceAfterSymbol ? " " : ""}${loc.symbol}`;
  }
  return `${sign}${loc.symbol}${loc.spaceAfterSymbol ? " " : ""}${numStr}`;
}

/**
 * Format a minor-unit tariff rate or small saving (e.g. 6.24 -> "6.2p/kWh", "28.5c/kWh",
 * "14.5¢/kWh", "25.0 Rp/kWh", "85.0 øre/kWh"). Falls back to major-unit formatting when
 * a custom currency has no minorSymbol.
 */
export function formatMinorRate(
  minorAmount,
  localeOrCurrency = null,
  { decimals = 1, unit = "/kWh", signed = false, fallback = "--" } = {}
) {
  if (minorAmount === null || minorAmount === undefined || minorAmount === "") return fallback;
  const n = Number(minorAmount);
  if (!Number.isFinite(n)) return fallback;
  const loc = resolveLocale(localeOrCurrency);
  const u = unit == null ? "" : String(unit);

  if (!loc.minorSymbol) {
    const majorDec = Math.max(2, Math.min(4, Math.round(Number(decimals ?? 1)) + 1));
    return `${formatCurrency(n / 100, loc, { decimals: majorDec, signed, fallback })}${u}`;
  }

  const d = Math.max(0, Math.min(4, Math.round(Number(decimals ?? 1))));
  const numStr = Math.abs(n).toFixed(d);
  const isNeg = n < 0 && Number(numStr) !== 0;
  const sign = isNeg ? "-" : (signed && n > 0 && Number(numStr) !== 0 ? "+" : "");
  const gap = loc.spaceBeforeMinor ? " " : "";
  return `${sign}${numStr}${gap}${loc.minorSymbol}${u}`;
}

/**
 * Convert an absolute SI Celsius temperature to the display temperature unit.
 */
export function cToDisplay(tempC, localeOrUnit = "C") {
  if (tempC === null || tempC === undefined || tempC === "") return null;
  const n = Number(tempC);
  if (!Number.isFinite(n)) return null;
  const unit = normalizeTempUnit(localeOrUnit);
  return unit === "F" ? (n * 9) / 5 + 32 : n;
}

/**
 * Convert a display-unit temperature back to SI Celsius.
 */
export function displayToC(displayTemp, localeOrUnit = "C") {
  if (displayTemp === null || displayTemp === undefined || displayTemp === "") return null;
  const n = Number(displayTemp);
  if (!Number.isFinite(n)) return null;
  const unit = normalizeTempUnit(localeOrUnit);
  return unit === "F" ? ((n - 32) * 5) / 9 : n;
}

/**
 * Convert a temperature difference / rate (ΔT or °/h) without the +32°F zero-point offset.
 */
export function deltaCToDisplay(deltaC, localeOrUnit = "C") {
  if (deltaC === null || deltaC === undefined || deltaC === "") return null;
  const n = Number(deltaC);
  if (!Number.isFinite(n)) return null;
  const unit = normalizeTempUnit(localeOrUnit);
  return unit === "F" ? (n * 9) / 5 : n;
}

/**
 * Format an absolute SI Celsius temperature in the active display unit (°C or °F).
 */
export function formatTemp(
  tempC,
  localeOrUnit = "C",
  { decimals = 1, withUnit = true, withSymbol = true, fallback = null } = {}
) {
  const unit = normalizeTempUnit(localeOrUnit);
  const suffix = withUnit ? `°${unit}` : (withSymbol ? "°" : "");
  const converted = cToDisplay(tempC, unit);
  if (converted === null) {
    if (fallback !== null) return fallback;
    return `--${suffix}`;
  }
  const d = Math.max(0, Math.min(3, Math.round(Number(decimals ?? 1))));
  const rawStr = converted.toFixed(d);
  const numStr = Number(rawStr) === 0 ? (0).toFixed(d) : rawStr;
  return `${numStr}${suffix}`;
}

/**
 * Format a temperature delta or rate (e.g. +1.0°C -> +1.8°F, -0.5°C -> -0.9°F, 1.5°C/hr -> 2.7°F/hr).
 */
export function formatDeltaTemp(
  deltaC,
  localeOrUnit = "C",
  { decimals = 1, withUnit = true, withSymbol = true, signed = true, suffix = "", fallback = null } = {}
) {
  const unit = normalizeTempUnit(localeOrUnit);
  const unitStr = withUnit ? `°${unit}` : (withSymbol ? "°" : "");
  const converted = deltaCToDisplay(deltaC, unit);
  if (converted === null) {
    if (fallback !== null) return fallback;
    return `--${unitStr}${suffix}`;
  }
  const d = Math.max(0, Math.min(3, Math.round(Number(decimals ?? 1))));
  const absStr = Math.abs(converted).toFixed(d);
  const isNeg = converted < 0 && Number(absStr) !== 0;
  const sign = isNeg ? "-" : (signed ? "+" : "");
  return `${sign}${absStr}${unitStr}${suffix}`;
}

/**
 * Format a temperature range (e.g. "18.0–21.5°C" or "64.4–70.7°F").
 */
export function formatTempRange(
  minC,
  maxC,
  localeOrUnit = "C",
  { decimals = 1, withUnit = true, withSymbol = true } = {}
) {
  const unit = normalizeTempUnit(localeOrUnit);
  const suffix = withUnit ? `°${unit}` : (withSymbol ? "°" : "");
  const lo = cToDisplay(minC, unit);
  const hi = cToDisplay(maxC, unit);
  if (lo === null || hi === null) return `--${suffix}`;
  const d = Math.max(0, Math.min(3, Math.round(Number(decimals ?? 1))));
  return `${lo.toFixed(d)}–${hi.toFixed(d)}${suffix}`;
}

/**
 * Determine whether a config/location qualifies for UK-specific tariff benchmarks
 * (Ofgem Price Cap, UK Standard Flat, Octopus GB tariffs):
 * requires GBP currency AND a Great Britain postcode (or GB lat/lon when postcode is blank).
 */
export function isUkLocale(configOrCtx = null) {
  if (!configOrCtx || typeof configOrCtx !== "object") return true;
  const loc = resolveLocale(configOrCtx);
  if (loc.currency !== "GBP") return false;

  const location = configOrCtx.location && typeof configOrCtx.location === "object"
    ? configOrCtx.location
    : (configOrCtx.config?.location || null);
  if (!location) return true;

  const rawPostcode = String(location.postcode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (rawPostcode) {
    if (NON_GB_PREFIX_RE.test(rawPostcode)) return false;
    return FULL_UK_POSTCODE_RE.test(rawPostcode) || OUTCODE_UK_RE.test(rawPostcode);
  }

  const lat = Number(location.latitude);
  const lon = Number(location.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    return lat >= 49.8 && lat <= 60.9 && lon >= -8.2 && lon <= 1.8;
  }
  return true;
}

const EUROZONE_COUNTRIES = new Set([
  "AT", "BE", "CY", "DE", "EE", "ES", "FI", "FR", "GR", "HR",
  "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PT", "SI", "SK",
]);
const FAHRENHEIT_COUNTRIES = new Set(["US", "BS", "BZ", "KY", "PW", "LR"]);

/**
 * Suggest currency, temperature display unit, and default tariff mode from
 * an ISO-3166 alpha-2 country code (e.g. Open-Meteo geocoding `country_code`)
 * and/or IANA timezone string.
 */
export function suggestLocaleForCountry(countryCode = "", timezone = "") {
  const cc = String(countryCode || "").trim().toUpperCase();
  const tz = String(timezone || "").trim();

  let currency = null;
  if (cc === "GB" || cc === "UK") currency = "GBP";
  else if (EUROZONE_COUNTRIES.has(cc)) currency = "EUR";
  else if (cc === "US") currency = "USD";
  else if (cc === "CA") currency = "CAD";
  else if (cc === "AU") currency = "AUD";
  else if (cc === "CH" || cc === "LI") currency = "CHF";
  else if (cc === "SE") currency = "SEK";
  else if (cc === "NO") currency = "NOK";
  else if (cc === "DK") currency = "DKK";

  if (!currency && tz) {
    if (tz === "Europe/London") currency = "GBP";
    else if (tz === "Europe/Zurich") currency = "CHF";
    else if (tz === "Europe/Stockholm") currency = "SEK";
    else if (tz === "Europe/Oslo") currency = "NOK";
    else if (tz === "Europe/Copenhagen") currency = "DKK";
    else if (tz.startsWith("Europe/")) currency = "EUR";
    else if (tz.startsWith("Australia/")) currency = "AUD";
    else if (tz.startsWith("America/Toronto") || tz.startsWith("America/Vancouver") || tz.startsWith("America/Montreal") || tz.startsWith("America/Edmonton") || tz.startsWith("America/Winnipeg") || tz.startsWith("America/Halifax")) {
      currency = "CAD";
    } else if (tz.startsWith("America/") || tz.startsWith("US/")) {
      currency = "USD";
    }
  }

  const finalCurrency = currency || "EUR";
  const tempUnit = FAHRENHEIT_COUNTRIES.has(cc) || (!cc && finalCurrency === "USD") ? "F" : "C";
  const suggestedTariffMode = "fixed";
  return {
    countryCode: cc || null,
    currency: finalCurrency,
    tempUnit,
    tariffMode: suggestedTariffMode,
  };
}
