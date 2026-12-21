/**
 * Unbound Heat: UK Gas & Electricity Cost/Savings Estimator, 3-Regime Boiler Modulation
 * & RC Thermal-Balance Engine, and Dew-Point / Condensation Physics.
 * Supports fixed p/kWh tariffs, 3-band static Time-of-Use electricity tariffs,
 * live Octopus Energy UK Tracker gas, and cached half-hourly Agile / Cosy electricity slots.
 */
import { BOILER_PRESETS, WALL_CONSTRUCTION_PRESETS } from "./config.mjs";
import { computeWindHeatLossMultiplier } from "./weather.mjs";

export function resolveWallConstruction(wallConstruction = "insulated") {
  const key = wallConstruction && wallConstruction in WALL_CONSTRUCTION_PRESETS
    ? wallConstruction
    : "insulated";
  return { key, ...WALL_CONSTRUCTION_PRESETS[key] };
}

const MAGNUS_A = 17.625;
const MAGNUS_B = 243.04;

function calcDewPointC(tempC, humidityPct) {
  const rh = Math.max(1, Math.min(100, humidityPct));
  const gamma = (MAGNUS_A * tempC) / (MAGNUS_B + tempC) + Math.log(rh / 100);
  return Number(((MAGNUS_B * gamma) / (MAGNUS_A - gamma)).toFixed(1));
}

// Alduchov & Eskridge (1996) Magnus saturation vapour pressure & dew-point calculation
export function computeAirHealth({
  indoorC,
  humidityPct,
  outdoorC,
  outdoorHumidityPct = null,
  isTopFloor = true,
  wallConstruction = "insulated",
}) {
  if (!Number.isFinite(indoorC) || !Number.isFinite(humidityPct)) {
    return null;
  }
  const rh = Math.max(1, Math.min(100, humidityPct));
  const dewPointC = calcDewPointC(indoorC, rh);

  // Outdoor dew point determines whether opening windows actually purges moisture in absolute terms
  const outdoorDewPointC = Number.isFinite(outdoorC) && Number.isFinite(outdoorHumidityPct)
    ? calcDewPointC(outdoorC, outdoorHumidityPct)
    : null;
  const outdoorDrier = outdoorDewPointC != null
    ? outdoorDewPointC < dewPointC - 1.5
    : null;

  // Estimate cold external corner surface temperature via BS EN ISO 13788 / BRE IP 1/06 temperature factor (fRsi).
  // Adjusts for wall construction & thermal bridging (0.72/0.78 insulated -> 0.66/0.71 solid brick -> 0.62/0.66 bare concrete).
  const outC = Number.isFinite(outdoorC) ? outdoorC : indoorC - 12;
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

  if (wallRhPct >= 80 || marginToDewC <= 1.5 || rh >= 70) {
    riskLevel = "high";
    riskLabel = "Condensation / mould risk";
    if (outdoorDrier === false) {
      advice = `Cold external corners are near dew point (sustained >=80% surface RH risks mould). Use extractor / dehumidifier (outdoor air is humid, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else if (outdoorDrier === true) {
      advice = `Cold external corners are near dew point (sustained >=80% surface RH risks mould). Open windows for 5 minutes to purge moisture (outdoor air is drier, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else {
      advice = "Cold external corners are near dew point (sustained >=80% surface RH risks mould). Ventilate for 5 minutes to purge moisture.";
    }
  } else if (wallRhPct >= 68 || marginToDewC <= 3.5 || rh >= 62) {
    riskLevel = "moderate";
    riskLabel = "Elevated moisture";
    if (outdoorDrier === false) {
      advice = `Humidity is climbing near colder external walls. Use extractor / dehumidifier after cooking or showering (outdoor air is humid, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else if (outdoorDrier === true) {
      advice = `Humidity is climbing near colder external walls. Brief ventilation will help (outdoor air is drier, dew point ${outdoorDewPointC.toFixed(1)}°C).`;
    } else {
      advice = "Humidity is climbing near colder external walls. Consider brief ventilation after cooking or showering.";
    }
  }

  return {
    dewPointC,
    outdoorDewPointC,
    outdoorDrier,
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
    ? Math.max(0.5, Math.min(25, Number(learned.nonHeatingKwhPerDay)))
    : priorNonHeatingKwhPerDay;
  const nonHeatingWeekdayKwhPerDay = learned.nonHeatingWeekdayKwhPerDay != null && Number.isFinite(Number(learned.nonHeatingWeekdayKwhPerDay))
    ? Math.max(0.5, Math.min(25, Number(learned.nonHeatingWeekdayKwhPerDay)))
    : nonHeatingBaseKwhPerDay;
  const nonHeatingWeekendKwhPerDay = learned.nonHeatingWeekendKwhPerDay != null && Number.isFinite(Number(learned.nonHeatingWeekendKwhPerDay))
    ? Math.max(0.5, Math.min(25, Number(learned.nonHeatingWeekendKwhPerDay)))
    : nonHeatingBaseKwhPerDay;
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
    dhwBaselineKwhPerDay: Number(dhwBaselineKwhPerDay.toFixed(2)),
    priorNonHeatingKwhPerDay,
    nonHeatingBaseKwhPerDay: Number(nonHeatingBaseKwhPerDay.toFixed(2)),
    nonHeatingWeekdayKwhPerDay: Number(nonHeatingWeekdayKwhPerDay.toFixed(2)),
    nonHeatingWeekendKwhPerDay: Number(nonHeatingWeekendKwhPerDay.toFixed(2)),
    learnedWindSensitivity: learnedWindSensitivity != null ? Number(learnedWindSensitivity.toFixed(3)) : null,
    calibratedHtcWPerK,
    warmupGasKw: Number(warmupGasKw.toFixed(2)),
  };
}

// Piecewise-linear Gross (HHV) condensing efficiency curve calibrated to Nesta / Salford Energy House (2022)
// Hits exact reference anchors (70°C->84%, 60°C->88%, 58°C->91%, 55°C->92%, <=49°C->94%) with regime modulation
export function computeBoilerCondensingEfficiency(
  flowTempC = 58,
  { controlType = "relay_tpi", regime = "nominal", loadRatio = 1.0 } = {}
) {
  const estReturnC = Number(flowTempC ?? 58) - 14;
  const anchors = [
    [30, 94.5],
    [35, 94.0],
    [41, 92.0],
    [44, 91.0],
    [46, 88.0],
    [52, 86.0],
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

  if (regime === "cold_start") {
    // Cold system return water (~20-35°C) increases early latent heat recovery during initial loop warm-up
    eff = Math.min(95.0, eff + 1.0);
  } else if (regime === "tpi_maintenance") {
    // Below minimum burner output (e.g. <3.0 kW), 230V relay TPI cycles on/off (purge loss),
    // whereas digital OpenTherm/EMS modulation lowers return water temperature for deeper condensing
    const clampedLoad = Math.max(0, Math.min(1, Number(loadRatio ?? 1)));
    if (controlType === "relay_tpi") {
      eff = Math.max(78.0, eff - 2.0 * (1 - clampedLoad));
    } else {
      eff = Math.min(95.0, eff + 1.0 * (1 - clampedLoad));
    }
  }

  return Number(eff.toFixed(2));
}

// Closed-form first-order RC building thermal parameters (H in W/K and C_th in kWh/K)
export function deriveHomeThermalParams({ flatProfile = {}, energyCfg = {}, thermal = null } = {}) {
  const specs = resolveBoilerSpecs(energyCfg);
  const wall = resolveWallConstruction(flatProfile?.wallConstruction);
  const flowC = Number(flatProfile?.boilerFlowTempC ?? thermal?.boilerFlowTempC ?? 58);
  const areaM2 = Math.max(20, Number(flatProfile?.floorAreaM2 ?? thermal?.floorAreaM2 ?? 60));
  const nominalEffPct = computeBoilerCondensingEfficiency(flowC);
  const nomEff = nominalEffPct / 100;

  // Warm-up net thermal output delivered into radiators during full active firing
  const warmupNetKw = Math.min(
    specs.maxChKw,
    Math.max(specs.minChKw, Number((specs.warmupGasKw * nomEff).toFixed(2)))
  );

  const rHeat = Math.max(0.35, Number(thermal?.heatUpRateCPerHour ?? flatProfile?.heatUpRateCPerHour ?? 1.5));
  const rCool = Math.max(0.12, Number(thermal?.coolDownRateCPerHour ?? flatProfile?.coolDownRateCPerHour ?? 0.42));
  const refDeltaT = Math.max(6, Number(thermal?.heatupRefDeltaT ?? 13));

  // C_th * (R_heat + R_cool) = P_warmup,net  =>  C_th [kWh/K], H = C_th * R_cool / ΔT_ref [kW/K]
  // Scaled by wall construction thermal mass (bare concrete / solid masonry store significantly more heat per K)
  const rawCTh = (warmupNetKw / (rHeat + rCool)) * wall.cThScale;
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
    const hasLearned = (Number(thermal?.heatupSamples || 0) + Number(thermal?.cooldownSamples || 0)) >= 4;
    const blendedHtc = !hasLearned && wall.key !== "insulated"
      ? rawRcHtc * 0.45 + (areaM2 * wall.priorHtcPerM2) * 0.55
      : rawRcHtc;
    const minHtc = Math.round(areaM2 * Math.max(0.9, wall.minHtcPerM2));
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
 * Simulates 3-regime modulating condensing boiler gas input across thermostat telemetry:
 *  1. Cold-Start Primary Loop Ramp (initial ~14m water/steel warm-up toward flow setpoint)
 *  2. TPI / Modulated Active Warm-Up (proportional band tapering from warmupNetKw toward maintenance load)
 *  3. Steady-State TPI / Minimum-Modulation Maintenance (offsets real-time RC building heat loss Q_loss + C_th*dT/dt)
 */
export function simulateModulatingBoiler({ readings = [], flatProfile = {}, energyCfg = {}, thermal = null, timezone = "Europe/London" } = {}) {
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

  let lastActiveTs = 0;
  let rampStartTs = 0;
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

    // 10-minute lookback temperature derivative dT_in/dt (°C/h) to capture thermal-mass storage release/charge
    let back = prev;
    for (let j = i - 1; j >= 0; j--) {
      if (cur.ts - readings[j].ts >= 10 * 60 * 1000) {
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
      continue;
    }

    const outC = Number.isFinite(cur.outdoor_c) ? cur.outdoor_c : cur.indoor_c - 12;
    const windMult = Number.isFinite(cur.wind_kmh)
      ? computeWindHeatLossMultiplier(cur.wind_kmh, cur.wind_dir ?? 270, effectiveFlatProfile).windHeatLossMultiplier
      : 1.08;
    const solarKw = Math.max(0, Number(cur.solar_wm2 || 0) * 0.0012);
    const qLossKw = Math.max(0, (params.htcWPerK / 1000) * Math.max(0, cur.indoor_c - outC) * windMult - solarKw);
    const qStorageKw = params.thermalCapKwhPerK * Math.max(-0.65, Math.min(0.35, slopeCPerHr));
    const qReqKw = Math.max(0, qLossKw + qStorageKw);

    const wasIdle = lastActiveTs === 0 || (cur.ts - lastActiveTs) > 20 * 60 * 1000;
    if (wasIdle && gap >= 0.65) {
      rampStartTs = cur.ts;
    }
    const inColdRamp = rampStartTs > 0 && (cur.ts - rampStartTs) <= 14 * 60 * 1000 && gap >= 0.5;

    let netKw = 0;
    let gasKw = 0;
    let duty = 0;
    let regime = "off";

    if (inColdRamp) {
      // Cold-start ramp: boiler fires above steady radiator rejection to heat cold water loop
      netKw = Math.min(specs.maxChKw, Math.max(specs.minChKw, params.warmupNetKw * specs.rampMultiplier));
      const eff = computeBoilerCondensingEfficiency(flowC, {
        controlType: specs.controlType,
        regime: "cold_start",
      }) / 100;
      gasKw = netKw / eff;
      duty = 1.0;
      regime = "ramp";
      lastActiveTs = cur.ts;
    } else if (gap > 0.15) {
      // TPI / Modulating proportional band between maintenance demand (gap=0.15°C) and full warm-up (gap>=Bp)
      const bp = Math.max(0.5, specs.tpiBandwidthC);
      const alpha = Math.max(0, Math.min(1, (gap - 0.15) / Math.max(0.25, bp - 0.15)));
      netKw = Math.min(specs.maxChKw, (1 - alpha) * qReqKw + alpha * params.warmupNetKw);
      if (netKw > 0.05) {
        const loadRatio = Math.min(1, netKw / specs.minChKw);
        const eff = computeBoilerCondensingEfficiency(flowC, {
          controlType: specs.controlType,
          regime: netKw < specs.minChKw ? "tpi_maintenance" : "nominal",
          loadRatio,
        }) / 100;
        gasKw = netKw / eff;
        duty = netKw >= specs.minChKw ? 1.0 : netKw / specs.minChKw;
        regime = alpha >= 0.35 ? "heatup" : "maintenance";
        if (netKw >= 0.4) lastActiveTs = cur.ts;
      }
    } else if (qReqKw > 0.05) {
      // Steady-state maintenance near target (-0.35°C < gap <= 0.15°C): TPI cycles at minChKw to match Q_req
      netKw = Math.min(specs.maxChKw, qReqKw);
      const loadRatio = Math.min(1, netKw / specs.minChKw);
      const eff = computeBoilerCondensingEfficiency(flowC, {
        controlType: specs.controlType,
        regime: "tpi_maintenance",
        loadRatio,
      }) / 100;
      gasKw = netKw / eff;
      duty = Math.min(1.0, netKw / specs.minChKw);
      regime = "maintenance";
      if (netKw >= 0.4) lastActiveTs = cur.ts;
    }

    if (gasKw <= 0) continue;

    const stepGasKwh = gasKw * dtHr * specs.residualGain;
    const stepNetKwh = netKw * dtHr * specs.residualGain;
    netThermalKwh += stepNetKwh;
    effectiveBurnerMinutes += dtMin * duty;

    if (regime === "ramp") {
      rampKwh += stepGasKwh;
      rampMinutes += dtMin;
    } else if (regime === "heatup") {
      heatupKwh += stepGasKwh;
      heatupMinutes += dtMin;
    } else {
      maintenanceKwh += stepGasKwh;
      maintenanceMinutes += dtMin;
    }

    const slot = Math.floor(cur.ts / slotMs) * slotMs;
    estBySlot.set(slot, (estBySlot.get(slot) || 0) + stepGasKwh);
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

export class EnergyCostService {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.timer = null;
    this.liveTariff = null;
    this.liveGasTariff = null;  // { unitRatePence, source, fetchedAt, validFromMs, validToMs }
    this.liveElecTariff = null; // { unitRatePence, source, isDynamicElec, slots, p30Pence, p80Pence, fetchedAt }
  }

  start() {
    this.refreshTariff();
    this.timer = setInterval(() => this.refreshTariff(), 3 * 60 * 60 * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async refreshTariff() {
    const eCfg = this.getConfig().energy || {};
    const mode = eCfg.tariffMode || "fixed";
    if (!["octopus", "octopus_agile", "octopus_cosy"].includes(mode)) {
      this.liveGasTariff = null;
      this.liveElecTariff = null;
      this.liveTariff = null;
      return null;
    }

    const region = String(eCfg.octopusRegion || "C").toUpperCase().replace(/[^A-Z]/g, "") || "C";

    // Octopus Agile / Cosy half-hourly electricity tariffs (cache all slots for exact time lookup)
    if (mode === "octopus_agile" || mode === "octopus_cosy") {
      const product = mode === "octopus_cosy" ? "COSY-22-12-08" : "AGILE-24-10-01";
      const tariffCode = `E-1R-${product}-${region}`;
      const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/electricity-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=48`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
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
          const active = slots.find((s) => nowMs >= s.fromMs && nowMs < s.toMs) || slots[0];
          const rates = slots.map((s) => s.ratePence).sort((a, b) => a - b);
          this.liveElecTariff = {
            unitRatePence: active.ratePence,
            source: `Octopus ${mode === "octopus_cosy" ? "Cosy" : "Agile"} (${region})`,
            isDynamicElec: true,
            slots,
            p30Pence: rates.length ? rates[Math.floor(rates.length * 0.3)] : null,
            p80Pence: rates.length ? rates[Math.floor(rates.length * 0.8)] : null,
            fetchedAt: nowMs,
          };
          this.liveTariff = this.liveElecTariff;
          return this.liveElecTariff;
        }
      } catch {}
      return this.liveElecTariff;
    }

    // Fetch Octopus Tracker Gas unit rates and select the slot valid right now
    const product = String(eCfg.octopusProduct || "SILVER-24-12-31").replace(/[^A-Za-z0-9-]/g, "");
    const tariffCode = `G-1R-${product}-${region}`;
    const url = `https://api.octopus.energy/v1/products/${encodeURIComponent(product)}/gas-tariffs/${encodeURIComponent(tariffCode)}/standard-unit-rates/?page_size=4`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const nowMs = Date.now();
      const items = (json.results || []).filter((r) => Number.isFinite(Number(r.value_inc_vat)));
      const matched = items.find((r) => {
        const from = r.valid_from ? Date.parse(r.valid_from) : -Infinity;
        const to = r.valid_to ? Date.parse(r.valid_to) : Infinity;
        return Number.isFinite(from) && nowMs >= from && nowMs < to;
      }) || items[0];

      if (matched) {
        this.liveGasTariff = {
          unitRatePence: Number(Number(matched.value_inc_vat).toFixed(2)),
          source: `Octopus ${product} (Region ${region})`,
          isDynamicElec: false,
          validFromMs: matched.valid_from ? Date.parse(matched.valid_from) : null,
          validToMs: matched.valid_to ? Date.parse(matched.valid_to) : null,
          fetchedAt: nowMs,
        };
        this.liveTariff = this.liveGasTariff;
        return this.liveGasTariff;
      }
    } catch {
      // Fall back gracefully to configured manual unitRatePence
    }
    return this.liveGasTariff;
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

  // Strictly returns the gas unit rate (never Agile/Cosy/ToU electricity rates)
  getActiveGasUnitRatePence(_dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    if (eCfg.tariffMode === "octopus" && this.liveGasTariff?.unitRatePence != null) {
      return {
        unitRatePence: this.liveGasTariff.unitRatePence,
        source: this.liveGasTariff.source,
        isDynamicElec: false,
        p30Pence: null,
        p80Pence: null,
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

  // Resolves the electricity unit rate at any timestamp from cached Agile/Cosy slots or ToU bands
  getActiveElectricityUnitRatePence(dateObj = new Date()) {
    const eCfg = this.getConfig().energy || {};
    const atMs = dateObj instanceof Date ? dateObj.getTime() : Number(dateObj);
    if (["octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode) && this.liveElecTariff) {
      const slots = Array.isArray(this.liveElecTariff.slots) ? this.liveElecTariff.slots : [];
      const slot = slots.find((s) => atMs >= s.fromMs && atMs < s.toMs);
      const rate = slot ? slot.ratePence : this.liveElecTariff.unitRatePence;
      if (rate != null) {
        return {
          unitRatePence: rate,
          source: this.liveElecTariff.source,
          isDynamicElec: true,
          p30Pence: this.liveElecTariff.p30Pence ?? null,
          p80Pence: this.liveElecTariff.p80Pence ?? null,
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
    if (["tou_static", "octopus_agile", "octopus_cosy"].includes(eCfg.tariffMode)) {
      return this.getActiveElectricityUnitRatePence(dateObj);
    }
    return this.getActiveGasUnitRatePence(dateObj);
  }

  computeEnergySummary({ summary, readings, thermal, hours = 24 }) {
    const fullCfg = this.getConfig();
    const eCfg = fullCfg.energy || {};
    const flatProfile = fullCfg.flatProfile || {};
    const { unitRatePence, source } = this.getActiveGasUnitRatePence();
    const boilerKw = Math.max(1.5, Math.min(35, Number(eCfg.boilerOutputKw ?? 5.5)));
    const specs = resolveBoilerSpecs(eCfg);
    const currency = eCfg.currencySymbol || "£";
    const standingPencePerDay = Math.max(0, Number(eCfg.standingChargePence ?? 31.6));
    const days = Math.max(0.25, Number(hours || 24) / 24);

    const sim = simulateModulatingBoiler({
      readings,
      flatProfile,
      energyCfg: eCfg,
      thermal,
      timezone: fullCfg.location?.timezone || "Europe/London",
    });

    const inferredMinutes = summary?.heatingMinutes || 0;
    const effectiveBurnerMinutes = sim.available
      ? Math.max(inferredMinutes, sim.effectiveBurnerMinutes)
      : inferredMinutes;
    const burnerHours = effectiveBurnerMinutes / 60;

    const estKwh = sim.available
      ? sim.totalGasKwh
      : Number(((inferredMinutes / 60) * boilerKw).toFixed(2));
    const estCost = Number(((estKwh * unitRatePence) / 100).toFixed(2));
    const standingChargeGbp = Number(((standingPencePerDay * days) / 100).toFixed(2));
    const totalWithStandingGbp = Number((estCost + standingChargeGbp).toFixed(2));

    // Baseline non-space-heating gas estimate (Combi DHW + optional Gas Hob / Oven) scaled to weekday/weekend covered span
    const coveredDays = sim.available && sim.coveredHours > 0
      ? Math.max(0.1, sim.coveredHours / 24)
      : days;
    const nonHeatingEstKwh = sim.available && (sim.weekdayHours + sim.weekendHours) > 0
      ? Number(((sim.weekdayHours / 24) * specs.nonHeatingWeekdayKwhPerDay + (sim.weekendHours / 24) * specs.nonHeatingWeekendKwhPerDay).toFixed(2))
      : Number((specs.nonHeatingBaseKwhPerDay * coveredDays).toFixed(2));
    const estTotalHouseholdGasKwh = Number((estKwh + nonHeatingEstKwh).toFixed(2));
    const estTotalHouseholdGasCostGbp = Number(((estTotalHouseholdGasKwh * unitRatePence) / 100).toFixed(2));

    // Estimate boiler auxiliary electricity using boiler spec pump/fan & standby wattage
    const elecBand = this.getActiveElectricityBand();
    const avgElecPence = elecBand ? elecBand.amberRatePence : 25.0;
    const standbyHours = Math.max(0, Number(hours || 24) - burnerHours);
    const pumpKw = (specs.pumpWatts || 40) / 1000;
    const standbyKw = (specs.standbyWatts || 2) / 1000;
    const auxElecKwh = Number((burnerHours * pumpKw + standbyHours * standbyKw).toFixed(3));
    const auxElecCostGbp = Number(((auxElecKwh * avgElecPence) / 100).toFixed(2));

    // Condensing efficiency savings compared to 70°C non-condensing baseline (84% gross HHV, Salford Energy House)
    const effPct = sim.available
      ? sim.effectiveEfficiencyPct
      : (thermal?.estimatedEfficiencyPct ?? 91);
    const baselineEffPct = 84;
    const condensingFraction = Math.max(0, (effPct - baselineEffPct) / effPct);
    const baselineKwhIf70C = condensingFraction > 0 ? estKwh / (1 - condensingFraction) : estKwh;
    const condensingSavedKwh = Math.max(0, baselineKwhIf70C - estKwh);
    const condensingSavedGbp = Number(((condensingSavedKwh * unitRatePence) / 100).toFixed(2));

    // Prefer exact raw-row durations from summary to avoid down-sampling truncation on 7-day windows
    let savedAwayMin = 0;
    let savedWindowMin = 0;
    let savedOptimalStopMin = Number.isFinite(summary?.optimalStopMinutes) ? summary.optimalStopMinutes : 0;

    if (Number.isFinite(summary?.awayMinutes) && Number.isFinite(summary?.windowPausedMinutes)) {
      savedAwayMin = summary.awayMinutes;
      savedWindowMin = summary.windowPausedMinutes;
    } else if (Array.isArray(readings)) {
      const maxGapMin = estimateAdaptiveMaxGapMin(readings);
      for (let i = 1; i < readings.length; i++) {
        const dtMin = Math.min((readings[i].ts - readings[i - 1].ts) / 60000, maxGapMin);
        if (dtMin <= 0) continue;
        if (readings[i].reason === "away") savedAwayMin += dtMin;
        else if (readings[i].reason === "open_window") savedWindowMin += dtMin;
        else if (readings[i].reason === "optimal_stop") savedOptimalStopMin += dtMin;
      }
    }

    // Conservative duty-cycle equivalent: Away saves ~25%, Open Window ~70%, Optimal Stop ~45%
    const automationSavedKwh = ((savedAwayMin * 0.25 + savedWindowMin * 0.7 + savedOptimalStopMin * 0.45) / 60) * boilerKw;
    const automationSavedGbp = Number(((automationSavedKwh * unitRatePence) / 100).toFixed(2));
    const totalSavedGbp = Number((condensingSavedGbp + automationSavedGbp).toFixed(2));

    return {
      currency,
      unitRatePence,
      tariffSource: source,
      boilerOutputKw: boilerKw,
      modelMode: sim.available ? "3_regime_modulation" : "flat_kw_fallback",
      boilerSpecs: {
        preset: specs.preset,
        label: specs.label,
        controlType: specs.controlType,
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
