import { EventEmitter } from "node:events";

const SYSTEM_MODES = { 0: "off", 1: "auto", 4: "heat" };
const MODE_TO_NUM = { off: 0, auto: 1, heat: 4 };

export class MatterThermostatClient extends EventEmitter {
  constructor({ wsUrl = "ws://127.0.0.1:5580/ws", nodeId = 1 } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.nodeId = nodeId;
    this.ws = null;
    this.connected = false;
    this.pending = new Map();
    this.msgCounter = 1;
    this.reconnectTimer = null;
    this.stopped = false;

    this.state = {
      available: false,
      vendor: "Matter Thermostat",
      model: "Thermostat",
      serial: null,
      firmware: null,
      temperatureC: null,
      targetC: null,
      minC: 5.0,
      maxC: 30.0,
      mode: null, // 'heat' | 'off'
      humidityPct: null,
      lastUpdatedAt: null,
    };

    // Track our own recent writes so we can distinguish human/tado-app overrides from our own automation writes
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

      // First message on connect is server_info
      if (!receivedInfo && msg.fabric_id !== undefined) {
        receivedInfo = true;
        this.connected = true;
        try {
          const nodes = await this.sendCommand("start_listening");
          const node = Array.isArray(nodes)
            ? nodes.find((n) => n.node_id === this.nodeId)
            : null;
          if (node) {
            this.applyNodeSnapshot(node);
            this.emit("ready", this.getState());
          } else {
            this.emit("error_log", `Matter node ${this.nodeId} not found`);
          }
        } catch (err) {
          this.emit("error_log", `start_listening failed: ${err.message}`);
        }
        return;
      }

      // Response to a pending command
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

      // Live pushed events from python-matter-server
      if (msg.event === "attribute_updated" && Array.isArray(msg.data)) {
        const [nodeId, attrPath, value] = msg.data;
        if (nodeId === this.nodeId) {
          this.handleAttributeUpdate(attrPath, value);
        }
      } else if (msg.event === "node_updated" && msg.data?.node_id === this.nodeId) {
        this.applyNodeSnapshot(msg.data);
      }
    });

    ws.addEventListener("close", () => {
      this.connected = false;
      this.state.available = false;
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

  applyNodeSnapshot(node) {
    const a = node.attributes || {};
    this.state.available = Boolean(node.available);
    if (a["0/40/1"]) this.state.vendor = a["0/40/1"];
    if (a["0/40/3"]) this.state.model = a["0/40/3"];
    if (a["0/40/15"]) this.state.serial = a["0/40/15"];
    if (a["0/40/10"]) this.state.firmware = a["0/40/10"];
    if (a["1/513/0"] != null) this.state.temperatureC = Number((a["1/513/0"] / 100).toFixed(2));
    if (a["1/513/18"] != null) this.state.targetC = Number((a["1/513/18"] / 100).toFixed(2));
    if (a["1/513/3"] != null) this.state.minC = Number((a["1/513/3"] / 100).toFixed(1));
    if (a["1/513/4"] != null) this.state.maxC = Number((a["1/513/4"] / 100).toFixed(1));
    if (a["1/513/28"] != null) this.state.mode = SYSTEM_MODES[a["1/513/28"]] ?? String(a["1/513/28"]);
    if (a["2/1029/0"] != null) this.state.humidityPct = Number((a["2/1029/0"] / 100).toFixed(2));
    this.state.lastUpdatedAt = Date.now();
    this.emit("state", this.getState());
  }

  isRecentControllerWrite(kind, value) {
    const now = Date.now();
    this.recentControllerWrites = this.recentControllerWrites.filter((w) => now - w.ts < 20000);
    return this.recentControllerWrites.some((w) => {
      if (w.kind !== kind) return false;
      if (kind === "target") return Math.abs(w.value - value) < 0.05;
      return w.value === value;
    });
  }

  handleAttributeUpdate(attrPath, value) {
    const now = Date.now();
    let changed = false;

    if (attrPath === "1/513/0" && value != null) {
      const temp = Number((value / 100).toFixed(2));
      if (temp !== this.state.temperatureC) {
        this.state.temperatureC = temp;
        changed = true;
      }
    } else if (attrPath === "1/513/18" && value != null) {
      const target = Number((value / 100).toFixed(2));
      const prev = this.state.targetC;
      this.state.targetC = target;
      changed = true;
      if (prev != null && Math.abs(prev - target) >= 0.05 && !this.isRecentControllerWrite("target", target)) {
        this.emit("external_override", { kind: "target", prev, value: target, ts: now });
      }
    } else if (attrPath === "1/513/28" && value != null) {
      const mode = SYSTEM_MODES[value] ?? String(value);
      const prev = this.state.mode;
      this.state.mode = mode;
      changed = true;
      if (prev != null && prev !== mode && !this.isRecentControllerWrite("mode", mode)) {
        this.emit("external_override", { kind: "mode", prev, value: mode, ts: now });
      }
    } else if (attrPath === "2/1029/0" && value != null) {
      const hum = Number((value / 100).toFixed(2));
      if (hum !== this.state.humidityPct) {
        this.state.humidityPct = hum;
        changed = true;
      }
    }

    if (changed) {
      this.state.available = true;
      this.state.lastUpdatedAt = now;
      this.emit("state", this.getState());
    }
  }

  async refreshNode() {
    const node = await this.sendCommand("get_node", { node_id: this.nodeId });
    if (node) this.applyNodeSnapshot(node);
    return this.getState();
  }

  async setTargetTemperature(celsius, { source = "controller" } = {}) {
    const clamped = Math.max(this.state.minC, Math.min(this.state.maxC, Math.round(celsius * 10) / 10));
    const raw = Math.round(clamped * 100);

    return this.enqueueWrite(async () => {
      if (this.state.targetC != null && Math.abs(this.state.targetC - clamped) < 0.05) {
        return { skipped: true, targetC: clamped };
      }
      this.recentControllerWrites.push({ kind: "target", value: clamped, ts: Date.now(), source });
      const res = await this.sendCommand("write_attribute", {
        node_id: this.nodeId,
        attribute_path: "1/513/18",
        value: raw,
      });
      this.state.targetC = clamped;
      this.state.lastUpdatedAt = Date.now();
      this.emit("state", this.getState());
      return { ok: true, targetC: clamped, res };
    });
  }

  async setSystemMode(mode, { source = "controller" } = {}) {
    const normalized = String(mode).toLowerCase();
    if (!(normalized in MODE_TO_NUM)) throw new Error(`Invalid mode: ${mode}`);

    return this.enqueueWrite(async () => {
      if (this.state.mode === normalized) {
        return { skipped: true, mode: normalized };
      }
      this.recentControllerWrites.push({ kind: "mode", value: normalized, ts: Date.now(), source });
      const res = await this.sendCommand("write_attribute", {
        node_id: this.nodeId,
        attribute_path: "1/513/28",
        value: MODE_TO_NUM[normalized],
      });
      this.state.mode = normalized;
      this.state.lastUpdatedAt = Date.now();
      this.emit("state", this.getState());
      return { ok: true, mode: normalized, res };
    });
  }

  enqueueWrite(fn) {
    const next = this.writeLock.then(fn, fn);
    this.writeLock = next.catch(() => {});
    return next;
  }

  getState() {
    return {
      connected: this.connected,
      ...this.state,
    };
  }
}
