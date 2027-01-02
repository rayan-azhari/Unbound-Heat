/**
 * Unbound Heat: Zero-dependency push notification dispatcher.
 * Supports ntfy.sh, Telegram Bot API, and Discord / generic JSON webhooks
 * with 128-bit IPv6/RFC-6890 SSRF protection, zero-TOCTOU DNS-pinned transport,
 * RFC 2047 UTF-8 titles, in-flight deduplication, exponential failure backoff,
 * and SQLite-persisted cooldowns.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { resolveLocale, formatCurrency, formatTemp, formatDeltaTemp } from "./units.mjs";

export function formatWeeklyDigestNotification({ energy7d, sum7d, fddReport = null, config = null } = {}) {
  const loc = resolveLocale(config || energy7d?.currency);
  const hrs = (Number(sum7d?.heatingMinutes || 0) / 60).toFixed(1);
  const slowFdd = (fddReport?.incidents || []).filter((i) => !i.immediatePush);
  const fddSuffix = slowFdd.length > 0 ? ` Maintenance note: ${slowFdd.map((i) => i.title).join("; ")}.` : "";
  const dhwPart = energy7d?.dhwKwh != null && Number(energy7d.dhwKwh) > 0
    ? ` + ${energy7d.dhwKwh} kWh hot water (${formatCurrency(Number(energy7d.dhwCost || 0), loc)})`
    : "";
  const isMeasured = energy7d?.consumptionSource === "boiler_bus";
  const estCostStr = formatCurrency(Number(energy7d?.estCost || 0), loc);
  const totalSavedStr = formatCurrency(Number(energy7d?.totalSavedGbp || 0), loc);
  const condSavedStr = formatCurrency(Number(energy7d?.condensingSavedGbp || 0), loc);
  const autoSavedStr = formatCurrency(Number(energy7d?.automationSavedGbp || 0), loc);
  return `Last 7 days: ${hrs}h heating (${isMeasured ? "" : "~"}${energy7d?.estKwh ?? 0} kWh, ${isMeasured ? "" : "est. "}${estCostStr})${dhwPart}. Estimated savings: ${totalSavedStr} (${condSavedStr} condensing + ${autoSavedStr} Away/Window). Comfort score: ${sum7d?.comfortScore ?? "--"}/100.${fddSuffix}`;
}

export function formatFrostGuardNotification({ roomName, temperatureC, frostMinC, targetC, config = null } = {}) {
  const loc = resolveLocale(config);
  return `${roomName || "Room"} dropped to ${formatTemp(temperatureC, loc)} (≤ ${formatTemp(frostMinC, loc)} floor). Heating enforced to ${formatTemp(targetC, loc)}.`;
}

export function formatBoilerFaultNotification({ effectiveTempC, targetC, elapsedMin, riseC, config = null } = {}) {
  const loc = resolveLocale(config);
  return `Calling for heat (${formatTemp(effectiveTempC, loc)} toward ${formatTemp(targetC, loc)}) for ${Math.round(Number(elapsedMin || 0))}m with only ${formatDeltaTemp(riseC, loc, { decimals: 2, signed: true })} change. Check boiler pressure, pilot, or power.`;
}

export function formatCondensationRiskNotification({ hygro, config = null } = {}) {
  const loc = resolveLocale(config);
  const idx = Number(hygro?.vttMouldIndex || 0).toFixed(2);
  return `VTT Mould Index ${idx} (cold wall ${formatTemp(hygro?.tSurfC, loc)}, ${hygro?.rhSurfPct ?? "--"}% surface RH, dew point ${formatTemp(hygro?.dewPointC, loc)}). ${hygro?.advice || ""}`.trim();
}

export function formatOpenWindowNotification({ dropC, rhTag = "", durationMin, pauseMin, config = null } = {}) {
  const loc = resolveLocale(config);
  return `Temperature dropped ${formatDeltaTemp(-Math.abs(Number(dropC || 0)), loc, { decimals: 2, signed: true })}${rhTag} in ${Math.max(1, Math.round(Number(durationMin || 1)))}m. Heating paused for ${Math.round(Number(pauseMin || 20))} minutes.`;
}

const COOLDOWN_DB_KEY = "notif_cooldowns";
const MAX_COOLDOWN_AGE_MS = 45 * 24 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MIN = [5, 15, 60];
const NATIVE_FETCH = globalThis.fetch;

function parseIpv4ToUint32(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function ipv4InCidr(ipNum, baseStr, prefixLen) {
  const base = parseIpv4ToUint32(baseStr);
  if (base == null) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (base & mask);
}

function uint32ToIpv4(num) {
  return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
}

function parseIpv6ToBigInt(rawIp) {
  let s = String(rawIp || "").trim().toLowerCase();
  if (!s) return null;
  // Reject zone IDs (%eth0) as link-local
  if (s.includes("%")) return null;

  // Handle dotted-quad IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const v4Part = s.slice(lastColon + 1);
    const v4Num = parseIpv4ToUint32(v4Part);
    if (v4Num == null) return null;
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = s.split("::");
  if (dblParts.length > 2) return null;

  const left = dblParts[0] ? dblParts[0].split(":") : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (dblParts.length === 1 && missing !== 0) return null;
  if (dblParts.length === 2 && missing < 1) return null;

  const groups = dblParts.length === 2
    ? [...left, ...Array(missing).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

function ipv6InCidr(ipBig, baseStr, prefixLen) {
  const base = parseIpv6ToBigInt(baseStr);
  if (base == null) return false;
  const shift = BigInt(128 - prefixLen);
  return (ipBig >> shift) === (base >> shift);
}

export function isBlockedIpAddress(rawIp, allowPrivate = false) {
  const ip = String(rawIp || "").trim().toLowerCase();
  if (!ip) return true;
  if (ip.includes("%")) return true; // Link-local zone ID

  const family = net.isIP(ip);
  if (family === 4) {
    const v4 = parseIpv4ToUint32(ip);
    if (v4 == null) return true;
    // RFC 6890 always-blocked special-purpose ranges
    if (
      ipv4InCidr(v4, "0.0.0.0", 8) ||       // Unspecified / "this network"
      ipv4InCidr(v4, "127.0.0.0", 8) ||     // Loopback
      ipv4InCidr(v4, "169.254.0.0", 16) ||  // Link-local / Cloud metadata
      ipv4InCidr(v4, "192.0.0.0", 24) ||    // IETF protocol assignments
      ipv4InCidr(v4, "192.0.2.0", 24) ||    // TEST-NET-1
      ipv4InCidr(v4, "198.51.100.0", 24) || // TEST-NET-2
      ipv4InCidr(v4, "203.0.113.0", 24) ||  // TEST-NET-3
      ipv4InCidr(v4, "224.0.0.0", 4) ||     // Multicast
      ipv4InCidr(v4, "240.0.0.0", 4)        // Reserved / broadcast
    ) {
      return true;
    }
    if (!allowPrivate) {
      if (
        ipv4InCidr(v4, "10.0.0.0", 8) ||      // RFC 1918
        ipv4InCidr(v4, "172.16.0.0", 12) ||   // RFC 1918
        ipv4InCidr(v4, "192.168.0.0", 16) ||  // RFC 1918
        ipv4InCidr(v4, "100.64.0.0", 10) ||   // CGNAT / Tailscale
        ipv4InCidr(v4, "198.18.0.0", 15)      // Benchmarking
      ) {
        return true;
      }
    }
    return false;
  }

  if (family === 6) {
    const v6 = parseIpv6ToBigInt(ip);
    if (v6 == null) return true;

    // Unspecified (::/128) and loopback (::1/128)
    if (v6 === 0n || v6 === 1n) return true;

    // IPv4-mapped (::ffff:0:0/96): evaluate embedded IPv4 address strictly
    if (ipv6InCidr(v6, "::ffff:0:0", 96)) {
      const embeddedV4 = uint32ToIpv4(Number(v6 & 0xffffffffn));
      return isBlockedIpAddress(embeddedV4, allowPrivate);
    }

    // IPv4-compatible deprecated (::/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96 & 64:ff9b:1::/48)
    if (
      ipv6InCidr(v6, "::", 96) ||
      ipv6InCidr(v6, "::ffff:0:0:0", 96) ||
      ipv6InCidr(v6, "64:ff9b::", 96) ||
      ipv6InCidr(v6, "64:ff9b:1::", 48)
    ) {
      return true;
    }

    // 6to4 (2002::/16), Teredo (2001::/32), Documentation (2001:db8::/32), Discard (100::/64)
    if (
      ipv6InCidr(v6, "2002::", 16) ||
      ipv6InCidr(v6, "2001::", 32) ||
      ipv6InCidr(v6, "2001:db8::", 32) ||
      ipv6InCidr(v6, "100::", 64)
    ) {
      return true;
    }

    // Link-local (fe80::/10) and Multicast (ff00::/8)
    if (ipv6InCidr(v6, "fe80::", 10) || ipv6InCidr(v6, "ff00::", 8)) {
      return true;
    }

    // Unique Local Addresses (fc00::/7) and deprecated site-local (fec0::/10)
    if (!allowPrivate && (ipv6InCidr(v6, "fc00::", 7) || ipv6InCidr(v6, "fec0::", 10))) {
      return true;
    }

    return false;
  }

  return true;
}

export async function assertAndResolveDestinationUrl(rawUrl, { lookupImpl = dns.promises.lookup, allowPrivate = false } = {}) {
  const trimmed = String(rawUrl || "").trim();
  const url = new URL(trimmed);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Invalid URL protocol");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) throw new Error("Invalid destination host");

  const literalFamily = net.isIP(hostname);
  if (literalFamily) {
    if (isBlockedIpAddress(hostname, allowPrivate)) {
      throw new Error("Blocked private/loopback webhook destination");
    }
    return { url, address: hostname, family: literalFamily };
  }

  const lowHost = hostname.toLowerCase();
  if (lowHost === "localhost" || lowHost.endsWith(".localhost") || lowHost.endsWith(".local")) {
    throw new Error("Blocked private/loopback webhook destination");
  }

  let results;
  try {
    results = await lookupImpl(hostname, { all: true });
  } catch {
    throw new Error("Failed to resolve webhook host");
  }
  const list = Array.isArray(results) ? results : [results];
  if (list.length === 0) {
    throw new Error("Failed to resolve webhook host");
  }

  let chosen = null;
  for (const entry of list) {
    const addr = typeof entry === "string" ? entry : entry?.address;
    if (isBlockedIpAddress(addr, allowPrivate)) {
      throw new Error("Blocked private/loopback webhook destination");
    }
    const fam = Number(entry?.family) || net.isIP(addr);
    if (!chosen && addr && (fam === 4 || fam === 6)) {
      chosen = { address: addr, family: fam };
    }
  }
  if (!chosen) {
    throw new Error("Failed to resolve webhook host");
  }
  return { url, address: chosen.address, family: chosen.family };
}

export async function assertSafeDestinationUrl(rawUrl, options = {}) {
  const { url } = await assertAndResolveDestinationUrl(rawUrl, options);
  return url;
}

// Zero-TOCTOU DNS-pinned HTTP(S) POST: connects directly to the already-validated IP with exact TLS SNI
export function pinnedPostRequest({ url, address, family, headers = {}, body = "", timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const mod = isHttps ? https : http;
    const payload = Buffer.from(String(body || ""), "utf8");
    const reqHeaders = {
      Host: url.host,
      Connection: "close",
      "Content-Length": String(payload.length),
      ...headers,
    };

    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        agent: false,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(isHttps ? { servername: url.hostname.replace(/^\[|\]$/g, "") } : {}),
        lookup: (_host, opts, cb) => {
          const callback = typeof opts === "function" ? opts : cb;
          if (opts && typeof opts === "object" && opts.all) {
            callback(null, [{ address, family }]);
          } else {
            callback(null, address, family);
          }
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        // Drain/discard response body to free sockets cleanly
        res.resume();
        if (status >= 300 && status < 400) {
          res.destroy();
          reject(new Error(`Redirect blocked (HTTP ${status})`));
          return;
        }
        resolve({ ok: status >= 200 && status < 300, status });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function encodeHeaderTitle(title) {
  const clean = String(title || "Unbound Heat").replace(/[\r\n]+/g, " ");
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function isTransientTransportError(err) {
  const code = String(err?.code || "").toUpperCase();
  if (["ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ECONNABORTED"].includes(code)) {
    return true;
  }
  const msg = String(err?.message || "").toLowerCase();
  return (
    msg.includes("socket disconnected before secure tls") ||
    msg.includes("socket hang up") ||
    msg.includes("request timed out") ||
    msg.includes("econnreset")
  );
}

export class NotificationService {
  constructor(getConfig, db, options = {}) {
    this.getConfig = getConfig;
    this.db = db;
    this.lookupImpl = options.lookupImpl || dns.promises.lookup;
    this.fetchImpl = options.fetchImpl || null;
    this.usePinnedTransport = options.usePinnedTransport ?? false;
    this.allowPrivate = options.allowPrivate ?? (process.env.ALLOW_PRIVATE_WEBHOOKS === "true");
    this.lastSentByKey = new Map();
    this.inFlightKeys = new Set();
    this.failureBackoff = new Map(); // key -> { count, nextRetryAt }
    this.loadCooldowns();
  }

  loadCooldowns() {
    try {
      const saved = this.db?.getRawEntry?.(COOLDOWN_DB_KEY);
      if (!saved || typeof saved !== "object") return;
      const cutoff = Date.now() - MAX_COOLDOWN_AGE_MS;
      for (const [k, ts] of Object.entries(saved)) {
        const n = Number(ts);
        if (Number.isFinite(n) && n >= cutoff) {
          this.lastSentByKey.set(k, n);
        }
      }
    } catch {}
  }

  persistCooldowns() {
    try {
      if (typeof this.db?.saveRawEntry !== "function") return;
      const cutoff = Date.now() - MAX_COOLDOWN_AGE_MS;
      const obj = {};
      for (const [k, ts] of this.lastSentByKey.entries()) {
        if (ts >= cutoff) obj[k] = ts;
      }
      this.db.saveRawEntry(COOLDOWN_DB_KEY, obj);
    } catch {}
  }

  hasAnyChannel(cfg) {
    const n = cfg || this.getConfig().notifications || {};
    return Boolean(
      (n.ntfy?.enabled && String(n.ntfy?.topicUrl || "").trim()) ||
      (n.telegram?.enabled && String(n.telegram?.botToken || "").trim() && String(n.telegram?.chatId || "").trim()) ||
      (n.webhook?.enabled && String(n.webhook?.url || "").trim())
    );
  }

  isEventEnabled(eventType) {
    const n = this.getConfig().notifications || {};
    if (!n.enabled) return false;
    if (eventType === "test") return true;
    return n.events?.[eventType] !== false;
  }

  async _dispatchPostOnce(resolved, { headers, body }) {
    const customFetch = this.usePinnedTransport
      ? null
      : (this.fetchImpl || (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : null));
    if (customFetch) {
      const res = await customFetch(resolved.url.toString(), {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      try { await res.body?.cancel?.(); } catch {}
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return;
    }

    const res = await pinnedPostRequest({
      url: resolved.url,
      address: resolved.address,
      family: resolved.family,
      headers,
      body,
      timeoutMs: 8000,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  async _dispatchPost(resolved, payload) {
    try {
      return await this._dispatchPostOnce(resolved, payload);
    } catch (err) {
      if (!isTransientTransportError(err)) throw err;
      await new Promise((r) => setTimeout(r, 250));
      return await this._dispatchPostOnce(resolved, payload);
    }
  }

  async notify({ eventType, title, message, severity = "info", dedupeKey = null, cooldownMinutes = 60, force = false }) {
    const cfg = this.getConfig().notifications || {};
    if (!force && !this.isEventEnabled(eventType)) {
      return { sent: false, skipped: "disabled" };
    }
    if (!this.hasAnyChannel(cfg)) {
      return { sent: false, skipped: "no_channels" };
    }

    const key = dedupeKey || eventType;
    const now = Date.now();
    const last = this.lastSentByKey.get(key) || 0;
    if (!force && cooldownMinutes > 0 && now - last < cooldownMinutes * 60 * 1000) {
      return { sent: false, skipped: "cooldown" };
    }

    const failState = this.failureBackoff.get(key);
    if (!force && failState && now < failState.nextRetryAt) {
      return { sent: false, skipped: "backoff" };
    }

    if (!force && this.inFlightKeys.has(key)) {
      return { sent: false, skipped: "in_flight" };
    }

    this.inFlightKeys.add(key);
    try {
      const tasks = [];
      if (cfg.ntfy?.enabled && String(cfg.ntfy?.topicUrl || "").trim()) {
        tasks.push(this.sendNtfy(cfg.ntfy, { title, message, severity }));
      }
      if (cfg.telegram?.enabled && String(cfg.telegram?.botToken || "").trim() && String(cfg.telegram?.chatId || "").trim()) {
        tasks.push(this.sendTelegram(cfg.telegram, { title, message, severity }));
      }
      if (cfg.webhook?.enabled && String(cfg.webhook?.url || "").trim()) {
        tasks.push(this.sendWebhook(cfg.webhook, { eventType, title, message, severity }));
      }

      const settled = await Promise.allSettled(tasks);
      const results = settled.map((s) =>
        s.status === "fulfilled" ? s.value : { channel: "unknown", ok: false, error: s.reason?.message || "Delivery error" }
      );

      const anyOk = results.some((r) => r.ok);
      if (anyOk) {
        this.failureBackoff.delete(key);
        this.lastSentByKey.set(key, now);
        this.persistCooldowns();
        try {
          this.db?.logEvent?.("notify", `Alert sent: ${title}`, results.map((r) => `${r.channel}:${r.ok ? "ok" : r.error}`).join(", "));
        } catch {}
      } else if (results.length > 0) {
        const nextCount = Math.min(FAILURE_BACKOFF_MIN.length, (failState?.count || 0) + 1);
        const backoffMin = FAILURE_BACKOFF_MIN[nextCount - 1];
        this.failureBackoff.set(key, { count: nextCount, nextRetryAt: now + backoffMin * 60 * 1000 });
        try {
          this.db?.logEvent?.("error", `Alert delivery failed: ${title}`, results.map((r) => `${r.channel}:${r.error}`).join(", "));
        } catch {}
      }

      return { sent: anyOk, results };
    } finally {
      this.inFlightKeys.delete(key);
    }
  }

  async sendNtfy(ntfy, { title, message, severity }) {
    try {
      const topicUrl = String(ntfy.topicUrl || "").trim();
      const token = String(ntfy.token || "").trim();
      const resolved = await assertAndResolveDestinationUrl(topicUrl, {
        lookupImpl: this.lookupImpl,
        allowPrivate: this.allowPrivate,
      });
      const prioMap = { critical: "urgent", warning: "high", info: "default" };
      const headers = {
        Title: encodeHeaderTitle(title),
        Priority: prioMap[severity] || "default",
        Tags: severity === "critical" ? "warning,fire" : severity === "warning" ? "thermometer" : "house",
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      await this._dispatchPost(resolved, { headers, body: String(message || "") });
      return { channel: "ntfy", ok: true };
    } catch (err) {
      return { channel: "ntfy", ok: false, error: err.message };
    }
  }

  async sendTelegram(tg, { title, message, severity }) {
    try {
      const botToken = String(tg.botToken || "").trim();
      const chatId = String(tg.chatId || "").trim();
      // Preserve literal ':' required by Telegram Bot API while strictly preventing path/query injection
      if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
        return { channel: "telegram", ok: false, error: "Invalid bot token format (expected digits:secret from @BotFather)" };
      }
      const prefix = severity === "critical" ? "[ALERT] " : severity === "warning" ? "[WARN] " : "";
      const text = `${prefix}${title}\n${message}`;
      const rawUrl = `https://api.telegram.org/bot${botToken}/sendMessage`;
      const resolved = await assertAndResolveDestinationUrl(rawUrl, {
        lookupImpl: this.lookupImpl,
        allowPrivate: this.allowPrivate,
      });
      await this._dispatchPost(resolved, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
      });
      return { channel: "telegram", ok: true };
    } catch (err) {
      return { channel: "telegram", ok: false, error: err.message };
    }
  }

  async sendWebhook(wh, { eventType, title, message, severity }) {
    try {
      const rawUrl = String(wh.url || "").trim();
      const resolved = await assertAndResolveDestinationUrl(rawUrl, {
        lookupImpl: this.lookupImpl,
        allowPrivate: this.allowPrivate,
      });
      const host = resolved.url.hostname.toLowerCase();
      const isDiscord =
        (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) &&
        resolved.url.pathname.startsWith("/api/webhooks/");
      const payload = isDiscord
        ? { content: `**${title}**\n${message}` }
        : { source: "unbound-heat", event: eventType, severity, title, message, ts: Date.now() };
      await this._dispatchPost(resolved, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return { channel: "webhook", ok: true };
    } catch (err) {
      return { channel: "webhook", ok: false, error: err.message };
    }
  }
}
