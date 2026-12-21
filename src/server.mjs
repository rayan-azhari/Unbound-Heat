import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { ThermostatDB } from "./db.mjs";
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

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(new Error("JSON object required"));
        }
        resolve(parsed);
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function timingSafeEqualsStr(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isSameOriginAllowed(req) {
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site") return false;

  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients (curl/CLI) or same-origin requests without Origin
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost = String(req.headers.host || "").toLowerCase();
    return Boolean(reqHost && originHost === reqHost);
  } catch {
    return false;
  }
}

function finiteNumberOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function getLocalMidnightMs(timeZone = "Europe/London", nowMs = Date.now()) {
  const tz = timeZone || "UTC";
  const formatParts = (d) => {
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
  const p = formatParts(new Date(nowMs));
  const val = (t) => Number(p.find((x) => x.type === t)?.value || 0);
  const utcGuess = Date.UTC(val("year"), val("month") - 1, val("day"), 0, 0, 0);
  const gp = formatParts(new Date(utcGuess));
  const gVal = (t) => Number(gp.find((x) => x.type === t)?.value || 0);
  const guessAsUtc = Date.UTC(gVal("year"), gVal("month") - 1, gVal("day"), gVal("hour") % 24, gVal("minute"), gVal("second"));
  return utcGuess - (guessAsUtc - utcGuess);
}

export function createAppServer({ db, matter, weather, presence, engine, notifications = null, grid = null, smartMeter = null, publicDir = DEFAULT_PUBLIC_DIR, apiToken = "" }) {
  const notifService = notifications || engine.notifications || null;
  const gridService = grid || engine.grid || null;
  const smartMeterService = smartMeter || engine.smartMeter || null;
  const resolvedPublicDir = path.resolve(publicDir);
  const sseClients = new Set();
  let broadcastTimer = null;

  function scheduleBroadcast() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (sseClients.size === 0) return;
      const payload = `data: ${JSON.stringify(engine.getFullStatus())}\n\n`;
      for (const res of sseClients) {
        try {
          res.write(payload);
        } catch {
          sseClients.delete(res);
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
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(headOnly ? undefined : "Bad request");
      return;
    }

    const fullPath = path.resolve(resolvedPublicDir, "." + decoded);
    const rel = path.relative(resolvedPublicDir, fullPath);
    if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(headOnly ? undefined : "Not found");
      return;
    }

    const ext = path.extname(fullPath);
    const stat = fs.statSync(fullPath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-cache" : "public, max-age=3600",
    });
    if (headOnly) {
      res.end();
      return;
    }
    fs.createReadStream(fullPath).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const isApi = pathname.startsWith("/api/");
    const isMutating = ["POST", "PUT", "DELETE", "PATCH"].includes(req.method);

    try {
      // Optional Bearer / query token authentication for /api/*
      // Note: POST /api/presence/arriving also accepts scoped arrivalWebhookSecret for iOS Shortcuts / Tasker
      const isArrivalWebhook = req.method === "POST" && pathname === "/api/presence/arriving";
      const configuredWebhookSecret = String(engine.getConfig()?.presence?.arrivalWebhookSecret || "").trim();
      const providedWebhookSecret = String(req.headers["x-webhook-secret"] || url.searchParams.get("secret") || "").trim();
      const hasValidWebhookSecret = Boolean(
        isArrivalWebhook && configuredWebhookSecret && timingSafeEqualsStr(providedWebhookSecret, configuredWebhookSecret)
      );

      if (isApi && apiToken && !hasValidWebhookSecret) {
        const authHeader = String(req.headers.authorization || "");
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const queryTok = url.searchParams.get("token") || "";
        const provided = bearer || queryTok;
        if (!timingSafeEqualsStr(provided, apiToken)) {
          return sendJson(res, 401, { error: "Unauthorised" });
        }
      }

      // Same-origin / CSRF guard for all mutating API endpoints
      if (isApi && isMutating && !hasValidWebhookSecret && !isSameOriginAllowed(req)) {
        return sendJson(res, 403, { error: "Cross-origin request blocked" });
      }

      // --- Server-Sent Events ---
      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify(engine.getFullStatus())}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try { res.write(": keepalive\n\n"); } catch {}
        }, 25000);
        req.on("close", () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      // --- REST API ---
      if (req.method === "GET" && pathname === "/api/status") {
        return sendJson(res, 200, engine.getFullStatus());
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
        const room = await engine.updateRoomConfig(Number(roomMatch[1]), {
          name: body.name,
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
        const isToday = rangeParam === "today";
        const nowMs = Date.now();
        let sinceMs;
        let hours;
        if (isToday) {
          const tz = engine.getConfig?.()?.location?.timezone || "Europe/London";
          sinceMs = getLocalMidnightMs(tz, nowMs);
          hours = Number(Math.max(0.25, (nowMs - sinceMs) / 3600000).toFixed(2));
        } else {
          const rawHours = Number(url.searchParams.get("hours") || 24);
          hours = Number.isFinite(rawHours) ? Math.min(168, Math.max(1, rawHours)) : 24;
          sinceMs = nowMs - hours * 3600 * 1000;
        }
        const rawNode = Number(url.searchParams.get("nodeId") || engine.getPrimaryNodeId());
        const nodeId = Number.isFinite(rawNode) && rawNode > 0 ? Math.floor(rawNode) : engine.getPrimaryNodeId();
        const readings = db.getReadingsSince(sinceMs, 500, nodeId);
        const summary = db.getDailySummary(sinceMs, nodeId);
        const energy = typeof engine.getEnergySummary === "function"
          ? engine.getEnergySummary(hours, nodeId, { readings, summary })
          : null;
        const thermal = typeof engine.getEffectiveThermalRates === "function"
          ? engine.getEffectiveThermalRates()
          : null;
        const smartMeterData = smartMeterService?.getMeteredSummary?.({ sinceMs, hours, nodeId, thermal }) || null;
        return sendJson(res, 200, {
          range: isToday ? "today" : `${hours}h`,
          hours,
          sinceMs,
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
        const rows = db.getAllReadings(nodeId);
        const cols = [
          "timestamp_iso", "ts_ms", "node_id", "indoor_c", "target_c", "humidity_pct",
          "mode", "heating_inferred", "outdoor_c", "apparent_c", "wind_kmh", "wind_dir",
          "solar_wm2", "presence_home", "reason",
        ];
        const esc = (v) => {
          if (v === null || v === undefined) return "";
          const s = String(v);
          return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const lines = [cols.join(",")];
        for (const r of rows) {
          lines.push([
            new Date(r.ts).toISOString(),
            r.ts, r.node_id ?? 1, r.indoor_c, r.target_c, r.humidity_pct,
            r.mode, r.heating_inferred, r.outdoor_c, r.apparent_c, r.wind_kmh, r.wind_dir,
            r.solar_wm2, r.presence_home, r.reason,
          ].map(esc).join(","));
        }
        const dateTag = new Date().toISOString().slice(0, 10);
        const csv = lines.join("\n") + "\n";
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="unbound-heat-readings-${dateTag}.csv"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(csv);
      }

      if (req.method === "GET" && pathname === "/api/backup") {
        const backup = db.exportBackup();
        const dateTag = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="unbound-heat-backup-${dateTag}.json"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(JSON.stringify(backup));
      }

      if (req.method === "POST" && pathname === "/api/backup/restore") {
        if (String(req.headers["x-confirm-restore"] || "").toLowerCase() !== "true") {
          return sendJson(res, 400, { error: "Missing X-Confirm-Restore: true confirmation header" });
        }
        const body = await readJsonBody(req, 50 * 1024 * 1024);
        const counts = await engine.restoreBackup(body);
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
        if (configuredWebhookSecret && !hasValidWebhookSecret) {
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
        const query = String(body.query || "").trim();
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
      const status = /Invalid JSON|Payload too large|JSON object required|Invalid mode/.test(err.message) ? 400 : 500;
      console.error(`[http] ${req.method} ${pathname} error:`, err.message);
      sendJson(res, status, { error: err.message });
    }
  });

  function closeAll() {
    if (broadcastTimer) clearTimeout(broadcastTimer);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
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

  function shutdown() {
    console.log("[unbound-heat] Shutting down...");
    engine.stop();
    smartMeter.stop();
    grid.stop();
    energy.stop();
    presence.stop();
    weather.stop();
    matter.stop();
    closeAll();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
      process.exit(0);
    }, 1000).unref();
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
