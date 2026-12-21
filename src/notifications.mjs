/**
 * Unbound Heat: Zero-dependency push notification dispatcher.
 * Supports ntfy.sh, Telegram Bot API, and Discord / generic JSON webhooks
 * with SSRF protection, RFC 2047 UTF-8 titles, and SQLite-persisted cooldown deduplication.
 */
import dns from "node:dns";
import net from "node:net";

const COOLDOWN_DB_KEY = "notif_cooldowns";
const MAX_COOLDOWN_AGE_MS = 45 * 24 * 60 * 60 * 1000;

function isBlockedIpAddress(rawIp, allowPrivate = false) {
  let ip = String(rawIp || "").trim().toLowerCase();
  if (!ip) return true;
  if (ip.startsWith("::ffff:")) {
    ip = ip.slice(7);
  }
  const family = net.isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 127) return true; // Unspecified / loopback
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a >= 224) return true; // Multicast / reserved
    if (!allowPrivate) {
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    }
    return false;
  }
  if (family === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return true; // Link-local
    if (ip.startsWith("ff")) return true; // Multicast
    if (!allowPrivate && (ip.startsWith("fc") || ip.startsWith("fd"))) return true; // Unique local
    return false;
  }
  return true;
}

export async function assertSafeDestinationUrl(rawUrl, { lookupImpl = dns.promises.lookup, allowPrivate = false } = {}) {
  const url = new URL(String(rawUrl || ""));
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Invalid URL protocol");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) throw new Error("Invalid destination host");

  if (net.isIP(hostname)) {
    if (isBlockedIpAddress(hostname, allowPrivate)) {
      throw new Error("Blocked private/loopback webhook destination");
    }
    return url;
  }

  if (hostname.toLowerCase() === "localhost" || hostname.toLowerCase().endsWith(".localhost")) {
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
  for (const entry of list) {
    const addr = typeof entry === "string" ? entry : entry?.address;
    if (isBlockedIpAddress(addr, allowPrivate)) {
      throw new Error("Blocked private/loopback webhook destination");
    }
  }
  return url;
}

function encodeHeaderTitle(title) {
  const clean = String(title || "Unbound Heat").replace(/[\r\n]+/g, " ");
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

export class NotificationService {
  constructor(getConfig, db, options = {}) {
    this.getConfig = getConfig;
    this.db = db;
    this.lookupImpl = options.lookupImpl || dns.promises.lookup;
    this.allowPrivate = options.allowPrivate ?? (process.env.ALLOW_PRIVATE_WEBHOOKS === "true");
    this.lastSentByKey = new Map();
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
      (n.ntfy?.enabled && n.ntfy?.topicUrl) ||
      (n.telegram?.enabled && n.telegram?.botToken && n.telegram?.chatId) ||
      (n.webhook?.enabled && n.webhook?.url)
    );
  }

  isEventEnabled(eventType) {
    const n = this.getConfig().notifications || {};
    if (!n.enabled) return false;
    if (eventType === "test") return true;
    return n.events?.[eventType] !== false;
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

    const tasks = [];
    if (cfg.ntfy?.enabled && cfg.ntfy?.topicUrl) {
      tasks.push(this.sendNtfy(cfg.ntfy, { title, message, severity }));
    }
    if (cfg.telegram?.enabled && cfg.telegram?.botToken && cfg.telegram?.chatId) {
      tasks.push(this.sendTelegram(cfg.telegram, { title, message, severity }));
    }
    if (cfg.webhook?.enabled && cfg.webhook?.url) {
      tasks.push(this.sendWebhook(cfg.webhook, { eventType, title, message, severity }));
    }

    const settled = await Promise.allSettled(tasks);
    const results = settled.map((s) =>
      s.status === "fulfilled" ? s.value : { channel: "unknown", ok: false, error: s.reason?.message || "Delivery error" }
    );

    const anyOk = results.some((r) => r.ok);
    if (anyOk) {
      this.lastSentByKey.set(key, now);
      this.persistCooldowns();
      this.db?.logEvent("notify", `Alert sent: ${title}`, results.map((r) => `${r.channel}:${r.ok ? "ok" : r.error}`).join(", "));
    } else if (results.length > 0) {
      this.db?.logEvent("error", `Alert delivery failed: ${title}`, results.map((r) => `${r.channel}:${r.error}`).join(", "));
    }

    return { sent: anyOk, results };
  }

  async sendNtfy(ntfy, { title, message, severity }) {
    try {
      const url = await assertSafeDestinationUrl(ntfy.topicUrl, {
        lookupImpl: this.lookupImpl,
        allowPrivate: this.allowPrivate,
      });
      const prioMap = { critical: "urgent", warning: "high", info: "default" };
      const headers = {
        Title: encodeHeaderTitle(title),
        Priority: prioMap[severity] || "default",
        Tags: severity === "critical" ? "warning,fire" : severity === "warning" ? "thermometer" : "house",
      };
      if (ntfy.token) headers.Authorization = `Bearer ${ntfy.token}`;
      const res = await fetch(url.toString(), {
        method: "POST",
        headers,
        body: String(message || ""),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { channel: "ntfy", ok: true };
    } catch (err) {
      return { channel: "ntfy", ok: false, error: err.message };
    }
  }

  async sendTelegram(tg, { title, message, severity }) {
    try {
      const prefix = severity === "critical" ? "[ALERT] " : severity === "warning" ? "[WARN] " : "";
      const text = `${prefix}${title}\n${message}`;
      const url = `https://api.telegram.org/bot${encodeURIComponent(tg.botToken)}/sendMessage`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: String(tg.chatId), text }),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { channel: "telegram", ok: true };
    } catch (err) {
      return { channel: "telegram", ok: false, error: err.message };
    }
  }

  async sendWebhook(wh, { eventType, title, message, severity }) {
    try {
      const url = await assertSafeDestinationUrl(wh.url, {
        lookupImpl: this.lookupImpl,
        allowPrivate: this.allowPrivate,
      });
      const host = url.hostname.toLowerCase();
      const isDiscord =
        (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) &&
        url.pathname.startsWith("/api/webhooks/");
      const payload = isDiscord
        ? { content: `**${title}**\n${message}` }
        : { source: "unbound-heat", event: eventType, severity, title, message, ts: Date.now() };
      const res = await fetch(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { channel: "webhook", ok: true };
    } catch (err) {
      return { channel: "webhook", ok: false, error: err.message };
    }
  }
}
