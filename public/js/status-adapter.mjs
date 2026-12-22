/**
 * Unbound Heat v3.1.0: Pure view-model adapters for Everyday "Home At a Glance" & offline snapshots.
 */

const OFFLINE_SNAPSHOT_KEY = "uh_last_status_snapshot_v1";

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundHalf(v) {
  return Math.round(v * 2) / 2;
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
  const thermal = status?.thermal || {};
  const w = status?.weather || {};
  const room = activeRoom || (Array.isArray(status?.rooms) ? status.rooms[0] : null);
  const th = room?.thermostat || status?.thermostat || {};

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
  const loopWarm = Boolean(th.heatingInferred || (Number(th.piHeatingDemandPct) >= 15));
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
    // Set Matter setpoint enough above indoor so TPI doesn't taper prematurely during a timed burst
    const desiredTarget = indoorC != null
      ? clampNum(roundHalf(Math.max(indoorC + Math.max(1.0, predictedRiseC + 0.4), (curTargetC ?? indoorC) + 0.5)), 15.0, 26.0)
      : null;
    const endHint = predictedEndC != null ? ` to ~${predictedEndC.toFixed(1)}°C` : "";
    return {
      id,
      kind: "timed",
      primaryLabel,
      subLabel: `~+${predictedRiseC.toFixed(1)}°`,
      minutes,
      targetC: desiredTarget,
      deltaC: desiredTarget == null ? Number(Math.max(1.0, predictedRiseC + 0.5).toFixed(1)) : null,
      predictedRiseC,
      predictedEndC,
      toastText: `${primaryLabel} boost (~+${predictedRiseC.toFixed(1)}°C${endHint})`,
      title: `Heat for ${minutes} min (~+${predictedRiseC.toFixed(1)}°C${endHint} at ${effectiveRateCPerHr.toFixed(2)}°C/hr)`,
    };
  };

  // Chip 3: +1.0° target with adaptive realistic duration (+10m hold buffer)
  const plusOneTargetC = indoorC != null
    ? clampNum(roundHalf(indoorC + 1.0), 15.0, 26.0)
    : null;
  const plusOneGap = plusOneTargetC != null && indoorC != null ? Math.max(0.5, plusOneTargetC - indoorC) : 1.0;
  const plusOneMins = computeTargetMinutes(plusOneGap, 25, 180);
  const plusOneChip = {
    id: "target_plus1",
    kind: "target",
    primaryLabel: "+1.0°",
    subLabel: `~${formatBoostMinutes(plusOneMins)}`,
    minutes: plusOneMins,
    targetC: plusOneTargetC,
    deltaC: plusOneTargetC == null ? 1.0 : null,
    predictedRiseC: Number(plusOneGap.toFixed(1)),
    predictedEndC: plusOneTargetC,
    toastText: plusOneTargetC != null
      ? `Boost to ${plusOneTargetC.toFixed(1)}°C (~${formatBoostMinutes(plusOneMins)})`
      : `Boost +1.0°C (~${formatBoostMinutes(plusOneMins)})`,
    title: plusOneTargetC != null
      ? `Warm to ${plusOneTargetC.toFixed(1)}°C (~${formatBoostMinutes(plusOneMins)} incl. warm-up & 10m hold)`
      : `Warm by +1.0°C (~${formatBoostMinutes(plusOneMins)})`,
  };

  // Chip 4: Smart Cozy Target (always meaningfully above current room temp) with adaptive duration
  let cozyTargetC = Math.max(22.0, roundHalf(dayC + 1.0));
  if (indoorC != null && indoorC >= cozyTargetC - 0.8) {
    cozyTargetC = clampNum(roundHalf(indoorC + 1.5), 22.0, 25.0);
  }
  if (plusOneTargetC != null && Math.abs(cozyTargetC - plusOneTargetC) < 0.5) {
    cozyTargetC = clampNum(roundHalf(plusOneTargetC + 1.0), 22.0, 25.5);
  }
  const cozyGap = indoorC != null ? Math.max(0.8, cozyTargetC - indoorC) : 2.0;
  const cozyMins = computeTargetMinutes(cozyGap, 30, 210);
  const cozyChip = {
    id: "target_cozy",
    kind: "target",
    primaryLabel: `${cozyTargetC.toFixed(1)}°`,
    subLabel: `~${formatBoostMinutes(cozyMins)}`,
    minutes: cozyMins,
    targetC: cozyTargetC,
    deltaC: null,
    predictedRiseC: Number(cozyGap.toFixed(1)),
    predictedEndC: cozyTargetC,
    toastText: `Boost to ${cozyTargetC.toFixed(1)}°C (~${formatBoostMinutes(cozyMins)})`,
    title: `Warm to ${cozyTargetC.toFixed(1)}°C (~${formatBoostMinutes(cozyMins)} incl. warm-up & 10m hold)`,
  };

  return {
    effectiveRateCPerHr,
    loopWarm,
    rampMin,
    metaLabel: `~${effectiveRateCPerHr.toFixed(2)}°/hr ${loopWarm ? "· warm" : "now"}`,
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
    return {
      currency: "£",
      outdoorTempText: "--°C",
      outdoorCondText: "-",
      cost24hText: "£0.00",
      effSubText: "--% eff",
      nextTargetText: "--°",
      nextTimeText: "Schedule",
      mouldRiskLevel: "safe",
      mouldBadgeText: "Air Safe",
      mouldBadgeClass: "pill pill-home",
      summaryLine: "Initialising controller…",
    };
  }

  const cur = status.config?.energy?.currencySymbol || status.config?.energy?.currency || "£";
  const wCur = status.weather?.current;
  const hygro = status.hygrothermal;
  const fdd = status.fdd;
  const room = activeRoom || (Array.isArray(status.rooms) ? status.rooms[0] : null);

  const effPct =
    status.energy24h?.regimes?.effectiveEfficiencyPct ??
    status.energy24h?.effectiveEfficiencyPct ??
    status.energy24h?.condensingEfficiencyPct ??
    status.thermal?.estimatedEfficiencyPct ??
    null;

  const nextBlk =
    room?.decision?.details?.sched?.nextBlock ??
    status.decision?.details?.sched?.nextBlock ??
    status.schedule?.nextBlock ??
    null;

  const lvl = hygro?.mouldRiskLevel || "safe";
  const mouldBadgeText = lvl === "safe" ? "Air Safe" : (lvl === "high" ? "Mould Risk" : "Watch Moisture");
  const mouldBadgeClass = `pill ${lvl === "safe" ? "pill-home" : (lvl === "high" ? "pill-danger" : "pill-warn")}`;
  const fddNote = fdd && !fdd.healthy ? `${fdd.incidentCount} boiler/TRV notice · ` : "";
  const reasonText = room?.decision?.reasonText || status.decision?.reasonText || "Running automatically";

  return {
    currency: cur,
    outdoorTempText: wCur?.tempC != null ? `${Number(wCur.tempC).toFixed(1)}°C` : "--°C",
    outdoorCondText: wCur?.condition || "-",
    cost24hText: `${cur}${Number(status.energy24h?.estCost || 0).toFixed(2)}`,
    effSubText: effPct != null ? `${Math.round(Number(effPct))}% eff` : "--% eff",
    nextTargetText: nextBlk?.targetC != null ? `${Number(nextBlk.targetC).toFixed(1)}°` : "--°",
    nextTimeText: nextBlk?.start ? `at ${nextBlk.start}` : "Schedule",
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
