import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";

function execAsync(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, stdout: stdout || "" });
    });
  });
}

// Gentle UDP nudge (triggers ARP resolution / wakes sleeping mobile Wi-Fi stacks briefly)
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
      timer = setTimeout(done, 1500);
      timer.unref?.();
      const buf = Buffer.from([0x00]);
      sock.send(buf, port, ip, done);
    } catch {
      done();
    }
  });
}

async function pingHost(ip, execFn = execAsync) {
  if (!ip || !net.isIPv4(ip)) return false;
  const res = await execFn("ping", ["-c", "1", "-W", "1", "--", ip], 2500);
  return res.ok;
}

async function readArpTable(execFn = execAsync) {
  const res = await execFn("ip", ["-4", "neigh", "show"], 3000);
  const entries = [];
  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Example: 192.168.1.50 dev wlan0 lladdr aa:bb:cc:dd:ee:ff REACHABLE
    const m = trimmed.match(/^(\d+\.\d+\.\d+\.\d+)\s+dev\s+(\S+)\s+lladdr\s+([0-9a-fA-F:]{17})\s+(\S+)/);
    if (m) {
      entries.push({
        ip: m[1],
        iface: m[2],
        mac: m[3].toLowerCase(),
        state: m[4],
      });
    }
  }
  return entries;
}

function unescapeAvahi(str) {
  // Avahi -p escapes spaces and special bytes as 3-digit decimal sequences (e.g. \032 -> space)
  return String(str || "").replace(/\\(\d{3})/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

async function scanMdnsNames(execFn = execAsync) {
  const res = await execFn("avahi-browse", ["-a", "-t", "-r", "-p"], 4500);
  const items = [];
  let current = null;
  for (const line of res.stdout.split("\n")) {
    // Parseable (-p) semicolon-delimited resolved record:
    // =;iface;IPv4;serviceName;type;domain;hostname;address;port;txt
    if (line.startsWith("=;") || line.startsWith("+;")) {
      const cols = line.split(";");
      if (cols.length >= 8) {
        const ip = /^\d+\.\d+\.\d+\.\d+$/.test(cols[7]) ? cols[7] : null;
        items.push({
          raw: line,
          serviceName: unescapeAvahi(cols[3]),
          hostname: cols[6] || null,
          ip,
          txt: cols.slice(9).join(";"),
        });
      }
      continue;
    }
    // Fallback for legacy multi-line output
    if (line.startsWith("+") || line.startsWith("=")) {
      if (current) items.push(current);
      const parts = line.split(/\s+/);
      current = {
        raw: line,
        serviceName: parts.slice(3, -2).join(" "),
        ip: null,
        hostname: null,
        txt: "",
      };
    } else if (current) {
      const hm = line.match(/hostname = \[([^\]]+)\]/);
      if (hm) current.hostname = hm[1];
      const am = line.match(/address = \[(\d+\.\d+\.\d+\.\d+)\]/);
      if (am) current.ip = am[1];
      const tm = line.match(/txt = \[(.*)\]/);
      if (tm) current.txt = tm[1];
    }
  }
  if (current) items.push(current);
  return items;
}

export function isMdnsMatchEligible({ match, dev, arp = [] }) {
  if (!match) return false;
  // If we know the device's MAC and ARP maps match.ip to a DIFFERENT MAC, reject cross-device match
  if (dev?.mac && match.ip) {
    const arpEntry = arp.find((a) => a.ip === match.ip);
    if (arpEntry && arpEntry.mac && arpEntry.mac.toLowerCase() !== dev.mac.toLowerCase()) {
      return false;
    }
  }
  return true;
}

export class PresenceService extends EventEmitter {
  constructor(getConfig, { execAsyncImpl = null, udpNudgeImpl = null } = {}) {
    super();
    this.getConfig = getConfig;
    this.execAsync = execAsyncImpl || execAsync;
    this.udpNudge = udpNudgeImpl || udpNudge;
    this.timer = null;
    this.stopped = false;
    this.scanning = false;
    this.scanPromise = null;
    this.mdnsCounter = 0;

    // Map<deviceId, { online, lastSeenAt, lastIp, lastMac, method }>
    this.deviceStatus = new Map();
    this.state = {
      isHome: true,
      effectiveState: "home", // "home" | "away"
      forced: null,
      anyoneSeenEver: false,
      lastAnyoneSeenAt: Date.now(),
      awaySinceAt: null,
      devices: [],
      lastScanAt: null,
    };
  }

  start() {
    this.stopped = false;
    this.poll();
    const scheduleNext = () => {
      if (this.stopped) return;
      const sec = Math.max(15, this.getConfig().presence?.pollIntervalSeconds || 45);
      this.timer = setTimeout(async () => {
        if (this.stopped) return;
        await this.poll();
        if (!this.stopped) scheduleNext();
      }, sec * 1000);
    };
    scheduleNext();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async poll() {
    if (this.scanning) return this.getState();
    this.scanning = true;
    try {
      const cfg = this.getConfig().presence;
      const devices = cfg.devices || [];
      const now = Date.now();

      // 1. Gently nudge + ping known configured AND last-seen IPs in parallel to refresh ARP
      const probeIps = new Set();
      for (const d of devices) {
        if (!d.enabled) continue;
        if (d.ip) probeIps.add(d.ip);
        const prev = this.deviceStatus.get(d.id);
        if (prev?.lastIp) probeIps.add(prev.lastIp);
      }
      await Promise.all(
        [...probeIps].map(async (ip) => {
          await this.udpNudge(ip, 5353);
          await this.udpNudge(ip, 62078);
          await pingHost(ip, this.execAsync);
        })
      );

      // 2. Read kernel ARP table
      const arp = await readArpTable(this.execAsync);

      // 3. Scan mDNS if any enabled device uses mdnsMatch
      const needsMdns = devices.some((d) => d.enabled && d.mdnsMatch);
      const mdns = needsMdns ? await scanMdnsNames(this.execAsync) : [];

      const activeStatuses = [];
      let anyOnlineNow = false;
      let anyWithinGrace = false;
      const graceMs = (cfg.awayGraceMinutes ?? 15) * 60 * 1000;

      for (const dev of devices) {
        const prev = this.deviceStatus.get(dev.id) || {
          online: false,
          lastSeenAt: null,
          lastIp: dev.ip || null,
          lastMac: dev.mac || null,
          method: null,
        };

        let seenNow = false;
        let method = null;
        let seenIp = prev.lastIp || dev.ip || null;
        let seenMac = prev.lastMac || dev.mac || null;

        if (dev.enabled) {
          // Match by MAC in ARP table (REACHABLE / DELAY, or STALE / PROBE verified by live ping)
          if (dev.mac) {
            const macLow = dev.mac.toLowerCase();
            const match = arp.find((a) => a.mac === macLow);
            if (match && ["REACHABLE", "DELAY"].includes(match.state)) {
              seenNow = true;
              method = `arp-mac (${match.state})`;
              seenIp = match.ip;
              seenMac = match.mac;
            } else if (match && ["STALE", "PROBE"].includes(match.state)) {
              if (await pingHost(match.ip, this.execAsync)) {
                seenNow = true;
                method = "arp-mac+ping";
                seenIp = match.ip;
                seenMac = match.mac;
              }
            }
          }

          // Match by IP in ARP or ping (only if ARP doesn't show a different device's MAC when dev.mac is set)
          if (!seenNow && dev.ip) {
            const match = arp.find((a) => a.ip === dev.ip);
            const macConflict = Boolean(dev.mac && match?.mac && match.mac !== dev.mac.toLowerCase());
            if (!macConflict) {
              if (match && ["REACHABLE", "DELAY"].includes(match.state)) {
                seenNow = true;
                method = `arp-ip (${match.state})`;
                seenIp = match.ip;
                seenMac = match.mac;
              } else if (await pingHost(dev.ip, this.execAsync)) {
                seenNow = true;
                method = "ping";
                seenIp = dev.ip;
              }
            }
          }

          // Match by mDNS service/hostname/txt substring ONLY when liveness-verified (avoids stale Avahi cache)
          if (!seenNow && dev.mdnsMatch) {
            const needle = dev.mdnsMatch.toLowerCase();
            const candidates = mdns.filter(
              (m) =>
                (m.serviceName && m.serviceName.toLowerCase().includes(needle)) ||
                (m.hostname && m.hostname.toLowerCase().includes(needle)) ||
                (m.txt && m.txt.toLowerCase().includes(needle))
            );
            for (const match of candidates) {
              if (!isMdnsMatchEligible({ match, dev, arp })) continue;
              if (!match.ip) continue;
              const arpEntry = arp.find((a) => a.ip === match.ip);
              const arpLive = Boolean(arpEntry && ["REACHABLE", "DELAY"].includes(arpEntry.state));
              const pingLive = arpLive || (await pingHost(match.ip, this.execAsync));
              if (pingLive) {
                seenNow = true;
                method = arpLive ? "mdns+arp" : "mdns+ping";
                seenIp = match.ip;
                if (arpEntry?.mac) seenMac = arpEntry.mac;
                break;
              }
            }
          }
        }

        const lastSeenAt = seenNow ? now : prev.lastSeenAt;
        const withinGrace = Boolean(lastSeenAt && now - lastSeenAt < graceMs);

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
          method: seenNow ? method : prev.method,
        };
        this.deviceStatus.set(dev.id, nextStatus);
        activeStatuses.push(nextStatus);

        if (dev.enabled) {
          if (seenNow) anyOnlineNow = true;
          if (seenNow || withinGrace) anyWithinGrace = true;
        }
      }

      const enabledConfigured = devices.filter(
        (d) => d.enabled && (d.ip || d.mac || d.mdnsMatch)
      );

      if (anyOnlineNow) {
        this.state.anyoneSeenEver = true;
        this.state.lastAnyoneSeenAt = now;
      }

      let computedHome = true;
      if (!cfg.enabled || enabledConfigured.length === 0) {
        computedHome = true;
      } else if (anyOnlineNow || anyWithinGrace) {
        computedHome = true;
      } else if (!this.state.anyoneSeenEver) {
        // Safety on cold boot: stay Home during initial grace window before declaring Away
        computedHome = now - this.state.lastAnyoneSeenAt < graceMs;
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
        anyoneSeenEver: this.state.anyoneSeenEver,
        lastAnyoneSeenAt: this.state.lastAnyoneSeenAt,
        awaySinceAt: effectiveHome ? null : (this.state.awaySinceAt || now),
        devices: activeStatuses,
        lastScanAt: now,
      };

      if (prevEffective !== effectiveHome) {
        this.emit("changed", this.getState());
      } else {
        this.emit("update", this.getState());
      }
    } finally {
      this.scanning = false;
    }
    return this.getState();
  }

  // Live LAN scanner for the Settings UI device picker
  scanLanDevices() {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = (async () => {
      const [arp, mdns] = await Promise.all([readArpTable(this.execAsync), scanMdnsNames(this.execAsync)]);
      const byIp = new Map();

      for (const a of arp) {
        if (a.iface === "docker0" || a.iface === "tailscale0") continue;
        byIp.set(a.ip, {
          ip: a.ip,
          mac: a.mac,
          state: a.state,
          names: [],
        });
      }

      for (const m of mdns) {
        if (m.ip && byIp.has(m.ip)) {
          const entry = byIp.get(m.ip);
          const label = m.serviceName || m.hostname;
          if (label && !entry.names.includes(label)) entry.names.push(label);
        } else if (m.serviceName && /galaxy|iphone|pixel|phone|android|samsung|oneplus/i.test(m.serviceName + " " + m.txt)) {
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
