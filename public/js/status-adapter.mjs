/**
 * Unbound Heat v3.1.0: Pure view-model adapters for Everyday "Home At a Glance" & offline snapshots.
 */

const OFFLINE_SNAPSHOT_KEY = "uh_last_status_snapshot_v1";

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
