import { EventEmitter } from "node:events";

const SYSTEM_MODES = {
  0: "off",
  1: "auto",
  3: "cool",
  4: "heat",
  5: "emergency_heat",
  6: "precooling",
  7: "fan_only",
  8: "dry",
  9: "sleep",
};
const MODE_TO_NUM = { off: 0, auto: 1, cool: 3, heat: 4 };
const BATTERY_LEVELS = { 0: "ok", 1: "warning", 2: "critical" };
const IM_STATUS_NAMES = {
  0x01: "Failure",
  0x7e: "UnsupportedAccess",
  0x80: "InvalidAction",
  0x85: "InvalidCommand",
  0x86: "UnsupportedAttribute",
  0x87: "ConstraintError",
  0x88: "UnsupportedWrite",
  0x8b: "ResourceExhausted",
};
const STALE_THRESHOLD_MS = 60 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 45 * 1000;
const HANDSHAKE_TIMEOUT_MS = 15 * 1000;

export function parseMatterTemp(raw) {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  // Matter 0x8000 sentinel (-32768 signed int16 or 32768 unsigned-mangled by bridges)
  if (n === -32768 || n === 32768 || n < -4000 || n > 8500) return null;
  return Number((n / 100).toFixed(2));
}

export function parseMatterHumidity(raw) {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  // Matter 0xFFFF (65535) is invalid sentinel; valid range is 0..10000 (0.00%..100.00%)
  if (!Number.isFinite(n) || n < 0 || n > 10000) return null;
  return Number((n / 100).toFixed(2));
}

export function assertMatterWriteStatusOk(res) {
  if (!Array.isArray(res)) return;
  for (const item of res) {
    if (!item || typeof item !== "object") continue;
    const rawStatus = item.Status ?? item.status;
    if (rawStatus === undefined || rawStatus === null) continue;
    const code = Number(rawStatus);
    if (Number.isFinite(code) && code !== 0) {
      const hex = `0x${code.toString(16).toUpperCase().padStart(2, "0")}`;
      const label = IM_STATUS_NAMES[code] || "Error";
      throw new Error(`Matter write rejected by device (${hex} ${label})`);
    }
  }
}

export function detectEndpoints(attributes = {}) {
  const thermostatSet = new Set();
  const humiditySet = new Set();
  const tempSensorSet = new Set();
  const powerSourceSet = new Set();

  for (const key of Object.keys(attributes)) {
    const parts = key.split("/");
    if (parts.length < 3) continue;
    const ep = Number(parts[0]);
    const cluster = Number(parts[1]);
    if (!Number.isFinite(ep) || !Number.isFinite(cluster)) continue;
    if (cluster === 513) thermostatSet.add(ep);
    else if (cluster === 1029) humiditySet.add(ep);
    else if (cluster === 1026) tempSensorSet.add(ep);
    else if (cluster === 47) powerSourceSet.add(ep);
  }

  const thermostatEps = [...thermostatSet].sort((a, b) => a - b);
  const humidityEps = [...humiditySet].sort((a, b) => a - b);
  const tempSensorEps = [...tempSensorSet].sort((a, b) => a - b);
  const powerSourceEps = [...powerSourceSet].sort((a, b) => a - b);

  return {
    hasThermostat: thermostatEps.length > 0,
    hasTempSensor: tempSensorEps.length > 0,
    thermostatEp: thermostatEps[0] ?? 1,
    humidityEp: humidityEps[0] ?? 2,
    tempSensorEp: tempSensorEps[0] ?? null,
    powerSourceEp: powerSourceEps.includes(0) ? 0 : (powerSourceEps[0] ?? 0),
    thermostatEps,
    humidityEps,
    tempSensorEps,
    powerSourceEps,
  };
}

function pickPowerSourceEp(ep, powerSourceEps) {
  if (powerSourceEps.includes(ep)) return ep;
  if (powerSourceEps.includes(0)) return 0;
  return powerSourceEps[0] ?? 0;
}

function pickHumidityEp(ep, humidityEps, fallbackEp = 2) {
  if (humidityEps.includes(ep)) return ep;
  if (humidityEps.includes(ep + 1)) return ep + 1;
  return humidityEps[0] ?? fallbackEp;
}

function computeEffectiveLimits(st) {
  const minCandidates = [st.absMinC, st.minHeatLimitC].filter((v) => Number.isFinite(v));
  const maxCandidates = [st.absMaxC, st.maxHeatLimitC].filter((v) => Number.isFinite(v));
  const minC = minCandidates.length ? Math.max(...minCandidates) : 5.0;
  const maxC = maxCandidates.length ? Math.min(...maxCandidates) : 30.0;
  return {
    minC: Number(Math.max(4.0, Math.min(25.0, minC)).toFixed(1)),
    maxC: Number(Math.max(minC + 0.5, Math.min(35.0, maxC)).toFixed(1)),
  };
}

function isHalfDegree(v) {
  return Math.abs(Math.round(v * 2) / 2 - v) < 0.02;
}

function quantizeSetpoint(celsius, stepC = 0.5) {
  const step = stepC === 0.1 ? 0.1 : 0.5;
  return Number((Math.round(celsius / step) * step).toFixed(1));
}

function isStale(st, now = Date.now()) {
  if (!st?.available) return false;
  const hasTempCluster = st.thermostatEp != null || st.tempSensorEp != null;
  if (hasTempCluster) {
    if (st.tempFault || (st.lastTempReportAt != null && st.temperatureC == null)) {
      return true;
    }
    const refTs = st.lastTempReportAt ?? st.firstSeenAt ?? st.lastReportAt;
    return Boolean(refTs && now - refTs > STALE_THRESHOLD_MS);
  }
  return Boolean(st.lastReportAt && now - st.lastReportAt > STALE_THRESHOLD_MS);
}

export class MatterThermostatClient extends EventEmitter {
  constructor({
    wsUrl = "ws://127.0.0.1:5580/ws",
    nodeId = 1,
    WebSocketImpl = null,
    heartbeatMs = HEARTBEAT_INTERVAL_MS,
    handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
    reconnectBaseMs = 5000,
  } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.configuredNodeId = Number(nodeId) || 1;
    this.nodeId = this.configuredNodeId; // Primary/default thermostat node ID
    this.WebSocketImpl = WebSocketImpl;
    this.heartbeatMs = heartbeatMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.reconnectBaseMs = reconnectBaseMs;
    this.ws = null;
    this.connected = false;
    this.serverSchemaVersion = null;
    this.pending = new Map();
    this.msgCounter = 1;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.heartbeatTimer = null;
    this.handshakeTimer = null;
    this.stopped = false;

    // Multi-room store: Map<logicalId, nodeState> (thermostats) & Map<logicalId, sensorState> (passive temp sensors)
    this.nodes = new Map();
    this.sensors = new Map();

    // Track our own recent writes per logical node to detect external wall/app overrides
    this.recentControllerWrites = [];
    // Per-node serialized write coordinator with target coalescing (prevents cross-room HoL blocking)
    this.nodeWriteQueues = new Map();
  }

  start() {
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.stopTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connected = false;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Matter client stopped"));
    }
    this.pending.clear();
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try { oldWs.close(); } catch {}
    }
  }

  stopTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  startHeartbeat(ws) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(async () => {
      if (this.stopped || this.ws !== ws || !this.connected) return;
      try {
        await this.sendCommand("server_info", {}, Math.min(10000, Math.max(50, this.heartbeatMs)));
      } catch (err) {
        this.emit("error_log", `Matter WS heartbeat failed: ${err.message}`);
        if (this.ws === ws) {
          try { ws.close(); } catch {}
        }
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  connect() {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopTimers();
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      try { prev.close(); } catch {}
    }

    const WsCtor = this.WebSocketImpl || globalThis.WebSocket;
    let ws;
    try {
      ws = new WsCtor(this.wsUrl);
    } catch (err) {
      this.emit("error_log", `WebSocket init failed: ${err.message}`);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;
    let receivedInfo = false;

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.emit("log", `Connected to Matter server at ${this.wsUrl}`);
      this.handshakeTimer = setTimeout(() => {
        if (this.ws !== ws || this.stopped) return;
        this.emit("error_log", "Matter handshake/start_listening timed out; reconnecting");
        try { ws.close(); } catch {}
      }, this.handshakeTimeoutMs);
      this.handshakeTimer.unref?.();
    });

    ws.addEventListener("message", async (event) => {
      try {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!receivedInfo && msg.fabric_id !== undefined) {
          receivedInfo = true;
          this.serverSchemaVersion = msg.schema_version ?? null;
          if (this.serverSchemaVersion != null && Number(this.serverSchemaVersion) > 15) {
            this.emit("log", `Matter server schema v${this.serverSchemaVersion} detected; verify cluster compatibility if attributes change.`);
          }
          try {
            const allNodes = await this.sendCommand("start_listening", {}, 15000);
            if (this.ws !== ws) return;
            this.connected = true;
            if (this.handshakeTimer) {
              clearTimeout(this.handshakeTimer);
              this.handshakeTimer = null;
            }
            this.reconnectAttempts = 0;

            const seenPhysicalIds = new Set();
            const seenThermostatIds = new Set();
            const seenSensorIds = new Set();
            if (Array.isArray(allNodes)) {
              for (const node of allNodes) {
                if (node?.node_id != null) seenPhysicalIds.add(Number(node.node_id));
                const registered = this.applyNodeSnapshot(node, { silent: true });
                if (registered) {
                  for (const id of registered.thermostatIds) seenThermostatIds.add(id);
                  for (const id of registered.sensorIds) seenSensorIds.add(id);
                }
              }
            }
            // Prune ghost nodes no longer present in the Matter fabric
            for (const [id, st] of [...this.nodes.entries()]) {
              const phys = Number(st.physicalNodeId ?? id);
              if (!seenPhysicalIds.has(phys) && !seenThermostatIds.has(id)) this.nodes.delete(id);
            }
            for (const [id, st] of [...this.sensors.entries()]) {
              const phys = Number(st.physicalNodeId ?? id);
              if (!seenPhysicalIds.has(phys) && !seenSensorIds.has(id)) this.sensors.delete(id);
            }

            // Respect configured primary nodeId whenever online/present; fall back only while missing
            if (this.nodes.has(this.configuredNodeId)) {
              this.nodeId = this.configuredNodeId;
            } else if (!this.nodes.has(this.nodeId) && this.nodes.size > 0) {
              this.nodeId = Array.from(this.nodes.keys()).sort((a, b) => a - b)[0];
            }
            this.startHeartbeat(ws);
            this.emit("ready", this.getState());
            this.emit("nodes_changed", this.getAllNodes());
          } catch (err) {
            this.connected = false;
            this.emit("error_log", `start_listening failed: ${err.message}`);
            if (this.ws === ws) {
              try { ws.close(); } catch {}
            }
          }
          return;
        }

        if (msg.message_id && this.pending.has(msg.message_id)) {
          const { resolve, reject, timer } = this.pending.get(msg.message_id);
          clearTimeout(timer);
          this.pending.delete(msg.message_id);
          if (msg.error_code !== undefined) {
            reject(new Error(`Matter error ${msg.error_code}: ${msg.details || "unknown"}`));
          } else {
            resolve(msg.result);
          }
          return;
        }

        if (msg.event === "attribute_updated" && Array.isArray(msg.data)) {
          const [rawNodeId, attrPath, value] = msg.data;
          const physId = Number(rawNodeId);
          if (!Number.isFinite(physId)) return;
          for (const [logicalId, st] of this.nodes.entries()) {
            if (Number(st.physicalNodeId ?? logicalId) === physId) {
              this.handleAttributeUpdate(logicalId, attrPath, value);
            }
          }
          for (const [logicalId, st] of this.sensors.entries()) {
            if (Number(st.physicalNodeId ?? logicalId) === physId) {
              this.handleSensorAttributeUpdate(logicalId, attrPath, value);
            }
          }
        } else if (msg.event === "node_added" || msg.event === "node_updated") {
          if (msg.data?.node_id != null) {
            this.applyNodeSnapshot(msg.data);
            this.emit("nodes_changed", this.getAllNodes());
          }
        } else if (msg.event === "node_removed") {
          const removedId = Number(typeof msg.data === "number" ? msg.data : msg.data?.node_id);
          if (Number.isFinite(removedId)) {
            let removedAny = false;
            for (const [id, st] of [...this.nodes.entries()]) {
              if (id === removedId || Number(st.physicalNodeId) === removedId) {
                this.nodes.delete(id);
                removedAny = true;
              }
            }
            for (const [id, st] of [...this.sensors.entries()]) {
              if (id === removedId || Number(st.physicalNodeId) === removedId) {
                this.sensors.delete(id);
                removedAny = true;
              }
            }
            if (removedAny) {
              if (this.nodes.has(this.configuredNodeId)) {
                this.nodeId = this.configuredNodeId;
              } else if (!this.nodes.has(this.nodeId) && this.nodes.size > 0) {
                this.nodeId = Array.from(this.nodes.keys()).sort((a, b) => a - b)[0];
              }
              this.emit("nodes_changed", this.getAllNodes());
              this.emit("state", this.getState());
            }
          }
        }
      } catch (err) {
        this.emit("error_log", `Matter message handler error: ${err.message}`);
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.stopTimers();
      this.connected = false;
      for (const node of this.nodes.values()) {
        node.available = false;
      }
      for (const sensor of this.sensors.values()) {
        sensor.available = false;
      }
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("Matter WebSocket disconnected"));
      }
      this.pending.clear();
      this.emit("state", this.getState());
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      if (this.ws !== ws) return;
      // close event handles reconnect
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(30000, this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 6);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  sendCommand(command, args = {}, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const openState = (this.WebSocketImpl || globalThis.WebSocket).OPEN ?? 1;
      if (!this.ws || this.ws.readyState !== openState) {
        reject(new Error("Matter server not connected"));
        return;
      }
      const id = `cmd-${this.msgCounter++}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Matter command '${command}' timed out`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ message_id: id, command, args }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  applyNodeSnapshot(node, { silent = false } = {}) {
    if (!node || node.node_id == null) return null;
    const physNodeId = Number(node.node_id);
    if (!Number.isFinite(physNodeId)) return null;

    const a = node.attributes || {};
    const now = Date.now();
    const epInfo = detectEndpoints(a);
    const { thermostatEps, humidityEps, tempSensorEps, powerSourceEps } = epInfo;
    const thermostatIds = [];
    const sensorIds = [];

    // Register every thermostat endpoint (single-endpoint keeps exact physNodeId; multi-endpoint bridges get virtual IDs)
    const multiThermostat = thermostatEps.length > 1;
    for (let idx = 0; idx < thermostatEps.length; idx++) {
      const thermostatEp = thermostatEps[idx];
      const logicalId = idx === 0 ? physNodeId : physNodeId * 1000 + thermostatEp;
      const humidityEp = pickHumidityEp(thermostatEp, humidityEps, 2);
      const powerSourceEp = pickPowerSourceEp(thermostatEp, powerSourceEps);
      const existed = this.nodes.has(logicalId);
      const prevWasAvailable = existed ? Boolean(this.nodes.get(logicalId).available) : false;

      const existing = this.nodes.get(logicalId) || {
        nodeId: logicalId,
        physicalNodeId: physNodeId,
        thermostatEp,
        humidityEp,
        powerSourceEp,
        available: false,
        vendor: "Matter Thermostat",
        model: "Thermostat",
        serial: null,
        firmware: null,
        temperatureC: null,
        targetC: null,
        coolingTargetC: null,
        minDeadbandC: null,
        controlSequence: null,
        absMinC: null,
        absMaxC: null,
        minHeatLimitC: null,
        maxHeatLimitC: null,
        minC: 5.0,
        maxC: 30.0,
        setpointStepC: 0.5,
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

      const prevTemp = existing.temperatureC;
      const prevTarget = existing.targetC;
      const prevMode = existing.mode;
      const prevHum = existing.humidityPct;
      const prevPi = existing.piHeatingDemand;
      const prevRun = existing.runningState;

      existing.physicalNodeId = physNodeId;
      existing.thermostatEp = thermostatEp;
      existing.humidityEp = humidityEp;
      existing.powerSourceEp = powerSourceEp;
      existing.available = Boolean(node.available);

      if (a[`${thermostatEp}/57/1`] || a["0/40/1"]) existing.vendor = a[`${thermostatEp}/57/1`] || a["0/40/1"];
      if (a[`${thermostatEp}/57/3`] || a["0/40/3"]) existing.model = a[`${thermostatEp}/57/3`] || a["0/40/3"];
      if (a[`${thermostatEp}/57/15`] || a["0/40/15"]) existing.serial = a[`${thermostatEp}/57/15`] || a["0/40/15"];
      if (a["0/40/10"]) existing.firmware = a["0/40/10"];
      if (multiThermostat && a[`${thermostatEp}/57/5`]) {
        existing.bridgedLabel = String(a[`${thermostatEp}/57/5`]);
      }

      if (a[`${powerSourceEp}/47/14`] != null) {
        existing.batteryLevel = BATTERY_LEVELS[a[`${powerSourceEp}/47/14`]] ?? null;
      }
      if (a[`${powerSourceEp}/47/12`] != null && Number.isFinite(Number(a[`${powerSourceEp}/47/12`]))) {
        existing.batteryPct = Math.max(0, Math.min(100, Math.round(Number(a[`${powerSourceEp}/47/12`]) / 2)));
      }

      const tPrefix = `${thermostatEp}/513`;
      const hPrefix = `${humidityEp}/1029`;
      if (`${tPrefix}/0` in a) {
        existing.temperatureC = parseMatterTemp(a[`${tPrefix}/0`]);
        existing.tempFault = existing.temperatureC == null;
      }
      if (`${tPrefix}/18` in a) {
        const parsedTarget = parseMatterTemp(a[`${tPrefix}/18`]);
        if (parsedTarget != null) {
          existing.targetC = parsedTarget;
          if (!isHalfDegree(parsedTarget)) existing.setpointStepC = 0.1;
        }
      }
      if (`${tPrefix}/17` in a) existing.coolingTargetC = parseMatterTemp(a[`${tPrefix}/17`]);
      if (`${tPrefix}/25` in a && Number.isFinite(Number(a[`${tPrefix}/25`]))) {
        existing.minDeadbandC = Number((Number(a[`${tPrefix}/25`]) / 10).toFixed(1));
      }
      if (`${tPrefix}/27` in a && Number.isFinite(Number(a[`${tPrefix}/27`]))) {
        existing.controlSequence = Number(a[`${tPrefix}/27`]);
      }
      if (`${tPrefix}/3` in a) {
        const v = parseMatterTemp(a[`${tPrefix}/3`]);
        if (v != null) existing.absMinC = Number(v.toFixed(1));
      }
      if (`${tPrefix}/4` in a) {
        const v = parseMatterTemp(a[`${tPrefix}/4`]);
        if (v != null) existing.absMaxC = Number(v.toFixed(1));
      }
      if (`${tPrefix}/21` in a) {
        const v = parseMatterTemp(a[`${tPrefix}/21`]);
        if (v != null) existing.minHeatLimitC = Number(v.toFixed(1));
      }
      if (`${tPrefix}/22` in a) {
        const v = parseMatterTemp(a[`${tPrefix}/22`]);
        if (v != null) existing.maxHeatLimitC = Number(v.toFixed(1));
      }
      const lim = computeEffectiveLimits(existing);
      existing.minC = lim.minC;
      existing.maxC = lim.maxC;

      if (`${tPrefix}/28` in a && a[`${tPrefix}/28`] != null) {
        existing.mode = SYSTEM_MODES[a[`${tPrefix}/28`]] ?? String(a[`${tPrefix}/28`]);
      }
      if (`${tPrefix}/8` in a && a[`${tPrefix}/8`] != null) {
        const pi = Number(a[`${tPrefix}/8`]);
        existing.piHeatingDemand = Number.isFinite(pi) ? Math.max(0, Math.min(100, Math.round(pi))) : null;
      }
      if (`${tPrefix}/41` in a && a[`${tPrefix}/41`] != null) {
        const rs = Number(a[`${tPrefix}/41`]);
        if (Number.isFinite(rs)) {
          existing.runningState = rs;
          existing.heatingActive = Boolean((rs & 0x01) || (rs & 0x08));
        }
      }
      if (`${hPrefix}/0` in a) existing.humidityPct = parseMatterHumidity(a[`${hPrefix}/0`]);

      const measuredChanged =
        (prevTemp != null && existing.temperatureC !== prevTemp) ||
        (prevTarget != null && existing.targetC !== prevTarget) ||
        (prevMode != null && existing.mode !== prevMode) ||
        (prevHum != null && existing.humidityPct !== prevHum) ||
        (prevPi != null && existing.piHeatingDemand !== prevPi) ||
        (prevRun != null && existing.runningState !== prevRun);

      existing.lastUpdatedAt = now;
      if (node.available && existing.firstSeenAt == null) {
        existing.firstSeenAt = now;
      }
      // Do NOT fabricate freshness on reconnect/node_updated unless first-ever snapshot or measurement genuinely changed
      if (node.available && (existing.lastReportAt == null || measuredChanged)) {
        existing.lastReportAt = now;
      }
      if (node.available && existing.temperatureC != null && (existing.lastTempReportAt == null || prevTemp !== existing.temperatureC)) {
        existing.lastTempReportAt = now;
        existing.lastTempEmitAt = now;
      }

      this.nodes.set(logicalId, existing);
      thermostatIds.push(logicalId);

      // Detect external overrides arriving via node_updated when node was already live
      if (!silent && prevWasAvailable && existing.available) {
        if (prevTarget != null && existing.targetC != null && Math.abs(prevTarget - existing.targetC) >= 0.05) {
          if (!this._matchControllerWrite(logicalId, "target", existing.targetC, existing)) {
            this.emit("external_override", { nodeId: logicalId, kind: "target", prev: prevTarget, value: existing.targetC, ts: now });
          }
        }
        if (prevMode != null && existing.mode != null && prevMode !== existing.mode) {
          if (!this._matchControllerWrite(logicalId, "mode", existing.mode, existing)) {
            this.emit("external_override", { nodeId: logicalId, kind: "mode", prev: prevMode, value: existing.mode, ts: now });
          }
        }
      }

      if (!silent) {
        this.emit("node_state", { nodeId: logicalId, state: this.getState(logicalId) });
        this.emit("state", this.getState());
      }
    }

    // Also register standalone passive temperature sensors (even on bridges that also host thermostats)
    const passiveEps = tempSensorEps.filter((ep) => !thermostatEps.includes(ep));
    for (let idx = 0; idx < passiveEps.length; idx++) {
      const tempSensorEp = passiveEps[idx];
      const logicalId = (thermostatEps.length === 0 && idx === 0) ? physNodeId : physNodeId * 1000 + tempSensorEp;
      const humidityEp = pickHumidityEp(tempSensorEp, humidityEps, tempSensorEp);
      const powerSourceEp = pickPowerSourceEp(tempSensorEp, powerSourceEps);

      const existingSensor = this.sensors.get(logicalId) || {
        nodeId: logicalId,
        physicalNodeId: physNodeId,
        tempSensorEp,
        humidityEp,
        powerSourceEp,
        isPassiveSensor: true,
        available: false,
        vendor: "Matter Sensor",
        model: "Temperature Sensor",
        serial: null,
        firmware: null,
        temperatureC: null,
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
      const prevTemp = existingSensor.temperatureC;
      const prevHum = existingSensor.humidityPct;

      existingSensor.physicalNodeId = physNodeId;
      existingSensor.tempSensorEp = tempSensorEp;
      existingSensor.humidityEp = humidityEp;
      existingSensor.powerSourceEp = powerSourceEp;
      existingSensor.available = Boolean(node.available);
      if (a[`${tempSensorEp}/57/1`] || a["0/40/1"]) existingSensor.vendor = a[`${tempSensorEp}/57/1`] || a["0/40/1"];
      if (a[`${tempSensorEp}/57/3`] || a["0/40/3"]) existingSensor.model = a[`${tempSensorEp}/57/3`] || a["0/40/3"];
      if (a[`${tempSensorEp}/57/15`] || a["0/40/15"]) existingSensor.serial = a[`${tempSensorEp}/57/15`] || a["0/40/15"];
      if (a["0/40/10"]) existingSensor.firmware = a["0/40/10"];
      if (a[`${powerSourceEp}/47/14`] != null) {
        existingSensor.batteryLevel = BATTERY_LEVELS[a[`${powerSourceEp}/47/14`]] ?? null;
      }
      if (a[`${powerSourceEp}/47/12`] != null && Number.isFinite(Number(a[`${powerSourceEp}/47/12`]))) {
        existingSensor.batteryPct = Math.max(0, Math.min(100, Math.round(Number(a[`${powerSourceEp}/47/12`]) / 2)));
      }
      if (`${tempSensorEp}/1026/0` in a) {
        existingSensor.temperatureC = parseMatterTemp(a[`${tempSensorEp}/1026/0`]);
        existingSensor.tempFault = existingSensor.temperatureC == null;
      }
      if (`${humidityEp}/1029/0` in a) existingSensor.humidityPct = parseMatterHumidity(a[`${humidityEp}/1029/0`]);

      const measuredChanged =
        (prevTemp != null && existingSensor.temperatureC !== prevTemp) ||
        (prevHum != null && existingSensor.humidityPct !== prevHum);

      existingSensor.lastUpdatedAt = now;
      if (node.available && existingSensor.firstSeenAt == null) {
        existingSensor.firstSeenAt = now;
      }
      if (node.available && (existingSensor.lastReportAt == null || measuredChanged)) {
        existingSensor.lastReportAt = now;
      }
      if (node.available && existingSensor.temperatureC != null && (existingSensor.lastTempReportAt == null || prevTemp !== existingSensor.temperatureC)) {
        existingSensor.lastTempReportAt = now;
      }
      this.sensors.set(logicalId, existingSensor);
      sensorIds.push(logicalId);
      if (!silent) {
        this.emit("sensor_state", {
          nodeId: logicalId,
          state: { connected: this.connected, stale: isStale(existingSensor, now), ...existingSensor },
        });
      }
    }

    if (this.nodes.has(this.configuredNodeId)) {
      this.nodeId = this.configuredNodeId;
    } else if (!this.nodes.has(this.nodeId) && thermostatIds.length > 0) {
      this.nodeId = thermostatIds[0];
    }

    return { thermostatIds, sensorIds };
  }

  _pruneEchoes(now = Date.now()) {
    this.recentControllerWrites = this.recentControllerWrites.filter((w) => {
      const exp = w.expiresAt ?? (w.ts + 35000);
      return now < exp;
    });
  }

  _matchControllerWrite(nodeId, kind, value, nodeState = null, { consume = true } = {}) {
    const now = Date.now();
    this._pruneEchoes(now);

    // Suppress thermostat-generated target echo right after controller transitions off -> heat
    if (kind === "target") {
      const modeGraceIdx = this.recentControllerWrites.findIndex(
        (w) =>
          w.nodeId === nodeId &&
          w.kind === "target_after_mode" &&
          (w.value == null || Math.abs(w.value - value) < 0.05)
      );
      if (modeGraceIdx >= 0) {
        if (consume) this.recentControllerWrites.splice(modeGraceIdx, 1);
        return true;
      }
    }

    const exactIdx = this.recentControllerWrites.findIndex((w) => {
      if (w.nodeId !== nodeId || w.kind !== kind) return false;
      if (kind === "target") return Math.abs(w.value - value) < 0.05;
      return w.value === value;
    });
    if (exactIdx >= 0) {
      if (consume) this.recentControllerWrites.splice(exactIdx, 1);
      return true;
    }

    // Handle 0.5°C hardware quantization snap when a 0.1°C value was written
    if (kind === "target" && Number.isFinite(value) && isHalfDegree(value)) {
      const snappedIdx = this.recentControllerWrites.findIndex(
        (w) => w.nodeId === nodeId && w.kind === "target" && Math.abs(w.value - value) <= 0.35
      );
      if (snappedIdx >= 0) {
        if (nodeState) nodeState.setpointStepC = 0.5;
        if (consume) this.recentControllerWrites.splice(snappedIdx, 1);
        return true;
      }
    }
    return false;
  }

  isRecentControllerWrite(nodeId, kind, value) {
    return this._matchControllerWrite(nodeId, kind, value, this.nodes.get(Number(nodeId)), { consume: false });
  }

  handleAttributeUpdate(nodeId, attrPath, value) {
    const st = this.nodes.get(nodeId);
    if (!st) return;

    const now = Date.now();
    const tPrefix = `${st.thermostatEp}/513`;
    const hPrefix = `${st.humidityEp}/1029`;
    const pPrefix = `${st.powerSourceEp ?? 0}/47`;
    const wasAvailable = st.available;
    let changed = false;

    // Any valid live attribute_updated from the node confirms reachability, except 0x8000 fault sentinels & controller write echoes
    st.available = true;
    let isInvalidTempSentinel = false;
    let isMatchedControllerEcho = false;

    if (attrPath === `${tPrefix}/0`) {
      const temp = parseMatterTemp(value);
      if (temp != null) {
        st.tempFault = false;
        st.lastTempReportAt = now;
        const heartbeatDue = !st.lastTempEmitAt || (Math.abs(now - st.lastTempEmitAt) >= 60 * 1000);
        if (temp !== st.temperatureC || heartbeatDue) {
          st.temperatureC = temp;
          st.lastTempEmitAt = now;
          changed = true;
        }
      } else {
        isInvalidTempSentinel = true;
        if (!st.tempFault || st.temperatureC !== null) {
          st.tempFault = true;
          st.temperatureC = null;
          changed = true;
        }
      }
    } else if (attrPath === `${tPrefix}/18`) {
      const target = parseMatterTemp(value);
      if (target != null) {
        const prev = st.targetC;
        st.targetC = target;
        if (!isHalfDegree(target)) st.setpointStepC = 0.1;
        changed = true;
        if (prev != null && Math.abs(prev - target) >= 0.05) {
          if (this._matchControllerWrite(nodeId, "target", target, st)) {
            isMatchedControllerEcho = true;
          } else {
            this.emit("external_override", { nodeId, kind: "target", prev, value: target, ts: now });
          }
        } else if (this.isRecentControllerWrite(nodeId, "target", target)) {
          isMatchedControllerEcho = true;
        }
      }
    } else if (attrPath === `${tPrefix}/17`) {
      const cool = parseMatterTemp(value);
      if (cool !== st.coolingTargetC) {
        st.coolingTargetC = cool;
        changed = true;
      }
    } else if (attrPath === `${tPrefix}/21`) {
      const v = parseMatterTemp(value);
      if (v != null) {
        st.minHeatLimitC = Number(v.toFixed(1));
        const lim = computeEffectiveLimits(st);
        st.minC = lim.minC;
        st.maxC = lim.maxC;
        changed = true;
      }
    } else if (attrPath === `${tPrefix}/22`) {
      const v = parseMatterTemp(value);
      if (v != null) {
        st.maxHeatLimitC = Number(v.toFixed(1));
        const lim = computeEffectiveLimits(st);
        st.minC = lim.minC;
        st.maxC = lim.maxC;
        changed = true;
      }
    } else if (attrPath === `${tPrefix}/28` && value != null) {
      const mode = SYSTEM_MODES[value] ?? String(value);
      const prev = st.mode;
      st.mode = mode;
      changed = true;
      if (prev != null && prev !== mode) {
        if (this._matchControllerWrite(nodeId, "mode", mode, st)) {
          isMatchedControllerEcho = true;
        } else {
          this.emit("external_override", { nodeId, kind: "mode", prev, value: mode, ts: now });
        }
      } else if (this.isRecentControllerWrite(nodeId, "mode", mode)) {
        isMatchedControllerEcho = true;
      }
    } else if (attrPath === `${tPrefix}/8` && value != null) {
      const pi = Number(value);
      const nextPi = Number.isFinite(pi) ? Math.max(0, Math.min(100, Math.round(pi))) : null;
      if (nextPi !== st.piHeatingDemand) {
        st.piHeatingDemand = nextPi;
        changed = true;
      }
    } else if (attrPath === `${tPrefix}/41` && value != null) {
      const rs = Number(value);
      if (Number.isFinite(rs) && rs !== st.runningState) {
        st.runningState = rs;
        st.heatingActive = Boolean((rs & 0x01) || (rs & 0x08));
        changed = true;
      }
    } else if (attrPath === `${hPrefix}/0`) {
      const hum = parseMatterHumidity(value);
      if (hum !== st.humidityPct) {
        st.humidityPct = hum;
        changed = true;
      }
    } else if (attrPath === `${pPrefix}/14` || attrPath === "0/47/14") {
      if (value != null) {
        const lvl = BATTERY_LEVELS[value] ?? null;
        if (lvl !== st.batteryLevel) {
          st.batteryLevel = lvl;
          changed = true;
        }
      }
    } else if (attrPath === `${pPrefix}/12` || attrPath === "0/47/12") {
      if (value != null && Number.isFinite(Number(value))) {
        const pct = Math.max(0, Math.min(100, Math.round(Number(value) / 2)));
        if (pct !== st.batteryPct) {
          st.batteryPct = pct;
          changed = true;
        }
      }
    }

    if (!isInvalidTempSentinel && !isMatchedControllerEcho) {
      st.lastReportAt = now;
    }

    if (changed || !wasAvailable) {
      st.lastUpdatedAt = now;
      this.emit("node_state", { nodeId, state: this.getState(nodeId) });
      this.emit("state", this.getState());
    }
  }

  handleSensorAttributeUpdate(nodeId, attrPath, value) {
    const st = this.sensors.get(nodeId);
    if (!st) return;
    const now = Date.now();
    const pPrefix = `${st.powerSourceEp ?? 0}/47`;
    const wasAvailable = st.available;
    let changed = false;
    let isInvalidTempSentinel = false;

    st.available = true;

    if (attrPath === `${st.tempSensorEp}/1026/0`) {
      const temp = parseMatterTemp(value);
      if (temp != null) {
        st.tempFault = false;
        st.lastTempReportAt = now;
        const heartbeatDue = !st.lastTempEmitAt || (Math.abs(now - st.lastTempEmitAt) >= 60 * 1000);
        if (temp !== st.temperatureC || heartbeatDue) {
          st.temperatureC = temp;
          st.lastTempEmitAt = now;
          changed = true;
        }
      } else {
        isInvalidTempSentinel = true;
        if (!st.tempFault || st.temperatureC !== null) {
          st.tempFault = true;
          st.temperatureC = null;
          changed = true;
        }
      }
    } else if (attrPath === `${st.humidityEp}/1029/0`) {
      const hum = parseMatterHumidity(value);
      if (hum !== st.humidityPct) { st.humidityPct = hum; changed = true; }
    } else if (attrPath === `${pPrefix}/14` || attrPath === "0/47/14") {
      if (value != null) {
        const lvl = BATTERY_LEVELS[value] ?? null;
        if (lvl !== st.batteryLevel) { st.batteryLevel = lvl; changed = true; }
      }
    } else if (attrPath === `${pPrefix}/12` || attrPath === "0/47/12") {
      if (value != null && Number.isFinite(Number(value))) {
        const pct = Math.max(0, Math.min(100, Math.round(Number(value) / 2)));
        if (pct !== st.batteryPct) { st.batteryPct = pct; changed = true; }
      }
    }
    if (!isInvalidTempSentinel) {
      st.lastReportAt = now;
    }
    if (changed || !wasAvailable) {
      st.lastUpdatedAt = now;
      this.emit("sensor_state", {
        nodeId,
        state: { connected: this.connected, stale: isStale(st, now), ...st },
      });
    }
  }

  async commissionWithCode(code, { networkOnly = true } = {}) {
    const raw = String(code || "").trim();
    let cleaned;
    if (/^MT:/i.test(raw)) {
      cleaned = raw.toUpperCase().replace(/[^0-9A-Z:.*-]/g, "");
      if (cleaned.length < 22) {
        throw new Error("Enter a valid Matter QR code payload (MT:...) or 11/21-digit pairing code");
      }
    } else {
      cleaned = raw.replace(/[^0-9-]/g, "").trim();
      const digitsOnly = cleaned.replace(/-/g, "");
      if (digitsOnly.length !== 11 && digitsOnly.length !== 21) {
        throw new Error("Enter a valid 11-digit or 21-digit Matter pairing code or MT:... QR payload");
      }
    }
    const node = await this.sendCommand(
      "commission_with_code",
      { code: cleaned, network_only: Boolean(networkOnly) },
      95000
    );
    if (node?.node_id != null) {
      const reg = this.applyNodeSnapshot(node);
      this.emit("nodes_changed", this.getAllNodes());
      const physId = Number(node.node_id);
      if (reg?.thermostatIds?.length) return this.getState(reg.thermostatIds[0]);
      if (reg?.sensorIds?.length) return { connected: this.connected, ...this.sensors.get(reg.sensorIds[0]) };
      return { nodeId: physId, available: Boolean(node.available), warning: "Commissioned node has no thermostat or temperature cluster" };
    }
    return node;
  }

  async removeNode(nodeId) {
    const id = Number(nodeId);
    const st = this.nodes.get(id) || this.sensors.get(id);
    const physId = Number(st?.physicalNodeId ?? id);
    await this.sendCommand("remove_node", { node_id: physId }, 30000);
    for (const [k, v] of [...this.nodes.entries()]) {
      if (k === id || Number(v.physicalNodeId ?? k) === physId) this.nodes.delete(k);
    }
    for (const [k, v] of [...this.sensors.entries()]) {
      if (k === id || Number(v.physicalNodeId ?? k) === physId) this.sensors.delete(k);
    }
    if (this.nodes.has(this.configuredNodeId)) {
      this.nodeId = this.configuredNodeId;
    } else if (!this.nodes.has(this.nodeId) && this.nodes.size > 0) {
      this.nodeId = Array.from(this.nodes.keys()).sort((a, b) => a - b)[0];
    }
    this.emit("nodes_changed", this.getAllNodes());
    this.emit("state", this.getState());
    return { ok: true, removedNodeId: id };
  }

  async refreshNode(nodeId = this.nodeId) {
    const id = Number(nodeId);
    const st = this.nodes.get(id) || this.sensors.get(id);
    const physId = Number(st?.physicalNodeId ?? id);
    const node = await this.sendCommand("get_node", { node_id: physId });
    if (node) this.applyNodeSnapshot(node);
    return this.getState(id);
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

  async setTargetTemperature(celsius, { nodeId = this.nodeId, source = "controller", stepC = null } = {}) {
    const id = Number(nodeId);
    if (!Number.isFinite(Number(celsius))) throw new Error(`Invalid target temperature: ${celsius}`);

    // Coalesce rapid queued target updates per node so Thread batteries are not drained
    if (!this._pendingTargetSeq) this._pendingTargetSeq = new Map();
    const mySeq = (this._pendingTargetSeq.get(id) || 0) + 1;
    this._pendingTargetSeq.set(id, mySeq);

    return this._enqueueNodeWrite(id, async () => {
      if (this._pendingTargetSeq.get(id) !== mySeq) {
        return { skipped: true, coalesced: true, nodeId: id, targetC: Number(celsius) };
      }
      const cur = this.nodes.get(id);
      const minC = cur?.minC ?? 5.0;
      const maxC = cur?.maxC ?? 30.0;
      const ep = cur?.thermostatEp ?? 1;
      const physId = Number(cur?.physicalNodeId ?? id);
      const effectiveStep = stepC ?? cur?.setpointStepC ?? 0.5;
      const quantized = quantizeSetpoint(Number(celsius), effectiveStep);
      const clamped = Math.max(minC, Math.min(maxC, quantized));
      const raw = Math.round(clamped * 100);

      if (cur && cur.targetC != null && Math.abs(cur.targetC - clamped) < 0.05) {
        return { skipped: true, nodeId: id, targetC: clamped };
      }

      // If dual-mode thermostat enforces MinSetpointDeadBand against OccupiedCoolingSetpoint, bump cooling first
      if (
        cur &&
        cur.coolingTargetC != null &&
        cur.minDeadbandC != null &&
        (cur.mode === "auto" || cur.controlSequence === 4 || cur.controlSequence === 5) &&
        clamped > cur.coolingTargetC - cur.minDeadbandC
      ) {
        const neededCoolC = Math.min(35.0, quantizeSetpoint(clamped + cur.minDeadbandC, effectiveStep));
        try {
          const coolRes = await this.sendCommand("write_attribute", {
            node_id: physId,
            attribute_path: `${ep}/513/17`,
            value: Math.round(neededCoolC * 100),
          });
          assertMatterWriteStatusOk(coolRes);
          cur.coolingTargetC = neededCoolC;
        } catch {}
      }

      this._pruneEchoes(Date.now());
      const echo = { nodeId: id, kind: "target", value: clamped, ts: Date.now(), expiresAt: Date.now() + 45000, source };
      this.recentControllerWrites.push(echo);
      let res;
      try {
        res = await this.sendCommand("write_attribute", {
          node_id: physId,
          attribute_path: `${ep}/513/18`,
          value: raw,
        });
        assertMatterWriteStatusOk(res);
        echo.expiresAt = Date.now() + 25000;
      } catch (err) {
        if (/timed out/i.test(err.message)) {
          // Keep echo briefly on Thread ACK timeout in case device actually applied the write
          echo.expiresAt = Date.now() + 30000;
        } else {
          this.recentControllerWrites = this.recentControllerWrites.filter((w) => w !== echo);
        }
        throw err;
      }

      if (cur) {
        cur.targetC = clamped;
        cur.lastUpdatedAt = Date.now();
      }
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
      this.emit("state", this.getState());
      return { ok: true, nodeId: id, targetC: clamped, res };
    });
  }

  async setSystemMode(mode, { nodeId = this.nodeId, source = "controller" } = {}) {
    const id = Number(nodeId);
    const normalized = String(mode).toLowerCase();
    if (!(normalized in MODE_TO_NUM)) throw new Error(`Invalid mode: ${mode}`);

    return this._enqueueNodeWrite(id, async () => {
      const cur = this.nodes.get(id);
      const ep = cur?.thermostatEp ?? 1;
      const physId = Number(cur?.physicalNodeId ?? id);
      if (cur && cur.mode === normalized) {
        return { skipped: true, nodeId: id, mode: normalized };
      }

      const prevMode = cur?.mode;
      this._pruneEchoes(Date.now());
      const echo = { nodeId: id, kind: "mode", value: normalized, ts: Date.now(), expiresAt: Date.now() + 45000, source };
      this.recentControllerWrites.push(echo);
      let targetGrace = null;
      if (prevMode === "off" && normalized === "heat") {
        // Bound echo grace strictly to prior known setpoint & 8s window so real user dial turns are never swallowed
        targetGrace = { nodeId: id, kind: "target_after_mode", value: cur?.targetC ?? null, ts: Date.now(), expiresAt: Date.now() + 8000, source };
        this.recentControllerWrites.push(targetGrace);
      }

      let res;
      try {
        res = await this.sendCommand("write_attribute", {
          node_id: physId,
          attribute_path: `${ep}/513/28`,
          value: MODE_TO_NUM[normalized],
        });
        assertMatterWriteStatusOk(res);
        echo.expiresAt = Date.now() + 25000;
      } catch (err) {
        if (/timed out/i.test(err.message)) {
          echo.expiresAt = Date.now() + 30000;
        } else {
          this.recentControllerWrites = this.recentControllerWrites.filter((w) => w !== echo && w !== targetGrace);
        }
        throw err;
      }

      if (cur) {
        cur.mode = normalized;
        cur.lastUpdatedAt = Date.now();
      }
      this.emit("node_state", { nodeId: id, state: this.getState(id) });
      this.emit("state", this.getState());
      return { ok: true, nodeId: id, mode: normalized, res };
    });
  }

  enqueueWrite(fn) {
    return this._enqueueNodeWrite(this.nodeId, fn);
  }

  getState(nodeId = this.nodeId) {
    const st = this.nodes.get(Number(nodeId));
    if (!st) {
      return {
        connected: this.connected,
        nodeId: Number(nodeId),
        available: false,
        stale: false,
        vendor: "Matter Thermostat",
        model: "No device paired",
        serial: null,
        firmware: null,
        temperatureC: null,
        targetC: null,
        minC: 5.0,
        maxC: 30.0,
        setpointStepC: 0.5,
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
    return {
      connected: this.connected,
      stale: isStale(st),
      ...st,
    };
  }

  getAllNodes() {
    const now = Date.now();
    return Array.from(this.nodes.values())
      .sort((a, b) => a.nodeId - b.nodeId)
      .map((st) => ({ connected: this.connected, stale: isStale(st, now), ...st }));
  }

  getAllSensors() {
    const now = Date.now();
    const list = [];
    for (const st of this.nodes.values()) {
      list.push({ connected: this.connected, stale: isStale(st, now), isPassiveSensor: false, ...st });
    }
    for (const st of this.sensors.values()) {
      list.push({ connected: this.connected, stale: isStale(st, now), isPassiveSensor: true, ...st });
    }
    return list.sort((a, b) => a.nodeId - b.nodeId);
  }
}
