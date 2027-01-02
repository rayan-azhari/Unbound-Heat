/**
 * Unbound Heat v4.0.0 (Phase A): Home Assistant Climate & Sensor Driver
 *
 * Bidirectional driver consuming HomeAssistantBridge (`climate.*` & `sensor.*`),
 * supporting 100+ thermostat brands, automatic °F <-> °C boundary conversion,
 * paired room temp/humidity sensors, per-node write coalescing, and write-echo
 * external override detection.
 */

import { EventEmitter } from "node:events";
import {
  createWriteEchoTracker,
  normalizeSetpointStepC,
  quantizeSetpoint,
  normalizeControlStyle,
  normalizeExternalOverrideMode,
  fahrenheitToCelsius,
  celsiusToFahrenheit,
  detectTemperatureUnit,
  isThermostatStateStale,
} from "./thermostat-utils.mjs";

const VALID_MODES = new Set(["heat", "off", "auto", "cool", "dry", "fan_only"]);
const UNAVAILABLE_STATES = new Set(["unavailable", "unknown", ""]);

export function normalizeHaHvacMode(rawState) {
  const s = String(rawState ?? "").trim().toLowerCase();
  if (UNAVAILABLE_STATES.has(s)) return { mode: null, unavailable: true };
  if (s === "heat_cool") return { mode: "auto", unavailable: false };
  if (VALID_MODES.has(s)) return { mode: s, unavailable: false };
  return { mode: s, unavailable: false };
}

export function normalizeHaHvacAction(rawAction) {
  if (rawAction === null || rawAction === undefined) return null;
  const s = String(rawAction).trim().toLowerCase();
  if (!s) return null;
  if (s === "heating" || s === "preheating") return true;
  if (s === "idle" || s === "off" || s === "cooling" || s === "drying" || s === "fan") return false;
  return null;
}

export function normalizeHaClimatePayload(payload, { binding = {}, prevState = null, bridgeUnit = null } = {}) {
  const attrs = payload?.attributes && typeof payload.attributes === "object" ? payload.attributes : {};
  const { mode, unavailable } = normalizeHaHvacMode(payload?.state);
  const available = !unavailable && !payload?.missing;

  const rawCurr = attrs.current_temperature;
  const usesDualSetpoint =
    (attrs.temperature === null || attrs.temperature === undefined || attrs.temperature === "") &&
    attrs.target_temp_low !== null &&
    attrs.target_temp_low !== undefined &&
    attrs.target_temp_low !== "" &&
    attrs.target_temp_high !== null &&
    attrs.target_temp_high !== undefined &&
    attrs.target_temp_high !== "";
  const rawTarget = usesDualSetpoint ? attrs.target_temp_low : attrs.temperature;
  const rawTargetHigh = usesDualSetpoint ? Number(attrs.target_temp_high) : null;
  const rawMin = attrs.min_temp;
  const rawMax = attrs.max_temp;

  const explicitUnitHint =
    binding.temperatureUnit ||
    attrs.temperature_unit ||
    attrs.unit_of_measurement ||
    bridgeUnit ||
    (prevState?._unitConfirmed ? prevState.reportedUnit : null) ||
    null;

  const hasCurrOrTarget =
    (rawCurr !== null && rawCurr !== undefined && rawCurr !== "" && Number.isFinite(Number(rawCurr))) ||
    (rawTarget !== null && rawTarget !== undefined && rawTarget !== "" && Number.isFinite(Number(rawTarget)));

  // Never let a Celsius entity's max_temp (e.g. 50°C UFH/generic_thermostat) flip room temps into °F!
  let unit;
  if (explicitUnitHint) {
    unit = detectTemperatureUnit(explicitUnitHint, []);
  } else if (hasCurrOrTarget) {
    unit = detectTemperatureUnit(null, [rawCurr, rawTarget]);
  } else {
    const maxNum = Number(rawMax);
    unit = Number.isFinite(maxNum) && maxNum > 65 && maxNum <= 140 ? "F" : "C";
  }
  const unitConfirmed = Boolean(explicitUnitHint || hasCurrOrTarget);
  const isF = unit === "F";

  const toC = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    const c = isF ? fahrenheitToCelsius(n) : Number(n.toFixed(2));
    if (c == null || c < -40 || c > 85) return null;
    return c;
  };

  const temperatureC = toC(rawCurr);
  const targetC = toC(rawTarget);
  const parsedMinC = toC(rawMin);
  const parsedMaxC = toC(rawMax);
  const minC = Number(Math.max(4.0, Math.min(25.0, parsedMinC ?? 5.0)).toFixed(1));
  const maxC = Number(Math.max(minC + 0.5, Math.min(35.0, parsedMaxC ?? 30.0)).toFixed(1));

  const rawStepNum = Number(attrs.target_temp_step);
  const reportedStepRaw = Number.isFinite(rawStepNum) && rawStepNum > 0 ? rawStepNum : (isF ? 1 : 0.5);
  let inferredStepC;
  if (binding.setpointStepC != null && Number.isFinite(Number(binding.setpointStepC))) {
    inferredStepC = normalizeSetpointStepC(binding.setpointStepC);
  } else if (Number.isFinite(rawStepNum) && rawStepNum > 0) {
    const stepInC = isF ? (rawStepNum * 5) / 9 : rawStepNum;
    inferredStepC = normalizeSetpointStepC(stepInC);
  } else {
    inferredStepC = prevState?.setpointStepC ?? 0.5;
  }

  const rawHum = attrs.current_humidity ?? attrs.humidity;
  const humNum = rawHum === null || rawHum === undefined || rawHum === "" ? NaN : Number(rawHum);
  const humidityPct = Number.isFinite(humNum) && humNum >= 0 && humNum <= 100
    ? Number(humNum.toFixed(1))
    : null;

  const rawDemand = attrs.pi_heating_demand ?? attrs.position ?? attrs.valve_position;
  const demNum = rawDemand === null || rawDemand === undefined || rawDemand === "" ? NaN : Number(rawDemand);
  const piHeatingDemand = Number.isFinite(demNum)
    ? Math.max(0, Math.min(100, Math.round(demNum)))
    : null;

  const rawBat = attrs.battery ?? attrs.battery_level;
  const batNum = rawBat === null || rawBat === undefined || rawBat === "" ? NaN : Number(rawBat);
  const batteryPct = Number.isFinite(batNum) && batNum >= 0 && batNum <= 100 ? Math.round(batNum) : null;
  const batteryLevel = batteryPct == null ? null : (batteryPct <= 15 ? "critical" : batteryPct <= 30 ? "warning" : "ok");

  const heatingActive = normalizeHaHvacAction(attrs.hvac_action);
  const hvacModes = Array.isArray(attrs.hvac_modes)
    ? attrs.hvac_modes.map((m) => String(m || "").toLowerCase()).filter(Boolean)
    : (prevState?.hvacModes || null);

  return {
    available,
    mode,
    temperatureC,
    targetC,
    minC,
    maxC,
    setpointStepC: inferredStepC,
    reportedUnit: unit,
    unitConfirmed,
    usesDualSetpoint,
    rawTargetHigh: Number.isFinite(rawTargetHigh) ? rawTargetHigh : null,
    reportedStepRaw,
    rawMin: Number.isFinite(Number(rawMin)) ? Number(rawMin) : null,
    rawMax: Number.isFinite(Number(rawMax)) ? Number(rawMax) : null,
    heatingActive,
    piHeatingDemand,
    humidityPct,
    batteryPct,
    batteryLevel,
    hvacModes,
    friendlyName: attrs.friendly_name ? String(attrs.friendly_name).trim().slice(0, 64) : null,
  };
}

export class HaClimateDriver extends EventEmitter {
  constructor({
    haBridge = null,
    bindings = [],
    echoTracker = null,
    echoWindowMs = 15000,
    defaultControlStyle = "relay_tpi",
    defaultDeadbandC = 0.3,
  } = {}) {
    super();
    this.haBridge = null;
    this.echoTracker = echoTracker || createWriteEchoTracker(echoWindowMs);
    this.defaultControlStyle = normalizeControlStyle(defaultControlStyle);
    this.defaultDeadbandC = Number.isFinite(Number(defaultDeadbandC)) ? Number(defaultDeadbandC) : 0.3;

    this.nodes = new Map();       // nodeId -> state (role === "thermostat")
    this.sensors = new Map();     // nodeId -> state (role === "sensor")
    this.bindingsByNode = new Map();
    this.entityToRefs = new Map(); // entityId -> Array<{ nodeId, role, field }>
    this.nodeWriteQueues = new Map();
    this._pendingTargetSeq = new Map();
    this.started = false;
    this.connected = false;
    this._emittedReady = false;
    this.nodeId = null;

    this._onEntityState = (evt) => this._handleEntityState(evt);
    this._onBridgeConnected = () => this._handleBridgeConnected();
    this._onBridgeDisconnected = () => this._handleBridgeDisconnected();

    if (haBridge) this.attachBridge(haBridge);
    if (Array.isArray(bindings) && bindings.length > 0) {
      this.reconcileBindings(bindings);
    }
  }

  attachBridge(haBridge) {
    if (this.haBridge === haBridge) return;
    if (this.haBridge) {
      this.haBridge.off?.("entity_state", this._onEntityState);
      this.haBridge.off?.("connected", this._onBridgeConnected);
      this.haBridge.off?.("disconnected", this._onBridgeDisconnected);
    }
    this.haBridge = haBridge || null;
    if (this.haBridge) {
      this.haBridge.on?.("entity_state", this._onEntityState);
      this.haBridge.on?.("connected", this._onBridgeConnected);
      this.haBridge.on?.("disconnected", this._onBridgeDisconnected);
      this.connected = Boolean(this.haBridge.connected);
      if (this.started) {
        this._syncSubscriptions();
      }
    } else {
      this.connected = false;
    }
  }

  reconcileBindings(bindings = [], { defaultControlStyle, defaultDeadbandC } = {}) {
    if (defaultControlStyle) this.defaultControlStyle = normalizeControlStyle(defaultControlStyle);
    if (Number.isFinite(Number(defaultDeadbandC))) this.defaultDeadbandC = Number(defaultDeadbandC);

    const haBindings = (Array.isArray(bindings) ? bindings : []).filter((b) => b && b.driver === "ha_climate");
    const nextNodeIds = new Set();
    const nextSensorIds = new Set();
    this.bindingsByNode.clear();
    this.entityToRefs.clear();

    const addRef = (entityId, ref) => {
      const clean = String(entityId || "").trim().toLowerCase();
      if (!clean) return;
      if (!this.entityToRefs.has(clean)) this.entityToRefs.set(clean, []);
      this.entityToRefs.get(clean).push(ref);
    };

    for (const b of haBindings) {
      const id = Number(b.nodeId);
      if (!Number.isInteger(id) || id <= 0) continue;
      const role = b.role === "sensor" ? "sensor" : "thermostat";
      const controlStyle = normalizeControlStyle(b.controlStyle, this.defaultControlStyle);
      const deadbandC = b.deadbandC != null && Number.isFinite(Number(b.deadbandC))
        ? Math.max(0.1, Math.min(2.0, Number(b.deadbandC)))
        : this.defaultDeadbandC;
      const externalOverrideMode = normalizeExternalOverrideMode(b.externalOverrideMode);
      const normBinding = { ...b, nodeId: id, role, controlStyle, deadbandC, externalOverrideMode };
      this.bindingsByNode.set(id, normBinding);

      if (role === "sensor") {
        nextSensorIds.add(id);
        const existing = this.sensors.get(id) || {
          nodeId: id,
          driver: "ha_climate",
          externalId: String(b.externalId || "").trim(),
          isPassiveSensor: true,
          available: false,
          vendor: "Home Assistant",
          model: b.name || String(b.externalId || "HA Sensor"),
          serial: null,
          firmware: null,
          temperatureC: null,
          humidityPct: null,
          batteryLevel: null,
          batteryPct: null,
          reportedUnit: b.temperatureUnit || null,
          lastUpdatedAt: null,
          lastReportAt: null,
          lastTempReportAt: null,
          lastTempEmitAt: null,
          firstSeenAt: null,
          tempFault: false,
        };
        existing.externalId = String(b.externalId || "").trim();
        if (b.name) existing.model = b.name;
        this.sensors.set(id, existing);

        addRef(b.externalId, { nodeId: id, role: "sensor", field: "temperature" });
        if (b.humidityEntity) addRef(b.humidityEntity, { nodeId: id, role: "sensor", field: "humidity" });
      } else {
        nextNodeIds.add(id);
        const existing = this.nodes.get(id) || {
          nodeId: id,
          driver: "ha_climate",
          externalId: String(b.externalId || "").trim().toLowerCase(),
          available: false,
          vendor: "Home Assistant",
          model: b.name || String(b.externalId || "HA Climate"),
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
          _unitConfirmed: Boolean(b.temperatureUnit),
          _usesDualSetpoint: false,
          _rawTargetHigh: null,
          reportedStepRaw: null,
          rawMin: null,
          rawMax: null,
          hvacModes: null,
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
          _hasPairedTemp: false,
          _lastClimateTempC: null,
        };
        existing.externalId = String(b.externalId || "").trim().toLowerCase();
        existing.controlStyle = controlStyle;
        existing.deadbandC = deadbandC;
        existing.externalOverrideMode = externalOverrideMode;
        if (b.temperatureUnit) {
          existing.reportedUnit = b.temperatureUnit;
          existing._unitConfirmed = true;
        }
        if (!b.temperatureEntity) existing._hasPairedTemp = false;
        if (b.setpointStepC != null) existing.setpointStepC = normalizeSetpointStepC(b.setpointStepC);
        if (b.name) existing.model = b.name;
        this.nodes.set(id, existing);

        addRef(b.externalId, { nodeId: id, role: "thermostat", field: "climate" });
        if (b.temperatureEntity) addRef(b.temperatureEntity, { nodeId: id, role: "thermostat", field: "temperature" });
        if (b.humidityEntity) addRef(b.humidityEntity, { nodeId: id, role: "thermostat", field: "humidity" });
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
      this._syncSubscriptions();
    }
  }

  _syncSubscriptions() {
    if (!this.haBridge) return;
    const entityIds = [...this.entityToRefs.keys()];
    this.haBridge.setSubscribedEntities?.("climate", entityIds);
    for (const entityId of entityIds) {
      const cached = this.haBridge.getEntityState?.(entityId);
      if (cached) {
        this._handleEntityState(cached, { silent: true });
      }
    }
  }

  start() {
    this.started = true;
    this._emittedReady = false;
    this._syncSubscriptions();
    if (this.haBridge?.connected) {
      this._handleBridgeConnected();
    }
  }

  stop() {
    this.started = false;
    this.connected = false;
    this._emittedReady = false;
    this.haBridge?.setSubscribedEntities?.("climate", []);
    for (const st of this.nodes.values()) st.available = false;
    for (const st of this.sensors.values()) st.available = false;
  }

  _handleBridgeConnected() {
    const was = this.connected;
    this.connected = true;
    if (!was) this.emit("connected");
    if (this.started && !this._emittedReady) {
      this._emittedReady = true;
      this.emit("ready", this.getState());
    }
  }

  _handleBridgeDisconnected() {
    const was = this.connected;
    this.connected = false;
    for (const st of this.nodes.values()) st.available = false;
    for (const st of this.sensors.values()) st.available = false;
    if (was) {
      this.emit("disconnected");
      this.emit("state", this.getState());
    }
  }

  _handleEntityState(evt, { silent = false } = {}) {
    if (!evt || !evt.entityId) return;
    const refs = this.entityToRefs.get(String(evt.entityId).trim().toLowerCase());
    if (!refs || refs.length === 0) return;

    const now = Number.isFinite(evt.ts) ? evt.ts : Date.now();
    if (!this.connected && this.haBridge?.connected) {
      this._handleBridgeConnected();
    }

    for (const ref of refs) {
      if (ref.role === "thermostat") {
        this._applyThermostatUpdate(ref.nodeId, ref.field, evt, now, silent);
      } else {
        this._applySensorUpdate(ref.nodeId, ref.field, evt, now, silent);
      }
    }
  }

  _applyThermostatUpdate(nodeId, field, evt, now, silent) {
    const st = this.nodes.get(nodeId);
    if (!st) return;
    const binding = this.bindingsByNode.get(nodeId) || {};
    const wasAvailable = st.available;
    let changed = false;

    if (field === "temperature") {
      const val = Number(evt.state);
      if (Number.isFinite(val)) {
        const unit = detectTemperatureUnit(binding.temperatureUnit || evt.attributes?.unit_of_measurement || this.haBridge?.temperatureUnit, [val]);
        const tempC = unit === "F" ? fahrenheitToCelsius(val) : Number(val.toFixed(2));
        if (tempC != null && tempC >= -40 && tempC <= 85) {
          st._hasPairedTemp = true;
          st.tempFault = false;
          st.lastTempReportAt = now;
          const heartbeatDue = !st.lastTempEmitAt || Math.abs(now - st.lastTempEmitAt) >= 60 * 1000;
          if (tempC !== st.temperatureC || heartbeatDue) {
            st.temperatureC = tempC;
            st.lastTempEmitAt = now;
            changed = true;
          }
          st.lastReportAt = now;
        }
      } else if (UNAVAILABLE_STATES.has(String(evt.state ?? "").trim().toLowerCase()) || evt.missing) {
        st._hasPairedTemp = false;
        if (st._lastClimateTempC != null && st._lastClimateTempC !== st.temperatureC) {
          st.temperatureC = st._lastClimateTempC;
          st.lastTempReportAt = now;
          st.lastTempEmitAt = now;
          changed = true;
        }
      }
    } else if (field === "humidity") {
      const hum = Number(evt.state);
      if (Number.isFinite(hum) && hum >= 0 && hum <= 100) {
        const nextHum = Number(hum.toFixed(1));
        if (nextHum !== st.humidityPct) {
          st.humidityPct = nextHum;
          changed = true;
        }
        st.lastReportAt = now;
      }
    } else if (field === "climate") {
      const norm = normalizeHaClimatePayload(evt, {
        binding,
        prevState: st,
        bridgeUnit: this.haBridge?.temperatureUnit || null,
      });
      const prevTemp = st.temperatureC;
      const prevTarget = st.targetC;
      const prevMode = st.mode;
      const prevHeating = st.heatingActive;
      const prevHum = st.humidityPct;
      const prevPi = st.piHeatingDemand;
      const wasInit = st._initialized;

      st.available = norm.available;
      st.reportedUnit = norm.reportedUnit;
      if (norm.unitConfirmed) st._unitConfirmed = true;
      st._usesDualSetpoint = norm.usesDualSetpoint;
      st._rawTargetHigh = norm.rawTargetHigh;
      st.reportedStepRaw = norm.reportedStepRaw;
      st.rawMin = norm.rawMin;
      st.rawMax = norm.rawMax;
      st.minC = norm.minC;
      st.maxC = norm.maxC;
      st.setpointStepC = norm.setpointStepC;
      st.hvacModes = norm.hvacModes;
      if (norm.friendlyName && !binding.name) st.model = norm.friendlyName;

      if (!norm.available) {
        if (wasAvailable) changed = true;
      } else {
        st._initialized = true;
        if (st.firstSeenAt == null) st.firstSeenAt = now;

        // Prefer paired temperatureEntity whenever active; fall back to climate.current_temperature otherwise
        if (norm.temperatureC != null) {
          st._lastClimateTempC = norm.temperatureC;
        }
        if ((!binding.temperatureEntity || !st._hasPairedTemp) && norm.temperatureC != null) {
          st.tempFault = false;
          st.lastTempReportAt = now;
          const heartbeatDue = !st.lastTempEmitAt || Math.abs(now - st.lastTempEmitAt) >= 60 * 1000;
          if (norm.temperatureC !== prevTemp || heartbeatDue) {
            st.temperatureC = norm.temperatureC;
            st.lastTempEmitAt = now;
            changed = true;
          }
        }
        if (norm.heatingActive !== null && norm.heatingActive !== prevHeating) {
          st.heatingActive = norm.heatingActive;
          changed = true;
        }
        if (norm.piHeatingDemand !== null && norm.piHeatingDemand !== prevPi) {
          st.piHeatingDemand = norm.piHeatingDemand;
          changed = true;
        }
        if (!binding.humidityEntity && norm.humidityPct !== null && norm.humidityPct !== prevHum) {
          st.humidityPct = norm.humidityPct;
          changed = true;
        }
        if (norm.batteryPct !== null && norm.batteryPct !== st.batteryPct) {
          st.batteryPct = norm.batteryPct;
          st.batteryLevel = norm.batteryLevel;
          changed = true;
        }

        const isF = norm.reportedUnit === "F";
        const tolC = isF ? 0.30 : 0.08;
        let isEchoedWrite = false;

        if (norm.targetC != null) {
          if (!silent && wasInit && wasAvailable && prevTarget != null) {
            if (Math.abs(prevTarget - norm.targetC) < 0.05) {
              if (this.echoTracker.confirmEcho(nodeId, "target", norm.targetC, { now, toleranceC: tolC })) {
                isEchoedWrite = true;
              }
              st.targetC = norm.targetC;
              if (prevTarget !== norm.targetC) changed = true;
            } else if (
              this.echoTracker.isStalePreWrite(nodeId, "target", norm.targetC, {
                now,
                fetchedAt: evt.fetchedAt,
                toleranceC: tolC,
              })
            ) {
              // Ignore stale pre-write HTTP poll / in-flight WS packet carrying the old target
              isEchoedWrite = true;
            } else {
              st.targetC = norm.targetC;
              changed = true;
              if (this.echoTracker.isEcho(nodeId, "target", st.targetC, { now, toleranceC: tolC })) {
                isEchoedWrite = true;
              } else {
                this.emit("external_override", {
                  nodeId,
                  kind: "target",
                  prev: prevTarget,
                  value: st.targetC,
                  ts: now,
                  driver: "ha_climate",
                });
              }
            }
          } else {
            st.targetC = norm.targetC;
            if (prevTarget !== norm.targetC) changed = true;
          }
        }

        if (norm.mode != null) {
          if (!silent && wasInit && wasAvailable && prevMode != null) {
            if (prevMode === norm.mode) {
              if (this.echoTracker.confirmEcho(nodeId, "mode", norm.mode, { now })) {
                isEchoedWrite = true;
              }
            } else if (
              this.echoTracker.isStalePreWrite(nodeId, "mode", norm.mode, {
                now,
                fetchedAt: evt.fetchedAt,
              })
            ) {
              // Ignore stale pre-write HTTP poll / in-flight WS packet carrying the old mode
              isEchoedWrite = true;
            } else {
              st.mode = norm.mode;
              changed = true;
              if (this.echoTracker.isEcho(nodeId, "mode", st.mode, { now })) {
                isEchoedWrite = true;
              } else {
                this.emit("external_override", {
                  nodeId,
                  kind: "mode",
                  prev: prevMode,
                  value: st.mode,
                  ts: now,
                  driver: "ha_climate",
                });
              }
            }
          } else {
            st.mode = norm.mode;
            if (prevMode !== norm.mode) changed = true;
          }
        }

        if (!isEchoedWrite && (st.lastReportAt == null || changed)) {
          st.lastReportAt = now;
        }
      }
    }

    if (changed || wasAvailable !== st.available) {
      st.lastUpdatedAt = now;
      if (!silent) {
        this.emit("node_state", { nodeId, state: this.getState(nodeId) });
        this.emit("state", this.getState());
      }
    }
  }

  _applySensorUpdate(nodeId, field, evt, now, silent) {
    const st = this.sensors.get(nodeId);
    if (!st) return;
    const binding = this.bindingsByNode.get(nodeId) || {};
    const rawState = String(evt.state ?? "").trim().toLowerCase();
    const unavailable = UNAVAILABLE_STATES.has(rawState) || Boolean(evt.missing);
    const wasAvailable = st.available;
    let changed = false;

    if (field === "temperature") {
      if (unavailable) {
        if (st.available) {
          st.available = false;
          changed = true;
        }
      } else {
        const val = Number(evt.state);
        if (Number.isFinite(val)) {
          const unit = detectTemperatureUnit(binding.temperatureUnit || evt.attributes?.unit_of_measurement || this.haBridge?.temperatureUnit, [val]);
          const tempC = unit === "F" ? fahrenheitToCelsius(val) : Number(val.toFixed(2));
          if (tempC != null && tempC >= -40 && tempC <= 85) {
            st.available = true;
            st.reportedUnit = unit;
            st.tempFault = false;
            if (st.firstSeenAt == null) st.firstSeenAt = now;
            st.lastTempReportAt = now;
            st.lastReportAt = now;
            const heartbeatDue = !st.lastTempEmitAt || Math.abs(now - st.lastTempEmitAt) >= 60 * 1000;
            if (tempC !== st.temperatureC || heartbeatDue) {
              st.temperatureC = tempC;
              st.lastTempEmitAt = now;
              changed = true;
            }
            if (evt.attributes?.friendly_name && !binding.name) {
              st.model = String(evt.attributes.friendly_name).trim().slice(0, 64);
            }
          }
        }
      }
    } else if (field === "humidity" && !unavailable) {
      const hum = Number(evt.state);
      if (Number.isFinite(hum) && hum >= 0 && hum <= 100) {
        const nextHum = Number(hum.toFixed(1));
        if (nextHum !== st.humidityPct) {
          st.humidityPct = nextHum;
          st.lastReportAt = now;
          changed = true;
        }
      }
    }

    if (changed || wasAvailable !== st.available) {
      st.lastUpdatedAt = now;
      if (!silent) {
        this.emit("sensor_state", {
          nodeId,
          state: { connected: this.connected, stale: isThermostatStateStale(st, now), ...st },
        });
      }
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
      if (!cur) throw new Error(`HA climate node ${id} not found`);
      if (!this.haBridge) throw new Error("Home Assistant bridge not attached");

      const minC = cur.minC ?? 5.0;
      const maxC = cur.maxC ?? 30.0;
      const stepC = opts.stepC ?? cur.setpointStepC ?? 0.5;
      const isF = cur.reportedUnit === "F";

      let sendTemp;
      let expectedC;
      if (isF) {
        const clampedC = Math.max(minC, Math.min(maxC, Number(celsius)));
        const stepF = cur.reportedStepRaw && cur.reportedStepRaw > 0 ? cur.reportedStepRaw : 1;
        const rawF = celsiusToFahrenheit(clampedC);
        const minF = cur.rawMin ?? celsiusToFahrenheit(minC);
        const maxF = cur.rawMax ?? celsiusToFahrenheit(maxC);
        sendTemp = Number(Math.max(minF, Math.min(maxF, Math.round(rawF / stepF) * stepF)).toFixed(1));
        expectedC = fahrenheitToCelsius(sendTemp);
      } else {
        const quantized = quantizeSetpoint(Number(celsius), stepC);
        expectedC = Math.max(minC, Math.min(maxC, quantized));
        sendTemp = expectedC;
      }

      if (cur.targetC != null && Math.abs(cur.targetC - expectedC) < 0.05) {
        return { skipped: true, nodeId: id, targetC: expectedC };
      }

      const prevTarget = cur.targetC;
      const echoEntry = this.echoTracker.recordWrite(id, "target", expectedC, { prevValue: prevTarget });
      let servicePayload;
      if (cur._usesDualSetpoint) {
        const minSpread = isF ? 2 : 1;
        const maxHigh = isF ? (cur.rawMax ?? 95) : (cur.rawMax ?? 35);
        const curHigh = Number.isFinite(cur._rawTargetHigh) ? cur._rawTargetHigh : (sendTemp + minSpread);
        const nextHigh = Number(Math.min(maxHigh, Math.max(curHigh, sendTemp + minSpread)).toFixed(1));
        servicePayload = {
          entity_id: cur.externalId,
          target_temp_low: sendTemp,
          target_temp_high: nextHigh,
        };
      } else {
        servicePayload = {
          entity_id: cur.externalId,
          temperature: sendTemp,
        };
      }
      try {
        await this.haBridge.callService("climate", "set_temperature", servicePayload);
      } catch (err) {
        if (!/timed out/i.test(err.message)) {
          this.echoTracker.removeWrite(echoEntry);
        }
        throw err;
      }

      cur.targetC = expectedC;
      cur.lastUpdatedAt = Date.now();
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
      this.emit("state", this.getState());
      return { ok: true, nodeId: id, targetC: expectedC, sentTemperature: sendTemp, unit: isF ? "F" : "C" };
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
      if (!cur) throw new Error(`HA climate node ${id} not found`);
      if (!this.haBridge) throw new Error("Home Assistant bridge not attached");

      let hvacMode = normalized;
      if (Array.isArray(cur.hvacModes) && cur.hvacModes.length > 0 && !cur.hvacModes.includes(hvacMode)) {
        if (normalized === "heat" && cur.hvacModes.includes("auto")) hvacMode = "auto";
        else if (normalized === "heat" && cur.hvacModes.includes("heat_cool")) hvacMode = "heat_cool";
        else if (normalized === "auto" && cur.hvacModes.includes("heat_cool")) hvacMode = "heat_cool";
      }
      const expectedMode = normalizeHaHvacMode(hvacMode).mode || normalized;

      if (cur.mode === expectedMode) {
        return { skipped: true, nodeId: id, mode: expectedMode };
      }

      const prevMode = cur.mode;
      const echoEntry = this.echoTracker.recordWrite(id, "mode", expectedMode, { prevValue: prevMode });
      let graceEntry = null;
      if (prevMode === "off" && (expectedMode === "heat" || expectedMode === "auto")) {
        graceEntry = this.echoTracker.recordWrite(id, "target_after_mode", cur.targetC ?? null, { windowMs: 8000 });
      }
      try {
        await this.haBridge.callService("climate", "set_hvac_mode", {
          entity_id: cur.externalId,
          hvac_mode: hvacMode,
        });
      } catch (err) {
        if (!/timed out/i.test(err.message)) {
          this.echoTracker.removeWrite([echoEntry, graceEntry].filter(Boolean));
        }
        throw err;
      }

      cur.mode = expectedMode;
      cur.lastUpdatedAt = Date.now();
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
      this.emit("state", this.getState());
      return { ok: true, nodeId: id, mode: expectedMode, hvacMode };
    });
  }

  hasNode(nodeId) {
    return this.nodes.has(Number(nodeId));
  }

  _stripInternal(st) {
    const {
      _initialized,
      _hasPairedTemp,
      _lastClimateTempC,
      _unitConfirmed,
      _usesDualSetpoint,
      _rawTargetHigh,
      rawMin,
      rawMax,
      reportedStepRaw,
      ...pub
    } = st;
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
