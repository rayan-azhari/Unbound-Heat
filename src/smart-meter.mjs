import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { simulateModulatingBoiler, resolveBoilerSpecs } from "./energy.mjs";
import { computeWindHeatLossMultiplier } from "./weather.mjs";
import { runRecursiveCalibration } from "./physics-learner.mjs";
import { aggregateBoilerTelemetrySlots, isBoilerSlotCovered } from "./boiler-bus.mjs";
import { resolveLocale } from "./units.mjs";

const LOCAL_REALTIME_METER_SOURCES = ["glow_cad_mqtt", "ha_energy", "generic_mqtt_meter"];

export const GLOWMARKT_BASE_URL = "https://api.glowmarkt.com/api/v0-1";
export const BRIGHT_APPLICATION_ID = "b0f1b774-a586-4f72-9edd-27ead8aa7a8d";
const SLOT_MS = 30 * 60 * 1000;

function formatGlowmarktUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19);
}

function unitMultiplierForBaseUnit(baseUnit) {
  const u = String(baseUnit || "").trim().toLowerCase();
  if (!u || u === "kwh") return 1.0;
  if (u === "wh") return 0.001;
  // Standard UK SMETS gas volume -> kWh (1.02264 volume correction * 39.4 MJ/m³ / 3.6)
  if (u === "m3" || u === "m³" || u === "cubic_meters" || u === "cubic metres") return 11.1868;
  return 1.0;
}

export function extractGlowmarktResources(virtualEntities) {
  const list = Array.isArray(virtualEntities) ? virtualEntities : [];
  const gasCandidates = [];
  const elecCandidates = [];

  for (const ve of list) {
    if (ve?.active === false) continue;
    const resources = Array.isArray(ve?.resources) ? ve.resources : [];
    for (const r of resources) {
      if (r?.active === false) continue;
      const id = String(r?.resourceId || "").trim();
      if (!id) continue;
      const classifier = String(r?.classifier || "").toLowerCase();
      const name = String(r?.name || "").toLowerCase();
      const baseUnit = String(r?.baseUnit || "").toLowerCase();
      const dataSource = String(r?.dataSourceType || "").toLowerCase();

      // Reject monetary cost resources, solar export resources, and pence units
      if (
        classifier.includes("cost") ||
        name.includes("cost") ||
        classifier.includes("export") ||
        name.includes("export") ||
        baseUnit === "pence" ||
        baseUnit === "gbp"
      ) {
        continue;
      }

      const priority = (dataSource === "zigbee" || dataSource === "cad" ? 10 : 0) + (baseUnit === "kwh" || !baseUnit ? 5 : 0);
      const mult = unitMultiplierForBaseUnit(baseUnit);

      if (classifier === "gas.consumption" || (classifier.includes("gas") && classifier.includes("consumption")) || name === "gas consumption") {
        gasCandidates.push({
          id,
          name: r?.name || "Gas consumption",
          unitMultiplier: mult,
          score: priority + (classifier === "gas.consumption" ? 20 : 0),
        });
      }
      if (classifier === "electricity.consumption" || (classifier.includes("elec") && classifier.includes("consumption")) || name === "electricity consumption") {
        elecCandidates.push({
          id,
          name: r?.name || "Electricity consumption",
          unitMultiplier: mult,
          score: priority + (classifier === "electricity.consumption" ? 20 : 0),
        });
      }
    }
  }

  gasCandidates.sort((a, b) => b.score - a.score);
  elecCandidates.sort((a, b) => b.score - a.score);

  const bestGas = gasCandidates[0];
  const bestElec = elecCandidates[0];

  return {
    gasResourceId: bestGas?.id || "",
    elecResourceId: bestElec?.id || "",
    gasName: bestGas?.name || "",
    elecName: bestElec?.name || "",
    gasUnitMultiplier: bestGas?.unitMultiplier ?? 1.0,
    elecUnitMultiplier: bestElec?.unitMultiplier ?? 1.0,
  };
}

export function parseGlowmarktReadings(payload, unitMultiplier = 1.0) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const mult = Number.isFinite(Number(unitMultiplier)) && Number(unitMultiplier) > 0 ? Number(unitMultiplier) : 1.0;
  const parsed = [];
  for (const tuple of rows) {
    if (!Array.isArray(tuple) || tuple.length < 2) continue;
    const rawTs = tuple[0];
    const rawVal = tuple[1];
    // With &nulls=1, missing/unpublished DCC slots return null and are cleanly skipped
    if (rawVal === null || rawVal === undefined) continue;
    const kwh = Number(rawVal) * mult;
    if (!Number.isFinite(kwh) || kwh < 0) continue;

    let ts;
    if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
      ts = rawTs < 1e12 ? rawTs * 1000 : rawTs;
    } else {
      const s = String(rawTs).trim();
      const iso = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s.replace(" ", "T")}Z`;
      ts = Date.parse(iso);
    }
    if (!Number.isFinite(ts)) continue;
    parsed.push({ ts: Math.round(ts), kwh: Number(kwh.toFixed(4)) });
  }
  return parsed;
}

/**
 * Per-fuel trailing zero trimming (never uses electricity watermark to validate gas!).
 * If explicit per-fuel published watermarks from Glowmarkt /last-time are provided, preserves
 * genuine zero-usage days (holidays/summer/solar+battery).
 */
export function trimTrailingUnpublishedSlots(
  gasItems = [],
  elecItems = [],
  { gasLastPublishedTs = null, elecLastPublishedTs = null } = {}
) {
  const maxNonZero = (arr) => {
    let maxTs = null;
    for (const r of arr) {
      if (r && Number(r.kwh) > 0 && Number.isFinite(Number(r.ts))) {
        const ts = Number(r.ts);
        if (maxTs === null || ts > maxTs) maxTs = ts;
      }
    }
    return maxTs;
  };
  const maxGasNz = maxNonZero(gasItems);
  const maxElecNz = maxNonZero(elecItems);
  const gasWatermark = gasLastPublishedTs != null && maxGasNz != null
    ? Math.max(gasLastPublishedTs, maxGasNz)
    : (gasLastPublishedTs ?? maxGasNz);
  const elecWatermark = elecLastPublishedTs != null && maxElecNz != null
    ? Math.max(elecLastPublishedTs, maxElecNz)
    : (elecLastPublishedTs ?? maxElecNz);
  const watermarkTs = Math.max(gasWatermark || 0, elecWatermark || 0) || null;

  return {
    gas: gasWatermark != null ? gasItems.filter((r) => Number(r?.ts) <= gasWatermark) : [],
    electricity: elecWatermark != null ? elecItems.filter((r) => Number(r?.ts) <= elecWatermark) : [],
    gasWatermarkTs: gasWatermark,
    elecWatermarkTs: elecWatermark,
    watermarkTs,
  };
}

export function computeElectricityMeterCost({ readings = [], energyService = null, energyCfg = {}, days = 1 }) {
  const tou = energyCfg?.tou || {};
  const isElectricHeat = energyCfg?.heatingSource === "heat_pump" || energyCfg?.heatingSource === "electric_direct";
  const isFixedMode = !energyCfg?.tariffMode || energyCfg?.tariffMode === "fixed";
  const hasExplicitUnitRate = energyCfg?.unitRatePence != null && energyCfg?.unitRatePence !== "" && Number.isFinite(Number(energyCfg.unitRatePence)) && Number(energyCfg.unitRatePence) > 0;
  const fallbackRatePence = (isElectricHeat && isFixedMode && hasExplicitUnitRate)
    ? Number(energyCfg.unitRatePence)
    : Number(tou.amberRatePence ?? 25.0);
  const haElecStanding =
    energyCfg?.tariffMode === "ha_tariff_sensor" &&
    energyCfg?.haTariff?.entityId &&
    energyCfg?.haTariff?.standingChargePence != null
      ? Number(energyCfg.haTariff.standingChargePence)
      : null;
  const standingPencePerDay = Math.max(0, Number(haElecStanding ?? tou.standingChargePence ?? 36.0));
  const isDynamicMode = ["octopus_agile", "octopus_cosy", "ha_tariff_sensor"].includes(energyCfg?.tariffMode);

  let totalKwh = 0;
  let greenKwh = 0;
  let amberKwh = 0;
  let redKwh = 0;
  let unitCostPence = 0;

  for (const r of readings) {
    const kwh = Number(r?.kwh || 0);
    if (!Number.isFinite(kwh) || kwh <= 0) continue;
    totalKwh += kwh;
    const dt = new Date(r.ts);

    if (isDynamicMode && energyService?.getActiveElectricityUnitRatePence) {
      const dyn = energyService.getActiveElectricityUnitRatePence(dt);
      const rate = Number.isFinite(dyn?.unitRatePence) ? dyn.unitRatePence : fallbackRatePence;
      unitCostPence += kwh * rate;
      if (dyn?.p30Pence != null && rate <= dyn.p30Pence) greenKwh += kwh;
      else if (dyn?.p80Pence != null && rate >= dyn.p80Pence) redKwh += kwh;
      else amberKwh += kwh;
    } else if ((tou.enabled || energyCfg?.tariffMode === "tou_static") && energyService?.getActiveElectricityBand) {
      const bandInfo = energyService.getActiveElectricityBand(dt);
      if (bandInfo) {
        unitCostPence += kwh * bandInfo.ratePence;
        if (bandInfo.band === "green") greenKwh += kwh;
        else if (bandInfo.band === "red") redKwh += kwh;
        else amberKwh += kwh;
      } else {
        unitCostPence += kwh * fallbackRatePence;
        amberKwh += kwh;
      }
    } else {
      unitCostPence += kwh * fallbackRatePence;
      amberKwh += kwh;
    }
  }

  const unitCostGbp = Number((unitCostPence / 100).toFixed(2));
  const standingGbp = Number(days) > 0 ? Number(((standingPencePerDay * Number(days)) / 100).toFixed(2)) : 0;
  const totalGbp = Number((unitCostGbp + standingGbp).toFixed(2));
  const avgRatePence = totalKwh > 0 ? Number((unitCostPence / totalKwh).toFixed(2)) : fallbackRatePence;

  return {
    kwh: Number(totalKwh.toFixed(2)),
    intervals: readings.length,
    unitCostGbp,
    standingGbp,
    totalGbp,
    avgRatePence,
    bands: {
      greenKwh: Number(greenKwh.toFixed(2)),
      amberKwh: Number(amberKwh.toFixed(2)),
      redKwh: Number(redKwh.toFixed(2)),
    },
  };
}

/**
 * Merges secondary room firing state into primary telemetry rows for whole-home gas reconciliation
 * so secondary TRV calls don't masquerade as DHW/showers when the primary room is satisfied.
 */
export function mergeMultiRoomTelemetry(allNodeReadings = [], primaryNodeId = 1) {
  if (!Array.isArray(allNodeReadings) || allNodeReadings.length === 0) return [];
  const primary = [];
  const secondaryHeatBuckets = new Set();
  for (const r of allNodeReadings) {
    const nid = Number(r?.node_id ?? 1);
    if (nid === Number(primaryNodeId)) {
      primary.push(r);
    } else if (r?.heating_inferred) {
      secondaryHeatBuckets.add(Math.floor(r.ts / (2 * 60 * 1000)));
    }
  }
  if (primary.length === 0) return allNodeReadings;
  if (secondaryHeatBuckets.size === 0) return primary;
  return primary.map((r) => {
    const b = Math.floor(r.ts / (2 * 60 * 1000));
    if (!r.heating_inferred && (secondaryHeatBuckets.has(b) || secondaryHeatBuckets.has(b - 1))) {
      const boostedTarget = Number.isFinite(r.indoor_c) ? Math.max(r.target_c ?? r.indoor_c, r.indoor_c + 0.5) : r.target_c;
      return { ...r, heating_inferred: 1, target_c: boostedTarget };
    }
    return r;
  });
}

// Calibrate boiler modulated output (kW) using median of clean 30-min heating intervals
export function calibrateBoilerOutputKw({ gasMeterReadings = [], thermostatReadings = [] }) {
  if (gasMeterReadings.length === 0 || thermostatReadings.length < 10) {
    return { calibratedKw: null, sampleIntervals: 0 };
  }

  // Adaptive gap cap so downsampled arrays never lose elapsed heating time
  const gaps = [];
  for (let i = 1; i < thermostatReadings.length; i++) {
    const g = (thermostatReadings[i].ts - thermostatReadings[i - 1].ts) / 60000;
    if (g > 0 && g <= 60) gaps.push(g);
  }
  gaps.sort((a, b) => a - b);
  const maxGapMs = gaps.length
    ? Math.max(5, Math.min(30, gaps[Math.floor(gaps.length / 2)] * 1.5)) * 60000
    : 5 * 60000;

  const slotHeatMs = new Map();
  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    if (!cur?.heating_inferred) continue;
    const dt = Math.min(cur.ts - prev.ts, maxGapMs);
    if (dt <= 0) continue;
    const slot = Math.floor(cur.ts / SLOT_MS) * SLOT_MS;
    slotHeatMs.set(slot, (slotHeatMs.get(slot) || 0) + dt);
  }

  const impliedKws = [];
  for (const m of gasMeterReadings) {
    const slot = Math.floor(m.ts / SLOT_MS) * SLOT_MS;
    const heatMs = slotHeatMs.get(slot) || 0;
    const heatHours = heatMs / 3600000;
    if (heatHours < 0.25) continue;
    if (m.kwh < 0.4) continue;
    const kw = m.kwh / heatHours;
    if (kw >= 2.5 && kw <= 24.0) {
      impliedKws.push(kw);
    }
  }

  if (impliedKws.length < 3) {
    return { calibratedKw: null, sampleIntervals: impliedKws.length };
  }

  impliedKws.sort((a, b) => a - b);
  const mid = Math.floor(impliedKws.length / 2);
  const medianKw = impliedKws.length % 2 === 0
    ? (impliedKws[mid - 1] + impliedKws[mid]) / 2
    : impliedKws[mid];

  return {
    calibratedKw: Number((Math.round(medianKw * 2) / 2).toFixed(1)),
    rawMedianKw: Number(medianKw.toFixed(2)),
    sampleIntervals: impliedKws.length,
  };
}

// Disaggregate gas meter readings into space heating vs DHW & gas hob/oven using 1-hour anti-aliased windows
export function disaggregateGasUsage({
  gasMeterReadings = [],
  thermostatReadings = [],
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  boilerTelemetryBySlot = null,
}) {
  const specs = resolveBoilerSpecs(energyCfg);
  const slots = new Map();
  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    const dt = Math.min(cur.ts - prev.ts, 10 * 60 * 1000);
    if (dt <= 0) continue;
    const slot = Math.floor(cur.ts / SLOT_MS) * SLOT_MS;
    let entry = slots.get(slot);
    if (!entry) {
      entry = { coveredMs: 0, heatMs: 0 };
      slots.set(slot, entry);
    }
    entry.coveredMs += dt;
    if (cur?.heating_inferred) entry.heatMs += dt;
  }

  const cal = calibrateBoilerOutputKw({ gasMeterReadings, thermostatReadings });
  const medianKw = cal.rawMedianKw ?? cal.calibratedKw ?? null;
  const sim = simulateModulatingBoiler({
    readings: thermostatReadings,
    flatProfile,
    energyCfg,
    thermal,
  });

  let totalGasKwh = 0;
  let spaceHeatingKwh = 0;
  let dhwKwh = 0;
  let unclassifiedKwh = 0;
  let coveredSlots = 0;

  // Group covered slots into 1-hour anti-aliased windows so TPI/SMETS2 half-hour boundary jitter doesn't fake DHW
  const hoursMap = new Map();
  for (const m of gasMeterReadings) {
    const kwh = Number(m?.kwh || 0);
    if (!Number.isFinite(kwh) || kwh < 0) continue;
    totalGasKwh += kwh;
    const slot = Math.floor(m.ts / SLOT_MS) * SLOT_MS;

    // Direct Boiler Bus ground-truth CH vs DHW split when >= 20m covered in this slot
    const bt = boilerTelemetryBySlot?.get?.(slot);
    if (bt && Number(bt.coveredMs || 0) >= 20 * 60 * 1000 && (bt.chKwhEst != null || bt.dhwKwhEst != null || bt.heatFrac != null || bt.dhwFrac != null)) {
      coveredSlots++;
      const chEst = Math.max(0, Number(bt.chKwhEst ?? 0));
      const dhwEst = Math.max(0, Number(bt.dhwKwhEst ?? 0));
      const hActive = Math.max(0, Number(bt.hActive ?? bt.heatFrac ?? 0));
      const dActive = Math.max(0, Number(bt.dActive ?? bt.dhwFrac ?? 0));
      const boilerCapKwh = chEst + dhwEst;
      const anyFiring = boilerCapKwh > 0.005 || hActive > 0 || dActive > 0;
      if (!anyFiring) {
        dhwKwh += kwh;
      } else {
        let boilerFuelKwh = kwh;
        let hobExcess = 0;
        if (specs.hasGasHobOrOven && boilerCapKwh > 0.005 && kwh > boilerCapKwh * 1.25) {
          hobExcess = Math.max(0, kwh - boilerCapKwh * 1.15);
          boilerFuelKwh = Math.max(0, kwh - hobExcess);
        }
        const chShare = boilerCapKwh > 0.005
          ? chEst / boilerCapKwh
          : (hActive + dActive > 0 ? hActive / (hActive + dActive) : 0);
        spaceHeatingKwh += boilerFuelKwh * chShare;
        dhwKwh += boilerFuelKwh * (1 - chShare) + hobExcess;
      }
      continue;
    }

    const info = slots.get(slot);
    if (!info || info.coveredMs < 5 * 60 * 1000) {
      unclassifiedKwh += kwh;
      continue;
    }
    coveredSlots++;
    const slotDuty = info.coveredMs > 0 ? info.heatMs / info.coveredMs : 0;
    let slotExpectedSpace = 0;
    if (sim.available) {
      const coverageScale = info.coveredMs < SLOT_MS * 0.85
        ? Math.min(2.5, SLOT_MS / Math.max(5 * 60 * 1000, info.coveredMs))
        : 1.0;
      slotExpectedSpace = (sim.estBySlot.get(slot) || 0) * coverageScale;
    }
    // Pure idle 30-min slot (no heating demand & no simulated space load) is directly DHW / hob;
    // do not merge it into an adjacent active heating half-hour within the same clock hour.
    if (slotDuty < 0.08 && slotExpectedSpace < 0.06) {
      dhwKwh += kwh;
      continue;
    }
    const hrKey = Math.floor(slot / 3600000) * 3600000;
    let h = hoursMap.get(hrKey);
    if (!h) {
      h = { kwh: 0, expectedSpace: 0, heatMs: 0, coveredMs: 0 };
      hoursMap.set(hrKey, h);
    }
    h.kwh += kwh;
    h.heatMs += info.heatMs;
    h.coveredMs += info.coveredMs;
    h.expectedSpace += slotExpectedSpace;
  }

  for (const h of hoursMap.values()) {
    const duty = h.coveredMs > 0 ? h.heatMs / h.coveredMs : 0;
    if (sim.available) {
      if (h.expectedSpace < 0.12 && duty < 0.1) {
        dhwKwh += h.kwh;
      } else {
        const refSpace = Math.max(
          h.expectedSpace,
          medianKw != null ? (h.heatMs / 3600000) * medianKw : 0
        );
        if (refSpace > 0 && h.kwh > refSpace * 1.25 + 0.35) {
          spaceHeatingKwh += refSpace;
          dhwKwh += Math.max(0, h.kwh - refSpace);
        } else {
          spaceHeatingKwh += h.kwh;
        }
      }
    } else if (duty < 0.1) {
      dhwKwh += h.kwh;
    } else if (medianKw != null) {
      const expectedSpace = (h.heatMs / 3600000) * medianKw;
      if (h.kwh > expectedSpace * 1.8 + 0.5) {
        spaceHeatingKwh += expectedSpace;
        dhwKwh += h.kwh - expectedSpace;
      } else {
        spaceHeatingKwh += h.kwh;
      }
    } else {
      spaceHeatingKwh += h.kwh;
    }
  }

  const dhwPct = totalGasKwh > 0 ? Number(((dhwKwh / totalGasKwh) * 100).toFixed(1)) : 0;
  const coveredDays = Math.max(0.25, (coveredSlots * 30) / 1440);
  const dhwDailyAvgKwh = coveredSlots > 0 ? Number((dhwKwh / coveredDays).toFixed(2)) : 0;

  return {
    totalGasKwh: Number(totalGasKwh.toFixed(2)),
    spaceHeatingKwh: Number(spaceHeatingKwh.toFixed(2)),
    dhwKwh: Number(dhwKwh.toFixed(2)),
    unclassifiedKwh: Number(unclassifiedKwh.toFixed(2)),
    dhwPct,
    dhwDailyAvgKwh,
    coveredSlots,
    includesGasHob: specs.hasGasHobOrOven,
  };
}

// Compute empirical Home Heat Transfer Coefficient (HTC, W/K) strictly over overlapping metered slots
export function computeEmpiricalHTC({
  gasMeterReadings = [],
  thermostatReadings = [],
  boilerEfficiencyPct = 91,
  disaggregation = null,
  flatProfile = {},
  energyCfg = {},
  thermal = null,
}) {
  if (gasMeterReadings.length < 24 || thermostatReadings.length < 30) {
    return { htcWPerK: null, avgDeltaTC: null, hoursAnalysed: 0 };
  }

  const gasSlotSet = new Set(gasMeterReadings.map((r) => Math.floor(r.ts / SLOT_MS) * SLOT_MS));
  const totalGasKwh = gasMeterReadings.reduce((acc, r) => acc + (Number(r.kwh) || 0), 0);
  const spanHours = (gasMeterReadings.length * 30) / 60;
  if (spanHours < 12 || totalGasKwh <= 1.0) {
    return { htcWPerK: null, avgDeltaTC: null, hoursAnalysed: Number(spanHours.toFixed(1)) };
  }

  let degreeHours = 0;
  let windDegreeHours = 0;
  let coveredHours = 0;
  for (let i = 1; i < thermostatReadings.length; i++) {
    const prev = thermostatReadings[i - 1];
    const cur = thermostatReadings[i];
    const slotKey = Math.floor(cur.ts / SLOT_MS) * SLOT_MS;
    if (!gasSlotSet.has(slotKey)) continue;
    if (cur.indoor_c == null || cur.outdoor_c == null) continue;
    const dtHours = Math.min(cur.ts - prev.ts, 10 * 60 * 1000) / 3600000;
    if (dtHours <= 0) continue;
    const dT = cur.indoor_c - cur.outdoor_c;
    if (dT <= 0) continue;
    const wMult = Number.isFinite(cur.wind_kmh)
      ? computeWindHeatLossMultiplier(cur.wind_kmh, cur.wind_dir ?? null, flatProfile).windHeatLossMultiplier
      : 1.08;
    degreeHours += dT * dtHours;
    windDegreeHours += dT * wMult * dtHours;
    coveredHours += dtHours;
  }

  if (coveredHours < 10 || degreeHours <= 0) {
    return { htcWPerK: null, avgDeltaTC: null, hoursAnalysed: Number(coveredHours.toFixed(1)) };
  }

  const avgDeltaTC = degreeHours / coveredHours;
  if (avgDeltaTC < 4.0) {
    return { htcWPerK: null, avgDeltaTC: Number(avgDeltaTC.toFixed(1)), hoursAnalysed: Number(coveredHours.toFixed(1)) };
  }

  const disagg = disaggregation || disaggregateGasUsage({
    gasMeterReadings,
    thermostatReadings,
    flatProfile,
    energyCfg,
    thermal,
  });
  let spaceHeatGasKwh;
  if (disagg.coveredSlots >= 16 && disagg.spaceHeatingKwh > 0.5) {
    spaceHeatGasKwh = disagg.spaceHeatingKwh;
  } else {
    const coverageRatio = Math.min(1, coveredHours / spanHours);
    const dhwAllowanceKwh = 2.2 * (coveredHours / 24);
    spaceHeatGasKwh = Math.max(0.5, totalGasKwh * coverageRatio - dhwAllowanceKwh);
  }
  const eff = Math.max(0.75, Math.min(0.98, Number(boilerEfficiencyPct || 91) / 100));
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? 60));
  const maxAllowedHtc = Math.max(600, Math.round(areaM2 * 4.5));
  // Include baseline metabolic/appliance internal gains (~3.0 W/m², capped 120–320W) so mild-weather HTC is not understated
  const internalGainW = Math.min(320, Math.max(120, areaM2 * 3.0));
  const deliveredHeatWh = spaceHeatGasKwh * eff * 1000 + internalGainW * coveredHours;
  const rawHtc = deliveredHeatWh / degreeHours;

  if (!Number.isFinite(rawHtc) || rawHtc < 20 || rawHtc > maxAllowedHtc) {
    return { htcWPerK: null, avgDeltaTC: Number(avgDeltaTC.toFixed(1)), hoursAnalysed: Number(coveredHours.toFixed(1)) };
  }

  const rawCalmHtc = deliveredHeatWh / Math.max(degreeHours, windDegreeHours);
  return {
    htcWPerK: Math.round(rawHtc),
    calmHtcWPerK: Math.max(20, Math.round(rawCalmHtc)),
    avgDeltaTC: Number(avgDeltaTC.toFixed(1)),
    hoursAnalysed: Number(coveredHours.toFixed(1)),
  };
}

/**
 * Resolve per-fuel published timestamp bounds so stale provider `/first-time`
 * (e.g. account/tariff creation dates before SMETS2 enrolment) cannot leak
 * pre-enrolment zero slots into summaries, billing, physics, EKF, or FDD.
 * Genuine 0.0 kWh slots AFTER the database-wide first non-zero reading are kept.
 */
export function resolveFuelWatermarkBounds(db, sm = {}, fuel = "gas") {
  const isGas = fuel === "gas";
  const cfgFirst = isGas ? sm?.gasFirstPublishedTs : sm?.elecFirstPublishedTs;
  const cfgLast = isGas ? sm?.gasLastPublishedTs : sm?.elecLastPublishedTs;
  const dbFirstNonZero = db?.getFirstNonZeroMeterTs?.(fuel) ?? null;
  const dbLastNonZero = db?.getLatestNonZeroMeterTs?.(fuel) ?? null;
  let latestLocalTs = null;
  let firstLocalTs = null;
  for (const src of LOCAL_REALTIME_METER_SOURCES) {
    const lTs = db?.getLatestMeterTsBySource?.(fuel, src) ?? null;
    const fTs = db?.getFirstMeterTsBySource?.(fuel, src) ?? null;
    if (lTs != null && Number.isFinite(Number(lTs))) {
      latestLocalTs = latestLocalTs != null ? Math.max(latestLocalTs, Number(lTs)) : Number(lTs);
    }
    if (fTs != null && Number.isFinite(Number(fTs))) {
      firstLocalTs = firstLocalTs != null ? Math.min(firstLocalTs, Number(fTs)) : Number(fTs);
    }
  }

  let firstPub = null;
  if (dbFirstNonZero != null && cfgFirst != null) {
    firstPub = Math.max(Number(cfgFirst), Number(dbFirstNonZero));
  } else if (dbFirstNonZero != null) {
    firstPub = Number(dbFirstNonZero);
  } else if (cfgFirst != null) {
    firstPub = Number(cfgFirst);
  }
  if (firstLocalTs != null) {
    firstPub = firstPub != null ? Math.min(firstPub, firstLocalTs) : firstLocalTs;
  }

  const lastCandidates = [cfgLast, dbLastNonZero, latestLocalTs]
    .filter((v) => v != null && Number.isFinite(Number(v)) && Number(v) > 0)
    .map(Number);
  const lastPub = lastCandidates.length > 0 ? Math.max(...lastCandidates) : null;
  const hasAnyNonZero = dbFirstNonZero != null || latestLocalTs != null;
  return { firstPub, lastPub, hasAnyNonZero };
}

export function filterPublishedMeterRows(rows, { firstPub = null, lastPub = null, hasAnyNonZero = true } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.filter((r) => {
    if (!hasAnyNonZero || lastPub == null) return Number(r.kwh) > 0;
    if (r.ts > lastPub) return false;
    if (firstPub != null && r.ts < firstPub) return false;
    return true;
  });
}

/**
 * Compute routine Glowmarkt sync lookback (3..7 days) that automatically widens
 * to heal DCC publishing lags and internal missing-slot gaps within the last 7 days.
 * Still fits inside a single 7-day Glowmarkt API chunk (zero extra HTTP requests).
 */
export function computeRoutineLookbackDays({
  db,
  sm = {},
  gasId = "",
  elecId = "",
  alignedEndMs,
  explicitDays = null,
} = {}) {
  if (explicitDays != null) return explicitDays;
  const existing = db?.getMeterSummary?.(0);
  if (!existing || (existing.gasIntervals === 0 && existing.elecIntervals === 0)) {
    return 7;
  }

  const DAY_MS = 86400 * 1000;
  const since7d = alignedEndMs - 7 * DAY_MS;
  const fuels = [];
  if (gasId) fuels.push("gas");
  if (elecId) fuels.push("electricity");
  if (fuels.length === 0) fuels.push("gas", "electricity");

  let maxLagDays = 0;
  let maxGapDays = 0;

  for (const fuel of fuels) {
    const dbLatestTs = db?.getLatestNonZeroMeterTs?.(fuel) ?? db?.getLatestMeterTs?.(fuel) ?? null;
    if (dbLatestTs != null && dbLatestTs < alignedEndMs) {
      const lagDays = Math.ceil((alignedEndMs - dbLatestTs) / DAY_MS);
      if (lagDays > maxLagDays) maxLagDays = lagDays;
    }

    const bounds = resolveFuelWatermarkBounds(db, sm, fuel);
    const rawRows = db?.getMeterReadingsSince?.(fuel, since7d) || [];
    const rows = filterPublishedMeterRows(rawRows, bounds);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].ts - rows[i - 1].ts > SLOT_MS) {
        const earliestGapTs = rows[i - 1].ts + SLOT_MS;
        const gapDays = Math.ceil(Math.max(0, alignedEndMs - earliestGapTs) / DAY_MS) + 1;
        if (gapDays > maxGapDays) maxGapDays = gapDays;
        break;
      }
    }
  }

  return Math.min(7, Math.max(3, maxLagDays + 1, maxGapDays));
}

export class SmartMeterService extends EventEmitter {
  constructor({ getConfig, saveConfig, db, energyService, fetchImpl = fetch }) {
    super();
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.db = db;
    this.energyService = energyService;
    this.fetchImpl = fetchImpl;
    this.timer = null;
    this.token = null;
    this.tokenExpMs = 0;
    this.tokenCredHash = null;
    this.lastCatchupByRes = new Map();
    this.lastSyncAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
    this.consecutiveFailures = 0;
    this.syncPromise = null;
    this.activeSyncDays = 0;
    this.pendingBackfillDays = null;
  }

  _scheduleNextPoll() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const cfg = this.getConfig().smartMeter || {};
    const mins = Math.max(5, Math.min(360, Number(cfg.pollIntervalMinutes ?? 30)));
    this.timer = setTimeout(() => {
      const latest = this.getConfig().smartMeter || {};
      if (latest.enabled && latest.username && latest.password) {
        this.syncNow().catch(() => {});
      }
      this._scheduleNextPoll();
    }, mins * 60 * 1000);
    this.timer.unref?.();
  }

  start() {
    const cfg = this.getConfig().smartMeter || {};
    if (cfg.enabled && cfg.username && cfg.password) {
      this.syncNow().catch(() => {});
    }
    this._scheduleNextPoll();
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  invalidateToken() {
    this.token = null;
    this.tokenExpMs = 0;
    this.tokenCredHash = null;
  }

  _credHash(username, password) {
    return crypto.createHash("sha256").update(`${username || ""}\0${password || ""}`).digest("hex");
  }

  async authenticate(username, password) {
    const res = await this.fetchImpl(`${GLOWMARKT_BASE_URL}/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        applicationId: BRIGHT_APPLICATION_ID,
      },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(15000),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.valid === false || !data?.token) {
      throw new Error(data?.error || data?.message || `Glowmarkt auth failed (HTTP ${res.status})`);
    }
    this.token = String(data.token);
    this.tokenCredHash = this._credHash(username, password);
    const expSec = Number(data.exp);
    this.tokenExpMs = Number.isFinite(expSec) && expSec > 0
      ? (expSec < 1e12 ? expSec * 1000 : expSec) - 60000
      : Date.now() + 20 * 60 * 1000;
    return this.token;
  }

  async getValidToken(cfg) {
    const hash = this._credHash(cfg.username, cfg.password);
    if (this.token && this.tokenCredHash === hash && Date.now() < this.tokenExpMs) {
      return this.token;
    }
    return this.authenticate(cfg.username, cfg.password);
  }

  async glowGet(endpointPath, cfg, attempt = 0, { timeoutMs = 15000 } = {}) {
    const token = await this.getValidToken(cfg);
    // Label errors by endpoint kind only (never log resource IDs, tokens, or credentials)
    const label = String(endpointPath).split("?")[0].replace(/\/resource\/[^/]+/, "/resource/:id");
    let res;
    try {
      res = await this.fetchImpl(`${GLOWMARKT_BASE_URL}${endpointPath}`, {
        headers: {
          "Content-Type": "application/json",
          applicationId: BRIGHT_APPLICATION_ID,
          token,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // Retry transient network errors and timeouts (Glowmarkt is occasionally slow) with backoff
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        return this.glowGet(endpointPath, cfg, attempt + 1, { timeoutMs });
      }
      const wrapped = new Error(`Glowmarkt ${label} unreachable after ${attempt + 1} attempts: ${err.message}`);
      wrapped.transient = true;
      throw wrapped;
    }
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      this.invalidateToken();
      return this.glowGet(endpointPath, cfg, 1, { timeoutMs });
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      const retryAfterSec = Number(res.headers?.get?.("retry-after"));
      const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(10000, retryAfterSec * 1000)
        : 1000 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delayMs));
      return this.glowGet(endpointPath, cfg, attempt + 1, { timeoutMs });
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = json?.error || json?.message || "request failed";
      const err = new Error(`Glowmarkt ${label} HTTP ${res.status}: ${detail}`);
      err.status = res.status;
      err.transient = res.status === 429 || res.status >= 500;
      throw err;
    }
    return json;
  }

  async _fetchResourceTimestamp(resourceId, edge, sm) {
    try {
      const json = await this.glowGet(`/resource/${encodeURIComponent(resourceId)}/${edge}`, sm);
      const raw = json?.data?.[edge === "first-time" ? "firstTs" : "lastTs"] ?? json?.data?.[0]?.[0];
      if (raw == null) return null;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
    } catch {
      return null;
    }
  }

  async _triggerCatchup(resourceId, sm, nowMs) {
    const last = this.lastCatchupByRes.get(resourceId) || 0;
    if (nowMs - last < 30 * 60 * 1000) return;
    this.lastCatchupByRes.set(resourceId, nowMs);
    try {
      await this.glowGet(`/resource/${encodeURIComponent(resourceId)}/catchup`, sm);
    } catch {}
  }

  async syncNow({ days = null } = {}) {
    if (this.syncPromise) {
      // Honor a larger explicit backfill request instead of silently dropping it
      if (days != null && days > (this.activeSyncDays || 0)) {
        this.pendingBackfillDays = Math.max(this.pendingBackfillDays || 0, Number(days));
      }
      return this.syncPromise;
    }
    this.activeSyncDays = days || 2;
    this.syncPromise = this._runSync({ days }).finally(() => {
      this.syncPromise = null;
      this.activeSyncDays = 0;
      if (this.pendingBackfillDays != null) {
        const queuedDays = this.pendingBackfillDays;
        this.pendingBackfillDays = null;
        this.syncNow({ days: queuedDays }).catch(() => {});
      }
    });
    return this.syncPromise;
  }

  async _runSync({ days = null } = {}) {
    const fullCfg = this.getConfig();
    const sm = fullCfg.smartMeter || {};
    if (!sm.username || !sm.password) {
      this.lastError = "Enter your Hildebrand Bright email and password first";
      return { ok: false, error: this.lastError };
    }

    try {
      let gasId = String(sm.gasResourceId || "").trim();
      let elecId = String(sm.elecResourceId || "").trim();
      let gasMult = Number(sm.gasUnitMultiplier || 1.0);
      let elecMult = Number(sm.elecUnitMultiplier || 1.0);
      const nowMs = Date.now();

      // Only query /virtualentity if neither resource is discovered yet, or discovery hasn't run recently
      const needsDiscovery = (!gasId && !elecId) || ((!gasId || !elecId) && !sm.resourcesDiscoveredAt);
      if (needsDiscovery) {
        const ves = await this.glowGet("/virtualentity", sm);
        const found = extractGlowmarktResources(ves);
        const patch = { resourcesDiscoveredAt: nowMs };
        if (!gasId && found.gasResourceId) { gasId = found.gasResourceId; patch.gasResourceId = gasId; }
        if (!elecId && found.elecResourceId) { elecId = found.elecResourceId; patch.elecResourceId = elecId; }
        if (found.gasResourceId) { gasMult = found.gasUnitMultiplier; patch.gasUnitMultiplier = gasMult; }
        if (found.elecResourceId) { elecMult = found.elecUnitMultiplier; patch.elecUnitMultiplier = elecMult; }
        if (typeof this.saveConfig === "function") {
          this.saveConfig({ smartMeter: patch });
        }
      }

      if (!gasId && !elecId) {
        this.lastError = "Bright account verified, but no gas or electricity smart-meter resources found yet (DCC verification may still be pending)";
        this.emit("update");
        return { ok: false, error: this.lastError, gasResourceId: "", elecResourceId: "" };
      }

      // Best-effort /catchup & per-fuel published watermarks (independent per fuel!)
      let gasLastPub = sm.gasLastPublishedTs ?? null;
      let gasFirstPub = sm.gasFirstPublishedTs ?? null;
      let elecLastPub = sm.elecLastPublishedTs ?? null;
      let elecFirstPub = sm.elecFirstPublishedTs ?? null;

      if (gasId) {
        await this._triggerCatchup(gasId, sm, nowMs);
        const [fTs, lTs] = await Promise.all([
          this._fetchResourceTimestamp(gasId, "first-time", sm),
          this._fetchResourceTimestamp(gasId, "last-time", sm),
        ]);
        if (fTs != null) gasFirstPub = fTs;
        if (lTs != null) gasLastPub = lTs;
      }
      if (elecId) {
        await this._triggerCatchup(elecId, sm, nowMs);
        const [fTs, lTs] = await Promise.all([
          this._fetchResourceTimestamp(elecId, "first-time", sm),
          this._fetchResourceTimestamp(elecId, "last-time", sm),
        ]);
        if (fTs != null) elecFirstPub = fTs;
        if (lTs != null) elecLastPub = lTs;
      }

      // Align 7-day chunks strictly to UTC half-hour boundaries (:00:00 / :29:59) so chunk edges never clip/overwrite buckets
      const alignedEndMs = Math.floor(nowMs / SLOT_MS) * SLOT_MS;
      const lookbackDays = computeRoutineLookbackDays({
        db: this.db,
        sm: {
          ...sm,
          gasFirstPublishedTs: gasFirstPub,
          gasLastPublishedTs: gasLastPub,
          elecFirstPublishedTs: elecFirstPub,
          elecLastPublishedTs: elecLastPub,
        },
        gasId,
        elecId,
        alignedEndMs,
        explicitDays: days,
      });
      const alignedStartMs = alignedEndMs - lookbackDays * 86400 * 1000;
      const CHUNK_MS = 7 * 86400 * 1000;

      const windows = [];
      for (let wStart = alignedStartMs; wStart < alignedEndMs; wStart += CHUNK_MS) {
        const wEnd = Math.min(alignedEndMs, wStart + CHUNK_MS) - 1000;
        if (wEnd > wStart) windows.push({ fromMs: wStart, toMs: wEnd });
      }

      let totalGasCount = 0;
      let totalElecCount = 0;

      // Upsert per chunk so partial backfills survive transient API failures
      for (const win of windows) {
        const fromStr = formatGlowmarktUtc(win.fromMs);
        const toStr = formatGlowmarktUtc(win.toMs);
        const qs = `from=${encodeURIComponent(fromStr)}&to=${encodeURIComponent(toStr)}&period=PT30M&offset=0&function=sum&nulls=1`;
        let chunkGas = [];
        let chunkElec = [];
        if (gasId) {
          const gasJson = await this.glowGet(`/resource/${encodeURIComponent(gasId)}/readings?${qs}`, sm, 0, { timeoutMs: 30000 });
          chunkGas = parseGlowmarktReadings(gasJson, gasMult);
        }
        if (elecId) {
          const elecJson = await this.glowGet(`/resource/${encodeURIComponent(elecId)}/readings?${qs}`, sm, 0, { timeoutMs: 30000 });
          chunkElec = parseGlowmarktReadings(elecJson, elecMult);
        }
        const trimmed = trimTrailingUnpublishedSlots(chunkGas, chunkElec, {
          gasLastPublishedTs: gasLastPub,
          elecLastPublishedTs: elecLastPub,
        });
        if (gasId && trimmed.gas.length > 0) {
          totalGasCount += this.db.upsertMeterReadings("gas", trimmed.gas, "glowmarkt");
          const maxG = trimmed.gas[trimmed.gas.length - 1].ts;
          if (gasLastPub == null || maxG > gasLastPub) gasLastPub = maxG;
        }
        if (elecId && trimmed.electricity.length > 0) {
          totalElecCount += this.db.upsertMeterReadings("electricity", trimmed.electricity, "glowmarkt");
          const maxE = trimmed.electricity[trimmed.electricity.length - 1].ts;
          if (elecLastPub == null || maxE > elecLastPub) elecLastPub = maxE;
        }
      }

      if (typeof this.saveConfig === "function") {
        this.saveConfig({
          smartMeter: {
            gasFirstPublishedTs: gasFirstPub,
            gasLastPublishedTs: gasLastPub,
            elecFirstPublishedTs: elecFirstPub,
            elecLastPublishedTs: elecLastPub,
          },
        });
      }

      // Event-driven watermark-gated physics calibration (only updates when >=6h of NEW gas data arrived!)
      const isGasHeating = (fullCfg.energy?.heatingSource || "gas_boiler") === "gas_boiler";
      let calibratedKw = null;
      if (sm.autoCalibrateBoilerKw !== false && gasId && isGasHeating) {
        const calRes = this.runPhysicsCalibration({ nowMs, force: false });
        calibratedKw = calRes.calibratedKw;
      }

      this.lastSyncAt = nowMs;
      this.lastError = null;
      this.lastErrorAt = null;
      this.consecutiveFailures = 0;
      this.emit("update");
      return {
        ok: true,
        syncedAt: nowMs,
        gasIntervals: totalGasCount,
        elecIntervals: totalElecCount,
        gasResourceId: gasId,
        elecResourceId: elecId,
        calibratedKw,
      };
    } catch (err) {
      this.lastError = err.message;
      this.lastErrorAt = Date.now();
      this.consecutiveFailures = (this.consecutiveFailures || 0) + 1;
      this.emit("error_log", `Smart meter sync failed (${this.consecutiveFailures} in a row): ${err.message}`);
      this.emit("update");
      return { ok: false, error: err.message, consecutiveFailures: this.consecutiveFailures };
    }
  }

  runPhysicsCalibration({ nowMs = Date.now(), nodeId = null, thermal = null, force = false } = {}) {
    const fullCfg = this.getConfig();
    const sm = fullCfg.smartMeter || {};
    const nid = Number(nodeId ?? fullCfg.matter?.nodeId ?? 1);
    const since14d = nowMs - 14 * 86400 * 1000;
    const since365d = nowMs - 365 * 86400 * 1000;
    const isGasHeating = (fullCfg.energy?.heatingSource || "gas_boiler") === "gas_boiler";
    let gas14d = [];
    if (isGasHeating) {
      const gasBounds = resolveFuelWatermarkBounds(this.db, sm, "gas");
      const rawGas14d = this.db.getMeterReadingsSince?.("gas", since14d) || [];
      gas14d = filterPublishedMeterRows(rawGas14d, gasBounds);
    }

    // Never downsample telemetry fed to physics calibration, and aggregate across all Matter rooms!
    const allNodes14d = typeof this.db.getAllNodesReadingsSince === "function"
      ? this.db.getAllNodesReadingsSince(since14d)
      : (this.db.getReadingsSince?.(since14d, null, nid) || []);
    const th14d = mergeMultiRoomTelemetry(allNodes14d, nid);
    const thermalSamples = this.db.getThermalSamplesSince?.(since365d, "cooldown", 200) || [];
    const boilerTelemetry = isGasHeating
      ? (this.db.getBoilerTelemetrySince?.(since14d, 60000) || [])
      : [];
    const boilerProtocol = fullCfg.bridges?.boilerBus?.protocol || "ems_esp";

    const calRes = runRecursiveCalibration({
      gasMeterReadings: gas14d,
      boilerTelemetry,
      boilerProtocol,
      thermostatReadings: th14d,
      thermalSamples,
      flatProfile: fullCfg.flatProfile,
      energyCfg: fullCfg.energy,
      thermal,
      timezone: fullCfg.location?.timezone || "Europe/London",
      now: nowMs,
      force,
    });

    const hasEvidence = !calRes.skippedStaticBatch && (calRes.diagnostics.evaluatedSlots >= 6 || calRes.diagnostics.envelope.settledSamples >= 6);
    if ((calRes.changed || hasEvidence) && typeof this.saveConfig === "function") {
      this.saveConfig({ energy: calRes.energyPatch });
    }
    if (calRes.changed && calRes.summaryNotes.length > 0 && typeof this.db.logEvent === "function") {
      const accTag = calRes.diagnostics.accuracyPct != null
        ? ` · OOS accuracy ${calRes.diagnostics.accuracyPct}% (30m MAE ${calRes.diagnostics.maeKwhPerSlot} kWh)`
        : "";
      this.db.logEvent(
        "system",
        "Adaptive physics model updated",
        `${calRes.summaryNotes.join(" · ")}${accTag}`
      );
    }

    return {
      ok: true,
      changed: calRes.changed,
      skippedStaticBatch: Boolean(calRes.skippedStaticBatch),
      calibratedKw: calRes.energyPatch.boilerOutputKw ?? null,
      learned: calRes.energyPatch.learned,
      diagnostics: calRes.diagnostics,
      summaryNotes: calRes.summaryNotes,
    };
  }

  getMeteredSummary({
    sinceMs,
    untilMs = null,
    hours = 24,
    nodeId = 1,
    thermal = null,
    boilerTelemetry = null,
    boilerTelemetry7d = null,
  }) {
    const cfg = this.getConfig();
    const sm = cfg.smartMeter || {};
    const eCfg = cfg.energy || {};
    const tz = cfg.location?.timezone || "Europe/London";
    const loc = resolveLocale(cfg);
    const currency = loc.symbol;
    const boilerKw = Math.max(1.5, Math.min(35, Number(eCfg.boilerOutputKw ?? 5.5)));

    // Per-fuel watermarks prevent electricity ahead-of-gas lag and pre-enrolment zeros from contaminating data
    const gasBounds = resolveFuelWatermarkBounds(this.db, sm, "gas");
    const elecBounds = resolveFuelWatermarkBounds(this.db, sm, "electricity");
    const gasLatestPub = gasBounds.lastPub;
    const elecLatestPub = elecBounds.lastPub;

    const nowMs = Date.now();
    const latestPublishedTs = Math.max(gasLatestPub || 0, elecLatestPub || 0) || null;
    const gasPublishedEndMs = gasLatestPub != null ? gasLatestPub + SLOT_MS : null;
    const elecPublishedEndMs = elecLatestPub != null ? elecLatestPub + SLOT_MS : null;
    const publishedEndMs = latestPublishedTs != null ? latestPublishedTs + SLOT_MS : null;
    const windowEndMs = untilMs != null && gasPublishedEndMs != null
      ? Math.min(gasPublishedEndMs, untilMs)
      : (untilMs ?? gasPublishedEndMs ?? publishedEndMs);
    const gasDccLagHours = gasPublishedEndMs != null
      ? Number(Math.max(0, (nowMs - gasPublishedEndMs) / 3600000).toFixed(1))
      : null;
    const elecDccLagHours = elecPublishedEndMs != null
      ? Number(Math.max(0, (nowMs - elecPublishedEndMs) / 3600000).toFixed(1))
      : null;

    const br = cfg.bridges || {};
    const hasLocalGas = Boolean(
      (br.haEnergy?.enabled && br.haEnergy.gasEntityId) ||
      (br.genericMqttMeter?.enabled && br.genericMqttMeter.gasTopic) ||
      br.glowCad?.enabled
    );
    const hasLocalElec = Boolean(
      (br.haEnergy?.enabled && br.haEnergy.elecEntityId) ||
      (br.genericMqttMeter?.enabled && br.genericMqttMeter.elecTopic) ||
      br.glowCad?.enabled
    );
    const isGasHeating = (eCfg.heatingSource || "gas_boiler") === "gas_boiler";
    const hasGasResource = Boolean(sm.gasResourceId || hasLocalGas);
    const hasElecResource = Boolean(sm.elecResourceId || hasLocalElec);
    const primaryFuelIsGas = isGasHeating && (hasGasResource || (!hasElecResource && gasLatestPub != null));
    const dccLagHours = primaryFuelIsGas
      ? (gasDccLagHours ?? elecDccLagHours)
      : (elecDccLagHours ?? gasDccLagHours);

    const gasReadings = filterPublishedMeterRows(this.db.getMeterReadingsSince("gas", sinceMs, untilMs), gasBounds);
    const elecReadings = filterPublishedMeterRows(this.db.getMeterReadingsSince("electricity", sinceMs, untilMs), elecBounds);

    const awaitingDcc = primaryFuelIsGas
      ? gasReadings.length === 0
      : (hasElecResource ? elecReadings.length === 0 : (gasReadings.length === 0 && elecReadings.length === 0));
    const gasCoveredHours = Number((gasReadings.length * 0.5).toFixed(1));
    const elecCoveredHours = Number((elecReadings.length * 0.5).toFixed(1));

    const gasKwh = Number(gasReadings.reduce((s, r) => s + (Number(r.kwh) || 0), 0).toFixed(2));
    let gasUnitCostPence = 0;
    if (this.energyService?.getActiveGasUnitRatePence) {
      for (const r of gasReadings) {
        const k = Number(r.kwh) || 0;
        if (k > 0) gasUnitCostPence += k * this.energyService.getActiveGasUnitRatePence(new Date(r.ts)).unitRatePence;
      }
    } else {
      gasUnitCostPence = gasKwh * Number(eCfg.unitRatePence ?? 6.24);
    }
    const gasStandingPence = Math.max(0, Number(eCfg.standingChargePence ?? 31.6));
    const gasUnitCostGbp = Number((gasUnitCostPence / 100).toFixed(2));
    const gasStandingGbp = gasReadings.length > 0 ? Number(((gasStandingPence * (gasCoveredHours / 24)) / 100).toFixed(2)) : 0;
    const gasTotalGbp = Number((gasUnitCostGbp + gasStandingGbp).toFixed(2));

    const elec = computeElectricityMeterCost({
      readings: elecReadings,
      energyService: this.energyService,
      energyCfg: eCfg,
      days: elecReadings.length > 0 ? elecCoveredHours / 24 : 0,
    });

    // Aggregate direct boiler bus telemetry (when present) for ground-truth CH/DHW split & 0h-lag DCC fallback
    const boilerProtocol = cfg.bridges?.boilerBus?.protocol || "ems_esp";
    const btWindowRows = isGasHeating
      ? (Array.isArray(boilerTelemetry)
          ? boilerTelemetry
          : (this.db.getBoilerTelemetrySince?.(sinceMs, hours > 48 ? 30000 : 10000, untilMs) || []))
      : [];
    const boilerSlotsWindow = btWindowRows.length > 0
      ? aggregateBoilerTelemetrySlots(btWindowRows, {
          energyCfg: eCfg,
          protocol: boilerProtocol,
          flatProfile: cfg.flatProfile,
        })
      : null;

    let boilerLiveFallback = null;
    if (boilerSlotsWindow && boilerSlotsWindow.size > 0) {
      const effEndMs = untilMs != null && Number.isFinite(Number(untilMs)) ? Number(untilMs) : nowMs;
      const windowSpanMs = Math.max(60000, effEndMs - sinceMs);
      let coveredMs = 0;
      let chKwh = 0;
      let dhwKwh = 0;
      let chCostPence = 0;
      let dhwCostPence = 0;
      for (const [slotTs, bt] of boilerSlotsWindow.entries()) {
        if (slotTs + SLOT_MS <= sinceMs || slotTs >= effEndMs) continue;
        if (!isBoilerSlotCovered(bt, slotTs, sinceMs, effEndMs)) continue;
        const effStart = Math.max(slotTs, sinceMs);
        const effStop = Math.min(slotTs + SLOT_MS, effEndMs);
        coveredMs += Math.max(0, effStop - effStart);
        const cK = Math.max(0, Number(bt.chKwhEst || 0));
        const dK = Math.max(0, Number(bt.dhwKwhEst || 0));
        const rate = this.energyService?.getActiveGasUnitRatePence
          ? this.energyService.getActiveGasUnitRatePence(new Date(slotTs)).unitRatePence
          : Number(eCfg.unitRatePence ?? 6.24);
        chKwh += cK;
        dhwKwh += dK;
        chCostPence += cK * rate;
        dhwCostPence += dK * rate;
      }
      if (coveredMs > 0) {
        const chRounded = Number(chKwh.toFixed(2));
        const dhwRounded = Number(dhwKwh.toFixed(2));
        const chCostGbp = Number((chCostPence / 100).toFixed(2));
        const dhwCostGbp = Number((dhwCostPence / 100).toFixed(2));
        boilerLiveFallback = {
          chKwh: chRounded,
          dhwKwh: dhwRounded,
          totalKwh: Number((chRounded + dhwRounded).toFixed(2)),
          chCostGbp,
          dhwCostGbp,
          totalCostGbp: Number((chCostGbp + dhwCostGbp).toFixed(2)),
          coveredHours: Number((coveredMs / 3600000).toFixed(1)),
          coveragePct: Math.round(Math.max(0, Math.min(100, (coveredMs / windowSpanMs) * 100))),
        };
      }
    }

    // Un-downsampled multi-room telemetry for accurate reconciliation & disaggregation
    const rawAllWindow = gasReadings.length > 0
      ? (typeof this.db.getAllNodesReadingsSince === "function"
          ? this.db.getAllNodesReadingsSince(sinceMs, untilMs)
          : this.db.getReadingsSince(sinceMs, null, nodeId, untilMs))
      : [];
    const rawThWindow = mergeMultiRoomTelemetry(rawAllWindow, nodeId);
    const thWindow = windowEndMs != null ? rawThWindow.filter((r) => r.ts <= windowEndMs) : rawThWindow;
    const disaggregation = gasReadings.length > 0
      ? disaggregateGasUsage({
          gasMeterReadings: gasReadings,
          thermostatReadings: thWindow,
          flatProfile: cfg.flatProfile,
          energyCfg: eCfg,
          thermal,
          boilerTelemetryBySlot: boilerSlotsWindow,
        })
      : null;

    let reconciliation = null;
    if (gasReadings.length > 0 && windowEndMs != null) {
      const firstThSlotMs = thWindow.length > 0
        ? Math.floor(thWindow[0].ts / SLOT_MS) * SLOT_MS
        : sinceMs;
      const alignedStartMs = Math.max(sinceMs, gasReadings[0].ts, firstThSlotMs);
      const alignedEndMs = Math.min(windowEndMs, gasReadings.at(-1).ts + SLOT_MS);
      const alignedGas = gasReadings.filter((r) => r.ts >= alignedStartMs && r.ts < alignedEndMs);

      if (alignedGas.length > 0 && alignedEndMs > alignedStartMs) {
        const meteredSlotSet = new Set(
          alignedGas.map((r) => Math.floor(Number(r.ts) / SLOT_MS) * SLOT_MS)
        );
        const expectedSlots = Math.max(1, Math.round((alignedEndMs - alignedStartMs) / SLOT_MS));
        const missingMeterSlots = Math.max(0, expectedSlots - meteredSlotSet.size);
        const alignedHours = Number(Math.max(0.5, meteredSlotSet.size * 0.5).toFixed(1));
        const thAligned = thWindow.filter((r) => r.ts >= alignedStartMs && r.ts <= alignedEndMs);
        const simAligned = simulateModulatingBoiler({
          readings: thAligned,
          flatProfile: cfg.flatProfile,
          energyCfg: eCfg,
          thermal,
          timezone: tz,
        });

        let estSpaceGasKwh = 0;
        const estBySlot = new Map();
        if (simAligned.available) {
          for (const [k, v] of simAligned.estBySlot.entries()) {
            if (!meteredSlotSet.has(k)) continue;
            estBySlot.set(k, v);
            estSpaceGasKwh += v;
          }
          estSpaceGasKwh = Number(estSpaceGasKwh.toFixed(2));
        } else {
          for (let i = 1; i < thAligned.length; i++) {
            const prev = thAligned[i - 1];
            const cur = thAligned[i];
            if (!cur?.heating_inferred) continue;
            const dtHr = Math.min(cur.ts - prev.ts, 5 * 60 * 1000) / 3600000;
            if (dtHr <= 0) continue;
            const sKey = Math.floor(cur.ts / SLOT_MS) * SLOT_MS;
            if (!meteredSlotSet.has(sKey)) continue;
            const k = dtHr * boilerKw;
            estSpaceGasKwh += k;
            estBySlot.set(sKey, (estBySlot.get(sKey) || 0) + k);
          }
          estSpaceGasKwh = Number(estSpaceGasKwh.toFixed(2));
        }

        const specs = resolveBoilerSpecs(eCfg);
        const alignedDisagg = disaggregateGasUsage({
          gasMeterReadings: alignedGas,
          thermostatReadings: thAligned,
          flatProfile: cfg.flatProfile,
          energyCfg: eCfg,
          thermal,
          boilerTelemetryBySlot: boilerSlotsWindow,
        });
        const meteredAlignedKwh = Number(alignedGas.reduce((s, r) => s + (Number(r.kwh) || 0), 0).toFixed(2));
        let weekdayFmt;
        try {
          weekdayFmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short" });
        } catch {
          weekdayFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short" });
        }
        let meteredWeekdaySlots = 0;
        let meteredWeekendSlots = 0;
        for (const sKey of meteredSlotSet) {
          const dayStr = weekdayFmt.format(new Date(sKey));
          if (dayStr === "Sat" || dayStr === "Sun") meteredWeekendSlots++;
          else meteredWeekdaySlots++;
        }
        const nonHeatEstAligned =
          (meteredWeekdaySlots / 48) * specs.nonHeatingWeekdayKwhPerDay +
          (meteredWeekendSlots / 48) * specs.nonHeatingWeekendKwhPerDay;
        const estTotalGasKwh = Number((estSpaceGasKwh + nonHeatEstAligned).toFixed(2));

        const bucketCount = Math.min(8, Math.max(1, alignedGas.length));
        const bucketSpanMs = (alignedEndMs - alignedStartMs) / bucketCount;
        const buckets = [];
        for (let b = 0; b < bucketCount; b++) {
          const bStart = alignedStartMs + b * bucketSpanMs;
          const bEnd = b === bucketCount - 1 ? alignedEndMs + 1 : alignedStartMs + (b + 1) * bucketSpanMs;
          let mKwh = 0;
          let eSpaceKwh = 0;
          for (const r of alignedGas) {
            if (r.ts >= bStart && r.ts < bEnd) {
              mKwh += Number(r.kwh) || 0;
            }
          }
          for (const [sKey, val] of estBySlot.entries()) {
            if (sKey >= bStart && sKey < bEnd) {
              eSpaceKwh += val;
            }
          }
          const d = new Date(bStart);
          let label;
          try {
            label = hours > 36
              ? d.toLocaleDateString("en-GB", { timeZone: tz, day: "numeric", month: "short" })
              : d.toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
          } catch {
            label = hours > 36
              ? d.toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" })
              : d.toLocaleTimeString("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
          }
          buckets.push({
            ts: Math.round(bStart),
            label,
            meteredKwh: Number(mKwh.toFixed(2)),
            estKwh: Number(eSpaceKwh.toFixed(2)),
          });
        }
        const deltaKwh = Number((meteredAlignedKwh - estSpaceGasKwh).toFixed(2));
        const deltaPct = estSpaceGasKwh > 0 ? Number(((deltaKwh / estSpaceGasKwh) * 100).toFixed(1)) : null;
        const spaceDeltaKwh = Number((alignedDisagg.spaceHeatingKwh - estSpaceGasKwh).toFixed(2));
        const spaceDeltaPct = estSpaceGasKwh > 0
          ? Number(((spaceDeltaKwh / estSpaceGasKwh) * 100).toFixed(1))
          : null;
        reconciliation = {
          alignedStartMs,
          alignedEndMs,
          alignedHours,
          missingMeterSlots,
          meteredGasKwh: meteredAlignedKwh,
          meteredSpaceGasKwh: alignedDisagg.spaceHeatingKwh,
          meteredDhwGasKwh: alignedDisagg.dhwKwh,
          estGasKwh: estSpaceGasKwh,
          estTotalGasKwh,
          deltaKwh,
          deltaPct,
          spaceDeltaKwh,
          spaceDeltaPct,
          buckets,
        };
      }
    }

    const since7d = Date.now() - 7 * 86400 * 1000;
    const gas7d = filterPublishedMeterRows(this.db.getMeterReadingsSince("gas", since7d), gasBounds);
    const rawAll7d = gas7d.length >= 3
      ? (typeof this.db.getAllNodesReadingsSince === "function"
          ? this.db.getAllNodesReadingsSince(since7d)
          : this.db.getReadingsSince(since7d, null, nodeId))
      : [];
    const rawTh7d = mergeMultiRoomTelemetry(rawAll7d, nodeId);
    const th7d = gasPublishedEndMs != null ? rawTh7d.filter((r) => r.ts <= gasPublishedEndMs) : rawTh7d;
    const bt7dRows = isGasHeating && gas7d.length >= 24
      ? (Array.isArray(boilerTelemetry7d)
          ? boilerTelemetry7d
          : (this.db.getBoilerTelemetrySince?.(since7d, 30000) || []))
      : [];
    const boilerSlots7d = bt7dRows.length > 0
      ? aggregateBoilerTelemetrySlots(bt7dRows, {
          energyCfg: eCfg,
          protocol: boilerProtocol,
          flatProfile: cfg.flatProfile,
        })
      : null;
    const calibration = calibrateBoilerOutputKw({ gasMeterReadings: gas7d, thermostatReadings: th7d });
    const disagg7d = gas7d.length >= 24
      ? disaggregateGasUsage({
          gasMeterReadings: gas7d,
          thermostatReadings: th7d,
          flatProfile: cfg.flatProfile,
          energyCfg: eCfg,
          thermal,
          boilerTelemetryBySlot: boilerSlots7d,
        })
      : null;
    const htc = computeEmpiricalHTC({
      gasMeterReadings: gas7d,
      thermostatReadings: th7d,
      boilerEfficiencyPct: thermal?.estimatedEfficiencyPct ?? 91,
      disaggregation: disagg7d,
      flatProfile: cfg.flatProfile,
      energyCfg: eCfg,
      thermal,
    });

    return {
      enabled: Boolean(sm.enabled),
      configured: Boolean((sm.username && sm.password) || hasLocalGas || hasLocalElec),
      provider: sm.enabled
        ? (sm.provider || "glowmarkt")
        : (br.haEnergy?.enabled ? "ha_energy" : (br.genericMqttMeter?.enabled ? "generic_mqtt_meter" : (br.glowCad?.enabled ? "glow_cad_mqtt" : (sm.provider || "glowmarkt")))),
      hasGasResource,
      hasElecResource,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt || null,
      consecutiveFailures: this.consecutiveFailures || 0,
      // Upstream (DCC/Bright) publishing delay is distinct from our own sync failures
      upstreamDelayed: Boolean(sm.enabled) && dccLagHours != null && dccLagHours >= 12,
      awaitingDcc,
      latestPublishedTs,
      gasLatestPublishedTs: gasLatestPub,
      elecLatestPublishedTs: elecLatestPub,
      publishedEndMs,
      dccLagHours,
      gasDccLagHours,
      elecDccLagHours,
      currency,
      currencyCode: loc.currency,
      gas: {
        kwh: gasKwh,
        intervals: gasReadings.length,
        coveredHours: gasCoveredHours,
        latestTs: gasReadings.at(-1)?.ts || null,
        unitCostGbp: gasUnitCostGbp,
        standingGbp: gasStandingGbp,
        totalGbp: gasTotalGbp,
        readings: gasReadings,
      },
      electricity: {
        ...elec,
        coveredHours: elecCoveredHours,
        readings: elecReadings,
      },
      disaggregation,
      reconciliation,
      calibration,
      htc,
      boilerLiveFallback,
    };
  }
}
