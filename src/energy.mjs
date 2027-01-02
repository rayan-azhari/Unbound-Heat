/**
 * Unbound Heat: Heating Cost/Savings Estimator, 3-Regime Condensing Boiler &
 * Heat-Pump COP Engine, EN 442 Gross-Output Flow Simulator, and Dew-Point Physics.
 */
import { BOILER_PRESETS, WALL_CONSTRUCTION_PRESETS } from "./config.mjs";
import { computeWindHeatLossMultiplier } from "./weather.mjs";
import { resolveLocale, formatMinorRate, formatTemp, formatDeltaTemp } from "./units.mjs";

export const INTERNAL_GAIN_W_PER_M2 = 3.5;
const HA_TARIFF_UNAVAILABLE_STATES = new Set(["", "unknown", "unavailable", "none", "null"]);

export function resolveWallConstruction(wallConstruction = "insulated") {
  const key = wallConstruction && wallConstruction in WALL_CONSTRUCTION_PRESETS
    ? wallConstruction
    : "insulated";
  return { key, ...WALL_CONSTRUCTION_PRESETS[key] };
}

const MAGNUS_A = 17.625;
const MAGNUS_B = 243.04;

export function calcDewPointC(tempC, humidityPct) {
  if (!Number.isFinite(Number(tempC)) || !Number.isFinite(Number(humidityPct))) return null;
  const t = Number(tempC);
  const rh = Math.max(1, Math.min(100, Number(humidityPct)));
  const gamma = (MAGNUS_A * t) / (MAGNUS_B + t) + Math.log(rh / 100);
  return Number(((MAGNUS_B * gamma) / (MAGNUS_A - gamma)).toFixed(2));
}

// Alduchov & Eskridge (1996) Magnus saturation vapour pressure & dew-point calculation
export function computeAirHealth({
  indoorC,
  humidityPct,
  outdoorC,
  laggedOutdoorC = null,
  outdoorHumidityPct = null,
  isTopFloor = true,
  wallConstruction = "insulated",
  locale = null,
}) {
  if (!Number.isFinite(indoorC) || !Number.isFinite(humidityPct)) {
    return null;
  }
  const loc = resolveLocale(locale);
  const rh = Math.max(1, Math.min(100, humidityPct));
  const dewPointC = Number(calcDewPointC(indoorC, rh).toFixed(1));

  // Outdoor dew point determines whether opening windows actually purges moisture in absolute terms
  const outdoorDewPointC = Number.isFinite(outdoorC) && Number.isFinite(outdoorHumidityPct)
    ? Number(calcDewPointC(outdoorC, outdoorHumidityPct).toFixed(1))
    : null;
  const outdoorDrier = outdoorDewPointC != null
    ? outdoorDewPointC < dewPointC - 1.5
    : null;

  // Use thermally lagged outdoor temperature for external wall corners when available (avoids instantaneous spike alerts)
  const hasRealOutdoor = Number.isFinite(laggedOutdoorC) || Number.isFinite(outdoorC);
  const outC = Number.isFinite(laggedOutdoorC)
    ? laggedOutdoorC
    : (Number.isFinite(outdoorC) ? outdoorC : indoorC - 8);
  const wall = resolveWallConstruction(wallConstruction);
  const fRsi = isTopFloor ? wall.fRsiTopFloor : wall.fRsiMidFloor;
  const estWallTempC = Number((outC + fRsi * (indoorC - outC)).toFixed(1));

  // Relative humidity at the cold wall surface (BS EN ISO 13788: sustained >= 80% surface RH risks mould growth)
  const satVp = (t) => Math.exp((MAGNUS_A * t) / (MAGNUS_B + t));
  const actualVp = (rh / 100) * satVp(indoorC);
  const wallRhPct = Math.min(100, Math.round((actualVp / satVp(estWallTempC)) * 100));

  const marginToDewC = Number((estWallTempC - dewPointC).toFixed(1));

  let riskLevel = "low";
  let riskLabel = "Healthy air";
  let advice = "Indoor humidity and cold-wall margin are in a healthy comfort zone.";

  const coldWallCritical = hasRealOutdoor && (wallRhPct >= 80 || marginToDewC <= 1.5);
  const highRoomRh = rh >= 70;
  const coldWallElevated = hasRealOutdoor && (wallRhPct >= 68 || marginToDewC <= 3.5);
  const moderateRoomRh = rh >= 62;

  if (coldWallCritical || highRoomRh) {
    riskLevel = "high";
    riskLabel = coldWallCritical ? "Condensation / mould risk" : "High indoor humidity";
    const lead = coldWallCritical
      ? "Cold external corners are near dew point (sustained >=80% surface RH risks mould)."
      : `Indoor relative humidity is high (${Math.round(rh)}% RH).`;
    if (outdoorDrier === false) {
      advice = `${lead} Use extractor / dehumidifier (outdoor air is humid, dew point ${formatTemp(outdoorDewPointC, loc)}).`;
    } else if (outdoorDrier === true) {
      advice = `${lead} Open windows for 5 minutes to purge moisture (outdoor air is drier, dew point ${formatTemp(outdoorDewPointC, loc)}).`;
    } else {
      advice = `${lead} Ventilate for 5 minutes to purge moisture.`;
    }
  } else if (coldWallElevated || moderateRoomRh) {
    riskLevel = "moderate";
    riskLabel = "Elevated moisture";
    const lead = coldWallElevated
      ? "Humidity is climbing near colder external walls."
      : `Indoor humidity is elevated (${Math.round(rh)}% RH).`;
    if (outdoorDrier === false) {
      advice = `${lead} Use extractor / dehumidifier after cooking or showering (outdoor air is humid, dew point ${formatTemp(outdoorDewPointC, loc)}).`;
    } else if (outdoorDrier === true) {
      advice = `${lead} Brief ventilation will help (outdoor air is drier, dew point ${formatTemp(outdoorDewPointC, loc)}).`;
    } else {
      advice = `${lead} Consider brief ventilation after cooking or showering.`;
    }
  }

  return {
    dewPointC,
    outdoorDewPointC,
    outdoorDrier,
    outdoorEstimated: !hasRealOutdoor,
    estWallTempC,
    fRsi,
    wallConstruction: wall.key,
    wallLabel: wall.shortLabel,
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

export function resolveBoilerSpecs(energyCfg = {}) {
  const bCfg = energyCfg?.boiler || {};
  const learned = energyCfg?.learned || {};
  const presetKey = bCfg.preset && bCfg.preset in BOILER_PRESETS ? bCfg.preset : "worcester_greenstar_4000_25";
  const preset = BOILER_PRESETS[presetKey] || BOILER_PRESETS.custom;
  const minChKw = Math.max(1.5, Math.min(18, Number(bCfg.minChKw ?? preset.minChKw ?? 3.0)));
  const maxChKw = Math.max(minChKw, Math.min(45, Number(bCfg.maxChKw ?? preset.maxChKw ?? 24.0)));
  const maxDhwKw = Math.max(0, Math.min(50, Number(bCfg.maxDhwKw ?? preset.maxDhwKw ?? 25.0)));
  const controlType = bCfg.controlType === "modulating" ? "modulating" : "relay_tpi";
  const priorTpiBandwidthC = Math.max(0.4, Math.min(3.0, Number(bCfg.tpiBandwidthC ?? 1.15)));
  const tpiBandwidthC = learned.tpiBandwidthC != null && Number.isFinite(Number(learned.tpiBandwidthC))
    ? Math.max(0.6, Math.min(1.85, Number(learned.tpiBandwidthC)))
    : priorTpiBandwidthC;
  const rampMultiplier = learned.rampMultiplier != null && Number.isFinite(Number(learned.rampMultiplier))
    ? Math.max(1.05, Math.min(1.85, Number(learned.rampMultiplier)))
    : 1.42;
  const residualGain = learned.residualGain != null && Number.isFinite(Number(learned.residualGain))
    ? Math.max(0.85, Math.min(1.15, Number(learned.residualGain)))
    : 1.0;
  const hasGasHobOrOven = Boolean(bCfg.hasGasHobOrOven);
  const dhwBaselineKwhPerDay = Math.max(0, Math.min(25, Number(bCfg.dhwBaselineKwhPerDay ?? 3.2)));
  const hobAllowanceKwhPerDay = hasGasHobOrOven ? 1.8 : 0;
  const priorNonHeatingKwhPerDay = Number((dhwBaselineKwhPerDay + hobAllowanceKwhPerDay).toFixed(2));
  const nonHeatingBaseKwhPerDay = learned.nonHeatingKwhPerDay != null && Number.isFinite(Number(learned.nonHeatingKwhPerDay))
    ? Math.max(0, Math.min(25, Number(learned.nonHeatingKwhPerDay)))
    : priorNonHeatingKwhPerDay;
  const nonHeatingWeekdayKwhPerDay = learned.nonHeatingWeekdayKwhPerDay != null && Number.isFinite(Number(learned.nonHeatingWeekdayKwhPerDay))
    ? Math.max(0, Math.min(25, Number(learned.nonHeatingWeekdayKwhPerDay)))
    : nonHeatingBaseKwhPerDay;
  const nonHeatingWeekendKwhPerDay = learned.nonHeatingWeekendKwhPerDay != null && Number.isFinite(Number(learned.nonHeatingWeekendKwhPerDay))
    ? Math.max(0, Math.min(25, Number(learned.nonHeatingWeekendKwhPerDay)))
    : nonHeatingBaseKwhPerDay;
  const standbyTrickleKwhPerDay = learned.standbyTrickleKwhPerDay != null && Number.isFinite(Number(learned.standbyTrickleKwhPerDay))
    ? Math.max(0, Math.min(5, Number(learned.standbyTrickleKwhPerDay)))
    : 0;
  const learnedWindSensitivity = learned.windSensitivity != null && Number.isFinite(Number(learned.windSensitivity))
    ? Math.max(0.02, Math.min(0.35, Number(learned.windSensitivity)))
    : null;
  const calibratedHtcWPerK = Number.isFinite(Number(bCfg.calibratedHtcWPerK)) && Number(bCfg.calibratedHtcWPerK) >= 20
    ? Math.round(Number(bCfg.calibratedHtcWPerK))
    : null;
  const warmupGasKw = Math.max(1.5, Math.min(35, Number(energyCfg?.boilerOutputKw ?? 5.5)));
  const ratioStr = presetKey !== "custom" && preset.modulationRatio
    ? preset.modulationRatio
    : `1:${Math.max(1, Math.round(maxChKw / minChKw))}`;

  return {
    preset: presetKey,
    label: preset.label,
    controlType,
    heatingSource: ["gas_boiler", "heat_pump", "electric_direct"].includes(energyCfg?.heatingSource)
      ? energyCfg.heatingSource
      : (preset.heatingSource || "gas_boiler"),
    minChKw: Number(minChKw.toFixed(1)),
    maxChKw: Number(maxChKw.toFixed(1)),
    maxDhwKw: Number(maxDhwKw.toFixed(1)),
    modulationRatio: ratioStr,
    pumpWatts: Number(preset.pumpWatts ?? 40),
    standbyWatts: Number(preset.standbyWatts ?? 2),
    tpiBandwidthC: Number(tpiBandwidthC.toFixed(2)),
    rampMultiplier: Number(rampMultiplier.toFixed(2)),
    residualGain: Number(residualGain.toFixed(3)),
    hasGasHobOrOven,
    hobAllowanceKwhPerDay: Number(hobAllowanceKwhPerDay.toFixed(2)),
    dhwBaselineKwhPerDay: Number(dhwBaselineKwhPerDay.toFixed(2)),
    priorNonHeatingKwhPerDay,
    nonHeatingBaseKwhPerDay: Number(nonHeatingBaseKwhPerDay.toFixed(2)),
    nonHeatingWeekdayKwhPerDay: Number(nonHeatingWeekdayKwhPerDay.toFixed(2)),
    nonHeatingWeekendKwhPerDay: Number(nonHeatingWeekendKwhPerDay.toFixed(2)),
    standbyTrickleKwhPerDay: Number(standbyTrickleKwhPerDay.toFixed(2)),
    learnedWindSensitivity: learnedWindSensitivity != null ? Number(learnedWindSensitivity.toFixed(3)) : null,
    calibratedHtcWPerK,
    warmupGasKw: Number(warmupGasKw.toFixed(2)),
  };
}

/**
 * Air-Source Heat Pump Carnot-scaled COP(T_out, T_flow) model for heatingSource === "heat_pump".
 */
export function computeHeatPumpCop(outdoorC = 7, flowTempC = 45) {
  const tOut = Number.isFinite(Number(outdoorC)) ? Number(outdoorC) : 7;
  const tFlow = Math.max(25, Math.min(65, Number(flowTempC ?? 45)));
  const liftK = Math.max(12, tFlow - tOut + 5); // include evaporator + condenser pinch (~5 K)
  const carnot = (tFlow + 273.15) / liftK;
  // Modern R290/R32 ASHP seasonal Carnot quality factor ~0.44, with defrost penalty near 0–4°C
  const defrostFactor = tOut >= -2 && tOut <= 4 ? 0.92 : 1.0;
  return Number(Math.max(1.5, Math.min(5.2, carnot * 0.44 * defrostFactor)).toFixed(2));
}

/**
 * Physically accurate Gross (HHV) condensing boiler efficiency curve (natural gas CH4 flue
 * dew point ~55.7°C -> condensing knee at 48-55°C return water) with load-dependent loop ΔT
 * and realistic relay TPI short-cycling purge loss.
 */
export function computeBoilerCondensingEfficiency(
  flowTempC = 58,
  { controlType = "relay_tpi", regime = "nominal", loadRatio = 1.0, designDeltaTC = 14 } = {}
) {
  const clampedLoad = Math.max(0.1, Math.min(1, Number(loadRatio ?? 1)));
  // Under part-load maintenance on a fixed-flow boiler, hydronic ΔT_loop drops (raising T_return),
  // whereas a digital modulating controller lowers flow temperature automatically.
  let effDeltaT = designDeltaTC;
  if (regime === "tpi_maintenance") {
    effDeltaT = controlType === "modulating"
      ? designDeltaTC * Math.max(0.75, Math.pow(clampedLoad, 0.25))
      : designDeltaTC * Math.max(0.45, Math.pow(clampedLoad, 0.55));
  } else if (regime === "cold_start") {
    effDeltaT = Math.max(designDeltaTC, 20);
  }
  const estReturnC = Number(flowTempC ?? 58) - effDeltaT;

  // Smooth Clausius-Clapeyron latent-condensation anchors (Gross HHV %, dew point ~55.7°C)
  const anchors = [
    [25, 95.0],
    [35, 94.0],
    [41, 92.2],
    [44, 91.0],
    [48, 89.2],
    [52, 86.8],
    [56, 84.0],
    [66, 82.5],
  ];
  let eff = 84.0;
  if (estReturnC <= anchors[0][0]) {
    eff = anchors[0][1];
  } else if (estReturnC >= anchors[anchors.length - 1][0]) {
    eff = anchors[anchors.length - 1][1];
  } else {
    for (let i = 1; i < anchors.length; i++) {
      if (estReturnC <= anchors[i][0]) {
        const [x0, y0] = anchors[i - 1];
        const [x1, y1] = anchors[i];
        eff = y0 + ((estReturnC - x0) / (x1 - x0)) * (y1 - y0);
        break;
      }
    }
  }

  if (regime === "tpi_maintenance") {
    if (controlType === "relay_tpi") {
      // Short-cycling purge & standby loss below minChKw (PLF degradation up to ~5% at very low load)
      eff = Math.max(76.0, eff - 5.0 * (1 - clampedLoad));
    } else {
      // Modulating boilers avoid on/off purge cycling and lower flow temp smoothly at part-load
      eff = Math.min(95.0, eff + 0.5 * (1 - clampedLoad));
    }
  }

  return Number(eff.toFixed(2));
}

/**
 * Derive home radiator system rated net output at BS EN 442 ΔT = 50 K from calibrated
 * warmupGasKw and reference boiler flow temperature. Guarantees round-trip consistency
 * across energy.mjs, boiler-bus.mjs (computeOptimalFlowTempC), and empc.mjs.
 */
export function deriveRadiatorRatedKwAtDt50({
  flatProfile = {},
  energyCfg = {},
  roomTempC = 20,
  designDeltaTC = 11,
} = {}) {
  const specs = resolveBoilerSpecs(energyCfg);
  const refFlowC = Math.max(35, Math.min(80, Number(flatProfile?.boilerFlowTempC ?? 58)));
  const refEff = specs.heatingSource === "gas_boiler"
    ? computeBoilerCondensingEfficiency(refFlowC, { controlType: specs.controlType }) / 100
    : 1.0;
  const refNetKw = Math.min(specs.maxChKw, Math.max(1.5, specs.warmupGasKw * refEff));
  const dt1 = Math.max(2, refFlowC - roomTempC);
  const dt2 = Math.max(1, Math.min(dt1 - 0.5, refFlowC - designDeltaTC - roomTempC));
  const lmtdRef = Math.abs(dt1 - dt2) < 0.01 ? dt1 : (dt1 - dt2) / Math.log(dt1 / dt2);
  const qRad50 = refNetKw * Math.pow(50 / Math.max(5, lmtdRef), 1.3);
  return Number(Math.max(2.0, Math.min(Math.max(12, specs.maxChKw * 1.15), qRad50)).toFixed(2));
}

/**
 * Shared BS EN 442 Gross-Output Boiler Flow Temperature Simulator (used by both backend API & frontend UI).
 * Scales GROSS radiator heat output (R_heat + R_cool) by (ΔT_ln_sim / ΔT_ln_cur)^1.3, then subtracts R_cool
 * so lowering flow temperature below building heat loss honestly flags underpowered / cooling conditions.
 */
export function simulateFlowTemperature({
  currentFlowC = 58,
  simFlowC = 55,
  currentHeatUpRate = 1.5,
  coolDownRate = 0.45,
  weeklyGasKwh = 100,
  gasRatePence = 6.24,
  controlType = "relay_tpi",
  roomTempC = 20,
  locale = null,
} = {}) {
  const loc = resolveLocale(locale);
  const rawCur = currentFlowC !== null && currentFlowC !== undefined && currentFlowC !== "" && Number.isFinite(Number(currentFlowC))
    ? Number(currentFlowC)
    : 58;
  const rawSim = simFlowC !== null && simFlowC !== undefined && simFlowC !== "" && Number.isFinite(Number(simFlowC))
    ? Number(simFlowC)
    : 55;
  const curFlow = Math.max(30, Math.min(80, rawCur));
  const simFlow = Math.max(30, Math.min(80, rawSim));
  const roomC = Number.isFinite(Number(roomTempC)) ? Number(roomTempC) : 20;
  const rHeatCur = Math.max(0.1, Number(currentHeatUpRate) || 1.5);
  const rCool = Math.max(0.05, Number(coolDownRate) || 0.45);

  const lmtdWithDt = (flowC, dtW) => {
    const dt1 = Math.max(0.5, flowC - roomC);
    const dt2 = Math.max(0.25, Math.min(dt1, (flowC - dtW) - roomC));
    if (Math.abs(dt1 - dt2) < 0.01) return dt1;
    return (dt1 - dt2) / Math.log(dt1 / dt2);
  };

  // Canonical coupled hydronic loop solver: Q(LMTD) = m_dot * c_p * ΔT_w with ErP pump regulation ceiling (<= 14 K).
  // f(ΔT_w) = ΔT_w - min(14, 14 * (LMTD(T_flow, ΔT_w) / LMTD_ref)^1.3) is strictly monotone increasing (f' >= 1),
  // so 24 bisection steps converge to < 1e-6 K with zero oscillation and baseline-independent T_return!
  const refDesignFlowC = Math.max(58, roomC + 38);
  const refLmtd = lmtdWithDt(refDesignFlowC, 14);
  const solveHydronicDeltaT = (flowC) => {
    const avail = flowC - roomC;
    if (avail <= 0.5) return 0;
    const hiBound = Math.min(14, Math.max(0.25, avail * 0.85));
    const loBound = Math.min(0.25, hiBound);
    const evalF = (dtW) => {
      const lmtd = lmtdWithDt(flowC, dtW);
      const targetDt = Math.min(14, 14 * Math.pow(lmtd / Math.max(1, refLmtd), 1.3));
      return dtW - Math.min(hiBound, Math.max(loBound, targetDt));
    };
    if (evalF(loBound) >= 0) return loBound;
    if (evalF(hiBound) <= 0) return hiBound;
    let lo = loBound;
    let hi = hiBound;
    for (let iter = 0; iter < 24; iter++) {
      const mid = 0.5 * (lo + hi);
      if (evalF(mid) <= 0) lo = mid;
      else hi = mid;
    }
    return 0.5 * (lo + hi);
  };

  const curDtW = solveHydronicDeltaT(curFlow);
  const curEffPct = computeBoilerCondensingEfficiency(curFlow, {
    controlType,
    designDeltaTC: curDtW,
  });

  // Second-Law guard: when flow temperature cannot transfer heat to the room (simFlow <= roomTempC + 0.5),
  // radiator emission is 0, water cannot warm above simFlow, and no gas savings may be claimed.
  if (simFlow <= roomC + 0.5) {
    const estReturnC = Number(simFlow.toFixed(1));
    const simEffPct = computeBoilerCondensingEfficiency(simFlow, { controlType, designDeltaTC: 0 });
    const simNetHeatUpRate = Number((-rCool).toFixed(2));
    const condensingStatus = estReturnC <= 46
      ? "Deep Condensing"
      : estReturnC <= 54
        ? "Condensing"
        : estReturnC <= 60
          ? "Partial Condensing"
          : "Non-Condensing";
    return {
      currentFlowC: curFlow,
      simFlowC: simFlow,
      estReturnC,
      condensingStatus,
      currentEffPct: curEffPct,
      efficiencyPct: simEffPct,
      emissionRatio: 0,
      heatUpRateCPerHr: simNetHeatUpRate,
      underpowered: true,
      pctGasDelta: 0,
      monthlySavingsGbp: 0,
      heatingSeasonSavingsGbp: 0,
      warning: `At ${formatTemp(simFlow, loc, { decimals: 0 })} flow, radiator output drops below heat loss (${formatDeltaTemp(simNetHeatUpRate, loc, { decimals: 2, signed: false, suffix: "/h" })}) — room may fail to reach target in winter.`,
    };
  }

  const simDtW = solveHydronicDeltaT(simFlow);
  const curLmtd = curFlow <= roomC + 0.5 ? 0.5 : lmtdWithDt(curFlow, curDtW);
  const simLmtd = lmtdWithDt(simFlow, simDtW);
  const emissionRatio = simFlow === curFlow ? 1 : Math.pow(simLmtd / Math.max(0.5, curLmtd), 1.3);

  // Gross radiator heat-up capability scales with EN 442 emissionRatio; net rise subtracts envelope loss R_cool
  const grossCur = rHeatCur + rCool;
  const simNetHeatUpRate = Number((grossCur * emissionRatio - rCool).toFixed(2));
  const underpowered = simNetHeatUpRate <= 0.05;

  const simEffPct = computeBoilerCondensingEfficiency(simFlow, { controlType, designDeltaTC: simDtW });
  const pctGasDelta = Number((((curEffPct / simEffPct) - 1) * 100).toFixed(1));
  const weeklyCostGbp = (Math.max(0, Number(weeklyGasKwh) || 0) * Math.max(0, Number(gasRatePence) || 6.24)) / 100;
  // Cap seasonal projection realistically (~30 heating weeks/year, not 52!)
  const heatingSeasonSavingsGbp = Number((weeklyCostGbp * (1 - curEffPct / simEffPct) * 30).toFixed(0));
  const monthlySavingsGbp = Number((weeklyCostGbp * (1 - curEffPct / simEffPct) * 4.33).toFixed(2));

  const estReturnC = Number(Math.min(simFlow, Math.max(roomC + 0.25, simFlow - simDtW)).toFixed(1));
  const condensingStatus = estReturnC <= 46
    ? "Deep Condensing"
    : estReturnC <= 54
      ? "Condensing"
      : estReturnC <= 60
        ? "Partial Condensing"
        : "Non-Condensing";

  return {
    currentFlowC: curFlow,
    simFlowC: simFlow,
    estReturnC,
    condensingStatus,
    currentEffPct: curEffPct,
    efficiencyPct: simEffPct,
    emissionRatio: Number(emissionRatio.toFixed(3)),
    heatUpRateCPerHr: simNetHeatUpRate,
    underpowered,
    pctGasDelta,
    monthlySavingsGbp,
    heatingSeasonSavingsGbp,
    warning: underpowered
      ? `At ${formatTemp(simFlow, loc, { decimals: 0 })} flow, radiator output drops below heat loss (${formatDeltaTemp(simNetHeatUpRate, loc, { decimals: 2, signed: false, suffix: "/h" })}) — room may fail to reach target in winter.`
      : null,
  };
}

// Closed-form first-order RC building thermal parameters (H in W/K and C_th in kWh/K)
export function deriveHomeThermalParams({ flatProfile = {}, energyCfg = {}, thermal = null } = {}) {
  const specs = resolveBoilerSpecs(energyCfg);
  const wall = resolveWallConstruction(flatProfile?.wallConstruction);
  const flowC = Number(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC ?? 58);
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? thermal?.floorAreaM2 ?? 60));
  const nominalEffPct = specs.heatingSource === "gas_boiler"
    ? computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType })
    : 100;
  const nomEff = nominalEffPct / 100;

  // Do NOT artificially force warmupNetKw up to specs.minChKw (small cycling flats emit < minChKw on average)
  const warmupNetKw = Math.min(
    specs.maxChKw,
    Math.max(1.2, Number((specs.warmupGasKw * nomEff).toFixed(2)))
  );

  const hasLearned = (Number(thermal?.heatupSamples || 0) + Number(thermal?.cooldownSamples || 0)) >= 4;
  const rHeat = Math.max(0.35, Number(thermal?.heatUpRateCPerHour ?? flatProfile?.heatUpRateCPerHour ?? 1.5));
  const rawRCool = Math.max(0.10, Number(thermal?.coolDownRateCPerHour ?? flatProfile?.coolDownRateCPerHour ?? 0.42));
  const refDeltaT = Math.max(6, Number(thermal?.heatupRefDeltaT ?? 13));

  // Normalize empirical rCool to refDeltaT when cooldown average ΔT is known
  const coolRefDt = Number(thermal?.cooldownAvgDeltaT);
  const rCool = Number.isFinite(coolRefDt) && coolRefDt >= 4
    ? Math.max(0.08, rawRCool * (refDeltaT / coolRefDt))
    : rawRCool;

  // C_th * (R_heat + R_cool) = P_warmup,net  =>  exact energy conservation!
  // Only apply wall.cThScale to uncalibrated priors (measured R_heat/R_cool already reflect true wall mass).
  const rawCTh = hasLearned
    ? warmupNetKw / (rHeat + rCool)
    : (warmupNetKw / (rHeat + rCool)) * wall.cThScale;
  const minCTh = Math.max(0.8, areaM2 * wall.minCThPerM2);
  const maxCTh = Math.max(2.5, areaM2 * wall.maxCThPerM2);
  const thermalCapKwhPerK = Number(Math.max(minCTh, Math.min(maxCTh, rawCTh)).toFixed(2));

  let htcWPerK;
  let htcSource;
  if (specs.calibratedHtcWPerK != null) {
    htcWPerK = specs.calibratedHtcWPerK;
    htcSource = "smart_meter_calibrated";
  } else {
    const rawRcHtc = (thermalCapKwhPerK * rCool * 1000) / refDeltaT;
    const blendedHtc = !hasLearned && wall.key !== "insulated"
      ? rawRcHtc * 0.45 + (areaM2 * wall.priorHtcPerM2) * 0.55
      : rawRcHtc;
    const minHtc = Math.round(areaM2 * Math.max(0.75, wall.minHtcPerM2));
    const maxHtc = Math.round(areaM2 * Math.min(4.5, wall.maxHtcPerM2));
    htcWPerK = Math.round(Math.max(minHtc, Math.min(maxHtc, blendedHtc)));
    htcSource = hasLearned ? "rc_learned" : "physics_prior";
  }

  return {
    htcWPerK,
    thermalCapKwhPerK,
    htcSource,
    wallConstruction: wall.key,
    wallLabel: wall.label,
    warmupNetKw,
    nominalEffPct: Math.round(nominalEffPct),
    boilerSpecs: specs,
  };
}

/**
 * Simulates 3-regime modulating heating energy input across thermostat telemetry:
 *  1. Cold-Start Primary Loop Ramp (exponentially scaled by actual idle duration >= 45m)
 *  2. TPI / Modulated Active Warm-Up (monotonic blend bounded below by qReqKw)
 *  3. Steady-State TPI / Minimum-Modulation Maintenance (RC building heat loss + symmetric storage - solar - Q_int)
 */
export function simulateModulatingBoiler({
  readings = [],
  flatProfile = {},
  energyCfg = {},
  thermal = null,
  timezone = "Europe/London",
  priorIdleMinutes = null,
} = {}) {
  if (!Array.isArray(readings) || readings.length < 2) {
    return { available: false };
  }
  let validTempPairs = 0;
  for (const r of readings) {
    if (Number.isFinite(r?.indoor_c) && Number.isFinite(r?.target_c)) {
      validTempPairs++;
      if (validTempPairs >= 2) break;
    }
  }
  if (validTempPairs < 2) {
    return { available: false };
  }

  const params = deriveHomeThermalParams({ flatProfile, energyCfg, thermal });
  const specs = params.boilerSpecs;
  const effectiveFlatProfile = specs.learnedWindSensitivity != null
    ? { ...flatProfile, windLossSensitivity: specs.learnedWindSensitivity }
    : flatProfile;
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? 60));
  const flowC = Number(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC ?? 58);
  const maxGapMin = estimateAdaptiveMaxGapMin(readings);
  const slotMs = 30 * 60 * 1000;
  const estBySlot = new Map();
  const weekendByHour = new Map();
  const isWeekendTs = (ts) => {
    const hrKey = Math.floor(ts / 3600000);
    if (weekendByHour.has(hrKey)) return weekendByHour.get(hrKey);
    let wd = "";
    try {
      wd = new Intl.DateTimeFormat("en-GB", { timeZone: timezone || "Europe/London", weekday: "short" }).format(new Date(ts));
    } catch {
      wd = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short" }).format(new Date(ts));
    }
    const val = /^sat|^sun/i.test(wd);
    weekendByHour.set(hrKey, val);
    return val;
  };

  // Scale solar aperture & internal heat gains with floor area
  const solarApertureM2 = (areaM2 / 60) * 1.2;
  const qInternalKw = (INTERNAL_GAIN_W_PER_M2 * areaM2) / 1000;

  let lastActiveTs = 0;
  let idleSinceTs = priorIdleMinutes != null && priorIdleMinutes >= 20
    ? readings[0].ts - priorIdleMinutes * 60000
    : null;
  let rampStartTs = 0;
  let rampIdleScale = 0;
  let rampKwh = 0;
  let heatupKwh = 0;
  let maintenanceKwh = 0;
  let netThermalKwh = 0;
  let rampMinutes = 0;
  let heatupMinutes = 0;
  let maintenanceMinutes = 0;
  let effectiveBurnerMinutes = 0;
  let coveredMinutes = 0;
  let weekdayMinutes = 0;
  let weekendMinutes = 0;

  const isHeatPump = specs.heatingSource === "heat_pump";
  const isElectricDirect = specs.heatingSource === "electric_direct";

  for (let i = 1; i < readings.length; i++) {
    const prev = readings[i - 1];
    const cur = readings[i];
    if (!Number.isFinite(cur?.indoor_c) || !Number.isFinite(cur?.target_c)) continue;

    const dtMin = Math.min((cur.ts - prev.ts) / 60000, maxGapMin);
    if (dtMin <= 0) continue;
    coveredMinutes += dtMin;
    if (isWeekendTs(cur.ts)) weekendMinutes += dtMin;
    else weekdayMinutes += dtMin;
    const dtHr = dtMin / 60;

    // 16-minute smoothed lookback temperature derivative dT_in/dt (°C/h) to reduce 0.1°C quantization noise
    let back = prev;
    for (let j = i - 1; j >= 0; j--) {
      if (cur.ts - readings[j].ts >= 16 * 60 * 1000) {
        back = readings[j];
        break;
      }
    }
    const spanHr = Math.max(dtHr, (cur.ts - back.ts) / 3600000);
    const slopeCPerHr = Number.isFinite(back?.indoor_c)
      ? (cur.indoor_c - back.indoor_c) / spanHr
      : 0;

    const isOff = cur.mode === "off" || cur.reason === "open_window" || cur.reason === "system_off";
    const gap = cur.target_c - cur.indoor_c;
    if (isOff || gap <= -0.35) {
      if (idleSinceTs === null) idleSinceTs = prev.ts;
      continue;
    }

    const outC = Number.isFinite(cur.outdoor_c) ? cur.outdoor_c : cur.indoor_c - 12;
    const windMult = Number.isFinite(cur.wind_kmh)
      ? computeWindHeatLossMultiplier(cur.wind_kmh, cur.wind_dir ?? null, effectiveFlatProfile).windHeatLossMultiplier
      : 1.08;
    const solarKw = Math.max(0, (Number(cur.solar_wm2 || 0) * solarApertureM2) / 1000);
    const qLossKw = Math.max(
      0,
      (params.htcWPerK / 1000) * Math.max(0, cur.indoor_c - outC) * windMult - solarKw - qInternalKw
    );
    // Symmetric slope bounds preserve conservation of energy across zero-mean TPI/quantization oscillations
    const qStorageKw = params.thermalCapKwhPerK * Math.max(-0.8, Math.min(0.8, slopeCPerHr));
    const qReqKw = Math.max(0, qLossKw + qStorageKw);

    // Cold-start ramp fires ONLY after verified >= 20m idle (scaled smoothly by 1 - exp(-idle/45m)),
    // never spuriously at the first reading of a rolling 24h slice.
    const idleRefTs = lastActiveTs > 0 ? lastActiveTs : idleSinceTs;
    const idleMin = idleRefTs != null ? Math.max(0, (cur.ts - idleRefTs) / 60000) : 0;
    if (!isElectricDirect && idleMin >= 20 && gap >= 0.65 && (rampStartTs === 0 || (cur.ts - rampStartTs) > 30 * 60 * 1000)) {
      rampStartTs = cur.ts;
      rampIdleScale = 1 - Math.exp(-idleMin / 45);
    }
    const inColdRamp = !isElectricDirect && rampStartTs > 0 && (cur.ts - rampStartTs) <= 14 * 60 * 1000 && gap >= 0.5;

    let netKw = 0;
    let fuelKw = 0;
    let duty = 0;
    let regime = "off";

    const convertNetToFuel = (nKw, reg, loadR) => {
      if (isHeatPump) return nKw / computeHeatPumpCop(outC, flowC);
      if (isElectricDirect) return nKw;
      const eff = computeBoilerCondensingEfficiency(flowC, {
        controlType: specs.controlType,
        regime: reg,
        loadRatio: loadR,
      }) / 100;
      return nKw / eff;
    };

    if (inColdRamp) {
      const effRampMult = 1 + (specs.rampMultiplier - 1) * rampIdleScale;
      netKw = Math.min(specs.maxChKw, Math.max(qReqKw, params.warmupNetKw * effRampMult));
      fuelKw = convertNetToFuel(netKw, "cold_start", 1.0);
      duty = 1.0;
      regime = "ramp";
      lastActiveTs = cur.ts;
      idleSinceTs = null;
    } else if (gap > 0.15) {
      const bp = Math.max(0.5, specs.tpiBandwidthC);
      const alpha = Math.max(0, Math.min(1, (gap - 0.15) / Math.max(0.25, bp - 0.15)));
      // Monotonic blend bounded below by qReqKw so extreme cold never inverts power downward
      const blended = (1 - alpha) * qReqKw + alpha * params.warmupNetKw;
      netKw = Math.min(specs.maxChKw, Math.max(qReqKw, blended));
      if (netKw > 0.05) {
        const loadRatio = Math.min(1, netKw / specs.minChKw);
        fuelKw = convertNetToFuel(netKw, netKw < specs.minChKw ? "tpi_maintenance" : "nominal", loadRatio);
        duty = netKw >= specs.minChKw ? 1.0 : netKw / specs.minChKw;
        regime = alpha >= 0.35 ? "heatup" : "maintenance";
        if (netKw >= 0.3) {
          lastActiveTs = cur.ts;
          idleSinceTs = null;
        }
      }
    } else if (qReqKw > 0.05) {
      netKw = Math.min(specs.maxChKw, qReqKw);
      const loadRatio = Math.min(1, netKw / specs.minChKw);
      fuelKw = convertNetToFuel(netKw, "tpi_maintenance", loadRatio);
      duty = Math.min(1.0, netKw / specs.minChKw);
      regime = "maintenance";
      if (netKw >= 0.3) {
        lastActiveTs = cur.ts;
        idleSinceTs = null;
      }
    }

    if (fuelKw <= 0) continue;

    const stepFuelKwh = fuelKw * dtHr * specs.residualGain;
    const stepNetKwh = netKw * dtHr * specs.residualGain;
    netThermalKwh += stepNetKwh;
    effectiveBurnerMinutes += dtMin * duty;

    if (regime === "ramp") {
      rampKwh += stepFuelKwh;
      rampMinutes += dtMin;
    } else if (regime === "heatup") {
      heatupKwh += stepFuelKwh;
      heatupMinutes += dtMin;
    } else {
      maintenanceKwh += stepFuelKwh;
      maintenanceMinutes += dtMin;
    }

    const slot = Math.floor(cur.ts / slotMs) * slotMs;
    estBySlot.set(slot, (estBySlot.get(slot) || 0) + stepFuelKwh);
  }

  const totalGasKwh = rampKwh + heatupKwh + maintenanceKwh;
  const burnerHrs = effectiveBurnerMinutes / 60;
  const avgModulatedGasKw = burnerHrs > 0.05 ? totalGasKwh / burnerHrs : specs.warmupGasKw;
  const avgModulatedNetKw = burnerHrs > 0.05 ? netThermalKwh / burnerHrs : params.warmupNetKw;
  const effectiveEfficiencyPct = totalGasKwh > 0.05
    ? Math.round((netThermalKwh / totalGasKwh) * 100)
    : params.nominalEffPct;

  return {
    available: true,
    heatingSource: specs.heatingSource,
    totalGasKwh: Number(totalGasKwh.toFixed(2)),
    netThermalKwh: Number(netThermalKwh.toFixed(2)),
    rampKwh: Number(rampKwh.toFixed(2)),
    heatupKwh: Number(heatupKwh.toFixed(2)),
    maintenanceKwh: Number(maintenanceKwh.toFixed(2)),
    rampMinutes: Math.round(rampMinutes),
    heatupMinutes: Math.round(heatupMinutes),
    maintenanceMinutes: Math.round(maintenanceMinutes),
    effectiveBurnerMinutes: Math.round(effectiveBurnerMinutes),
    coveredHours: Number((coveredMinutes / 60).toFixed(1)),
    weekdayHours: Number((weekdayMinutes / 60).toFixed(2)),
    weekendHours: Number((weekendMinutes / 60).toFixed(2)),
    avgModulatedGasKw: Number(avgModulatedGasKw.toFixed(2)),
    avgModulatedNetKw: Number(avgModulatedNetKw.toFixed(2)),
    effectiveEfficiencyPct,
    derivedHtcWPerK: params.htcWPerK,
    thermalCapKwhPerK: params.thermalCapKwhPerK,
    htcSource: params.htcSource,
    rampMultiplier: specs.rampMultiplier,
    tpiBandwidthC: specs.tpiBandwidthC,
    residualGain: specs.residualGain,
    boilerSpecs: specs,
    estBySlot,
  };
}

function parseTariffTimestamp(raw) {
  if (raw === null || raw === undefined || raw === "") return NaN;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return NaN;
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const s = String(raw).trim();
  if (!s) return NaN;
  // Normalize space-separated ISO strings like "2026-01-15 00:00:00+01:00"
  const norm = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? s.replace(/\s+/, "T") : s;
  const parsed = Date.parse(norm);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function resolveHaTariffMultiplier(unitScale, attrs = {}, sampleValues = []) {
  const mode = String(unitScale || "auto").trim().toLowerCase();
  if (mode === "major_per_kwh") return 100;
  if (mode === "minor_per_kwh") return 1;

  if (attrs.price_in_cents === true) return 1;
  if (attrs.price_in_cents === false) return 100;

  const uRaw = String(attrs.unit_of_measurement || "").trim();
  const uLow = uRaw.toLowerCase();
  if (uLow) {
    // Explicit minor currency unit markers (p/kWh, c/kWh, ¢/kWh, ct/kWh, cents, pence, øre, öre, Rp/Rp.)
    if (
      uLow.includes("cent") ||
      uLow.includes("pence") ||
      uLow.includes("øre") ||
      uLow.includes("öre") ||
      uLow.includes("ore") ||
      uLow.includes("¢") ||
      /(?:^|[\s/])(?:p|c|ct|rp\.?)(?:\s*\/|\s|$)/i.test(uLow)
    ) {
      return 1;
    }
    // Explicit major currency unit markers (€/kWh, EUR/kWh, $/kWh, USD/kWh, AUD/kWh, kr/kWh, SEK/NOK/DKK/CHF/GBP)
    if (/[£€$]|\b(?:gbp|eur|usd|cad|aud|chf|sek|nok|dkk|kr)\b/i.test(uLow)) {
      return 100;
    }
  }

  // Fallback heuristic when unit_of_measurement is omitted: major currency prices (e.g. 0.25 EUR, 1.80 NOK) <= 3.0
  const maxAbs = sampleValues.reduce((m, v) => (Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0);
  return maxAbs > 0 && maxAbs <= 3.0 ? 100 : 1;
}

function startOfLocalDayMs(nowMs, timezone = null) {
  if (!timezone) return Math.floor(nowMs / 86400000) * 86400000;
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = fmt.formatToParts(new Date(nowMs));
    const get = (arr, t) => Number(arr.find((p) => p.type === t)?.value || 0);
    const utcMidnight = Date.UTC(get(parts, "year"), get(parts, "month") - 1, get(parts, "day"), 0, 0, 0);
    const pAtGuess = fmt.formatToParts(new Date(utcMidnight));
    const localAsUtc = Date.UTC(
      get(pAtGuess, "year"),
      get(pAtGuess, "month") - 1,
      get(pAtGuess, "day"),
      get(pAtGuess, "hour") % 24,
      get(pAtGuess, "minute"),
      0
    );
    return utcMidnight - (localAsUtc - utcMidnight);
  } catch {
    return Math.floor(nowMs / 86400000) * 86400000;
  }
}

function extractHaTariffSlotArrays(attrs = {}, nowMs = Date.now(), timezone = null) {
  const rawSlots = [];
  const pushArray = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const fromMs = parseTariffTimestamp(
        item.start ?? item.startsAt ?? item.start_time ?? item.valid_from ?? item.from ?? item.time ?? item.datetime ?? item.ts ?? item.nem_date
      );
      if (!Number.isFinite(fromMs)) continue;
      const rawEnd = parseTariffTimestamp(
        item.end ?? item.endsAt ?? item.end_time ?? item.valid_to ?? item.to
      );
      const rawDurMin = Number(item.duration ?? item.duration_minutes);
      const toMs = Number.isFinite(rawEnd) && rawEnd > fromMs
        ? rawEnd
        : (Number.isFinite(rawDurMin) && rawDurMin > 0 && rawDurMin <= 1440 ? fromMs + rawDurMin * 60000 : NaN);
      const rawPrice =
        item.value ??
        item.price ??
        item.total ??
        item.per_kwh ??
        item.value_inc_vat ??
        item.rate ??
        item.unit_price ??
        item.energy;
      if (rawPrice === null || rawPrice === undefined || rawPrice === "") continue;
      const numVal = Number(rawPrice);
      if (!Number.isFinite(numVal)) continue;
      rawSlots.push({ fromMs, toMs, rawVal: numVal });
    }
  };

  // Nord Pool, ENTSO-E, Tibber, Amber Electric, Octopus HA, and generic forecast attribute conventions
  for (const key of [
    "raw_today", "raw_tomorrow",
    "prices_today", "prices_tomorrow", "prices",
    "forecasts", "forecast",
    "rates", "data", "slots",
  ]) {
    pushArray(attrs[key]);
  }

  // Some Tibber / custom sensors put object arrays directly under `today` / `tomorrow`
  if (rawSlots.length === 0) {
    for (const key of ["today", "tomorrow"]) {
      if (Array.isArray(attrs[key]) && attrs[key].some((x) => x && typeof x === "object")) {
        pushArray(attrs[key]);
      }
    }
  }

  // Bare numeric hourly/half-hourly/quarterly arrays (`today: [0.12, ...]` / `tomorrow: [...]`) aligned to local midnight
  if (rawSlots.length === 0 && Array.isArray(attrs.today) && attrs.today.length > 0 && typeof attrs.today[0] === "number") {
    const startOfDay = startOfLocalDayMs(nowMs, timezone);
    const stepMs = attrs.today.length >= 90 ? 15 * 60000 : (attrs.today.length >= 44 ? 30 * 60000 : 60 * 60000);
    attrs.today.forEach((v, idx) => {
      const n = Number(v);
      if (Number.isFinite(n)) {
        rawSlots.push({ fromMs: startOfDay + idx * stepMs, toMs: startOfDay + (idx + 1) * stepMs, rawVal: n });
      }
    });
    if (attrs.tomorrow_valid !== false && Array.isArray(attrs.tomorrow) && attrs.tomorrow.length > 0 && typeof attrs.tomorrow[0] === "number") {
      // Advances by exact today length so 23h/25h DST days align tomorrow slot 0 to local midnight
      const startNext = startOfDay + attrs.today.length * stepMs;
      const stepNext = attrs.tomorrow.length >= 90 ? 15 * 60000 : (attrs.tomorrow.length >= 44 ? 30 * 60000 : 60 * 60000);
      attrs.tomorrow.forEach((v, idx) => {
        const n = Number(v);
        if (Number.isFinite(n)) {
          rawSlots.push({ fromMs: startNext + idx * stepNext, toMs: startNext + (idx + 1) * stepNext, rawVal: n });
        }
      });
    }
  }

  return rawSlots;
}

/**
 * Parse a Home Assistant dynamic price sensor (`raw_today`, `raw_tomorrow`, `prices`, `forecasts`, `data`)
 * emitted by Nord Pool, ENTSO-E, Tibber, Amber Electric, or custom HA integrations into normalized
 * minor-currency-unit slots for SQLite `tariff_rates` persistence and eMPC's 24h price vector.
 */
export function parseHaTariffEntityState(
  evt,
  { unitScale = "auto", nowMs = Date.now(), fuel = "electricity", timezone = null } = {}
) {
  if (!evt || typeof evt !== "object" || !evt.entityId) return null;
  const entityId = String(evt.entityId).trim().toLowerCase();
  const rawStateStr = String(evt.state ?? "").trim();
  const stateUnavailable = evt.missing || HA_TARIFF_UNAVAILABLE_STATES.has(rawStateStr.toLowerCase());
  const stateNum = stateUnavailable ? NaN : Number(rawStateStr);

  const attrs = evt.attributes && typeof evt.attributes === "object" ? evt.attributes : {};
  const rawSlots = extractHaTariffSlotArrays(attrs, nowMs, timezone);
  if (!Number.isFinite(stateNum) && rawSlots.length === 0) return null;

  const samples = rawSlots.map((s) => s.rawVal);
  if (Number.isFinite(stateNum)) samples.push(stateNum);
  const mult = resolveHaTariffMultiplier(unitScale, attrs, samples);

  // Deduplicate slots by start timestamp & sort chronologically
  // Bounds [-200, 2500] minor units/kWh support deep negative spot plunges and Nordic/NEM spikes (e.g. 6.50 NOK/kWh = 650 øre)
  const byStart = new Map();
  for (const s of rawSlots) {
    const ratePence = Math.max(-200, Math.min(2500, Number((s.rawVal * mult).toFixed(2))));
    byStart.set(s.fromMs, { fromMs: s.fromMs, toMs: s.toMs, ratePence });
  }
  const sorted = [...byStart.values()].sort((a, b) => a.fromMs - b.fromMs);

  // Infer default slot duration (15m / 30m / 60m) for integrations that omit explicit `end`
  const diffs = [];
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i].fromMs - sorted[i - 1].fromMs;
    if (d >= 5 * 60000 && d <= 120 * 60000) diffs.push(d);
  }
  diffs.sort((a, b) => a - b);
  const inferredSlotMs = diffs.length > 0 ? diffs[Math.floor(diffs.length / 2)] : 60 * 60000;

  const slots = sorted.map((s, idx) => {
    let toMs = s.toMs;
    if (!Number.isFinite(toMs) || toMs <= s.fromMs) {
      const nextFrom = idx + 1 < sorted.length ? sorted[idx + 1].fromMs : NaN;
      toMs = Number.isFinite(nextFrom) && nextFrom > s.fromMs && (nextFrom - s.fromMs) <= 4 * 3600000
        ? nextFrom
        : (s.fromMs + inferredSlotMs);
    }
    return { fromMs: s.fromMs, toMs, ratePence: s.ratePence };
  });

  const activeSlot = slots.find((s) => nowMs >= s.fromMs && nowMs < s.toMs) || null;
  const fallbackStateRate = Number.isFinite(stateNum)
    ? Math.max(-200, Math.min(2500, Number((stateNum * mult).toFixed(2))))
    : null;
  const unitRatePence = activeSlot?.ratePence ?? fallbackStateRate ?? slots[slots.length - 1]?.ratePence ?? null;
  if (unitRatePence === null) return null;

  const windowSlots = slots.filter((s) => s.toMs > nowMs - 3600000 && s.fromMs <= nowMs + 24 * 3600000);
  const distSource = (windowSlots.length >= 4 ? windowSlots : slots).map((s) => s.ratePence).sort((a, b) => a - b);
  const p30Pence = distSource.length >= 4 ? distSource[Math.floor(distSource.length * 0.3)] : null;
  const p80Pence = distSource.length >= 4 ? distSource[Math.floor(distSource.length * 0.8)] : null;

  const friendlyName = String(attrs.friendly_name || "").trim().slice(0, 64);
  return {
    entityId,
    product: `ha:${entityId}`,
    fuel,
    unitRatePence,
    source: friendlyName ? `HA Tariff (${friendlyName})` : `HA Tariff (${entityId})`,
    isDynamicElec: fuel === "electricity",
    slots,
    p30Pence,
    p80Pence,
    unitScaleApplied: mult === 100 ? "major_per_kwh" : "minor_per_kwh",
    fetchedAt: nowMs,
  };
}

export class EnergyCostService {
  constructor(getConfig, db = null, options = {}) {
    this.getConfig = getConfig;
    this.db = typeof db?.upsertTariffRates === "function" || typeof db?.getTariffRatesSince === "function"
      ? db
      : (db?.db ?? null);
    this.haBridge = options?.haBridge || null;
    this._haHandler = null;
    this.timer = null;
    this.liveTariff = null;
    this.liveGasTariff = null;
    this.liveElecTariff = null;
    if (this.haBridge) {
      this.attachHaBridge(this.haBridge);
    }
  }

  attachHaBridge(haBridge) {
    if (this.haBridge && this._haHandler) {
      this.haBridge.off?.("entity_state", this._haHandler);
    }
    this.haBridge = haBridge || null;
    this._haHandler = null;
    if (this.haBridge) {
      this._haHandler = (evt) => this.ingestHaTariffState(evt);
      this.haBridge.on?.("entity_state", this._haHandler);
      this.reconcileHaSubscriptions();
    }
  }

  reconcileHaSubscriptions() {
    if (!this.haBridge) return;
    const eCfg = this.getConfig?.()?.energy || {};
    if (eCfg.tariffMode !== "ha_tariff_sensor") {
      this.haBridge.setSubscribedEntities?.("ha_tariff", []);
      return;
    }
    const ht = eCfg.haTariff || {};
    const ids = [ht.entityId, ht.gasEntityId]
      .map((id) => String(id || "").trim().toLowerCase())
      .filter(Boolean);
    this.haBridge.setSubscribedEntities?.("ha_tariff", ids);
  }

  ingestHaTariffState(evt, nowMs = Date.now()) {
    const fullCfg = this.getConfig?.() || {};
    const eCfg = fullCfg.energy || {};
    if (eCfg.tariffMode !== "ha_tariff_sensor" || !evt?.entityId) return null;
    const ht = eCfg.haTariff || {};
    const eid = String(evt.entityId).trim().toLowerCase();
    const elecEnt = String(ht.entityId || "").trim().toLowerCase();
    const gasEnt = String(ht.gasEntityId || "").trim().toLowerCase();
    if (eid !== elecEnt && eid !== gasEnt) return null;

    const unitScale = ht.unitScale || "auto";
    const timezone = fullCfg.location?.timezone || "Europe/London";
    let result = null;
    if (elecEnt && eid === elecEnt) {
      const parsed = parseHaTariffEntityState(evt, { unitScale, nowMs, fuel: "electricity", timezone });
      if (parsed) {
        if (parsed.slots.length > 0) {
          this.db?.upsertTariffRates?.(
            parsed.product,
            "electricity",
            parsed.slots
              .filter((s) => Number.isFinite(s.toMs))
              .map((s) => ({ validFrom: s.fromMs, validTo: s.toMs, ratePence: s.ratePence }))
          );
        }
        this.liveElecTariff = parsed;
        this.liveTariff = parsed;
        result = parsed;
      }
    }
    if (gasEnt && eid === gasEnt) {
      const parsed = parseHaTariffEntityState(evt, { unitScale, nowMs, fuel: "gas", timezone });
      if (parsed) {
        if (parsed.slots.length > 0) {
          this.db?.upsertTariffRates?.(
            parsed.product,
            "gas",
            parsed.slots
              .filter((s) => Number.isFinite(s.toMs))
              .map((s) => ({ validFrom: s.fromMs, validTo: s.toMs, ratePence: s.ratePence }))
          );
        }
        this.liveGasTariff = parsed;
        if (!elecEnt) this.liveTariff = parsed;
        result = parsed;
      }
    }
    return result;
  }

  start() {
    if (this.haBridge && !this._haHandler) {
      this.attachHaBridge(this.haBridge);
    } else {
      this.reconcileHaSubscriptions();
    }
    this.refreshTariff().catch(() => {});
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.refreshTariff().catch(() => {});
    }, 3 * 60 * 60 * 1000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.haBridge && this._haHandler) {
      this.haBridge.off?.("entity_state", this._haHandler);
      this._haHandler = null;
    }
    if (this.haBridge) {
      this.haBridge.setSubscribedEntities?.("ha_tariff", []);
    }
  }

  async _resolveOctopusProduct(prefix, fallbackCode) {
    try {
      const res = await fetch("https://api.octopus.energy/v1/products/?is_variable=true&is_green=false&is_business=false&page_size=50", {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return fallbackCode;
      const json = await res.json();
      const match = (json.results || []).find((p) => String(p?.code || "").toUpperCase().startsWith(prefix));
      return match?.code || fallbackCode;
    } catch {
      return fallbackCode;
    }
  }

  async refreshTariff() {
    const eCfg = this.getConfig().energy || {};
    const mode = eCfg.tariffMode || "fixed";
    this.reconcileHaSubscriptions();

    if (mode === "ha_tariff_sensor") {
      const ht = eCfg.haTariff || {};
      const elecEnt = String(ht.entityId || "").trim().toLowerCase();
      const gasEnt = String(ht.gasEntityId || "").trim().toLowerCase();
      if (elecEnt && this.haBridge?.getEntityState) {
        const cached = this.haBridge.getEntityState(elecEnt);
        if (cached) this.ingestHaTariffState(cached);
      } else if (!elecEnt) {
        this.liveElecTariff = null;
      }
      if (gasEnt && this.haBridge?.getEntityState) {
        const cached = this.haBridge.getEntityState(gasEnt);
        if (cached) this.ingestHaTariffState(cached);
      } else if (!gasEnt) {
        this.liveGasTariff = null;
      }
      return this.liveElecTariff || this.liveGasTariff || null;
    }

    if (!["octopus", "octopus_agile", "octopus_cosy"].includes(mode)) {
      this.liveGasTariff = null;
      this.liveElecTariff = null;
      this.liveTariff = null;
      return null;
    }

    const region = String(eCfg.octopusRegion || "C").toUpperCase().replace(/[^A-Z]/g, "") || "C";

    if (mode === "octopus_agile" || mode === "octopus_cosy") {
      const configured = mode === "octopus_cosy" ? eCfg.octopusCosyProduct : eCfg.octopusAgileProduct;
      const defaultCode = mode === "octopus_cosy" ? "COSY-22-12-08" : "AGILE-24-10-01";
      let product = String(configured || defaultCode).replace(/[^A-Za-z0-9-]/g, "") || defaultCode;
      const fetchSlots = async (prod) => {
        const tariffCode = `E-1R-${prod}-${region}`;
        const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(prod)}/electricity-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=250`;
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        return { res, prod };
      };
      try {
        let { res, prod } = await fetchSlots(product);
        if (res.status === 404 && !configured) {
          product = await this._resolveOctopusProduct(mode === "octopus_cosy" ? "COSY-" : "AGILE-", defaultCode);
          ({ res, prod } = await fetchSlots(product));
        }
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
          this.db?.upsertTariffRates?.(
            prod,
            "electricity",
            slots.filter((s) => Number.isFinite(s.toMs)).map((s) => ({ validFrom: s.fromMs, validTo: s.toMs, ratePence: s.ratePence }))
          );
          const active = slots.find((s) => nowMs >= s.fromMs && nowMs < s.toMs) || slots[slots.length - 1];
          const recent48 = slots.slice(-48).map((s) => s.ratePence).sort((a, b) => a - b);
          this.liveElecTariff = {
            product: prod,
            unitRatePence: active.ratePence,
            source: `Octopus ${mode === "octopus_cosy" ? "Cosy" : "Agile"} (${region})`,
            isDynamicElec: true,
            slots,
            p30Pence: recent48.length ? recent48[Math.floor(recent48.length * 0.3)] : null,
            p80Pence: recent48.length ? recent48[Math.floor(recent48.length * 0.8)] : null,
            fetchedAt: nowMs,
          };
          this.liveTariff = this.liveElecTariff;
          return this.liveElecTariff;
        }
      } catch {}
      return this.liveElecTariff;
    }

    // Fetch Octopus Tracker Gas unit rates (last 30 days so historical meter billing uses exact day rates)
    const product = String(eCfg.octopusProduct || "SILVER-24-12-31").replace(/[^A-Za-z0-9-]/g, "");
    const tariffCode = `G-1R-${product}-${region}`;
    const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/gas-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=35`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const nowMs = Date.now();
      const slots = (json.results || [])
        .filter((r) => Number.isFinite(Number(r.value_inc_vat)))
        .map((r) => ({
          fromMs: r.valid_from ? Date.parse(r.valid_from) : -Infinity,
          toMs: r.valid_to ? Date.parse(r.valid_to) : Infinity,
          ratePence: Number(Number(r.value_inc_vat).toFixed(2)),
        }))
        .filter((s) => Number.isFinite(s.fromMs))
        .sort((a, b) => a.fromMs - b.fromMs);

      if (slots.length > 0) {
        this.db?.upsertTariffRates?.(
          product,
          "gas",
          slots.filter((s) => Number.isFinite(s.toMs)).map((s) => ({ validFrom: s.fromMs, validTo: s.toMs, ratePence: s.ratePence }))
        );
        const matched = slots.find((s) => nowMs >= s.fromMs && nowMs < s.toMs) || slots[slots.length - 1];
        this.liveGasTariff = {
          product,
          unitRatePence: matched.ratePence,
          source: `Octopus ${product} (Region ${region})`,
          isDynamicElec: false,
          slots,
          validFromMs: Number.isFinite(matched.fromMs) ? matched.fromMs : null,
          validToMs: Number.isFinite(matched.toMs) ? matched.toMs : null,
          fetchedAt: nowMs,
        };
        this.liveTariff = this.liveGasTariff;
        return this.liveGasTariff;
      }
    } catch {}
    return this.liveGasTariff;
  }

  getActiveElectricityBand(dateObj = new Date()) {
    const cfg = this.getConfig();
    const tou = cfg.energy?.tou || {};
    if (!tou.enabled && cfg.energy?.tariffMode !== "tou_static") return null;

    const tz = cfg.location?.timezone || "Europe/London";
    let parts;
    try {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(dateObj);
    } catch {
      parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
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

    const loc = resolveLocale(cfg);
    const fmtRate = (v) => formatMinorRate(v, loc, { decimals: Number.isInteger(v) ? 0 : 1, unit: "" });

    let band = "amber";
    let label = "Amber (Standard)";
    let ratePence = amberRate;
    let nextLabel = "";

    if (inRange(mins, gStart, gEnd)) {
      band = "green";
      label = "Green (Off-Peak)";
      ratePence = greenRate;
      nextLabel = `Amber (${fmtRate(amberRate)}) at ${tou.greenEnd || "06:00"}`;
    } else if (inRange(mins, rStart, rEnd)) {
      band = "red";
      label = "Red (Peak)";
      ratePence = redRate;
      nextLabel = `Amber (${fmtRate(amberRate)}) at ${tou.redEnd || "19:00"} · Green (${fmtRate(greenRate)}) at ${tou.greenStart || "23:00"}`;
    } else if (mins < rStart) {
      nextLabel = `Red Peak (${fmtRate(redRate)}) at ${tou.redStart || "16:00"}`;
    } else {
      nextLabel = `Green Off-Peak (${fmtRate(greenRate)}) at ${tou.greenStart || "23:00"}`;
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

  _lookupPersistedSlot(product, fuel, atMs) {
    if (!this.db?.getTariffRatesSince || !product || !Number.isFinite(atMs)) return null;
    const rows = this.db.getTariffRatesSince(product, fuel, atMs - 86400 * 1000);
    const hit = rows.find((s) => atMs >= s.validFrom && atMs < s.validTo);
    return hit ? hit.ratePence : null;
  }

  _loadPersistedHaSlots(product, fuel, atMs) {
    if (!this.db?.getTariffRatesSince || !product || !Number.isFinite(atMs)) {
      return { slots: [], p30Pence: null, p80Pence: null };
    }
    const rows = this.db.getTariffRatesSince(product, fuel, atMs - 3600 * 1000) || [];
    const slots = rows
      .filter((r) => Number.isFinite(r?.validFrom) && Number.isFinite(r?.validTo) && Number.isFinite(r?.ratePence))
      .map((r) => ({ fromMs: r.validFrom, toMs: r.validTo, ratePence: r.ratePence }));
    const win = slots.filter((s) => s.toMs > atMs - 3600000 && s.fromMs <= atMs + 24 * 3600000);
    const dist = (win.length >= 4 ? win : slots).map((s) => s.ratePence).sort((a, b) => a - b);
    return {
      slots,
      p30Pence: dist.length >= 4 ? dist[Math.floor(dist.length * 0.3)] : null,
      p80Pence: dist.length >= 4 ? dist[Math.floor(dist.length * 0.8)] : null,
    };
  }

  // Strictly returns the gas unit rate for any historical or current timestamp
  getActiveGasUnitRatePence(dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    const atMs = dateObj instanceof Date ? dateObj.getTime() : Number(dateObj);
    if (eCfg.tariffMode === "ha_tariff_sensor") {
      const gasEnt = String(eCfg.haTariff?.gasEntityId || "").trim().toLowerCase();
      if (gasEnt) {
        const product = `ha:${gasEnt}`;
        const liveSlots = this.liveGasTariff?.product === product && Array.isArray(this.liveGasTariff?.slots)
          ? this.liveGasTariff.slots
          : [];
        const hydrated = liveSlots.length === 0 ? this._loadPersistedHaSlots(product, "gas", atMs) : null;
        const slots = liveSlots.length > 0 ? liveSlots : (hydrated?.slots || []);
        const hit = Number.isFinite(atMs) ? slots.find((s) => atMs >= s.fromMs && atMs < s.toMs) : null;
        const persisted = !hit ? this._lookupPersistedSlot(product, "gas", atMs) : null;
        const liveFallback = this.liveGasTariff?.product === product ? this.liveGasTariff.unitRatePence : null;
        const rate = hit?.ratePence ?? persisted ?? liveFallback ?? null;
        if (rate != null) {
          return {
            unitRatePence: rate,
            source: this.liveGasTariff?.source || `HA Tariff (${gasEnt})`,
            isDynamicElec: false,
            slots,
            p30Pence: this.liveGasTariff?.p30Pence ?? hydrated?.p30Pence ?? null,
            p80Pence: this.liveGasTariff?.p80Pence ?? hydrated?.p80Pence ?? null,
          };
        }
      }
    }
    if (eCfg.tariffMode === "octopus") {
      const product = this.liveGasTariff?.product || String(eCfg.octopusProduct || "SILVER-24-12-31").replace(/[^A-Za-z0-9-]/g, "");
      const slots = Array.isArray(this.liveGasTariff?.slots) ? this.liveGasTariff.slots : [];
      const hit = Number.isFinite(atMs) ? slots.find((s) => atMs >= s.fromMs && atMs < s.toMs) : null;
      const persisted = !hit && product
        ? this._lookupPersistedSlot(product, "gas", atMs)
        : null;
      const rate = hit?.ratePence ?? persisted ?? this.liveGasTariff?.unitRatePence ?? null;
      if (rate != null) {
        return {
          unitRatePence: rate,
          source: this.liveGasTariff?.source || `Octopus ${product} (cached)`,
          isDynamicElec: false,
          p30Pence: null,
          p80Pence: null,
        };
      }
    }
    return {
      unitRatePence: Number(eCfg.unitRatePence ?? 6.24),
      source: "Fixed tariff",
      isDynamicElec: false,
      p30Pence: null,
      p80Pence: null,
    };
  }

  // Resolves the electricity unit rate at any timestamp from live/SQLite HA tariff, Agile/Cosy slots, or ToU bands
  getActiveElectricityUnitRatePence(dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    const atMs = dateObj instanceof Date ? dateObj.getTime() : Number(dateObj);
    if (eCfg.tariffMode === "ha_tariff_sensor") {
      const elecEnt = String(eCfg.haTariff?.entityId || "").trim().toLowerCase();
      if (elecEnt) {
        const product = `ha:${elecEnt}`;
        const liveSlots = this.liveElecTariff?.product === product && Array.isArray(this.liveElecTariff?.slots)
          ? this.liveElecTariff.slots
          : [];
        const hydrated = liveSlots.length === 0 ? this._loadPersistedHaSlots(product, "electricity", atMs) : null;
        const slots = liveSlots.length > 0 ? liveSlots : (hydrated?.slots || []);
        const slot = Number.isFinite(atMs) ? slots.find((s) => atMs >= s.fromMs && atMs < s.toMs) : null;
        const persisted = !slot ? this._lookupPersistedSlot(product, "electricity", atMs) : null;
        const liveFallback = this.liveElecTariff?.product === product ? this.liveElecTariff.unitRatePence : null;
        const rate = slot?.ratePence ?? persisted ?? liveFallback ?? null;
        if (rate != null) {
          return {
            unitRatePence: rate,
            source: this.liveElecTariff?.source || `HA Tariff (${elecEnt})`,
            isDynamicElec: true,
            slots,
            p30Pence: this.liveElecTariff?.p30Pence ?? hydrated?.p30Pence ?? null,
            p80Pence: this.liveElecTariff?.p80Pence ?? hydrated?.p80Pence ?? null,
          };
        }
      }
    }
    if (["octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode)) {
      const defaultCode = eCfg.tariffMode === "octopus_cosy" ? "COSY-22-12-08" : "AGILE-24-10-01";
      const configured = eCfg.tariffMode === "octopus_cosy" ? eCfg.octopusCosyProduct : eCfg.octopusAgileProduct;
      const product = this.liveElecTariff?.product || String(configured || defaultCode).replace(/[^A-Za-z0-9-]/g, "") || defaultCode;
      const slots = Array.isArray(this.liveElecTariff?.slots) ? this.liveElecTariff.slots : [];
      const slot = Number.isFinite(atMs) ? slots.find((s) => atMs >= s.fromMs && atMs < s.toMs) : null;
      const persisted = !slot && product
        ? this._lookupPersistedSlot(product, "electricity", atMs)
        : null;
      const rate = slot?.ratePence ?? persisted ?? this.liveElecTariff?.unitRatePence ?? null;
      if (rate != null) {
        return {
          unitRatePence: rate,
          source: this.liveElecTariff?.source || `Octopus ${eCfg.tariffMode === "octopus_cosy" ? "Cosy" : "Agile"} (cached)`,
          isDynamicElec: true,
          slots,
          p30Pence: this.liveElecTariff?.p30Pence ?? null,
          p80Pence: this.liveElecTariff?.p80Pence ?? null,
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
    const isElectricHeat = eCfg.heatingSource === "heat_pump" || eCfg.heatingSource === "electric_direct";
    const isFixedMode = !eCfg.tariffMode || eCfg.tariffMode === "fixed";
    const hasExplicitUnitRate = eCfg.unitRatePence != null && eCfg.unitRatePence !== "" && Number.isFinite(Number(eCfg.unitRatePence)) && Number(eCfg.unitRatePence) > 0;
    if (isElectricHeat && isFixedMode && hasExplicitUnitRate) {
      return {
        unitRatePence: Number(eCfg.unitRatePence),
        source: "Fixed electricity tariff",
        isDynamicElec: false,
        p30Pence: null,
        p80Pence: null,
      };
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
    if (
      eCfg.heatingSource === "heat_pump" ||
      eCfg.heatingSource === "electric_direct" ||
      ["tou_static", "octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode) ||
      (eCfg.tariffMode === "ha_tariff_sensor" && eCfg.haTariff?.entityId && !eCfg.haTariff?.gasEntityId)
    ) {
      return this.getActiveElectricityUnitRatePence(dateObj);
    }
    return this.getActiveGasUnitRatePence(dateObj);
  }

  computeEnergySummary({
    summary,
    readings,
    thermal,
    hours = 24,
    sinceMs = null,
    untilMs = null,
    boilerTelemetryBySlot = null,
  }) {
    const fullCfg = this.getConfig();
    const eCfg = fullCfg.energy || {};
    const flatProfile = fullCfg.flatProfile || {};
    const specs = resolveBoilerSpecs(eCfg);
    const isElectricHeating = specs.heatingSource === "heat_pump" || specs.heatingSource === "electric_direct";
    const activeFuelTariff = isElectricHeating
      ? this.getActiveElectricityUnitRatePence()
      : this.getActiveGasUnitRatePence();
    const { unitRatePence, source } = activeFuelTariff;
    const boilerKw = Math.max(1.5, Math.min(35, Number(eCfg.boilerOutputKw ?? 5.5)));
    const loc = resolveLocale(fullCfg);
    const currency = loc.symbol;
    const haStandingOverride =
      eCfg.tariffMode === "ha_tariff_sensor" &&
      eCfg.haTariff?.standingChargePence != null &&
      (isElectricHeating || Boolean(eCfg.haTariff?.gasEntityId))
        ? Number(eCfg.haTariff.standingChargePence)
        : null;
    const standingPencePerDay = Math.max(
      0,
      Number(haStandingOverride ?? (isElectricHeating ? (eCfg.tou?.standingChargePence ?? 36.0) : (eCfg.standingChargePence ?? 31.6)))
    );
    const days = Math.max(0.25, Number(hours || 24) / 24);

    const sim = simulateModulatingBoiler({
      readings,
      flatProfile,
      energyCfg: eCfg,
      thermal,
      timezone: fullCfg.location?.timezone || "Europe/London",
    });

    const inferredMinutes = summary?.heatingMinutes || 0;
    let effectiveBurnerMinutes = sim.available
      ? sim.effectiveBurnerMinutes
      : inferredMinutes;

    let estKwh = sim.available
      ? sim.totalGasKwh
      : Number(((inferredMinutes / 60) * boilerKw).toFixed(2));
    let estCostPence = 0;
    let effectiveUnitRatePence = unitRatePence;
    let dhwKwh = null;
    let dhwCost = null;
    let dhwMinutes = 0;
    let boilerTotalKwh = null;
    let boilerTotalCost = null;
    let consumptionSource = "estimated";
    let boilerCoveragePct = 0;
    let boilerMeasuredHours = 0;
    let boilerAvgEfficiencyPct = null;
    let effPct = sim.available
      ? sim.effectiveEfficiencyPct
      : (thermal?.estimatedEfficiencyPct ?? 91);

    const coveredDays = sim.available && sim.coveredHours > 0
      ? Math.max(0.1, sim.coveredHours / 24)
      : days;
    let nonHeatingEstKwh = isElectricHeating
      ? 0
      : sim.available && (sim.weekdayHours + sim.weekendHours) > 0
        ? Number(((sim.weekdayHours / 24) * specs.nonHeatingWeekdayKwhPerDay + (sim.weekendHours / 24) * specs.nonHeatingWeekendKwhPerDay).toFixed(2))
        : Number((specs.nonHeatingBaseKwhPerDay * coveredDays).toFixed(2));
    let estTotalHouseholdGasKwh = 0;
    let estTotalHouseholdGasCostGbp = 0;

    let usedBoilerBlend = false;
    if (!isElectricHeating && boilerTelemetryBySlot instanceof Map && boilerTelemetryBySlot.size > 0) {
      const SLOT_MS = 30 * 60 * 1000;
      // Derive deterministic [winStartMs, winEndMs] without relying on un-passed Date.now()
      let maxObservedTs = null;
      let minObservedTs = null;
      if (Array.isArray(readings) && readings.length > 0) {
        const firstR = Number(readings[0]?.ts);
        const lastR = Number(readings[readings.length - 1]?.ts);
        if (Number.isFinite(firstR)) minObservedTs = firstR;
        if (Number.isFinite(lastR)) maxObservedTs = lastR;
      }
      for (const slotTs of boilerTelemetryBySlot.keys()) {
        const s = Number(slotTs);
        if (!Number.isFinite(s)) continue;
        if (minObservedTs == null || s < minObservedTs) minObservedTs = s;
        if (maxObservedTs == null || s + SLOT_MS > maxObservedTs) maxObservedTs = s + SLOT_MS;
      }
      const winEndMs = untilMs != null && Number.isFinite(Number(untilMs))
        ? Number(untilMs)
        : (maxObservedTs != null
            ? maxObservedTs
            : ((sinceMs != null && Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : 0) + Number(hours || 24) * 3600000));
      const winStartMs = sinceMs != null && Number.isFinite(Number(sinceMs))
        ? Number(sinceMs)
        : (winEndMs - Number(hours || 24) * 3600000);
      const windowSpanMs = Math.max(60000, winEndMs - winStartMs);

      const slotKeys = new Set();
      if (sim.available && sim.estBySlot instanceof Map) {
        for (const s of sim.estBySlot.keys()) {
          if (s + SLOT_MS > winStartMs && s < winEndMs) slotKeys.add(s);
        }
      }
      for (const s of boilerTelemetryBySlot.keys()) {
        if (s + SLOT_MS > winStartMs && s < winEndMs) slotKeys.add(s);
      }

      let boilerMeasuredSlots = 0;
      let boilerCoveredMs = 0;
      let boilerChKwh = 0;
      let boilerChNetKwh = 0;
      let boilerChCostPence = 0;
      let boilerChBurnMs = 0;
      let boilerDhwKwh = 0;
      let boilerDhwCostPence = 0;
      let boilerDhwBurnMs = 0;
      let simUncoveredChKwh = 0;
      let simUncoveredChCostPence = 0;

      for (const slotTs of slotKeys) {
        const effStart = Math.max(slotTs, winStartMs);
        const effEnd = Math.min(slotTs + SLOT_MS, winEndMs);
        const slotSpanMs = Math.max(0, effEnd - effStart);
        if (slotSpanMs <= 0) continue;

        const bt = boilerTelemetryBySlot.get(slotTs);
        const minCoverMs = slotSpanMs >= 29 * 60 * 1000
          ? 20 * 60 * 1000
          : Math.min(20 * 60 * 1000, Math.max(60000, slotSpanMs * 0.6));
        const slotCovered = Boolean(bt && Number(bt.coveredMs || 0) >= minCoverMs);

        const slotTariff = this.getActiveGasUnitRatePence(new Date(slotTs));
        const rate = Number.isFinite(slotTariff?.unitRatePence) ? slotTariff.unitRatePence : unitRatePence;

        if (slotCovered) {
          boilerMeasuredSlots++;
          boilerCoveredMs += slotSpanMs;
          const chKwhSlot = Math.max(0, Number(bt.chKwhEst || 0));
          const chNetSlot = Math.max(0, Number(bt.chNetKwhEst || 0));
          const dhwKwhSlot = Math.max(0, Number(bt.dhwKwhEst || 0));
          boilerChKwh += chKwhSlot;
          boilerChNetKwh += chNetSlot;
          boilerChCostPence += chKwhSlot * rate;
          boilerChBurnMs += Math.max(0, Number(bt.chBurnMs || 0));
          boilerDhwKwh += dhwKwhSlot;
          boilerDhwCostPence += dhwKwhSlot * rate;
          boilerDhwBurnMs += Math.max(0, Number(bt.dhwBurnMs || 0));
        } else if (sim.available && sim.estBySlot instanceof Map) {
          const simKwhSlot = Math.max(0, Number(sim.estBySlot.get(slotTs) || 0));
          simUncoveredChKwh += simKwhSlot;
          simUncoveredChCostPence += simKwhSlot * rate;
        }
      }

      if (boilerMeasuredSlots > 0) {
        usedBoilerBlend = true;
        const boilerCoveredHours = boilerCoveredMs / 3600000;
        boilerMeasuredHours = Number(boilerCoveredHours.toFixed(1));
        boilerCoveragePct = Math.round(Math.max(0, Math.min(100, (boilerCoveredMs / windowSpanMs) * 100)));
        consumptionSource = boilerCoveragePct >= 90 ? "boiler_bus" : "hybrid";

        let totalChKwh = boilerChKwh + simUncoveredChKwh;
        let totalChCostPence = boilerChCostPence + simUncoveredChCostPence;
        if (!sim.available) {
          const uncoveredFrac = Math.max(0, 1 - boilerCoveragePct / 100);
          const fallbackUncoveredCh = ((inferredMinutes / 60) * boilerKw) * uncoveredFrac;
          totalChKwh = boilerChKwh + fallbackUncoveredCh;
          totalChCostPence = boilerChCostPence + fallbackUncoveredCh * unitRatePence;
        }

        estKwh = Number(totalChKwh.toFixed(2));
        estCostPence = totalChCostPence;
        effectiveUnitRatePence = totalChKwh > 0 ? totalChCostPence / totalChKwh : unitRatePence;

        dhwKwh = Number(boilerDhwKwh.toFixed(2));
        dhwCost = Number((boilerDhwCostPence / 100).toFixed(2));
        dhwMinutes = Math.round(boilerDhwBurnMs / 60000);
        boilerTotalKwh = Number((estKwh + dhwKwh).toFixed(2));
        boilerTotalCost = Number((Number((estCostPence / 100).toFixed(2)) + dhwCost).toFixed(2));

        // Combine measured CH burn minutes on covered slots with prorated simulator minutes on uncovered slots
        const measuredChMin = boilerChBurnMs / 60000;
        let uncoveredBurnMin = 0;
        if (sim.available && sim.totalGasKwh > 0.01) {
          const simUncoveredFrac = Math.max(0, Math.min(1, simUncoveredChKwh / sim.totalGasKwh));
          uncoveredBurnMin = sim.effectiveBurnerMinutes * simUncoveredFrac;
        } else {
          uncoveredBurnMin = (sim.available ? sim.effectiveBurnerMinutes : inferredMinutes) * Math.max(0, 1 - boilerCoveragePct / 100);
        }
        effectiveBurnerMinutes = Math.round(measuredChMin + uncoveredBurnMin);

        // Household non-heating gas: measured DHW + pro-rata hob on covered hours + baseline on uncovered hours
        const windowHours = windowSpanMs / 3600000;
        const totalWindowHours = sim.available && sim.coveredHours > 0
          ? Math.max(boilerCoveredHours, sim.coveredHours)
          : Math.max(boilerCoveredHours, windowHours);
        const uncoveredHours = Math.max(0, totalWindowHours - boilerCoveredHours);
        const hobAllowance = Number(specs.hobAllowanceKwhPerDay ?? (specs.hasGasHobOrOven ? 1.8 : 0));
        const hobCoveredKwh = specs.hasGasHobOrOven && Number.isFinite(hobAllowance)
          ? (boilerCoveredHours / 24) * hobAllowance
          : 0;
        let uncoveredNonHeatKwh = 0;
        if (uncoveredHours > 0) {
          if (sim.available && (sim.weekdayHours + sim.weekendHours) > 0) {
            const simNonHeatPerHr = ((sim.weekdayHours / 24) * specs.nonHeatingWeekdayKwhPerDay + (sim.weekendHours / 24) * specs.nonHeatingWeekendKwhPerDay) / (sim.weekdayHours + sim.weekendHours);
            uncoveredNonHeatKwh = uncoveredHours * simNonHeatPerHr;
          } else {
            uncoveredNonHeatKwh = (uncoveredHours / 24) * specs.nonHeatingBaseKwhPerDay;
          }
        }
        nonHeatingEstKwh = Number((boilerDhwKwh + hobCoveredKwh + uncoveredNonHeatKwh).toFixed(2));
        estTotalHouseholdGasKwh = Number((estKwh + nonHeatingEstKwh).toFixed(2));
        estTotalHouseholdGasCostGbp = Number(((estCostPence + boilerDhwCostPence + (hobCoveredKwh + uncoveredNonHeatKwh) * effectiveUnitRatePence) / 100).toFixed(2));

        // Measured condensing efficiency blended with uncovered simulated CH share
        if (boilerChKwh > 0.05 && boilerChNetKwh > 0) {
          boilerAvgEfficiencyPct = Math.round(Math.max(72, Math.min(99, (boilerChNetKwh / boilerChKwh) * 100)));
          const simEffPct = sim.available ? sim.effectiveEfficiencyPct : (thermal?.estimatedEfficiencyPct ?? 91);
          effPct = Math.round((boilerChKwh * boilerAvgEfficiencyPct + simUncoveredChKwh * simEffPct) / Math.max(0.01, boilerChKwh + simUncoveredChKwh));
        }
      }
    }

    if (!usedBoilerBlend) {
      if (sim.available && sim.estBySlot instanceof Map && sim.estBySlot.size > 0) {
        let slotKwhSum = 0;
        for (const [slotTs, slotKwh] of sim.estBySlot.entries()) {
          if (!Number.isFinite(slotKwh) || slotKwh <= 0) continue;
          const slotTariff = isElectricHeating
            ? this.getActiveElectricityUnitRatePence(new Date(slotTs))
            : this.getActiveGasUnitRatePence(new Date(slotTs));
          const rate = Number.isFinite(slotTariff?.unitRatePence) ? slotTariff.unitRatePence : unitRatePence;
          estCostPence += slotKwh * rate;
          slotKwhSum += slotKwh;
        }
        if (slotKwhSum > 0) {
          effectiveUnitRatePence = estCostPence / slotKwhSum;
        }
      } else {
        estCostPence = estKwh * unitRatePence;
      }
      estTotalHouseholdGasKwh = Number((estKwh + nonHeatingEstKwh).toFixed(2));
      estTotalHouseholdGasCostGbp = Number(((estCostPence + nonHeatingEstKwh * effectiveUnitRatePence) / 100).toFixed(2));
    }

    const estCost = Number((estCostPence / 100).toFixed(2));
    const standingChargeGbp = Number(((standingPencePerDay * days) / 100).toFixed(2));
    const totalWithStandingGbp = Number((estCost + standingChargeGbp).toFixed(2));

    const burnerHours = (effectiveBurnerMinutes + dhwMinutes) / 60;
    const activeElec = this.getActiveElectricityUnitRatePence();
    const avgElecPence = activeElec?.unitRatePence ?? 25.0;
    const standbyHours = Math.max(0, Number(hours || 24) - burnerHours);
    const pumpKw = (specs.pumpWatts || 40) / 1000;
    const standbyKw = (specs.standbyWatts || 2) / 1000;
    const auxElecKwh = isElectricHeating ? 0 : Number((burnerHours * pumpKw + standbyHours * standbyKw).toFixed(3));
    const auxElecCostGbp = Number(((auxElecKwh * avgElecPence) / 100).toFixed(2));

    const baselineEffPct = isElectricHeating ? 100 : 84;
    const condensingFraction = !isElectricHeating && effPct > baselineEffPct
      ? Math.max(0, (effPct - baselineEffPct) / effPct)
      : 0;
    const baselineKwhIf70C = condensingFraction > 0 ? estKwh / (1 - condensingFraction) : estKwh;
    const condensingSavedKwh = Math.max(0, baselineKwhIf70C - estKwh);
    const condensingSavedGbp = Number(((condensingSavedKwh * effectiveUnitRatePence) / 100).toFixed(2));

    // Compute physics-grounded automation savings (only when outdoor air is actually cold enough to require heat!)
    let savedAwayMin = 0;
    let savedWindowMin = 0;
    let savedOptimalStopMin = 0;
    let automationSavedKwh = 0;
    const htcKwPerK = (sim.available ? sim.derivedHtcWPerK : 90) / 1000;
    const nomEff = Math.max(0.75, effPct / 100);
    const schedDayC = Number(fullCfg.temperatures?.dayC ?? 21);

    if (Array.isArray(readings) && readings.length > 1) {
      const maxGapMin = estimateAdaptiveMaxGapMin(readings);
      for (let i = 1; i < readings.length; i++) {
        const r = readings[i];
        const dtMin = Math.min((r.ts - readings[i - 1].ts) / 60000, maxGapMin);
        if (dtMin <= 0) continue;
        const dtHr = dtMin / 60;
        const outC = Number.isFinite(r.outdoor_c) ? r.outdoor_c : null;
        const inC = Number.isFinite(r.indoor_c) ? r.indoor_c : schedDayC;
        const needsHeatOutside = outC === null || outC < schedDayC - 2.0;

        if (r.reason === "away") {
          savedAwayMin += dtMin;
          if (needsHeatOutside) {
            const avoidedDt = Math.max(0, schedDayC - inC);
            automationSavedKwh += (htcKwPerK * Math.max(1.0, avoidedDt) * dtHr) / nomEff;
          }
        } else if (r.reason === "open_window") {
          savedWindowMin += dtMin;
          if (needsHeatOutside) {
            // Open window avoids full-blast boiler firing into an open draught (~60% of warmup power)
            automationSavedKwh += (boilerKw * 0.6) * dtHr;
          }
        } else if (r.reason === "optimal_stop") {
          savedOptimalStopMin += dtMin;
          if (needsHeatOutside) {
            const deltaT = outC != null ? Math.max(0, inC - outC) : 10;
            automationSavedKwh += (htcKwPerK * deltaT * dtHr) / nomEff;
          }
        }
      }
    } else if (summary) {
      savedAwayMin = summary.awayMinutes || 0;
      savedWindowMin = summary.windowPausedMinutes || 0;
      savedOptimalStopMin = summary.optimalStopMinutes || 0;
      const avgOut = summary.avgOutdoorC;
      if (avgOut == null || avgOut < schedDayC - 2.0) {
        const deltaT = avgOut != null ? Math.max(2, schedDayC - avgOut) : 10;
        const maintKw = (htcKwPerK * deltaT) / nomEff;
        automationSavedKwh =
          (savedAwayMin / 60) * maintKw * 0.35 +
          (savedWindowMin / 60) * boilerKw * 0.6 +
          (savedOptimalStopMin / 60) * maintKw;
      }
    }

    const automationSavedGbp = Number(((automationSavedKwh * effectiveUnitRatePence) / 100).toFixed(2));
    const totalSavedGbp = Number((condensingSavedGbp + automationSavedGbp).toFixed(2));

    return {
      currency,
      currencyCode: loc.currency,
      heatingSource: specs.heatingSource,
      unitRatePence,
      tariffSource: source,
      boilerOutputKw: boilerKw,
      modelMode: sim.available ? "3_regime_modulation" : "flat_kw_fallback",
      boilerSpecs: {
        preset: specs.preset,
        label: specs.label,
        controlType: specs.controlType,
        heatingSource: specs.heatingSource,
        minChKw: specs.minChKw,
        maxChKw: specs.maxChKw,
        maxDhwKw: specs.maxDhwKw,
        modulationRatio: specs.modulationRatio,
        hasGasHobOrOven: specs.hasGasHobOrOven,
      },
      regimes: sim.available
        ? {
            rampKwh: sim.rampKwh,
            heatupKwh: sim.heatupKwh,
            maintenanceKwh: sim.maintenanceKwh,
            rampMinutes: sim.rampMinutes,
            heatupMinutes: sim.heatupMinutes,
            maintenanceMinutes: sim.maintenanceMinutes,
            effectiveBurnerMinutes: sim.effectiveBurnerMinutes,
            avgModulatedGasKw: sim.avgModulatedGasKw,
            avgModulatedNetKw: sim.avgModulatedNetKw,
            effectiveEfficiencyPct: sim.effectiveEfficiencyPct,
            derivedHtcWPerK: sim.derivedHtcWPerK,
            htcSource: sim.htcSource,
            rampMultiplier: sim.rampMultiplier,
            tpiBandwidthC: sim.tpiBandwidthC,
            residualGain: sim.residualGain,
          }
        : null,
      heatingMinutes: inferredMinutes,
      effectiveBurnerMinutes,
      estKwh,
      estCost,
      dhwKwh,
      dhwCost,
      dhwMinutes,
      boilerTotalKwh,
      boilerTotalCost,
      consumptionSource,
      boilerCoveragePct,
      boilerMeasuredHours,
      boilerAvgEfficiencyPct,
      nonHeatingEstKwh,
      estTotalHouseholdGasKwh,
      estTotalHouseholdGasCostGbp,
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
