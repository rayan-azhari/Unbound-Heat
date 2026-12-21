import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { ThermostatDB, encryptBackupPayload, decryptBackupPayload } from "./db.mjs";
import { MatterThermostatClient } from "./matter-client.mjs";
import { WeatherService } from "./weather.mjs";
import { PresenceService } from "./presence.mjs";
import { NotificationService } from "./notifications.mjs";
import { EnergyCostService } from "./energy.mjs";
import { GridCarbonService } from "./grid.mjs";
import { SmartMeterService } from "./smart-meter.mjs";
import { HeatingAutomationEngine } from "./automation.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_PUBLIC_DIR = path.join(ROOT_DIR, "public");
const SESSION_COOKIE_NAME = "uh_session";
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SSE_CLIENTS = 32;
const MAX_SSE_BACKPRESSURE_BYTES = 256 * 1024;
const CSP_HEADER = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function applySecurityHeaders(headers = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
    "Content-Security-Policy": CSP_HEADER,
    ...headers,
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, applySecurityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  }));
  res.end(body);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseHostnameFromHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return null;
    const after = raw.slice(end + 1);
    if (after && !/^:\d{1,5}$/.test(after)) return null;
    return raw.slice(0, end + 1);
  }
  const m = raw.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  if (m[2] && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return null;
  return m[1];
}

function isPrivateOrTailscaleIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x < 0 || x > 255)) return false;
  if (o[0] === 127 || o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // Tailscale CGNAT
  return false;
}

function isHostAllowed(hostHeader, extraAllowedHosts = new Set()) {
  if (!hostHeader) return { ok: true, hostname: "localhost" };
  const hostname = parseHostnameFromHostHeader(hostHeader);
  if (hostname === null) return { ok: false, status: 400, reason: "Invalid Host header" };
  if (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    isPrivateOrTailscaleIpv4(hostname) ||
    hostname.endsWith(".ts.net") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".home") ||
    extraAllowedHosts.has(hostname)
  ) {
    return { ok: true, hostname };
  }
  return { ok: false, status: 403, reason: "Disallowed Host header" };
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let tooLarge = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (tooLarge) return;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        fail(httpError(413, "Payload too large"));
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      if (chunks.length === 0) {
        settled = true;
        return resolve({});
      }
      let buf = Buffer.concat(chunks);
      const encoding = String(req.headers["content-encoding"] || "").trim().toLowerCase();
      if (encoding === "gzip") {
        try {
          buf = zlib.gunzipSync(buf, { maxOutputLength: Math.min(200 * 1024 * 1024, maxBytes * 4) });
        } catch {
          return fail(httpError(400, "Invalid gzip body"));
        }
      } else if (encoding && encoding !== "identity") {
        return fail(httpError(415, "Unsupported Content-Encoding"));
      }
      const raw = buf.toString("utf8");
      if (!raw.trim()) {
        settled = true;
        return resolve({});
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return fail(httpError(400, "JSON object required"));
        }
        settled = true;
        resolve(parsed);
      } catch {
        fail(httpError(400, "Invalid JSON"));
      }
    });

    req.on("error", (err) => fail(err));
  });
}

function timingSafeEqualsStr(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function createRateLimiter(maxRequests, windowMs) {
  const hits = new Map();
  return function allow(key) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = hits.get(key) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 1000) {
      for (const [k, v] of hits.entries()) {
        if (v.every((ts) => ts <= cutoff)) hits.delete(k);
      }
    }
    return true;
  };
}

function getClientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xff || req.socket?.remoteAddress || "unknown";
}

function isSameOriginAllowed(req) {
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site") return false;

  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost = String(req.headers.host || "").toLowerCase();
    return Boolean(reqHost && originHost === reqHost);
  } catch {
    return false;
  }
}

function hasAcceptableJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "").trim().toLowerCase();
  const hasBody = Number(req.headers["content-length"] || 0) > 0 || Boolean(req.headers["transfer-encoding"]);
  if (!ct) return !hasBody;
  return ct.startsWith("application/json");
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function finiteNumberOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function makeLocalFormatter(timeZone = "Europe/London") {
  const tz = timeZone || "UTC";
  return (d) => {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).formatToParts(d);
    } catch {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).formatToParts(d);
    }
  };
}

function getLocalDateStr(timeZone = "Europe/London", nowMs = Date.now()) {
  const p = makeLocalFormatter(timeZone)(new Date(nowMs));
  const val = (t) => p.find((x) => x.type === t)?.value || "01";
  return `${val("year")}-${val("month")}-${val("day")}`;
}

function getLocalMidnightFromParts(year, month, day, formatParts) {
  const utcGuess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const gp = formatParts(new Date(utcGuess));
  const gVal = (t) => Number(gp.find((x) => x.type === t)?.value || 0);
  const guessAsUtc = Date.UTC(gVal("year"), gVal("month") - 1, gVal("day"), gVal("hour") % 24, gVal("minute"), gVal("second"));
  return utcGuess - (guessAsUtc - utcGuess);
}

function getLocalMidnightMs(timeZone = "Europe/London", nowMs = Date.now()) {
  const formatParts = makeLocalFormatter(timeZone);
  const p = formatParts(new Date(nowMs));
  const val = (t) => Number(p.find((x) => x.type === t)?.value || 0);
  return getLocalMidnightFromParts(val("year"), val("month"), val("day"), formatParts);
}

function getLocalDayBoundsMs(dateStr, timeZone = "Europe/London") {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return null;
  }
  const formatParts = makeLocalFormatter(timeZone);
  const startMs = getLocalMidnightFromParts(year, month, day, formatParts);
  const nextDt = new Date(Date.UTC(year, month - 1, day + 1));
  const endMs = getLocalMidnightFromParts(
    nextDt.getUTCFullYear(),
    nextDt.getUTCMonth() + 1,
    nextDt.getUTCDate(),
    formatParts
  );
  return { startMs, endMs };
}

function formatPrometheusMetrics({ engine, matter, db }) {
  const status = engine.getFullStatus();
  const lines = [
    "# HELP unbound_heat_uptime_seconds Process uptime in seconds.",
    "# TYPE unbound_heat_uptime_seconds gauge",
    `unbound_heat_uptime_seconds ${Math.floor(process.uptime())}`,
    "# HELP unbound_heat_matter_connected Whether the Matter WS client is connected (1/0).",
    "# TYPE unbound_heat_matter_connected gauge",
    `unbound_heat_matter_connected ${matter?.connected ? 1 : 0}`,
    "# HELP unbound_heat_presence_home Whether household presence is Home (1/0).",
    "# TYPE unbound_heat_presence_home gauge",
    `unbound_heat_presence_home ${status.presence?.isHome ? 1 : 0}`,
    "# HELP unbound_heat_watchdog_alert Whether any watchdog alert is active (1/0).",
    "# TYPE unbound_heat_watchdog_alert gauge",
    `unbound_heat_watchdog_alert ${status.watchdog?.hasActiveAlert ? 1 : 0}`,
    "# HELP unbound_heat_db_integrity_ok Whether the last SQLite quick_check passed (1/0).",
    "# TYPE unbound_heat_db_integrity_ok gauge",
    `unbound_heat_db_integrity_ok ${status.watchdog?.dbIntegrity?.ok === false ? 0 : 1}`,
  ];

  if (typeof db?.getDbStats === "function") {
    const stats = db.getDbStats();
    lines.push(
      "# HELP unbound_heat_db_size_bytes SQLite main database file size in bytes.",
      "# TYPE unbound_heat_db_size_bytes gauge",
      `unbound_heat_db_size_bytes ${stats.dbBytes}`,
      "# HELP unbound_heat_db_wal_bytes SQLite WAL file size in bytes.",
      "# TYPE unbound_heat_db_wal_bytes gauge",
      `unbound_heat_db_wal_bytes ${stats.walBytes}`,
      "# HELP unbound_heat_readings_total Total telemetry reading rows stored.",
      "# TYPE unbound_heat_readings_total gauge",
      `unbound_heat_readings_total ${stats.readingsCount}`
    );
  }

  if (status.weather?.current?.tempC != null) {
    lines.push(
      "# HELP unbound_heat_outdoor_temperature_celsius Current outdoor temperature.",
      "# TYPE unbound_heat_outdoor_temperature_celsius gauge",
      `unbound_heat_outdoor_temperature_celsius ${status.weather.current.tempC}`
    );
  }

  lines.push(
    "# HELP unbound_heat_room_temperature_celsius Current indoor room temperature.",
    "# TYPE unbound_heat_room_temperature_celsius gauge",
    "# HELP unbound_heat_room_target_celsius Current room target setpoint.",
    "# TYPE unbound_heat_room_target_celsius gauge",
    "# HELP unbound_heat_room_humidity_percent Current room relative humidity.",
    "# TYPE unbound_heat_room_humidity_percent gauge",
    "# HELP unbound_heat_room_heating_inferred Whether heating is inferred active (1/0).",
    "# TYPE unbound_heat_room_heating_inferred gauge"
  );
  for (const room of status.rooms || []) {
    const label = `node_id="${room.nodeId}"`;
    const t = room.thermostat || {};
    if (t.temperatureC != null) lines.push(`unbound_heat_room_temperature_celsius{${label}} ${t.temperatureC}`);
    if (t.targetC != null) lines.push(`unbound_heat_room_target_celsius{${label}} ${t.targetC}`);
    if (t.humidityPct != null) lines.push(`unbound_heat_room_humidity_percent{${label}} ${t.humidityPct}`);
    lines.push(`unbound_heat_room_heating_inferred{${label}} ${t.heatingInferred ? 1 : 0}`);
  }

  if (status.energy24h?.estCost != null) {
    lines.push(
      "# HELP unbound_heat_energy_24h_estimated_cost Estimated 24h gas cost in local currency.",
      "# TYPE unbound_heat_energy_24h_estimated_cost gauge",
      `unbound_heat_energy_24h_estimated_cost ${status.energy24h.estCost}`
    );
  }

  return lines.join("\n") + "\n";
}

export function createAppServer({ db, matter, weather, presence, engine, notifications = null, grid = null, smartMeter = null, publicDir = DEFAULT_PUBLIC_DIR, apiToken = "", allowedHosts = null }) {
  const notifService = notifications || engine.notifications || null;
  const gridService = grid || engine.grid || null;
  const smartMeterService = smartMeter || engine.smartMeter || null;
  const resolvedPublicDir = path.resolve(publicDir);
  const resolvedPublicDirReal = fs.existsSync(resolvedPublicDir) ? fs.realpathSync(resolvedPublicDir) : resolvedPublicDir;

  const extraHosts = new Set(
    (allowedHosts || process.env.ALLOWED_HOSTS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const sessionSecret = apiToken
    ? crypto.createHmac("sha256", apiToken).update("unbound-heat-session-v1").digest()
    : crypto.randomBytes(32);

  const loginLimiter = createRateLimiter(10, 5 * 60 * 1000);
  const arrivalLimiter = createRateLimiter(20, 5 * 60 * 1000);
  let lastAuthAuditAt = 0;

  function signSessionCookie() {
    const exp = Date.now() + SESSION_MAX_AGE_MS;
    const sig = crypto.createHmac("sha256", sessionSecret).update(String(exp)).digest("hex");
    return `${exp}.${sig}`;
  }

  function hasValidSessionCookie(req) {
    if (!apiToken) return false;
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[SESSION_COOKIE_NAME];
    if (!raw) return false;
    const dot = raw.indexOf(".");
    if (dot === -1) return false;
    const expStr = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac("sha256", sessionSecret).update(expStr).digest("hex");
    return timingSafeEqualsStr(sig, expected);
  }

  function isRequestMasterAuth(req, url) {
    if (!apiToken) return false;
    if (hasValidSessionCookie(req)) return true;
    const authHeader = String(req.headers.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryTok = url.searchParams.get("token") || "";
    const provided = bearer || queryTok;
    return Boolean(provided && timingSafeEqualsStr(provided, apiToken));
  }

  function logFailedAuth(ip, pathname) {
    const now = Date.now();
    if (now - lastAuthAuditAt < 30 * 1000) return;
    lastAuthAuditAt = now;
    console.warn(`[security] Unauthorised request to ${pathname} from ${ip}`);
    try {
      db.logEvent("security", "Unauthorised API access blocked", `${pathname} from ${ip}`);
    } catch {}
  }

  const sseClients = new Set();
  const sseTimers = new Map();
  let broadcastTimer = null;

  function dropSseClient(res) {
    const t = sseTimers.get(res);
    if (t) clearInterval(t);
    sseTimers.delete(res);
    sseClients.delete(res);
  }

  function scheduleBroadcast() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (sseClients.size === 0) return;
      const payload = `data: ${JSON.stringify(engine.getFullStatus())}\n\n`;
      for (const res of [...sseClients]) {
        if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
          dropSseClient(res);
          try { res.destroy(); } catch {}
          continue;
        }
        try {
          res.write(payload);
        } catch {
          dropSseClient(res);
        }
      }
    }, 150);
  }

  engine.on("update", scheduleBroadcast);
  presence.on("update", scheduleBroadcast);
  weather.on("update", scheduleBroadcast);
  gridService?.on?.("update", scheduleBroadcast);
  smartMeterService?.on?.("update", scheduleBroadcast);

  function serveStatic(reqPath, res, headOnly = false) {
    let decoded;
    try {
      decoded = decodeURIComponent(reqPath === "/" ? "/index.html" : reqPath);
    } catch {
      res.writeHead(400, applySecurityHeaders({ "Content-Type": "text/plain" }));
      res.end(headOnly ? undefined : "Bad request");
      return;
    }

    if (decoded.includes("\0")) {
      res.writeHead(400, applySecurityHeaders({ "Content-Type": "text/plain" }));
      res.end(headOnly ? undefined : "Bad request");
      return;
    }

    const fullPath = path.resolve(resolvedPublicDir, "." + decoded);
    const rel = path.relative(resolvedPublicDir, fullPath);
    if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(fullPath)) {
      res.writeHead(404, applySecurityHeaders({ "Content-Type": "text/plain" }));
      res.end(headOnly ? undefined : "Not found");
      return;
    }

    let realPath;
    let stat;
    try {
      realPath = fs.realpathSync(fullPath);
      const realRel = path.relative(resolvedPublicDirReal, realPath);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        res.writeHead(403, applySecurityHeaders({ "Content-Type": "text/plain" }));
        res.end(headOnly ? undefined : "Forbidden");
        return;
      }
      stat = fs.statSync(realPath);
      if (stat.isDirectory()) {
        res.writeHead(404, applySecurityHeaders({ "Content-Type": "text/plain" }));
        res.end(headOnly ? undefined : "Not found");
        return;
      }
    } catch {
      res.writeHead(404, applySecurityHeaders({ "Content-Type": "text/plain" }));
      res.end(headOnly ? undefined : "Not found");
      return;
    }

    const ext = path.extname(realPath);
    res.writeHead(200, applySecurityHeaders({
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-cache" : "public, max-age=3600",
    }));
    if (headOnly) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(realPath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, applySecurityHeaders({ "Content-Type": "text/plain" }));
      }
      if (!res.writableEnded) res.end("Read error");
    });
    stream.pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    let pathname = req.url || "/";
    try {
      const hostCheck = isHostAllowed(req.headers.host, extraHosts);
      if (!hostCheck.ok) {
        return sendJson(res, hostCheck.status, { error: hostCheck.reason });
      }

      const url = new URL(req.url || "/", `http://${hostCheck.hostname || "localhost"}`);
      pathname = url.pathname;
      const isApi = pathname.startsWith("/api/");
      const isMutating = ["POST", "PUT", "DELETE", "PATCH"].includes(req.method);
      const clientIp = getClientIp(req);

      // Unauthenticated liveness probe (zero DB scan)
      if (req.method === "GET" && pathname === "/healthz") {
        const dbOk = engine.dbIntegrity?.ok !== false;
        return sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.floor(process.uptime()),
          matterConnected: Boolean(matter?.connected),
          dbIntegrity: dbOk,
        });
      }

      // Auth session endpoints (unauthenticated by design)
      if (req.method === "GET" && pathname === "/api/auth/status") {
        const masterAuth = isRequestMasterAuth(req, url);
        return sendJson(res, 200, {
          authRequired: Boolean(apiToken),
          authenticated: !apiToken || masterAuth,
        });
      }

      if (req.method === "POST" && pathname === "/api/auth/login") {
        if (!isSameOriginAllowed(req)) {
          return sendJson(res, 403, { error: "Cross-origin request blocked" });
        }
        if (!loginLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many login attempts. Try again later." });
        }
        if (!apiToken) {
          return sendJson(res, 200, { ok: true, authRequired: false });
        }
        if (!hasAcceptableJsonContentType(req)) {
          return sendJson(res, 415, { error: "Content-Type must be application/json" });
        }
        const body = await readJsonBody(req);
        if (!timingSafeEqualsStr(body.token || "", apiToken)) {
          logFailedAuth(clientIp, pathname);
          return sendJson(res, 401, { error: "Invalid access token" });
        }
        const isSecure = String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https" || Boolean(req.socket?.encrypted);
        const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(signSessionCookie())}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}${isSecure ? "; Secure" : ""}`;
        return sendJson(res, 200, { ok: true, authRequired: true }, { "Set-Cookie": cookie });
      }

      if (req.method === "POST" && pathname === "/api/auth/logout") {
        const cookie = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
        return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
      }

      // Check auth for /api/* and /metrics
      const isArrivalWebhook = req.method === "POST" && pathname === "/api/presence/arriving";
      const configuredWebhookSecret = String(engine.getConfig()?.presence?.arrivalWebhookSecret || "").trim();
      const providedWebhookSecret = String(req.headers["x-webhook-secret"] || url.searchParams.get("secret") || "").trim();
      const hasValidWebhookSecret = Boolean(
        isArrivalWebhook && configuredWebhookSecret && timingSafeEqualsStr(providedWebhookSecret, configuredWebhookSecret)
      );
      const isMasterAuthorized = apiToken ? isRequestMasterAuth(req, url) : false;

      if ((isApi || pathname === "/metrics") && apiToken && !hasValidWebhookSecret && !isMasterAuthorized) {
        logFailedAuth(clientIp, pathname);
        return sendJson(res, 401, { error: "Unauthorised" });
      }

      // Prometheus metrics exposition
      if (req.method === "GET" && pathname === "/metrics") {
        const body = formatPrometheusMetrics({ engine, matter, db });
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "Cache-Control": "no-store",
        }));
        return res.end(body);
      }

      // Same-origin / CSRF guard for all mutating API endpoints
      if (isApi && isMutating && !hasValidWebhookSecret && !isSameOriginAllowed(req)) {
        return sendJson(res, 403, { error: "Cross-origin request blocked" });
      }

      // Enforce application/json when a mutating API request includes a body or non-JSON Content-Type
      if (isApi && isMutating && !hasAcceptableJsonContentType(req)) {
        return sendJson(res, 415, { error: "Content-Type must be application/json" });
      }

      // --- Server-Sent Events ---
      if (req.method === "GET" && pathname === "/api/events") {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          return sendJson(res, 503, { error: "Too many live stream clients connected" });
        }
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        }));
        res.write(`data: ${JSON.stringify(engine.getFullStatus())}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            dropSseClient(res);
            return;
          }
          try {
            res.write("event: ping\ndata: {}\n\n: keepalive\n\n");
          } catch {
            dropSseClient(res);
          }
        }, 25000);
        sseTimers.set(res, keepAlive);
        req.on("close", () => dropSseClient(res));
        return;
      }

      // --- REST API ---
      if (req.method === "GET" && pathname === "/api/status") {
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "GET" && pathname === "/api/diagnostics") {
        const status = engine.getFullStatus();
        const dbStats = typeof db?.getDbStats === "function" ? db.getDbStats() : null;
        const pkgVersion = (() => {
          try {
            return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version;
          } catch {
            return "unknown";
          }
        })();
        return sendJson(res, 200, {
          generatedAt: new Date().toISOString(),
          version: pkgVersion,
          nodeVersion: process.version,
          platform: process.platform,
          uptimeSec: Math.floor(process.uptime()),
          memory: process.memoryUsage(),
          matterConnected: Boolean(matter?.connected),
          dbStats,
          dbIntegrity: engine.dbIntegrity,
          watchdog: status.watchdog,
          recentEvents: db.getRecentEvents(40),
          config: engine.getPublicConfig(),
        });
      }

      if (req.method === "GET" && pathname === "/api/matter/nodes") {
        return sendJson(res, 200, { connected: matter.connected, nodes: matter.getAllNodes() });
      }

      if (req.method === "POST" && pathname === "/api/matter/commission") {
        const body = await readJsonBody(req);
        const node = await engine.commissionRoom(body.code, body.roomName || "");
        return sendJson(res, 200, { ok: true, node, status: engine.getFullStatus() });
      }

      const delNodeMatch = pathname.match(/^\/api\/matter\/nodes\/(\d+)$/);
      if (req.method === "DELETE" && delNodeMatch) {
        if (String(req.headers["x-confirm-unpair"] || "").toLowerCase() !== "true") {
          return sendJson(res, 400, { error: "Missing X-Confirm-Unpair: true confirmation header" });
        }
        const resDel = await engine.removeRoom(Number(delNodeMatch[1]));
        return sendJson(res, 200, { ...resDel, status: engine.getFullStatus() });
      }

      const roomMatch = pathname.match(/^\/api\/rooms\/(\d+)$/);
      if (req.method === "POST" && roomMatch) {
        const body = await readJsonBody(req);
        const offsetC = finiteNumberOrNull(body.offsetC);
        if (Number.isNaN(offsetC)) return sendJson(res, 400, { error: "Invalid offsetC" });
        const name = body.name != null ? String(body.name).trim().slice(0, 64) : undefined;
        const room = await engine.updateRoomConfig(Number(roomMatch[1]), {
          name,
          offsetC: offsetC ?? undefined,
        });
        return sendJson(res, 200, { ok: true, room, status: engine.getFullStatus() });
      }

      if (req.method === "PUT" && pathname === "/api/config") {
        const body = await readJsonBody(req);
        engine.updateConfig(body);
        return sendJson(res, 200, { config: engine.getPublicConfig(), status: engine.getFullStatus() });
      }

      if (req.method === "GET" && pathname === "/api/history") {
        const rangeParam = String(url.searchParams.get("range") || "").toLowerCase();
        const dateParam = String(url.searchParams.get("date") || "").trim();
        const tz = engine.getConfig?.()?.location?.timezone || "Europe/London";
        const nowMs = Date.now();
        const todayDateStr = getLocalDateStr(tz, nowMs);
        let sinceMs;
        let untilMs = null;
        let hours;
        let responseDate = null;
        let responseRange;

        if (dateParam) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
            return sendJson(res, 400, { error: "Invalid date format (expected YYYY-MM-DD)" });
          }
          if (dateParam > todayDateStr) {
            return sendJson(res, 400, { error: "Cannot query future dates" });
          }
          const bounds = getLocalDayBoundsMs(dateParam, tz);
          if (!bounds) {
            return sendJson(res, 400, { error: "Invalid calendar date" });
          }
          const isTodayDate = dateParam === todayDateStr;
          sinceMs = bounds.startMs;
          untilMs = isTodayDate ? null : bounds.endMs;
          hours = isTodayDate
            ? Number(Math.max(0.25, (nowMs - sinceMs) / 3600000).toFixed(2))
            : Number(((bounds.endMs - bounds.startMs) / 3600000).toFixed(2));
          responseDate = dateParam;
          responseRange = isTodayDate ? "today" : dateParam;
        } else if (rangeParam === "today") {
          sinceMs = getLocalMidnightMs(tz, nowMs);
          hours = Number(Math.max(0.25, (nowMs - sinceMs) / 3600000).toFixed(2));
          responseDate = todayDateStr;
          responseRange = "today";
        } else {
          const rawHours = Number(url.searchParams.get("hours") || 24);
          hours = Number.isFinite(rawHours) ? Math.min(168, Math.max(1, rawHours)) : 24;
          sinceMs = nowMs - hours * 3600 * 1000;
          responseRange = `${hours}h`;
        }
        const rawNode = Number(url.searchParams.get("nodeId") || engine.getPrimaryNodeId());
        const nodeId = Number.isFinite(rawNode) && rawNode > 0 ? Math.floor(rawNode) : engine.getPrimaryNodeId();
        const readings = db.getReadingsSince(sinceMs, 500, nodeId, untilMs);
        const energyReadings = hours > 36 ? db.getReadingsSince(sinceMs, 2500, nodeId, untilMs) : readings;
        const summary = db.getDailySummary(sinceMs, nodeId, untilMs);
        const energy = typeof engine.getEnergySummary === "function"
          ? engine.getEnergySummary(hours, nodeId, { readings: energyReadings, summary })
          : null;
        const thermal = typeof engine.getEffectiveThermalRates === "function"
          ? engine.getEffectiveThermalRates()
          : null;
        const smartMeterData = smartMeterService?.getMeteredSummary?.({ sinceMs, untilMs, hours, nodeId, thermal }) || null;
        return sendJson(res, 200, {
          range: responseRange,
          date: responseDate,
          hours,
          sinceMs,
          untilMs,
          nodeId,
          summary,
          energy,
          smartMeter: smartMeterData,
          readings,
        });
      }

      if (req.method === "POST" && pathname === "/api/smart-meter/sync") {
        if (!smartMeterService) {
          return sendJson(res, 400, { error: "Smart meter service not initialised" });
        }
        const body = await readJsonBody(req);
        const days = finiteNumberOrNull(body.days);
        const result = await smartMeterService.syncNow({
          days: Number.isFinite(days) && days > 0 ? Math.min(14, days) : null,
        });
        return sendJson(res, result.ok ? 200 : 400, { ...result, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/physics/calibrate") {
        const result = engine.runPhysicsCalibration();
        return sendJson(res, 200, { ...result, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/notifications/test") {
        if (!notifService) {
          return sendJson(res, 500, { error: "Notification service not initialised" });
        }
        const result = await notifService.notify({
          eventType: "test",
          title: "Unbound Heat Test Alert",
          message: "Push notifications are connected and ready for boiler watchdog, open-window, and air health alerts.",
          severity: "info",
          force: true,
        });
        if (result.skipped === "no_channels") {
          return sendJson(res, 400, { error: "Enable and configure at least one notification channel (ntfy, Telegram, or Webhook) first." });
        }
        return sendJson(res, 200, { ok: result.sent, ...result });
      }

      if (req.method === "GET" && pathname === "/api/activity") {
        const rawLimit = Number(url.searchParams.get("limit") || 40);
        const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(5, Math.floor(rawLimit))) : 40;
        return sendJson(res, 200, { events: db.getRecentEvents(limit) });
      }

      if (req.method === "GET" && pathname === "/api/export/readings.csv") {
        const nodeParam = url.searchParams.get("nodeId");
        const nodeId = nodeParam && Number.isFinite(Number(nodeParam)) ? Math.floor(Number(nodeParam)) : null;
        const cols = [
          "timestamp_iso", "ts_ms", "node_id", "indoor_c", "target_c", "humidity_pct",
          "mode", "heating_inferred", "outdoor_c", "apparent_c", "wind_kmh", "wind_dir",
          "solar_wm2", "presence_home", "reason",
        ];
        const dateTag = new Date().toISOString().slice(0, 10);
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="unbound-heat-readings-${dateTag}.csv"`,
          "Cache-Control": "no-store",
        }));
        res.write(cols.join(",") + "\n");
        const rowsIter = typeof db.iterateAllReadings === "function"
          ? db.iterateAllReadings(nodeId)
          : db.getAllReadings(nodeId);
        for (const r of rowsIter) {
          res.write([
            new Date(r.ts).toISOString(),
            r.ts, r.node_id ?? 1, r.indoor_c, r.target_c, r.humidity_pct,
            r.mode, r.heating_inferred, r.outdoor_c, r.apparent_c, r.wind_kmh, r.wind_dir,
            r.solar_wm2, r.presence_home, r.reason,
          ].map(csvCell).join(",") + "\n");
        }
        return res.end();
      }

      if (req.method === "GET" && pathname === "/api/backup") {
        const includeSecrets = url.searchParams.get("includeSecrets") === "true";
        const backup = db.exportBackup({ includeSecrets });
        const dateTag = new Date().toISOString().slice(0, 10);
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="unbound-heat-backup-${dateTag}.json"`,
          "Cache-Control": "no-store",
        }));
        return res.end(JSON.stringify(backup));
      }

      if (req.method === "POST" && pathname === "/api/backup") {
        const body = await readJsonBody(req);
        const includeSecrets = Boolean(body.includeSecrets);
        const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
        const backup = db.exportBackup({ includeSecrets });
        const dateTag = new Date().toISOString().slice(0, 10);
        if (passphrase) {
          const encrypted = encryptBackupPayload(backup, passphrase);
          res.writeHead(200, applySecurityHeaders({
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="unbound-heat-backup-encrypted-${dateTag}.json"`,
            "Cache-Control": "no-store",
          }));
          return res.end(JSON.stringify(encrypted));
        }
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="unbound-heat-backup-${dateTag}.json"`,
          "Cache-Control": "no-store",
        }));
        return res.end(JSON.stringify(backup));
      }

      if (req.method === "POST" && pathname === "/api/backup/restore") {
        if (String(req.headers["x-confirm-restore"] || "").toLowerCase() !== "true") {
          return sendJson(res, 400, { error: "Missing X-Confirm-Restore: true confirmation header" });
        }
        const rawBody = await readJsonBody(req, 50 * 1024 * 1024);
        let payload = rawBody;
        if (rawBody?.format === "unbound-heat-encrypted-backup") {
          const passphrase = String(req.headers["x-backup-passphrase"] || rawBody.passphrase || "");
          payload = decryptBackupPayload(rawBody, passphrase);
        }
        const counts = await engine.restoreBackup(payload);
        return sendJson(res, 200, { ok: true, restored: counts, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/target") {
        const body = await readJsonBody(req);
        const targetC = finiteNumberOrNull(body.targetC);
        const holdMinutes = finiteNumberOrNull(body.holdMinutes);
        const nodeId = finiteNumberOrNull(body.nodeId);
        if (targetC === null || Number.isNaN(targetC)) {
          return sendJson(res, 400, { error: "Finite targetC number required" });
        }
        if (Number.isNaN(holdMinutes) || Number.isNaN(nodeId)) {
          return sendJson(res, 400, { error: "Invalid numeric parameter" });
        }
        await engine.setManualTarget(targetC, holdMinutes, nodeId);
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/boost") {
        const body = await readJsonBody(req);
        const deltaC = finiteNumberOrNull(body.deltaC);
        const targetC = finiteNumberOrNull(body.targetC);
        const minsRaw = finiteNumberOrNull(body.minutes);
        const nodeId = finiteNumberOrNull(body.nodeId);
        if (Number.isNaN(deltaC) || Number.isNaN(targetC) || Number.isNaN(minsRaw) || Number.isNaN(nodeId)) {
          return sendJson(res, 400, { error: "Invalid boost numeric parameter" });
        }
        await engine.startBoost({
          deltaC,
          targetC,
          minutes: Math.min(240, Math.max(5, minsRaw ?? 30)),
          nodeId,
        });
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/resume") {
        const body = await readJsonBody(req);
        const nodeId = finiteNumberOrNull(body.nodeId);
        if (Number.isNaN(nodeId)) return sendJson(res, 400, { error: "Invalid nodeId" });
        await engine.cancelOverrides(nodeId);
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/mode") {
        const body = await readJsonBody(req);
        await engine.setActiveMode(body.mode);
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/wfh") {
        const body = await readJsonBody(req);
        await engine.setWfhToday(Boolean(body.enabled));
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/tomorrow") {
        const body = await readJsonBody(req);
        const sched = body.schedule == null || body.schedule === "" ? null : String(body.schedule).trim().toLowerCase();
        await engine.setTomorrowOverride(sched);
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/presence/override") {
        const body = await readJsonBody(req);
        await engine.setPresenceOverride(body.forceState ?? null);
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/presence/poll") {
        const pState = await presence.poll();
        await engine.evaluateAndApply("manual_presence_poll");
        return sendJson(res, 200, { presence: pState });
      }

      if (req.method === "POST" && pathname === "/api/presence/scan") {
        const devices = await presence.scanLanDevices();
        return sendJson(res, 200, { devices });
      }

      if (req.method === "POST" && pathname === "/api/presence/arriving") {
        if (!arrivalLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many arrival requests. Try again later." });
        }
        const isDashboardFallback = !apiToken && req.headers["x-dashboard-request"] === "1" && isSameOriginAllowed(req);
        if (configuredWebhookSecret && !hasValidWebhookSecret && !isMasterAuthorized && !isDashboardFallback) {
          logFailedAuth(clientIp, pathname);
          return sendJson(res, 401, { error: "Invalid or missing arrival webhook secret" });
        }
        const body = await readJsonBody(req);
        const minutesAway = finiteNumberOrNull(body.minutesAway);
        const holdMinutes = finiteNumberOrNull(body.holdMinutes);
        if (Number.isNaN(minutesAway) || Number.isNaN(holdMinutes)) {
          return sendJson(res, 400, { error: "Invalid numeric parameter" });
        }
        const preArrival = await engine.triggerPreArrival({
          minutesAway: minutesAway ?? 20,
          holdMinutes,
          person: body.person || "Household",
        });
        const webhookOnly = hasValidWebhookSecret && !isMasterAuthorized && !isDashboardFallback;
        if (webhookOnly) {
          return sendJson(res, 200, { ok: true, preArrival });
        }
        return sendJson(res, 200, { ok: true, preArrival, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/holiday") {
        const body = await readJsonBody(req);
        await engine.setHolidayReturn(body.returnAt || null);
        return sendJson(res, 200, engine.getFullStatus());
      }

      if (req.method === "POST" && pathname === "/api/suggestions/apply") {
        const body = await readJsonBody(req);
        const applied = await engine.applySuggestion(body.id);
        return sendJson(res, 200, { ok: true, applied, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/suggestions/dismiss") {
        const body = await readJsonBody(req);
        engine.dismissSuggestion(body.id);
        return sendJson(res, 200, { ok: true, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/maintenance/ack-bleed") {
        const maintenance = engine.markRadiatorsChecked();
        return sendJson(res, 200, { ok: true, maintenance, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/location/lookup") {
        const body = await readJsonBody(req);
        const query = String(body.query || "").trim().slice(0, 120);
        if (!query) return sendJson(res, 400, { error: "query required" });

        const cleanPc = query.replace(/\s+/g, "").toUpperCase();
        if (/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(cleanPc)) {
          const pcRes = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(cleanPc)}`, {
            signal: AbortSignal.timeout(8000),
          });
          if (pcRes.ok) {
            const pcJson = await pcRes.json();
            if (pcJson.result) {
              return sendJson(res, 200, {
                city: pcJson.result.admin_district || pcJson.result.region || "London",
                postcode: pcJson.result.postcode,
                latitude: pcJson.result.latitude,
                longitude: pcJson.result.longitude,
                timezone: "Europe/London",
              });
            }
          }
        }

        const geoRes = await fetch(
          `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=1`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (geoRes.ok) {
          const geoJson = await geoRes.json();
          const first = geoJson.results?.[0];
          if (first) {
            return sendJson(res, 200, {
              city: first.name,
              postcode: query,
              latitude: first.latitude,
              longitude: first.longitude,
              timezone: first.timezone || "UTC",
            });
          }
        }
        return sendJson(res, 404, { error: "Location not found" });
      }

      // --- Static PWA files ---
      if (req.method === "GET" || req.method === "HEAD") {
        return serveStatic(pathname, res, req.method === "HEAD");
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const isBadInput = /Invalid JSON|Payload too large|JSON object required|Invalid mode|Invalid config|Invalid room|Invalid holiday|Passphrase|encrypted backup|Incorrect backup|Unsupported Content-Encoding|Invalid gzip/i.test(err.message || "");
      const status = err.status || (isBadInput ? 400 : 500);
      console.error(`[http] ${req.method} ${pathname} error:`, err.message);
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, status, { error: status >= 500 ? "Internal server error" : err.message });
      } else if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    }
  });

  function closeAll() {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    engine.off?.("update", scheduleBroadcast);
    presence.off?.("update", scheduleBroadcast);
    weather.off?.("update", scheduleBroadcast);
    gridService?.off?.("update", scheduleBroadcast);
    smartMeterService?.off?.("update", scheduleBroadcast);

    for (const res of [...sseClients]) {
      dropSseClient(res);
      try { res.end(); } catch {}
    }
    server.closeAllConnections?.();
  }

  return { server, closeAll };
}

// Standalone boot when run directly as entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let haOptions = {};
  if (fs.existsSync("/data/options.json")) {
    try {
      haOptions = JSON.parse(fs.readFileSync("/data/options.json", "utf8"));
    } catch {}
  }

  const DATA_DIR = process.env.DATA_DIR || (fs.existsSync("/data/options.json") ? "/data" : path.join(ROOT_DIR, "data"));
  const DB_PATH = path.join(DATA_DIR, "thermostat.db");
  const PORT = Number(process.env.PORT || haOptions.port || 8080);
  const HOST = process.env.HOST || "0.0.0.0";
  const API_TOKEN = String(process.env.UNBOUND_HEAT_TOKEN || haOptions.api_token || "").trim();

  const db = new ThermostatDB(DB_PATH);
  const initialConfig = db.getConfig();
  const matterConfig = {
    ...initialConfig.matter,
    wsUrl: process.env.MATTER_WS_URL || haOptions.matter_ws_url || initialConfig.matter.wsUrl,
  };

  const matter = new MatterThermostatClient(matterConfig);
  let engine = null;
  const getConfig = () => (engine ? engine.getConfig() : db.getConfig());

  const weather = new WeatherService(getConfig);
  const presence = new PresenceService(getConfig);
  const notifications = new NotificationService(getConfig, db);
  const energy = new EnergyCostService(getConfig);
  const grid = new GridCarbonService(getConfig);
  const smartMeter = new SmartMeterService({
    getConfig,
    saveConfig: (patch) => (engine ? engine.saveSmartMeterPatch(patch) : db.saveConfig(patch)),
    db,
    energyService: energy,
  });
  engine = new HeatingAutomationEngine({ db, matter, weather, presence, notifications, energy, grid, smartMeter });

  matter.on("log", (m) => console.log(`[matter] ${m}`));
  matter.on("error_log", (m) => console.error(`[matter] ${m}`));
  weather.on("error_log", (m) => console.error(`[weather] ${m}`));
  smartMeter.on("error_log", (m) => console.error(`[smart-meter] ${m}`));

  const { server, closeAll } = createAppServer({ db, matter, weather, presence, engine, notifications, grid, smartMeter, apiToken: API_TOKEN });

  matter.start();
  weather.start();
  presence.start();
  energy.start();
  grid.start();
  smartMeter.start();
  engine.start();

  server.listen(PORT, HOST, () => {
    console.log(`[unbound-heat] Listening on http://${HOST}:${PORT} (data: ${DATA_DIR}${API_TOKEN ? ", auth: enabled" : ""})`);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[unbound-heat] Shutting down...");
    engine.stop();
    smartMeter.stop();
    grid.stop();
    energy.stop();
    presence.stop();
    weather.stop();
    matter.stop();
    closeAll();

    const forceExitTimer = setTimeout(() => {
      try { db.close(); } catch {}
      process.exit(0);
    }, 4000);
    forceExitTimer.unref?.();

    // Drain in-flight automation evaluation and smart-meter sync (max 3s)
    const drain = Promise.allSettled([
      engine.evalChain,
      smartMeter.syncPromise || Promise.resolve(),
    ]);
    await Promise.race([drain, new Promise((r) => setTimeout(r, 3000))]);

    server.close(() => {
      clearTimeout(forceExitTimer);
      try { db.close(); } catch {}
      process.exit(0);
    });
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
