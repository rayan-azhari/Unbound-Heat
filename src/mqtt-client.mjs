/**
 * Unbound Heat v3.0.0 (Pillars 3 & 4): Lean Zero-Dependency MQTT 3.1.1 Client
 *
 * Pure Node.js 22 implementation over `node:net` / `node:tls` (zero npm dependencies).
 * Supports CONNECT (username/password, keepalive, cleanSession), CONNACK, SUBSCRIBE,
 * SUBACK, PUBLISH (QoS 0 & 1), PUBACK, PINGREQ/PINGRESP, DISCONNECT, streaming TCP
 * packet framing, exponential backoff auto-reconnect, and RFC 1918/loopback local-only
 * host validation by default.
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";

const MAX_MQTT_PACKET_BYTES = 262144; // 256 KiB cap against broker OOM / quadratic concat DoS
const MAX_BRIDGE_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB default cap for local HTTP bridge responses
const MAX_BRIDGE_DISCOVERY_BYTES = 16 * 1024 * 1024; // 16 MiB ceiling for large HA /api/states discovery payloads

export function isLocalLanIp(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const fam = net.isIP(ip);
  if (fam === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    // Block 169.254.0.0/16 (link-local / cloud metadata) and all public ranges
    return false;
  }
  if (fam === 6) {
    if (ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      return isLocalLanIp(ip.slice(7));
    }
    const firstGroup = ip.split(":")[0] || "0";
    const firstNum = parseInt(firstGroup, 16);
    if (!Number.isFinite(firstNum)) return false;
    // ULA fc00::/7 (0xfc00..0xfdff) and link-local fe80::/10 (0xfe80..0xfebf)
    if ((firstNum & 0xfe00) === 0xfc00) return true;
    if ((firstNum & 0xffc0) === 0xfe80) return true;
    return false;
  }
  return false;
}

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
  if (net.isIP(host)) {
    return isLocalLanIp(host);
  }
  return false;
}

function makePinnedLookup(address, family) {
  return (_host, opts, cb) => {
    const callback = typeof opts === "function" ? opts : cb;
    if (opts && typeof opts === "object" && opts.all) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
}

/**
 * Shared DNS-pinned local host resolver for HTTP, MQTT TCP/TLS, and Home Assistant WebSocket bridges.
 * Verifies every returned A/AAAA record against `isLocalLanIp` when `allowRemote` is false.
 */
export async function resolvePinnedLocalHost(rawHost, {
  allowRemote = false,
  lookupImpl = dns.promises.lookup,
} = {}) {
  const hostname = String(rawHost || "").trim().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("Bridge host is empty");
  }
  if (!allowRemote && !isLocalLanHost(hostname)) {
    throw new Error(`Blocked non-local bridge host "${hostname}"`);
  }

  const ipFamily = net.isIP(hostname);
  if (ipFamily) {
    if (!allowRemote && !isLocalLanIp(hostname)) {
      throw new Error(`Blocked non-local bridge IP "${hostname}"`);
    }
    return {
      hostname,
      address: hostname,
      family: ipFamily,
      lookup: makePinnedLookup(hostname, ipFamily),
    };
  }

  const resolved = await lookupImpl(hostname, { all: true });
  const list = Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []);
  if (list.length === 0) throw new Error(`Failed to resolve bridge host "${hostname}"`);
  let chosen = null;
  for (const entry of list) {
    const addr = typeof entry === "string" ? entry : entry?.address;
    const fam = Number(entry?.family) || net.isIP(addr);
    if (!addr || (fam !== 4 && fam !== 6)) continue;
    if (!allowRemote && !isLocalLanIp(addr)) {
      throw new Error(`Blocked non-local resolved IP "${addr}" for bridge host "${hostname}"`);
    }
    if (!chosen) chosen = { address: addr, family: fam };
  }
  if (!chosen) throw new Error(`Failed to resolve bridge host "${hostname}"`);
  return {
    hostname,
    address: chosen.address,
    family: chosen.family,
    lookup: makePinnedLookup(chosen.address, chosen.family),
  };
}

/**
 * DNS-pinned local bridge HTTP(S) request helper with redirect rejection (no 3xx Authorization leaks)
 * and resolved-IP validation against `isLocalLanIp` when `allowRemote` is false.
 */
export async function pinnedLocalHttpRequest(rawUrl, {
  method = "GET",
  headers = {},
  body = null,
  timeoutMs = 5000,
  maxBytes = MAX_BRIDGE_RESPONSE_BYTES,
  allowRemote = false,
  lookupImpl = dns.promises.lookup,
} = {}) {
  const url = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Bridge URL must use http or https");
  }
  const effectiveMaxBytes = Math.max(
    65536,
    Math.min(MAX_BRIDGE_DISCOVERY_BYTES, Number(maxBytes) || MAX_BRIDGE_RESPONSE_BYTES)
  );
  const { hostname, lookup } = await resolvePinnedLocalHost(url.hostname, { allowRemote, lookupImpl });

  const isHttps = url.protocol === "https:";
  const mod = isHttps ? https : http;
  const payload = body != null ? Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8") : null;
  const reqHeaders = {
    Host: url.host,
    ...headers,
  };
  if (payload) reqHeaders["Content-Length"] = String(payload.length);

  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
        lookup,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          res.destroy();
          reject(new Error(`Bridge redirect blocked (HTTP ${status})`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > effectiveMaxBytes) {
            res.destroy(new Error("Bridge response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const textStr = buf.toString("utf8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => textStr,
            json: async () => JSON.parse(textStr),
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Bridge request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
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
  if (b.length > 65535) {
    throw new Error("MQTT UTF-8 string exceeds 65535 bytes");
  }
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

export function buildUnsubscribePacket(packetId, topics = []) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  for (const t of topics) {
    parts.push(encodeUtf8String(t));
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0xa2]), encodeRemainingLength(body.length), body]);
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
  if (rem.length > MAX_MQTT_PACKET_BYTES) {
    throw new Error(`MQTT packet remaining length ${rem.length} exceeds ${MAX_MQTT_PACKET_BYTES} byte limit`);
  }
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
    if (qos === 3) {
      throw new Error("Malformed MQTT PUBLISH with reserved QoS 3");
    }
    const topicLen = body.readUInt16BE(0);
    let pos = 2 + topicLen;
    if (pos > body.length) {
      throw new Error("Malformed MQTT PUBLISH truncated topic");
    }
    packet.topic = body.subarray(2, pos).toString("utf8");
    packet.qos = qos;
    if (qos > 0) {
      if (pos + 2 > body.length) {
        throw new Error("Malformed MQTT PUBLISH missing packetId");
      }
      packet.packetId = body.readUInt16BE(pos);
      pos += 2;
    }
    packet.payload = body.subarray(pos);
    packet.payloadStr = packet.payload.toString("utf8");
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
    lookupImpl = dns.promises.lookup,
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
    this.lookupImpl = lookupImpl;

    this.socket = null;
    this.connected = false;
    this.stopped = true;
    this._openGen = 0;
    this.rxBuf = Buffer.alloc(0);
    this.nextPacketId = 1;
    this.subscriptions = new Set();
    this.pingTimer = null;
    this.connackTimer = null;
    this.pingRespTimer = null;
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
    const openGen = ++this._openGen;

    const attachSocket = ({ hostname, lookup }) => {
      if (this.stopped || this._openGen !== openGen) return;
      const onConnect = () => {
        const pkt = buildConnectPacket({
          clientId: this.clientId,
          username: this.username,
          password: this.password,
          keepaliveSec: this.keepaliveSec,
        });
        this.socket?.write(pkt);
        this._clearConnackTimer();
        this.connackTimer = setTimeout(() => {
          if (!this.connected && this.socket) {
            this.lastError = "MQTT CONNACK timed out";
            this.socket.destroy();
          }
        }, 10000);
        this.connackTimer.unref?.();
      };

      const sock = this.tlsEnabled
        ? tls.connect({ host: hostname, port: this.port, ...(net.isIP(hostname) ? {} : { servername: hostname }), lookup }, onConnect)
        : net.createConnection({ host: hostname, port: this.port, lookup }, onConnect);
      this.socket = sock;

      sock.on("data", (chunk) => this._handleData(chunk));
      sock.on("error", (err) => {
        this.lastError = err.message;
        if (this.listenerCount("error") > 0) this.emit("error", err);
      });
      sock.on("close", () => {
        const wasConn = this.connected;
        this.connected = false;
        this._clearPing();
        this._clearConnackTimer();
        if (wasConn) this.emit("disconnect");
        if (!this.stopped) this._scheduleReconnect();
      });
    };

    const cleanHost = this.host.replace(/^\[|\]$/g, "");
    const ipFamily = net.isIP(cleanHost);
    if (ipFamily) {
      if (!this.allowRemote && !isLocalLanIp(cleanHost)) {
        const err = new Error(`Blocked non-local bridge IP "${cleanHost}"`);
        this.lastError = err.message;
        if (this.listenerCount("error") > 0) this.emit("error", err);
        return;
      }
      attachSocket({ hostname: cleanHost, lookup: makePinnedLookup(cleanHost, ipFamily) });
      return;
    }

    resolvePinnedLocalHost(cleanHost, { allowRemote: this.allowRemote, lookupImpl: this.lookupImpl }).then(
      (pinned) => attachSocket(pinned),
      (err) => {
        if (this.stopped || this._openGen !== openGen) return;
        this.lastError = err.message;
        if (this.listenerCount("error") > 0) this.emit("error", err);
        if (!this.stopped) this._scheduleReconnect();
      }
    );
  }

  _handleData(chunk) {
    if (this.rxBuf.length + chunk.length > MAX_MQTT_PACKET_BYTES + 16) {
      this.lastError = "MQTT receive buffer exceeded limit";
      this.rxBuf = Buffer.alloc(0);
      this.socket?.destroy();
      return;
    }
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= 2) {
      let pkt;
      try {
        pkt = parseMqttPacket(this.rxBuf);
      } catch (err) {
        this.lastError = err.message;
        this.rxBuf = Buffer.alloc(0);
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
      this._clearConnackTimer();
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
      if (this.pingRespTimer) {
        clearTimeout(this.pingRespTimer);
        this.pingRespTimer = null;
      }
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

  unsubscribe(topic) {
    const t = String(topic || "").trim();
    if (!t) return false;
    const existed = this.subscriptions.delete(t);
    if (existed && this.connected && this.socket) {
      this.socket.write(buildUnsubscribePacket(this._allocPacketId(), [t]));
    }
    return existed;
  }

  publish(topic, payload, opts = {}) {
    if (!this.connected || !this.socket) return false;
    const pkt = buildPublishPacket(topic, payload, { ...opts, packetId: this._allocPacketId() });
    this.socket.write(pkt);
    return true;
  }

  _clearConnackTimer() {
    if (this.connackTimer) {
      clearTimeout(this.connackTimer);
      this.connackTimer = null;
    }
  }

  _startPing() {
    this._clearPing();
    const intervalMs = Math.max(10000, this.keepaliveSec * 800);
    const respTimeoutMs = Math.max(5000, Math.round(this.keepaliveSec * 500));
    this.pingTimer = setInterval(() => {
      if (this.connected && this.socket) {
        this.socket.write(Buffer.from([0xc0, 0x00])); // PINGREQ
        if (!this.pingRespTimer) {
          this.pingRespTimer = setTimeout(() => {
            this.pingRespTimer = null;
            if (this.connected && this.socket) {
              this.lastError = "MQTT PINGRESP timed out";
              this.socket.destroy();
            }
          }, respTimeoutMs);
          this.pingRespTimer.unref?.();
        }
      }
    }, intervalMs);
    this.pingTimer.unref?.();
  }

  _clearPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pingRespTimer) {
      clearTimeout(this.pingRespTimer);
      this.pingRespTimer = null;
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
    this._clearConnackTimer();
    if (this.socket) {
      try { this.socket.removeAllListeners(); this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }

  disconnect() {
    this.stopped = true;
    this._openGen++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connected && this.socket) {
      const sock = this.socket;
      this.socket = null;
      this.connected = false;
      this._clearPing();
      this._clearConnackTimer();
      try {
        sock.removeAllListeners();
        sock.on("error", () => {});
        sock.end(Buffer.from([0xe0, 0x00])); // Flush pending PUBLISH + DISCONNECT cleanly before teardown
        setTimeout(() => { try { sock.destroy(); } catch {} }, 250).unref?.();
      } catch {
        try { sock.destroy(); } catch {}
      }
      return;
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
