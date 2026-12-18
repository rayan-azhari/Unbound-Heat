import { EventEmitter } from "node:events";
import { deepMerge } from "./config.mjs";

function roundHalf(c) {
  return Math.round(c * 2) / 2;
}

function getLondonNow(timezone = "Europe/London") {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const weekday = parts.find((p) => p.type === "weekday")?.value || "Mon";
  const hour = Number(parts.find((p) => p.type === "hour")?.value || 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value || 0);
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  return { weekday, hour, minute, minutesOfDay: hour * 60 + minute, isWeekend };
}

function parseHHMM(str) {
  const [h, m] = String(str || "00:00").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export class HeatingAutomationEngine extends EventEmitter {
  constructor({ db, matter, weather, presence }) {
    super();
    this.db = db;
    this.matter = matter;
    this.weather = weather;
    this.presence = presence;

    this.config = this.db.getConfig();
    this.timer = null;
    this.logTimer = null;

    // Restore active timed overrides across restarts
    const savedRuntime = this.db.getRuntimeState();
    const now = Date.now();
    this.boost = savedRuntime.boost && savedRuntime.boost.expiresAt > now ? savedRuntime.boost : null;
    this.manualHold = savedRuntime.manualHold && savedRuntime.manualHold.expiresAt > now ? savedRuntime.manualHold : null;
    this.openWindow = savedRuntime.openWindow && savedRuntime.openWindow.expiresAt > now ? savedRuntime.openWindow : null;
    this.evalChain = Promise.resolve();

    // Rolling recent indoor temperature readings for Open Window detection & thermal learning
    this.tempBuffer = []; // { ts, tempC, humidityPct, targetC, mode }
    this.thermalTracker = null; // { kind: 'heatup'|'cooldown', startTs, startTempC }

    this.lastDecision = {
      desiredMode: "heat",
      desiredTargetC: 21.0,
      reasonCode: "init",
      reasonText: "Initializing controller...",
      details: {},
      evaluatedAt: Date.now(),
    };

    this.bindEvents();
  }

  persistRuntime() {
    this.db.saveRuntimeState({
      boost: this.boost,
      manualHold: this.manualHold,
      openWindow: this.openWindow,
    });
  }

  bindEvents() {
    this.matter.on("ready", () => {
      this.recordTempSample(this.matter.getState());
      this.evaluateAndApply("matter_ready");
    });

    this.matter.on("state", (state) => {
      this.recordTempSample(state);
      this.checkOpenWindow(state);
      this.updateThermalLearning(state);
      this.emit("update");
    });

    this.matter.on("external_override", (evt) => {
      const holdMin = this.config.mode?.manualHoldMinutes ?? 120;
      const mState = this.matter.getState();
      // Clear conflicting boost if user physically touched thermostat
      this.boost = null;
      this.manualHold = {
        targetC: mState.targetC,
        mode: mState.mode,
        startedAt: Date.now(),
        expiresAt: Date.now() + holdMin * 60 * 1000,
        source: "Wall thermostat / tado° app",
      };
      this.persistRuntime();
      this.db.logEvent(
        "override",
        `Manual adjustment detected (${mState.mode === "off" ? "Off" : `${mState.targetC}°C`})`,
        `Holding for ${holdMin} min (changed externally from ${evt.prev} to ${evt.value})`
      );
      this.evaluateAndApply("external_override");
    });

    this.presence.on("changed", (pState) => {
      this.db.logEvent(
        "presence",
        pState.isHome ? "Presence: Home" : "Presence: Away",
        pState.isHome
          ? "Phone detected on Wi-Fi — resuming home heating"
          : `All tracked phones left Wi-Fi — dropping to ${this.config.temperatures.awayC}°C`
      );
      // Clear manual hold when everyone leaves so Away mode actually saves gas
      if (!pState.isHome && this.manualHold) {
        this.manualHold = null;
        this.persistRuntime();
      }
      this.evaluateAndApply("presence_changed");
    });

    this.weather.on("update", () => {
      this.evaluateAndApply("weather_update");
    });
  }

  start() {
    // Evaluate automation every 30s
    this.timer = setInterval(() => this.evaluateAndApply("tick"), 30 * 1000);
    // Log telemetry snapshot to SQLite every 2 minutes
    this.logTimer = setInterval(() => this.logTelemetrySnapshot(), 2 * 60 * 1000);
    // Daily DB pruning
    setInterval(() => this.db.pruneOldData(90), 24 * 60 * 60 * 1000);

    setTimeout(() => {
      this.evaluateAndApply("startup");
      this.logTelemetrySnapshot();
    }, 3000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.logTimer) clearInterval(this.logTimer);
  }

  getConfig() {
    return this.config;
  }

  updateConfig(patch) {
    this.config = this.db.saveConfig(deepMerge(this.config, patch));
    this.db.logEvent("config", "Settings updated", "Configuration saved from dashboard");
    this.weather.refresh();
    this.presence.poll();
    this.evaluateAndApply("config_update");
    return this.config;
  }

  // --- User Actions from Dashboard ---

  async setManualTarget(targetC, holdMinutes = null) {
    const mins = holdMinutes ?? this.config.mode?.manualHoldMinutes ?? 120;
    const clamped = Math.max(5.0, Math.min(30.0, Math.round(targetC * 2) / 2));
    this.boost = null;
    this.openWindow = null;
    if (this.config.mode.activeMode === "off") {
      this.config = this.db.saveConfig({ ...this.config, mode: { ...this.config.mode, activeMode: "auto" } });
    }
    this.manualHold = {
      targetC: clamped,
      mode: "heat",
      startedAt: Date.now(),
      expiresAt: Date.now() + mins * 60 * 1000,
      source: "Dashboard",
    };
    this.persistRuntime();
    this.db.logEvent("manual", `Target set to ${clamped.toFixed(1)}°C`, `Holding for ${mins} min`);
    await this.evaluateAndApply("dashboard_manual");
  }

  async startBoost({ deltaC = null, targetC = null, minutes = 30 }) {
    const mState = this.matter.getState();
    const base = mState.targetC ?? this.config.temperatures.dayC;
    const desired = targetC != null ? targetC : base + (deltaC ?? 1.5);
    const clamped = Math.max(10.0, Math.min(26.0, roundHalf(desired)));

    this.openWindow = null;
    this.manualHold = null;
    this.boost = {
      targetC: clamped,
      startedAt: Date.now(),
      expiresAt: Date.now() + minutes * 60 * 1000,
      label: `${clamped.toFixed(1)}°C for ${minutes}m`,
    };
    this.persistRuntime();
    this.db.logEvent("boost", `Boost started: ${clamped.toFixed(1)}°C`, `Duration: ${minutes} minutes`);
    await this.evaluateAndApply("boost_start");
  }

  async cancelOverrides() {
    this.boost = null;
    this.manualHold = null;
    this.openWindow = null;
    this.persistRuntime();
    this.db.logEvent("auto", "Resumed automatic schedule", "Cleared manual hold / boost / window pause");
    await this.evaluateAndApply("cancel_overrides");
  }

  async setActiveMode(modeName) {
    const allowed = ["auto", "eco", "holiday", "off"];
    if (!allowed.includes(modeName)) throw new Error(`Invalid mode: ${modeName}`);
    this.config = this.db.saveConfig({
      ...this.config,
      mode: { ...this.config.mode, activeMode: modeName },
    });
    if (modeName !== "auto") {
      this.boost = null;
      this.manualHold = null;
      this.persistRuntime();
    }
    this.db.logEvent("mode", `Mode switched to ${modeName.toUpperCase()}`, "");
    await this.evaluateAndApply("mode_change");
  }

  async setWfhToday(enabled) {
    this.config = this.db.saveConfig({
      ...this.config,
      mode: { ...this.config.mode, wfhToday: Boolean(enabled) },
    });
    this.db.logEvent("schedule", enabled ? "WFH schedule enabled" : "WFH schedule disabled", "");
    await this.evaluateAndApply("wfh_toggle");
  }

  async setPresenceOverride(forceState) {
    const val = forceState === "home" || forceState === "away" ? forceState : null;
    this.config = this.db.saveConfig({
      ...this.config,
      presence: { ...this.config.presence, forceState: val },
    });
    await this.presence.poll();
    this.db.logEvent("presence", val ? `Presence forced: ${val.toUpperCase()}` : "Presence returned to Auto Wi-Fi", "");
    await this.evaluateAndApply("presence_override");
  }

  // --- Open Window Detection ---

  recordTempSample(state) {
    if (state.temperatureC == null) return;
    const now = Date.now();
    this.tempBuffer.push({
      ts: now,
      tempC: state.temperatureC,
      humidityPct: state.humidityPct,
      targetC: state.targetC,
      mode: state.mode,
    });
    // Keep last 45 minutes in memory
    const cutoff = now - 45 * 60 * 1000;
    this.tempBuffer = this.tempBuffer.filter((s) => s.ts >= cutoff);
  }

  checkOpenWindow(state) {
    const owCfg = this.config.openWindow;
    if (!owCfg?.enabled || state.temperatureC == null) return;
    const now = Date.now();

    // If currently paused for open window, check early resume if temp rises back up
    if (this.openWindow) {
      if (state.temperatureC < this.openWindow.minTempSeenC) {
        this.openWindow.minTempSeenC = state.temperatureC;
      }
      const elapsedMin = (now - this.openWindow.detectedAt) / 60000;
      const risenC = state.temperatureC - this.openWindow.minTempSeenC;
      if (elapsedMin >= 5 && risenC >= (owCfg.minResumeRiseC ?? 0.15)) {
        this.openWindow = null;
        this.persistRuntime();
        this.db.logEvent(
          "window",
          "Open window closed — resuming heating",
          `Indoor temp stabilized & rose +${risenC.toFixed(2)}°C`
        );
        this.evaluateAndApply("window_closed_early");
      }
      return;
    }

    // Only detect when heating is active or indoor > outdoor by at least 3°C
    const w = this.weather.getData();
    const outdoorC = w?.current?.tempC;
    if (outdoorC != null && state.temperatureC - outdoorC < 2.5) return;

    const windowMs = (owCfg.windowMinutes ?? 6) * 60 * 1000;
    const recent = this.tempBuffer.filter((s) => now - s.ts <= windowMs);
    if (recent.length < 2) return;

    let peakTemp = -Infinity;
    let peakTs = now;
    for (const s of recent) {
      if (s.tempC > peakTemp) {
        peakTemp = s.tempC;
        peakTs = s.ts;
      }
    }

    const dropC = Number((peakTemp - state.temperatureC).toFixed(2));
    const dtMin = (now - peakTs) / 60000;
    if (dtMin >= 0.5 && dropC >= (owCfg.dropThresholdC ?? 0.6)) {
      const pauseMin = owCfg.pauseMinutes ?? 20;
      this.openWindow = {
        detectedAt: now,
        expiresAt: now + pauseMin * 60 * 1000,
        dropC,
        triggerTempC: state.temperatureC,
        minTempSeenC: state.temperatureC,
      };
      this.persistRuntime();
      this.db.logEvent(
        "window",
        `Open window detected (-${dropC.toFixed(2)}°C in ${Math.max(1, Math.round(dtMin))}m)`,
        `Pausing boiler for ${pauseMin} minutes`
      );
      this.evaluateAndApply("open_window_detected");
    }
  }

  // --- Thermal Rate Learner (Heat-up & Cool-down °C/hr) ---

  updateThermalLearning(state) {
    if (state.temperatureC == null || state.targetC == null || this.openWindow) return;
    const now = Date.now();
    const gap = state.targetC - state.temperatureC;

    const desiredKind =
      state.mode === "heat" && gap >= 0.8
        ? "heatup"
        : state.mode === "off" || gap <= -0.8
          ? "cooldown"
          : null;

    if (!desiredKind) {
      this.thermalTracker = null;
      return;
    }

    if (!this.thermalTracker || this.thermalTracker.kind !== desiredKind) {
      this.thermalTracker = { kind: desiredKind, startTs: now, startTempC: state.temperatureC };
      return;
    }

    const elapsedHr = (now - this.thermalTracker.startTs) / 3600000;
    const deltaTemp = state.temperatureC - this.thermalTracker.startTempC;

    // Record clean sample after >= 25 min with measurable change
    if (desiredKind === "heatup" && elapsedHr >= 0.4 && deltaTemp >= 0.4) {
      const rate = Number((deltaTemp / elapsedHr).toFixed(2));
      if (rate >= 0.3 && rate <= 5.0) {
        const w = this.weather.getData();
        const deltaT = w?.current?.tempC != null ? state.temperatureC - w.current.tempC : 13;
        this.db.addThermalSample("heatup", rate, Number(deltaT.toFixed(1)), w?.current?.windKmh, w?.current?.directWm2);
        this.thermalTracker = { kind: desiredKind, startTs: now, startTempC: state.temperatureC };
      }
    } else if (desiredKind === "cooldown" && elapsedHr >= 0.6 && deltaTemp <= -0.25) {
      const rate = Number((Math.abs(deltaTemp) / elapsedHr).toFixed(2));
      if (rate >= 0.08 && rate <= 2.5) {
        const w = this.weather.getData();
        const deltaT = w?.current?.tempC != null ? state.temperatureC - w.current.tempC : 13;
        this.db.addThermalSample("cooldown", rate, Number(deltaT.toFixed(1)), w?.current?.windKmh, w?.current?.directWm2);
        this.thermalTracker = { kind: desiredKind, startTs: now, startTempC: state.temperatureC };
      }
    }
  }

  getEffectiveThermalRates() {
    const stats = this.db.getThermalStats();
    const fp = this.config.flatProfile || {};
    const flowC = fp.boilerFlowTempC ?? 70;
    const areaM2 = fp.floorAreaM2 ?? 60;

    // Radiator output scales roughly as ((T_flow - 20) / (60 - 20))^1.3 (EN 442 radiator exponent)
    // Smaller flats heat up slightly faster per kW of installed radiator output
    const flowFactor = Math.pow(Math.max(0.35, (flowC - 20) / 40), 1.3);
    const areaFactor = Math.max(0.7, Math.min(1.3, 60 / Math.max(25, areaM2)));
    const priorHeat = (fp.heatUpRateCPerHour ?? 1.8) * flowFactor * areaFactor;
    const priorCool = fp.coolDownRateCPerHour ?? 0.48;

    // Blend learned SQLite average smoothly with 12th-floor 60m² + flow-temp physics prior
    const heatWeight = Math.min(0.8, stats.heatupSamples / 10);
    const coolWeight = Math.min(0.8, stats.cooldownSamples / 10);

    const heatUpRate = stats.heatupAvgRate
      ? priorHeat * (1 - heatWeight) + stats.heatupAvgRate * heatWeight
      : priorHeat;
    const coolDownRate = stats.cooldownAvgRate
      ? priorCool * (1 - coolWeight) + stats.cooldownAvgRate * coolWeight
      : priorCool;

    // Estimate boiler return temp (~14°C drop across radiators) & condensing efficiency curve
    const estReturnC = Math.round(flowC - 14);
    const condensingStatus =
      estReturnC <= 46 ? "High efficiency (deep condensing)" :
      estReturnC <= 54 ? "Good (condensing)" :
      "Low condensing (flow temp high)";

    // Approximate condensing gas boiler thermal efficiency vs return temperature (%)
    const estimatedEfficiencyPct =
      estReturnC <= 35 ? 95 :
      estReturnC <= 45 ? 93 :
      estReturnC <= 52 ? 90 :
      estReturnC <= 55 ? 87 :
      83;
    const estimatedSavingsPct = Math.max(0, Number((((estimatedEfficiencyPct - 83) / 83) * 100).toFixed(1)));

    // Weather-based recommended CH flow temperature for this flat
    const w = this.weather.getData();
    const outC = w?.current?.tempC ?? 8;
    const windMult = w?.exposure?.windHeatLossMultiplier ?? 1.0;
    const effOutC = outC - (windMult - 1) * 6;
    const recommendedFlowC =
      effOutC <= 0 ? 63 :
      effOutC <= 5 ? 60 :
      effOutC <= 10 ? 57 :
      55;

    return {
      heatUpRateCPerHour: Number(heatUpRate.toFixed(2)),
      coolDownRateCPerHour: Number(coolDownRate.toFixed(2)),
      floorAreaM2: areaM2,
      boilerFlowTempC: flowC,
      estReturnC,
      condensingStatus,
      estimatedEfficiencyPct,
      estimatedSavingsPct,
      recommendedFlowC,
      ...stats,
    };
  }

  // --- Schedule + Adaptive Pre-Heating + Weather Compensation ---

  getScheduleEvaluation() {
    const tz = this.config.location?.timezone || "Europe/London";
    const nowLocal = getLondonNow(tz);
    const schedName = this.config.mode?.wfhToday
      ? "wfh"
      : nowLocal.isWeekend
        ? "weekend"
        : "weekday";

    const rawBlocks = this.config.schedules?.[schedName] || this.config.schedules.weekday;
    const blocks = [...rawBlocks]
      .map((b) => ({ ...b, mins: parseHHMM(b.start) }))
      .sort((a, b) => a.mins - b.mins);

    let activeIdx = 0;
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].mins <= nowLocal.minutesOfDay) activeIdx = i;
    }

    const currentBlock = blocks[activeIdx] || { start: "00:00", targetC: this.config.temperatures.dayC, label: "Day", mins: 0 };
    const nextIdx = (activeIdx + 1) % blocks.length;
    const nextBlock = blocks[nextIdx];
    let minutesUntilNext = nextBlock.mins - nowLocal.minutesOfDay;
    if (minutesUntilNext <= 0) minutesUntilNext += 24 * 60;

    return {
      scheduleName: schedName,
      localTime: `${String(nowLocal.hour).padStart(2, "0")}:${String(nowLocal.minute).padStart(2, "0")}`,
      weekday: nowLocal.weekday,
      currentBlock,
      nextBlock,
      minutesUntilNext,
    };
  }

  computeDecision() {
    const now = Date.now();
    const mState = this.matter.getState();
    const wData = this.weather.getData();
    const pState = this.presence.getState();
    const thermal = this.getEffectiveThermalRates();
    const sched = this.getScheduleEvaluation();

    // Expire timed states cleanly
    let runtimeChanged = false;
    if (this.openWindow && now >= this.openWindow.expiresAt) {
      this.openWindow = null;
      runtimeChanged = true;
      this.db.logEvent("window", "Open window pause ended", "Resuming normal heating control");
    }
    if (this.boost && now >= this.boost.expiresAt) {
      this.boost = null;
      runtimeChanged = true;
      this.db.logEvent("boost", "Boost timer finished", "Returning to automatic control");
    }
    if (this.manualHold && now >= this.manualHold.expiresAt) {
      this.manualHold = null;
      runtimeChanged = true;
      this.db.logEvent("auto", "Manual hold expired", "Returning to automatic control");
    }
    if (runtimeChanged) this.persistRuntime();

    // 1. System Off
    if (this.config.mode?.activeMode === "off") {
      return {
        desiredMode: "off",
        desiredTargetC: this.config.temperatures.frostMinC,
        reasonCode: "system_off",
        reasonText: "Heating turned Off",
        details: { sched, thermal },
        evaluatedAt: now,
      };
    }

    // 2. Open Window Pause
    if (this.openWindow) {
      const remMin = Math.max(1, Math.ceil((this.openWindow.expiresAt - now) / 60000));
      return {
        desiredMode: "off",
        desiredTargetC: mState.targetC ?? this.config.temperatures.awayC,
        reasonCode: "open_window",
        reasonText: `Open window pause (-${this.openWindow.dropC}°C drop) · ${remMin}m left`,
        details: { openWindow: this.openWindow, sched, thermal },
        evaluatedAt: now,
      };
    }

    // 3. Boost
    if (this.boost) {
      const remMin = Math.max(1, Math.ceil((this.boost.expiresAt - now) / 60000));
      return {
        desiredMode: "heat",
        desiredTargetC: this.boost.targetC,
        reasonCode: "boost",
        reasonText: `Boost active (${this.boost.targetC.toFixed(1)}°C) · ${remMin}m left`,
        details: { boost: this.boost, sched, thermal },
        evaluatedAt: now,
      };
    }

    // 4. Manual Hold
    if (this.manualHold) {
      const remMin = Math.max(1, Math.ceil((this.manualHold.expiresAt - now) / 60000));
      return {
        desiredMode: this.manualHold.mode || "heat",
        desiredTargetC: this.manualHold.targetC ?? this.config.temperatures.dayC,
        reasonCode: "manual_hold",
        reasonText: `Manual hold (${this.manualHold.source}) · ${remMin}m left`,
        details: { manualHold: this.manualHold, sched, thermal },
        evaluatedAt: now,
      };
    }

    // 5. Holiday / Eco Modes
    if (this.config.mode?.activeMode === "holiday") {
      return {
        desiredMode: "heat",
        desiredTargetC: this.config.temperatures.holidayC,
        reasonCode: "holiday",
        reasonText: `Holiday frost-guard mode (${this.config.temperatures.holidayC}°C)`,
        details: { sched, thermal },
        evaluatedAt: now,
      };
    }

    // 6. Presence Away (Geofencing via Wi-Fi)
    if (this.config.presence?.enabled && !pState.isHome) {
      return {
        desiredMode: "heat",
        desiredTargetC: this.config.temperatures.awayC,
        reasonCode: "away",
        reasonText: `Auto-Away (no phones on Wi-Fi) · ${this.config.temperatures.awayC}°C`,
        details: { sched, thermal },
        evaluatedAt: now,
      };
    }

    if (this.config.mode?.activeMode === "eco") {
      return {
        desiredMode: "heat",
        desiredTargetC: this.config.temperatures.ecoC,
        reasonCode: "eco",
        reasonText: `Eco mode active (${this.config.temperatures.ecoC}°C)`,
        details: { sched, thermal },
        evaluatedAt: now,
      };
    }

    // 7. Auto Schedule + Adaptive Pre-Heating + 12th-Floor Weather Compensation
    let targetC = sched.currentBlock.targetC;
    let reasonCode = "schedule";
    let reasonText = `${sched.scheduleName.toUpperCase()} schedule · ${sched.currentBlock.label} (${targetC.toFixed(1)}°C)`;

    const weatherCompOn = this.config.flatProfile?.weatherCompEnabled !== false;
    const exposure = wData?.exposure;
    const outdoorC = wData?.current?.tempC ?? 10;
    const indoorC = mState.temperatureC ?? targetC;

    // 7a. Adaptive Pre-Heating before a warmer upcoming block
    let preheatInfo = null;
    if (weatherCompOn && sched.nextBlock.targetC > targetC + 0.4) {
      const neededRiseC = Math.max(0, sched.nextBlock.targetC - indoorC);
      if (neededRiseC > 0.2) {
        // On a 12th-floor flat, cold outdoor temp + W/N wind slows effective heat-up rate
        const deltaT = Math.max(4, sched.nextBlock.targetC - outdoorC);
        const coldPenalty = Math.max(0.75, Math.min(1.45, deltaT / 13));
        const windMult = exposure?.windHeatLossMultiplier ?? 1.0;
        const effectiveRate = Math.max(0.45, thermal.heatUpRateCPerHour / (coldPenalty * Math.sqrt(windMult)));
        const maxLead = this.config.flatProfile?.maxPreheatMinutes ?? 90;
        const requiredLeadMin = Math.min(maxLead, Math.ceil((neededRiseC / effectiveRate) * 60 + 8));

        preheatInfo = {
          nextTargetC: sched.nextBlock.targetC,
          nextLabel: sched.nextBlock.label,
          nextStart: sched.nextBlock.start,
          minutesUntilNext: sched.minutesUntilNext,
          requiredLeadMin,
          effectiveRateCPerHr: Number(effectiveRate.toFixed(2)),
        };

        if (sched.minutesUntilNext <= requiredLeadMin) {
          targetC = sched.nextBlock.targetC;
          reasonCode = "preheat";
          reasonText = `Adaptive pre-heating to ${targetC.toFixed(1)}°C for ${sched.nextBlock.start} (${outdoorC.toFixed(1)}°C out, 12F wind ×${windMult})`;
        }
      }
    }

    // 7b. West-Facing Afternoon Solar Gain Anti-Overshoot
    let solarTrimmed = false;
    if (
      weatherCompOn &&
      reasonCode === "schedule" &&
      exposure?.solarGainActive &&
      indoorC >= targetC - 0.6 &&
      targetC >= 19.0
    ) {
      const trim = this.config.flatProfile?.westSolarTrimC ?? 0.5;
      targetC = roundHalf(targetC - trim);
      solarTrimmed = true;
      reasonCode = "solar_trim";
      reasonText = `West-wall solar gain (${exposure.currentDirectWm2} W/m²) · trimmed -${trim}°C to avoid overshoot`;
    }

    return {
      desiredMode: "heat",
      desiredTargetC: roundHalf(targetC),
      reasonCode,
      reasonText,
      details: { sched, thermal, preheatInfo, solarTrimmed },
      evaluatedAt: now,
    };
  }

  evaluateAndApply(trigger = "tick") {
    const run = async () => {
      const decision = this.computeDecision();
      this.lastDecision = decision;

      const mState = this.matter.getState();
      if (!mState.connected || !mState.available) {
        this.emit("update");
        return decision;
      }

      try {
        // Apply mode first if changed
        if (mState.mode !== decision.desiredMode) {
          const res = await this.matter.setSystemMode(decision.desiredMode, { source: `auto:${trigger}` });
          if (!res?.skipped) {
            this.db.logEvent("action", `Thermostat mode → ${decision.desiredMode.toUpperCase()}`, decision.reasonText);
          }
        }

        // Apply target temperature when in heat mode and target differs >= 0.1°C
        if (
          decision.desiredMode === "heat" &&
          (mState.targetC == null || Math.abs(mState.targetC - decision.desiredTargetC) >= 0.1)
        ) {
          const res = await this.matter.setTargetTemperature(decision.desiredTargetC, { source: `auto:${trigger}` });
          if (!res?.skipped) {
            this.db.logEvent(
              "action",
              `Target → ${decision.desiredTargetC.toFixed(1)}°C`,
              decision.reasonText
            );
          }
        }
      } catch (err) {
        this.db.logEvent("error", "Matter command failed", err.message);
      }

      this.emit("update");
      return decision;
    };

    const next = this.evalChain.then(run, run);
    this.evalChain = next.catch(() => {});
    return next;
  }

  isHeatingInferred(mState) {
    if (!mState || mState.mode !== "heat" || mState.temperatureC == null || mState.targetC == null) {
      return false;
    }
    // Boiler relay fires when indoor temp is below target (with small deadband hysteresis)
    if (mState.temperatureC <= mState.targetC - 0.15) return true;
    // Also check if temp is actively rising while within 0.15°C of target
    if (mState.temperatureC <= mState.targetC + 0.15 && this.tempBuffer.length >= 2) {
      const prev = this.tempBuffer[Math.max(0, this.tempBuffer.length - 3)];
      if (mState.temperatureC - prev.tempC > 0.05) return true;
    }
    return false;
  }

  logTelemetrySnapshot() {
    const mState = this.matter.getState();
    if (mState.temperatureC == null) return;
    const wData = this.weather.getData();
    const pState = this.presence.getState();

    this.db.insertReading({
      ts: Date.now(),
      indoor_c: mState.temperatureC,
      target_c: mState.targetC,
      humidity_pct: mState.humidityPct,
      mode: mState.mode,
      heating_inferred: this.isHeatingInferred(mState),
      outdoor_c: wData?.current?.tempC ?? null,
      apparent_c: wData?.current?.apparentC ?? null,
      wind_kmh: wData?.current?.windKmh ?? null,
      wind_dir: wData?.current?.windDir ?? null,
      solar_wm2: wData?.current?.directWm2 ?? null,
      presence_home: pState.isHome,
      reason: this.lastDecision?.reasonCode || null,
    });
  }

  getFullStatus() {
    const mState = this.matter.getState();
    const wData = this.weather.getData();
    const pState = this.presence.getState();
    const summary24h = this.db.getDailySummary(Date.now() - 24 * 60 * 60 * 1000);
    const thermal = this.getEffectiveThermalRates();

    return {
      now: Date.now(),
      thermostat: {
        ...mState,
        heatingInferred: this.isHeatingInferred(mState),
      },
      decision: this.lastDecision,
      boost: this.boost,
      manualHold: this.manualHold,
      openWindow: this.openWindow,
      presence: pState,
      weather: wData,
      thermal,
      summary24h,
      config: this.config,
    };
  }
}
