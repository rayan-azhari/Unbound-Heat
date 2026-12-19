import { EventEmitter } from "node:events";

const SYSTEM_MODES = { 0: "off", 1: "auto", 4: "heat" };
const MODE_TO_NUM = { off: 0, auto: 1, heat: 4 };
const BATTERY_LEVELS = { 0: "ok", 1: "warning", 2: "critical" };

function detectEndpoints(attributes = {}) {
  let thermostatEp = 1;
  let humidityEp = 2;
  let tempSensorEp = null;
  let hasThermostat = false;
  let hasTempSensor = false;

  for (const key of Object.keys(attributes)) {
    const [epStr, clusterStr] = key.split("/");
    const ep = Number(epStr);
    const cluster = Number(clusterStr);
    if (cluster === 513) {
      thermostatEp = ep;
      hasThermostat = true;
    } else if (cluster === 1029) {
      humidityEp = ep;
    } else if (cluster === 1026) {
      tempSensorEp = ep;
      hasTempSensor = true;
    }
  }
  return { hasThermostat, hasTempSensor, thermostatEp, humidityEp, tempSensorEp };
}

export class MatterThermostatClient extends EventEmitter {
  constructor({ wsUrl = "ws://127.0.0.1:5580/ws", nodeId = 1 } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.nodeId = nodeId; // Primary/default thermostat node ID
    this.ws = null;
    this.connected = false;
    this.pending = new Map();
    this.msgCounter = 1;
    this.reconnectTimer = null;
    this.stopped = false;

    // Multi-room store: Map<nodeId, nodeState> (thermostats) & Map<nodeId, sensorState> (passive temp sensors)
    this.nodes = new Map();
    this.sensors = new Map();

    // Track our own recent writes per node to detect external wall/app overrides
    this.recentControllerWrites = [];
    this.writeLock = Promise.resolve();
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try { this.ws.close(); } catch {}
    }
  }

  connect() {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (err) {
      this.emit("error_log", `WebSocket init failed: ${err.message}`);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;
    let receivedInfo = false;

    ws.addEventListener("open", () => {
      this.emit("log", `Connected to Matter server at ${this.wsUrl}`);
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (!receivedInfo && msg.fabric_id !== undefined) {
        receivedInfo = true;
        this.connected = true;
        try {
          const allNodes = await this.sendCommand("start_listening");
          if (Array.isArray(allNodes)) {
            for (const node of allNodes) {
              this.applyNodeSnapshot(node, { silent: true });
            }
          }
          // Ensure primary nodeId points to an existing thermostat if configured one is absent
          if (!this.nodes.has(this.nodeId) && this.nodes.size > 0) {
            this.nodeId = Array.from(this.nodes.keys()).sort((a, b) => a - b)[0];
          }
          this.emit("ready", this.getState());
          this.emit("nodes_changed", this.getAllNodes());
        } catch (err) {
          this.emit("error_log", `start_listening failed: ${err.message}`);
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
        const [nodeId, attrPath, value] = msg.data;
        if (this.nodes.has(nodeId)) {
          this.handleAttributeUpdate(nodeId, attrPath, value);
        } else if (this.sensors.has(nodeId)) {
          this.handleSensorAttributeUpdate(nodeId, attrPath, value);
        }
      } else if (msg.event === "node_added" || msg.event === "node_updated") {
        if (msg.data?.node_id != null) {
          this.applyNodeSnapshot(msg.data);
          this.emit("nodes_changed", this.getAllNodes());
        }
      } else if (msg.event === "node_removed") {
        const removedId = typeof msg.data === "number" ? msg.data : msg.data?.node_id;
        if (removedId != null && (this.nodes.has(removedId) || this.sensors.has(removedId))) {
          this.nodes.delete(removedId);
          this.sensors.delete(removedId);
          this.emit("nodes_changed", this.getAllNodes());
          this.emit("state", this.getState());
        }
      }
    });

    ws.addEventListener("close", () => {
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
      // close event handles reconnect
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  sendCommand(command, args = {}, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("Matter server not connected"));
        return;
      }
      const id = `cmd-${this.msgCounter++}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Matter command '${command}' timed out`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ message_id: id, command, args }));
    });
  }

  applyNodeSnapshot(node, { silent = false } = {}) {
    const a = node.attributes || {};
    const { hasThermostat, hasTempSensor, thermostatEp, humidityEp, tempSensorEp } = detectEndpoints(a);
    if (!hasThermostat) {
      if (!hasTempSensor) return null;
      const existingSensor = this.sensors.get(node.node_id) || {
        nodeId: node.node_id,
        tempSensorEp,
        humidityEp,
        isPassiveSensor: true,
        available: false,
        vendor: "Matter Sensor",
        model: "Temperature Sensor",
        serial: null,
        firmware: null,
        temperatureC: null,
        humidityPct: null,
        batteryLevel: null,
        lastUpdatedAt: null,
      };
      existingSensor.tempSensorEp = tempSensorEp;
      existingSensor.humidityEp = humidityEp;
      existingSensor.available = Boolean(node.available);
      if (a["0/40/1"]) existingSensor.vendor = a["0/40/1"];
      if (a["0/40/3"]) existingSensor.model = a["0/40/3"];
      if (a["0/40/15"]) existingSensor.serial = a["0/40/15"];
      if (a["0/40/10"]) existingSensor.firmware = a["0/40/10"];
      if (a["0/47/14"] != null) existingSensor.batteryLevel = BATTERY_LEVELS[a["0/47/14"]] ?? null;
      if (a[`${tempSensorEp}/1026/0`] != null) existingSensor.temperatureC = Number((a[`${tempSensorEp}/1026/0`] / 100).toFixed(2));
      if (a[`${humidityEp}/1029/0`] != null) existingSensor.humidityPct = Number((a[`${humidityEp}/1029/0`] / 100).toFixed(2));
      existingSensor.lastUpdatedAt = Date.now();
      this.sensors.set(node.node_id, existingSensor);
      if (!silent) this.emit("sensor_state", { nodeId: node.node_id, state: { connected: this.connected, ...existingSensor } });
      return existingSensor;
    }

    const existing = this.nodes.get(node.node_id) || {
      nodeId: node.node_id,
      thermostatEp,
      humidityEp,
      available: false,
      vendor: "Matter Thermostat",
      model: "Thermostat",
      serial: null,
      firmware: null,
      temperatureC: null,
      targetC: null,
      minC: 5.0,
      maxC: 30.0,
      mode: null,
      humidityPct: null,
      batteryLevel: null,
      lastUpdatedAt: null,
    };

    existing.thermostatEp = thermostatEp;
    existing.humidityEp = humidityEp;
    existing.available = Boolean(node.available);
    if (a["0/40/1"]) existing.vendor = a["0/40/1"];
    if (a["0/40/3"]) existing.model = a["0/40/3"];
    if (a["0/40/15"]) existing.serial = a["0/40/15"];
    if (a["0/40/10"]) existing.firmware = a["0/40/10"];
    if (a["0/47/14"] != null) existing.batteryLevel = BATTERY_LEVELS[a["0/47/14"]] ?? null;

    const tPrefix = `${thermostatEp}/513`;
    const hPrefix = `${humidityEp}/1029`;
    if (a[`${tPrefix}/0`] != null) existing.temperatureC = Number((a[`${tPrefix}/0`] / 100).toFixed(2));
    if (a[`${tPrefix}/18`] != null) existing.targetC = Number((a[`${tPrefix}/18`] / 100).toFixed(2));
    if (a[`${tPrefix}/3`] != null) existing.minC = Number((a[`${tPrefix}/3`] / 100).toFixed(1));
    if (a[`${tPrefix}/4`] != null) existing.maxC = Number((a[`${tPrefix}/4`] / 100).toFixed(1));
    if (a[`${tPrefix}/28`] != null) existing.mode = SYSTEM_MODES[a[`${tPrefix}/28`]] ?? String(a[`${tPrefix}/28`]);
    if (a[`${hPrefix}/0`] != null) existing.humidityPct = Number((a[`${hPrefix}/0`] / 100).toFixed(2));
    existing.lastUpdatedAt = Date.now();

    this.nodes.set(node.node_id, existing);
    if (!this.nodes.has(this.nodeId)) this.nodeId = node.node_id;

    if (!silent) {
      this.emit("node_state", { nodeId: node.node_id, state: this.getState(node.node_id) });
      this.emit("state", this.getState());
    }
    return existing;
  }

  isRecentControllerWrite(nodeId, kind, value) {
    const now = Date.now();
    this.recentControllerWrites = this.recentControllerWrites.filter((w) => now - w.ts < 35000);
    return this.recentControllerWrites.some((w) => {
      if (w.nodeId !== nodeId || w.kind !== kind) return false;
      if (kind === "target") return Math.abs(w.value - value) < 0.05;
      return w.value === value;
    });
  }

  handleAttributeUpdate(nodeId, attrPath, value) {
    const st = this.nodes.get(nodeId);
    if (!st) return;

    const now = Date.now();
    const tPrefix = `${st.thermostatEp}/513`;
    const hPrefix = `${st.humidityEp}/1029`;
    let changed = false;

    if (attrPath === `${tPrefix}/0` && value != null) {
      const temp = Number((value / 100).toFixed(2));
      if (temp !== st.temperatureC) {
        st.temperatureC = temp;
        changed = true;
      }
    } else if (attrPath === `${tPrefix}/18` && value != null) {
      const target = Number((value / 100).toFixed(2));
      const prev = st.targetC;
      st.targetC = target;
      changed = true;
      if (prev != null && Math.abs(prev - target) >= 0.05 && !this.isRecentControllerWrite(nodeId, "target", target)) {
        this.emit("external_override", { nodeId, kind: "target", prev, value: target, ts: now });
      }
    } else if (attrPath === `${tPrefix}/28` && value != null) {
      const mode = SYSTEM_MODES[value] ?? String(value);
      const prev = st.mode;
      st.mode = mode;
      changed = true;
      if (prev != null && prev !== mode && !this.isRecentControllerWrite(nodeId, "mode", mode)) {
        this.emit("external_override", { nodeId, kind: "mode", prev, value: mode, ts: now });
      }
    } else if (attrPath === `${hPrefix}/0` && value != null) {
      const hum = Number((value / 100).toFixed(2));
      if (hum !== st.humidityPct) {
        st.humidityPct = hum;
        changed = true;
      }
    } else if (attrPath === "0/47/14" && value != null) {
      const lvl = BATTERY_LEVELS[value] ?? null;
      if (lvl !== st.batteryLevel) {
        st.batteryLevel = lvl;
        changed = true;
      }
    }

    if (changed) {
      st.available = true;
      st.lastUpdatedAt = now;
      this.emit("node_state", { nodeId, state: this.getState(nodeId) });
      this.emit("state", this.getState());
    }
  }

  handleSensorAttributeUpdate(nodeId, attrPath, value) {
    const st = this.sensors.get(nodeId);
    if (!st) return;
    let changed = false;
    if (attrPath === `${st.tempSensorEp}/1026/0` && value != null) {
      const temp = Number((value / 100).toFixed(2));
      if (temp !== st.temperatureC) { st.temperatureC = temp; changed = true; }
    } else if (attrPath === `${st.humidityEp}/1029/0` && value != null) {
      const hum = Number((value / 100).toFixed(2));
      if (hum !== st.humidityPct) { st.humidityPct = hum; changed = true; }
    } else if (attrPath === "0/47/14" && value != null) {
      const lvl = BATTERY_LEVELS[value] ?? null;
      if (lvl !== st.batteryLevel) { st.batteryLevel = lvl; changed = true; }
    }
    if (changed) {
      st.available = true;
      st.lastUpdatedAt = Date.now();
      this.emit("sensor_state", { nodeId, state: { connected: this.connected, ...st } });
    }
  }

  async commissionWithCode(code, { networkOnly = true } = {}) {
    const cleaned = String(code || "").replace(/[^0-9A-Za-z-]/g, "").trim();
    if (!cleaned || cleaned.length < 11) {
      throw new Error("Enter a valid 11-digit or 21-digit Matter pairing code");
    }
    const node = await this.sendCommand(
      "commission_with_code",
      { code: cleaned, network_only: Boolean(networkOnly) },
      95000
    );
    if (node?.node_id != null) {
      this.applyNodeSnapshot(node);
      this.emit("nodes_changed", this.getAllNodes());
      return this.getState(node.node_id);
    }
    return node;
  }

  async removeNode(nodeId) {
    const id = Number(nodeId);
    await this.sendCommand("remove_node", { node_id: id }, 30000);
    this.nodes.delete(id);
    if (this.nodeId === id && this.nodes.size > 0) {
      this.nodeId = Array.from(this.nodes.keys()).sort((a, b) => a - b)[0];
    }
    this.emit("nodes_changed", this.getAllNodes());
    this.emit("state", this.getState());
    return { ok: true, removedNodeId: id };
  }

  async refreshNode(nodeId = this.nodeId) {
    const node = await this.sendCommand("get_node", { node_id: Number(nodeId) });
    if (node) this.applyNodeSnapshot(node);
    return this.getState(nodeId);
  }

  async setTargetTemperature(celsius, { nodeId = this.nodeId, source = "controller" } = {}) {
    const id = Number(nodeId);
    const st = this.nodes.get(id);
    const minC = st?.minC ?? 5.0;
    const maxC = st?.maxC ?? 30.0;
    const ep = st?.thermostatEp ?? 1;
    const clamped = Math.max(minC, Math.min(maxC, Math.round(celsius * 10) / 10));
    const raw = Math.round(clamped * 100);

    return this.enqueueWrite(async () => {
      const cur = this.nodes.get(id);
      if (cur && cur.targetC != null && Math.abs(cur.targetC - clamped) < 0.05) {
        return { skipped: true, nodeId: id, targetC: clamped };
      }
      const echo = { nodeId: id, kind: "target", value: clamped, ts: Date.now(), source };
      this.recentControllerWrites.push(echo);
      let res;
      try {
        res = await this.sendCommand("write_attribute", {
          node_id: id,
          attribute_path: `${ep}/513/18`,
          value: raw,
        });
      } catch (err) {
        this.recentControllerWrites = this.recentControllerWrites.filter((w) => w !== echo);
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
    const st = this.nodes.get(id);
    const ep = st?.thermostatEp ?? 1;

    return this.enqueueWrite(async () => {
      const cur = this.nodes.get(id);
      if (cur && cur.mode === normalized) {
        return { skipped: true, nodeId: id, mode: normalized };
      }
      const echo = { nodeId: id, kind: "mode", value: normalized, ts: Date.now(), source };
      this.recentControllerWrites.push(echo);
      let res;
      try {
        res = await this.sendCommand("write_attribute", {
          node_id: id,
          attribute_path: `${ep}/513/28`,
          value: MODE_TO_NUM[normalized],
        });
      } catch (err) {
        this.recentControllerWrites = this.recentControllerWrites.filter((w) => w !== echo);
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
    const next = this.writeLock.then(fn, fn);
    this.writeLock = next.catch(() => {});
    return next;
  }

  getState(nodeId = this.nodeId) {
    const st = this.nodes.get(Number(nodeId));
    if (!st) {
      return {
        connected: this.connected,
        nodeId: Number(nodeId),
        available: false,
        vendor: "Matter Thermostat",
        model: "No device paired",
        serial: null,
        firmware: null,
        temperatureC: null,
        targetC: null,
        minC: 5.0,
        maxC: 30.0,
        mode: null,
        humidityPct: null,
        batteryLevel: null,
        lastUpdatedAt: null,
      };
    }
    return {
      connected: this.connected,
      ...st,
    };
  }

  getAllNodes() {
    return Array.from(this.nodes.values())
      .sort((a, b) => a.nodeId - b.nodeId)
      .map((st) => ({ connected: this.connected, ...st }));
  }

  getAllSensors() {
    const list = [];
    for (const st of this.nodes.values()) {
      list.push({ connected: this.connected, isPassiveSensor: false, ...st });
    }
    for (const st of this.sensors.values()) {
      list.push({ connected: this.connected, isPassiveSensor: true, ...st });
    }
    return list.sort((a, b) => a.nodeId - b.nodeId);
  }
}
