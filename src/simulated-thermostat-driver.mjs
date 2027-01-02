/**
 * Unbound Heat v4.0.0 (Phase D): Opt-In Simulated 2R2C Thermostat Driver
 *
 * Lightweight zero-hardware sandbox driver simulating a 2R2C room envelope
 * (fast indoor air T_air + slow wall fabric T_env) coupled to a hydronic
 * heating source in memory. Lets anyone explore the full PWA, schedules,
 * Boost, Open Window, EKF, and eMPC before pairing physical hardware.
 *
 * Always paired with `demoMode: true` on `/api/status` and a 1-tap
 * `POST /api/setup/exit-demo` reset so simulated telemetry never contaminates
 * real home thermal calibration.
 */

import { EventEmitter } from "node:events";
import {
  createWriteEchoTracker,
  normalizeSetpointStepC,
  quantizeSetpoint,
  normalizeControlStyle,
  normalizeExternalOverrideMode,
} from "./thermostat-utils.mjs";

const DEFAULT_SIM_PARAMS = {
  cI: 0.65,       // Indoor air thermal capacitance (kWh/K)
  cE: 2.4,        // Envelope/wall thermal capacitance (kWh/K)
  gIe: 0.55,      // Air <-> inner wall conductance (kW/K, rIe ≈ 1.8 K/kW)
  gEa: 0.11,      // Wall <-> outdoor conductance (kW/K, rEa ≈ 9.1 K/kW)
  gIa: 0.025,     // Direct air <-> outdoor infiltration conductance (kW/K; total HTC ≈ 117 W/K)
  pMaxKw: 5.5,    // Max net space-heating output (kW)
  qIntKw: 0.24,   // Baseline internal heat gains (kW)
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v) {
  return Number(Number(v).toFixed(2));
}

/**
 * Pure 2R2C room + thermostat demand integrator for one simulated step.
 * Sub-steps internally at <= 60s so even large test steps stay numerically stable.
 */
export function stepSimulatedRoom(simState, dtSec, { outdoorC = 7.0, params = DEFAULT_SIM_PARAMS } = {}) {
  const dt = Math.max(0, Number(dtSec) || 0);
  const tOut = Number.isFinite(Number(outdoorC)) ? Number(outdoorC) : 7.0;
  const p = { ...DEFAULT_SIM_PARAMS, ...(params || {}) };

  let tAir = Number.isFinite(Number(simState.tAirC)) ? Number(simState.tAirC) : 19.4;
  let tEnv = Number.isFinite(Number(simState.tEnvC)) ? Number(simState.tEnvC) : 18.8;
  const targetC = Number.isFinite(Number(simState.targetC)) ? Number(simState.targetC) : 21.0;
  const mode = simState.mode === "off" ? "off" : "heat";
  const style = normalizeControlStyle(simState.controlStyle, "relay_tpi");
  const deadbandC = clamp(Number(simState.deadbandC) || 0.3, 0.1, 2.0);
  let heatingActive = Boolean(simState.heatingActive);
  let piHeatingDemand = Number.isFinite(Number(simState.piHeatingDemand)) ? Number(simState.piHeatingDemand) : 0;

  const computeDemand = (airC) => {
    if (mode === "off") {
      return { duty: 0, pct: 0, active: false };
    }
    const err = targetC - airC;
    if (style === "relay_hysteresis") {
      let nextActive = heatingActive;
      if (err >= deadbandC) nextActive = true;
      else if (err <= -deadbandC * 0.5) nextActive = false;
      return { duty: nextActive ? 1.0 : 0.0, pct: nextActive ? 100 : 0, active: nextActive };
    }
    const duty = clamp((err + 0.45) / 1.15, 0, 1);
    const pct = Math.round(duty * 100);
    return { duty, pct, active: pct >= 15 };
  };

  if (dt === 0) {
    const d0 = computeDemand(tAir);
    return {
      ...simState,
      tAirC: round2(tAir),
      tEnvC: round2(tEnv),
      piHeatingDemand: d0.pct,
      heatingActive: d0.active,
    };
  }

  const startAir = tAir;
  const maxSubStep = 60;
  let remaining = dt;
  let lastDemand = computeDemand(tAir);

  while (remaining > 0) {
    const stepSec = Math.min(maxSubStep, remaining);
    remaining -= stepSec;
    lastDemand = computeDemand(tAir);
    heatingActive = lastDemand.active;
    piHeatingDemand = lastDemand.pct;

    const qHeat = p.pMaxKw * lastDemand.duty;
    const dtHr = stepSec / 3600;
    const dAir = ((qHeat + p.qIntKw + p.gIe * (tEnv - tAir) + p.gIa * (tOut - tAir)) / p.cI) * dtHr;
    const dEnv = ((p.gIe * (tAir - tEnv) + p.gEa * (tOut - tEnv)) / p.cE) * dtHr;
    tAir = clamp(tAir + dAir, 5.0, 35.0);
    tEnv = clamp(tEnv + dEnv, 5.0, 35.0);
  }

  // Approximate constant-moisture indoor RH shift (~2.4% RH drop per +1°C warming)
  const baseRh = Number.isFinite(Number(simState.humidityPct)) ? Number(simState.humidityPct) : 49.0;
  const nextRh = clamp(baseRh - (tAir - startAir) * 2.4, 25.0, 85.0);

  return {
    ...simState,
    tAirC: round2(tAir),
    tEnvC: round2(tEnv),
    humidityPct: Number(nextRh.toFixed(1)),
    piHeatingDemand,
    heatingActive,
  };
}

export class SimulatedThermostatDriver extends EventEmitter {
  constructor({
    bindings = [],
    echoTracker = null,
    echoWindowMs = 15000,
    defaultControlStyle = "relay_tpi",
    defaultDeadbandC = 0.3,
    stepIntervalMs = 15000,
    timeScale = 1,
    getOutdoorTempC = () => 7.0,
    initialTempC = 19.4,
    initialTargetC = 21.0,
    initialHumidityPct = 49.0,
    params = DEFAULT_SIM_PARAMS,
  } = {}) {
    super();
    this.echoTracker = echoTracker || createWriteEchoTracker(echoWindowMs);
    this.defaultControlStyle = normalizeControlStyle(defaultControlStyle, "relay_tpi");
    this.defaultDeadbandC = clamp(Number(defaultDeadbandC) || 0.3, 0.1, 2.0);
    this.stepIntervalMs = Math.max(250, Number(stepIntervalMs) || 15000);
    this.timeScale = Math.max(0.1, Number(timeScale) || 1);
    this.getOutdoorTempC = typeof getOutdoorTempC === "function" ? getOutdoorTempC : () => 7.0;
    this.initialTempC = clamp(Number(initialTempC) || 19.4, 8, 28);
    this.initialTargetC = clamp(Number(initialTargetC) || 21.0, 8, 28);
    this.initialHumidityPct = clamp(Number(initialHumidityPct) || 49.0, 25, 85);
    this.params = { ...DEFAULT_SIM_PARAMS, ...(params || {}) };

    this.nodes = new Map();
    this.sensors = new Map();
    this.bindingsByNode = new Map();
    this.started = false;
    this.connected = false;
    this._timer = null;
    this._lastTickAt = null;
    this.nodeId = 1;

    this.reconcileBindings(bindings);
  }

  _buildNodeRecord(id, binding = null, existing = null) {
    const now = Date.now();
    const controlStyle = normalizeControlStyle(
      binding?.controlStyle ?? existing?.controlStyle,
      this.defaultControlStyle
    );
    const deadbandC = binding?.deadbandC != null && Number.isFinite(Number(binding.deadbandC))
      ? clamp(Number(binding.deadbandC), 0.1, 2.0)
      : (existing?.deadbandC ?? this.defaultDeadbandC);
    const setpointStepC = normalizeSetpointStepC(binding?.setpointStepC ?? existing?.setpointStepC, 0.5);
    const externalOverrideMode = normalizeExternalOverrideMode(
      binding?.externalOverrideMode ?? existing?.externalOverrideMode
    );
    const baseAir = existing?.tAirC ?? Number((this.initialTempC + (id === 1 ? 0 : -0.6)).toFixed(2));
    const baseEnv = existing?.tEnvC ?? Number((baseAir - 1.5).toFixed(2));
    const baseTarget = existing?.targetC ?? this.initialTargetC;
    const baseMode = existing?.mode ?? "heat";

    const seeded = stepSimulatedRoom(
      {
        tAirC: baseAir,
        tEnvC: baseEnv,
        targetC: baseTarget,
        mode: baseMode,
        humidityPct: existing?.humidityPct ?? this.initialHumidityPct,
        controlStyle,
        deadbandC,
        heatingActive: existing?.heatingActive ?? false,
        piHeatingDemand: existing?.piHeatingDemand ?? 0,
      },
      0,
      { outdoorC: this._readOutdoorC(), params: this.params }
    );

    return {
      connected: this.connected,
      driver: "simulated",
      nodeId: id,
      externalId: binding?.externalId || existing?.externalId || `sim:room_${id}`,
      name: binding?.name || existing?.name || (id === 1 ? "Living Room (Demo)" : `Demo Room ${id}`),
      available: true,
      stale: false,
      isPassiveSensor: false,
      vendor: "Unbound Heat Demo",
      model: "Simulated 2R2C Thermostat",
      serial: `DEMO-2R2C-${String(id).padStart(3, "0")}`,
      firmware: "4.0.0-sim",
      temperatureC: seeded.tAirC,
      tAirC: seeded.tAirC,
      tEnvC: seeded.tEnvC,
      targetC: seeded.targetC,
      minC: 5.0,
      maxC: 30.0,
      setpointStepC,
      controlStyle,
      deadbandC,
      externalOverrideMode,
      mode: seeded.mode,
      piHeatingDemand: seeded.piHeatingDemand,
      runningState: seeded.heatingActive ? 1 : 0,
      heatingActive: seeded.heatingActive,
      humidityPct: seeded.humidityPct,
      batteryLevel: "ok",
      batteryPct: 100,
      lastUpdatedAt: existing?.lastUpdatedAt ?? now,
      lastReportAt: existing?.lastReportAt ?? now,
      lastTempReportAt: existing?.lastTempReportAt ?? now,
      lastTempEmitAt: existing?.lastTempEmitAt ?? now,
      firstSeenAt: existing?.firstSeenAt ?? now,
      tempFault: false,
    };
  }

  _readOutdoorC() {
    try {
      const v = Number(this.getOutdoorTempC?.());
      return Number.isFinite(v) ? v : 7.0;
    } catch {
      return 7.0;
    }
  }

  reconcileBindings(bindings = [], { defaultControlStyle, defaultDeadbandC } = {}) {
    if (defaultControlStyle) this.defaultControlStyle = normalizeControlStyle(defaultControlStyle);
    if (Number.isFinite(Number(defaultDeadbandC))) {
      this.defaultDeadbandC = clamp(Number(defaultDeadbandC), 0.1, 2.0);
    }

    const simBindings = (Array.isArray(bindings) ? bindings : []).filter((b) => b && b.driver === "simulated");
    const thermostatBindings = simBindings.filter((b) => b.role !== "sensor");
    const sensorBindings = simBindings.filter((b) => b.role === "sensor");

    this.bindingsByNode.clear();
    const nextNodeIds = new Set();
    const nextSensorIds = new Set();

    if (thermostatBindings.length === 0) {
      // Always provide a ready-to-use Living Room sandbox node when Demo Mode is active
      const existing = this.nodes.get(1);
      const rec = this._buildNodeRecord(1, null, existing);
      this.nodes.set(1, rec);
      nextNodeIds.add(1);
    } else {
      for (const b of thermostatBindings) {
        const id = Number(b.nodeId);
        if (!Number.isInteger(id) || id <= 0) continue;
        this.bindingsByNode.set(id, b);
        const rec = this._buildNodeRecord(id, b, this.nodes.get(id));
        this.nodes.set(id, rec);
        nextNodeIds.add(id);
      }
    }

    for (const b of sensorBindings) {
      const id = Number(b.nodeId);
      if (!Number.isInteger(id) || id <= 0) continue;
      this.bindingsByNode.set(id, b);
      const prev = this.sensors.get(id);
      const now = Date.now();
      this.sensors.set(id, {
        connected: this.connected,
        driver: "simulated",
        nodeId: id,
        externalId: b.externalId || `sim:sensor_${id}`,
        name: b.name || `Demo Sensor ${id}`,
        available: true,
        stale: false,
        isPassiveSensor: true,
        vendor: "Unbound Heat Demo",
        model: "Simulated Room Sensor",
        temperatureC: prev?.temperatureC ?? 18.9,
        humidityPct: prev?.humidityPct ?? 51.0,
        lastUpdatedAt: prev?.lastUpdatedAt ?? now,
        lastReportAt: prev?.lastReportAt ?? now,
        lastTempReportAt: prev?.lastTempReportAt ?? now,
        firstSeenAt: prev?.firstSeenAt ?? now,
      });
      nextSensorIds.add(id);
    }

    for (const id of [...this.nodes.keys()]) {
      if (!nextNodeIds.has(id)) this.nodes.delete(id);
    }
    for (const id of [...this.sensors.keys()]) {
      if (!nextSensorIds.has(id)) this.sensors.delete(id);
    }

    const firstId = [...this.nodes.keys()].sort((a, b) => a - b)[0];
    if (firstId != null) this.nodeId = firstId;
  }

  hasNode(nodeId) {
    return this.nodes.has(Number(nodeId));
  }

  getState(nodeId = this.nodeId) {
    const rec = this.nodes.get(Number(nodeId ?? this.nodeId));
    if (!rec) return null;
    return { ...rec, connected: this.connected };
  }

  getAllNodes() {
    return [...this.nodes.values()]
      .sort((a, b) => a.nodeId - b.nodeId)
      .map((n) => ({ ...n, connected: this.connected }));
  }

  getAllSensors() {
    const out = [];
    for (const n of this.nodes.values()) {
      out.push({
        nodeId: n.nodeId,
        driver: "simulated",
        externalId: n.externalId,
        name: n.name,
        isPassiveSensor: false,
        available: n.available,
        stale: false,
        temperatureC: n.temperatureC,
        humidityPct: n.humidityPct,
        lastReportAt: n.lastReportAt,
        lastTempReportAt: n.lastTempReportAt,
      });
    }
    for (const s of this.sensors.values()) {
      out.push({ ...s, connected: this.connected });
    }
    return out.sort((a, b) => a.nodeId - b.nodeId);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.connected = true;
    this._lastTickAt = Date.now();

    if (this.nodes.size === 0) {
      this.reconcileBindings([]);
    }
    for (const rec of this.nodes.values()) {
      rec.connected = true;
      rec.lastUpdatedAt = this._lastTickAt;
      rec.lastReportAt = this._lastTickAt;
      rec.lastTempReportAt = this._lastTickAt;
    }

    this.emit("log", `Simulated 2R2C Demo Mode active (${this.nodes.size} virtual room${this.nodes.size === 1 ? "" : "s"})`);
    this.emit("connected", { driver: "simulated", ts: this._lastTickAt });
    this.emit("ready", this.getState());
    this.emit("nodes_changed", this.getAllNodes());
    this.emit("state", this.getState());

    this._timer = setInterval(() => this.tick(), this.stepIntervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    const wasConnected = this.connected;
    this.started = false;
    this.connected = false;
    for (const rec of this.nodes.values()) {
      rec.connected = false;
    }
    if (wasConnected) {
      this.emit("disconnected", { driver: "simulated", ts: Date.now() });
    }
  }

  tick(explicitDtSec = null) {
    if (!this.started) return;
    const now = Date.now();
    const rawDtSec = explicitDtSec != null
      ? Math.max(0, Number(explicitDtSec) || 0)
      : Math.max(1, ((now - (this._lastTickAt ?? now)) / 1000) * this.timeScale);
    this._lastTickAt = now;
    const outdoorC = this._readOutdoorC();

    for (const [id, rec] of this.nodes.entries()) {
      const next = stepSimulatedRoom(rec, rawDtSec, { outdoorC, params: this.params });
      rec.tAirC = next.tAirC;
      rec.tEnvC = next.tEnvC;
      rec.temperatureC = next.tAirC;
      rec.humidityPct = next.humidityPct;
      rec.piHeatingDemand = next.piHeatingDemand;
      rec.heatingActive = next.heatingActive;
      rec.runningState = next.heatingActive ? 1 : 0;
      rec.lastUpdatedAt = now;
      rec.lastReportAt = now;
      rec.lastTempReportAt = now;
      rec.lastTempEmitAt = now;
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
    }

    for (const [id, sensor] of this.sensors.entries()) {
      const primary = this.nodes.get(this.nodeId);
      if (primary) {
        sensor.temperatureC = round2(primary.temperatureC - 0.5);
        sensor.humidityPct = clamp(Number((primary.humidityPct + 1.5).toFixed(1)), 25, 85);
      }
      sensor.lastUpdatedAt = now;
      sensor.lastReportAt = now;
      sensor.lastTempReportAt = now;
      this.emit("sensor_state", { nodeId: id, state: { ...sensor } });
    }

    this.emit("state", this.getState());
  }

  async setTargetTemperature(tempC, optsOrNodeId = {}) {
    const opts = typeof optsOrNodeId === "number" ? { nodeId: optsOrNodeId } : (optsOrNodeId || {});
    const id = Number(opts.nodeId ?? this.nodeId);
    const rec = this.nodes.get(id);
    if (!rec) throw new Error(`Simulated thermostat node ${id} not found`);

    const rawTemp = Number(tempC);
    if (!Number.isFinite(rawTemp)) {
      throw new Error("Invalid target temperature");
    }
    const stepC = normalizeSetpointStepC(opts.stepC ?? rec.setpointStepC, 0.5);
    const clamped = clamp(rawTemp, rec.minC, rec.maxC);
    const quantized = quantizeSetpoint(clamped, stepC);
    const now = Date.now();

    this.echoTracker.recordWrite(id, "target", quantized, now);
    rec.targetC = quantized;
    const stepped = stepSimulatedRoom(rec, 0, { outdoorC: this._readOutdoorC(), params: this.params });
    rec.piHeatingDemand = stepped.piHeatingDemand;
    rec.heatingActive = stepped.heatingActive;
    rec.runningState = stepped.heatingActive ? 1 : 0;
    rec.lastUpdatedAt = now;
    rec.lastReportAt = now;

    this.emit("node_state", { nodeId: id, state: this.getState(id) });
    this.emit("state", this.getState());
    return { ok: true, nodeId: id, targetC: quantized };
  }

  async setSystemMode(mode, optsOrNodeId = {}) {
    const opts = typeof optsOrNodeId === "number" ? { nodeId: optsOrNodeId } : (optsOrNodeId || {});
    const id = Number(opts.nodeId ?? this.nodeId);
    const rec = this.nodes.get(id);
    if (!rec) throw new Error(`Simulated thermostat node ${id} not found`);

    const normMode = String(mode || "heat").trim().toLowerCase() === "off" ? "off" : "heat";
    const now = Date.now();

    this.echoTracker.recordWrite(id, "mode", normMode, now);
    rec.mode = normMode;
    const stepped = stepSimulatedRoom(rec, 0, { outdoorC: this._readOutdoorC(), params: this.params });
    rec.piHeatingDemand = stepped.piHeatingDemand;
    rec.heatingActive = stepped.heatingActive;
    rec.runningState = stepped.heatingActive ? 1 : 0;
    rec.lastUpdatedAt = now;
    rec.lastReportAt = now;

    this.emit("node_state", { nodeId: id, state: this.getState(id) });
    this.emit("state", this.getState());
    return { ok: true, nodeId: id, mode: normMode };
  }

  /**
   * Simulates a physical wall-dial adjustment (for tests or interactive sandbox checks).
   */
  simulateExternalChange({ nodeId = this.nodeId, targetC = undefined, mode = undefined } = {}) {
    const id = Number(nodeId);
    const rec = this.nodes.get(id);
    if (!rec) throw new Error(`Simulated thermostat node ${id} not found`);
    const now = Date.now();

    if (targetC !== undefined && Number.isFinite(Number(targetC))) {
      const prev = rec.targetC;
      const next = quantizeSetpoint(clamp(Number(targetC), rec.minC, rec.maxC), rec.setpointStepC);
      rec.targetC = next;
      if (Math.abs(next - prev) >= 0.05 && !this.echoTracker.isEcho(id, "target", next, now)) {
        this.emit("external_override", { nodeId: id, kind: "target", prev, value: next, ts: now });
      }
    }
    if (mode !== undefined) {
      const prev = rec.mode;
      const next = String(mode).trim().toLowerCase() === "off" ? "off" : "heat";
      rec.mode = next;
      if (next !== prev && !this.echoTracker.isEcho(id, "mode", next, now)) {
        this.emit("external_override", { nodeId: id, kind: "mode", prev, value: next, ts: now });
      }
    }
    const stepped = stepSimulatedRoom(rec, 0, { outdoorC: this._readOutdoorC(), params: this.params });
    rec.piHeatingDemand = stepped.piHeatingDemand;
    rec.heatingActive = stepped.heatingActive;
    rec.runningState = stepped.heatingActive ? 1 : 0;
    rec.lastUpdatedAt = now;
    this.emit("node_state", { nodeId: id, state: this.getState(id) });
    this.emit("state", this.getState());
    return this.getState(id);
  }
}
