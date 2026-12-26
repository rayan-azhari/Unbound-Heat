/**
 * Unbound Heat: Zero-Dependency LAN Presence Service
 *
 * Uses pure-JS multicast DNS-SD (UDP 224.0.0.251:5353), non-blocking TCP/62078
 * iOS lockdownd wake probes, kernel /proc/net/arp + ip -4/-6 neigh tables,
 * optional ping fallback, Overnight Sleep Lock, iOS 18 rotating-MAC tolerance,
 * and Enter/Exit geofence events — zero avahi-browse or D-Bus dependency.
 */
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import dgram from "node:dgram";
import net from "node:net";

const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;
const PRESENCE_DB_KEY = "presence_state";
const VIRTUAL_IFACE_RE = /^(docker\d*|br-|veth|virbr|tailscale\d*|wg\d*|zt|lo|hassio|cni)/i;
const VALID_NUD_STATES = new Set(["REACHABLE", "DELAY", "STALE", "PROBE", "PERMANENT", "FAILED", "INCOMPLETE", "NOARP"]);
const MDNS_SERVICE_QUERIES = [
  "_airplay._tcp.local",
  "_companion-link._tcp.local",
  "_raop._tcp.local",
  "_apple-mobdev2._tcp.local",
  "_googlecast._tcp.local",
  "_services._dns-sd._udp.local",
];

function execAsync(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout || "",
        stderr: stderr || "",
        code: err?.code || null,
        message: err?.message || "",
      });
    });
  });
}

// --- Pure-JS RFC 6762 / RFC 1035 Multicast DNS-SD Encoder & Decoder ---

function encodeDnsName(name) {
  const labels = String(name || "").replace(/\.$/, "").split(".").filter(Boolean);
  const parts = [];
  for (const label of labels) {
    const buf = Buffer.from(label, "utf8");
    if (buf.length === 0 || buf.length > 63) continue;
    parts.push(Buffer.from([buf.length]), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

export function encodeDnsQuery(names = MDNS_SERVICE_QUERIES, qtype = 12 /* PTR */) {
  const list = Array.isArray(names) ? names.filter(Boolean) : [names].filter(Boolean);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // Transaction ID = 0 for mDNS
  header.writeUInt16BE(0, 2); // Standard query
  header.writeUInt16BE(list.length, 4); // QDCOUNT
  const chunks = [header];
  for (const qname of list) {
    chunks.push(encodeDnsName(qname));
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(qtype, 0);
    tail.writeUInt16BE(0x0001, 2); // Class IN (QM)
    chunks.push(tail);
  }
  return Buffer.concat(chunks);
}

function decodeDnsName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let jumped = false;
  let endOffset = startOffset;
  let hops = 0;

  while (offset < buf.length && hops < 16) {
    const len = buf[offset];
    if (len === 0) {
      if (!jumped) endOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) break;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (!jumped) endOffset = offset + 2;
      jumped = true;
      offset = ptr;
      hops++;
      continue;
    }
    if (offset + 1 + len > buf.length) break;
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString("utf8"));
    offset += 1 + len;
    if (!jumped) endOffset = offset;
  }
  return { name: labels.join("."), nextOffset: endOffset };
}

export function parseMdnsPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return [];
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  const totalRr = anCount + nsCount + arCount;
  if (totalRr <= 0 || totalRr > 256) return [];

  let offset = 12;
  for (let i = 0; i < qdCount && offset < buf.length; i++) {
    const q = decodeDnsName(buf, offset);
    offset = q.nextOffset + 4;
  }

  const ptrInstances = []; // { instanceName, serviceType }
  const srvTargets = new Map(); // instanceName.lower -> { hostname, port, instanceName }
  const txtRecords = new Map(); // instanceName.lower -> string
  const hostIps = new Map(); // hostname.lower -> { ipv4[], ipv6[], hostname }

  for (let i = 0; i < totalRr && offset + 10 <= buf.length; i++) {
    const rrName = decodeDnsName(buf, offset);
    offset = rrName.nextOffset;
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    const ttl = buf.readUInt32BE(offset + 4);
    const rdLen = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdLen > buf.length) break;
    const rdataStart = offset;
    offset += rdLen;
    if (ttl === 0) continue; // Goodbye packet

    if (type === 1 && rdLen === 4) {
      // A record (IPv4)
      const ip = `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`;
      const key = rrName.name.toLowerCase();
      if (!hostIps.has(key)) hostIps.set(key, { ipv4: [], ipv6: [], hostname: rrName.name });
      if (!hostIps.get(key).ipv4.includes(ip)) hostIps.get(key).ipv4.push(ip);
    } else if (type === 28 && rdLen === 16) {
      // AAAA record (IPv6)
      const groups = [];
      for (let g = 0; g < 16; g += 2) {
        groups.push(buf.readUInt16BE(rdataStart + g).toString(16));
      }
      const ip6 = groups.join(":");
      const key = rrName.name.toLowerCase();
      if (!hostIps.has(key)) hostIps.set(key, { ipv4: [], ipv6: [], hostname: rrName.name });
      if (!hostIps.get(key).ipv6.includes(ip6)) hostIps.get(key).ipv6.push(ip6);
    } else if (type === 12) {
      // PTR record
      const target = decodeDnsName(buf, rdataStart).name;
      if (target) ptrInstances.push({ instanceName: target, serviceType: rrName.name });
    } else if (type === 33 && rdLen >= 6) {
      // SRV record
      const port = buf.readUInt16BE(rdataStart + 4);
      const target = decodeDnsName(buf, rdataStart + 6).name;
      if (target) {
        srvTargets.set(rrName.name.toLowerCase(), {
          instanceName: rrName.name,
          hostname: target,
          port,
        });
      }
    } else if (type === 16) {
      // TXT record
      const pairs = [];
      let p = rdataStart;
      const end = rdataStart + rdLen;
      while (p < end) {
        const slen = buf[p++];
        if (slen === 0 || p + slen > end) break;
        pairs.push(buf.subarray(p, p + slen).toString("utf8"));
        p += slen;
      }
      if (pairs.length) txtRecords.set(rrName.name.toLowerCase(), pairs.join("; "));
    }
  }

  const items = [];
  const seenKeys = new Set();

  const extractFriendlyServiceName = (instanceName) => {
    const first = String(instanceName || "").split(".")[0] || "";
    return first.trim();
  };

  for (const [instKey, srv] of srvTargets.entries()) {
    const hostInfo = hostIps.get(srv.hostname.toLowerCase());
    const serviceName = extractFriendlyServiceName(srv.instanceName);
    const ip = hostInfo?.ipv4?.[0] || null;
    const ipv6 = hostInfo?.ipv6?.[0] || null;
    const dedupe = `${serviceName}|${srv.hostname}|${ip || ipv6 || ""}`.toLowerCase();
    if (seenKeys.has(dedupe)) continue;
    seenKeys.add(dedupe);
    items.push({
      raw: srv.instanceName,
      serviceName,
      hostname: srv.hostname,
      ip,
      ipv6,
      txt: txtRecords.get(instKey) || "",
    });
  }

  for (const ptr of ptrInstances) {
    const instKey = ptr.instanceName.toLowerCase();
    if (srvTargets.has(instKey)) continue;
    const serviceName = extractFriendlyServiceName(ptr.instanceName);
    if (!serviceName || serviceName.startsWith("_")) continue;
    const dedupe = `${serviceName}||`.toLowerCase();
    if (seenKeys.has(dedupe)) continue;
    seenKeys.add(dedupe);
    items.push({
      raw: ptr.instanceName,
      serviceName,
      hostname: null,
      ip: null,
      ipv6: null,
      txt: txtRecords.get(instKey) || "",
    });
  }

  for (const [, hostInfo] of hostIps.entries()) {
    const baseName = hostInfo.hostname.replace(/\.local$/i, "");
    const ip = hostInfo.ipv4[0] || null;
    const ipv6 = hostInfo.ipv6[0] || null;
    const dedupe = `${baseName}|${hostInfo.hostname}|${ip || ipv6 || ""}`.toLowerCase();
    if (seenKeys.has(dedupe)) continue;
    seenKeys.add(dedupe);
    items.push({
      raw: hostInfo.hostname,
      serviceName: baseName,
      hostname: hostInfo.hostname,
      ip,
      ipv6,
      txt: "",
    });
  }

  return items;
}

// Gentle UDP nudge (retained for unit-test compatibility; sends valid minimal mDNS query on port 5353)
function udpNudge(ip, port = 5353) {
  if (!ip || !net.isIPv4(ip)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let timer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock?.close(); } catch {}
      resolve();
    };
    try {
      sock = dgram.createSocket("udp4");
      sock.on("error", done);
      timer = setTimeout(done, 1200);
      timer.unref?.();
      const buf = port === 5353 ? encodeDnsQuery(["_companion-link._tcp.local"], 12) : Buffer.from([0x00]);
      sock.send(buf, port, ip, done);
    } catch {
      done();
    }
  });
}

// Non-blocking TCP SYN connect probe (port 62078 wakes iOS lockdownd and refreshes kernel ARP/NDP without NET_RAW)
export function tcpWakeProbe(ip, port = 62078, timeoutMs = 500) {
  const ipStr = String(ip || "").trim();
  const family = net.isIP(ipStr);
  if (!family) return Promise.resolve({ alive: false, code: "INVALID_IP" });
  // Unscoped IPv6 link-local addresses (fe80:: without %iface) always fail with EINVAL
  if (family === 6 && ipStr.toLowerCase().startsWith("fe80:") && !ipStr.includes("%")) {
    return Promise.resolve({ alive: false, code: "UNSCOPED_LINK_LOCAL" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let timer = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock?.destroy(); } catch {}
      resolve(result);
    };
    try {
      sock = net.createConnection({ host: ip, port, family });
      timer = setTimeout(() => done({ alive: false, code: "TIMEOUT" }), timeoutMs);
      timer.unref?.();
      sock.on("connect", () => done({ alive: true, code: "CONNECTED" }));
      sock.on("error", (err) => {
        // ECONNREFUSED / ECONNRESET means the host actively replied with TCP RST -> host IS live on the LAN!
        if (err?.code === "ECONNREFUSED" || err?.code === "ECONNRESET") {
          done({ alive: true, code: err.code });
        } else {
          done({ alive: false, code: err?.code || "ERROR" });
        }
      });
    } catch {
      done({ alive: false, code: "ERROR" });
    }
  });
}

async function pingHost(ip, execFn = execAsync) {
  if (!ip || !net.isIPv4(ip)) return { ok: false, eperm: false };
  const res = await execFn("ping", ["-c", "1", "-W", "1", "--", ip], 2500);
  const eperm = !res.ok && /operation not permitted|permission denied|eperm/i.test(`${res.stderr || ""} ${res.message || ""}`);
  return { ok: Boolean(res.ok), eperm };
}

function parseIpNeighLines(stdout, family = 4) {
  const entries = [];
  for (const line of String(stdout || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Handles optional flags like "router", "offload", "extern_learn" before/after NUD state
    // Example: 192.168.1.50 dev wlan0 lladdr aa:bb:cc:dd:ee:ff router REACHABLE
    // Example: fe80::1 dev wlan0 lladdr aa:bb:cc:dd:ee:ff STALE
    const m = trimmed.match(/^([0-9a-fA-F.:]+)\s+dev\s+(\S+)\s+lladdr\s+([0-9a-fA-F:]{17})\s+(.+)$/);
    if (!m) continue;
    const ip = m[1];
    if (family === 4 && !net.isIPv4(ip)) continue;
    if (family === 6 && !net.isIPv6(ip)) continue;
    const tokens = m[4].trim().split(/\s+/);
    let state = tokens[tokens.length - 1] || "STALE";
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (VALID_NUD_STATES.has(tokens[i])) {
        state = tokens[i];
        break;
      }
    }
    entries.push({
      ip,
      iface: m[2],
      mac: m[3].toLowerCase(),
      state,
      family,
    });
  }
  return entries;
}

async function readProcNetArp() {
  try {
    const raw = await fs.readFile("/proc/net/arp", "utf8");
    const entries = [];
    const lines = raw.split("\n").slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 6) continue;
      const [ip, _hwType, flags, mac, _mask, iface] = cols;
      if (!net.isIPv4(ip)) continue;
      const lowMac = String(mac || "").toLowerCase();
      if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(lowMac) || lowMac === "00:00:00:00:00:00") continue;
      // Linux ARP flags: 0x2 = ATF_COM (complete/resolved)
      const isComplete = (parseInt(flags, 16) & 0x2) !== 0;
      entries.push({
        ip,
        iface,
        mac: lowMac,
        state: isComplete ? "STALE" : "INCOMPLETE",
        family: 4,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

async function readArpTable(execFn = execAsync, { readProcArp = true } = {}) {
  const [res4, res6, procEntries] = await Promise.all([
    execFn("ip", ["-4", "neigh", "show"], 3000),
    execFn("ip", ["-6", "neigh", "show"], 3000),
    readProcArp ? readProcNetArp() : Promise.resolve([]),
  ]);

  const byKey = new Map();
  const stateRank = { REACHABLE: 5, DELAY: 4, PERMANENT: 4, PROBE: 3, STALE: 2, INCOMPLETE: 1, FAILED: 0 };

  const mergeEntry = (entry) => {
    const key = `${entry.ip}|${entry.mac}`;
    const existing = byKey.get(key);
    if (!existing || (stateRank[entry.state] ?? 0) > (stateRank[existing.state] ?? 0)) {
      byKey.set(key, entry);
    }
  };

  for (const e of procEntries) mergeEntry(e);
  for (const e of parseIpNeighLines(res4.stdout, 4)) mergeEntry(e);
  for (const e of parseIpNeighLines(res6.stdout, 6)) mergeEntry(e);

  return Array.from(byKey.values());
}

export function unescapeAvahi(str) {
  // Avahi -p escapes spaces & UTF-8 bytes as 3-digit decimal sequences (\032 -> space, \226\128\153 -> ’)
  const input = String(str || "");
  const bytes = [];
  let i = 0;
  while (i < input.length) {
    if (input[i] === "\\" && i + 3 < input.length && /^\d{3}$/.test(input.slice(i + 1, i + 4))) {
      const code = parseInt(input.slice(i + 1, i + 4), 10);
      if (code >= 0 && code <= 255) {
        bytes.push(code);
        i += 4;
        continue;
      }
    }
    const chBuf = Buffer.from(input[i], "utf8");
    for (const b of chBuf) bytes.push(b);
    i++;
  }
  return Buffer.from(bytes).toString("utf8");
}

async function scanAvahiFallback(execFn = execAsync) {
  const res = await execFn("avahi-browse", ["-a", "-t", "-r", "-p"], 4500);
  if (!res.ok && !res.stdout) return [];
  const items = [];
  let current = null;
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("=;") || line.startsWith("+;")) {
      const cols = line.split(";");
      if (cols.length >= 8) {
        const ip = net.isIPv4(cols[7]) ? cols[7] : null;
        items.push({
          raw: line,
          serviceName: unescapeAvahi(cols[3]),
          hostname: unescapeAvahi(cols[6] || "") || null,
          ip,
          txt: cols.slice(9).join(";"),
        });
      }
      continue;
    }
    if (line.startsWith("+") || line.startsWith("=")) {
      if (current) items.push(current);
      const parts = line.split(/\s+/);
      current = {
        raw: line,
        serviceName: unescapeAvahi(parts.slice(3, -2).join(" ")),
        ip: null,
        hostname: null,
        txt: "",
      };
    } else if (current) {
      const hm = line.match(/hostname = \[([^\]]+)\]/);
      if (hm) current.hostname = unescapeAvahi(hm[1]);
      const am = line.match(/address = \[(\d+\.\d+\.\d+\.\d+)\]/);
      if (am) current.ip = am[1];
      const tm = line.match(/txt = \[(.*)\]/);
      if (tm) current.txt = tm[1];
    }
  }
  if (current) items.push(current);
  return items;
}

// Pure-JS active multicast DNS-SD burst query (zero external binaries/daemons required)
function queryMulticastMdns(timeoutMs = 1400, extraHostnames = []) {
  return new Promise((resolve) => {
    const collected = new Map();
    let sock = null;
    let timer = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock?.close(); } catch {}
      resolve(Array.from(collected.values()));
    };

    try {
      sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sock.on("error", finish);
      sock.on("message", (msg, rinfo) => {
        const parsed = parseMdnsPacket(msg);
        for (const item of parsed) {
          if (!item.ip && rinfo?.address && net.isIPv4(rinfo.address)) {
            item.ip = rinfo.address;
          }
          const key = `${item.serviceName || ""}|${item.hostname || ""}|${item.ip || ""}`.toLowerCase();
          if (!collected.has(key) || (!collected.get(key).ip && item.ip)) {
            collected.set(key, item);
          }
        }
      });

      sock.bind(0, () => {
        try {
          sock.setMulticastTTL(255);
          sock.setMulticastLoopback(true);
        } catch {}
        const ptrQuery = encodeDnsQuery(MDNS_SERVICE_QUERIES, 12);
        sock.send(ptrQuery, MDNS_PORT, MDNS_ADDR, () => {});
        if (extraHostnames.length > 0) {
          const aNames = extraHostnames
            .map((h) => String(h || "").trim().replace(/[^a-zA-Z0-9.-]/g, ""))
            .filter((h) => h.length >= 2)
            .map((h) => (h.endsWith(".local") ? h : `${h}.local`));
          if (aNames.length > 0) {
            const aQuery = encodeDnsQuery(aNames.slice(0, 6), 1);
            sock.send(aQuery, MDNS_PORT, MDNS_ADDR, () => {});
          }
        }
        timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
      });
    } catch {
      finish();
    }
  });
}

function getLocalMinutesOfDay(timezone = "Europe/London", dateObj = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(dateObj);
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(dateObj);
  }
  const hour = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value || 0);
  return hour * 60 + minute;
}

function parseHhMmMinutes(str, fallback) {
  const m = String(str || "").match(/^(\d{2}):(\d{2})$/);
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinSleepLockWindow(cfg, timezone = "Europe/London", dateObj = new Date()) {
  if (cfg?.sleepLockEnabled === false) return false;
  const startMin = parseHhMmMinutes(cfg?.sleepLockStart || "23:00", 23 * 60);
  const endMin = parseHhMmMinutes(cfg?.sleepLockEnd || "07:00", 7 * 60);
  if (startMin === endMin) return false;
  const nowMin = getLocalMinutesOfDay(timezone, dateObj);
  return startMin > endMin
    ? (nowMin >= startMin || nowMin < endMin)
    : (nowMin >= startMin && nowMin < endMin);
}

export function isMdnsMatchEligible({ match, dev, arp = [], allDevices = [], strictMacBinding = true }) {
  if (!match) return false;
  const devMac = dev?.mac ? dev.mac.toLowerCase() : "";
  if (!match.ip) return true;

  const arpMatches = arp.filter((a) => a.ip === match.ip && a.mac);
  if (arpMatches.length === 0) return true;

  const otherConfiguredMacs = new Set(
    (Array.isArray(allDevices) ? allDevices : [])
      .filter((d) => d && d.id !== dev?.id && d.mac)
      .map((d) => d.mac.toLowerCase())
  );

  // Never cross-match an IP whose ARP MAC belongs to a DIFFERENT configured household device
  if (arpMatches.some((a) => otherConfiguredMacs.has(a.mac.toLowerCase()))) {
    return false;
  }

  if (devMac) {
    const exactMacMatch = arpMatches.some((a) => a.mac.toLowerCase() === devMac);
    if (!exactMacMatch) {
      if (strictMacBinding) return false;
      // iOS 18 rotating Private Wi-Fi MAC tolerance: require unambiguous serviceName/hostname match (len >= 3)
      const needle = String(dev?.mdnsMatch || "").trim().toLowerCase();
      if (needle.length < 3) return false;
      const inName = Boolean(
        (match.serviceName && match.serviceName.toLowerCase().includes(needle)) ||
        (match.hostname && match.hostname.toLowerCase().includes(needle))
      );
      if (!inName) return false;
    }
  }
  return true;
}

function pickBestArpEntry(entries) {
  if (!entries || entries.length === 0) return null;
  const rank = { REACHABLE: 5, DELAY: 4, PERMANENT: 4, PROBE: 3, STALE: 2, INCOMPLETE: 1, FAILED: 0 };
  let best = entries[0];
  for (const e of entries) {
    if ((rank[e.state] ?? 0) > (rank[best.state] ?? 0)) best = e;
  }
  return best;
}

export class PresenceService extends EventEmitter {
  constructor(
    getConfig,
    {
      execAsyncImpl = null,
      udpNudgeImpl = null,
      tcpProbeImpl = null,
      mdnsScanImpl = null,
      db = null,
    } = {}
  ) {
    super();
    this.getConfig = getConfig;
    this.db = db;
    this.hasCustomExec = Boolean(execAsyncImpl);
    this.hasCustomUdp = Boolean(udpNudgeImpl);
    this.execAsync = execAsyncImpl || execAsync;
    this.udpNudge = udpNudgeImpl || udpNudge;
    this.tcpProbe = tcpProbeImpl || (this.hasCustomUdp ? null : tcpWakeProbe);
    this.mdnsScanImpl = mdnsScanImpl || null;

    this.timer = null;
    this.mdnsSocket = null;
    this.stopped = false;
    this.scanning = false;
    this.pendingPoll = false;
    this.pollPromise = null;
    this.scanPromise = null;
    this.pingPermissionWarning = false;

    // Passive multicast mDNS cache: key -> { item, seenAt }
    this.mdnsCache = new Map();
    // Explicit geofence exit timestamp (bypasses Overnight Sleep Lock)
    this.explicitExitAt = null;
    this.lastPersistedAt = 0;

    // Map<deviceId, { online, lastSeenAt, lastIp, lastMac, method }>
    this.deviceStatus = new Map();
    this.state = {
      isHome: true,
      effectiveState: "home", // "home" | "away"
      forced: null,
      sleepLocked: false,
      anyoneSeenEver: false,
      lastAnyoneSeenAt: Date.now(),
      awaySinceAt: null,
      devices: [],
      lastScanAt: null,
    };

    this.loadPersistedState();
  }

  loadPersistedState() {
    try {
      const saved = this.db?.getRawEntry?.(PRESENCE_DB_KEY);
      if (!saved || typeof saved !== "object") return;
      if (typeof saved.isHome === "boolean") {
        this.state.isHome = saved.isHome;
        this.state.effectiveState = saved.isHome ? "home" : "away";
      }
      if (typeof saved.anyoneSeenEver === "boolean") {
        this.state.anyoneSeenEver = saved.anyoneSeenEver;
      }
      if (Number.isFinite(Number(saved.lastAnyoneSeenAt)) && Number(saved.lastAnyoneSeenAt) > 0) {
        this.state.lastAnyoneSeenAt = Number(saved.lastAnyoneSeenAt);
      }
      if (Number.isFinite(Number(saved.awaySinceAt)) && Number(saved.awaySinceAt) > 0) {
        this.state.awaySinceAt = Number(saved.awaySinceAt);
      }
      if (Number.isFinite(Number(saved.explicitExitAt)) && Number(saved.explicitExitAt) > 0) {
        this.explicitExitAt = Number(saved.explicitExitAt);
      }
      if (saved.devices && typeof saved.devices === "object" && !Array.isArray(saved.devices)) {
        let count = 0;
        for (const [id, d] of Object.entries(saved.devices)) {
          if (!id || count >= 32 || !d || typeof d !== "object" || Array.isArray(d)) continue;
          const lastSeenAt = Number.isFinite(Number(d.lastSeenAt)) && Number(d.lastSeenAt) > 0 ? Number(d.lastSeenAt) : null;
          const lastIp = typeof d.lastIp === "string" && d.lastIp ? d.lastIp.slice(0, 64) : null;
          const lastMac = typeof d.lastMac === "string" && d.lastMac ? d.lastMac.slice(0, 32) : null;
          const method = typeof d.method === "string" && d.method ? d.method.slice(0, 48) : null;
          this.deviceStatus.set(String(id), {
            id: String(id),
            online: false,
            lastSeenAt,
            lastIp,
            lastMac,
            method,
            macRotated: false,
          });
          count++;
        }
      }
    } catch {}
  }

  persistState(force = false) {
    try {
      if (typeof this.db?.saveRawEntry !== "function") return;
      const now = Date.now();
      if (!force && now - this.lastPersistedAt < 5 * 60 * 1000) return;
      this.lastPersistedAt = now;
      const devicesMap = {};
      let count = 0;
      for (const [id, st] of this.deviceStatus.entries()) {
        if (!id || count >= 32) break;
        devicesMap[String(id)] = {
          lastSeenAt: Number.isFinite(st?.lastSeenAt) ? st.lastSeenAt : null,
          lastIp: typeof st?.lastIp === "string" && st.lastIp ? st.lastIp.slice(0, 64) : null,
          lastMac: typeof st?.lastMac === "string" && st.lastMac ? st.lastMac.slice(0, 32) : null,
          method: typeof st?.method === "string" && st.method ? st.method.slice(0, 48) : null,
        };
        count++;
      }
      this.db.saveRawEntry(PRESENCE_DB_KEY, {
        isHome: this.state.isHome,
        anyoneSeenEver: this.state.anyoneSeenEver,
        lastAnyoneSeenAt: this.state.lastAnyoneSeenAt,
        awaySinceAt: this.state.awaySinceAt,
        explicitExitAt: this.explicitExitAt,
        devices: devicesMap,
      });
    } catch {}
  }

  startMdnsListener() {
    if (this.hasCustomExec || this.mdnsScanImpl || this.mdnsSocket) return;
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sock.on("error", () => {
        try { sock.close(); } catch {}
        if (this.mdnsSocket === sock) this.mdnsSocket = null;
      });
      sock.on("message", (msg, rinfo) => {
        const parsed = parseMdnsPacket(msg);
        const now = Date.now();
        for (const item of parsed) {
          if (!item.ip && rinfo?.address && net.isIPv4(rinfo.address)) {
            item.ip = rinfo.address;
          }
          const key = `${item.serviceName || ""}|${item.hostname || ""}|${item.ip || ""}`.toLowerCase();
          this.mdnsCache.set(key, { item, seenAt: now });
        }
        // Bound cache size
        if (this.mdnsCache.size > 300) {
          const cutoff = now - 10 * 60 * 1000;
          for (const [k, v] of this.mdnsCache.entries()) {
            if (v.seenAt < cutoff) this.mdnsCache.delete(k);
          }
        }
      });
      sock.bind(MDNS_PORT, () => {
        try {
          sock.addMembership(MDNS_ADDR);
          sock.setMulticastLoopback(true);
        } catch {}
      });
      sock.unref?.();
      this.mdnsSocket = sock;
    } catch {
      this.mdnsSocket = null;
    }
  }

  stopMdnsListener() {
    if (this.mdnsSocket) {
      try { this.mdnsSocket.close(); } catch {}
      this.mdnsSocket = null;
    }
  }

  start() {
    this.stopped = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.startMdnsListener();
    this.poll();
    const scheduleNext = () => {
      if (this.stopped) return;
      const sec = Math.max(15, this.getConfig().presence?.pollIntervalSeconds || 45);
      this.timer = setTimeout(async () => {
        if (this.stopped) return;
        await this.poll();
        if (!this.stopped) scheduleNext();
      }, sec * 1000);
      this.timer.unref?.();
    };
    scheduleNext();
  }

  stop() {
    this.stopped = true;
    this.persistState(true);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.stopMdnsListener();
  }

  recordGeofenceEvent({ action, person = "Household", now = Date.now() } = {}) {
    const act = String(action || "").toLowerCase();
    const prevEffective = this.state.isHome;
    if (act === "exit") {
      this.explicitExitAt = now;
      const cfg = this.getConfig().presence || {};
      const forced = cfg.forceState || null;
      const effectiveHome = forced === "home" ? true : false;
      this.state = {
        ...this.state,
        isHome: effectiveHome,
        effectiveState: effectiveHome ? "home" : "away",
        forced,
        sleepLocked: false,
        awaySinceAt: effectiveHome ? null : (this.state.awaySinceAt || now),
        lastScanAt: now,
      };
      this.persistState(true);
      if (prevEffective !== effectiveHome) {
        this.emit("changed", this.getState());
      } else {
        this.emit("update", this.getState());
      }
      return { ok: true, action: "exit", person, state: this.getState() };
    }

    if (act === "enter") {
      this.explicitExitAt = null;
      this.state.anyoneSeenEver = true;
      this.state.lastAnyoneSeenAt = now;
      const cfg = this.getConfig().presence || {};
      const forced = cfg.forceState || null;
      const effectiveHome = forced === "away" ? false : true;
      this.state = {
        ...this.state,
        isHome: effectiveHome,
        effectiveState: effectiveHome ? "home" : "away",
        forced,
        sleepLocked: false,
        awaySinceAt: effectiveHome ? null : (this.state.awaySinceAt || now),
        lastScanAt: now,
      };
      this.persistState(true);
      if (prevEffective !== effectiveHome) {
        this.emit("changed", this.getState());
      } else {
        this.emit("update", this.getState());
      }
      return { ok: true, action: "enter", person, state: this.getState() };
    }

    throw new Error("action must be 'enter' or 'exit'");
  }

  async collectMdnsEntries(extraHostnames = []) {
    if (this.mdnsScanImpl) {
      return await this.mdnsScanImpl();
    }
    if (this.hasCustomExec) {
      return await scanAvahiFallback(this.execAsync);
    }

    const now = Date.now();
    const cutoff = now - 10 * 60 * 1000;
    const merged = new Map();
    const add = (item) => {
      if (!item) return;
      const key = `${item.serviceName || ""}|${item.hostname || ""}|${item.ip || ""}`.toLowerCase();
      if (!merged.has(key) || (!merged.get(key).ip && item.ip)) {
        merged.set(key, item);
      }
    };

    for (const [k, v] of this.mdnsCache.entries()) {
      if (v.seenAt >= cutoff) add(v.item);
      else this.mdnsCache.delete(k);
    }

    const activeItems = await queryMulticastMdns(1200, extraHostnames);
    for (const item of activeItems) {
      add(item);
      const key = `${item.serviceName || ""}|${item.hostname || ""}|${item.ip || ""}`.toLowerCase();
      this.mdnsCache.set(key, { item, seenAt: now });
    }

    // Optional avahi-browse fallback ONLY if pure-JS multicast returned nothing
    if (merged.size === 0) {
      const avahi = await scanAvahiFallback(this.execAsync);
      for (const item of avahi) add(item);
    }

    return Array.from(merged.values());
  }

  async _pingWithDiag(ip) {
    const res = await pingHost(ip, this.execAsync);
    if (res.eperm && !this.pingPermissionWarning) {
      this.pingPermissionWarning = true;
      this.db?.logEvent?.(
        "system",
        "Presence ping skipped (no CAP_NET_RAW)",
        "Using pure-JS mDNS, TCP/62078 wake probes, and kernel ARP/NDP instead."
      );
    }
    return res.ok;
  }

  async poll(nowOverride = null) {
    if (this.scanning) {
      this.pendingPoll = true;
      return this.pollPromise || this.getState();
    }
    this.scanning = true;
    const run = async () => {
      try {
        const cfgInitial = this.getConfig().presence || {};
        const devices = cfgInitial.devices || [];
        const now = nowOverride ?? Date.now();

        // 1. Gently wake known configured & last-seen IPs in parallel (TCP/62078 + mDNS + optional ping)
        const probeIps = new Set();
        for (const d of devices) {
          if (!d.enabled) continue;
          if (d.ip) probeIps.add(d.ip);
          const prev = this.deviceStatus.get(d.id);
          if (prev?.lastIp) probeIps.add(prev.lastIp);
        }

        const tcpAliveIps = new Set();
        if (probeIps.size > 0) {
          await Promise.all(
            [...probeIps].map(async (ip) => {
              if (this.tcpProbe) {
                const tcpRes = await this.tcpProbe(ip, 62078, 500);
                if (tcpRes?.alive) tcpAliveIps.add(ip);
              } else {
                await this.udpNudge(ip, 5353);
                await this.udpNudge(ip, 62078);
              }
              await this._pingWithDiag(ip);
            })
          );
          // Allow 350ms settle window for kernel ARP/NDP replies in real LAN mode
          if (!this.hasCustomExec && !this.hasCustomUdp) {
            await new Promise((r) => {
              const t = setTimeout(r, 350);
              t.unref?.();
            });
          }
        }

        // 2. Read kernel ARP / IPv6 NDP tables
        const arp = await readArpTable(this.execAsync, { readProcArp: !this.hasCustomExec });

        // 3. Collect mDNS records if any enabled device uses mdnsMatch
        const mdnsNeedles = devices.filter((d) => d.enabled && d.mdnsMatch).map((d) => d.mdnsMatch);
        const mdns = mdnsNeedles.length > 0 ? await this.collectMdnsEntries(mdnsNeedles) : [];

        // Re-read latest config so concurrent forceState / settings edits are never lost
        const cfg = this.getConfig().presence || cfgInitial;
        const latestDevices = cfg.devices || devices;
        const strictMacBinding = Boolean(cfg.strictMacBinding);
        const graceMs = (cfg.awayGraceMinutes ?? 15) * 60 * 1000;

        const activeStatuses = [];
        let anyOnlineNow = false;
        let anyWithinGrace = false;
        let ipChanged = false;

        for (const dev of latestDevices) {
          const prev = this.deviceStatus.get(dev.id) || {
            online: false,
            lastSeenAt: null,
            lastIp: dev.ip || null,
            lastMac: dev.mac || null,
            method: null,
            macRotated: false,
          };

          let seenNow = false;
          let method = null;
          let seenIp = prev.lastIp || dev.ip || null;
          let seenMac = prev.lastMac || dev.mac || null;
          let macRotated = false;

          if (dev.enabled) {
            // 1. Match by MAC in ARP/NDP (preferring REACHABLE / DELAY over STALE)
            if (dev.mac) {
              const macLow = dev.mac.toLowerCase();
              const match = pickBestArpEntry(arp.filter((a) => a.mac === macLow));
              if (match && ["REACHABLE", "DELAY", "PERMANENT"].includes(match.state)) {
                seenNow = true;
                method = `arp-mac (${match.state})`;
                seenIp = match.ip;
                seenMac = match.mac;
              } else if (match && ["STALE", "PROBE"].includes(match.state)) {
                let tcpLive = tcpAliveIps.has(match.ip);
                if (!tcpLive && this.tcpProbe) {
                  const pr = await this.tcpProbe(match.ip, 62078, 500);
                  tcpLive = Boolean(pr?.alive);
                }
                if (tcpLive) {
                  seenNow = true;
                  method = "arp-mac+tcp";
                  seenIp = match.ip;
                  seenMac = match.mac;
                } else if (await this._pingWithDiag(match.ip)) {
                  seenNow = true;
                  method = "arp-mac+ping";
                  seenIp = match.ip;
                  seenMac = match.mac;
                }
              }
            }

            // 2. Match by configured IP in ARP, TCP/62078, or ping
            if (!seenNow && dev.ip) {
              const ipEntries = arp.filter((a) => a.ip === dev.ip);
              const match = pickBestArpEntry(ipEntries);
              const otherMacConflict = Boolean(
                match?.mac &&
                latestDevices.some((other) => other.id !== dev.id && other.mac && other.mac.toLowerCase() === match.mac)
              );
              const strictConflict = Boolean(strictMacBinding && dev.mac && match?.mac && match.mac !== dev.mac.toLowerCase());

              if (!otherMacConflict && !strictConflict) {
                const rotated = Boolean(dev.mac && match?.mac && match.mac !== dev.mac.toLowerCase());
                if (match && ["REACHABLE", "DELAY", "PERMANENT"].includes(match.state)) {
                  seenNow = true;
                  method = rotated ? `arp-ip (${match.state}, MAC rotated)` : `arp-ip (${match.state})`;
                  seenIp = match.ip;
                  seenMac = match.mac;
                  macRotated = rotated;
                } else if (tcpAliveIps.has(dev.ip)) {
                  seenNow = true;
                  method = rotated ? "tcp-62078 (MAC rotated)" : "tcp-62078";
                  seenIp = dev.ip;
                  if (match?.mac) seenMac = match.mac;
                  macRotated = rotated;
                } else if (await this._pingWithDiag(dev.ip)) {
                  seenNow = true;
                  method = rotated ? "ping (MAC rotated)" : "ping";
                  seenIp = dev.ip;
                  if (match?.mac) seenMac = match.mac;
                  macRotated = rotated;
                }
              }
            }

            // 3. Match by mDNS serviceName/hostname (min length 3, never raw TXT!) with liveness verification
            if (!seenNow && dev.mdnsMatch) {
              const needle = String(dev.mdnsMatch).trim().toLowerCase();
              if (needle.length >= 3) {
                const candidates = mdns.filter(
                  (m) =>
                    (m.serviceName && m.serviceName.toLowerCase().includes(needle)) ||
                    (m.hostname && m.hostname.toLowerCase().includes(needle))
                );
                for (const match of candidates) {
                  if (!isMdnsMatchEligible({ match, dev, arp, allDevices: latestDevices, strictMacBinding })) continue;
                  if (!match.ip) continue;
                  const arpEntry = pickBestArpEntry(arp.filter((a) => a.ip === match.ip));
                  const arpLive = Boolean(arpEntry && ["REACHABLE", "DELAY", "PERMANENT"].includes(arpEntry.state));
                  let tcpLive = tcpAliveIps.has(match.ip);
                  if (!arpLive && !tcpLive && this.tcpProbe) {
                    const pr = await this.tcpProbe(match.ip, 62078, 500);
                    tcpLive = Boolean(pr?.alive);
                  }
                  const pingLive = arpLive || tcpLive || (await this._pingWithDiag(match.ip));
                  if (pingLive) {
                    const rotated = Boolean(dev.mac && arpEntry?.mac && arpEntry.mac !== dev.mac.toLowerCase());
                    const base = arpLive ? "mdns+arp" : tcpLive ? "mdns+tcp" : "mdns+ping";
                    seenNow = true;
                    method = rotated ? `${base} (MAC rotated)` : base;
                    seenIp = match.ip;
                    if (arpEntry?.mac) seenMac = arpEntry.mac;
                    macRotated = rotated;
                    break;
                  }
                }
              }
            }
          }

          const lastSeenAt = seenNow ? now : prev.lastSeenAt;
          const withinGrace = Boolean(
            lastSeenAt &&
            now - lastSeenAt < graceMs &&
            (!this.explicitExitAt || lastSeenAt >= this.explicitExitAt)
          );
          if (seenIp && seenIp !== prev.lastIp) {
            ipChanged = true;
          }

          const nextStatus = {
            id: dev.id,
            name: dev.name,
            enabled: Boolean(dev.enabled),
            ip: dev.ip || "",
            mac: dev.mac || "",
            mdnsMatch: dev.mdnsMatch || "",
            online: seenNow,
            withinGrace,
            lastSeenAt,
            lastIp: seenIp,
            lastMac: seenMac,
            macRotated,
            method: seenNow ? method : prev.method,
          };
          this.deviceStatus.set(dev.id, nextStatus);
          activeStatuses.push(nextStatus);

          if (dev.enabled) {
            if (seenNow) anyOnlineNow = true;
            if (seenNow || withinGrace) anyWithinGrace = true;
          }
        }

        const enabledConfigured = latestDevices.filter(
          (d) => d.enabled && (d.ip || d.mac || d.mdnsMatch)
        );

        if (anyOnlineNow) {
          this.state.anyoneSeenEver = true;
          this.state.lastAnyoneSeenAt = now;
          this.explicitExitAt = null;
        }

        const tz = this.getConfig().location?.timezone || "Europe/London";
        const inSleepWindow = isWithinSleepLockWindow(cfg, tz, new Date(now));
        const explicitExitActive = Boolean(this.explicitExitAt && this.explicitExitAt > (this.state.lastAnyoneSeenAt || 0));

        let computedHome = true;
        let sleepLocked = false;
        if (!cfg.enabled || enabledConfigured.length === 0) {
          computedHome = true;
        } else if (anyOnlineNow || anyWithinGrace) {
          computedHome = true;
        } else if (this.state.isHome && inSleepWindow && !explicitExitActive) {
          // Overnight Sleep Lock: protect against 3 AM Wi-Fi deep-sleep false Auto-Away
          computedHome = true;
          sleepLocked = true;
        } else if (!explicitExitActive && this.state.lastAnyoneSeenAt && (now - this.state.lastAnyoneSeenAt < graceMs)) {
          // Safety across cold boot & daytime restarts: stay Home during awayGraceMinutes before declaring Away
          computedHome = true;
        } else {
          computedHome = false;
        }

        const forced = cfg.forceState || null;
        const effectiveHome = forced === "home" ? true : forced === "away" ? false : computedHome;
        const prevEffective = this.state.isHome;

        this.state = {
          isHome: effectiveHome,
          effectiveState: effectiveHome ? "home" : "away",
          forced,
          sleepLocked: forced ? false : sleepLocked,
          anyoneSeenEver: this.state.anyoneSeenEver,
          lastAnyoneSeenAt: this.state.lastAnyoneSeenAt,
          awaySinceAt: effectiveHome ? null : (this.state.awaySinceAt || now),
          devices: activeStatuses,
          lastScanAt: now,
        };

        this.persistState(prevEffective !== effectiveHome || ipChanged);

        if (prevEffective !== effectiveHome) {
          this.emit("changed", this.getState());
        } else {
          this.emit("update", this.getState());
        }
      } catch (err) {
        this.db?.logEvent?.("error", "Presence scan failed", err?.message || "Unknown error");
      } finally {
        this.scanning = false;
        this.pollPromise = null;
      }
      if (this.pendingPoll && !this.stopped) {
        this.pendingPoll = false;
        return this.poll();
      }
      return this.getState();
    };

    this.pollPromise = run();
    return this.pollPromise;
  }

  // Live LAN scanner for the Settings UI device picker
  scanLanDevices() {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = (async () => {
      const [arp, mdns] = await Promise.all([
        readArpTable(this.execAsync, { readProcArp: !this.hasCustomExec }),
        this.collectMdnsEntries(),
      ]);
      const byIp = new Map();

      for (const a of arp) {
        if (a.family === 6) continue;
        if (VIRTUAL_IFACE_RE.test(a.iface || "")) continue;
        if (a.state === "FAILED" || a.state === "INCOMPLETE") continue;
        const existing = byIp.get(a.ip);
        if (!existing || a.state === "REACHABLE") {
          byIp.set(a.ip, {
            ip: a.ip,
            mac: a.mac,
            state: a.state,
            names: existing?.names || [],
          });
        }
      }

      for (const m of mdns) {
        if (m.ip && byIp.has(m.ip)) {
          const entry = byIp.get(m.ip);
          const label = m.serviceName || m.hostname;
          if (label && !entry.names.includes(label)) entry.names.push(label);
        } else if (m.serviceName && /galaxy|iphone|pixel|phone|android|samsung|oneplus|ipad|macbook/i.test(`${m.serviceName} ${m.txt || ""}`)) {
          const key = m.ip || `mdns:${m.serviceName}`;
          if (!byIp.has(key)) {
            byIp.set(key, {
              ip: m.ip || "",
              mac: "",
              state: "mDNS",
              names: [m.serviceName],
            });
          }
        }
      }

      return Array.from(byIp.values()).sort((a, b) => (a.ip || "z").localeCompare(b.ip || "z"));
    })().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  getState() {
    return structuredClone(this.state);
  }
}
