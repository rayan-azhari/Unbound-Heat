import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  ThermostatDB,
  encryptBackupPayloadAsync,
  decryptBackupPayloadAsync,
  createEncryptedNdjsonStream,
  decryptNdjsonStreamBuffer,
} from "./db.mjs";
import { ThermostatHub } from "./thermostat-hub.mjs";
import { WeatherService } from "./weather.mjs";
import { PresenceService } from "./presence.mjs";
import { NotificationService } from "./notifications.mjs";
import { EnergyCostService, simulateFlowTemperature } from "./energy.mjs";
import { computeWhatIfReplay } from "./insights.mjs";
import { GridCarbonService } from "./grid.mjs";
import { SmartMeterService } from "./smart-meter.mjs";
import { HeatingAutomationEngine } from "./automation.mjs";
import { suggestLocaleForCountry } from "./units.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_PUBLIC_DIR = path.join(ROOT_DIR, "public");
const SESSION_COOKIE_NAME = "uh_session";
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SSE_CLIENTS = 32;
const MAX_SSE_PER_IP = 6;
const MAX_SSE_BACKPRESSURE_BYTES = 256 * 1024;
const MAX_RATE_LIMITER_KEYS = 2048;
const HA_SUPERVISOR_IPS = new Set(["172.30.32.2", "::ffff:172.30.32.2"]);
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'";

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
    "Permissions-Policy": "geolocation=(), microphone=(), camera=(self)",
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
  if (!raw) return null;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return null;
    const after = raw.slice(end + 1);
    if (after) {
      if (!/^:\d{1,5}$/.test(after)) return null;
      const portNum = Number(after.slice(1));
      if (portNum < 1 || portNum > 65535) return null;
    }
    const bracketHost = raw.slice(0, end + 1);
    try {
      new URL(`http://${bracketHost}`);
    } catch {
      return null;
    }
    return bracketHost;
  }
  const m = raw.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  if (m[2] && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return null;
  if (m[1].startsWith(".") || m[1].endsWith(".") || m[1].includes("..")) return null;
  try {
    new URL(`http://${m[1]}`);
  } catch {
    return null;
  }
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

export function isHostAllowed(hostHeader, extraAllowedHosts = new Set(), { allowAnyValidHost = false } = {}) {
  if (!hostHeader || !String(hostHeader).trim()) {
    return { ok: false, status: 400, reason: "Missing Host header" };
  }
  const hostname = parseHostnameFromHostHeader(hostHeader);
  if (hostname === null) return { ok: false, status: 400, reason: "Invalid Host header" };
  if (
    allowAnyValidHost ||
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

function readRawBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        fail(httpError(413, "Payload too large"));
        // Stop reading unbounded payloads immediately
        req.pause();
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0));
    });

    req.on("error", (err) => fail(err));
  });
}

async function readJsonBody(req, maxBytes = 512 * 1024) {
  let buf = await readRawBody(req, maxBytes);
  if (buf.length === 0) return {};
  const encoding = String(req.headers["content-encoding"] || "").trim().toLowerCase();
  if (encoding === "gzip") {
    try {
      buf = zlib.gunzipSync(buf, { maxOutputLength: Math.min(250 * 1024 * 1024, maxBytes * 4) });
    } catch {
      throw httpError(400, "Invalid gzip body");
    }
  } else if (encoding && encoding !== "identity") {
    throw httpError(415, "Unsupported Content-Encoding");
  }
  const raw = buf.toString("utf8");
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, "Invalid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw httpError(400, "JSON object required");
  }
  return parsed;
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

function createRateLimiter(maxRequests, windowMs, maxKeys = MAX_RATE_LIMITER_KEYS) {
  const hits = new Map();
  return function allow(key) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = hits.get(key) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      hits.delete(key);
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.delete(key);
    hits.set(key, recent);
    if (hits.size > maxKeys) {
      for (const [k, v] of hits.entries()) {
        if (v.every((ts) => ts <= cutoff)) hits.delete(k);
        if (hits.size <= maxKeys) break;
      }
      while (hits.size > maxKeys) {
        const oldestKey = hits.keys().next().value;
        if (oldestKey === undefined) break;
        hits.delete(oldestKey);
      }
    }
    return true;
  };
}

function normalizeIp(ip) {
  const s = String(ip || "").trim();
  if (s.startsWith("::ffff:")) return s.slice(7);
  return s;
}

function buildTrustedProxiesSet(trustedProxiesOpt = null, { includeHaSupervisor = false } = {}) {
  const raw = trustedProxiesOpt ?? process.env.TRUSTED_PROXIES ?? "";
  const set = new Set(includeHaSupervisor ? [...LOOPBACK_IPS, ...HA_SUPERVISOR_IPS] : [...LOOPBACK_IPS]);
  for (const ip of String(raw).split(",")) {
    const clean = ip.trim();
    if (clean) {
      set.add(clean);
      set.add(normalizeIp(clean));
    }
  }
  return set;
}

function getClientIp(req, trustedProxies) {
  const remoteRaw = req.socket?.remoteAddress || "unknown";
  const remoteNorm = normalizeIp(remoteRaw);
  const isTrustedProxy = trustedProxies.has(remoteRaw) || trustedProxies.has(remoteNorm);
  if (!isTrustedProxy) {
    return remoteNorm || "unknown";
  }
  // Right-to-left XFF parsing: take the rightmost IP that is not itself a trusted proxy
  const xffHeader = String(req.headers["x-forwarded-for"] || "");
  if (xffHeader) {
    const hops = xffHeader.split(",").map((s) => normalizeIp(s)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!trustedProxies.has(hops[i])) {
        return hops[i];
      }
    }
    if (hops.length > 0) return hops[0];
  }
  return remoteNorm || "unknown";
}

function isTrustedHaIngressRequest(req, trustedHaIps = HA_SUPERVISOR_IPS) {
  const remoteRaw = req.socket?.remoteAddress || "";
  const remoteNorm = normalizeIp(remoteRaw);
  const isHaPeer = trustedHaIps.has(remoteRaw) || trustedHaIps.has(remoteNorm);
  const ingressPath = String(req.headers["x-ingress-path"] || "").trim();
  if (!isHaPeer || !ingressPath) return { active: false, path: "/" };
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(ingressPath) || ingressPath.includes("..")) {
    return { active: false, path: "/" };
  }
  return { active: true, path: ingressPath };
}

function hostMatchesUrl(allowedHosts, protocol, targetHost) {
  if (!targetHost || allowedHosts.size === 0) return false;
  for (const h of allowedHosts) {
    if (h === targetHost) return true;
    try {
      if (new URL(`${protocol}//${h}`).host.toLowerCase() === targetHost) return true;
    } catch {}
  }
  return false;
}

export function isSameOriginAllowed(
  req,
  { allowForwardedHost = false, allowAnyValidForwardedHost = false, extraAllowedHosts = new Set() } = {}
) {
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;

  const allowedHosts = new Set();
  const reqHost = String(req.headers.host || "").trim().toLowerCase();
  if (reqHost) allowedHosts.add(reqHost);
  if (allowForwardedHost) {
    const rawXfh = String(req.headers["x-forwarded-host"] || "");
    const firstXfh = rawXfh.split(",")[0]?.trim().toLowerCase();
    if (firstXfh && isHostAllowed(firstXfh, extraAllowedHosts, { allowAnyValidHost: allowAnyValidForwardedHost }).ok) {
      allowedHosts.add(firstXfh);
    }
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
      return hostMatchesUrl(allowedHosts, originUrl.protocol, originUrl.host.toLowerCase());
    } catch {
      return false;
    }
  }

  const referer = req.headers.referer;
  if (referer) {
    try {
      const refUrl = new URL(referer);
      if (refUrl.protocol !== "http:" && refUrl.protocol !== "https:") return false;
      return hostMatchesUrl(allowedHosts, refUrl.protocol, refUrl.host.toLowerCase());
    } catch {
      return false;
    }
  }

  return true;
}

function hasAcceptableJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "").trim().toLowerCase();
  const hasBody = Number(req.headers["content-length"] || 0) > 0 || Boolean(req.headers["transfer-encoding"]);
  if (!ct) return !hasBody;
  return ct.startsWith("application/json");
}

function hasAcceptableBackupRestoreContentType(req) {
  const ct = String(req.headers["content-type"] || "").trim().toLowerCase();
  const hasBody = Number(req.headers["content-length"] || 0) > 0 || Boolean(req.headers["transfer-encoding"]);
  if (!ct) return !hasBody;
  return (
    ct.startsWith("application/json") ||
    ct.startsWith("application/x-ndjson") ||
    ct.startsWith("application/octet-stream") ||
    ct.startsWith("application/gzip") ||
    ct.startsWith("text/plain")
  );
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
        hourCycle: "h23",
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
        hourCycle: "h23",
      }).formatToParts(d);
    }
  };
}

function getLocalDateStr(timeZone = "Europe/London", nowMs = Date.now()) {
  const p = makeLocalFormatter(timeZone)(new Date(nowMs));
  const val = (t) => p.find((x) => x.type === t)?.value || "01";
  return `${val("year")}-${val("month")}-${val("day")}`;
}

// Two-pass DST-safe convergence for local midnight (exact 23h / 25h UK DST day bounds)
function getLocalMidnightFromParts(year, month, day, formatParts) {
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = targetUtc;
  for (let pass = 0; pass < 3; pass++) {
    const gp = formatParts(new Date(guess));
    const gVal = (t) => Number(gp.find((x) => x.type === t)?.value || 0);
    const guessAsUtc = Date.UTC(gVal("year"), gVal("month") - 1, gVal("day"), gVal("hour") % 24, gVal("minute"), gVal("second"));
    const diffMs = targetUtc - guessAsUtc;
    if (diffMs === 0) break;
    guess += diffMs;
  }
  return guess;
}

function getLocalMidnightMs(timeZone = "Europe/London", nowMs = Date.now()) {
  const formatParts = makeLocalFormatter(timeZone);
  const p = formatParts(new Date(nowMs));
  const val = (t) => Number(p.find((x) => x.type === t)?.value || 0);
  return getLocalMidnightFromParts(val("year"), val("month"), val("day"), formatParts);
}

export function getLocalDayBoundsMs(dateStr, timeZone = "Europe/London") {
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
  const thermostatConnected = Boolean(matter?.connected);
  const matterConnected = typeof matter?.isMatterConnected === "function"
    ? matter.isMatterConnected()
    : thermostatConnected;
  const lines = [
    "# HELP unbound_heat_uptime_seconds Process uptime in seconds.",
    "# TYPE unbound_heat_uptime_seconds gauge",
    `unbound_heat_uptime_seconds ${Math.floor(process.uptime())}`,
    "# HELP unbound_heat_thermostat_connected Whether the active thermostat driver is connected (1/0).",
    "# TYPE unbound_heat_thermostat_connected gauge",
    `unbound_heat_thermostat_connected ${thermostatConnected ? 1 : 0}`,
    "# HELP unbound_heat_matter_connected Whether the Matter WS client is connected (1/0).",
    "# TYPE unbound_heat_matter_connected gauge",
    `unbound_heat_matter_connected ${matterConnected ? 1 : 0}`,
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
    const stats = db.getDbStats({ useCache: true });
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
      "# HELP unbound_heat_energy_24h_estimated_cost Estimated 24h heating cost in local currency.",
      "# TYPE unbound_heat_energy_24h_estimated_cost gauge",
      `unbound_heat_energy_24h_estimated_cost ${status.energy24h.estCost}`
    );
  }

  return lines.join("\n") + "\n";
}

function writeWithBackpressure(res, chunk) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onClose);
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onClose);
  });
}

export function resolveInitialBootDriver({
  hasSavedConfig = false,
  envDriver = "",
  envMatterWsUrl = "",
  haOptions = {},
  hasHaOptions = false,
  hasSupervisorToken = false,
} = {}) {
  if (hasSavedConfig) {
    return { driver: null, enableHaBridge: false };
  }
  const VALID_DRIVERS = new Set(["matter", "ha_climate", "mqtt_climate", "hybrid", "simulated"]);
  const normEnv = String(envDriver || "").trim().toLowerCase();
  if (VALID_DRIVERS.has(normEnv)) {
    return {
      driver: normEnv,
      enableHaBridge: normEnv === "ha_climate" || normEnv === "hybrid",
    };
  }
  if (hasHaOptions) {
    const rawOpt = String(haOptions?.thermostat_driver || "auto").trim().toLowerCase();
    if (VALID_DRIVERS.has(rawOpt)) {
      return {
        driver: rawOpt,
        enableHaBridge: rawOpt === "ha_climate" || rawOpt === "hybrid",
      };
    }
    // "auto": use Home Assistant Supervisor discovery when no Matter server URL is configured
    const configuredMatterWs = String(haOptions?.matter_ws_url || envMatterWsUrl || "").trim();
    if (!configuredMatterWs) {
      return { driver: "ha_climate", enableHaBridge: true };
    }
    return { driver: "matter", enableHaBridge: Boolean(hasSupervisorToken) };
  }
  return { driver: null, enableHaBridge: false };
}

export function createAppServer({
  db,
  matter,
  weather,
  presence,
  engine,
  notifications = null,
  grid = null,
  smartMeter = null,
  publicDir = DEFAULT_PUBLIC_DIR,
  apiToken = "",
  allowedHosts = null,
  trustedProxies = null,
  trustedHaIps = null,
  haAddonMode = false,
}) {
  const notifService = notifications || engine.notifications || null;
  const gridService = grid || engine.grid || null;
  const smartMeterService = smartMeter || engine.smartMeter || null;
  const resolvedPublicDir = path.resolve(publicDir);
  const resolvedPublicDirReal = fs.existsSync(resolvedPublicDir) ? fs.realpathSync(resolvedPublicDir) : resolvedPublicDir;

  const extraHosts = new Set(
    String(allowedHosts ?? process.env.ALLOWED_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const isHaAddon = Boolean(haAddonMode);
  const trustedProxySet = buildTrustedProxiesSet(trustedProxies, {
    includeHaSupervisor: isHaAddon || Boolean(trustedHaIps),
  });
  const haIpSet = trustedHaIps ? new Set(trustedHaIps) : (isHaAddon ? HA_SUPERVISOR_IPS : new Set());

  const sessionSecret = apiToken
    ? crypto.createHmac("sha256", apiToken).update("unbound-heat-session-v2").digest()
    : crypto.randomBytes(32);

  const loginLimiter = createRateLimiter(10, 5 * 60 * 1000);
  const authFailureLimiter = createRateLimiter(25, 5 * 60 * 1000);
  const arrivalLimiter = createRateLimiter(20, 5 * 60 * 1000);
  const backupLimiter = createRateLimiter(8, 5 * 60 * 1000);
  const lastAuthAuditByIp = new Map();

  function getCurrentSessionEpoch() {
    return typeof db?.getSessionEpoch === "function" ? db.getSessionEpoch() : 1;
  }

  function signSessionCookie() {
    const epoch = getCurrentSessionEpoch();
    const exp = Date.now() + SESSION_MAX_AGE_MS;
    const payload = `${epoch}.${exp}`;
    const sig = crypto.createHmac("sha256", sessionSecret).update(payload).digest("hex");
    return `${payload}.${sig}`;
  }

  function hasValidSessionCookie(req) {
    if (!apiToken) return false;
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[SESSION_COOKIE_NAME];
    if (!raw) return false;
    const parts = raw.split(".");
    if (parts.length !== 3) return false;
    const [epochStr, expStr, sig] = parts;
    const epoch = Number(epochStr);
    const exp = Number(expStr);
    if (!Number.isInteger(epoch) || epoch !== getCurrentSessionEpoch()) return false;
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac("sha256", sessionSecret).update(`${epochStr}.${expStr}`).digest("hex");
    return timingSafeEqualsStr(sig, expected);
  }

  // Header & cookie auth ONLY (query-string ?token= intentionally dropped so secrets never leak in logs/Referrer)
  function isRequestMasterAuth(req) {
    if (!apiToken) return false;
    if (hasValidSessionCookie(req)) return true;
    const authHeader = String(req.headers.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    return Boolean(bearer && timingSafeEqualsStr(bearer, apiToken));
  }

  function isSecureRequest(req) {
    if (req.socket?.encrypted) return true;
    const remoteRaw = req.socket?.remoteAddress || "";
    const remoteNorm = normalizeIp(remoteRaw);
    const fromTrustedProxy = trustedProxySet.has(remoteRaw) || trustedProxySet.has(remoteNorm);
    return fromTrustedProxy && String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  }

  function logFailedAuth(ip, pathname) {
    const now = Date.now();
    const prev = lastAuthAuditByIp.get(ip) || 0;
    if (now - prev < 30 * 1000) return;
    lastAuthAuditByIp.delete(ip);
    lastAuthAuditByIp.set(ip, now);
    if (lastAuthAuditByIp.size > 512) {
      const oldest = lastAuthAuditByIp.keys().next().value;
      if (oldest !== undefined) lastAuthAuditByIp.delete(oldest);
    }
    console.warn(`[security] Unauthorised request to ${pathname} from ${ip}`);
    try {
      db.logEvent("security", "Unauthorised API access blocked", `${pathname} from ${ip}`);
    } catch {}
  }

  const sseClients = new Set();
  const sseTimers = new Map();
  const sseIpByRes = new Map();
  const sseCountByIp = new Map();
  let broadcastTimer = null;

  function dropSseClient(res) {
    const t = sseTimers.get(res);
    if (t) clearInterval(t);
    sseTimers.delete(res);
    if (sseClients.delete(res)) {
      const ip = sseIpByRes.get(res);
      sseIpByRes.delete(res);
      if (ip) {
        const next = (sseCountByIp.get(ip) || 1) - 1;
        if (next <= 0) sseCountByIp.delete(ip);
        else sseCountByIp.set(ip, next);
      }
    }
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
    broadcastTimer.unref?.();
  }

  engine.on("update", scheduleBroadcast);
  presence.on("update", scheduleBroadcast);
  weather.on("update", scheduleBroadcast);
  gridService?.on?.("update", scheduleBroadcast);
  smartMeterService?.on?.("update", scheduleBroadcast);

  function serveStatic(reqPath, req, res, headOnly = false) {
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
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const baseHeaders = applySecurityHeaders({
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      ETag: etag,
      "Cache-Control": [".html", ".js", ".mjs", ".css"].includes(ext) ? "no-cache" : "public, max-age=3600",
    });
    if (req?.headers?.["if-none-match"] === etag) {
      res.writeHead(304, applySecurityHeaders({ ETag: etag, "Cache-Control": baseHeaders["Cache-Control"] }));
      res.end();
      return;
    }
    res.writeHead(200, baseHeaders);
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
    // Strip query string immediately so secrets never hit logs even if early parsing throws
    let pathname = String(req.url || "/").split("?")[0];
    try {
      const remoteRaw = req.socket?.remoteAddress || "";
      const remoteNorm = normalizeIp(remoteRaw);
      const haIngress = isTrustedHaIngressRequest(req, haIpSet);
      const fromTrustedProxy = trustedProxySet.has(remoteRaw) || trustedProxySet.has(remoteNorm) || haIngress.active;
      const sameOriginOpts = {
        allowForwardedHost: fromTrustedProxy,
        allowAnyValidForwardedHost: haIngress.active,
        extraAllowedHosts: extraHosts,
      };

      const hostCheck = isHostAllowed(req.headers.host, extraHosts, { allowAnyValidHost: haIngress.active });
      if (!hostCheck.ok) {
        return sendJson(res, hostCheck.status, { error: hostCheck.reason });
      }

      const url = new URL(req.url || "/", `http://${hostCheck.hostname || "localhost"}`);
      pathname = url.pathname;
      const isApi = pathname.startsWith("/api/");
      const isMutating = ["POST", "PUT", "DELETE", "PATCH"].includes(req.method);
      const clientIp = getClientIp(req, trustedProxySet);
      const cookiePath = haIngress.active ? haIngress.path : "/";

      // Unauthenticated liveness probe (zero DB scan; returns 503 if SQLite integrity check failed)
      if (req.method === "GET" && pathname === "/healthz") {
        const dbOk = engine.dbIntegrity?.ok !== false;
        const thermostatDriver = engine.getConfig?.()?.thermostat?.driver || "matter";
        const thermostatConnected = Boolean(matter?.connected);
        const matterConnected = typeof matter?.isMatterConnected === "function"
          ? matter.isMatterConnected()
          : thermostatConnected;
        return sendJson(res, dbOk ? 200 : 503, {
          ok: dbOk,
          uptimeSec: Math.floor(process.uptime()),
          thermostatDriver,
          thermostatConnected,
          matterConnected,
          dbIntegrity: dbOk,
        });
      }

      // Home Assistant Add-on LAN guard: host_network: true binds :8080 on all interfaces, so when
      // running as an HA Add-on without api_token, block direct non-Ingress LAN access!
      const isLoopbackPeer = LOOPBACK_IPS.has(remoteRaw) || LOOPBACK_IPS.has(remoteNorm);
      const haAddonLanBlocked = isHaAddon && !apiToken && !haIngress.active && !isLoopbackPeer;

      // Auth session status (cookie-only check — never acts as a Bearer-token oracle)
      if (req.method === "GET" && pathname === "/api/auth/status") {
        const cookieAuthed = apiToken ? hasValidSessionCookie(req) : !haAddonLanBlocked;
        return sendJson(res, 200, {
          authRequired: Boolean(apiToken) || haAddonLanBlocked,
          authenticated: cookieAuthed,
          haIngress: haIngress.active,
          lanUnprotected: !apiToken && !haIngress.active && !isHaAddon,
        });
      }

      if (req.method === "POST" && pathname === "/api/auth/login") {
        if (!isSameOriginAllowed(req, sameOriginOpts)) {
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
        const secureAttr = isSecureRequest(req) ? "; Secure" : "";
        const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(signSessionCookie())}; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}${secureAttr}`;
        return sendJson(res, 200, { ok: true, authRequired: true }, { "Set-Cookie": cookie });
      }

      if (req.method === "POST" && pathname === "/api/auth/logout") {
        if (!isSameOriginAllowed(req, sameOriginOpts)) {
          return sendJson(res, 403, { error: "Cross-origin request blocked" });
        }
        if (!apiToken || isRequestMasterAuth(req)) {
          db?.bumpSessionEpoch?.();
        }
        const secureAttr = isSecureRequest(req) ? "; Secure" : "";
        const cookie = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=0${secureAttr}`;
        return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
      }

      // Check auth for /api/* and /metrics (headers/cookie ONLY — no query-string secrets)
      const isPresenceWebhook = req.method === "POST" && (pathname === "/api/presence/arriving" || pathname === "/api/presence/geofence");
      const configuredWebhookSecret = String(engine.getConfig()?.presence?.arrivalWebhookSecret || "").trim();
      const providedWebhookSecret = String(req.headers["x-webhook-secret"] || "").trim();
      const hasValidWebhookSecret = Boolean(
        isPresenceWebhook && configuredWebhookSecret && timingSafeEqualsStr(providedWebhookSecret, configuredWebhookSecret)
      );
      const isMasterAuthorized = apiToken ? isRequestMasterAuth(req) : false;

      if ((isApi || pathname === "/metrics") && ((apiToken && !hasValidWebhookSecret && !isMasterAuthorized) || (haAddonLanBlocked && !hasValidWebhookSecret))) {
        if (!authFailureLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many failed authentication attempts. Try again later." });
        }
        logFailedAuth(clientIp, pathname);
        return sendJson(res, 401, {
          error: haAddonLanBlocked
            ? "Direct LAN access disabled in Home Assistant Add-on mode without api_token (use HA Ingress or set api_token)"
            : "Unauthorised",
        });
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
      if (isApi && isMutating && !hasValidWebhookSecret && !isSameOriginAllowed(req, sameOriginOpts)) {
        return sendJson(res, 403, { error: "Cross-origin request blocked" });
      }

      // Enforce Content-Type on mutating API requests (backup restore accepts NDJSON/octet-stream/gzip as well as JSON)
      const isBackupRestore = req.method === "POST" && pathname === "/api/backup/restore";
      if (isApi && isMutating) {
        const okCt = isBackupRestore ? hasAcceptableBackupRestoreContentType(req) : hasAcceptableJsonContentType(req);
        if (!okCt) {
          return sendJson(res, 415, { error: "Content-Type must be application/json" });
        }
      }

      // --- Server-Sent Events (per-IP cap + full socket cleanup) ---
      if (req.method === "GET" && pathname === "/api/events") {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          return sendJson(res, 503, { error: "Too many live stream clients connected" });
        }
        if ((sseCountByIp.get(clientIp) || 0) >= MAX_SSE_PER_IP) {
          return sendJson(res, 429, { error: "Too many live stream connections from this client" });
        }
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        }));
        res.write(`data: ${JSON.stringify(engine.getFullStatus())}\n\n`);
        sseClients.add(res);
        sseIpByRes.set(res, clientIp);
        sseCountByIp.set(clientIp, (sseCountByIp.get(clientIp) || 0) + 1);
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
        keepAlive.unref?.();
        sseTimers.set(res, keepAlive);
        const onDrop = () => dropSseClient(res);
        req.on("close", onDrop);
        res.on("close", onDrop);
        res.on("error", onDrop);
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
        const thermostatDriver = engine.getConfig?.()?.thermostat?.driver || "matter";
        const thermostatConnected = Boolean(matter?.connected);
        const matterConnected = typeof matter?.isMatterConnected === "function"
          ? matter.isMatterConnected()
          : thermostatConnected;
        return sendJson(res, 200, {
          generatedAt: new Date().toISOString(),
          version: pkgVersion,
          pwaCache: status.pwaCache || null,
          nodeVersion: process.version,
          platform: process.platform,
          uptimeSec: Math.floor(process.uptime()),
          memory: process.memoryUsage(),
          thermostatDriver,
          thermostatConnected,
          matterConnected,
          dbStats,
          dbIntegrity: engine.dbIntegrity,
          watchdog: status.watchdog,
          recentEvents: db.getRecentEvents(40),
          config: engine.getPublicConfig(),
        });
      }

      // Authoritative EN 442 + condensing efficiency flow-temperature simulator (single source of truth for UI)
      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/simulate/flow") {
        const body = req.method === "POST" ? await readJsonBody(req) : {};
        const simFlowParam = req.method === "POST" ? body.flowTempC : url.searchParams.get("flowTempC");
        const simFlowC = finiteNumberOrNull(simFlowParam);
        if (simFlowC === null || Number.isNaN(simFlowC)) {
          return sendJson(res, 400, { error: "Finite flowTempC number required" });
        }
        const cfg = engine.getConfig();
        const thermal = engine.getEffectiveThermalRates();
        const primaryId = engine.getPrimaryNodeId();
        const primaryState = engine.getRoomState(primaryId);
        const energy7d = typeof engine.getEnergySummary === "function"
          ? engine.getEnergySummary(168, primaryId)
          : null;
        const roomTempParam = finiteNumberOrNull(req.method === "POST" ? body.roomTempC : url.searchParams.get("roomTempC"));
        const sim = simulateFlowTemperature({
          currentFlowC: cfg.flatProfile?.boilerFlowTempC ?? thermal.boilerFlowTempC ?? 58,
          simFlowC,
          currentHeatUpRate: thermal.heatUpRateCPerHour,
          coolDownRate: thermal.coolDownRateCPerHour,
          weeklyGasKwh: energy7d?.estKwh ?? 100,
          gasRatePence: cfg.energy?.unitRatePence ?? 6.24,
          controlType: cfg.energy?.boiler?.controlType ?? "relay_tpi",
          roomTempC: Number.isFinite(roomTempParam) ? roomTempParam : (primaryState?.temperatureC ?? 20),
          locale: cfg.locale,
        });
        return sendJson(res, 200, sim);
      }

      // v3.0.0 Pillar 8: 30-Day What-If Replay Coach
      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/simulate/what-if") {
        const body = req.method === "POST" ? await readJsonBody(req) : {};
        const pick = (k) => (req.method === "POST" ? body[k] : url.searchParams.get(k));
        const deltaTargetC = finiteNumberOrNull(pick("deltaTargetC")) ?? 0;
        const simFlowTempC = finiteNumberOrNull(pick("flowTempC"));
        const awaySetbackC = finiteNumberOrNull(pick("awaySetbackC"));
        const cfg = engine.getConfig();
        const primaryId = engine.getPrimaryNodeId();
        const readings30d = db.getReadingsSince(Date.now() - 30 * 86400000, 15000, primaryId);
        const replay = computeWhatIfReplay({
          readings: readings30d,
          flatProfile: engine.getEffectiveFlatProfile(),
          energyCfg: { ...cfg.energy, awayC: cfg.temperatures?.awayC ?? 16 },
          deltaTargetC,
          simFlowTempC,
          awaySetbackC,
          locale: cfg.locale,
        });
        return sendJson(res, 200, replay);
      }

      // Optimal Settings Advisor (unified physics + eMPC + VTT + tariff recommendations)
      if (req.method === "GET" && pathname === "/api/advisor") {
        const advisor = typeof engine.getOptimalSettingsAdvisor === "function"
          ? engine.getOptimalSettingsAdvisor()
          : { available: false, recommendations: [] };
        return sendJson(res, 200, advisor);
      }

      if (req.method === "POST" && pathname === "/api/advisor/apply") {
        const body = await readJsonBody(req);
        try {
          const out = await engine.applyOptimalAdvisorItem(body.id);
          return sendJson(res, 200, { ...out, status: engine.getFullStatus() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === "POST" && pathname === "/api/advisor/snooze") {
        const body = await readJsonBody(req);
        try {
          const out = engine.snoozeOptimalAdvisorItem(body.id, body.days ?? 14);
          return sendJson(res, 200, { ...out, status: engine.getFullStatus() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === "POST" && pathname === "/api/advisor/reset-snooze") {
        engine.resetOptimalAdvisorSnoozes();
        return sendJson(res, 200, { ok: true, status: engine.getFullStatus() });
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
          ? engine.getEnergySummary(hours, nodeId, { readings: energyReadings, summary, sinceMs, untilMs })
          : null;
        const thermal = typeof engine.getEffectiveThermalRates === "function"
          ? engine.getEffectiveThermalRates()
          : null;
        const smartMeterData = smartMeterService?.getMeteredSummary?.({ sinceMs, untilMs, hours, nodeId, thermal }) || null;
        const extras = typeof engine.getHistoryEnhancements === "function"
          ? engine.getHistoryEnhancements({ sinceMs, untilMs, hours, nodeId })
          : { boilerTelemetry: [], boilerPeriodStats: null, roomSeries: [] };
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
          boilerTelemetry: extras.boilerTelemetry,
          boilerPeriodStats: extras.boilerPeriodStats,
          roomSeries: extras.roomSeries,
        });
      }

      if (req.method === "GET" && pathname === "/api/analytics") {
        const rawDays = Number(url.searchParams.get("days") || 30);
        const days = Number.isFinite(rawDays) ? Math.max(7, Math.min(30, Math.round(rawDays))) : 30;
        const rawNode = Number(url.searchParams.get("nodeId") || engine.getPrimaryNodeId());
        const nodeId = Number.isFinite(rawNode) && rawNode > 0 ? Math.floor(rawNode) : engine.getPrimaryNodeId();
        const data = typeof engine.getAnalyticsDashboard === "function"
          ? engine.getAnalyticsDashboard({ days, nodeId })
          : { days, nodeId, dailyEnergy: [], pressureHistory: { points: [] }, energySignature: { available: false, points: [] }, empcScorecard: { runsCount: 0, runs: [] }, diurnalElec: { available: false, slots: [] }, occupancy: { distinctDays: 0, weekdayProb: null, weekendProb: null } };
        return sendJson(res, 200, data);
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
        const body = await readJsonBody(req);
        const result = engine.runPhysicsCalibration({ force: Boolean(body.force) });
        return sendJson(res, 200, { ...result, status: engine.getFullStatus() });
      }

      if (req.method === "GET" && pathname === "/api/empc/plan") {
        const rawHours = Number(url.searchParams.get("hours") || 24);
        const horizonHours = Number.isFinite(rawHours) ? Math.min(24, Math.max(4, rawHours)) : 24;
        const rawNodeId = url.searchParams.get("nodeId");
        const nodeId = rawNodeId != null && rawNodeId !== "" ? finiteNumberOrNull(rawNodeId) : null;
        if (Number.isNaN(nodeId) || (nodeId != null && (!Number.isInteger(nodeId) || nodeId <= 0))) {
          return sendJson(res, 400, { error: "Invalid nodeId" });
        }
        const plan = engine.computeEmpcPlan(nodeId ?? engine.getPrimaryNodeId(), {
          horizonHours,
          persistShadow: false,
          mutateCache: false,
        });
        return sendJson(res, 200, plan);
      }

      if (req.method === "POST" && pathname === "/api/empc/strategy") {
        const body = await readJsonBody(req);
        const carbonWeight = body.empcCarbonWeight != null ? finiteNumberOrNull(body.empcCarbonWeight) : null;
        if (Number.isNaN(carbonWeight)) {
          return sendJson(res, 400, { error: "Invalid empcCarbonWeight" });
        }
        const plan = await engine.setEmpcStrategy({
          strategy: body.strategy,
          empcPreset: body.empcPreset,
          empcCarbonWeight: carbonWeight,
        });
        return sendJson(res, 200, { ok: true, plan, status: engine.getFullStatus() });
      }

      if (req.method === "GET" && pathname === "/api/fdd") {
        const report = engine.evaluateFddDiagnostics(Date.now(), { force: true, notifyAcute: false });
        return sendJson(res, 200, report);
      }

      if (req.method === "GET" && pathname === "/api/bridges/status") {
        return sendJson(res, 200, engine.getBridgesStatus());
      }

      if (req.method === "GET" && pathname === "/api/bridges/ha/entities") {
        const rawDomains = String(url.searchParams.get("domains") || "").trim();
        const domains = rawDomains
          ? rawDomains.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 10)
          : undefined;
        try {
          const entities = await engine.haBridge.listEntities(domains);
          return sendJson(res, 200, { ok: true, entities });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === "POST" && pathname === "/api/thermostat/bindings") {
        const body = await readJsonBody(req);
        const out = await engine.saveThermostatBindings(body);
        return sendJson(res, 200, { ...out, status: engine.getFullStatus() });
      }

      if (req.method === "POST" && pathname === "/api/setup/exit-demo") {
        const body = await readJsonBody(req);
        try {
          const out = await engine.exitDemoMode(body);
          return sendJson(res, 200, { ...out, status: engine.getFullStatus() });
        } catch (err) {
          const isClientErr = /Not currently in Demo Mode|Invalid config/i.test(err.message || "");
          return sendJson(res, isClientErr ? 400 : 500, {
            error: isClientErr ? err.message : "Failed to exit Demo Mode",
          });
        }
      }

      if (req.method === "POST" && pathname === "/api/bridges/boiler/flow") {
        const body = await readJsonBody(req);
        const flowTempC = finiteNumberOrNull(body.flowTempC);
        if (flowTempC === null || Number.isNaN(flowTempC) || flowTempC < 30 || flowTempC > 80) {
          return sendJson(res, 400, { error: "flowTempC must be between 30 and 80" });
        }
        const out = await engine.boilerBus.setFlowTemperature(flowTempC);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (req.method === "POST" && pathname === "/api/bridges/octopus/sync") {
        const out = await engine.syncOctopusTariffs();
        return sendJson(res, out.ok ? 200 : 400, { ...out, status: engine.getFullStatus() });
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

      // Keyset-paginated backpressure-aware CSV export (scales cleanly to years of 2-min telemetry)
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
        await writeWithBackpressure(res, cols.join(",") + "\n");

        if (typeof db.iterateReadingsBatches === "function") {
          for (const batch of db.iterateReadingsBatches(nodeId, 2000)) {
            if (res.destroyed || res.writableEnded) break;
            let block = "";
            for (const r of batch) {
              block += [
                new Date(r.ts).toISOString(),
                r.ts, r.node_id ?? 1, r.indoor_c, r.target_c, r.humidity_pct,
                r.mode, r.heating_inferred, r.outdoor_c, r.apparent_c, r.wind_kmh, r.wind_dir,
                r.solar_wm2, r.presence_home, r.reason,
              ].map(csvCell).join(",") + "\n";
            }
            const ok = await writeWithBackpressure(res, block);
            if (!ok) break;
          }
        } else {
          const rowsIter = typeof db.iterateAllReadings === "function"
            ? db.iterateAllReadings(nodeId)
            : db.getAllReadings(nodeId);
          for (const r of rowsIter) {
            if (res.destroyed || res.writableEnded) break;
            const line = [
              new Date(r.ts).toISOString(),
              r.ts, r.node_id ?? 1, r.indoor_c, r.target_c, r.humidity_pct,
              r.mode, r.heating_inferred, r.outdoor_c, r.apparent_c, r.wind_kmh, r.wind_dir,
              r.solar_wm2, r.presence_home, r.reason,
            ].map(csvCell).join(",") + "\n";
            const ok = await writeWithBackpressure(res, line);
            if (!ok) break;
          }
        }
        if (!res.writableEnded) res.end();
        return;
      }

      // Redacted-only GET backup (secret-bearing backups require encrypted POST /api/backup)
      if (req.method === "GET" && pathname === "/api/backup") {
        if (url.searchParams.get("includeSecrets") === "true") {
          return sendJson(res, 400, {
            error: "Secret-bearing backups are encrypted-only. Use POST /api/backup with includeSecrets: true and a passphrase.",
          });
        }
        const wantStream = url.searchParams.get("format") === "ndjson";
        const dateTag = new Date().toISOString().slice(0, 10);
        if (wantStream && typeof db.exportBackupNdjsonStream === "function") {
          const ndjsonStream = db.exportBackupNdjsonStream({ includeSecrets: false });
          res.writeHead(200, applySecurityHeaders({
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename="unbound-heat-backup-${dateTag}.ndjson.gz"`,
            "Cache-Control": "no-store",
          }));
          try {
            await pipeline(ndjsonStream, zlib.createGzip({ level: 6 }), res);
          } catch (err) {
            if (!res.destroyed) res.destroy(err);
          }
          return;
        }
        const backup = db.exportBackup({ includeSecrets: false });
        res.writeHead(200, applySecurityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="unbound-heat-backup-${dateTag}.json"`,
          "Cache-Control": "no-store",
        }));
        return res.end(JSON.stringify(backup));
      }

      if (req.method === "POST" && pathname === "/api/backup") {
        if (!backupLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many backup requests. Try again shortly." });
        }
        const body = await readJsonBody(req);
        const includeSecrets = Boolean(body.includeSecrets);
        const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
        const format = String(body.format || "json").toLowerCase();
        if (includeSecrets && passphrase.length < 8) {
          return sendJson(res, 400, { error: "Passphrase (at least 8 characters) is required when includeSecrets is true" });
        }
        const dateTag = new Date().toISOString().slice(0, 10);

        if (format === "ndjson" && typeof db.exportBackupNdjsonStream === "function") {
          if (passphrase) {
            const encryptedStream = await createEncryptedNdjsonStream(
              db.exportBackupNdjsonStream({ includeSecrets }),
              passphrase
            );
            res.writeHead(200, applySecurityHeaders({
              "Content-Type": "application/octet-stream",
              "Content-Disposition": `attachment; filename="unbound-heat-backup-encrypted-${dateTag}.uhbak"`,
              "Cache-Control": "no-store",
            }));
            try {
              await pipeline(encryptedStream, res);
            } catch (err) {
              if (!res.destroyed) res.destroy(err);
            }
            return;
          }
          const ndjsonStream = db.exportBackupNdjsonStream({ includeSecrets: false });
          res.writeHead(200, applySecurityHeaders({
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename="unbound-heat-backup-${dateTag}.ndjson.gz"`,
            "Cache-Control": "no-store",
          }));
          try {
            await pipeline(ndjsonStream, zlib.createGzip({ level: 6 }), res);
          } catch (err) {
            if (!res.destroyed) res.destroy(err);
          }
          return;
        }

        const backup = db.exportBackup({ includeSecrets });
        if (passphrase) {
          const encrypted = await encryptBackupPayloadAsync(backup, passphrase);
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
        if (!backupLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many restore attempts. Try again shortly." });
        }
        if (String(req.headers["x-confirm-restore"] || "").toLowerCase() !== "true") {
          return sendJson(res, 400, { error: "Missing X-Confirm-Restore: true confirmation header" });
        }
        const rawBuf = await readRawBody(req, 250 * 1024 * 1024);
        if (rawBuf.length === 0) {
          return sendJson(res, 400, { error: "Empty backup payload" });
        }
        const hdrPassphrase = String(req.headers["x-backup-passphrase"] || "");
        let payload;

        // 1. Streaming binary encrypted NDJSON format (any "UHBK" magic routes through decryptNdjsonStreamBuffer for explicit version errors)
        if (rawBuf.length >= 4 && rawBuf.subarray(0, 4).toString("ascii") === "UHBK") {
          payload = await decryptNdjsonStreamBuffer(rawBuf, hdrPassphrase);
        } else {
          // 2. Gzipped plain NDJSON or JSON
          let workingBuf = rawBuf;
          const isGzipMagic = workingBuf.length >= 2 && workingBuf[0] === 0x1f && workingBuf[1] === 0x8b;
          const encoding = String(req.headers["content-encoding"] || "").trim().toLowerCase();
          if (encoding === "gzip" || isGzipMagic) {
            try {
              workingBuf = zlib.gunzipSync(workingBuf, { maxOutputLength: 200 * 1024 * 1024 });
            } catch {
              return sendJson(res, 400, { error: "Invalid gzip body" });
            }
          }
          const text = workingBuf.toString("utf8").trim();
          if (
            text.startsWith('{"type":"meta","format":"unbound-heat-backup-ndjson"') ||
            text.startsWith('{"type":"header"')
          ) {
            payload = text;
          } else {
            let parsed;
            try {
              parsed = JSON.parse(text);
            } catch {
              return sendJson(res, 400, { error: "Invalid JSON" });
            }
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
              return sendJson(res, 400, { error: "JSON object required" });
            }
            if (parsed.format === "unbound-heat-encrypted-backup") {
              const passphrase = hdrPassphrase || String(parsed.passphrase || "");
              payload = await decryptBackupPayloadAsync(parsed, passphrase);
            } else {
              payload = parsed;
            }
          }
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
        const durationMinutes = body.durationMinutes != null && body.durationMinutes !== ""
          ? finiteNumberOrNull(body.durationMinutes)
          : null;
        if (Number.isNaN(durationMinutes)) {
          return sendJson(res, 400, { error: "Invalid mode durationMinutes" });
        }
        await engine.setActiveMode(body.mode, {
          durationMinutes,
          until: body.until ?? null,
        });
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

      // Dashboard Pre-Arrival button (authenticated dashboard / HA-Ingress session + strict same-origin CSRF; no webhook secret required)
      if (req.method === "POST" && pathname === "/api/presence/heading-home") {
        if (!arrivalLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many arrival requests. Try again later." });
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
          person: body.person || "Dashboard",
        });
        return sendJson(res, 200, { ok: true, preArrival, status: engine.getFullStatus() });
      }

      // Pre-Arrival GPS webhook (strictly requires X-Webhook-Secret or master auth when secret configured; no X-Dashboard-Request bypass!)
      if (req.method === "POST" && pathname === "/api/presence/arriving") {
        if (!arrivalLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many arrival requests. Try again later." });
        }
        if (configuredWebhookSecret && !hasValidWebhookSecret && !isMasterAuthorized) {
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
        const webhookOnly = hasValidWebhookSecret && !isMasterAuthorized;
        if (webhookOnly) {
          return sendJson(res, 200, { ok: true, preArrival });
        }
        return sendJson(res, 200, { ok: true, preArrival, status: engine.getFullStatus() });
      }

      // Enter + Exit Geofence webhook (iOS Shortcuts / Home Assistant / OwnTracks)
      if (req.method === "POST" && pathname === "/api/presence/geofence") {
        if (!arrivalLimiter(clientIp)) {
          return sendJson(res, 429, { error: "Too many geofence requests. Try again later." });
        }
        if (configuredWebhookSecret && !hasValidWebhookSecret && !isMasterAuthorized) {
          logFailedAuth(clientIp, pathname);
          return sendJson(res, 401, { error: "Invalid or missing webhook secret" });
        }
        const body = await readJsonBody(req);
        const action = String(body.action || "").trim().toLowerCase();
        if (action !== "enter" && action !== "exit") {
          return sendJson(res, 400, { error: "action must be 'enter' or 'exit'" });
        }
        const minutesAway = finiteNumberOrNull(body.minutesAway);
        if (Number.isNaN(minutesAway)) {
          return sendJson(res, 400, { error: "Invalid minutesAway" });
        }
        const result = await engine.handleGeofenceWebhook({
          action,
          person: body.person || "Household",
          minutesAway: minutesAway ?? 0,
        });
        const webhookOnly = hasValidWebhookSecret && !isMasterAuthorized;
        if (webhookOnly) {
          return sendJson(res, 200, result);
        }
        return sendJson(res, 200, { ...result, status: engine.getFullStatus() });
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
              const locSug = suggestLocaleForCountry("GB", "Europe/London");
              return sendJson(res, 200, {
                city: pcJson.result.admin_district || pcJson.result.region || "London",
                postcode: pcJson.result.postcode,
                latitude: pcJson.result.latitude,
                longitude: pcJson.result.longitude,
                timezone: "Europe/London",
                countryCode: locSug.countryCode,
                suggestedCurrency: locSug.currency,
                suggestedTempUnit: locSug.tempUnit,
                suggestedTariffMode: locSug.tariffMode,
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
            const tz = first.timezone || "UTC";
            const locSug = suggestLocaleForCountry(first.country_code || "", tz);
            return sendJson(res, 200, {
              city: first.name,
              postcode: query,
              latitude: first.latitude,
              longitude: first.longitude,
              timezone: tz,
              countryCode: locSug.countryCode,
              suggestedCurrency: locSug.currency,
              suggestedTempUnit: locSug.tempUnit,
              suggestedTariffMode: locSug.tariffMode,
            });
          }
        }
        return sendJson(res, 404, { error: "Location not found" });
      }

      // --- Static PWA files ---
      if (req.method === "GET" || req.method === "HEAD") {
        return serveStatic(pathname, req, res, req.method === "HEAD");
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const isBadInput = /Invalid JSON|Payload too large|JSON object required|Invalid mode|Invalid config|Invalid room|Invalid holiday|Passphrase|encrypted backup|Incorrect backup|Unsupported Content-Encoding|Invalid gzip|Invalid Unbound Heat|Invalid NDJSON|Empty or invalid NDJSON|NDJSON backup line|Unsupported encrypted|Unsupported backup KDF/i.test(err.message || "");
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
  const HA_OPTIONS_PATH = process.env.HA_OPTIONS_PATH || "/data/options.json";
  const hasHaOptions = fs.existsSync(HA_OPTIONS_PATH);
  let haOptions = {};
  if (hasHaOptions) {
    try {
      haOptions = JSON.parse(fs.readFileSync(HA_OPTIONS_PATH, "utf8"));
    } catch {}
  }

  const DATA_DIR = process.env.DATA_DIR || (hasHaOptions ? path.dirname(HA_OPTIONS_PATH) : path.join(ROOT_DIR, "data"));
  const DB_PATH = path.join(DATA_DIR, "thermostat.db");
  // Prioritize HA add-on option port when running under Home Assistant Supervisor
  const PORT = Number((hasHaOptions && haOptions.port) ? haOptions.port : (process.env.PORT || 8080));
  const HOST = process.env.HOST || "0.0.0.0";
  const API_TOKEN = String(process.env.UNBOUND_HEAT_TOKEN || haOptions.api_token || "").trim();
  const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || haOptions.allowed_hosts || "").trim();

  const db = new ThermostatDB(DB_PATH);
  const hadSavedConfig = db.hasSavedConfig();
  let initialConfig = db.getConfig();
  const bootDriver = resolveInitialBootDriver({
    hasSavedConfig: hadSavedConfig,
    envDriver: process.env.THERMOSTAT_DRIVER || "",
    envMatterWsUrl: process.env.MATTER_WS_URL || "",
    haOptions,
    hasHaOptions,
    hasSupervisorToken: Boolean(process.env.SUPERVISOR_TOKEN),
  });
  if (bootDriver.driver) {
    initialConfig = db.saveConfig({
      ...initialConfig,
      thermostat: {
        ...initialConfig.thermostat,
        driver: bootDriver.driver,
      },
      ...(bootDriver.enableHaBridge
        ? { bridges: { ...initialConfig.bridges, ha: { ...initialConfig.bridges?.ha, enabled: true } } }
        : {}),
    });
  }
  const matterConfig = {
    ...initialConfig.matter,
    wsUrl: String(process.env.MATTER_WS_URL || haOptions.matter_ws_url || initialConfig.matter.wsUrl || "ws://127.0.0.1:5580/ws").trim(),
  };

  let engine = null;
  let weather = null;
  const getConfig = () => (engine ? engine.getConfig() : db.getConfig());
  const matter = new ThermostatHub({
    getConfig,
    matterConfig,
    getOutdoorTempC: () => weather?.getData?.()?.current?.tempC ?? 7.0,
  });

  weather = new WeatherService(getConfig);
  const presence = new PresenceService(getConfig, { db });
  const notifications = new NotificationService(getConfig, db);
  const energy = new EnergyCostService(getConfig, db);
  const grid = new GridCarbonService(getConfig);
  const smartMeter = new SmartMeterService({
    getConfig,
    saveConfig: (patch) => (engine ? engine.saveSmartMeterPatch(patch) : db.saveConfig(patch)),
    db,
    energyService: energy,
  });
  engine = new HeatingAutomationEngine({
    db,
    matter,
    weather,
    presence,
    notifications,
    energy,
    grid,
    smartMeter,
    haAddonMode: hasHaOptions,
  });

  matter.on("log", (m) => console.log(`[thermostat] ${m}`));
  matter.on("error_log", (m) => console.error(`[thermostat] ${m}`));
  weather.on("error_log", (m) => console.error(`[weather] ${m}`));
  grid.on("error_log", (m) => console.error(`[grid] ${m}`));
  smartMeter.on("error_log", (m) => console.error(`[smart-meter] ${m}`));

  const { server, closeAll } = createAppServer({
    db,
    matter,
    weather,
    presence,
    engine,
    notifications,
    grid,
    smartMeter,
    apiToken: API_TOKEN,
    allowedHosts: ALLOWED_HOSTS,
    haAddonMode: hasHaOptions,
  });

  server.on("error", (err) => {
    console.error(`[unbound-heat] HTTP server fatal error (${HOST}:${PORT}):`, err.message);
    try { db.close(); } catch {}
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    console.error("[unbound-heat] Unhandled rejection:", reason?.message || reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[unbound-heat] Uncaught exception:", err?.stack || err?.message || err);
    shutdown(1);
  });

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
  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[unbound-heat] Shutting down...");

    const forceExitTimer = setTimeout(() => {
      try { db.close(); } catch {}
      process.exit(exitCode);
    }, 5000);
    forceExitTimer.unref?.();

    // 1. Stop accepting new HTTP connections first
    const serverClosed = new Promise((resolve) => server.close(() => resolve()));

    // 2. Best-effort revert of temporary elevated setpoints & modulated boiler flow temp before stopping timers
    try {
      await Promise.race([engine.prepareShutdown?.() || Promise.resolve(), new Promise((r) => setTimeout(r, 1500))]);
    } catch {}

    // 3. Stop periodic timers so no new background work starts
    engine.stop();
    smartMeter.stop();
    grid.stop();
    energy.stop();
    presence.stop();
    weather.stop();

    // 3. Drain in-flight automation evaluations, smart-meter syncs, and presence scans (max 3s)
    const drain = Promise.allSettled([
      engine.evalChain,
      smartMeter.syncPromise || Promise.resolve(),
      presence.pollPromise || Promise.resolve(),
      presence.scanPromise || Promise.resolve(),
    ]);
    await Promise.race([drain, new Promise((r) => setTimeout(r, 3000))]);

    // 4. Disconnect Matter WebSocket and drop SSE/keep-alive HTTP sockets
    matter.stop();
    closeAll();
    await Promise.race([serverClosed, new Promise((r) => setTimeout(r, 1000))]);

    // 5. Final WAL checkpoint and clean SQLite close
    clearTimeout(forceExitTimer);
    try { db.checkpoint?.(); } catch {}
    try { db.close(); } catch {}
    process.exit(exitCode);
  }

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}
