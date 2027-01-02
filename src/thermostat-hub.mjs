/**
 * Unbound Heat v4.0.0 (Phase A): Composite Hybrid ThermostatHub
 *
 * Multiplexes Matter, Home Assistant `climate.*`, and MQTT (`zigbee2mqtt_trv`,
 * `esphome_climate`, `shelly_trv`, `generic_json`) thermostats & sensors behind
 * the exact interface consumed by HeatingAutomationEngine — using persisted
 * stable integer `nodeId` bindings for zero SQLite schema breakage.
 */

import { EventEmitter } from "node:events";
import { MatterThermostatClient } from "./matter-client.mjs";
import { HaClimateDriver } from "./ha-climate-driver.mjs";
import { MqttClimateDriver } from "./mqtt-climate-driver.mjs";
import { SimulatedThermostatDriver } from "./simulated-thermostat-driver.mjs";
import {
  createWriteEchoTracker,
  normalizeSetpointStepC,
  normalizeControlStyle,
  normalizeExternalOverrideMode,
} from "./thermostat-utils.mjs";

export { createWriteEchoTracker } from "./thermostat-utils.mjs";

export function allocateStableNodeId(existingBindings = [], {
  bindingDriver = "ha_climate",
  hubDriver = "ha_climate",
  extraUsedIds = [],
} = {}) {
  const used = new Set();
  for (const b of Array.isArray(existingBindings) ? existingBindings : []) {
    const id = Number(b?.nodeId);
    if (Number.isInteger(id) && id > 0) used.add(id);
  }
  for (const id of Array.isArray(extraUsedIds) ? extraUsedIds : []) {
    const n = Number(id);
    if (Number.isInteger(n) && n > 0) used.add(n);
  }
  const start = hubDriver === "hybrid" && bindingDriver !== "matter" ? 101 : 1;
  for (let cand = start; cand <= 65535; cand++) {
    if (!used.has(cand)) return cand;
  }
  for (let cand = 1; cand < start; cand++) {
    if (!used.has(cand)) return cand;
  }
  throw new Error("No available thermostat nodeId slots (1..65535 exhausted)");
}

export class ThermostatHub extends EventEmitter {
  constructor({
    getConfig = () => ({}),
    matterConfig = {},
    matterClient = null,
    haBridge = null,
    mqttClient = null,
    simulatedDriver = null,
    getOutdoorTempC = null,
    echoWindowMs = 15000,
    enforceCooldownMs = 30000,
  } = {}) {
    super();
    this.getConfig = getConfig;
    this.matterConfig = { ...matterConfig };
    this.getOutdoorTempC = typeof getOutdoorTempC === "function" ? getOutdoorTempC : null;
    this.echoWindowMs = Math.max(1000, Number(echoWindowMs) || 15000);
    this.enforceCooldownMs = Math.max(0, Number(enforceCooldownMs ?? 30000));
    this.echoTracker = createWriteEchoTracker(this.echoWindowMs);

    this.matterDriver = matterClient || null;
    this._matterListenersBound = false;
    this._matterStarted = false;

    this.haDriver = new HaClimateDriver({
      haBridge,
      echoTracker: this.echoTracker,
    });
    this.mqttDriver = new MqttClimateDriver({
      mqttClient,
      echoTracker: this.echoTracker,
    });
    this.simulatedDriver = simulatedDriver || null;
    this._simulatedListenersBound = false;

    this.started = false;
    this.connected = false;
    this.driver = "matter";
    this.nodeId = Number(matterConfig?.nodeId || 1);
    this.configuredNodeId = this.nodeId;
    this.bindings = [];
    this.bindingsByNode = new Map();
    this.defaultControlStyle = "relay_tpi";
    this.defaultDeadbandC = 0.3;
    this._lastEnforceAt = new Map(); // nodeId -> ts
    this._configSignature = null;
    this._haBridge = haBridge || null;
    this._mqttClient = mqttClient || null;

    this._bindSubDriver(this.haDriver, "ha_climate");
    this._bindSubDriver(this.mqttDriver, "mqtt_climate");
    if (this.matterDriver) {
      this._bindMatterDriver(this.matterDriver);
    }
    if (this.simulatedDriver) {
      this._simulatedListenersBound = true;
      this._bindSubDriver(this.simulatedDriver, "simulated");
    }

    this.reconcileConfig(this._readConfig());
  }

  _ensureSimulatedDriver() {
    if (!this.simulatedDriver) {
      this.simulatedDriver = new SimulatedThermostatDriver({
        echoTracker: this.echoTracker,
        defaultControlStyle: this.defaultControlStyle,
        defaultDeadbandC: this.defaultDeadbandC,
        getOutdoorTempC: () => this.getOutdoorTempC?.() ?? 7.0,
      });
    }
    if (!this._simulatedListenersBound) {
      this._simulatedListenersBound = true;
      this._bindSubDriver(this.simulatedDriver, "simulated");
    }
    return this.simulatedDriver;
  }

  _readConfig() {
    try {
      return this.getConfig?.() || {};
    } catch {
      return {};
    }
  }

  _wantsMatter(driver = this.driver) {
    return driver === "matter" || driver === "hybrid";
  }

  _wantsHa(driver = this.driver) {
    return driver === "ha_climate" || driver === "hybrid";
  }

  _wantsMqtt(driver = this.driver) {
    return driver === "mqtt_climate" || driver === "hybrid";
  }

  _wantsSimulated(driver = this.driver) {
    return driver === "simulated";
  }

  _ensureMatterDriver() {
    if (!this.matterDriver) {
      const cfg = this._readConfig();
      const mCfg = {
        ...(cfg.matter || {}),
        ...this.matterConfig,
      };
      this.matterDriver = new MatterThermostatClient(mCfg);
    }
    if (!this._matterListenersBound) {
      this._bindMatterDriver(this.matterDriver);
    }
    return this.matterDriver;
  }

  _bindMatterDriver(drv) {
    if (!drv || this._matterListenersBound) return;
    this._matterListenersBound = true;
    drv.on("ready", () => {
      if (!this._wantsMatter()) return;
      this._reconcilePrimaryNodeId();
      this._syncConnected();
      this.emit("ready", this.getState());
      this.emit("update", this.getState());
    });
    drv.on("node_state", ({ nodeId }) => {
      if (!this._wantsMatter()) return;
      this._reconcilePrimaryNodeId();
      const enriched = this.getState(nodeId);
      this.emit("node_state", { nodeId, state: enriched });
      this.emit("update", enriched);
    });
    drv.on("state", () => {
      if (!this._wantsMatter()) return;
      this._syncConnected();
      this.emit("state", this.getState());
    });
    drv.on("nodes_changed", () => {
      if (!this._wantsMatter()) return;
      this._reconcilePrimaryNodeId();
      this.emit("nodes_changed", this.getAllNodes());
      this.emit("update", this.getState());
    });
    drv.on("sensor_state", (payload) => {
      if (!this._wantsMatter()) return;
      this.emit("sensor_state", payload);
      this.emit("update", payload);
    });
    drv.on("external_override", (evt) => {
      if (!this._wantsMatter()) return;
      this._handleExternalChange({ ...evt, driver: "matter" });
    });
    drv.on("log", (m) => this.emit("log", m));
    drv.on("error_log", (m) => this.emit("error_log", m));
  }

  _bindSubDriver(drv, driverName) {
    if (!drv) return;
    const isActive = () => {
      if (driverName === "ha_climate") return this._wantsHa();
      if (driverName === "mqtt_climate") return this._wantsMqtt();
      if (driverName === "simulated") return this._wantsSimulated();
      return false;
    };

    drv.on("connected", () => {
      if (!isActive()) return;
      this._syncConnected();
    });
    drv.on("disconnected", () => {
      if (!isActive()) return;
      this._syncConnected();
    });
    drv.on("ready", () => {
      if (!isActive()) return;
      this._reconcilePrimaryNodeId();
      this._syncConnected();
      this.emit("ready", this.getState());
      this.emit("update", this.getState());
    });
    drv.on("node_state", ({ nodeId }) => {
      if (!isActive()) return;
      this._reconcilePrimaryNodeId();
      const enriched = this.getState(nodeId);
      this.emit("node_state", { nodeId, state: enriched });
      this.emit("update", enriched);
    });
    drv.on("state", () => {
      if (!isActive()) return;
      this._syncConnected();
      this.emit("state", this.getState());
    });
    drv.on("sensor_state", (payload) => {
      if (!isActive()) return;
      this.emit("sensor_state", payload);
      this.emit("update", payload);
    });
    drv.on("nodes_changed", () => {
      if (!isActive()) return;
      this._reconcilePrimaryNodeId();
      this.emit("nodes_changed", this.getAllNodes());
    });
    drv.on("external_override", (evt) => {
      if (!isActive()) return;
      this._handleExternalChange({ ...evt, driver: driverName });
    });
    drv.on("log", (m) => this.emit("log", m));
    drv.on("error_log", (m) => this.emit("error_log", m));
  }

  _handleExternalChange(evt) {
    const nodeId = Number(evt?.nodeId ?? this.nodeId);
    const now = Number.isFinite(evt?.ts) ? evt.ts : Date.now();
    const binding = this.bindingsByNode.get(nodeId);
    const overrideMode = normalizeExternalOverrideMode(binding?.externalOverrideMode);

    if (overrideMode === "enforce") {
      const lastTs = this._lastEnforceAt.get(nodeId) ?? -Infinity;
      const rateLimited = (now - lastTs) < this.enforceCooldownMs;
      if (!rateLimited) {
        this._lastEnforceAt.set(nodeId, now);
      }
      const driftEvt = { ...evt, nodeId, ts: now, mode: "enforce", rateLimited };
      this.emit(
        "log",
        `Node ${nodeId} (${evt.driver || "thermostat"}) external ${evt.kind} drift (${evt.prev} -> ${evt.value}); enforce mode ${rateLimited ? "rate-limited" : "re-asserting target"}`
      );
      this.emit("external_drift", driftEvt);
      return;
    }

    this.emit("external_override", { ...evt, nodeId, ts: now });
  }

  attachBridges({ haBridge = undefined, mqttClient = undefined } = {}) {
    if (haBridge !== undefined) {
      this._haBridge = haBridge;
      this.haDriver.attachBridge(haBridge);
    }
    if (mqttClient !== undefined) {
      this._mqttClient = mqttClient;
      this.mqttDriver.attachMqttClient(mqttClient);
    }
    this._syncConnected();
  }

  isMatterConnected() {
    return Boolean(this._wantsMatter() && this.matterDriver?.connected);
  }

  _computeConnected() {
    if (this.driver === "matter") return Boolean(this.matterDriver?.connected);
    if (this.driver === "ha_climate") return Boolean(this.haDriver?.connected);
    if (this.driver === "mqtt_climate") return Boolean(this.mqttDriver?.connected);
    if (this.driver === "simulated") return Boolean(this.simulatedDriver?.connected);
    if (this.driver === "hybrid") {
      return Boolean(
        this.matterDriver?.connected ||
        this.haDriver?.connected ||
        this.mqttDriver?.connected
      );
    }
    return false;
  }

  _syncConnected() {
    const next = this._computeConnected();
    if (next === this.connected) return;
    this.connected = next;
    this.emit(next ? "connected" : "disconnected", { driver: this.driver, ts: Date.now() });
  }

  _isBindingDriverActive(bindingDriver) {
    if (bindingDriver === "ha_climate") return this._wantsHa();
    if (bindingDriver === "mqtt_climate") return this._wantsMqtt();
    if (bindingDriver === "matter") return this._wantsMatter();
    if (bindingDriver === "simulated") return this._wantsSimulated();
    return false;
  }

  _reconcilePrimaryNodeId() {
    const cfg = this._readConfig();
    const prefId = Number(cfg?.thermostat?.primaryNodeId || cfg?.matter?.nodeId || this.configuredNodeId || 1);
    const nodes = this.getAllNodes();
    if (nodes.some((n) => n.nodeId === prefId)) {
      this.nodeId = prefId;
      return;
    }
    if (nodes.some((n) => n.nodeId === this.nodeId)) {
      return;
    }
    if (nodes.length > 0) {
      this.nodeId = nodes[0].nodeId;
      return;
    }
    const firstThermostatBinding = this.bindings.find((b) => b.role !== "sensor" && this._isBindingDriverActive(b.driver));
    this.nodeId = Number(firstThermostatBinding?.nodeId || prefId || 1);
  }

  reconcileConfig(cfgInput = null) {
    const cfg = cfgInput || this._readConfig();
    const thCfg = cfg?.thermostat || {};
    const prevDriver = this.driver;
    const prevSig = this._configSignature;
    const nextDriver = ["matter", "ha_climate", "mqtt_climate", "hybrid", "simulated"].includes(thCfg.driver)
      ? thCfg.driver
      : "matter";

    this.driver = nextDriver;
    this.defaultControlStyle = normalizeControlStyle(thCfg.defaultControlStyle, "relay_tpi");
    this.defaultDeadbandC = Number.isFinite(Number(thCfg.defaultDeadbandC))
      ? Math.max(0.1, Math.min(2.0, Number(thCfg.defaultDeadbandC)))
      : 0.3;
    this.configuredNodeId = Number(thCfg.primaryNodeId || cfg?.matter?.nodeId || this.configuredNodeId || 1);

    const rawBindings = Array.isArray(thCfg.bindings) ? thCfg.bindings : [];
    this.bindings = rawBindings.map((b) => ({ ...b, nodeId: Number(b.nodeId) })).filter((b) => Number.isInteger(b.nodeId) && b.nodeId > 0);
    this.bindingsByNode.clear();
    for (const b of this.bindings) {
      this.bindingsByNode.set(b.nodeId, b);
    }

    const nextSig = JSON.stringify({
      driver: nextDriver,
      defaultControlStyle: this.defaultControlStyle,
      defaultDeadbandC: this.defaultDeadbandC,
      primaryNodeId: this.configuredNodeId,
      bindings: this.bindings,
    });
    this._configSignature = nextSig;

    const driverOpts = {
      defaultControlStyle: this.defaultControlStyle,
      defaultDeadbandC: this.defaultDeadbandC,
    };
    this.haDriver.reconcileBindings(this.bindings, driverOpts);
    this.mqttDriver.reconcileBindings(this.bindings, driverOpts);
    if (this._wantsSimulated()) {
      const sim = this._ensureSimulatedDriver();
      sim.reconcileBindings?.(this.bindings, driverOpts);
    } else if (this.simulatedDriver?.reconcileBindings) {
      this.simulatedDriver.reconcileBindings(this.bindings, driverOpts);
    }

    if (this.started) {
      this._reconcileRunningDrivers();
    }

    this._reconcilePrimaryNodeId();
    this._syncConnected();
    if (prevDriver !== nextDriver || (this.started && prevSig !== null && prevSig !== nextSig)) {
      this.emit("nodes_changed", this.getAllNodes());
      this.emit("update", this.getState());
    }
  }

  _reconcileRunningDrivers() {
    if (this._wantsMatter()) {
      const m = this._ensureMatterDriver();
      if (!this._matterStarted) {
        this._matterStarted = true;
        m.start();
      }
    } else if (this._matterStarted && this.matterDriver) {
      this._matterStarted = false;
      this.matterDriver.stop();
    }

    if (this._wantsHa()) {
      if (!this.haDriver.started) this.haDriver.start();
      else this.haDriver._syncSubscriptions();
    } else if (this.haDriver.started) {
      this.haDriver.stop();
    }

    if (this._wantsMqtt()) {
      if (!this.mqttDriver.started) this.mqttDriver.start();
      else this.mqttDriver._subscribeAllTopics();
    } else if (this.mqttDriver.started) {
      this.mqttDriver.stop();
    }

    if (this._wantsSimulated()) {
      const sim = this._ensureSimulatedDriver();
      if (!sim.started) sim.start?.();
    } else if (this.simulatedDriver?.started) {
      this.simulatedDriver.stop?.();
    }
  }

  start() {
    this.started = true;
    this.reconcileConfig(this._readConfig());
    this._syncConnected();
  }

  stop() {
    this.started = false;
    if (this._matterStarted && this.matterDriver) {
      this._matterStarted = false;
      this.matterDriver.stop();
    }
    this.haDriver.stop();
    this.mqttDriver.stop();
    this.simulatedDriver?.stop?.();
    this._syncConnected();
  }

  _enrichNodeState(raw, driverName) {
    if (!raw) return null;
    const id = Number(raw.nodeId);
    const binding = this.bindingsByNode.get(id);
    const controlStyle = normalizeControlStyle(
      binding?.controlStyle ?? raw.controlStyle,
      this.defaultControlStyle
    );
    const deadbandC = binding?.deadbandC != null && Number.isFinite(Number(binding.deadbandC))
      ? Number(binding.deadbandC)
      : (raw.deadbandC != null && Number.isFinite(Number(raw.deadbandC)) ? Number(raw.deadbandC) : this.defaultDeadbandC);
    const setpointStepC = binding?.setpointStepC != null && Number.isFinite(Number(binding.setpointStepC))
      ? normalizeSetpointStepC(binding.setpointStepC)
      : normalizeSetpointStepC(raw.setpointStepC, 0.5);
    const externalOverrideMode = normalizeExternalOverrideMode(
      binding?.externalOverrideMode ?? raw.externalOverrideMode
    );
    return {
      ...raw,
      driver: raw.driver || driverName,
      externalId: raw.externalId ?? binding?.externalId ?? String(id),
      controlStyle,
      deadbandC,
      setpointStepC,
      externalOverrideMode,
    };
  }

  _resolveOwnerDriver(nodeId, { includeSensors = false } = {}) {
    const id = Number(nodeId);
    if (this._wantsHa() && (this.haDriver.hasNode(id) || (includeSensors && this.haDriver.sensors.has(id)))) {
      return { name: "ha_climate", drv: this.haDriver };
    }
    if (this._wantsMqtt() && (this.mqttDriver.hasNode(id) || (includeSensors && this.mqttDriver.sensors.has(id)))) {
      return { name: "mqtt_climate", drv: this.mqttDriver };
    }
    if (this._wantsSimulated() && (this.simulatedDriver?.hasNode?.(id) || (includeSensors && this.simulatedDriver?.sensors?.has(id)))) {
      return { name: "simulated", drv: this.simulatedDriver };
    }
    if (this._wantsMatter() && this.matterDriver) {
      if (this.matterDriver.nodes?.has(id) || (includeSensors && this.matterDriver.sensors?.has(id)) || this.driver === "matter") {
        return { name: "matter", drv: this.matterDriver };
      }
    }
    const binding = this.bindingsByNode.get(id);
    if (binding?.driver === "ha_climate" && this._wantsHa()) return { name: "ha_climate", drv: this.haDriver };
    if (binding?.driver === "mqtt_climate" && this._wantsMqtt()) return { name: "mqtt_climate", drv: this.mqttDriver };
    if (binding?.driver === "simulated" && this._wantsSimulated()) return { name: "simulated", drv: this._ensureSimulatedDriver() };
    if (binding?.driver === "matter" && this._wantsMatter() && this.matterDriver) return { name: "matter", drv: this.matterDriver };
    return null;
  }

  getState(nodeId = this.nodeId) {
    const id = Number(nodeId ?? this.nodeId);
    const owner = this._resolveOwnerDriver(id);
    if (owner) {
      const st = owner.drv.getState(id);
      if (st) return this._enrichNodeState(st, owner.name);
    }
    return {
      connected: this.connected,
      driver: this.driver,
      nodeId: id,
      available: false,
      stale: false,
      vendor: this.driver === "ha_climate"
        ? "Home Assistant"
        : this.driver === "mqtt_climate"
          ? "MQTT"
          : this.driver === "simulated"
            ? "Unbound Heat Demo"
            : "Matter Thermostat",
      model: "No device configured",
      serial: null,
      firmware: null,
      temperatureC: null,
      targetC: null,
      minC: 5.0,
      maxC: 30.0,
      setpointStepC: 0.5,
      controlStyle: this.defaultControlStyle,
      deadbandC: this.defaultDeadbandC,
      externalOverrideMode: "manual_hold",
      mode: null,
      piHeatingDemand: null,
      runningState: null,
      heatingActive: null,
      humidityPct: null,
      batteryLevel: null,
      batteryPct: null,
      lastUpdatedAt: null,
      lastReportAt: null,
      lastTempReportAt: null,
      lastTempEmitAt: null,
      firstSeenAt: null,
      tempFault: false,
    };
  }

  getAllNodes() {
    const byId = new Map();
    if (this._wantsMatter() && this.matterDriver) {
      for (const n of this.matterDriver.getAllNodes()) {
        byId.set(n.nodeId, this._enrichNodeState(n, "matter"));
      }
    }
    if (this._wantsHa()) {
      for (const n of this.haDriver.getAllNodes()) {
        byId.set(n.nodeId, this._enrichNodeState(n, "ha_climate"));
      }
    }
    if (this._wantsMqtt()) {
      for (const n of this.mqttDriver.getAllNodes()) {
        byId.set(n.nodeId, this._enrichNodeState(n, "mqtt_climate"));
      }
    }
    if (this._wantsSimulated() && this.simulatedDriver?.getAllNodes) {
      for (const n of this.simulatedDriver.getAllNodes()) {
        byId.set(n.nodeId, this._enrichNodeState(n, "simulated"));
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.nodeId - b.nodeId);
  }

  getAllSensors() {
    const byId = new Map();
    if (this._wantsMatter() && this.matterDriver) {
      for (const s of this.matterDriver.getAllSensors()) {
        byId.set(s.nodeId, this._enrichNodeState(s, "matter"));
      }
    }
    if (this._wantsHa()) {
      for (const s of this.haDriver.getAllSensors()) {
        byId.set(s.nodeId, this._enrichNodeState(s, "ha_climate"));
      }
    }
    if (this._wantsMqtt()) {
      for (const s of this.mqttDriver.getAllSensors()) {
        byId.set(s.nodeId, this._enrichNodeState(s, "mqtt_climate"));
      }
    }
    if (this._wantsSimulated() && this.simulatedDriver?.getAllSensors) {
      for (const s of this.simulatedDriver.getAllSensors()) {
        byId.set(s.nodeId, this._enrichNodeState(s, "simulated"));
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.nodeId - b.nodeId);
  }

  async setTargetTemperature(tempC, optsOrNodeId = {}) {
    const opts = typeof optsOrNodeId === "number" ? { nodeId: optsOrNodeId } : (optsOrNodeId || {});
    const id = Number(opts.nodeId ?? this.nodeId);
    const owner = this._resolveOwnerDriver(id);
    if (!owner) throw new Error(`No thermostat driver owns nodeId ${id}`);
    const binding = this.bindingsByNode.get(id);
    const stepC = opts.stepC ?? binding?.setpointStepC ?? null;
    return owner.drv.setTargetTemperature(tempC, { ...opts, nodeId: id, stepC });
  }

  async setSystemMode(mode, optsOrNodeId = {}) {
    const opts = typeof optsOrNodeId === "number" ? { nodeId: optsOrNodeId } : (optsOrNodeId || {});
    const id = Number(opts.nodeId ?? this.nodeId);
    const owner = this._resolveOwnerDriver(id);
    if (!owner) throw new Error(`No thermostat driver owns nodeId ${id}`);
    return owner.drv.setSystemMode(mode, { ...opts, nodeId: id });
  }

  async commissionWithCode(code, opts = {}) {
    if (!this._wantsMatter()) {
      throw new Error(`Matter commissioning requires thermostat driver "matter" or "hybrid" (current: "${this.driver}")`);
    }
    const m = this._ensureMatterDriver();
    return m.commissionWithCode(code, opts);
  }

  async removeNode(nodeId) {
    const id = Number(nodeId);
    const owner = this._resolveOwnerDriver(id, { includeSensors: true });
    if (owner?.name === "matter") {
      return owner.drv.removeNode(id);
    }
    if (owner?.name === "ha_climate" || owner?.name === "mqtt_climate" || owner?.name === "simulated") {
      this.bindings = this.bindings.filter((b) => b.nodeId !== id);
      this.bindingsByNode.delete(id);
      const driverOpts = {
        defaultControlStyle: this.defaultControlStyle,
        defaultDeadbandC: this.defaultDeadbandC,
      };
      if (owner.name === "ha_climate") {
        this.haDriver.reconcileBindings(this.bindings, driverOpts);
      } else if (owner.name === "mqtt_climate") {
        this.mqttDriver.reconcileBindings(this.bindings, driverOpts);
      } else {
        this.simulatedDriver?.reconcileBindings?.(this.bindings, driverOpts);
      }
      this.echoTracker.clear(id);
      this._reconcilePrimaryNodeId();
      this.emit("nodes_changed", this.getAllNodes());
      this.emit("state", this.getState());
      return { ok: true, removedNodeId: id, driver: owner.name };
    }
    throw new Error(`Thermostat node ${id} not found`);
  }

  async refreshNode(nodeId = this.nodeId) {
    const id = Number(nodeId);
    const owner = this._resolveOwnerDriver(id);
    if (owner?.name === "matter" && typeof owner.drv.refreshNode === "function") {
      return owner.drv.refreshNode(id);
    }
    if (owner?.name === "ha_climate" && this._haBridge?.poll) {
      await this._haBridge.poll();
      return this.getState(id);
    }
    return this.getState(id);
  }

  getDriverStatus() {
    return {
      driver: this.driver,
      connected: this.connected,
      demoMode: this.driver === "simulated",
      matterConnected: this.isMatterConnected(),
      haConnected: Boolean(this._wantsHa() && this.haDriver.connected),
      mqttConnected: Boolean(this._wantsMqtt() && this.mqttDriver.connected),
      simulatedConnected: Boolean(this._wantsSimulated() && this.simulatedDriver?.connected),
      nodeCount: this.getAllNodes().length,
      sensorCount: this.getAllSensors().filter((s) => s.isPassiveSensor).length,
    };
  }
}
