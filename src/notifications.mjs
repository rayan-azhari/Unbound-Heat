/**
 * Unbound Heat: Zero-dependency push notification dispatcher.
 * Supports ntfy.sh, Telegram Bot API, and Discord / generic JSON webhooks
 * with built-in per-category cooldown deduplication.
 */

export class NotificationService {
  constructor(getConfig, db) {
    this.getConfig = getConfig;
    this.db = db;
    this.lastSentByKey = new Map();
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

    const results = [];

    // 1. ntfy.sh (or self-hosted ntfy server)
    if (cfg.ntfy?.enabled && cfg.ntfy?.topicUrl) {
      results.push(await this.sendNtfy(cfg.ntfy, { title, message, severity }));
    }

    // 2. Telegram Bot API
    if (cfg.telegram?.enabled && cfg.telegram?.botToken && cfg.telegram?.chatId) {
      results.push(await this.sendTelegram(cfg.telegram, { title, message, severity }));
    }

    // 3. Generic JSON Webhook / Discord Webhook
    if (cfg.webhook?.enabled && cfg.webhook?.url) {
      results.push(await this.sendWebhook(cfg.webhook, { eventType, title, message, severity }));
    }

    const anyOk = results.some((r) => r.ok);
    if (anyOk) {
      this.lastSentByKey.set(key, now);
      this.db?.logEvent("notify", `Alert sent: ${title}`, results.map((r) => `${r.channel}:${r.ok ? "ok" : r.error}`).join(", "));
    } else if (results.length > 0) {
      this.db?.logEvent("error", `Alert delivery failed: ${title}`, results.map((r) => `${r.channel}:${r.error}`).join(", "));
    }

    return { sent: anyOk, results };
  }

  async sendNtfy(ntfy, { title, message, severity }) {
    try {
      const url = new URL(ntfy.topicUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("Invalid ntfy URL protocol");
      }
      const prioMap = { critical: "urgent", warning: "high", info: "default" };
      const headers = {
        Title: String(title || "Unbound Heat"),
        Priority: prioMap[severity] || "default",
        Tags: severity === "critical" ? "warning,fire" : severity === "warning" ? "thermometer" : "house",
      };
      if (ntfy.token) headers.Authorization = `Bearer ${ntfy.token}`;
      const res = await fetch(url.toString(), {
        method: "POST",
        headers,
        body: String(message || ""),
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
      const url = new URL(wh.url);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("Invalid webhook URL protocol");
      }
      const isDiscord = /discord(app)?\.com\/api\/webhooks\//i.test(wh.url);
      const payload = isDiscord
        ? { content: `**${title}**\n${message}` }
        : { source: "unbound-heat", event: eventType, severity, title, message, ts: Date.now() };
      const res = await fetch(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { channel: "webhook", ok: true };
    } catch (err) {
      return { channel: "webhook", ok: false, error: err.message };
    }
  }
}
