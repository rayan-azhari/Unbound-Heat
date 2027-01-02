/**
 * Unbound Heat v3.2.0: Pure view-model adapters for Everyday "Home At a Glance",
 * Lab/Bridges panels, Hybrid Quick Boost, and offline snapshots.
 */
import { formatHomeTime } from "./time.mjs";
import {
  resolveLocale,
  formatCurrency,
  formatTemp,
  formatDeltaTemp,
  formatTempRange,
} from "./units.mjs";

const OFFLINE_SNAPSHOT_KEY = "uh_last_status_snapshot_v1";

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundStep(v, stepC = 0.5) {
  const n = Number(stepC);
  const step = Number.isFinite(n) && n > 0 ? (n <= 0.2 ? 0.1 : (n >= 0.8 ? 1.0 : 0.5)) : 0.5;
  return Number((Math.round(Number(v) / step) * step).toFixed(2));
}

function formatBoostMinutes(mins) {
  const m = Math.max(5, Math.round(mins));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${h}h` : `${h}h ${String(rem).padStart(2, "0")}m`;
}

/**
 * Compute 4 Hybrid physics-adaptive Quick Boost chips from live learned thermal rates & weather:
 *   1-2. Time-First bursts (30m, 1h) showing realistic predicted °C rise (accounting for cold/warm loop ramp).
 *   3-4. Target-First warm-ups (+1.0° and a smart cozy target always above current indoor temp) with realistic ETA.
 */
export function buildAdaptiveBoostPresets(status, activeRoom = null) {
  const loc = resolveLocale(status?.config);
  const thermal = status?.thermal || {};
  const w = status?.weather || {};
  const room = activeRoom || (Array.isArray(status?.rooms) ? status.rooms[0] : null);
  const th = room?.thermostat || status?.thermostat || {};
  const stepC = Number(th.setpointStepC) || 0.5;
  const roundTarget = (v) => roundStep(v, stepC);
  const targetDec = loc.tempUnit === "F" ? 0 : 1;

  const indoorC = Number.isFinite(Number(th.temperatureC)) ? Number(th.temperatureC) : null;
  const curTargetC = Number.isFinite(Number(th.targetC)) ? Number(th.targetC) : null;
  const dayC = Number.isFinite(Number(status?.config?.temperatures?.dayC))
    ? Number(status.config.temperatures.dayC)
    : 21.0;

  const baseRate = clampNum(
    Number.isFinite(Number(thermal.heatUpRateCPerHour)) ? Number(thermal.heatUpRateCPerHour) : 1.5,
    0.35,
    4.5
  );
  const outdoorC = Number.isFinite(Number(w.current?.tempC)) ? Number(w.current.tempC) : 8.0;
  const refDeltaT = clampNum(
    Number.isFinite(Number(thermal.heatupRefDeltaT)) ? Number(thermal.heatupRefDeltaT) : 13.0,
    4.0,
    25.0
  );
  const refIndoor = indoorC ?? curTargetC ?? dayC;
  const curDeltaT = Math.max(2.0, refIndoor + 1.0 - outdoorC);
  const coldPenalty = clampNum(curDeltaT / refDeltaT, 0.78, 1.40);

  const windMult = Number.isFinite(Number(w.exposure?.windHeatLossMultiplier))
    ? Number(w.exposure.windHeatLossMultiplier)
    : 1.0;
  const refWind = Number.isFinite(Number(thermal.heatupRefWindMult))
    ? Number(thermal.heatupRefWindMult)
    : 1.0;
  const relWind = clampNum(Math.sqrt(Math.max(0.5, windMult) / Math.max(0.5, refWind)), 0.85, 1.35);

  const effectiveRateCPerHr = Number(clampNum(baseRate / (coldPenalty * relWind), 0.35, 4.5).toFixed(2));
  const loopWarm = Boolean(th.heatingInferred || (Number(th.piHeatingDemand) >= 15));
  const rampMin = loopWarm ? 2 : 7;

  const roundTo5 = (mins) => Math.round(mins / 5) * 5;
  const computeTargetMinutes = (gapC, minFloor = 25, maxCap = 210) => {
    const raw = (Math.max(0.4, gapC) / effectiveRateCPerHr) * 60 + rampMin + 10;
    return clampNum(roundTo5(raw), minFloor, maxCap);
  };

  // Chips 1 & 2: Time-First bursts (30m & 60m) with realistic predicted temperature gain
  const makeTimedChip = (id, minutes, primaryLabel) => {
    const activeMin = Math.max(5, minutes - rampMin);
    const predictedRiseC = Math.max(0.2, Number((effectiveRateCPerHr * (activeMin / 60)).toFixed(1)));
    const predictedEndC = indoorC != null ? Number((indoorC + predictedRiseC).toFixed(1)) : null;
    // Set setpoint enough above indoor so TPI doesn't taper prematurely during a timed burst
    const desiredTarget = indoorC != null
      ? clampNum(roundTarget(Math.max(indoorC + Math.max(1.0, predictedRiseC + 0.4), (curTargetC ?? indoorC) + 0.5)), 15.0, 26.0)
      : null;
    const endHint = predictedEndC != null ? ` to ~${formatTemp(predictedEndC, loc)}` : "";
    const riseUnitStr = formatDeltaTemp(predictedRiseC, loc);
    const riseShortStr = formatDeltaTemp(predictedRiseC, loc, { withUnit: false });
    const rateStr = formatDeltaTemp(effectiveRateCPerHr, loc, { decimals: 2, signed: false, suffix: "/hr" });
    return {
      id,
      kind: "timed",
      primaryLabel,
      subLabel: `~${riseShortStr}`,
      minutes,
      targetC: desiredTarget,
      deltaC: desiredTarget == null ? Number(Math.max(1.0, predictedRiseC + 0.5).toFixed(1)) : null,
      predictedRiseC,
      predictedEndC,
      toastText: `${primaryLabel} boost (~${riseUnitStr}${endHint})`,
      title: `Heat for ${minutes} min (~${riseUnitStr}${endHint} at ${rateStr})`,
    };
  };

  // Chip 3: +1.0° target with adaptive realistic duration (+10m hold buffer)
  const plusOneTargetC = indoorC != null
    ? clampNum(roundTarget(indoorC + 1.0), 15.0, 26.0)
    : null;
  const plusOneGap = plusOneTargetC != null && indoorC != null ? Math.max(0.5, plusOneTargetC - indoorC) : 1.0;
  const plusOneMins = computeTargetMinutes(plusOneGap, 25, 180);
  const plusOneChip = {
    id: "target_plus1",
    kind: "target",
    primaryLabel: formatDeltaTemp(1.0, loc, { decimals: targetDec, withUnit: false }),
    subLabel: `~${formatBoostMinutes(plusOneMins)}`,
    minutes: plusOneMins,
    targetC: plusOneTargetC,
    deltaC: plusOneTargetC == null ? 1.0 : null,
    predictedRiseC: Number(plusOneGap.toFixed(1)),
    predictedEndC: plusOneTargetC,
    toastText: plusOneTargetC != null
      ? `Boost to ${formatTemp(plusOneTargetC, loc, { decimals: targetDec })} (~${formatBoostMinutes(plusOneMins)})`
      : `Boost ${formatDeltaTemp(1.0, loc)} (~${formatBoostMinutes(plusOneMins)})`,
    title: plusOneTargetC != null
      ? `Warm to ${formatTemp(plusOneTargetC, loc, { decimals: targetDec })} (~${formatBoostMinutes(plusOneMins)} incl. warm-up & 10m hold)`
      : `Warm by ${formatDeltaTemp(1.0, loc)} (~${formatBoostMinutes(plusOneMins)})`,
  };

  // Chip 4: Smart Cozy Target (always meaningfully above current room temp) with adaptive duration
  let cozyTargetC = Math.max(22.0, roundTarget(dayC + 1.0));
  if (indoorC != null && indoorC >= cozyTargetC - 0.8) {
    cozyTargetC = clampNum(roundTarget(indoorC + 1.5), 22.0, 25.0);
  }
  if (plusOneTargetC != null && Math.abs(cozyTargetC - plusOneTargetC) < 0.5) {
    cozyTargetC = clampNum(roundTarget(plusOneTargetC + 1.0), 22.0, 25.5);
  }
  const cozyGap = indoorC != null ? Math.max(0.8, cozyTargetC - indoorC) : 2.0;
  const cozyMins = computeTargetMinutes(cozyGap, 30, 210);
  const cozyChip = {
    id: "target_cozy",
    kind: "target",
    primaryLabel: formatTemp(cozyTargetC, loc, { decimals: targetDec, withUnit: false }),
    subLabel: `~${formatBoostMinutes(cozyMins)}`,
    minutes: cozyMins,
    targetC: cozyTargetC,
    deltaC: null,
    predictedRiseC: Number(cozyGap.toFixed(1)),
    predictedEndC: cozyTargetC,
    toastText: `Boost to ${formatTemp(cozyTargetC, loc, { decimals: targetDec })} (~${formatBoostMinutes(cozyMins)})`,
    title: `Warm to ${formatTemp(cozyTargetC, loc, { decimals: targetDec })} (~${formatBoostMinutes(cozyMins)} incl. warm-up & 10m hold)`,
  };

  return {
    effectiveRateCPerHr,
    loopWarm,
    rampMin,
    metaLabel: `~${formatDeltaTemp(effectiveRateCPerHr, loc, { decimals: 2, signed: false, withUnit: false, suffix: "/hr" })} ${loopWarm ? "· warm" : "now"}`,
    presets: [
      makeTimedChip("timed_30m", 30, "30 min"),
      makeTimedChip("timed_60m", 60, "1 hour"),
      plusOneChip,
      cozyChip,
    ],
  };
}

export function extractEverydaySummary(status, activeRoom = null) {
  if (!status || typeof status !== "object") {
    const defLoc = resolveLocale(null);
    return {
      currency: defLoc.symbol,
      outdoorTempText: formatTemp(null, defLoc),
      outdoorCondText: "-",
      cost24hText: formatCurrency(0, defLoc),
      effSubText: "--% eff",
      nextTargetText: "--°",
      nextTimeText: "Schedule",
      mouldRiskLevel: "safe",
      mouldBadgeText: "Air Safe",
      mouldBadgeClass: "pill pill-home",
      summaryLine: "Initialising controller…",
    };
  }

  const loc = resolveLocale(status.config);
  const cur = loc.symbol;
  const wCur = status.weather?.current;
  const hygro = status.hygrothermal;
  const fdd = status.fdd;
  const room = activeRoom || (Array.isArray(status.rooms) ? status.rooms[0] : null);

  const effPct =
    status.energy24h?.boilerAvgEfficiencyPct ??
    status.energy24h?.regimes?.effectiveEfficiencyPct ??
    status.thermal?.estimatedEfficiencyPct ??
    null;

  const nextBlk =
    room?.decision?.details?.sched?.nextBlock ??
    status.decision?.details?.sched?.nextBlock ??
    null;

  const tz = status.config?.location?.timezone || "Europe/London";
  const nowMs = Number.isFinite(Number(status.now)) ? Number(status.now) : Date.now();
  const activeMode = status.config?.mode?.activeMode || "auto";
  const modeUntilRaw = status.config?.mode?.modeUntil || null;
  const modeUntilMs = modeUntilRaw ? Date.parse(String(modeUntilRaw)) : NaN;
  const timedModeActive = activeMode !== "auto" && Number.isFinite(modeUntilMs) && modeUntilMs > nowMs;

  const lvl = hygro?.mouldRiskLevel || "safe";
  const mouldBadgeText = lvl === "safe" ? "Air Safe" : (lvl === "high" ? "Mould Risk" : "Watch Moisture");
  const mouldBadgeClass = `pill ${lvl === "safe" ? "pill-home" : (lvl === "high" ? "pill-danger" : "pill-warn")}`;
  const fddNote = fdd && !fdd.healthy ? `${fdd.incidentCount} boiler/TRV notice · ` : "";
  const reasonText = room?.decision?.reasonText || status.decision?.reasonText || "Running automatically";

  const baseEffText = effPct != null ? `${Math.round(Number(effPct))}% eff` : "--% eff";
  const dhwCost24h = status.energy24h?.dhwCost;
  const consSrc = status.energy24h?.consumptionSource;
  const effSubText = dhwCost24h != null && Number(dhwCost24h) > 0
    ? `${baseEffText} · +${formatCurrency(Number(dhwCost24h), loc)} HW`
    : (consSrc === "boiler_bus" ? `${baseEffText} · Boiler` : baseEffText);

  return {
    currency: cur,
    outdoorTempText: formatTemp(wCur?.tempC, loc),
    outdoorCondText: wCur?.condition || "-",
    cost24hText: formatCurrency(Number(status.energy24h?.estCost || 0), loc),
    effSubText,
    nextTargetText: timedModeActive
      ? "Auto"
      : (nextBlk?.targetC != null ? formatTemp(Number(nextBlk.targetC), loc, { decimals: loc.tempUnit === "F" ? 0 : 1, withUnit: false }) : "--°"),
    nextTimeText: timedModeActive
      ? `at ${formatHomeTime(modeUntilMs, tz)}`
      : (nextBlk?.start ? `at ${nextBlk.start}` : "Schedule"),
    mouldRiskLevel: lvl,
    mouldBadgeText,
    mouldBadgeClass,
    summaryLine: `${fddNote}${reasonText}`,
  };
}

export function saveCachedStatusSnapshot(storage, status, now = Date.now()) {
  if (!storage || !status || typeof status !== "object") return false;
  try {
    const compact = {
      savedAt: now,
      status: {
        now: status.now || now,
        primaryNodeId: status.primaryNodeId,
        thermostat: status.thermostat,
        decision: status.decision,
        weather: status.weather ? { current: status.weather.current } : null,
        presence: status.presence ? { isHome: status.presence.isHome, effectiveState: status.presence.effectiveState } : null,
        energy24h: status.energy24h,
        thermal: status.thermal,
        hygrothermal: status.hygrothermal,
        fdd: status.fdd ? { healthy: status.fdd.healthy, incidentCount: status.fdd.incidentCount } : null,
        rooms: Array.isArray(status.rooms) ? status.rooms.map((r) => ({
          nodeId: r.nodeId,
          name: r.name,
          isPrimary: r.isPrimary,
          thermostat: r.thermostat,
          decision: r.decision,
        })) : [],
        config: status.config ? {
          locale: status.config.locale || null,
          location: status.config.location,
          mode: status.config.mode,
          energy: {
            currencySymbol: status.config.energy?.currencySymbol,
            heatingSource: status.config.energy?.heatingSource,
          },
          flatProfile: {
            roomName: status.config.flatProfile?.roomName,
            boilerFlowTempC: status.config.flatProfile?.boilerFlowTempC,
          },
          temperatures: status.config.temperatures,
        } : null,
      },
    };
    storage.setItem(OFFLINE_SNAPSHOT_KEY, JSON.stringify(compact));
    return true;
  } catch {
    return false;
  }
}

export function loadCachedStatusSnapshot(storage, now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(OFFLINE_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.status || !Number.isFinite(parsed.savedAt)) return null;
    const ageMs = Math.max(0, now - parsed.savedAt);
    if (ageMs > maxAgeMs) return null;
    const ageMin = Math.max(1, Math.round(ageMs / 60000));
    const ageLabel = ageMin >= 60 ? `${Math.round(ageMin / 60)}h ago` : `${ageMin}m ago`;
    return { status: parsed.status, savedAt: parsed.savedAt, ageLabel };
  } catch {
    return null;
  }
}

/**
 * Pure view-model adapter for Lab panels (2R2C EKF Twin, VTT/Operative Temp,
 * Predictive Occupancy, Maintenance alert visibility, and Local Bridges strip).
 * Centralises /api/status -> UI field mapping so contract tests verify every key.
 */
export function extractLabPanelsViewModel(status, tz = "Europe/London") {
  const s = status && typeof status === "object" ? status : {};
  const loc = resolveLocale(s.config);
  const ekf = s.ekf || null;
  const hygro = s.hygrothermal || null;
  const occ = s.occupancy || null;
  const maint = s.maintenance || null;
  const bridges = s.bridges || null;

  const airStr = ekf?.tAirC != null && Number.isFinite(Number(ekf.tAirC))
    ? formatTemp(ekf.tAirC, loc, { decimals: 1, withUnit: false, withSymbol: false })
    : "--";
  const envStr = ekf?.tEnvC != null && Number.isFinite(Number(ekf.tEnvC))
    ? formatTemp(ekf.tEnvC, loc, { decimals: 1, withUnit: false, withSymbol: false })
    : "--";
  const ekfHtcValText = ekf?.htcWPerK != null && Number.isFinite(Number(ekf.htcWPerK))
    ? `${ekf.htcWPerK} W/K`
    : "-- W/K";
  const ekfHtcCiText = ekf?.htcCi95 != null && Number.isFinite(Number(ekf.htcCi95))
    ? `95% CI ±${ekf.htcCi95} W/K · calm`
    : "Calibrating…";

  const hasIntEff = ekf?.qIntEffectiveKw != null && Number.isFinite(Number(ekf.qIntEffectiveKw));
  const hasIntSched = ekf?.qIntSchedKw != null && Number.isFinite(Number(ekf.qIntSchedKw));
  const qDistNum = ekf?.qDistKw != null && Number.isFinite(Number(ekf.qDistKw)) ? Number(ekf.qDistKw) : 0;
  let ekfIntGainText = "Internal gains: -- kW";
  if (hasIntEff) {
    const effStr = Number(ekf.qIntEffectiveKw).toFixed(2);
    const schedPart = hasIntSched ? `${Number(ekf.qIntSchedKw).toFixed(2)} sched` : "";
    const livePart = Math.abs(qDistNum) >= 0.01 ? `${qDistNum >= 0 ? "+" : ""}${qDistNum.toFixed(2)} live` : "0.00 live";
    const srcTag = ekf.elecHeatProfileLearned ? " · elec profile" : " · diurnal";
    const detail = [schedPart, livePart].filter(Boolean).join(" ");
    ekfIntGainText = `Internal gains: ${effStr} kW (${detail}${srcTag})`;
  } else if (ekf?.internalGainKw != null && Number.isFinite(Number(ekf.internalGainKw))) {
    ekfIntGainText = `Internal gains: ${Number(ekf.internalGainKw).toFixed(2)} kW`;
  }

  const vttIdx = Number(hygro?.vttMouldIndex || 0);
  const mouldLvl = hygro?.mouldRiskLevel || "safe";
  const vttRiskBadgeClass = `pill ${mouldLvl === "safe" ? "pill-home" : (mouldLvl === "high" ? "pill-danger" : "pill-warn")}`;
  const operativeTempText = hygro?.tOperativeC != null && Number.isFinite(Number(hygro.tOperativeC))
    ? `Operative ${formatTemp(hygro.tOperativeC, loc)}`
    : `Operative ${formatTemp(null, loc)}`;

  const occDays = occ?.histogramSummary?.distinctDays ?? occ?.distinctDays ?? 0;
  const occMinDays = occ?.minHistoryDays ?? 14;
  const occToggleText = occ
    ? (occ.ready
      ? `Predictive Occupancy Pre-Heat (${occDays}d learned)`
      : `Predictive Occupancy Pre-Heat (${occDays}/${occMinDays}d learning)`)
    : null;

  const maintAlerts = Boolean(
    maint?.serviceDue ||
    maint?.serviceOverdue ||
    maint?.bleedCheckDue ||
    maint?.valveExerciseDue
  );

  const bridgesActiveParts = [];
  if (bridges) {
    if (bridges.mqtt?.connected) bridgesActiveParts.push("MQTT connected");
    else if (s.config?.bridges?.mqtt?.enabled) bridgesActiveParts.push("MQTT connecting");
    if (bridges.boilerBus?.enabled) {
      const flowTxt = bridges.boilerBus.latest?.flowTempC != null
        ? formatTemp(bridges.boilerBus.latest.flowTempC, loc, { decimals: Number.isInteger(Number(bridges.boilerBus.latest.flowTempC)) ? 0 : 1 })
        : formatTemp(null, loc);
      bridgesActiveParts.push(
        bridges.boilerBus.healthy
          ? `Boiler Bus (${flowTxt})`
          : "Boiler Bus fail-safe"
      );
    }
    if (bridges.localMeter?.glowCadEnabled) bridgesActiveParts.push("Glow CAD");
    if (bridges.localMeter?.haEnergyEnabled) bridgesActiveParts.push("HA Energy");
    if (bridges.localMeter?.genericMqttMeterEnabled) bridgesActiveParts.push("MQTT Meter");
    if (bridges.localMeter?.solarPvEnabled) {
      bridgesActiveParts.push(`Solar PV (${bridges.localMeter.latestExportWatts || 0}W)`);
    }
    if (bridges.ha?.enabled) {
      bridgesActiveParts.push(bridges.ha.connected ? "Home Assistant live" : "HA connecting");
    }
    const leg = bridges.localMeter?.legionellaAdvisory;
    if (leg?.due) {
      const slotMs = leg.recommendedSlot?.fromMs;
      const winLabel = Number.isFinite(Number(slotMs)) ? formatHomeTime(Number(slotMs), tz) : "pending";
      bridgesActiveParts.push(`HP Legionella window: ${winLabel}`);
    }
  }

  const zAbs = ekf?.lastInnovationZ != null && Number.isFinite(Number(ekf.lastInnovationZ))
    ? Math.abs(Number(ekf.lastInnovationZ))
    : null;
  const ekfHealthMeter = {
    available: zAbs != null,
    zAbs: zAbs != null ? Number(zAbs.toFixed(2)) : null,
    zPctOfLimit: zAbs != null ? Math.min(100, Math.round((zAbs / 4.0) * 100)) : 0,
    statusTone: zAbs == null ? "idle" : (zAbs >= 3.2 ? "danger" : (zAbs >= 2.0 ? "warn" : "ok")),
    rmseText: ekf?.rmseC != null && Number.isFinite(Number(ekf.rmseC))
      ? `RMSE ${formatDeltaTemp(Number(ekf.rmseC), loc, { decimals: 2, signed: false })}`
      : null,
  };

  return {
    hasEkf: Boolean(ekf),
    ekfTwinTempsText: `${airStr}° / ${envStr}°`,
    ekfHtcValText,
    ekfHtcCiText,
    ekfIntGainText,
    ekfHealthMeter,
    hasHygro: Boolean(hygro),
    vttIndexText: vttIdx.toFixed(2),
    vttRiskBadgeText: `VTT ${vttIdx.toFixed(2)} (${mouldLvl})`,
    vttRiskBadgeClass,
    vttWallSubText: `Wall ${hygro?.tSurfC != null ? formatTemp(hygro.tSurfC, loc, { decimals: Number.isInteger(Number(hygro.tSurfC)) ? 0 : 1 }) : formatTemp(null, loc)} · ${hygro?.rhSurfPct ?? "--"}% RH`,
    operativeTempText,
    occToggleText,
    maintAlerts,
    hasBridges: Boolean(bridges),
    bridgesActiveParts,
    bridgesStatusText: bridgesActiveParts.length > 0 ? bridgesActiveParts.join(" · ") : "No optional bridges enabled.",
    bridgesSummaryBadgeText: bridgesActiveParts.length > 0 ? `${bridgesActiveParts.length} active` : "Optional",
    boilerBus: buildBoilerBusDisplay(bridges?.boilerBus, loc),
  };
}

/**
 * Pure view-model builder for the Live Direct Boiler Telemetry cards (Home + Insights/Lab).
 * Automatically hidden when Direct Boiler Bus is disabled.
 */
export function buildBoilerBusDisplay(bb, locale = null) {
  if (!bb || !bb.enabled) {
    return { visible: false };
  }
  const loc = resolveLocale(locale);
  const m = bb.liveMetrics || null;
  const healthy = Boolean(bb.healthy);
  const protoLabels = {
    ems_esp: "EMS-ESP",
    opentherm: "OpenTherm",
    ebusd: "eBUSd",
    ha_heat_source: "HA Heat Source",
    generic_json: "Generic Bus",
  };
  const protoLabel = protoLabels[bb.protocol] || "EMS-ESP";
  const minF = Number.isFinite(Number(bb.minFlowC)) ? Math.round(Number(bb.minFlowC)) : 38;
  const maxF = Number.isFinite(Number(bb.maxFlowC)) ? Math.round(Number(bb.maxFlowC)) : 68;
  const rangeStr = formatTempRange(minF, maxF, loc, { decimals: 0 });

  let badgeText = "Standby";
  let badgeClass = "pill pill-away";
  if (!healthy) {
    badgeText = bb.failSafeReverted ? "Fail-Safe" : "Offline";
    badgeClass = "pill pill-danger";
  } else if (m?.faultCode) {
    badgeText = `Fault ${m.faultCode}`;
    badgeClass = "pill pill-danger";
  } else if (m?.mode === "dhw") {
    badgeText = "Hot Water";
    badgeClass = "pill pill-warn";
  } else if (m?.mode === "heating" || m?.mode === "burner") {
    badgeText = "Heating";
    badgeClass = "pill pill-heat";
  } else if (m?.mode === "pump_purge") {
    badgeText = "Pump / Purge";
    badgeClass = "pill pill-away";
  }

  const flowValText = m?.flowTempC != null ? formatTemp(m.flowTempC, loc) : `--.-°${loc.tempUnit}`;
  let returnSubText = `Return ${formatTemp(null, loc)}`;
  if (m?.returnTempC != null) {
    returnSubText = `Return ${formatTemp(m.returnTempC, loc)}`;
  } else if (m?.estReturnTempC != null) {
    returnSubText = `Est. ret ~${formatTemp(m.estReturnTempC, loc)}`;
  } else if (m?.mode === "pump_purge") {
    returnSubText = "Pre-purge / pump";
  } else if (m?.flowTempC != null && !m?.burnerOn) {
    returnSubText = "Pipe cooling";
  }

  const modValText = m?.modulationPct != null ? `${Math.round(Number(m.modulationPct))}%` : "--%";
  const netKw = Number(m?.netKw ?? 0);
  const powerSubText = netKw > 0
    ? `${netKw.toFixed(1)} kW net`
    : (m?.mode === "pump_purge" ? "No flame yet" : (m?.mode === "standby" ? "Burner idle" : "0.0 kW"));

  const isIdleBurner = Boolean(healthy && m && !m.burnerOn);
  const effValText = m?.efficiencyPct != null
    ? `${Math.round(Number(m.efficiencyPct))}%`
    : (isIdleBurner ? "Idle" : "--%");
  const effClass = m?.condensing === true
    ? "metric-val accent-green"
    : (m?.condensing === false ? "metric-val accent-amber" : "metric-val");
  const condensingSubText = m?.condensing === true
    ? (m.exhaustTempC != null ? `Condensing · Flue ${formatTemp(m.exhaustTempC, loc)}` : `Condensing (<${formatTemp(54, loc, { decimals: 0 })})`)
    : (m?.condensing === false
      ? (m.exhaustTempC != null ? `Non-condensing · Flue ${formatTemp(m.exhaustTempC, loc)}` : "Non-condensing")
      : (m?.mode === "pump_purge"
        ? "Pre-purge / pump"
        : (isIdleBurner ? "Burner off" : "Waiting for data")));

  const press = m?.pressureBar;
  const pressureValText = press != null ? `${Number(press).toFixed(1)} bar` : "-- bar";
  let pressureSubText = "System pressure";
  if (press != null) {
    if (press < 0.8) pressureSubText = "Low (<0.8 bar)";
    else if (press > 2.5) pressureSubText = "High (>2.5 bar)";
    else pressureSubText = "Healthy (1.0–2.0)";
  }

  const recFlowC = bb.recommendedFlow?.flowTempC;
  const cmdFlowC = bb.lastCommandedFlowC;
  let targetFlowValText = formatTemp(null, loc);
  if (bb.autoModulateFlow && cmdFlowC != null) {
    targetFlowValText = formatTemp(cmdFlowC, loc, { decimals: 0 });
  } else if (recFlowC != null) {
    targetFlowValText = formatTemp(recFlowC, loc, { decimals: 0 });
  }

  let targetFlowSubText = `Read-only · rec. (${rangeStr})`;
  if (bb.failSafeReverted) {
    targetFlowSubText = "Reverted to boiler dial";
  } else if (bb.autoModulateFlow && cmdFlowC != null) {
    targetFlowSubText = `Commanded (${rangeStr})`;
  } else if (bb.autoModulateFlow) {
    targetFlowSubText = `Auto-mod (${rangeStr})`;
  }

  const controlLabel = bb.autoModulateFlow ? "Auto-modulating flow" : "Read-only telemetry";
  let summaryLine = `Direct ${protoLabel} · ${controlLabel} (${rangeStr}) · Pressure ${pressureValText}`;
  if (!healthy) {
    summaryLine = bb.lastError
      ? `Boiler bridge offline (${bb.lastError}) — safely reverted to local boiler dial.`
      : `Waiting for live ${protoLabel} telemetry…`;
  } else if (m?.faultCode) {
    summaryLine = `Boiler reports fault code ${m.faultCode} · Pressure ${pressureValText}.`;
  } else if (m?.returnIsEstimated) {
    summaryLine = `${protoLabel} live · ${controlLabel} · Return estimated via EN 442 · Pressure ${pressureValText}`;
  }

  const pumpModText = m?.pumpModPct != null ? `${Math.round(Number(m.pumpModPct))}%` : "--%";
  const pumpSubText = m?.pumpModPct != null
    ? (Number(m.pumpModPct) > 0 ? "Circulating" : "Pump idle")
    : "Pump speed";
  const startsRateText = m?.startsPerHour24h != null
    ? `${Number(m.startsPerHour24h).toFixed(1)}/hr`
    : (m?.startsLastHour != null ? `${m.startsLastHour}/hr` : "--");
  const startsSubText = m?.heatStarts != null
    ? `${Number(m.heatStarts).toLocaleString("en-GB")} total starts`
    : "24h burner cycling";
  const condensing24hText = m?.condensingPct24h != null
    ? `${Math.round(Number(m.condensingPct24h))}%`
    : "--%";
  const condensing24hSubText = m?.condensingPct24h != null
    ? (Number(m.condensingPct24h) >= 85 ? "Optimal condensing" : "Watch flow temp")
    : "24h burn share";

  return {
    visible: true,
    healthy,
    protocolLabel: protoLabel,
    badgeText,
    badgeClass,
    flowValText,
    returnSubText,
    modValText,
    powerSubText,
    effValText,
    effClass,
    condensingSubText,
    pressureValText,
    pressureSubText,
    targetFlowValText,
    targetFlowSubText,
    pumpModText,
    pumpSubText,
    startsRateText,
    startsSubText,
    condensing24hText,
    condensing24hSubText,
    summaryLine,
  };
}

/**
 * Subtle conditional micro-signals for the Control Dial card:
 *  - Time-to-Target ETA (only while actively warming >= 0.2°C below target)
 *  - Live Boiler Firing pill (only while EMS-ESP/OpenTherm burner is actively firing)
 */
export function buildDialMicroSignals(status, activeRoom = null) {
  const loc = resolveLocale(status?.config);
  const th = activeRoom?.thermostat || status?.thermostat || {};
  const isOff = th.mode === "off";
  const indoor = th.temperatureC != null && Number.isFinite(Number(th.temperatureC)) ? Number(th.temperatureC) : null;
  const target = activeRoom?.decision?.desiredTargetC ?? th.targetC;
  const targetNum = target != null && Number.isFinite(Number(target)) ? Number(target) : null;
  const gap = (indoor != null && targetNum != null) ? (targetNum - indoor) : 0;

  let etaText = null;
  if (!isOff && (th.heatingInferred || activeRoom?.boost || gap >= 0.25) && gap >= 0.2) {
    let mins = null;
    const traj = status?.empc?.latestPlan?.trajectory;
    const nowMs = status?.now || Date.now();
    if (Array.isArray(traj) && traj.length > 0) {
      const hit = traj.find((p) => Number.isFinite(p?.tAirC) && p.tAirC >= (targetNum - 0.1) && Number(p.ts) > nowMs);
      if (hit) {
        mins = Math.round((Number(hit.ts) - nowMs) / 60000);
      }
    }
    if (mins == null) {
      const rate = Number(status?.thermal?.heatUpRateCPerHour || 0);
      if (Number.isFinite(rate) && rate >= 0.15) {
        mins = Math.round((gap / rate) * 60);
      }
    }
    if (mins != null && Number.isFinite(mins)) {
      const clamped = Math.max(2, Math.min(180, mins));
      const dur = clamped < 60
        ? `${clamped}m`
        : `${Math.floor(clamped / 60)}h${clamped % 60 ? ` ${clamped % 60}m` : ""}`;
      const prefix = th.heatingInferred ? "Warming" : "Calling";
      etaText = `${prefix} · ~${dur} to ${formatTemp(targetNum, loc, { decimals: loc.tempUnit === "F" ? 0 : 1 })}`;
    }
  }

  let burnerChipText = null;
  let burnerChipTone = "heat";
  const bb = status?.bridges?.boilerBus;
  const m = bb?.liveMetrics;
  if (bb?.enabled && bb?.healthy && m?.burnerOn) {
    const flowStr = m.flowTempC != null ? formatTemp(m.flowTempC, loc) : "";
    if (m.mode === "dhw") {
      burnerChipText = flowStr ? `Hot Water · ${flowStr}` : "Hot Water";
      burnerChipTone = "dhw";
    } else {
      const modStr = m.modulationPct != null ? `${Math.round(Number(m.modulationPct))}%` : "On";
      burnerChipText = flowStr ? `Burner ${modStr} · ${flowStr}` : `Burner ${modStr}`;
      burnerChipTone = "heat";
    }
  }

  return { etaText, burnerChipText, burnerChipTone };
}

/**
 * Extracts a short version label (e.g. "v49") from a Service Worker CACHE_NAME
 * such as "unbound-heat-v49".
 */
export function formatPwaVersionTag(cacheName) {
  if (!cacheName || typeof cacheName !== "string") return null;
  const trimmed = cacheName.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/-(v\d+(?:\.\d+)*)$/i);
  return m ? m[1] : trimmed;
}

/**
 * Pure view-model builder for the compact live version line in Settings.
 * Compares the executing client bundle + active Service Worker cache against the
 * live server package version and sw.js CACHE_NAME.
 */
export function buildAppVersionDisplay({
  serverVersion = null,
  serverPwaCache = null,
  clientPwaCache = null,
  activeCacheName = null,
  isStandalone = false,
  isHaIngress = false,
  isSecureContext = true,
  swControlled = false,
  updateReady = false,
  fromOfflineCache = false,
} = {}) {
  const clientTag = formatPwaVersionTag(clientPwaCache);
  const serverTag = formatPwaVersionTag(serverPwaCache);
  const activeCacheTag = formatPwaVersionTag(activeCacheName);
  const versionMismatch = Boolean(clientTag && serverTag && clientTag !== serverTag);
  const isUpdateAvailable = Boolean(updateReady || versionMismatch);

  const versionPart = serverVersion ? `Unbound Heat v${serverVersion}` : "Unbound Heat";
  const hasSwRuntime = !isHaIngress && (swControlled || Boolean(activeCacheTag) || isStandalone || isSecureContext);
  const pwaPrefix = hasSwRuntime ? "PWA" : "UI";

  let pwaPart = null;
  if (versionMismatch) {
    pwaPart = `${pwaPrefix} ${clientTag} → ${serverTag} ready`;
  } else if (updateReady && clientTag) {
    pwaPart = `${pwaPrefix} ${clientTag} (update ready)`;
  } else if (clientTag) {
    pwaPart = `${pwaPrefix} ${clientTag}`;
  } else if (serverTag) {
    pwaPart = `${pwaPrefix} ${serverTag}`;
  }

  let modeLabel = "Live";
  if (isHaIngress) modeLabel = "HA Ingress";
  else if (fromOfflineCache) modeLabel = "Offline cache";
  else if (isStandalone) modeLabel = "Standalone";
  else if (swControlled || activeCacheTag) modeLabel = "Browser";
  else if (!isSecureContext) modeLabel = "HTTP (no SW)";

  const parts = [versionPart, pwaPart, isUpdateAvailable ? null : modeLabel].filter(Boolean);
  return {
    text: parts.join(" · "),
    clientTag,
    serverTag,
    activeCacheTag,
    showReload: isUpdateAvailable,
    cacheVerified: Boolean(activeCacheTag && clientTag && activeCacheTag === clientTag),
  };
}

const DRIVER_LABELS = {
  matter: "Matter",
  ha_climate: "Home Assistant",
  mqtt_climate: "MQTT",
  hybrid: "Hybrid",
  simulated: "Demo Simulator",
};

export function formatDriverLabel(driver = "matter") {
  return DRIVER_LABELS[String(driver || "matter").toLowerCase()] || "Thermostat";
}

/**
 * Pure view-model builder for the top connection banner across all 5 thermostat drivers.
 */
export function buildConnectionBannerState({
  serverReachable = true,
  th = null,
  needsSetup = false,
  driver = "matter",
  offlineSnapshotAgeLabel = null,
} = {}) {
  const isOnline = Boolean(serverReachable && th?.connected && th?.available);
  if (!serverReachable) {
    return {
      isOnline: false,
      visible: true,
      text: offlineSnapshotAgeLabel
        ? `Offline — last updated ${offlineSnapshotAgeLabel}. Retrying connection...`
        : "Unbound Heat server unreachable. Retrying connection...",
    };
  }
  if (th && !isOnline && !needsSetup) {
    const drv = String(driver || th.driver || "matter").toLowerCase();
    let text = "Reconnecting to local Matter bridge...";
    if (drv === "ha_climate") text = "Reconnecting to Home Assistant climate bridge...";
    else if (drv === "mqtt_climate") text = "Reconnecting to local MQTT broker...";
    else if (drv === "hybrid") text = "Reconnecting to configured thermostat bridges...";
    else if (drv === "simulated") text = "Starting simulated Demo Mode thermostat...";
    return { isOnline: false, visible: true, text };
  }
  return { isOnline, visible: false, text: "" };
}
