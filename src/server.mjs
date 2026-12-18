import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ThermostatDB } from "./db.mjs";
import { MatterThermostatClient } from "./matter-client.mjs";
import { WeatherService } from "./weather.mjs";
import { PresenceService } from "./presence.mjs";
import { HeatingAutomationEngine } from "./automation.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

// Support Home Assistant Add-on options (/data/options.json) as well as env vars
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

// Initialise core services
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
engine = new HeatingAutomationEngine({ db, matter, weather, presence });

matter.on("log", (m) => console.log(`[matter] ${m}`));
matter.on("error_log", (m) => console.error(`[matter] ${m}`));
weather.on("error_log", (m) => console.error(`[weather] ${m}`));

// SSE subscribers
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

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 512 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(reqPath, res, headOnly = false) {
  const cleanPath = reqPath === "/" ? "/index.html" : reqPath;
  const safePath = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, "");
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end(headOnly ? undefined : "Not found");
    return;
  }

  const ext = path.extname(fullPath);
  const stat = fs.statSync(fullPath);
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": stat.size,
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

  try {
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
      const resDel = await engine.removeRoom(Number(delNodeMatch[1]));
      return sendJson(res, 200, { ...resDel, status: engine.getFullStatus() });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/(\d+)$/);
    if (req.method === "POST" && roomMatch) {
      const body = await readJsonBody(req);
      const room = await engine.updateRoomConfig(Number(roomMatch[1]), body);
      return sendJson(res, 200, { ok: true, room, status: engine.getFullStatus() });
    }

    if (req.method === "GET" && pathname === "/api/history") {
      const hours = Math.min(168, Math.max(1, Number(url.searchParams.get("hours") || 24)));
      const sinceMs = Date.now() - hours * 3600 * 1000;
      const readings = db.getReadingsSince(sinceMs, 500);
      const summary = db.getDailySummary(sinceMs);
      return sendJson(res, 200, { hours, summary, readings });
    }

    if (req.method === "GET" && pathname === "/api/activity") {
      const limit = Math.min(100, Math.max(5, Number(url.searchParams.get("limit") || 40)));
      return sendJson(res, 200, { events: db.getRecentEvents(limit) });
    }

    if (req.method === "POST" && pathname === "/api/target") {
      const body = await readJsonBody(req);
      if (typeof body.targetC !== "number") return sendJson(res, 400, { error: "targetC number required" });
      await engine.setManualTarget(body.targetC, body.holdMinutes, body.nodeId);
      return sendJson(res, 200, engine.getFullStatus());
    }

    if (req.method === "POST" && pathname === "/api/boost") {
      const body = await readJsonBody(req);
      await engine.startBoost({
        deltaC: body.deltaC != null ? Number(body.deltaC) : null,
        targetC: body.targetC != null ? Number(body.targetC) : null,
        minutes: Math.min(240, Math.max(5, Number(body.minutes || 30))),
        nodeId: body.nodeId != null ? Number(body.nodeId) : null,
      });
      return sendJson(res, 200, engine.getFullStatus());
    }

    if (req.method === "POST" && pathname === "/api/resume") {
      const body = await readJsonBody(req);
      await engine.cancelOverrides(body.nodeId != null ? Number(body.nodeId) : null);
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
    console.error(`[http] ${req.method} ${pathname} error:`, err.message);
    sendJson(res, 500, { error: err.message });
  }
});

// Boot services
matter.start();
weather.start();
presence.start();
engine.start();

server.listen(PORT, HOST, () => {
  console.log(`[unbound-heat] Listening on http://${HOST}:${PORT} (data: ${DATA_DIR})`);
});

function shutdown() {
  console.log("[unbound-heat] Shutting down...");
  engine.stop();
  presence.stop();
  weather.stop();
  matter.stop();
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
