/**
 * Unbound Heat v4.0.0 (Phase A): Zero-Dependency MQTT Thermostat & Sensor Driver
 *
 * Built directly on src/mqtt-client.mjs with native presets for:
 *  - zigbee2mqtt_trv (Aqara E1, Sonoff TRVZB, Tuya, Danfoss Ally, Bosch, etc.)
 *  - esphome_climate (ESPHome MQTT climate component)
 *  - shelly_trv (Shelly TRV Gen1/Gen2 MQTT)
 *  - generic_json (prototype-pollution-safe dot-path mapper with JSON or scalar commands)
 * Also supports standalone MQTT temperature/humidity sensors for Matter-free Follow-Me.
 */

import { EventEmitter } from "node:events";
import { MqttClient } from "./mqtt-client.mjs";
import {
  createWriteEchoTracker,
  normalizeSetpointStepC,
  quantizeSetpoint,
  normalizeControlStyle,
  normalizeExternalOverrideMode,
  fahrenheitToCelsius,
  celsiusToFahrenheit,
  detectTemperatureUnit,
  safeGetPath,
  isThermostatStateStale,
} from "./thermostat-utils.mjs";

export const MQTT_CLIMATE_PRESETS = new Set([
  "zigbee2mqtt_trv",
  "esphome_climate",
  "shelly_trv",
  "generic_json",
]);

function normalizePreset(raw) {
  const p = String(raw || "zigbee2mqtt_trv").trim().toLowerCase();
  return MQTT_CLIMATE_PRESETS.has(p) ? p : "zigbee2mqtt_trv";
}

function parseFinite(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseModeStr(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s === "heat" || s === "heating" || s === "on" || s === "1" || s === "true") return "heat";
  if (s === "off" || s === "0" || s === "false") return "off";
  if (s === "auto" || s === "heat_cool") return "auto";
  if (s === "cool" || s === "dry" || s === "fan_only") return s;
  return s;
}

function parseHeatingAction(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "boolean") return raw;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s === "heat" || s === "heating" || s === "preheating" || s === "open" || s === "on" || s === "true" || s === "1") {
    return true;
  }
  if (s === "idle" || s === "off" || s === "closed" || s === "false" || s === "0" || s === "cooling") {
    return false;
  }
  return null;
}

function parseAvailability(payloadStr) {
  const raw = String(payloadStr ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw);
      const st = String(obj?.state ?? obj?.status ?? "").trim().toLowerCase();
      if (st === "online" || st === "true" || st === "1") return true;
      if (st === "offline" || st === "false" || st === "0") return false;
    } catch {
      return null;
    }
  }
  const low = raw.toLowerCase();
  if (low === "online" || low === "true" || low === "1" || low === "connected") return true;
  if (low === "offline" || low === "false" || low === "0" || low === "disconnected") return false;
  return null;
}

function convertTempToC(rawVal, unit) {
  const n = parseFinite(rawVal);
  if (n == null) return null;
  const c = unit === "F" ? fahrenheitToCelsius(n) : Number(n.toFixed(2));
  if (c == null || c < -40 || c > 85) return null;
  return c;
}

/**
 * Resolve MQTT subscription topics & command topics for a binding preset.
 */
export function resolveMqttBindingTopics(binding) {
  const preset = normalizePreset(binding.preset);
  const role = binding.role === "sensor" ? "sensor" : "thermostat";
  const base = String(binding.baseTopic || binding.externalId || "").trim().replace(/\/+$/, "");

  if (role === "sensor") {
    const stateTopic = String(binding.stateTopic || (preset === "esphome_climate" ? `${base}/state` : base)).trim();
    const humidityTopic = String(binding.humidityTopic || "").trim() || null;
    const availabilityTopic = String(binding.availabilityTopic || "").trim() || null;
    return {
      preset,
      role,
      baseTopic: base,
      subscriptions: [
        ...(stateTopic ? [{ topic: stateTopic, kind: "sensor_payload" }] : []),
        ...(humidityTopic ? [{ topic: humidityTopic, kind: "sensor_humidity" }] : []),
        ...(availabilityTopic ? [{ topic: availabilityTopic, kind: "availability" }] : []),
      ],
      targetCommandTopic: null,
      modeCommandTopic: null,
    };
  }

  if (preset === "zigbee2mqtt_trv") {
    const stateTopic = String(binding.stateTopic || base).trim();
    const availabilityTopic = String(binding.availabilityTopic || `${base}/availability`).trim();
    const targetCommandTopic = String(binding.commandTopic || `${base}/set`).trim();
    const modeCommandTopic = String(binding.modeCommandTopic || targetCommandTopic).trim();
    return {
      preset,
      role,
      baseTopic: base,
      subscriptions: [
        { topic: stateTopic, kind: "json_state" },
        { topic: availabilityTopic, kind: "availability" },
      ],
      targetCommandTopic,
      modeCommandTopic,
    };
  }

  if (preset === "esphome_climate") {
    const subscriptions = [];
    if (binding.stateTopic) {
      subscriptions.push({ topic: String(binding.stateTopic).trim(), kind: "json_state" });
    } else {
      subscriptions.push(
        { topic: `${base}/current_temperature/state`, kind: "esphome_temp" },
        { topic: `${base}/target_temperature/state`, kind: "esphome_target" },
        { topic: `${base}/mode/state`, kind: "esphome_mode" },
        { topic: `${base}/action/state`, kind: "esphome_action" },
        { topic: `${base}/current_humidity/state`, kind: "esphome_humidity" }
      );
    }
    const availabilityTopic = String(binding.availabilityTopic || `${base}/availability`).trim();
    subscriptions.push({ topic: availabilityTopic, kind: "availability" });
    return {
      preset,
      role,
      baseTopic: base,
      subscriptions,
      targetCommandTopic: String(binding.commandTopic || `${base}/target_temperature/command`).trim(),
      modeCommandTopic: String(binding.modeCommandTopic || `${base}/mode/command`).trim(),
    };
  }

  if (preset === "shelly_trv") {
    const stateTopic = String(binding.stateTopic || `${base}/info`).trim();
    const availabilityTopic = String(binding.availabilityTopic || `${base}/online`).trim();
    return {
      preset,
      role,
      baseTopic: base,
      subscriptions: [
        { topic: stateTopic, kind: "json_state" },
        { topic: availabilityTopic, kind: "availability" },
      ],
      targetCommandTopic: String(binding.commandTopic || `${base}/thermostat/0/command/target_t`).trim(),
      modeCommandTopic: String(binding.modeCommandTopic || "").trim() || null,
    };
  }

  // generic_json
  const stateTopic = String(binding.stateTopic || base).trim();
  const availabilityTopic = String(binding.availabilityTopic || "").trim() || null;
  const targetCommandTopic = String(binding.commandTopic || `${base}/set`).trim();
  const modeCommandTopic = String(binding.modeCommandTopic || targetCommandTopic).trim();
  return {
    preset,
    role,
    baseTopic: base,
    subscriptions: [
      ...(stateTopic ? [{ topic: stateTopic, kind: "json_state" }] : []),
      ...(availabilityTopic ? [{ topic: availabilityTopic, kind: "availability" }] : []),
    ],
    targetCommandTopic,
    modeCommandTopic,
  };
}

/**
 * Parse a JSON thermostat payload according to the configured MQTT preset.
 */
export function parseMqttThermostatJson(payloadStr, binding = {}) {
  let obj;
  try {
    obj = JSON.parse(String(payloadStr ?? ""));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const preset = normalizePreset(binding.preset);

  if (preset === "zigbee2mqtt_trv") {
    const rawTemp = obj.local_temperature ?? obj.temperature ?? obj.current_temperature;
    const rawTarget = obj.current_heating_setpoint ?? obj.occupied_heating_setpoint ?? obj.target_temperature;
    const unit = detectTemperatureUnit(binding.temperatureUnit || obj.temperature_unit || obj.unit, [rawTemp, rawTarget]);
    const temperatureC = convertTempToC(rawTemp, unit);
    const targetC = convertTempToC(rawTarget, unit);
    const mode = parseModeStr(obj.system_mode ?? obj.mode);
    const demand = parseFinite(obj.pi_heating_demand ?? obj.position ?? obj.valve_position);
    const piHeatingDemand = demand != null ? Math.max(0, Math.min(100, Math.round(demand))) : null;
    let heatingActive = parseHeatingAction(obj.running_state ?? obj.hvac_action ?? obj.valve_state);
    if (heatingActive === null && piHeatingDemand !== null) {
      heatingActive = piHeatingDemand > 0;
    }
    const hum = parseFinite(obj.humidity ?? obj.local_humidity ?? obj.current_humidity);
    const humidityPct = hum != null && hum >= 0 && hum <= 100 ? Number(hum.toFixed(1)) : null;
    const bat = parseFinite(obj.battery);
    const batteryPct = bat != null && bat >= 0 && bat <= 100 ? Math.round(bat) : null;
    const batteryLevel = obj.battery_low === true
      ? "critical"
      : (batteryPct == null ? null : (batteryPct <= 15 ? "critical" : batteryPct <= 30 ? "warning" : "ok"));
    return { unit, temperatureC, targetC, mode, heatingActive, piHeatingDemand, humidityPct, batteryPct, batteryLevel };
  }

  if (preset === "shelly_trv") {
    const th = Array.isArray(obj.thermostats) && obj.thermostats[0] ? obj.thermostats[0] : null;
    const rawTemp = th?.tmp?.value ?? obj.temperature ?? obj.tmp;
    const rawTarget = th?.target_t?.value ?? obj.target_t ?? obj.target;
    const unitHint = binding.temperatureUnit || th?.tmp?.units || th?.target_t?.units || obj.units;
    const unit = detectTemperatureUnit(unitHint, [rawTemp, rawTarget]);
    const temperatureC = convertTempToC(rawTemp, unit);
    const targetC = convertTempToC(rawTarget, unit);
    const pos = parseFinite(th?.pos ?? obj.pos);
    const piHeatingDemand = pos != null ? Math.max(0, Math.min(100, Math.round(pos))) : null;
    const heatingActive = piHeatingDemand != null ? piHeatingDemand > 0 : null;
    let mode = null;
    if (th?.target_t && th.target_t.enabled === false) {
      mode = "off";
    } else if (targetC != null && targetC <= 4.5) {
      mode = "off";
    } else if ((th?.target_t && th.target_t.enabled === true) || targetC != null) {
      mode = "heat";
    }
    const bat = parseFinite(obj.bat?.value ?? obj.battery);
    const batteryPct = bat != null && bat >= 0 && bat <= 100 ? Math.round(bat) : null;
    const batteryLevel = batteryPct == null ? null : (batteryPct <= 15 ? "critical" : batteryPct <= 30 ? "warning" : "ok");
    return { unit, temperatureC, targetC, mode, heatingActive, piHeatingDemand, humidityPct: null, batteryPct, batteryLevel };
  }

  if (preset === "esphome_climate") {
    const rawTemp = obj.current_temperature ?? obj.temperature;
    const rawTarget = obj.target_temperature ?? obj.target;
    const unit = detectTemperatureUnit(binding.temperatureUnit || obj.unit, [rawTemp, rawTarget]);
    const temperatureC = convertTempToC(rawTemp, unit);
    const targetC = convertTempToC(rawTarget, unit);
    const mode = parseModeStr(obj.mode);
    const heatingActive = parseHeatingAction(obj.action);
    const hum = parseFinite(obj.current_humidity ?? obj.humidity);
    const humidityPct = hum != null && hum >= 0 && hum <= 100 ? Number(hum.toFixed(1)) : null;
    return { unit, temperatureC, targetC, mode, heatingActive, piHeatingDemand: null, humidityPct, batteryPct: null, batteryLevel: null };
  }

  // generic_json (prototype-pollution-safe dot-path extraction)
  const fm = binding.fieldMap && typeof binding.fieldMap === "object" ? binding.fieldMap : {};
  const rawTemp = safeGetPath(obj, fm.tempPath || "temperature");
  const rawTarget = safeGetPath(obj, fm.targetPath || "target");
  const rawMode = safeGetPath(obj, fm.modePath || "mode");
  const rawAction = safeGetPath(obj, fm.actionPath || "action");
  const rawHum = safeGetPath(obj, fm.humidityPath || "humidity");
  const rawBat = safeGetPath(obj, fm.batteryPath || "battery");
  const rawUnit = fm.unitPath ? safeGetPath(obj, fm.unitPath) : null;
  const unit = detectTemperatureUnit(binding.temperatureUnit || rawUnit, [rawTemp, rawTarget]);
  const temperatureC = convertTempToC(rawTemp, unit);
  const targetC = convertTempToC(rawTarget, unit);
  const mode = parseModeStr(rawMode);
  const heatingActive = parseHeatingAction(rawAction);
  const hum = parseFinite(rawHum);
  const humidityPct = hum != null && hum >= 0 && hum <= 100 ? Number(hum.toFixed(1)) : null;
  const bat = parseFinite(rawBat);
  const batteryPct = bat != null && bat >= 0 && bat <= 100 ? Math.round(bat) : null;
  const batteryLevel = batteryPct == null ? null : (batteryPct <= 15 ? "critical" : batteryPct <= 30 ? "warning" : "ok");
  return { unit, temperatureC, targetC, mode, heatingActive, piHeatingDemand: null, humidityPct, batteryPct, batteryLevel };
}

export class MqttClimateDriver extends EventEmitter {
  constructor({
    mqttClient = null,
    mqttOptions = null,
    bindings = [],
    echoTracker = null,
    echoWindowMs = 15000,
    defaultControlStyle = "relay_tpi",
    defaultDeadbandC = 0.3,
  } = {}) {
    super();
    this.mqtt = null;
    this._ownsMqtt = false;
    this.mqttOptions = mqttOptions;
    this.echoTracker = echoTracker || createWriteEchoTracker(echoWindowMs);
    this.defaultControlStyle = normalizeControlStyle(defaultControlStyle);
    this.defaultDeadbandC = Number.isFinite(Number(defaultDeadbandC)) ? Number(defaultDeadbandC) : 0.3;

    this.nodes = new Map();
    this.sensors = new Map();
    this.bindingsByNode = new Map();
    this.topicsByNode = new Map();
    this.topicIndex = new Map(); // topic -> Array<{ nodeId, role, kind }>
    this.nodeWriteQueues = new Map();
    this._pendingTargetSeq = new Map();
    this.started = false;
    this.connected = false;
    this._emittedReady = false;
    this.nodeId = null;

    this._onConnect = () => this._handleMqttConnect();
    this._onDisconnect = () => this._handleMqttDisconnect();
    this._onMessage = (topic, payloadStr) => this._handleMqttMessage(topic, payloadStr);

    if (mqttClient) this.attachMqttClient(mqttClient);
    if (Array.isArray(bindings) && bindings.length > 0) {
      this.reconcileBindings(bindings);
    }
  }

  attachMqttClient(mqttClient, { owns = false } = {}) {
    if (this.mqtt === mqttClient) return;
    const wasConnected = this.connected;
    if (this.mqtt) {
      this.mqtt.off?.("connect", this._onConnect);
      this.mqtt.off?.("disconnect", this._onDisconnect);
      this.mqtt.off?.("message", this._onMessage);
      if (this._ownsMqtt) {
        try { this.mqtt.disconnect(); } catch {}
      }
    }
    this.mqtt = mqttClient || null;
    this._ownsMqtt = Boolean(owns && this.mqtt);
    if (this.mqtt) {
      this.mqtt.on?.("connect", this._onConnect);
      this.mqtt.on?.("disconnect", this._onDisconnect);
      this.mqtt.on?.("message", this._onMessage);
      this.connected = Boolean(this.mqtt.connected);
      if (this.started) {
        this._subscribeAllTopics();
        if (this.connected) this._handleMqttConnect();
      }
    } else {
      this.connected = false;
      for (const st of this.nodes.values()) st.available = false;
      for (const st of this.sensors.values()) st.available = false;
      if (wasConnected) {
        this.emit("disconnected");
        this.emit("state", this.getState());
      }
    }
  }

  reconcileBindings(bindings = [], { defaultControlStyle, defaultDeadbandC } = {}) {
    if (defaultControlStyle) this.defaultControlStyle = normalizeControlStyle(defaultControlStyle);
    if (Number.isFinite(Number(defaultDeadbandC))) this.defaultDeadbandC = Number(defaultDeadbandC);

    const mqttBindings = (Array.isArray(bindings) ? bindings : []).filter((b) => b && b.driver === "mqtt_climate");
    const nextNodeIds = new Set();
    const nextSensorIds = new Set();
    this.bindingsByNode.clear();
    this.topicsByNode.clear();
    this.topicIndex.clear();

    for (const b of mqttBindings) {
      const id = Number(b.nodeId);
      if (!Number.isInteger(id) || id <= 0) continue;
      const role = b.role === "sensor" ? "sensor" : "thermostat";
      const preset = normalizePreset(b.preset);
      const controlStyle = normalizeControlStyle(b.controlStyle, this.defaultControlStyle);
      const deadbandC = b.deadbandC != null && Number.isFinite(Number(b.deadbandC))
        ? Math.max(0.1, Math.min(2.0, Number(b.deadbandC)))
        : this.defaultDeadbandC;
      const externalOverrideMode = normalizeExternalOverrideMode(b.externalOverrideMode);
      const normBinding = { ...b, nodeId: id, role, preset, controlStyle, deadbandC, externalOverrideMode };
      const topicInfo = resolveMqttBindingTopics(normBinding);

      this.bindingsByNode.set(id, normBinding);
      this.topicsByNode.set(id, topicInfo);

      for (const sub of topicInfo.subscriptions) {
        if (!sub.topic) continue;
        if (!this.topicIndex.has(sub.topic)) this.topicIndex.set(sub.topic, []);
        this.topicIndex.get(sub.topic).push({ nodeId: id, role, kind: sub.kind });
      }

      if (role === "sensor") {
        nextSensorIds.add(id);
        const existing = this.sensors.get(id) || {
          nodeId: id,
          driver: "mqtt_climate",
          preset,
          externalId: String(b.externalId || topicInfo.baseTopic),
          isPassiveSensor: true,
          available: false,
          vendor: "MQTT",
          model: b.name || String(b.externalId || "MQTT Sensor"),
          serial: null,
          firmware: null,
          temperatureC: null,
          humidityPct: null,
          batteryLevel: null,
          batteryPct: null,
          reportedUnit: b.temperatureUnit || "C",
          lastUpdatedAt: null,
          lastReportAt: null,
          lastTempReportAt: null,
          lastTempEmitAt: null,
          firstSeenAt: null,
          tempFault: false,
        };
        existing.preset = preset;
        existing.externalId = String(b.externalId || topicInfo.baseTopic);
        if (b.name) existing.model = b.name;
        this.sensors.set(id, existing);
      } else {
        nextNodeIds.add(id);
        const existing = this.nodes.get(id) || {
          nodeId: id,
          driver: "mqtt_climate",
          preset,
          externalId: String(b.externalId || topicInfo.baseTopic),
          available: false,
          vendor: "MQTT",
          model: b.name || String(b.externalId || "MQTT Thermostat"),
          serial: null,
          firmware: null,
          temperatureC: null,
          targetC: null,
          minC: 5.0,
          maxC: 30.0,
          setpointStepC: b.setpointStepC != null ? normalizeSetpointStepC(b.setpointStepC) : 0.5,
          controlStyle,
          deadbandC,
          externalOverrideMode,
          reportedUnit: b.temperatureUnit || null,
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
          _initialized: false,
          _unitConfirmed: Boolean(b.temperatureUnit),
          _preOffTargetC: null,
        };
        existing.preset = preset;
        existing.externalId = String(b.externalId || topicInfo.baseTopic);
        existing.controlStyle = controlStyle;
        existing.deadbandC = deadbandC;
        existing.externalOverrideMode = externalOverrideMode;
        if (b.temperatureUnit) {
          existing.reportedUnit = b.temperatureUnit;
          existing._unitConfirmed = true;
        }
        if (b.setpointStepC != null) existing.setpointStepC = normalizeSetpointStepC(b.setpointStepC);
        if (b.name) existing.model = b.name;
        this.nodes.set(id, existing);
      }
    }

    for (const id of [...this.nodes.keys()]) {
      if (!nextNodeIds.has(id)) {
        this.nodes.delete(id);
        this.echoTracker.clear(id);
      }
    }
    for (const id of [...this.sensors.keys()]) {
      if (!nextSensorIds.has(id)) this.sensors.delete(id);
    }

    const sortedNodeIds = [...this.nodes.keys()].sort((a, b) => a - b);
    if (!this.nodes.has(this.nodeId)) {
      this.nodeId = sortedNodeIds[0] ?? null;
    }

    if (this.started) {
      this._subscribeAllTopics();
    }
  }

  _subscribeAllTopics() {
    if (!this.mqtt) return;
    for (const topic of this.topicIndex.keys()) {
      this.mqtt.subscribe(topic);
    }
  }

  start() {
    this.started = true;
    this._emittedReady = false;
    if (!this.mqtt && this.mqttOptions?.host) {
      const owned = new MqttClient(this.mqttOptions);
      owned.on("error", (err) => this.emit("error_log", `MQTT climate error: ${err.message}`));
      this.attachMqttClient(owned, { owns: true });
      owned.connect();
    }
    this._subscribeAllTopics();
    if (this.mqtt?.connected) {
      this._handleMqttConnect();
    }
  }

  stop() {
    this.started = false;
    this.connected = false;
    this._emittedReady = false;
    if (this._ownsMqtt && this.mqtt) {
      this.attachMqttClient(null);
    }
    for (const st of this.nodes.values()) st.available = false;
    for (const st of this.sensors.values()) st.available = false;
  }

  _handleMqttConnect() {
    const was = this.connected;
    this.connected = true;
    this._subscribeAllTopics();
    if (!was) this.emit("connected");
    if (this.started && !this._emittedReady) {
      this._emittedReady = true;
      this.emit("ready", this.getState());
    }
  }

  _handleMqttDisconnect() {
    const was = this.connected;
    this.connected = false;
    for (const st of this.nodes.values()) st.available = false;
    for (const st of this.sensors.values()) st.available = false;
    if (was) {
      this.emit("disconnected");
      this.emit("state", this.getState());
    }
  }

  _handleMqttMessage(topic, payloadStr, now = Date.now()) {
    const refs = this.topicIndex.get(topic);
    if (!refs || refs.length === 0) return;

    for (const ref of refs) {
      if (ref.role === "sensor") {
        this._applySensorMessage(ref.nodeId, ref.kind, payloadStr, now);
      } else {
        this._applyThermostatMessage(ref.nodeId, ref.kind, payloadStr, now);
      }
    }
  }

  _applyThermostatMessage(nodeId, kind, payloadStr, now) {
    const st = this.nodes.get(nodeId);
    const binding = this.bindingsByNode.get(nodeId);
    if (!st || !binding) return;

    const wasAvailable = st.available;
    const prevTemp = st.temperatureC;
    const prevTarget = st.targetC;
    const prevMode = st.mode;
    const wasInit = st._initialized;
    let changed = false;

    if (kind === "availability") {
      const avail = parseAvailability(payloadStr);
      if (avail !== null && avail !== st.available) {
        st.available = avail;
        changed = true;
      }
      if (changed) {
        st.lastUpdatedAt = now;
        this.emit("node_state", { nodeId, state: this.getState(nodeId) });
        this.emit("state", this.getState());
      }
      return;
    }

    let validPayload = false;
    let isEchoedWrite = false;
    let nextTarget = null;
    let nextMode = null;

    if (kind === "json_state") {
      const parsed = parseMqttThermostatJson(payloadStr, binding);
      if (!parsed) return;
      validPayload = true;
      st.reportedUnit = parsed.unit || st.reportedUnit || "C";
      if (binding.temperatureUnit || parsed.temperatureC != null || parsed.targetC != null) {
        st._unitConfirmed = true;
      }
      if (parsed.temperatureC != null) {
        st.tempFault = false;
        st.lastTempReportAt = now;
        const hb = !st.lastTempEmitAt || Math.abs(now - st.lastTempEmitAt) >= 60 * 1000;
        if (parsed.temperatureC !== prevTemp || hb) {
          st.temperatureC = parsed.temperatureC;
          st.lastTempEmitAt = now;
          changed = true;
        }
      }
      if (parsed.targetC != null) {
        nextTarget = parsed.targetC;
      }
      if (parsed.mode != null) {
        nextMode = parsed.mode;
      }
      if (parsed.heatingActive !== null && parsed.heatingActive !== st.heatingActive) {
        st.heatingActive = parsed.heatingActive;
        changed = true;
      }
      if (parsed.piHeatingDemand !== null && parsed.piHeatingDemand !== st.piHeatingDemand) {
        st.piHeatingDemand = parsed.piHeatingDemand;
        changed = true;
      }
      if (parsed.humidityPct !== null && parsed.humidityPct !== st.humidityPct) {
        st.humidityPct = parsed.humidityPct;
        changed = true;
      }
      if (parsed.batteryPct !== null && parsed.batteryPct !== st.batteryPct) {
        st.batteryPct = parsed.batteryPct;
        st.batteryLevel = parsed.batteryLevel;
        changed = true;
      }
      st._initialized = true;
    } else if (kind === "esphome_temp") {
      const unitHint = binding.temperatureUnit || (st._unitConfirmed ? st.reportedUnit : null);
      const unit = detectTemperatureUnit(unitHint, [payloadStr]);
      const tempC = convertTempToC(payloadStr, unit);
      if (tempC != null) {
        validPayload = true;
        st.reportedUnit = unit;
        st._unitConfirmed = true;
        st.tempFault = false;
        st.lastTempReportAt = now;
        const hb = !st.lastTempEmitAt || Math.abs(now - st.lastTempEmitAt) >= 60 * 1000;
        if (tempC !== prevTemp || hb) {
          st.temperatureC = tempC;
          st.lastTempEmitAt = now;
          changed = true;
        }
      }
    } else if (kind === "esphome_target") {
      const unitHint = binding.temperatureUnit || (st._unitConfirmed ? st.reportedUnit : null);
      const unit = detectTemperatureUnit(unitHint, [payloadStr]);
      const targetC = convertTempToC(payloadStr, unit);
      if (targetC != null) {
        validPayload = true;
        st.reportedUnit = unit;
        st._unitConfirmed = true;
        nextTarget = targetC;
        st._initialized = true;
      }
    } else if (kind === "esphome_mode") {
      const mode = parseModeStr(payloadStr);
      if (mode != null) {
        validPayload = true;
        nextMode = mode;
        st._initialized = true;
      }
    } else if (kind === "esphome_action") {
      const act = parseHeatingAction(payloadStr);
      if (act !== null) {
        validPayload = true;
        if (act !== st.heatingActive) {
          st.heatingActive = act;
          changed = true;
        }
      }
    } else if (kind === "esphome_humidity") {
      const hum = parseFinite(payloadStr);
      if (hum != null && hum >= 0 && hum <= 100) {
        validPayload = true;
        const nextHum = Number(hum.toFixed(1));
        if (nextHum !== st.humidityPct) {
          st.humidityPct = nextHum;
          changed = true;
        }
      }
    }

    if (!validPayload) return;

    st.available = true;
    if (st.firstSeenAt == null) st.firstSeenAt = now;

    const tolC = st.reportedUnit === "F" ? 0.30 : 0.08;
    if (nextTarget != null) {
      if (wasInit && wasAvailable && prevTarget != null) {
        if (Math.abs(prevTarget - nextTarget) < 0.05) {
          if (this.echoTracker.confirmEcho(nodeId, "target", nextTarget, { now, toleranceC: tolC })) {
            isEchoedWrite = true;
          }
          st.targetC = nextTarget;
          if (prevTarget !== nextTarget) changed = true;
        } else if (this.echoTracker.isStalePreWrite(nodeId, "target", nextTarget, { now, toleranceC: tolC })) {
          isEchoedWrite = true;
        } else {
          st.targetC = nextTarget;
          changed = true;
          if (this.echoTracker.isEcho(nodeId, "target", nextTarget, { now, toleranceC: tolC })) {
            isEchoedWrite = true;
          } else {
            this.emit("external_override", {
              nodeId,
              kind: "target",
              prev: prevTarget,
              value: nextTarget,
              ts: now,
              driver: "mqtt_climate",
            });
          }
        }
      } else {
        st.targetC = nextTarget;
        if (prevTarget !== nextTarget) changed = true;
      }
      if (st.targetC != null && st.targetC > 4.5) {
        st._preOffTargetC = st.targetC;
      }
    }

    if (nextMode != null) {
      if (wasInit && wasAvailable && prevMode != null) {
        if (prevMode === nextMode) {
          if (this.echoTracker.confirmEcho(nodeId, "mode", nextMode, { now })) {
            isEchoedWrite = true;
          }
        } else if (this.echoTracker.isStalePreWrite(nodeId, "mode", nextMode, { now })) {
          isEchoedWrite = true;
        } else {
          st.mode = nextMode;
          changed = true;
          if (this.echoTracker.isEcho(nodeId, "mode", nextMode, { now })) {
            isEchoedWrite = true;
          } else {
            this.emit("external_override", {
              nodeId,
              kind: "mode",
              prev: prevMode,
              value: nextMode,
              ts: now,
              driver: "mqtt_climate",
            });
          }
        }
      } else {
        st.mode = nextMode;
        if (prevMode !== nextMode) changed = true;
      }
    }

    if (!isEchoedWrite && (st.lastReportAt == null || changed)) {
      st.lastReportAt = now;
    }

    if (changed || !wasAvailable) {
      st.lastUpdatedAt = now;
      this.emit("node_state", { nodeId, state: this.getState(nodeId) });
      this.emit("state", this.getState());
    }
  }

  _applySensorMessage(nodeId, kind, payloadStr, now) {
    const st = this.sensors.get(nodeId);
    const binding = this.bindingsByNode.get(nodeId);
    if (!st || !binding) return;

    const wasAvailable = st.available;
    let changed = false;

    if (kind === "availability") {
      const avail = parseAvailability(payloadStr);
      if (avail !== null && avail !== st.available) {
        st.available = avail;
        changed = true;
      }
    } else if (kind === "sensor_humidity") {
      const hum = parseFinite(payloadStr);
      if (hum != null && hum >= 0 && hum <= 100) {
        const nextHum = Number(hum.toFixed(1));
        if (nextHum !== st.humidityPct) {
          st.humidityPct = nextHum;
          st.lastReportAt = now;
          changed = true;
        }
      }
    } else if (kind === "sensor_payload") {
      const trimmed = String(payloadStr ?? "").trim();
      let rawTemp = null;
      let rawHum = null;
      let rawBat = null;
      let rawUnit = null;
      if (trimmed.startsWith("{")) {
        try {
          const obj = JSON.parse(trimmed);
          const fm = binding.fieldMap && typeof binding.fieldMap === "object" ? binding.fieldMap : {};
          rawTemp = fm.tempPath ? safeGetPath(obj, fm.tempPath) : (obj.temperature ?? obj.local_temperature ?? obj.temp);
          rawHum = fm.humidityPath ? safeGetPath(obj, fm.humidityPath) : (obj.humidity ?? obj.local_humidity);
          rawBat = fm.batteryPath ? safeGetPath(obj, fm.batteryPath) : obj.battery;
          rawUnit = fm.unitPath ? safeGetPath(obj, fm.unitPath) : (obj.unit ?? obj.temperature_unit);
        } catch {
          return;
        }
      } else {
        rawTemp = trimmed;
      }

      const unit = detectTemperatureUnit(binding.temperatureUnit || rawUnit, [rawTemp]);
      const tempC = convertTempToC(rawTemp, unit);
      if (tempC != null) {
        st.available = true;
        st.reportedUnit = unit;
        st.tempFault = false;
        if (st.firstSeenAt == null) st.firstSeenAt = now;
        st.lastTempReportAt = now;
        st.lastReportAt = now;
        const hb = !st.lastTempEmitAt || Math.abs(now - st.lastTempEmitAt) >= 60 * 1000;
        if (tempC !== st.temperatureC || hb) {
          st.temperatureC = tempC;
          st.lastTempEmitAt = now;
          changed = true;
        }
      }
      const hum = parseFinite(rawHum);
      if (hum != null && hum >= 0 && hum <= 100) {
        const nextHum = Number(hum.toFixed(1));
        if (nextHum !== st.humidityPct) {
          st.humidityPct = nextHum;
          changed = true;
        }
      }
      const bat = parseFinite(rawBat);
      if (bat != null && bat >= 0 && bat <= 100) {
        const nextBat = Math.round(bat);
        if (nextBat !== st.batteryPct) {
          st.batteryPct = nextBat;
          st.batteryLevel = nextBat <= 15 ? "critical" : nextBat <= 30 ? "warning" : "ok";
          changed = true;
        }
      }
    }

    if (changed || wasAvailable !== st.available) {
      st.lastUpdatedAt = now;
      this.emit("sensor_state", {
        nodeId,
        state: { connected: this.connected, stale: isThermostatStateStale(st, now), ...st },
      });
    }
  }

  _enqueueNodeWrite(nodeId, fn) {
    const key = Number(nodeId);
    const prev = this.nodeWriteQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.nodeWriteQueues.set(key, tail);
    tail.finally(() => {
      if (this.nodeWriteQueues.get(key) === tail) this.nodeWriteQueues.delete(key);
    });
    return next;
  }

  async setTargetTemperature(celsius, optsOrNodeId = {}) {
    const opts = typeof optsOrNodeId === "number" ? { nodeId: optsOrNodeId } : (optsOrNodeId || {});
    const id = Number(opts.nodeId ?? this.nodeId);
    if (!Number.isFinite(Number(celsius))) throw new Error(`Invalid target temperature: ${celsius}`);

    const mySeq = (this._pendingTargetSeq.get(id) || 0) + 1;
    this._pendingTargetSeq.set(id, mySeq);

    return this._enqueueNodeWrite(id, async () => {
      if (this._pendingTargetSeq.get(id) !== mySeq) {
        return { skipped: true, coalesced: true, nodeId: id, targetC: Number(celsius) };
      }
      const cur = this.nodes.get(id);
      const binding = this.bindingsByNode.get(id);
      const topics = this.topicsByNode.get(id);
      if (!cur || !binding || !topics) throw new Error(`MQTT climate node ${id} not found`);
      if (!this.mqtt || !this.mqtt.connected) throw new Error("MQTT client not connected");

      const stepC = opts.stepC ?? cur.setpointStepC ?? 0.5;
      const isF = cur.reportedUnit === "F";
      const clampedC = Math.max(cur.minC ?? 5.0, Math.min(cur.maxC ?? 30.0, quantizeSetpoint(Number(celsius), stepC)));
      const sendVal = isF ? Math.round(celsiusToFahrenheit(clampedC)) : clampedC;
      const expectedC = isF ? fahrenheitToCelsius(sendVal) : clampedC;

      if (cur.targetC != null && Math.abs(cur.targetC - expectedC) < 0.05) {
        return { skipped: true, nodeId: id, targetC: expectedC };
      }

      let payload;
      const preset = topics.preset;
      if (preset === "zigbee2mqtt_trv") {
        payload = JSON.stringify({ current_heating_setpoint: sendVal });
      } else if (preset === "esphome_climate" || preset === "shelly_trv") {
        payload = String(sendVal);
      } else {
        const fm = binding.fieldMap && typeof binding.fieldMap === "object" ? binding.fieldMap : {};
        if (fm.commandFormat === "scalar") {
          payload = String(sendVal);
        } else {
          const key = fm.commandTargetKey || "target";
          payload = JSON.stringify({ [key]: sendVal });
        }
      }

      const prevTarget = cur.targetC;
      const echoEntry = this.echoTracker.recordWrite(id, "target", expectedC, { prevValue: prevTarget });
      const ok = this.mqtt.publish(topics.targetCommandTopic, payload);
      if (!ok) {
        this.echoTracker.removeWrite(echoEntry);
        throw new Error("MQTT publish failed");
      }

      cur.targetC = expectedC;
      if (expectedC > 4.5) cur._preOffTargetC = expectedC;
      cur.lastUpdatedAt = Date.now();
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
      this.emit("state", this.getState());
      return { ok: true, nodeId: id, targetC: expectedC, topic: topics.targetCommandTopic, payload };
    });
  }

  async setSystemMode(mode, optsOrNodeId = {}) {
    const opts = typeof optsOrNodeId === "number" ? { nodeId: optsOrNodeId } : (optsOrNodeId || {});
    const id = Number(opts.nodeId ?? this.nodeId);
    const normalized = String(mode || "").trim().toLowerCase();
    if (!["off", "heat", "auto", "cool"].includes(normalized)) {
      throw new Error(`Invalid mode: ${mode}`);
    }

    return this._enqueueNodeWrite(id, async () => {
      const cur = this.nodes.get(id);
      const binding = this.bindingsByNode.get(id);
      const topics = this.topicsByNode.get(id);
      if (!cur || !binding || !topics) throw new Error(`MQTT climate node ${id} not found`);
      if (!this.mqtt || !this.mqtt.connected) throw new Error("MQTT client not connected");

      if (cur.mode === normalized) {
        return { skipped: true, nodeId: id, mode: normalized };
      }

      const prevMode = cur.mode;
      const prevTarget = cur.targetC;
      const echoEntries = [this.echoTracker.recordWrite(id, "mode", normalized, { prevValue: prevMode })];
      if (prevMode === "off" && normalized === "heat") {
        echoEntries.push(this.echoTracker.recordWrite(id, "target_after_mode", prevTarget ?? null, { windowMs: 8000 }));
      }

      let topic = topics.modeCommandTopic;
      let payload;
      let nextTargetC = null;
      const preset = topics.preset;
      if (preset === "zigbee2mqtt_trv") {
        payload = JSON.stringify({ system_mode: normalized });
      } else if (preset === "esphome_climate") {
        payload = normalized;
      } else if (preset === "shelly_trv") {
        if (topic) {
          payload = normalized;
        } else {
          topic = topics.targetCommandTopic;
          const isF = cur.reportedUnit === "F";
          if (normalized === "off") {
            if (prevTarget != null && prevTarget > 4.5) cur._preOffTargetC = prevTarget;
            nextTargetC = isF ? fahrenheitToCelsius(40) : 4;
            payload = isF ? "40" : "4";
          } else {
            const restoreC =
              cur._preOffTargetC != null && cur._preOffTargetC > 4.5
                ? cur._preOffTargetC
                : (prevTarget != null && prevTarget > 4.5 ? prevTarget : 20);
            const sendRestore = isF ? Math.round(celsiusToFahrenheit(restoreC)) : restoreC;
            nextTargetC = isF ? fahrenheitToCelsius(sendRestore) : restoreC;
            payload = String(sendRestore);
          }
          echoEntries.push(this.echoTracker.recordWrite(id, "target", nextTargetC, { prevValue: prevTarget }));
        }
      } else {
        const fm = binding.fieldMap && typeof binding.fieldMap === "object" ? binding.fieldMap : {};
        if (fm.commandFormat === "scalar") {
          payload = normalized;
        } else {
          const key = fm.commandModeKey || "mode";
          payload = JSON.stringify({ [key]: normalized });
        }
      }

      const ok = this.mqtt.publish(topic, payload);
      if (!ok) {
        this.echoTracker.removeWrite(echoEntries);
        throw new Error("MQTT publish failed");
      }

      cur.mode = normalized;
      if (nextTargetC != null) cur.targetC = nextTargetC;
      cur.lastUpdatedAt = Date.now();
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
      this.emit("state", this.getState());
      return { ok: true, nodeId: id, mode: normalized, topic, payload };
    });
  }

  hasNode(nodeId) {
    return this.nodes.has(Number(nodeId));
  }

  _stripInternal(st) {
    const { _initialized, _unitConfirmed, _preOffTargetC, ...pub } = st;
    return pub;
  }

  getState(nodeId = this.nodeId) {
    const id = Number(nodeId);
    const st = this.nodes.get(id);
    if (!st) return null;
    return {
      connected: this.connected,
      stale: isThermostatStateStale(st),
      ...this._stripInternal(st),
    };
  }

  getAllNodes() {
    const now = Date.now();
    return Array.from(this.nodes.values())
      .sort((a, b) => a.nodeId - b.nodeId)
      .map((st) => ({ connected: this.connected, stale: isThermostatStateStale(st, now), ...this._stripInternal(st) }));
  }

  getAllSensors() {
    const now = Date.now();
    const list = [];
    for (const st of this.nodes.values()) {
      list.push({ connected: this.connected, stale: isThermostatStateStale(st, now), isPassiveSensor: false, ...this._stripInternal(st) });
    }
    for (const st of this.sensors.values()) {
      list.push({ connected: this.connected, stale: isThermostatStateStale(st, now), isPassiveSensor: true, ...st });
    }
    return list.sort((a, b) => a.nodeId - b.nodeId);
  }
}
