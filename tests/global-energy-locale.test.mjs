/**
 * Unbound Heat — Phase C Test Suite: Local-First Global Meters, Tariffs, Carbon & Locale/Units
 *
 * Covers:
 *  - src/units.mjs <-> public/js/units.mjs parity, currency registry, °C/°F absolute & delta conversions, isUkLocale()
 *  - config.mjs validation for locale, energy.haTariff, bridges.haEnergy, bridges.genericMqttMeter, gridOpt.provider/haCarbonEntity
 *  - ha_energy & generic_mqtt_meter adapters (unit/calorific conversions, prototype-pollution guards, end-to-end SQLite & SmartMeterService)
 *  - ha_tariff_sensor (Nord Pool, ENTSO-E, Tibber, Amber Electric, negative prices, SQLite persistence, 24h eMPC heat-pump shifting, gas-boiler safety guard)
 *  - ha_carbon_sensor (Electricity Maps gCO2/kgCO2, hourly forecast slots, computeGridShift, stale rejection, gas-boiler safety guard)
 *  - Non-UK Tariff Replay & Optimal Settings Advisor gating (EUR/Berlin, USD/New York, GBP/Belfast vs GBP/London)
 *  - Localized push notifications and frontend modules (dial 0.1/0.5/1.0°C & 1°F, chart, predictive timeline, analytics charts, room grid, status adapter)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import * as backendUnits from "../src/units.mjs";
import * as frontendUnits from "../public/js/units.mjs";
import {
  CURRENCY_REGISTRY,
  SUPPORTED_CURRENCIES,
  normalizeTempUnit,
  resolveLocale,
  formatCurrency,
  formatMinorRate,
  cToDisplay,
  displayToC,
  deltaCToDisplay,
  formatTemp,
  formatDeltaTemp,
  formatTempRange,
  isUkLocale,
} from "../src/units.mjs";
import { DEFAULT_CONFIG, deepMerge, validateConfigPatch } from "../src/config.mjs";
import { ThermostatDB } from "../src/db.mjs";
import {
  DEFAULT_GAS_M3_TO_KWH,
  convertEnergyValueToKwh,
  convertPowerToWatts,
  parseHaEnergyEntityState,
  parseGenericMqttMeterMessages,
  parseGenericMqttMeterPayload,
  evaluateSolarPvDump,
  LocalMeterBridgeService,
} from "../src/local-meter.mjs";
import { SmartMeterService, resolveFuelWatermarkBounds, computeElectricityMeterCost } from "../src/smart-meter.mjs";
import { evaluateHygrothermalState } from "../src/hygrothermal.mjs";
import { evaluateCusumFdd } from "../src/fdd.mjs";
import {
  parseHaTariffEntityState,
  EnergyCostService,
  computeAirHealth,
  simulateFlowTemperature,
} from "../src/energy.mjs";
import {
  parseHaCarbonEntityState,
  computeGridShift,
  GridCarbonService,
} from "../src/grid.mjs";
import {
  computeTariffReplay,
  computeOptimalSettingsAdvisor,
  computeWhatIfReplay,
  computeScheduleSuggestions,
  computeOverheatingAdvisor,
  computeHydraulicBalance,
} from "../src/insights.mjs";
import {
  formatWeeklyDigestNotification,
  formatFrostGuardNotification,
  formatBoilerFaultNotification,
  formatCondensationRiskNotification,
  formatOpenWindowNotification,
} from "../src/notifications.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { pointerToDialTemp, stepDialTemp } from "../public/js/dial.mjs";
import { computeAxisBounds, renderTempChartCanvas } from "../public/js/chart.mjs";
import { renderRoomGridHtml, renderOptimalAdvisorHtml } from "../public/js/room-grid.mjs";
import {
  formatPredictiveTooltip,
  summarizePredictiveTimeline,
  renderPredictiveTimelineCanvas,
} from "../public/js/predictive-timeline.mjs";
import {
  buildAdaptiveBoostPresets,
  extractEverydaySummary,
  extractLabPanelsViewModel,
  buildBoilerBusDisplay,
  buildDialMicroSignals,
  saveCachedStatusSnapshot,
  loadCachedStatusSnapshot,
} from "../public/js/status-adapter.mjs";
import {
  formatBoilerTooltip,
  formatDailyEnergyTooltip,
  formatEnergySignatureTooltip,
  formatEmpcScorecardTooltip,
  renderOccupancyRibbonHtml,
  renderTariffBenchmarksHtml,
  renderRegimeAndSavingsHtml,
  renderBoilerTimelineCanvas,
  renderDailyEnergyChartCanvas,
  renderEnergySignatureCanvas,
  renderEmpcScorecardCanvas,
  findNearestSignatureIndex,
} from "../public/js/analytics-charts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uh-phasec-"));
  const db = new ThermostatDB(path.join(dir, "thermostat.db"));
  return {
    db,
    cleanup: () => {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

class StubHaBridge extends EventEmitter {
  constructor() {
    super();
    this.subscriptions = new Map();
    this.states = new Map();
    this.connected = true;
  }
  setSubscribedEntities(namespace, ids = []) {
    this.subscriptions.set(namespace, [...ids]);
  }
  getEntityState(entityId) {
    return this.states.get(String(entityId || "").trim().toLowerCase()) || null;
  }
  pushEntity(entityId, state, attributes = {}, ts = Date.now()) {
    const eid = String(entityId).trim().toLowerCase();
    const evt = { entityId: eid, state: String(state), attributes, ts, missing: false };
    this.states.set(eid, evt);
    this.emit("entity_state", evt);
    return evt;
  }
  getStatus() {
    return { enabled: true, connected: this.connected, openWindows: [], presentPeople: [] };
  }
  start() {}
  stop() {}
}

class StubMqttClient extends EventEmitter {
  constructor() {
    super();
    this.topics = new Set();
    this.connected = true;
  }
  subscribe(topic) {
    this.topics.add(topic);
  }
  unsubscribe(topic) {
    this.topics.delete(topic);
  }
  publishLocal(topic, payload) {
    const str = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.emit("message", topic, str);
  }
  getStatus() {
    return { enabled: true, connected: this.connected };
  }
  start() {}
  stop() {}
}

class StubMatter extends EventEmitter {
  constructor(overrides = {}) {
    super();
    this.connected = true;
    this.node = {
      nodeId: 1,
      connected: true,
      available: true,
      stale: false,
      vendor: "Generic",
      model: "Smart Thermostat",
      temperatureC: 19.5,
      targetC: 20.5,
      minC: 5,
      maxC: 30,
      setpointStepC: 0.5,
      mode: "heat",
      heatingActive: false,
      heatingInferred: false,
      piHeatingDemand: 0,
      humidityPct: 50,
      lastUpdatedAt: Date.now(),
      lastTempReportAt: Date.now(),
      ...overrides,
    };
  }
  getState() { return this.node; }
  getAllNodes() { return [this.node]; }
  getAllSensors() { return []; }
  getNodeIds() { return [1]; }
  async setTargetTemperature(t) { this.node.targetC = t; return { ok: true }; }
  async setSystemMode(m) { this.node.mode = m; return { ok: true }; }
}

function makeMockCanvas(width = 480, height = 220) {
  const texts = [];
  const ctx = {
    setTransform() {},
    scale() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    rect() {},
    clip() {},
    roundRect() {},
    quadraticCurveTo() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    closePath() {},
    stroke() {},
    fill() {},
    save() {},
    restore() {},
    setLineDash() {},
    measureText(t) { return { width: String(t || "").length * 6 }; },
    createLinearGradient() { return { addColorStop() {} }; },
    fillText(text, x, y) { texts.push({ text: String(text), x, y }); },
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
  };
  return {
    width,
    height,
    getBoundingClientRect() { return { left: 0, top: 0, width, height }; },
    getContext() { return ctx; },
    _texts: texts,
  };
}

describe("Phase C — Shared units.mjs Locale, Currency & °C/°F Boundary Layer", () => {
  it("keeps src/units.mjs and public/js/units.mjs strictly identical in source and behavior", () => {
    const srcText = fs.readFileSync(path.join(ROOT, "src", "units.mjs"), "utf8");
    const pubText = fs.readFileSync(path.join(ROOT, "public", "js", "units.mjs"), "utf8");
    assert.equal(srcText, pubText, "src/units.mjs and public/js/units.mjs must stay byte-identical");
    assert.deepEqual(Object.keys(backendUnits).sort(), Object.keys(frontendUnits).sort());
    assert.ok(SUPPORTED_CURRENCIES.includes("GBP"));
    assert.ok(SUPPORTED_CURRENCIES.includes("EUR"));
    assert.ok(SUPPORTED_CURRENCIES.includes("USD"));
    assert.ok(SUPPORTED_CURRENCIES.includes("CHF"));
    assert.ok(SUPPORTED_CURRENCIES.includes("NOK"));
    assert.ok(SUPPORTED_CURRENCIES.includes("CUSTOM"));
  });

  it("formats all registered currencies, minor rates, signed values, negative zero, and custom symbols", () => {
    for (const [code, spec] of Object.entries(CURRENCY_REGISTRY)) {
      const loc = resolveLocale(code);
      assert.equal(loc.currency, code);
      assert.equal(loc.symbol, spec.symbol);
      assert.equal(loc.minorSymbol, spec.minorSymbol);
      const formatted = formatCurrency(12.34, loc);
      assert.ok(formatted.includes("12.34"), `${code} formatted ${formatted}`);
      assert.ok(formatted.includes(spec.symbol), `${code} includes symbol ${spec.symbol}`);
    }

    // Specific formatting checks
    assert.equal(formatCurrency(1.5, "GBP"), "£1.50");
    assert.equal(formatCurrency(-2.45, "EUR"), "-€2.45");
    assert.equal(formatCurrency(2.45, "USD", { signed: true }), "+$2.45");
    assert.equal(formatCurrency(-0.001, "GBP"), "£0.00");
    assert.equal(formatCurrency(15.5, "CHF"), "CHF 15.50");
    assert.equal(formatCurrency(15.5, "NOK"), "15.50 kr");
    assert.equal(formatCurrency(NaN, "GBP"), "--");

    // Minor rates
    assert.equal(formatMinorRate(24.5, "GBP", { decimals: 1 }), "24.5p/kWh");
    assert.equal(formatMinorRate(18.25, "EUR", { decimals: 2 }), "18.25c/kWh");
    assert.equal(formatMinorRate(14.0, "USD", { decimals: 1 }), "14.0¢/kWh");
    assert.equal(formatMinorRate(85, "NOK", { decimals: 0 }), "85 øre/kWh");
    assert.equal(formatMinorRate(-4.2, "EUR", { decimals: 1 }), "-4.2c/kWh");
    assert.equal(formatMinorRate(21.5, "GBP", { decimals: 1, unit: " avg" }), "21.5p avg");

    // Custom currency with no minorSymbol falls back to major-unit decimal per kWh
    const customNoMinor = resolveLocale({ currency: "CUSTOM", currencySymbol: "zł", minorSymbol: "" });
    assert.equal(formatCurrency(10.5, customNoMinor), "zł10.50");
    assert.equal(formatMinorRate(65, customNoMinor), "zł0.65/kWh");

    // Legacy energy.currencySymbol honored when locale.currency is default GBP and locale.currencySymbol is blank
    const legacyEur = resolveLocale({ locale: { currency: "GBP", currencySymbol: "" }, energy: { currencySymbol: "€" } });
    assert.equal(legacyEur.currency, "EUR");
    assert.equal(legacyEur.symbol, "€");

    // Raw symbol inference
    assert.equal(resolveLocale("$").currency, "USD");
    assert.equal(resolveLocale("kr").currency, "SEK");
    assert.equal(resolveLocale("CHF").currency, "CHF");
    assert.equal(resolveLocale("¥").currency, "CUSTOM");
  });

  it("converts absolute and delta temperatures between °C and °F accurately without offset bugs", () => {
    assert.equal(normalizeTempUnit("f"), "F");
    assert.equal(normalizeTempUnit("fahrenheit"), "F");
    assert.equal(normalizeTempUnit("C"), "C");
    assert.equal(normalizeTempUnit("garbage"), "C");

    // Absolute conversions
    assert.equal(cToDisplay(0, "F"), 32);
    assert.equal(cToDisplay(20, "F"), 68);
    assert.equal(cToDisplay(100, "F"), 212);
    assert.equal(cToDisplay(-10, "F"), 14);
    assert.equal(displayToC(68, "F"), 20);
    assert.equal(displayToC(32, "F"), 0);
    assert.equal(Math.round(displayToC(70, "F") * 10) / 10, 21.1);

    // Delta conversions MUST scale by 9/5 WITHOUT adding +32!
    assert.equal(Number(deltaCToDisplay(1.0, "F").toFixed(2)), 1.8);
    assert.equal(Number(deltaCToDisplay(-0.5, "F").toFixed(2)), -0.9);
    assert.equal(deltaCToDisplay(0, "F"), 0);

    // Formatted outputs
    assert.equal(formatTemp(20.0, { tempUnit: "C" }), "20.0°C");
    assert.equal(formatTemp(20.0, { tempUnit: "F" }), "68.0°F");
    assert.equal(formatTemp(20.0, { tempUnit: "F" }, { decimals: 0 }), "68°F");
    assert.equal(formatTemp(null, { tempUnit: "F" }), "--°F");
    assert.equal(formatDeltaTemp(1.0, { tempUnit: "F" }), "+1.8°F");
    assert.equal(formatDeltaTemp(-0.5, { tempUnit: "F" }), "-0.9°F");
    assert.equal(formatDeltaTemp(0, { tempUnit: "C" }), "+0.0°C");
    assert.equal(formatTempRange(18.0, 21.0, { tempUnit: "F" }, { decimals: 0 }), "64–70°F");
    assert.equal(formatTempRange(18.0, 21.0, { tempUnit: "C" }), "18.0–21.0°C");
  });

  it("gates isUkLocale() accurately across GB, Northern Ireland, Crown Dependencies, and international homes", () => {
    assert.equal(isUkLocale({ locale: { currency: "GBP" }, location: { postcode: "SW1A 1AA" } }), true);
    assert.equal(isUkLocale({ locale: { currency: "GBP" }, location: { latitude: 51.5, longitude: -0.12 } }), true);
    assert.equal(isUkLocale({ locale: { currency: "EUR" }, location: { city: "Berlin", latitude: 52.52, longitude: 13.40 } }), false);
    assert.equal(isUkLocale({ locale: { currency: "USD" }, location: { city: "New York", latitude: 40.71, longitude: -74.01 } }), false);
    assert.equal(isUkLocale({ locale: { currency: "GBP" }, location: { postcode: "BT1 1AA" } }), false);
    assert.equal(isUkLocale({ locale: { currency: "GBP" }, location: { postcode: "IM1 1AA" } }), false);
    assert.equal(isUkLocale({ locale: { currency: "GBP" }, location: { postcode: "10115", latitude: 52.52, longitude: 13.4 } }), false);
  });
});

describe("Phase C — Config Validation for Locale, HA Tariff, Global Meters & HA Carbon", () => {
  it("validates valid Phase C config patches and rejects invalid entity IDs, wildcards, and prototype pollution", () => {
    const valid = validateConfigPatch({
      locale: { currency: "eur", currencySymbol: "€", minorSymbol: "c", tempUnit: "f" },
      energy: {
        tariffMode: "ha_tariff_sensor",
        haTariff: {
          entityId: "sensor.nordpool_kwh_de_lu_eur",
          gasEntityId: "sensor.gas_spot_eur",
          unitScale: "major_per_kwh",
          standingChargePence: 28.5,
        },
      },
      bridges: {
        haEnergy: {
          enabled: true,
          gasEntityId: "sensor.dsmr_gas_m3",
          elecEntityId: "sensor.dsmr_elec_kwh",
          elecPowerEntityId: "sensor.dsmr_power_w",
          solarExportEntityId: "sensor.dsmr_export_w",
          gasUnit: "m3",
          elecUnit: "kWh",
          gasM3ToKwh: 9.769,
        },
        genericMqttMeter: {
          enabled: true,
          gasTopic: "dsmr/reading",
          elecTopic: "dsmr/reading",
          exportTopic: "dsmr/reading",
          gasValuePath: "gas.total_m3",
          elecValuePath: "elec.import_kwh",
          elecPowerPath: "elec.power_kw",
          exportValuePath: "elec.export_kw",
          gasUnit: "m3",
          elecUnit: "kWh",
          elecPowerUnit: "kW",
          exportUnit: "kW",
          gasCounterMode: "cumulative",
          elecCounterMode: "cumulative",
          gasM3ToKwh: 10.55,
        },
      },
      gridOpt: {
        enabled: true,
        provider: "ha_carbon_sensor",
        haCarbonEntity: "sensor.electricity_maps_co2_intensity",
      },
    });
    assert.equal(valid.locale.currency, "EUR");
    assert.equal(valid.locale.tempUnit, "F");
    assert.equal(valid.energy.tariffMode, "ha_tariff_sensor");
    assert.equal(valid.energy.haTariff.entityId, "sensor.nordpool_kwh_de_lu_eur");
    assert.equal(valid.bridges.haEnergy.gasM3ToKwh, 9.769);
    assert.equal(valid.bridges.genericMqttMeter.gasValuePath, "gas.total_m3");
    assert.equal(valid.gridOpt.provider, "ha_carbon_sensor");

    // Reject invalid currency / tempUnit
    assert.throws(() => validateConfigPatch({ locale: { currency: "BTC" } }), /locale\.currency/i);
    assert.throws(() => validateConfigPatch({ locale: { tempUnit: "K" } }), /locale\.tempUnit/i);

    // Reject malformed HA entity IDs
    assert.throws(() => validateConfigPatch({ energy: { haTariff: { entityId: "bad entity!" } } }), /haTariff\.entityId/i);
    assert.throws(() => validateConfigPatch({ bridges: { haEnergy: { gasEntityId: "not_an_entity" } } }), /haEnergy\.gasEntityId/i);
    assert.throws(() => validateConfigPatch({ gridOpt: { haCarbonEntity: "sensor/bad" } }), /haCarbonEntity/i);
    assert.throws(() => validateConfigPatch({ gridOpt: { provider: "cloud_foo" } }), /gridOpt\.provider/i);

    // Reject prototype-pollution dot-paths and MQTT wildcards
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: { gasValuePath: "__proto__.polluted" } } }), /unsafe/i);
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: { elecValuePath: "a.constructor.b" } } }), /unsafe/i);
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: { exportValuePath: "x.prototype.y" } } }), /unsafe/i);
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: { gasTopic: "dsmr/+/gas" } } }), /wildcards/i);
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: { elecTopic: "dsmr/#" } } }), /wildcards/i);
    assert.equal(validateConfigPatch({ bridges: { genericMqttMeter: { gasM3ToKwh: 50 } } }).bridges.genericMqttMeter.gasM3ToKwh, 20);
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: { gasM3ToKwh: "not-a-number" } } }), /gasM3ToKwh/i);
  });
});

describe("Phase C — Local-First Global Meters (ha_energy & generic_mqtt_meter)", () => {
  it("converts kWh, Wh, MWh, MJ, GJ, m³, ft³, ccf, and therm cleanly with configurable gas calorific factor", () => {
    assert.equal(convertEnergyValueToKwh(10, "kWh"), 10);
    assert.equal(convertEnergyValueToKwh(1500, "Wh"), 1.5);
    assert.equal(convertEnergyValueToKwh(0.002, "MWh"), 2);
    assert.equal(Number(convertEnergyValueToKwh(36, "MJ").toFixed(2)), 10);
    assert.equal(Number(convertEnergyValueToKwh(1, "m3").toFixed(4)), DEFAULT_GAS_M3_TO_KWH);
    assert.equal(Number(convertEnergyValueToKwh(1, "m³", 9.769).toFixed(3)), 9.769);
    assert.ok(convertEnergyValueToKwh(1, "ccf") > 25 && convertEnergyValueToKwh(1, "ccf") < 35);
    assert.equal(Number(convertEnergyValueToKwh(1, "therm").toFixed(2)), 29.31);
    assert.equal(convertEnergyValueToKwh(-1, "kWh"), null);
    assert.equal(convertEnergyValueToKwh("bad", "kWh"), null);

    assert.equal(convertPowerToWatts(1.25, "kW"), 1250);
    assert.equal(convertPowerToWatts(-850, "W"), -850);
    assert.equal(convertPowerToWatts(0.002, "MW"), 2000);
  });

  it("parses HA energy entities and persists 30m ha_energy meter_readings end-to-end into SQLite & SmartMeterService", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const haEnergyCfg = {
        enabled: true,
        gasEntityId: "sensor.dsmr_gas_m3",
        elecEntityId: "sensor.dsmr_elec_kwh",
        elecPowerEntityId: "sensor.dsmr_power_kw",
        solarExportEntityId: "sensor.dsmr_export_w",
        gasUnit: "m3",
        elecUnit: "kWh",
        gasM3ToKwh: 9.769,
      };

      // Unit parser checks + unavailable immunity
      assert.equal(parseHaEnergyEntityState({ entityId: "sensor.dsmr_gas_m3", state: "unavailable" }, haEnergyCfg), null);
      assert.equal(parseHaEnergyEntityState({ entityId: "sensor.dsmr_gas_m3", state: "unknown" }, haEnergyCfg), null);
      const parsedGas = parseHaEnergyEntityState({
        entityId: "sensor.dsmr_gas_m3",
        state: "100.5",
        attributes: { unit_of_measurement: "m³" },
        ts: 1700000000000,
      }, haEnergyCfg);
      assert.equal(parsedGas.fuel, "gas");
      assert.equal(parsedGas.source, "ha_energy");
      assert.equal(Number(parsedGas.cumulativeKwh.toFixed(3)), Number((100.5 * 9.769).toFixed(3)));

      const parsedPower = parseHaEnergyEntityState({
        entityId: "sensor.dsmr_power_kw",
        state: "1.45",
        attributes: { unit_of_measurement: "kW" },
        ts: 1700000000000,
      }, haEnergyCfg);
      assert.equal(parsedPower.fuel, "electricity");
      assert.equal(parsedPower.powerWatts, 1450);

      // Signed negative net-import sensor implies export when solarExportEntityId is not configured
      const parsedNetExport = parseHaEnergyEntityState({
        entityId: "sensor.dsmr_power_kw",
        state: "-1.8",
        attributes: { unit_of_measurement: "kW" },
        ts: 1700000000000,
      }, { ...haEnergyCfg, solarExportEntityId: "" });
      assert.equal(parsedNetExport.exportWatts, 1800);

      // Dedicated positive export entity
      const parsedExport = parseHaEnergyEntityState({
        entityId: "sensor.dsmr_export_w",
        state: "1800",
        attributes: { unit_of_measurement: "W" },
        ts: 1700000000000,
      }, haEnergyCfg);
      assert.equal(parsedExport.kind, "solar_export");
      assert.equal(parsedExport.exportWatts, 1800);

      // End-to-end engine + StubHaBridge + SQLite persistence
      const cfg = deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "EUR", tempUnit: "C" },
        location: { city: "Berlin", postcode: "10115", latitude: 52.52, longitude: 13.4, timezone: "Europe/Berlin" },
        energy: { currencySymbol: "€", unitRatePence: 11.0, standingChargePence: 30.0 },
        bridges: {
          ha: { enabled: true, url: "http://192.168.1.10:8123", token: "tok" },
          haEnergy: haEnergyCfg,
        },
      });
      db.saveConfig(cfg);
      const matter = new StubMatter();
      const stubWeather = { getData: () => ({ current: { tempC: 5, windKmh: 10 }, upcoming: [] }) };
      const engine = new HeatingAutomationEngine({ db, matter, weather: stubWeather });
      const stubHa = new StubHaBridge();
      engine.haBridge = stubHa;
      engine.localMeter.haBridge = stubHa;
      engine.localMeter.start();

      const subs = stubHa.subscriptions.get("ha_energy") || [];
      assert.ok(subs.includes("sensor.dsmr_gas_m3"));
      assert.ok(subs.includes("sensor.dsmr_elec_kwh"));
      assert.ok(subs.includes("sensor.dsmr_power_kw"));
      assert.ok(subs.includes("sensor.dsmr_export_w"));

      const now = Date.now();
      const bucket1 = Math.floor((now - 3600000) / 1800000) * 1800000 + 60000;
      const bucket2 = bucket1 + 1800000;

      // Gas meter ticks (+0.2 m³ over 15m = +1.9538 kWh (~7.8 kW) in bucket1, +0.0 m³ genuine zero in bucket2)
      stubHa.pushEntity("sensor.dsmr_gas_m3", "200.0", { unit_of_measurement: "m³" }, bucket1);
      stubHa.pushEntity("sensor.dsmr_gas_m3", "200.2", { unit_of_measurement: "m³" }, bucket1 + 900000);
      stubHa.pushEntity("sensor.dsmr_gas_m3", "200.2", { unit_of_measurement: "m³" }, bucket2 + 900000);

      // Electricity ticks (+0.8 kWh over 15m) + live power (650 W) + solar export (1200 W)
      stubHa.pushEntity("sensor.dsmr_elec_kwh", "500.0", { unit_of_measurement: "kWh" }, bucket1);
      stubHa.pushEntity("sensor.dsmr_elec_kwh", "500.8", { unit_of_measurement: "kWh" }, bucket1 + 900000);
      stubHa.pushEntity("sensor.dsmr_power_kw", "0.65", { unit_of_measurement: "kW" }, now);
      stubHa.pushEntity("sensor.dsmr_export_w", "1200", { unit_of_measurement: "W" }, now);

      const gasRows = db.getMeterReadingsSince("gas", now - 24 * 3600000);
      const elecRows = db.getMeterReadingsSince("electricity", now - 24 * 3600000);
      assert.ok(gasRows.length >= 2, "Expected 2 gas buckets including genuine 0 kWh slot");
      assert.equal(gasRows[0].source, "ha_energy");
      assert.ok(Math.abs(gasRows[0].kwh - 0.2 * 9.769) < 0.01);
      assert.equal(gasRows[1].kwh, 0);
      assert.equal(elecRows.length, 1);
      assert.equal(elecRows[0].source, "ha_energy");
      assert.ok(Math.abs(elecRows[0].kwh - 0.8) < 0.01);
      assert.equal(engine.localMeter.latestElec?.powerWatts, 650);
      assert.equal(engine.localMeter.latestExportWatts, 1200);

      // Verify watermark bounds recognize ha_energy as real-time (including genuine 0-kWh slot!)
      const wm = resolveFuelWatermarkBounds(db, {}, "gas");
      assert.equal(wm.lastPub, gasRows[1].ts);

      // Verify SmartMeterService summarizes ha_energy in EUR without Bright DCC warning
      const smSummary = engine.smartMeter.getMeteredSummary({ sinceMs: now - 24 * 3600000, untilMs: now });
      assert.equal(smSummary.configured, true);
      assert.equal(smSummary.currency, "€");
      assert.equal(smSummary.currencyCode, "EUR");
      assert.equal(smSummary.upstreamDelayed, false);
      assert.ok(smSummary.gas.kwh > 1.9);
      assert.ok(smSummary.electricity.kwh > 0.75);

      // Clean unsubscribe on stop
      engine.localMeter.stop();
      assert.deepEqual(stubHa.subscriptions.get("ha_energy"), []);
    } finally {
      cleanup();
    }
  });

  it("parses generic_mqtt_meter (shared DSMR JSON, scalar Wh, delta mode, prototype-pollution safe) end-to-end", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const mCfg = {
        enabled: true,
        gasTopic: "dsmr/reading",
        elecTopic: "dsmr/reading",
        exportTopic: "dsmr/reading",
        gasValuePath: "gas.m3",
        elecValuePath: "elec.import_kwh",
        elecPowerPath: "elec.power_kw",
        exportValuePath: "elec.export_kw",
        gasUnit: "m3",
        elecUnit: "kWh",
        elecPowerUnit: "kW",
        exportUnit: "kW",
        gasCounterMode: "cumulative",
        elecCounterMode: "cumulative",
        gasM3ToKwh: 10.2,
      };

      const shared = parseGenericMqttMeterMessages(
        "dsmr/reading",
        JSON.stringify({ gas: { m3: 10.0 }, elec: { import_kwh: 50.0, power_kw: 0.9, export_kw: 1.5 } }),
        mCfg,
        1700000000000
      );
      assert.equal(shared.length, 3);
      assert.equal(shared.find((m) => m.fuel === "gas").cumulativeKwh, 102);
      assert.equal(shared.find((m) => m.fuel === "electricity").cumulativeKwh, 50);
      assert.equal(shared.find((m) => m.fuel === "electricity").powerWatts, 900);
      assert.equal(shared.find((m) => m.kind === "solar_export").exportWatts, 1500);

      // Scalar Shelly EM in Wh + delta mode
      const shelly = parseGenericMqttMeterPayload(
        "shelly/em/energy",
        "250",
        { enabled: true, elecTopic: "shelly/em/energy", elecValuePath: "", elecUnit: "Wh", elecCounterMode: "delta" },
        1700000000000
      );
      assert.equal(shelly.fuel, "electricity");
      assert.equal(shelly.deltaKwh, 0.25);

      // Prototype-pollution dot-path returns empty safely without modifying Object.prototype
      const blocked = parseGenericMqttMeterMessages(
        "dsmr/reading",
        JSON.stringify({ gas: { m3: 5 } }),
        { ...mCfg, gasValuePath: "__proto__.toString", elecTopic: "", exportTopic: "" }
      );
      assert.equal(blocked.length, 0);
      assert.equal(({}).polluted, undefined);

      // End-to-end via LocalMeterBridgeService + StubMqttClient + Engine
      const cfg = deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "EUR" },
        bridges: {
          mqtt: { enabled: true, host: "192.168.1.5" },
          genericMqttMeter: {
            ...mCfg,
            gasTopic: "home/meter/gas_delta",
            gasValuePath: "kwh",
            gasUnit: "kWh",
            gasCounterMode: "delta",
            elecTopic: "home/meter/dsmr",
            exportTopic: "home/meter/dsmr",
          },
        },
      });
      db.saveConfig(cfg);
      const matter = new StubMatter();
      const stubWeather = { getData: () => ({ current: { tempC: 5, windKmh: 10 }, upcoming: [] }) };
      const engine = new HeatingAutomationEngine({ db, matter, weather: stubWeather });
      const mqtt = new StubMqttClient();
      const lm = new LocalMeterBridgeService({ getConfig: () => engine.config, mqtt, haBridge: null });
      lm.on("reading", (r) => engine._ingestLocalMeterReading(r));
      lm.start();
      assert.ok(mqtt.topics.has("home/meter/gas_delta"));
      assert.ok(mqtt.topics.has("home/meter/dsmr"));

      const now = Date.now();
      mqtt.publishLocal("home/meter/gas_delta", { kwh: 1.75 });
      mqtt.publishLocal("home/meter/gas_delta", { kwh: 0.5 });
      mqtt.publishLocal("home/meter/dsmr", { elec: { import_kwh: 100.0, power_kw: 0.4, export_kw: 0.8 } });
      // Backdate first cumulative elec watermark by 15 minutes so +1.25 kWh (~5 kW) is physically plausible
      const elecEntry = engine._glowCadLastCum.get("generic_mqtt_meter:electricity");
      if (elecEntry?.cumulative) elecEntry.cumulative.ts -= 15 * 60000;
      mqtt.publishLocal("home/meter/dsmr", { elec: { import_kwh: 101.25, power_kw: 0.5, export_kw: 0.8 } });

      const gasRows = db.getMeterReadingsSince("gas", now - 3600000);
      const elecRows = db.getMeterReadingsSince("electricity", now - 3600000);
      assert.equal(gasRows.length, 1);
      assert.equal(gasRows[0].source, "generic_mqtt_meter");
      assert.ok(Math.abs(gasRows[0].kwh - 2.25) < 0.01);
      assert.equal(elecRows.length, 1);
      assert.equal(elecRows[0].source, "generic_mqtt_meter");
      assert.ok(Math.abs(elecRows[0].kwh - 1.25) < 0.01);
      assert.equal(lm.getStatus().genericMqttMeterEnabled, true);
      assert.ok(lm.getStatus().activeSources.includes("generic_mqtt_meter"));

      lm.stop();
      assert.equal(mqtt.topics.size, 0);
    } finally {
      cleanup();
    }
  });
});

describe("Phase C — Global HA Tariff Sensor (Nord Pool / ENTSO-E / Tibber / Amber) & 24h eMPC", () => {
  it("parses Nord Pool, ENTSO-E, Tibber, Amber Electric, negative prices, and minor-unit sensors accurately", () => {
    const baseMs = Date.UTC(2026, 0, 15, 0, 0, 0);
    const iso = (h) => new Date(baseMs + h * 3600000).toISOString();

    // 1. Nord Pool (EUR/kWh -> auto ×100, with negative spot plunge)
    const nordPool = parseHaTariffEntityState({
      entityId: "sensor.nordpool_kwh_de_lu_eur_3_10_0",
      state: "-0.05",
      attributes: {
        friendly_name: "Nord Pool DE-LU",
        unit_of_measurement: "EUR/kWh",
        raw_today: [
          { start: iso(0), end: iso(1), value: -0.05 },
          { start: iso(1), end: iso(2), value: 0.04 },
          { start: iso(2), end: iso(3), value: 0.12 },
          { start: iso(3), end: iso(4), value: 0.42 },
          { start: iso(4), end: iso(5), value: 0.35 },
        ],
        raw_tomorrow: [
          { start: iso(24), end: iso(25), value: 0.08 },
        ],
      },
    }, { nowMs: baseMs + 10 * 60000 });
    assert.equal(nordPool.unitScaleApplied, "major_per_kwh");
    assert.equal(nordPool.unitRatePence, -5);
    assert.equal(nordPool.slots.length, 6);
    assert.equal(nordPool.slots[3].ratePence, 42);
    assert.ok(Number.isFinite(nordPool.p30Pence) && Number.isFinite(nordPool.p80Pence));

    // 2. ENTSO-E (prices_today / prices_tomorrow)
    const entsoe = parseHaTariffEntityState({
      entityId: "sensor.entsoe_average_electricity_price",
      state: "0.21",
      attributes: {
        unit_of_measurement: "€/kWh",
        prices_today: [
          { time: iso(0), price: 0.21 },
          { time: iso(1), price: 0.15 },
          { time: iso(2), price: 0.38 },
        ],
      },
    }, { nowMs: baseMs + 5 * 60000 });
    assert.equal(entsoe.slots.length, 3);
    assert.equal(entsoe.slots[0].ratePence, 21);
    assert.equal(entsoe.slots[0].toMs - entsoe.slots[0].fromMs, 3600000);

    // 3. Tibber (startsAt / total)
    const tibber = parseHaTariffEntityState({
      entityId: "sensor.tibber_electricity_price",
      state: "0.18",
      attributes: {
        unit_of_measurement: "NOK/kWh",
        prices: [
          { startsAt: iso(0), total: 0.18 },
          { startsAt: iso(1), total: 0.45 },
        ],
      },
    }, { nowMs: baseMs + 5 * 60000 });
    assert.equal(tibber.slots.length, 2);
    assert.equal(tibber.slots[1].ratePence, 45);

    // 4. Amber Electric (forecasts with start_time / end_time / per_kwh, 30m slots)
    const amber = parseHaTariffEntityState({
      entityId: "sensor.amber_general_price",
      state: "0.24",
      attributes: {
        unit_of_measurement: "$/kWh",
        forecasts: [
          { start_time: iso(0), end_time: new Date(baseMs + 1800000).toISOString(), per_kwh: 0.24 },
          { start_time: new Date(baseMs + 1800000).toISOString(), end_time: iso(1), per_kwh: 0.09 },
        ],
      },
    }, { nowMs: baseMs + 5 * 60000 });
    assert.equal(amber.slots.length, 2);
    assert.equal(amber.slots[1].ratePence, 9);

    // 5. Explicit minor unit (c/kWh or price_in_cents: true) must NOT double-multiply by 100
    const cents = parseHaTariffEntityState({
      entityId: "sensor.nordpool_cents",
      state: "18.5",
      attributes: {
        unit_of_measurement: "c/kWh",
        price_in_cents: true,
        raw_today: [{ start: iso(0), end: iso(1), value: 18.5 }],
      },
    }, { nowMs: baseMs + 5 * 60000 });
    assert.equal(cents.unitScaleApplied, "minor_per_kwh");
    assert.equal(cents.unitRatePence, 18.5);

    // 6. Single scalar sensor + unavailable state
    const scalar = parseHaTariffEntityState({
      entityId: "sensor.live_elec_price",
      state: "0.275",
      attributes: { unit_of_measurement: "EUR/kWh" },
    }, { nowMs: baseMs });
    assert.equal(scalar.unitRatePence, 27.5);
    assert.equal(scalar.slots.length, 0);
    assert.equal(parseHaTariffEntityState({ entityId: "sensor.x", state: "unavailable" }), null);
  });

  it("persists HA tariff slots to SQLite, feeds 24h eMPC on a Berlin heat pump, and never shifts a gas boiler", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Math.floor(Date.now() / 3600000) * 3600000;
      const slots = [];
      for (let h = 0; h < 24; h++) {
        const start = new Date(now + h * 3600000).toISOString();
        const end = new Date(now + (h + 1) * 3600000).toISOString();
        // Cheap overnight/early hours (5 c/kWh), expensive peak hours 4..10 (45 c/kWh)
        const eur = (h >= 4 && h < 10) ? 0.45 : 0.05;
        slots.push({ start, end, value: eur });
      }

      const hpCfg = deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "EUR", tempUnit: "C" },
        location: { city: "Berlin", postcode: "10115", latitude: 52.52, longitude: 13.4, timezone: "Europe/Berlin" },
        energy: {
          heatingSource: "heat_pump",
          currencySymbol: "€",
          tariffMode: "ha_tariff_sensor",
          haTariff: {
            entityId: "sensor.nordpool_de_lu",
            unitScale: "auto",
            standingChargePence: 40.0,
          },
        },
        control: { strategy: "empc_shadow", empcPreset: "balanced", carbonWeight: 0.2 },
        bridges: { ha: { enabled: true, url: "http://192.168.1.10:8123", token: "tok" } },
      });
      db.saveConfig(hpCfg);
      const matter = new StubMatter({ temperatureC: 19.8, targetC: 20.5 });
      const stubWeather = { getData: () => ({ current: { tempC: 5, windKmh: 10 }, upcoming: [] }) };
      const engine = new HeatingAutomationEngine({ db, matter, weather: stubWeather });
      const stubHa = new StubHaBridge();
      engine.haBridge = stubHa;
      engine.energy.attachHaBridge(stubHa);

      assert.deepEqual(stubHa.subscriptions.get("ha_tariff"), ["sensor.nordpool_de_lu"]);

      stubHa.pushEntity("sensor.nordpool_de_lu", "0.05", {
        friendly_name: "Nord Pool DE-LU",
        unit_of_measurement: "EUR/kWh",
        raw_today: slots,
      }, now + 60000);

      // Persisted to SQLite tariff_rates
      const savedRates = db.getTariffRatesSince("ha:sensor.nordpool_de_lu", "electricity", now - 3600000);
      assert.equal(savedRates.length, 24);
      assert.equal(savedRates[0].ratePence, 5);
      assert.equal(savedRates[5].ratePence, 45);

      // Active rate lookup resolves both cheap and peak slots
      const cheapRate = engine.energy.getActiveUnitRatePence(new Date(now + 1800000));
      const peakRate = engine.energy.getActiveUnitRatePence(new Date(now + 5 * 3600000 + 1800000));
      assert.equal(cheapRate.unitRatePence, 5);
      assert.equal(cheapRate.isDynamicElec, true);
      assert.equal(peakRate.unitRatePence, 45);

      // Build live eMPC horizon steps and verify Nord Pool prices populate every 15-min step
      const horizon = engine.buildEmpcHorizonSteps(1, { now: now + 60000, horizonHours: 12 });
      const prices = horizon.map((s) => s.unitRatePence);
      assert.ok(prices.includes(5), "Horizon must contain 5 c/kWh cheap Nord Pool slots");
      assert.ok(prices.includes(45), "Horizon must contain 45 c/kWh peak Nord Pool slots");

      // Run full eMPC plan via engine and verify it solves cleanly with dynamic Nord Pool prices
      const plan = engine.computeEmpcPlan(1, { now: now + 60000 });
      assert.equal(plan.ok, true);
      assert.ok(Array.isArray(plan.trajectory) && plan.trajectory.length >= 24);
      assert.ok(plan.trajectory.some((pt) => pt.unitPence === 5));
      assert.ok(plan.trajectory.some((pt) => pt.unitPence === 45));

      // Gas-boiler safety invariant: electricity HA tariff must NEVER shift or re-price gas heating!
      const gasCfg = deepMerge(hpCfg, {
        energy: { heatingSource: "gas_boiler", unitRatePence: 9.5, haTariff: { gasEntityId: "" } },
      });
      engine.config = gasCfg;
      const gasHorizon = engine.buildEmpcHorizonSteps(1, { now: now + 60000, horizonHours: 12 });
      assert.ok(gasHorizon.every((s) => s.unitRatePence === 9.5), "Gas boiler must stay on gas rate, not Nord Pool elec");
      const gasShift = computeGridShift({
        gridData: { supported: true, currentGco2: 40, index: "very low", fetchedAt: now },
        gridCfg: { enabled: true },
        energyTariff: cheapRate,
        heatingSource: "gas_boiler",
        localHour: 14,
        nowMs: now,
        locale: gasCfg.locale,
      });
      assert.equal(gasShift.state, "skipped_gas");
      assert.equal(gasShift.deltaC, 0);

      engine.energy.stop();
      assert.deepEqual(stubHa.subscriptions.get("ha_tariff"), []);
    } finally {
      cleanup();
    }
  });
});

describe("Phase C — Global HA Carbon Sensor (ha_carbon_sensor)", () => {
  it("parses gCO2/kWh & kgCO2/kWh with hourly forecast slots, drives heat-pump grid shift, and skips gas boilers", async () => {
    const now = Math.floor(Date.now() / 3600000) * 3600000;
    const iso = (h) => new Date(now + h * 3600000).toISOString();

    // Parse kgCO2/kWh -> gCO2/kWh + hourly forecast
    const parsedKg = parseHaCarbonEntityState({
      entityId: "sensor.electricity_maps_co2_intensity",
      state: "0.38",
      attributes: {
        unit_of_measurement: "kgCO2eq/kWh",
        zone_name: "Germany",
        forecast: [
          { datetime: iso(0), carbonIntensity: 0.38 },
          { datetime: iso(1), carbonIntensity: 0.25 },
          { datetime: iso(2), carbonIntensity: 0.11 },
          { datetime: iso(3), carbonIntensity: 0.08 },
        ],
      },
      ts: now,
    }, { nowMs: now });
    assert.equal(parsedKg.currentGco2, 380);
    assert.equal(parsedKg.index, "very high");
    assert.equal(parsedKg.regionName, "Germany");
    assert.equal(parsedKg.upcomingSlots.length, 4);
    assert.equal(parsedKg.upcomingSlots[0].toMs - parsedKg.upcomingSlots[0].fromMs, 3600000);
    assert.equal(parseHaCarbonEntityState({ entityId: "sensor.x", state: "unavailable" }), null);

    // GridCarbonService in ha_carbon_sensor mode on Berlin heat-pump home
    const stubHa = new StubHaBridge();
    const cfg = deepMerge(DEFAULT_CONFIG, {
      locale: { currency: "EUR", tempUnit: "C" },
      location: { city: "Berlin", postcode: "10115", latitude: 52.52, longitude: 13.4, timezone: "Europe/Berlin" },
      gridOpt: { enabled: true, provider: "ha_carbon_sensor", haCarbonEntity: "sensor.emaps_de" },
    });
    const grid = new GridCarbonService(() => cfg, { haBridge: stubHa });
    assert.deepEqual(stubHa.subscriptions.get("grid_carbon"), ["sensor.emaps_de"]);

    stubHa.pushEntity("sensor.emaps_de", "65", {
      unit_of_measurement: "gCO2eq/kWh",
      country_code: "DE",
      forecast: [
        { datetime: iso(0), gco2: 65 },
        { datetime: iso(1), gco2: 90 },
        { datetime: iso(2), gco2: 310 },
        { datetime: iso(3), gco2: 340 },
      ],
    }, now);

    const data = await grid.refresh();
    assert.equal(data.supported, true);
    assert.equal(data.provider, "ha_carbon_sensor");
    assert.equal(data.currentGco2, 65);
    assert.equal(data.regionName, "DE");

    // Low-carbon preheat in °F locale
    const preheatF = computeGridShift({
      gridData: data,
      gridCfg: { enabled: true, preheatBoostC: 0.5, lowCarbonThresholdGco2: 140, highCarbonThresholdGco2: 240 },
      heatingSource: "heat_pump",
      localHour: 13,
      nowMs: now,
      locale: { currency: "USD", tempUnit: "F" },
    });
    assert.equal(preheatF.state, "preheat");
    assert.equal(preheatF.deltaC, 0.5);
    assert.match(preheatF.reason, /\+0\.9°F/);

    // High-carbon coast
    const coast = computeGridShift({
      gridData: parsedKg,
      gridCfg: { enabled: true, peakTrimC: 0.5, highCarbonThresholdGco2: 240 },
      heatingSource: "heat_pump",
      localHour: 17,
      nowMs: now,
      locale: { currency: "EUR", tempUnit: "C" },
    });
    assert.equal(coast.state, "coast");
    assert.equal(coast.deltaC, -0.5);

    // Stale > 90m rejected
    const stale = computeGridShift({
      gridData: { ...data, fetchedAt: now - 100 * 60000 },
      gridCfg: { enabled: true },
      heatingSource: "heat_pump",
      localHour: 13,
      nowMs: now,
    });
    assert.equal(stale.state, "stale");
    assert.equal(stale.deltaC, 0);

    // Verify 60m HA carbon slots cover all four 15-min eMPC steps inside each hour (no :30..:59 gap!)
    const { db, cleanup } = makeTempDb();
    try {
      const hpEngineCfg = deepMerge(cfg, {
        energy: { heatingSource: "heat_pump" },
        control: { strategy: "empc_shadow", carbonWeight: 0.5 },
      });
      db.saveConfig(hpEngineCfg);
      const stubWeather = { getData: () => ({ current: { tempC: 5, windKmh: 10 }, upcoming: [] }) };
      const engine = new HeatingAutomationEngine({ db, matter: new StubMatter(), weather: stubWeather, grid });
      engine.haBridge = stubHa;
      grid.attachHaBridge(stubHa);
      const horizon = engine.buildEmpcHorizonSteps(1, { now, horizonHours: 4 });
      // Steps at +0m, +15m, +30m, +45m must all read 65 gCO2 (slot 0), then +60m..+105m read 90 gCO2 (slot 1)
      assert.equal(horizon[0].gridGco2, 65);
      assert.equal(horizon[2].gridGco2, 65);
      assert.equal(horizon[3].gridGco2, 65);
      assert.equal(horizon[4].gridGco2, 90);
      assert.equal(horizon[6].gridGco2, 90);
    } finally {
      cleanup();
    }

    grid.stop();
    assert.deepEqual(stubHa.subscriptions.get("grid_carbon"), []);
  });
});

describe("Phase C — Non-UK Tariff Replay, Advisor Gating, Localized Prose & Notifications", () => {
  it("gates UK Ofgem Price Cap & UK electricity benchmarks strictly to GBP + GB locations", () => {
    const now = Date.now();
    const elecReadings = Array.from({ length: 48 }, (_, i) => ({ ts: now - (48 - i) * 1800000, kwh: 0.5 }));
    const gasReadings = Array.from({ length: 48 }, (_, i) => ({ ts: now - (48 - i) * 1800000, kwh: 1.0 }));

    // 1. Berlin EUR — UK benchmarks disabled
    const trBerlin = computeTariffReplay({
      gasKwh: 48,
      gasReadings,
      elecReadings,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { currencySymbol: "€", unitRatePence: 10.5 }),
      locale: { currency: "EUR", tempUnit: "C" },
      location: { city: "Berlin", postcode: "10115", latitude: 52.52, longitude: 13.40, timezone: "Europe/Berlin" },
    });
    assert.equal(trBerlin.ukBenchmarksApplicable, false);
    assert.equal(trBerlin.currency, "€");
    assert.equal(trBerlin.currencyCode, "EUR");
    assert.equal(trBerlin.gas.available, true);
    assert.equal(trBerlin.gas.priceCapGbp, null);
    assert.equal(trBerlin.gas.diffGbp, null);
    assert.equal(trBerlin.electricity.benchmarks.length, 1);
    assert.equal(trBerlin.electricity.benchmarks[0].id, "current");

    // 2. Belfast GBP (BT1 1AA — Northern Ireland outside Ofgem GB) — UK benchmarks disabled
    const trBelfast = computeTariffReplay({
      gasKwh: 48,
      elecReadings,
      energyCfg: DEFAULT_CONFIG.energy,
      locale: { currency: "GBP", tempUnit: "C" },
      location: { city: "Belfast", postcode: "BT1 1AA", latitude: 54.597, longitude: -5.93, timezone: "Europe/London" },
    });
    assert.equal(trBelfast.ukBenchmarksApplicable, false);
    assert.equal(trBelfast.gas.priceCapGbp, null);

    // 3. London GBP (SW1A 1AA) — full UK benchmarks enabled
    const trLondon = computeTariffReplay({
      gasKwh: 48,
      elecReadings,
      energyCfg: DEFAULT_CONFIG.energy,
      locale: { currency: "GBP", tempUnit: "C" },
      location: { city: "London", postcode: "SW1A 1AA", latitude: 51.501, longitude: -0.141, timezone: "Europe/London" },
    });
    assert.equal(trLondon.ukBenchmarksApplicable, true);
    assert.ok(trLondon.gas.priceCapGbp != null && trLondon.gas.diffGbp != null);
    assert.equal(trLondon.electricity.benchmarks.length, 3);

    // 4. Optimal Settings Advisor suppresses UK tariff_gas / tariff_elec cards outside GB while localizing universal recs
    const advBerlin = computeOptimalSettingsAdvisor({
      config: deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "EUR", tempUnit: "C" },
        location: { city: "Berlin", postcode: "10115", latitude: 52.52, longitude: 13.4, timezone: "Europe/Berlin" },
        energy: { currencySymbol: "€", unitRatePence: 10.5 },
        flatProfile: { boilerFlowTempC: 70 },
      }),
      readings: [],
      tariffReplay: trBerlin,
      thermal: { derivedHtcWPerK: 140, boilerFlowTempC: 70 },
    });
    assert.equal(advBerlin.currency, "€");
    assert.equal(advBerlin.recommendations.some((r) => r.id === "tariff_gas" || r.id === "tariff_elec"), false);

    // 5. Localized backend prose: AirHealth, FlowSim, WhatIf, Overheating, Hydraulic, ScheduleSuggestions
    const usdF = { currency: "USD", tempUnit: "F" };
    const airF = computeAirHealth({ indoorC: 20, humidityPct: 70, outdoorC: 2, outdoorHumidityPct: 50, locale: usdF });
    assert.match(airF.advice, /°F/);
    const flowF = simulateFlowTemperature({ currentFlowC: 65, simFlowC: 42, flatProfile: { floorAreaM2: 120 }, locale: usdF });
    if (flowF.warning) assert.match(flowF.warning, /°F/);
    const ohF = computeOverheatingAdvisor({
      indoorC: 25.5,
      outdoorC: 17.0,
      outdoorDewPointC: 11.0,
      weather: { exposure: { currentDirectWm2: 0, next2hMaxDirectWm2: 0 } },
      locale: usdF,
    });
    assert.match(ohF.advice, /°F/);
    const hydF = computeHydraulicBalance({
      rooms: [
        { nodeId: 1, name: "Living", thermostat: { mode: "heat", temperatureC: 20.5, targetC: 20.5 } },
        { nodeId: 2, name: "Guest", thermostat: { mode: "heat", temperatureC: 17.5, targetC: 20.5 } },
      ],
      riseRatesByNode: new Map([[1, 1.5], [2, 0.0]]),
      locale: usdF,
    });
    assert.match(hydF.rooms[1].note, /°F/);
    const nowMs = Date.now();
    const sugEvents = [1, 2, 3].map((d) => ({
      ts: nowMs - d * 86400000,
      type: "manual",
      message: "Manual target set to 22.0°C",
    }));
    const sugsF = computeScheduleSuggestions({
      events: sugEvents,
      schedules: DEFAULT_CONFIG.schedules,
      timezone: "America/New_York",
      locale: usdF,
    });
    if (sugsF.length > 0) assert.match(sugsF[0].reason, /°F/);

    // What-If Replay in USD + °F
    const fakeReadings = Array.from({ length: 48 }, (_, i) => ({
      ts: nowMs - (48 - i) * 30 * 60000,
      indoor_c: 20.5,
      outdoor_c: 4.0,
      target_c: 21.0,
      heating_inferred: i % 2,
      mode: "heat",
    }));
    const wiF = computeWhatIfReplay({
      readings: fakeReadings,
      config: deepMerge(DEFAULT_CONFIG, { locale: usdF, energy: { currencySymbol: "$" } }),
      deltaTargetC: -1.0,
      flowTempC: 52,
      awaySetbackC: 16,
      locale: usdF,
    });
    assert.equal(wiF.available, true);
    assert.equal(wiF.currency, "$");
    assert.match(wiF.summary, /\$/);
    assert.ok(!wiF.summary.includes("£"));
  });

  it("localizes push notification formatters in USD/°F, EUR/°C, and NOK/°C with zero leaked £", () => {
    const usdFCfg = { locale: { currency: "USD", tempUnit: "F" } };
    const nokCCfg = { locale: { currency: "NOK", tempUnit: "C" } };

    const digestUsd = formatWeeklyDigestNotification({
      energy7d: { estCost: 14.5, estKwh: 120.4, totalSavedGbp: 2.35, condensingSavedGbp: 1.5, automationSavedGbp: 0.85 },
      sum7d: { heatingMinutes: 300, comfortScore: 95 },
      fddReport: { incidents: [{ title: "Minor drift", immediatePush: false }] },
      config: usdFCfg,
    });
    assert.match(digestUsd, /\$14\.50/);
    assert.match(digestUsd, /\$2\.35/);
    assert.ok(!digestUsd.includes("£"));

    const digestNok = formatWeeklyDigestNotification({
      energy7d: { estCost: 245.5, estKwh: 210, totalSavedGbp: 32.0, condensingSavedGbp: 20.0, automationSavedGbp: 12.0 },
      sum7d: { heatingMinutes: 420, comfortScore: 91 },
      config: nokCCfg,
    });
    assert.match(digestNok, /245\.50 kr/);

    const frostF = formatFrostGuardNotification({ roomName: "Hall", temperatureC: 3.5, frostMinC: 5.0, targetC: 8.0, config: usdFCfg });
    assert.match(frostF, /38\.3°F/);
    assert.match(frostF, /41\.0°F/);
    assert.match(frostF, /46\.4°F/);

    const faultF = formatBoilerFaultNotification({ effectiveTempC: 18.0, targetC: 21.0, elapsedMin: 45, riseC: 0.1, config: usdFCfg });
    assert.match(faultF, /64\.4°F/);
    assert.match(faultF, /69\.8°F/);
    assert.match(faultF, /\+0\.18°F/);

    const condF = formatCondensationRiskNotification({
      hygro: { vttMouldIndex: 1.45, tSurfC: 13.5, rhSurfPct: 82, dewPointC: 13.0, advice: "Ventilate." },
      config: usdFCfg,
    });
    assert.match(condF, /56\.3°F/);
    assert.match(condF, /55\.4°F/);

    const winF = formatOpenWindowNotification({ dropC: 2.0, durationMin: 10, pauseMin: 30, config: usdFCfg });
    assert.match(winF, /-3\.60°F/);
  });
});

describe("Phase C — Frontend Modules Localization & Per-Room Step / °F Dial", () => {
  it("supports 0.1/0.5/1.0°C and 1°F dial steps and pointer snapping while outputting SI °C", () => {
    // 0.1°C step
    assert.equal(stepDialTemp(20.0, 1, { stepC: 0.1, tempUnit: "C" }), 20.1);
    assert.equal(stepDialTemp(20.0, -1, { stepC: 0.1, tempUnit: "C" }), 19.9);
    // 1.0°C step (largeStep = 4×step = 4.0°C)
    assert.equal(stepDialTemp(20.0, 1, { stepC: 1.0, tempUnit: "C" }), 21.0);
    assert.equal(stepDialTemp(20.0, 1, { stepC: 1.0, tempUnit: "C", largeStep: true }), 24.0);
    // 1°F step: 20.0°C = 68°F -> +1°F = 69°F = 20.6°C; largeStep +4°F = 72°F = 22.2°C
    assert.equal(stepDialTemp(20.0, 1, { tempUnit: "F" }), 20.6);
    assert.equal(stepDialTemp(20.0, -1, { tempUnit: "F" }), 19.4);
    assert.equal(stepDialTemp(20.0, 1, { tempUnit: "F", largeStep: true }), 22.2);

    // Pointer snapping in °F lands on exact integer °F (converted back to rounded SI °C)
    const rect = { left: 0, top: 0, width: 280, height: 280 };
    const snappedF = pointerToDialTemp({ clientX: 140, clientY: 20, rect, minC: 5, maxC: 30, tempUnit: "F" });
    assert.ok(snappedF >= 17 && snappedF <= 18);
    const dispF = cToDisplay(snappedF, "F");
    assert.ok(Math.abs(dispF - Math.round(dispF)) < 0.15, `Expected integer °F snap, got ${dispF}°F`);

    // Pointer snapping with 1.0°C step
    const snapped1C = pointerToDialTemp({ clientX: 140, clientY: 20, rect, minC: 5, maxC: 30, stepC: 1.0, tempUnit: "C" });
    assert.equal(Number.isInteger(snapped1C), true);
  });

  it("renders chart, predictive timeline, analytics charts, room grid, and status adapters in EUR/NOK/USD & °F", () => {
    const usdF = resolveLocale({ currency: "USD", tempUnit: "F" });
    const eurC = resolveLocale({ currency: "EUR", tempUnit: "C" });
    const nokC = resolveLocale({ currency: "NOK", tempUnit: "C" });

    // 1. chart.mjs in °F
    const now = Date.now();
    const readings = [
      { ts: now - 3600000, indoor_c: 20.0, target_c: 21.0, outdoor_c: 5.0, humidity_pct: 50, heating_inferred: 1 },
      { ts: now, indoor_c: 21.0, target_c: 21.0, outdoor_c: 6.0, humidity_pct: 48, heating_inferred: 0 },
    ];
    const boundsF = computeAxisBounds(readings, { indoor: true, target: true, outdoor: true }, "F");
    assert.ok(boundsF.minY < 42 && boundsF.maxY > 70);
    const cvChart = makeMockCanvas();
    renderTempChartCanvas(cvChart, readings, {
      chartSeries: { indoor: true, target: true, outdoor: true, humidity: true, heating: true },
      tempUnit: "F",
    });
    assert.ok(cvChart._texts.some((t) => /\d+°/.test(t.text)));

    // 2. predictive-timeline.mjs in EUR + °F
    const predSum = summarizePredictiveTimeline(
      { ok: true, projectedCostPence: 210, counterfactualSavingsPence: 45, counterfactualSavingsPct: 12, trajectory: [{ ts: now, targetC: 20, tAirC: 19.5, unitPence: 8.5 }] },
      null,
      "Europe/Berlin",
      eurC
    );
    assert.match(predSum.savingsText, /45c/);
    assert.match(predSum.projectedCostText, /€2\.10/);
    assert.ok(!predSum.savingsText.includes("£"));
    const predSumMajor = summarizePredictiveTimeline(
      { ok: true, projectedCostPence: 410, counterfactualSavingsPence: 145, counterfactualSavingsPct: 22, trajectory: [{ ts: now, targetC: 20, tAirC: 19.5, unitPence: 8.5 }, { ts: now + 900000, targetC: 20, tAirC: 20.0, unitPence: 35.0 }] },
      null,
      "Europe/Berlin",
      eurC
    );
    assert.match(predSumMajor.savingsText, /145c/);
    assert.match(predSumMajor.headline, /€4\.10/);
    assert.match(predSumMajor.headline, /35c peak/);

    const predTip = formatPredictiveTooltip(
      { kind: "future", ts: now, point: { ts: now, tAirC: 20.0, targetC: 21.0, tEnvC: 19.0, u: 0.5, unitPence: 14.5 } },
      { tz: "America/New_York", locale: usdF }
    );
    assert.match(predTip.line1, /68\.0°F/);
    assert.match(predTip.line2, /14\.5¢\/kWh/);
    const cvPred = makeMockCanvas();
    renderPredictiveTimelineCanvas(cvPred, {
      historyReadings: readings,
      trajectory: [{ ts: now + 900000, tAirC: 20.5, targetC: 21.0, uHeat: 0.5, pricePence: 14.5 }],
      nowMs: now,
      tempUnit: "F",
    });
    assert.ok(cvPred._texts.some((t) => t.text.includes("Now")));

    // 3. room-grid.mjs in USD/°F
    const rgHtml = renderRoomGridHtml(
      [{ nodeId: 1, name: "Living", temperatureC: 20.0, targetC: 21.0, stateLabel: "Heating", stateTone: "heating", demandPct: 60 }],
      1,
      usdF
    );
    assert.match(rgHtml, /68\.0°/);
    assert.match(rgHtml, /70°/);

    const advHtml = renderOptimalAdvisorHtml({
      available: true,
      recommendations: [{
        id: "flow_temp",
        category: "efficiency",
        title: "Lower Flow",
        summary: "Test",
        monthlySavingsGbp: 9.5,
        savingsConfidence: "high",
        actionType: "apply_config",
        actionLabel: "Apply",
        fingerprint: "flow_55",
      }],
      alreadyOptimal: [],
      snoozedCount: 0,
    }, nokC);
    assert.match(advHtml, /9\.50 kr\/mo/);
    assert.ok(!advHtml.includes("£"));

    // 4. status-adapter.mjs in USD/°F & EUR/°C
    const mockStatus = {
      config: {
        locale: { currency: "USD", tempUnit: "F" },
        energy: { currencySymbol: "$", heatingSource: "heat_pump" },
        location: { timezone: "America/New_York" },
        bridges: {},
      },
      weather: { current: { tempC: 5.0, condition: "Clear" } },
      energy24h: { estCost: 4.25, estKwh: 18.0, consumptionSource: "estimated" },
      thermal: { estimatedEfficiencyPct: 92, boilerFlowTempC: 55 },
      airHealth: { riskLevel: "low", riskLabel: "Low" },
      ekf: { initialized: true, tAirC: 20.0, tEnvC: 19.0, params: { htcWPerK: 140 }, uncertainty: { htcCi95: 5 } },
      hygrothermal: { mouldIndex: 0.2, riskLevel: "low", tWallSurfaceC: 17.5, wallRhPct: 55, tOperativeC: 19.5 },
      occupancy: { distinctDays: 5 },
      bridges: {
        ha: { enabled: true, connected: true },
        localMeter: { haEnergyEnabled: true, genericMqttMeterEnabled: true, mqttConnected: true },
        boilerBus: {
          enabled: true,
          healthy: true,
          protocol: "ha_heat_source",
          minFlowC: 35,
          maxFlowC: 55,
          liveMetrics: { flowTempC: 45, returnTempC: 39, modulationPct: 50, netKw: 4.2, burnerOn: true, mode: "heating" },
        },
      },
      rooms: [{
        nodeId: 1,
        name: "Living",
        thermostat: { temperatureC: 20.0, targetC: 21.0, setpointStepC: 1.0, heatingInferred: true, piHeatingDemand: 40 },
        decision: { details: { sched: { nextBlock: { targetC: 18.0, start: "22:00", label: "Night" } } } },
      }],
    };
    const ev = extractEverydaySummary(mockStatus, mockStatus.rooms[0]);
    assert.equal(ev.outdoorTempText, "41.0°F");
    assert.equal(ev.cost24hText, "$4.25");
    assert.equal(ev.nextTargetText, "64°");

    const boost = buildAdaptiveBoostPresets(mockStatus, mockStatus.rooms[0]);
    assert.ok(boost.presets.every((p) => p.title.includes("°F")));
    assert.equal(boost.presets[2].primaryLabel, "+2°");
    assert.equal(boost.presets[3].primaryLabel, "72°");

    const lab = extractLabPanelsViewModel(mockStatus, "America/New_York");
    assert.match(lab.ekfTwinTempsText, /68\.0° \/ 66\.2°/);
    assert.match(lab.operativeTempText, /67\.1°F/);
    assert.match(lab.bridgesStatusText, /HA Energy/);
    assert.match(lab.bridgesStatusText, /MQTT Meter/);
    assert.equal(lab.boilerBus.protocolLabel, "HA Heat Source");
    assert.match(lab.boilerBus.flowValText, /113\.0°F/);

    const micro = buildDialMicroSignals(mockStatus, mockStatus.rooms[0]);
    assert.match(micro.burnerChipText, /113\.0°F/);

    // Offline cache preserves config.locale
    const memStore = new Map();
    const fakeStorage = {
      getItem: (k) => memStore.get(k) ?? null,
      setItem: (k, v) => memStore.set(k, String(v)),
    };
    saveCachedStatusSnapshot(fakeStorage, mockStatus, now);
    const restored = loadCachedStatusSnapshot(fakeStorage, now + 60000);
    assert.equal(restored.status.config.locale.currency, "USD");
    assert.equal(restored.status.config.locale.tempUnit, "F");

    // 5. analytics-charts.mjs in EUR/USD/°F + non-UK tariff benchmark HTML
    const tbNonUk = renderTariffBenchmarksHtml({
      ukBenchmarksApplicable: false,
      currency: "€",
      electricity: { available: true, currentGbp: 18.2, benchmarks: [{ id: "current", name: "Nord Pool", periodGbp: 18.2, annualGbp: 949 }] },
      gas: { available: true, days: 7, currentGbp: 12.5, priceCapGbp: null, diffGbp: null },
    }, eurC);
    assert.match(tbNonUk, /€18\.20/);
    assert.match(tbNonUk, /€12\.50/);
    assert.ok(!tbNonUk.includes("Ofgem"));
    assert.ok(!tbNonUk.includes("£"));

    const regHtml = renderRegimeAndSavingsHtml({
      condensingSavedGbp: 1.5,
      automationSavedGbp: 0.75,
      totalSavedGbp: 2.25,
      regimes: { rampKwh: 2, heatupKwh: 4, maintenanceKwh: 3 },
    }, null, eurC);
    assert.match(regHtml, /€1\.50/);
    assert.ok(!regHtml.includes("£"));

    const occHtml = renderOccupancyRibbonHtml(
      { weekdayProb: new Array(96).fill(0.5), weekendProb: new Array(96).fill(0.5), distinctDays: 7 },
      "weekday",
      [{ start: "07:00", targetC: 21.0, label: "Day" }],
      usdF
    );
    assert.match(occHtml, /69\.8°F/);

    const bTip = formatBoilerTooltip({ ts: now, flowC: 55, returnC: 44, exhaustC: 48, modPct: 30, heatingActive: 1 }, "America/New_York", usdF);
    assert.match(bTip.line1, /131\.0°F/);
    const dTip = formatDailyEnergyTooltip({ dateStr: "2026-01-15", totalCostGbp: 4.5, totalGasKwh: 40, spaceKwh: 30, dhwKwh: 10, hobKwh: 0, avgOutdoorC: 5.0, source: "metered" }, { metric: "cost", locale: usdF });
    assert.match(dTip.line1, /\$4\.50/);
    assert.match(dTip.line2, /41\.0°F/);
    const sigTip = formatEnergySignatureTooltip({ dateStr: "2026-01-15", avgOutdoorC: 5.0, spaceKwh: 32, netHeatKwh: 29, effPct: 91 }, usdF);
    assert.match(sigTip.line2, /41\.0°F/);
    const scTip = formatEmpcScorecardTooltip({ ts: now, cumulativeSavingsP: 250, savingsP: 40, shadowComfortRmseC: 0.2 }, null, "America/New_York", usdF);
    assert.match(scTip.line1, /\$2\.50/);
    assert.match(scTip.line2, /0\.36°F/);

    // Exercise canvas renderers in °F / EUR
    const cvB = makeMockCanvas();
    renderBoilerTimelineCanvas(cvB, [
      { ts: now - 1800000, flowC: 55, returnC: 44, modPct: 35, heatingActive: 1 },
      { ts: now, flowC: 56, returnC: 45, modPct: 30, heatingActive: 1 },
    ], { tempUnit: "F" });
    const cvD = makeMockCanvas();
    renderDailyEnergyChartCanvas(cvD, [
      { dateStr: "2026-01-14", totalCostGbp: 3.2, totalGasKwh: 30, spaceKwh: 24, dhwKwh: 6, hobKwh: 0, avgOutdoorC: 4, source: "metered" },
      { dateStr: "2026-01-15", totalCostGbp: 4.1, totalGasKwh: 38, spaceKwh: 30, dhwKwh: 8, hobKwh: 0, avgOutdoorC: 2, source: "metered" },
    ], { metric: "cost", locale: eurC });
    assert.ok(cvD._texts.some((t) => t.text.includes("€")));
    const sigPts = [
      { dateStr: "2026-01-13", avgOutdoorC: 2, spaceKwh: 45, netHeatKwh: 41 },
      { dateStr: "2026-01-14", avgOutdoorC: 6, spaceKwh: 32, netHeatKwh: 29 },
      { dateStr: "2026-01-15", avgOutdoorC: 10, spaceKwh: 18, netHeatKwh: 16 },
    ];
    const cvS = makeMockCanvas();
    renderEnergySignatureCanvas(cvS, { available: true, slopeWPerK: 135, r2: 0.94, balancePointC: 15.5, points: sigPts }, { tempUnit: "F" });
    assert.ok(cvS._texts.some((t) => t.text.includes("°F")));
    const nearestIdx = findNearestSignatureIndex(sigPts, 179, 67, { left: 0, top: 0, width: 480, height: 220 }, { balancePointC: 15.5, tempUnit: "F" });
    assert.equal(nearestIdx, 1);

    const cvSc = makeMockCanvas();
    renderEmpcScorecardCanvas(cvSc, {
      runsCount: 2,
      runs: [
        { ts: now - 3600000, cumulativeSavingsP: 100, savingsP: 100, shadowComfortRmseC: 0.2 },
        { ts: now, cumulativeSavingsP: 250, savingsP: 150, shadowComfortRmseC: 0.18 },
      ],
    }, { locale: eurC });
    assert.ok(cvSc._texts.some((t) => t.text.includes("€")));

    // Exercise buildBoilerBusDisplay with empty/disabled/ebusd/generic_json
    assert.deepEqual(buildBoilerBusDisplay({ enabled: false }), { visible: false });
    assert.equal(buildBoilerBusDisplay({ enabled: true, protocol: "ebusd", healthy: true }).protocolLabel, "eBUSd");
    assert.equal(buildBoilerBusDisplay({ enabled: true, protocol: "generic_json", healthy: true }).protocolLabel, "Generic Bus");

    // Verify bijective integer °F <-> 0.5°C Matter quantization across entire [41°F..86°F] operating band
    for (let f = 41; f <= 86; f++) {
      const c = displayToC(f, "F");
      const halfC = Math.round(c * 2) / 2;
      assert.equal(Math.round(cToDisplay(halfC, "F")), f, `Integer ${f}°F must round-trip cleanly through 0.5°C Matter quantization`);
    }

    // Exercise public/js/units.mjs directly to guarantee frontend branch coverage parity
    assert.equal(frontendUnits.formatCurrency(-12.34, "EUR"), "-€12.34");
    assert.equal(frontendUnits.formatCurrency(12.34, "USD", { signed: true }), "+$12.34");
    assert.equal(frontendUnits.formatMinorRate(19.5, "NOK", { decimals: 1 }), "19.5 øre/kWh");
    assert.equal(frontendUnits.formatMinorRate(50, frontendUnits.resolveLocale({ currency: "CUSTOM", currencySymbol: "zł", minorSymbol: "" })), "zł0.50/kWh");
    assert.equal(frontendUnits.formatTemp(20, { tempUnit: "F" }), "68.0°F");
    assert.equal(frontendUnits.formatDeltaTemp(1.5, { tempUnit: "F" }), "+2.7°F");
    assert.equal(frontendUnits.formatTempRange(18, 21, { tempUnit: "F" }, { decimals: 0 }), "64–70°F");
    assert.equal(frontendUnits.isUkLocale({ locale: { currency: "EUR" }, location: { city: "Paris", latitude: 48.85, longitude: 2.35 } }), false);
    assert.equal(frontendUnits.isUkLocale({ locale: { currency: "GBP" }, location: { postcode: "SW1A 1AA" } }), true);
  });

  it("handles dual HA gas+elec tariffs, standingChargePence override, HA carbon waiting/non-GB auto mode, °F setManualTarget precision, and updateConfig locale sync", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Math.floor(Date.now() / 3600000) * 3600000;
      const cfg = deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "EUR", tempUnit: "C" },
        location: { city: "Amsterdam", postcode: "1012 JS", latitude: 52.37, longitude: 4.9, timezone: "Europe/Amsterdam" },
        energy: {
          heatingSource: "gas_boiler",
          currencySymbol: "€",
          tariffMode: "ha_tariff_sensor",
          haTariff: {
            entityId: "sensor.dutch_elec_spot",
            gasEntityId: "sensor.dutch_gas_ttf",
            unitScale: "auto",
            standingChargePence: 55.0,
          },
        },
        gridOpt: { enabled: true, provider: "auto", haCarbonEntity: "" },
        bridges: {
          ha: { enabled: true, url: "http://192.168.1.20:8123", token: "tok" },
          haEnergy: { enabled: true, gasEntityId: "sensor.p1_gas_m3", gasUnit: "m3", gasM3ToKwh: 9.769 },
        },
      });
      db.saveConfig(cfg);
      const stubHa = new StubHaBridge();
      const stubWeather = { getData: () => ({ current: { tempC: 6, windKmh: 12 }, upcoming: [] }), refresh: () => Promise.resolve() };
      const stubPresence = { getState: () => ({ isHome: true, devices: [] }), poll: () => Promise.resolve() };
      const matterF = new StubMatter({ reportedUnit: "F", setpointStepC: 0.5, temperatureC: 20.0, targetC: 20.0 });
      let engine = null;
      const grid = new GridCarbonService(() => (engine ? engine.config : cfg), { haBridge: stubHa });
      engine = new HeatingAutomationEngine({ db, matter: matterF, weather: stubWeather, presence: stubPresence, grid });
      engine.haBridge = stubHa;
      engine.energy.attachHaBridge(stubHa);
      engine.grid.attachHaBridge(stubHa);

      // Pre-populate HA cache BEFORE refreshTariff() to test cached-state replay for both gas & elec entities
      stubHa.pushEntity("sensor.dutch_elec_spot", "0.22", {
        unit_of_measurement: "EUR/kWh",
        raw_today: [{ start: new Date(now).toISOString(), end: new Date(now + 3600000).toISOString(), value: 0.22 }],
      }, now);
      stubHa.pushEntity("sensor.dutch_gas_ttf", "0.13", {
        unit_of_measurement: "EUR/kWh",
        raw_today: [{ start: new Date(now).toISOString(), end: new Date(now + 3600000).toISOString(), value: 0.13 }],
      }, now);
      await engine.energy.refreshTariff();
      assert.equal(engine.energy.getActiveGasUnitRatePence(new Date(now + 600000)).unitRatePence, 13);
      assert.equal(engine.energy.getActiveElectricityUnitRatePence(new Date(now + 600000)).unitRatePence, 22);

      // Non-GB location in provider="auto" without haCarbonEntity returns supported=false cleanly without network fetch
      const nonGbGrid = await grid.refresh();
      assert.equal(nonGbGrid.supported, false);

      // Strict ha_carbon_sensor with entity configured but no state yet returns supported=true, index="pending"
      engine.updateConfig({ gridOpt: { provider: "ha_carbon_sensor", haCarbonEntity: "sensor.pending_co2" } });
      const waitingGrid = await grid.refresh();
      assert.equal(waitingGrid.supported, true);
      assert.equal(waitingGrid.index, "pending");
      assert.equal(waitingGrid.currentGco2, null);
      assert.deepEqual(stubHa.subscriptions.get("grid_carbon"), ["sensor.pending_co2"]);

      // Strict ha_carbon_sensor with empty entity returns supported=false, index="unconfigured"
      engine.updateConfig({ gridOpt: { provider: "ha_carbon_sensor", haCarbonEntity: "" } });
      const uncfgGrid = await grid.refresh();
      assert.equal(uncfgGrid.supported, false);
      assert.equal(uncfgGrid.index, "unconfigured");

      // setManualTarget preserves 0.1°C precision for °F-reporting thermostats (69°F = 20.6°C NOT rounded to 20.5°C)
      await engine.setManualTarget(20.6, 60, 1);
      assert.equal(engine.getRoomOverrides(1).manualHold.targetC, 20.6);

      // updateConfig syncs energy.currencySymbol when locale.currency changes (EUR -> USD)
      engine.updateConfig({ locale: { currency: "USD", tempUnit: "F" } });
      assert.equal(engine.config.locale.currency, "USD");
      assert.equal(engine.config.locale.tempUnit, "F");
      assert.equal(engine.config.energy.currencySymbol, "$");

      // LocalMeterBridgeService replays cached HA state on start() and engine rejects >45 kW spike
      const t0 = Math.floor((Date.now() - 1800000) / 1800000) * 1800000 + 60000;
      stubHa.pushEntity("sensor.p1_gas_m3", "50.0", { unit_of_measurement: "m³" }, t0);
      engine.localMeter.haBridge = stubHa;
      engine.localMeter.start();
      // +5.0 m³ in 1 minute (~2,930 kW!) must be rejected by spike guard
      stubHa.pushEntity("sensor.p1_gas_m3", "55.0", { unit_of_measurement: "m³" }, t0 + 60000);
      assert.equal(db.getMeterReadingsSince("gas", t0 - 3600000).length, 0);

      engine.localMeter.stop();
      engine.energy.stop();
      grid.stop();
    } finally {
      cleanup();
    }
  });

  it("handles resolveLocale ISO currencyCode collisions, negative-zero temp, and sticky custom symbol clearing", () => {
    // currencyCode takes precedence over ambiguous symbol ("kr" + "NOK" -> NOK øre, NOT SEK öre)
    const nok = resolveLocale({ currency: "kr", currencyCode: "NOK" });
    assert.equal(nok.currency, "NOK");
    assert.equal(nok.symbol, "kr");
    assert.equal(nok.minorSymbol, "øre");
    assert.equal(formatMinorRate(85, nok, { decimals: 0 }), "85 øre/kWh");

    const dkk = resolveLocale({ currency: "kr", currencyCode: "DKK" });
    assert.equal(dkk.currency, "DKK");
    assert.equal(dkk.minorSymbol, "øre");

    // Custom symbol alongside currencyCode: "CUSTOM"
    const pln = resolveLocale({ currency: "zł", currencyCode: "CUSTOM", minorSymbol: "gr" });
    assert.equal(pln.currency, "CUSTOM");
    assert.equal(pln.symbol, "zł");
    assert.equal(pln.minorSymbol, "gr");

    // Explicit locale.currency: "GBP" alongside top-level currency: "GBP" never falls into CUSTOM
    const gbp = resolveLocale({ locale: { currency: "GBP" }, currency: "GBP" });
    assert.equal(gbp.currency, "GBP");
    assert.equal(gbp.symbol, "£");
    assert.equal(gbp.minorSymbol, "p");

    // Negative zero normalization in formatTemp
    assert.equal(formatTemp(-0.01, "C", { decimals: 1 }), "0.0°C");
    assert.equal(formatTemp(-0.001, "C", { decimals: 1 }), "0.0°C");
    assert.equal(frontendUnits.resolveLocale({ currency: "kr", currencyCode: "NOK" }).currency, "NOK");
    assert.equal(frontendUnits.formatTemp(-0.01, "C", { decimals: 1 }), "0.0°C");

    // Switching from CUSTOM (zł) to EUR via updateConfig clears stale custom overrides
    const { db, cleanup } = makeTempDb();
    try {
      db.saveConfig(deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "CUSTOM", currencySymbol: "zł", minorSymbol: "gr", tempUnit: "C" },
        energy: { currencySymbol: "zł" },
      }));
      const stubWeather = { getData: () => ({ current: { tempC: 10 }, upcoming: [] }), refresh: () => Promise.resolve() };
      const stubPresence = { getState: () => ({ isHome: true, devices: [] }), poll: () => Promise.resolve() };
      const engine = new HeatingAutomationEngine({ db, matter: new StubMatter(), weather: stubWeather, presence: stubPresence });
      engine.updateConfig({ locale: { currency: "EUR" } });
      assert.equal(engine.config.locale.currency, "EUR");
      assert.equal(engine.config.locale.currencySymbol, "");
      assert.equal(engine.config.locale.minorSymbol, "");
      assert.equal(engine.config.energy.currencySymbol, "€");
      assert.equal(resolveLocale(engine.config).symbol, "€");
      assert.equal(resolveLocale(engine.config).minorSymbol, "c");
    } finally {
      cleanup();
    }
  });

  it("unlatches signed net-import solar export when clouds pass, rejects power units in kWh converter, and handles HA last_reset + mid-day cumulative meter resets", () => {
    // Reject non-energy / instantaneous power units so misconfigured sensors cannot corrupt kWh DB rows
    assert.equal(convertEnergyValueToKwh(2500, "W"), null);
    assert.equal(convertEnergyValueToKwh(2.5, "kW"), null);
    assert.equal(convertEnergyValueToKwh(21.5, "°C"), null);
    assert.equal(convertEnergyValueToKwh(1, "GJ"), 277.7778);
    assert.equal(validateConfigPatch({ bridges: { haEnergy: { gasUnit: "gj" } } }).bridges.haEnergy.gasUnit, "gj");
    assert.throws(() => validateConfigPatch({ bridges: { haEnergy: "bad" } }), /bridges\.haEnergy/i);
    assert.throws(() => validateConfigPatch({ bridges: { genericMqttMeter: null } }), /bridges\.genericMqttMeter/i);

    // Signed net-import HA power sensor: export -2500W -> clouds pass +400W MUST unlatch latestExportWatts to 0!
    const stubHa = new StubHaBridge();
    const haCfg = {
      bridges: {
        haEnergy: { enabled: true, elecPowerEntityId: "sensor.net_grid_power" },
      },
    };
    const svcHa = new LocalMeterBridgeService({ getConfig: () => haCfg, haBridge: stubHa });
    const haExports = [];
    svcHa.on("solar_export", (e) => haExports.push(e.exportWatts));
    svcHa.start();
    stubHa.pushEntity("sensor.net_grid_power", "-2500", { unit_of_measurement: "W" });
    assert.equal(svcHa.latestExportWatts, 2500);
    stubHa.pushEntity("sensor.net_grid_power", "400", { unit_of_measurement: "W" });
    assert.equal(svcHa.latestExportWatts, 0, "HA signed power sensor must unlatch export to 0 when importing");
    assert.deepEqual(haExports, [2500, 0]);
    svcHa.stop();

    // Signed net-import MQTT power sensor: -1.8 kW -> clouds pass +0.3 kW MUST unlatch to 0!
    const stubMqtt = new StubMqttClient();
    const mqttCfg = {
      bridges: {
        genericMqttMeter: {
          enabled: true,
          elecTopic: "shelly/em/status",
          elecPowerPath: "power_kw",
          elecPowerUnit: "kw",
        },
      },
    };
    const svcMqtt = new LocalMeterBridgeService({ getConfig: () => mqttCfg, mqtt: stubMqtt });
    const mqttExports = [];
    svcMqtt.on("solar_export", (e) => mqttExports.push(e.exportWatts));
    svcMqtt.start();
    stubMqtt.publishLocal("shelly/em/status", { power_kw: -1.8 });
    assert.equal(svcMqtt.latestExportWatts, 1800);
    stubMqtt.publishLocal("shelly/em/status", { power_kw: 0.3 });
    assert.equal(svcMqtt.latestExportWatts, 0, "MQTT signed power sensor must unlatch export to 0 when importing");
    assert.deepEqual(mqttExports, [1800, 0]);
    svcMqtt.stop();

    // evaluateSolarPvDump localizes delta to °F
    const dumpF = evaluateSolarPvDump({
      exportWatts: 2000,
      indoorC: 19.5,
      targetC: 20.0,
      heatingSource: "heat_pump",
      solarCfg: { enabled: true, minExportWatts: 1200, maxBoostC: 1.5, maxIndoorC: 23.0 },
      locale: { tempUnit: "F" },
    });
    assert.equal(dumpF.active, true);
    assert.match(dumpF.reason, /\+1\.8°F/);

    // HA utility_meter last_reset + mid-day cumulative reboot (preserving 1-packet glitch immunity!)
    const { db, cleanup } = makeTempDb();
    try {
      db.saveConfig(deepMerge(DEFAULT_CONFIG, {
        location: { timezone: "Europe/Berlin" },
        bridges: {
          haEnergy: { enabled: true, elecEntityId: "sensor.daily_util_kwh", elecUnit: "auto" },
          genericMqttMeter: { enabled: true, elecTopic: "shelly/em/total", elecUnit: "kwh", elecCounterMode: "cumulative" },
        },
      }));
      const stubWeather = { getData: () => ({ current: { tempC: 8 }, upcoming: [] }), refresh: () => Promise.resolve() };
      const stubPresence = { getState: () => ({ isHome: true, devices: [] }), poll: () => Promise.resolve() };
      const engine = new HeatingAutomationEngine({ db, matter: new StubMatter(), weather: stubWeather, presence: stubPresence });

      // 1) HA utility_meter with last_reset change at midnight: 12.4 -> 0.0 -> 0.35 MUST credit full 0.35 kWh
      const tBeforeMid = Date.parse("2026-01-14T22:55:00Z"); // 23:55 CET
      const tAtMid = Date.parse("2026-01-14T23:02:00Z");     // 00:02 CET
      const tAfterMid = Date.parse("2026-01-14T23:12:00Z");  // 00:12 CET
      const haE = engine.config.bridges.haEnergy;
      engine._ingestLocalMeterReading(parseHaEnergyEntityState({
        entityId: "sensor.daily_util_kwh",
        state: "12.4",
        attributes: { unit_of_measurement: "kWh", state_class: "total_increasing", last_reset: "2026-01-14T00:00:00+01:00" },
        ts: tBeforeMid,
      }, haE, tBeforeMid));
      engine._ingestLocalMeterReading(parseHaEnergyEntityState({
        entityId: "sensor.daily_util_kwh",
        state: "0.0",
        attributes: { unit_of_measurement: "kWh", state_class: "total_increasing", last_reset: "2026-01-15T00:00:00+01:00" },
        ts: tAtMid,
      }, haE, tAtMid));
      engine._ingestLocalMeterReading(parseHaEnergyEntityState({
        entityId: "sensor.daily_util_kwh",
        state: "0.35",
        attributes: { unit_of_measurement: "kWh", state_class: "total_increasing", last_reset: "2026-01-15T00:00:00+01:00" },
        ts: tAfterMid,
      }, haE, tAfterMid));
      const midSlot = Math.floor(tAtMid / 1800000) * 1800000;
      const midRows = db.getMeterReadingsSince("electricity", midSlot);
      assert.equal(midRows.find((r) => r.ts === midSlot)?.kwh, 0.35);

      // 2) Mid-day cumulative MQTT meter: 1-packet glitch is ignored; 2 consecutive monotonic post-reboot readings cleanly rebase
      const tMidday = Date.parse("2026-01-15T13:05:00Z");
      const gm = engine.config.bridges.genericMqttMeter;
      const pushMqtt = (val, ts) => {
        for (const m of parseGenericMqttMeterMessages("shelly/em/total", String(val), gm, ts)) {
          engine._ingestLocalMeterReading(m);
        }
      };
      pushMqtt(1240.5, tMidday);
      pushMqtt(0.2, tMidday + 60000);          // 1-packet glitch -> must NOT rebase
      pushMqtt(1240.7, tMidday + 120000);      // recovers -> credits +0.2 kWh
      const slotMidday = Math.floor(tMidday / 1800000) * 1800000;
      assert.equal(db.getMeterReadingsSince("electricity", slotMidday).find((r) => r.ts === slotMidday)?.kwh, 0.2);

      // Now genuine mid-day reboot to 0.2 -> 0.6 -> 1.1
      pushMqtt(0.2, tMidday + 180000);         // candidate reset
      pushMqtt(0.6, tMidday + 240000);         // confirmed reset -> rebases and credits +0.4 kWh (total 0.6)
      pushMqtt(1.1, tMidday + 300000);         // normal tick -> credits +0.5 kWh (total 1.1)
      assert.equal(db.getMeterReadingsSince("electricity", slotMidday).find((r) => r.ts === slotMidday)?.kwh, 1.1);
    } finally {
      cleanup();
    }
  });

  it("handles Nordic 650 øre spikes, price_in_cents:false, Swiss Rp., DST 25h Nord Pool, Tibber 15m slots, local-midnight bare arrays, stop/start re-attach, SQLite restart hydration, and standingChargePence", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      // 1) Nordic 6.50 NOK/kWh spike = 650 øre/kWh (not capped at 500)
      const now = Date.parse("2026-01-15T12:00:00Z");
      const nordSpike = parseHaTariffEntityState({
        entityId: "sensor.nordpool_no1_nok",
        state: "6.50",
        attributes: {
          unit_of_measurement: "NOK/kWh",
          price_in_cents: false,
          raw_today: [
            { start: "2026-01-15T11:00:00+01:00", end: "2026-01-15T12:00:00+01:00", value: 1.20 },
            { start: "2026-01-15T12:00:00+01:00", end: "2026-01-15T13:00:00+01:00", value: 6.50 },
          ],
        },
      }, { nowMs: Date.parse("2026-01-15T12:30:00+01:00") });
      assert.equal(nordSpike.unitRatePence, 650);

      // 2) price_in_cents: false without unit_of_measurement at 4.20 -> 420 (not 4.2!)
      const picFalse = parseHaTariffEntityState({
        entityId: "sensor.nordpool_se3",
        state: "4.20",
        attributes: { price_in_cents: false },
      }, { nowMs: now });
      assert.equal(picFalse.unitRatePence, 420);

      // 3) Swiss Rp./kWh -> minor unit (×1)
      const swissRp = parseHaTariffEntityState({
        entityId: "sensor.swiss_tariff",
        state: "28.5",
        attributes: { unit_of_measurement: "Rp./kWh" },
      }, { nowMs: now });
      assert.equal(swissRp.unitRatePence, 28.5);

      // 4) DST 25-hour fall-back day in Nord Pool raw_today preserves both 02:00 hours (+02:00 and +01:00)
      const dstSlots = [];
      for (let h = 0; h < 2; h++) {
        dstSlots.push({
          start: `2026-10-25T${String(h).padStart(2, "0")}:00:00+02:00`,
          end: `2026-10-25T${String(h + 1).padStart(2, "0")}:00:00+02:00`,
          value: 0.15,
        });
      }
      // Repeated 02:00 hour (CEST +02:00 then CET +01:00)
      dstSlots.push({ start: "2026-10-25T02:00:00+02:00", end: "2026-10-25T02:00:00+01:00", value: 0.11 });
      dstSlots.push({ start: "2026-10-25T02:00:00+01:00", end: "2026-10-25T03:00:00+01:00", value: 0.09 });
      for (let h = 3; h < 24; h++) {
        const nextH = h + 1;
        dstSlots.push({
          start: `2026-10-25T${String(h).padStart(2, "0")}:00:00+01:00`,
          end: nextH < 24 ? `2026-10-25T${String(nextH).padStart(2, "0")}:00:00+01:00` : "2026-10-26T00:00:00+01:00",
          value: 0.20,
        });
      }
      const dstParsed = parseHaTariffEntityState({
        entityId: "sensor.nordpool_dst",
        state: "0.09",
        attributes: { unit_of_measurement: "EUR/kWh", raw_today: dstSlots },
      }, { nowMs: Date.parse("2026-10-25T02:30:00+01:00") });
      assert.equal(dstParsed.slots.length, 25, "DST fall-back day must preserve all 25 distinct hourly slots");
      assert.equal(dstParsed.unitRatePence, 9);

      // 5) Tibber 15-minute quarterly slots (96 slots/day)
      const qStart = Date.parse("2026-01-15T00:00:00Z");
      const qPrices = Array.from({ length: 96 }, (_, i) => ({
        startsAt: new Date(qStart + i * 15 * 60000).toISOString(),
        total: i < 20 ? 0.10 : 0.35,
      }));
      const qParsed = parseHaTariffEntityState({
        entityId: "sensor.tibber_15m",
        state: "0.10",
        attributes: { unit_of_measurement: "EUR/kWh", prices: qPrices },
      }, { nowMs: qStart + 10 * 60000 });
      assert.equal(qParsed.slots.length, 96);
      assert.equal(qParsed.slots[0].toMs - qParsed.slots[0].fromMs, 15 * 60000);

      // 6) Bare numeric today/tomorrow arrays align to home-timezone local midnight (Australia/Sydney UTC+11 in Jan)
      const sydNow = Date.parse("2026-01-15T15:30:00Z"); // 2026-01-16 02:30 AEDT (+11)
      const sydToday = Array.from({ length: 24 }, (_, i) => (i === 2 ? 0.08 : 0.30));
      const sydParsed = parseHaTariffEntityState({
        entityId: "sensor.syd_bare",
        state: "0.08",
        attributes: { unit_of_measurement: "AUD/kWh", today: sydToday },
      }, { nowMs: sydNow, timezone: "Australia/Sydney" });
      assert.equal(sydParsed.slots[0].fromMs, Date.parse("2026-01-15T13:00:00Z"), "Slot 0 must align to 00:00 AEDT, not 00:00 UTC");
      assert.equal(sydParsed.unitRatePence, 8);

      // 7) EnergyCostService + GridCarbonService stop() -> start() re-attaches HA listener & hydrates persisted tariff_rates across restart
      const cfg = deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "NOK", tempUnit: "C" },
        location: { city: "Oslo", postcode: "0150", latitude: 59.91, longitude: 10.75, timezone: "Europe/Oslo" },
        energy: {
          heatingSource: "heat_pump",
          tariffMode: "ha_tariff_sensor",
          haTariff: { entityId: "sensor.nordpool_no1_nok", unitScale: "auto", standingChargePence: 900 },
        },
        gridOpt: { enabled: true, provider: "auto", haCarbonEntity: "sensor.no1_co2" },
      });
      const stubHa = new StubHaBridge();
      const energySvc = new EnergyCostService(() => cfg, db, { haBridge: stubHa });
      energySvc.stop();
      energySvc.start(); // MUST re-attach HA entity_state listener!
      const baseH = Math.floor(Date.now() / 3600000) * 3600000;
      const futureSlots = Array.from({ length: 12 }, (_, i) => ({
        start: new Date(baseH + i * 3600000).toISOString(),
        end: new Date(baseH + (i + 1) * 3600000).toISOString(),
        value: i < 4 ? 0.80 : 2.60,
      }));
      stubHa.pushEntity("sensor.nordpool_no1_nok", "0.80", {
        unit_of_measurement: "NOK/kWh",
        raw_today: futureSlots,
      }, baseH);
      assert.equal(energySvc.getActiveElectricityUnitRatePence(new Date(baseH + 60000)).unitRatePence, 80);
      energySvc.stop();

      // Fresh EnergyCostService with NO live HA events yet MUST hydrate upcoming slots & p30/p80 from SQLite tariff_rates
      const restartedEnergy = new EnergyCostService(() => cfg, db);
      const hydratedRate = restartedEnergy.getActiveElectricityUnitRatePence(new Date(baseH + 60000));
      assert.equal(hydratedRate.unitRatePence, 80);
      assert.ok(hydratedRate.slots.length >= 12, "Persisted HA slots must hydrate across restarts for eMPC");
      assert.ok(Number.isFinite(hydratedRate.p30Pence) && Number.isFinite(hydratedRate.p80Pence));

      // computeElectricityMeterCost & computeTariffReplay honor haTariff.standingChargePence (900 øre/day = 9.00 kr/day)
      const elecCost = computeElectricityMeterCost({
        readings: [{ ts: baseH + 60000, kwh: 5.0 }],
        energyService: restartedEnergy,
        energyCfg: cfg.energy,
        days: 1,
      });
      assert.equal(elecCost.standingGbp, 9.0);
      const replay = computeTariffReplay({
        elecReadings: [{ ts: baseH + 60000, kwh: 5.0 }],
        elecDays: 1,
        energyCfg: cfg.energy,
        energyService: restartedEnergy,
        locale: cfg.locale,
        location: cfg.location,
      });
      assert.equal(replay.electricity.currentGbp, 13.0); // 5 kWh * 80 øre = 4 kr + 9 kr standing = 13 kr

      // Gas boiler with electricity-only HA tariff keeps gas standingChargePence (31.6), NOT elec haTariff.standingChargePence (900)
      const gasCfg = deepMerge(cfg, { energy: { heatingSource: "gas_boiler", standingChargePence: 31.6 } });
      const gasEnergySvc = new EnergyCostService(() => gasCfg, db);
      const gasSum = gasEnergySvc.computeEnergySummary({
        summary: { heatingMinutes: 60 },
        readings: [],
        thermal: { boilerFlowTempC: 55, estimatedEfficiencyPct: 90 },
        hours: 24,
      });
      assert.equal(gasSum.standingChargeGbp, 0.32);

      // GridCarbonService: stop() -> start() re-attaches HA listener & provider="auto" preserves live HA data when getEntityState is absent
      const gridSvc = new GridCarbonService(() => cfg, { haBridge: stubHa });
      gridSvc.stop();
      gridSvc.start();
      stubHa.pushEntity("sensor.no1_co2", "24", { unit_of_measurement: "gCO2eq/kWh", zone_name: "Norway" }, baseH);
      assert.equal(gridSvc.getData()?.currentGco2, 24);
      // Simulate temporary cache miss on periodic refresh
      stubHa.states.delete("sensor.no1_co2");
      const refreshed = await gridSvc.refresh();
      assert.equal(refreshed.supported, true);
      assert.equal(refreshed.provider, "ha_carbon_sensor");
      assert.equal(refreshed.currentGco2, 24, "Periodic refresh must preserve live HA carbon data in auto mode");
      gridSvc.stop();
    } finally {
      cleanup();
    }
  });

  it("localizes live eMPC/decision/explainability/hygrothermal/FDD prose in USD+°F (zero leaked 'p' or '°C') and shows negative spot prices in predictive tooltips", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        locale: { currency: "USD", tempUnit: "F" },
        location: { city: "Boston", postcode: "02108", latitude: 42.36, longitude: -71.06, timezone: "America/New_York" },
        energy: { heatingSource: "heat_pump", currencySymbol: "$", unitRatePence: 18.0 },
        control: { strategy: "empc_active", empcPreset: "balanced" },
        comfort: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
      });
      db.saveConfig(cfg);
      const now = Date.now();
      const stubMatter = new StubMatter({ reportedUnit: "F", setpointStepC: 0.5, temperatureC: 19.0, targetC: 21.0, humidityPct: 55 });
      const stubWeather = {
        getData: () => ({
          current: { tempC: 0, windKmh: 10, directWm2: 0 },
          exposure: { windHeatLossMultiplier: 1.0, solarGainActive: false, currentDirectWm2: 0 },
          upcoming: Array.from({ length: 24 }, (_, i) => ({ ts: now + i * 3600000, temp_c: 0, wind_kmh: 10 })),
        }),
        refresh: () => Promise.resolve(),
      };
      const stubPresence = { getState: () => ({ isHome: true, devices: [] }), poll: () => Promise.resolve() };
      const engine = new HeatingAutomationEngine({ db, matter: stubMatter, weather: stubWeather, presence: stubPresence });

      // Inject valid eMPC plan so empc_active reasonText renders live
      engine.lastEmpcPlan = {
        ok: true,
        computedAt: now,
        forecastMode: "auto",
        operativeBoostEnabled: true,
        step0OperativeBoostC: 0.5,
        preset: "balanced",
        presetLabel: "Balanced",
        desiredTargetC: 21.0,
        projectedCostPence: 185,
        u0: 0.6,
        solveMs: 12,
      };
      const dec = engine.computeDecision(1, new Date(now), { dryRun: true });
      assert.equal(dec.reasonCode, "empc_active");
      assert.ok(dec.reasonText.includes("°F"), `Expected °F in eMPC reasonText: ${dec.reasonText}`);
      assert.ok(dec.reasonText.includes("¢"), `Expected ¢ in US eMPC reasonText: ${dec.reasonText}`);
      assert.ok(!dec.reasonText.includes("°C"), `Unexpected °C leaked in reasonText: ${dec.reasonText}`);
      assert.ok(!/\d+p\)/.test(dec.reasonText), `Unexpected British pence leaked in reasonText: ${dec.reasonText}`);

      const steps = engine.buildExplainSteps(dec, engine.getRoomConfig(1), { isHome: true });
      const joinedExplain = steps.map((s) => `${s.impact} ${s.detail}`).join(" | ");
      assert.ok(joinedExplain.includes("°F"), `Expected °F in explainSteps: ${joinedExplain}`);
      assert.ok(!joinedExplain.includes("°C"), `Unexpected °C leaked in explainSteps: ${joinedExplain}`);

      // startBoost preserves 0.1°C precision on °F thermostats and localizes boost.label
      await engine.startBoost({ targetC: 21.7, minutes: 30, nodeId: 1 });
      const boostOv = engine.getRoomOverrides(1).boost;
      assert.equal(boostOv.targetC, 21.7);
      assert.ok(boostOv.label.includes("°F") && !boostOv.label.includes("°C"), `Expected °F boost label: ${boostOv.label}`);

      // Hygrothermal advice & operativeAdvisory localized to °F
      const hygroF = evaluateHygrothermalState({
        tAirC: 20.0,
        rhAirPct: 88,
        tEnvC: 11.0,
        tOutC: 0.0,
        vttMouldIndex: 2.4,
        comfortCfg: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
        locale: cfg.locale,
      });
      assert.ok(hygroF.advice.includes("°F") && !hygroF.advice.includes("°C"), `Expected °F hygro advice: ${hygroF.advice}`);
      assert.ok(hygroF.operativeAdvisory.includes("°F") && !hygroF.operativeAdvisory.includes("°C"), `Expected °F operativeAdvisory: ${hygroF.operativeAdvisory}`);

      // FDD passing_trv detail localized to °F
      const fddF = evaluateCusumFdd({
        rooms: [{
          nodeId: 2,
          name: "Bedroom",
          thermostat: { available: true, temperatureC: 22.0, targetC: 18.0, mode: "heat" },
          solarGainActive: false,
          boilerActive: true,
          riseRateCPerHr: 1.0,
        }],
        locale: cfg.locale,
        now,
      });
      const trvInc = fddF.incidents.find((i) => i.kind === "passing_trv");
      assert.ok(trvInc, "Expected passing_trv incident");
      assert.ok(trvInc.detail.includes("°F") && !trvInc.detail.includes("°C"), `Expected °F FDD detail: ${trvInc.detail}`);

      // Predictive timeline tooltip renders negative dynamic spot prices (e.g. -8.5 c/kWh in EUR)
      const negTip = formatPredictiveTooltip(
        { kind: "future", ts: now, point: { tAirC: 20.5, targetC: 21.0, tEnvC: 19.5, u: 0.8, unitPence: -8.5 } },
        { tz: "Europe/Berlin", locale: { currency: "EUR", tempUnit: "C" } }
      );
      assert.ok(negTip.line2.includes("-8.5c/kWh"), `Negative spot price must appear in tooltip: ${negTip.line2}`);
    } finally {
      cleanup();
    }
  });
});
