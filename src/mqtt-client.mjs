/**
 * Unbound Heat v3.0.0 (Pillars 3 & 4): Lean Zero-Dependency MQTT 3.1.1 Client
 *
 * Pure Node.js 22 implementation over `node:net` / `node:tls` (zero npm dependencies).
 * Supports CONNECT (username/password, keepalive, cleanSession), CONNACK, SUBSCRIBE,
 * SUBACK, PUBLISH (QoS 0 & 1), PUBACK, PINGREQ/PINGRESP, DISCONNECT, streaming TCP
 * packet framing, exponential backoff auto-reconnect, and RFC 1918/loopback local-only
 * host validation by default.
 */

import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";

/**
 * Validate whether a host/IP is strictly local (loopback, RFC 1918 IPv4, ULA/link-local IPv6,
 * mDNS `.local`, or Home Assistant `supervisor` / `core-mosquitto` internal hostname).
 */
export function isLocalLanHost(rawHost) {
  const host = String(rawHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "supervisor" || host === "core-mosquitto" || host === "homeassistant") {
    return true;
  }
  if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home.arpa")) {
    return true;
  }
  if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

/**
 * Encode MQTT remaining length (1..4 bytes per MQTT 3.1.1 §2.2.3).
 */
export function encodeRemainingLength(len) {
  const bytes = [];
  let x = Math.max(0, Math.floor(len));
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 0x80;
    bytes.push(encodedByte);
  } while (x > 0);
  return Buffer.from(bytes);
}

/**
 * Decode MQTT remaining length from buffer starting at offset.
 * Returns `{ length, bytesRead }` or `null` if incomplete.
 */
export function decodeRemainingLength(buf, offset = 1) {
  let multiplier = 1;
  let value = 0;
  let idx = offset;
  while (idx < buf.length) {
    const encodedByte = buf[idx++];
    value += (encodedByte & 0x7f) * multiplier;
    if ((encodedByte & 0x80) === 0) {
      return { length: value, bytesRead: idx - offset };
    }
    multiplier *= 128;
    if (multiplier > 128 * 128 * 128) {
      throw new Error("Malformed MQTT remaining length");
    }
  }
  return null;
}

function encodeUtf8String(str) {
  const b = Buffer.from(String(str ?? ""), "utf8");
  const out = Buffer.allocUnsafe(2 + b.length);
  out.writeUInt16BE(b.length, 0);
  b.copy(out, 2);
  return out;
}

export function buildConnectPacket({ clientId = "unbound-heat", username = "", password = "", keepaliveSec = 60 } = {}) {
  const protoName = encodeUtf8String("MQTT");
  const protoLevel = Buffer.from([0x04]); // MQTT 3.1.1
  let flags = 0x02; // Clean session
  const payloadParts = [encodeUtf8String(clientId)];
  if (username) {
    flags |= 0x80;
    payloadParts.push(encodeUtf8String(username));
    if (password) {
      flags |= 0x40;
      payloadParts.push(encodeUtf8String(password));
    }
  }
  const keepalive = Buffer.allocUnsafe(2);
  keepalive.writeUInt16BE(Math.max(10, Math.min(600, Math.round(keepaliveSec))), 0);
  const body = Buffer.concat([protoName, protoLevel, Buffer.from([flags]), keepalive, ...payloadParts]);
  return Buffer.concat([Buffer.from([0x10]), encodeRemainingLength(body.length), body]);
}

export function buildSubscribePacket(packetId, topics = []) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  for (const t of topics) {
    parts.push(encodeUtf8String(t), Buffer.from([0x00])); // QoS 0
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(body.length), body]);
}

export function buildPublishPacket(topic, payload, { qos = 0, retain = false, packetId = 1 } = {}) {
  const flags = ((qos & 0x03) << 1) | (retain ? 0x01 : 0x00);
  const headerByte = 0x30 | flags;
  const topicBuf = encodeUtf8String(topic);
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ""), "utf8");
  const parts = [topicBuf];
  if (qos > 0) {
    const pid = Buffer.allocUnsafe(2);
    pid.writeUInt16BE(packetId & 0xffff, 0);
    parts.push(pid);
  }
  parts.push(payloadBuf);
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([headerByte]), encodeRemainingLength(body.length), body]);
}

export function buildPubackPacket(packetId) {
  const buf = Buffer.allocUnsafe(4);
  buf[0] = 0x40;
  buf[1] = 0x02;
  buf.writeUInt16BE(packetId & 0xffff, 2);
  return buf;
}

export function parseMqttPacket(buf) {
  if (!buf || buf.length < 2) return null;
  const header = buf[0];
  const type = header >> 4;
  const flags = header & 0x0f;
  const rem = decodeRemainingLength(buf, 1);
  if (!rem) return null;
  const totalLen = 1 + rem.bytesRead + rem.length;
  if (buf.length < totalLen) return null;
  const body = buf.subarray(1 + rem.bytesRead, totalLen);
  const packet = { type, flags, totalLen, body };

  if (type === 2 && body.length >= 2) {
    // CONNACK
    packet.sessionPresent = Boolean(body[0] & 0x01);
    packet.returnCode = body[1];
  } else if (type === 3 && body.length >= 2) {
    // PUBLISH
    const qos = (flags >> 1) & 0x03;
    const topicLen = body.readUInt16BE(0);
    let pos = 2 + topicLen;
    if (pos <= body.length) {
      packet.topic = body.subarray(2, pos).toString("utf8");
      packet.qos = qos;
      if (qos > 0 && pos + 2 <= body.length) {
        packet.packetId = body.readUInt16BE(pos);
        pos += 2;
      }
      packet.payload = body.subarray(pos);
      packet.payloadStr = packet.payload.toString("utf8");
    }
  } else if (type === 9 && body.length >= 2) {
    packet.packetId = body.readUInt16BE(0);
  }
  return packet;
}

/**
 * Pure-JS MQTT 3.1.1 client with automatic reconnect & keepalive ping.
 */
export class MqttClient extends EventEmitter {
  constructor({
    host = "127.0.0.1",
    port = 1883,
    tlsEnabled = false,
    username = "",
    password = "",
    clientId = `unbound-heat-${Math.floor(Math.random() * 1e6)}`,
    keepaliveSec = 45,
    allowRemote = false,
  } = {}) {
    super();
    this.host = String(host || "127.0.0.1").trim();
    this.port = Number(port) || (tlsEnabled ? 8883 : 1883);
    this.tlsEnabled = Boolean(tlsEnabled);
    this.username = String(username || "");
    this.password = String(password || "");
    this.clientId = String(clientId);
    this.keepaliveSec = Math.max(15, Number(keepaliveSec) || 45);
    this.allowRemote = Boolean(allowRemote);

    this.socket = null;
    this.connected = false;
    this.stopped = true;
    this.rxBuf = Buffer.alloc(0);
    this.nextPacketId = 1;
    this.subscriptions = new Set();
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.lastMessageAt = null;
  }

  _allocPacketId() {
    this.nextPacketId = (this.nextPacketId % 65535) + 1;
    return this.nextPacketId;
  }

  connect() {
    if (!this.allowRemote && !isLocalLanHost(this.host)) {
      this.lastError = `Blocked non-local MQTT host "${this.host}" (enable allowRemote to override)`;
      this.emit("error", new Error(this.lastError));
      return false;
    }
    this.stopped = false;
    this._openSocket();
    return true;
  }

  _openSocket() {
    if (this.stopped) return;
    this._cleanupSocket();
    this.rxBuf = Buffer.alloc(0);

    const onConnect = () => {
      const pkt = buildConnectPacket({
        clientId: this.clientId,
        username: this.username,
        password: this.password,
        keepaliveSec: this.keepaliveSec,
      });
      this.socket?.write(pkt);
    };

    const sock = this.tlsEnabled
      ? tls.connect({ host: this.host, port: this.port, servername: this.host }, onConnect)
      : net.createConnection({ host: this.host, port: this.port }, onConnect);
    this.socket = sock;

    sock.on("data", (chunk) => this._handleData(chunk));
    sock.on("error", (err) => {
      this.lastError = err.message;
      this.emit("error", err);
    });
    sock.on("close", () => {
      const wasConn = this.connected;
      this.connected = false;
      this._clearPing();
      if (wasConn) this.emit("disconnect");
      if (!this.stopped) this._scheduleReconnect();
    });
  }

  _handleData(chunk) {
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= 2) {
      let pkt;
      try {
        pkt = parseMqttPacket(this.rxBuf);
      } catch (err) {
        this.lastError = err.message;
        this.socket?.destroy();
        return;
      }
      if (!pkt) break;
      this.rxBuf = this.rxBuf.subarray(pkt.totalLen);
      this._dispatchPacket(pkt);
    }
  }

  _dispatchPacket(pkt) {
    if (pkt.type === 2) {
      // CONNACK
      if (pkt.returnCode === 0) {
        this.connected = true;
        this.reconnectAttempt = 0;
        this.lastError = null;
        this._startPing();
        if (this.subscriptions.size > 0) {
          this.socket?.write(buildSubscribePacket(this._allocPacketId(), [...this.subscriptions]));
        }
        this.emit("connect");
      } else {
        this.lastError = `MQTT CONNACK rejected (code ${pkt.returnCode})`;
        this.emit("error", new Error(this.lastError));
        this.socket?.destroy();
      }
    } else if (pkt.type === 3 && pkt.topic != null) {
      this.lastMessageAt = Date.now();
      if (pkt.qos === 1 && pkt.packetId != null) {
        this.socket?.write(buildPubackPacket(pkt.packetId));
      }
      this.emit("message", pkt.topic, pkt.payloadStr, pkt.payload);
    } else if (pkt.type === 13) {
      // PINGRESP
      this.emit("pingresp");
    }
  }

  subscribe(topic) {
    const t = String(topic || "").trim();
    if (!t) return false;
    this.subscriptions.add(t);
    if (this.connected && this.socket) {
      this.socket.write(buildSubscribePacket(this._allocPacketId(), [t]));
    }
    return true;
  }

  publish(topic, payload, opts = {}) {
    if (!this.connected || !this.socket) return false;
    const pkt = buildPublishPacket(topic, payload, { ...opts, packetId: this._allocPacketId() });
    this.socket.write(pkt);
    return true;
  }

  _startPing() {
    this._clearPing();
    this.pingTimer = setInterval(() => {
      if (this.connected && this.socket) {
        this.socket.write(Buffer.from([0xc0, 0x00])); // PINGREQ
      }
    }, Math.max(10000, this.keepaliveSec * 800));
    this.pingTimer.unref?.();
  }

  _clearPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.stopped) return;
    const delayMs = Math.min(30000, 1000 * Math.pow(2, Math.min(5, this.reconnectAttempt++)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._openSocket();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  _cleanupSocket() {
    this._clearPing();
    if (this.socket) {
      try { this.socket.removeAllListeners(); this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }

  disconnect() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connected && this.socket) {
      try { this.socket.write(Buffer.from([0xe0, 0x00])); } catch {} // DISCONNECT
    }
    this.connected = false;
    this._cleanupSocket();
  }

  getStatus() {
    return {
      host: this.host,
      port: this.port,
      tlsEnabled: this.tlsEnabled,
      connected: this.connected,
      subscriptions: [...this.subscriptions],
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
    };
  }
}
