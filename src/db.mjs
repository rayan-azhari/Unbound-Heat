import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CONFIG, deepMerge, validateConfigPatch, redactConfigSecrets } from "./config.mjs";

function finiteNumOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function encryptBackupPayload(backupObj, passphrase) {
  const pw = String(passphrase || "");
  if (pw.length < 8) {
    throw new Error("Backup passphrase must be at least 8 characters");
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pw, salt, 32);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(backupObj), "utf8"));
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: "unbound-heat-encrypted-backup",
    version: 1,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptBackupPayload(envelope, passphrase) {
  if (!envelope || envelope.format !== "unbound-heat-encrypted-backup" || envelope.version !== 1) {
    throw new Error("Invalid encrypted backup envelope");
  }
  const pw = String(passphrase || "");
  if (!pw) {
    throw new Error("Passphrase required to decrypt backup");
  }
  const salt = Buffer.from(String(envelope.salt || ""), "base64");
  const iv = Buffer.from(String(envelope.iv || ""), "base64");
  const tag = Buffer.from(String(envelope.tag || ""), "base64");
  const ciphertext = Buffer.from(String(envelope.ciphertext || ""), "base64");
  const key = crypto.scryptSync(pw, salt, 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  let gz;
  try {
    gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Incorrect backup passphrase or corrupted backup file");
  }
  const jsonText = zlib.gunzipSync(gz, { maxOutputLength: 200 * 1024 * 1024 }).toString("utf8");
  return JSON.parse(jsonText);
}

export class ThermostatDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_size_limit = 16777216;");
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS readings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        indoor_c REAL,
        target_c REAL,
        humidity_pct REAL,
        mode TEXT,
        heating_inferred INTEGER DEFAULT 0,
        outdoor_c REAL,
        apparent_c REAL,
        wind_kmh REAL,
        wind_dir INTEGER,
        solar_wm2 REAL,
        presence_home INTEGER,
        reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings(ts);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

      CREATE TABLE IF NOT EXISTS thermal_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,          -- 'heatup' or 'cooldown'
        rate_c_per_hr REAL NOT NULL,
        delta_t_c REAL NOT NULL,     -- indoor - outdoor
        wind_kmh REAL,
        solar_wm2 REAL,
        boiler_flow_c REAL
      );
      CREATE INDEX IF NOT EXISTS idx_thermal_ts ON thermal_samples(ts);

      CREATE TABLE IF NOT EXISTS meter_readings (
        fuel TEXT NOT NULL,
        ts INTEGER NOT NULL,
        kwh REAL NOT NULL,
        source TEXT DEFAULT 'glowmarkt',
        PRIMARY KEY (fuel, ts)
      );

      CREATE TABLE IF NOT EXISTS heating_totals (
        node_id INTEGER PRIMARY KEY,
        heating_ms INTEGER NOT NULL DEFAULT 0,
        last_ts INTEGER,
        last_heating INTEGER NOT NULL DEFAULT 0
      );
    `);

    // Safe forward-compatible migrations for existing databases
    this.ensureColumn("readings", "node_id", "INTEGER DEFAULT 1");
    this.ensureColumn("thermal_samples", "boiler_flow_c", "REAL");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_readings_node_ts ON readings(node_id, ts);");
    // Drop redundant duplicate index on meter_readings (already covered by PRIMARY KEY (fuel, ts))
    this.db.exec("DROP INDEX IF EXISTS idx_meter_fuel_ts;");

    const verRow = this.db.prepare("PRAGMA user_version;").get();
    const userVersion = Number(verRow?.user_version || 0);
    if (userVersion < 1) {
      this.db.exec("BEGIN");
      try {
        this.db.exec("UPDATE readings SET node_id = 1 WHERE node_id IS NULL;");
        this.rebuildHeatingTotals();
        this.db.exec("PRAGMA user_version = 1;");
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    }
  }

  ensureColumn(table, col, colDef) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${colDef};`);
    }
  }

  close() {
    try {
      this.checkpoint();
    } catch {}
    try {
      this.db.close();
    } catch {}
  }

  getRawEntry(key) {
    const row = this.db.prepare("SELECT value FROM config WHERE key = ?").get(String(key));
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }

  saveRawEntry(key, val) {
    this.db.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(key), JSON.stringify(val), Date.now());
  }

  getConfig() {
    const row = this.db.prepare("SELECT value FROM config WHERE key = 'main'").get();
    if (!row) {
      this.saveConfig(DEFAULT_CONFIG);
      return structuredClone(DEFAULT_CONFIG);
    }
    try {
      return deepMerge(DEFAULT_CONFIG, JSON.parse(row.value));
    } catch {
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  saveConfig(cfg) {
    const merged = deepMerge(DEFAULT_CONFIG, cfg);
    this.db.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES ('main', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(merged), Date.now());
    return merged;
  }

  getRuntimeState() {
    const row = this.db.prepare("SELECT value FROM config WHERE key = 'runtime'").get();
    if (!row) return { boost: null, manualHold: null, openWindow: null };
    try {
      return JSON.parse(row.value);
    } catch {
      return { boost: null, manualHold: null, openWindow: null };
    }
  }

  saveRuntimeState(runtime) {
    this.db.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES ('runtime', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(runtime), Date.now());
  }

  insertReading(r) {
    const ts = Number.isFinite(Number(r.ts)) ? Math.round(Number(r.ts)) : Date.now();
    const nodeId = Math.max(1, Math.floor(Number(r.node_id || 1)));
    const heating = r.heating_inferred ? 1 : 0;
    this.db.prepare(`
      INSERT INTO readings (
        ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
        outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ts,
      nodeId,
      r.indoor_c ?? null,
      r.target_c ?? null,
      r.humidity_pct ?? null,
      r.mode ?? null,
      heating,
      r.outdoor_c ?? null,
      r.apparent_c ?? null,
      r.wind_kmh ?? null,
      r.wind_dir ?? null,
      r.solar_wm2 ?? null,
      r.presence_home == null ? null : (r.presence_home ? 1 : 0),
      r.reason ?? null
    );
    this.updateHeatingTotalOnInsert(nodeId, ts, heating);
  }

  updateHeatingTotalOnInsert(nodeId, ts, heating) {
    const cur = this.db.prepare("SELECT heating_ms, last_ts FROM heating_totals WHERE node_id = ?").get(nodeId);
    if (!cur) {
      this.db.prepare("INSERT INTO heating_totals (node_id, heating_ms, last_ts, last_heating) VALUES (?, 0, ?, ?)").run(nodeId, ts, heating);
      return;
    }
    if (cur.last_ts != null && ts >= cur.last_ts) {
      const dt = heating ? Math.min(ts - cur.last_ts, 5 * 60 * 1000) : 0;
      const nextMs = cur.heating_ms + (dt > 0 ? dt : 0);
      this.db.prepare("UPDATE heating_totals SET heating_ms = ?, last_ts = ?, last_heating = ? WHERE node_id = ?").run(nextMs, ts, heating, nodeId);
    }
  }

  rebuildHeatingTotals() {
    this.db.exec("DELETE FROM heating_totals;");
    const nodeRows = this.db.prepare("SELECT DISTINCT node_id FROM readings WHERE node_id IS NOT NULL").all();
    const ins = this.db.prepare("INSERT INTO heating_totals (node_id, heating_ms, last_ts, last_heating) VALUES (?, ?, ?, ?)");
    const sel = this.db.prepare("SELECT ts, heating_inferred FROM readings WHERE node_id = ? ORDER BY ts ASC");
    for (const nr of nodeRows) {
      const nid = Math.max(1, Math.floor(Number(nr.node_id || 1)));
      let heatingMs = 0;
      let prevTs = null;
      let lastHeating = 0;
      for (const row of sel.iterate(nid)) {
        const h = row.heating_inferred ? 1 : 0;
        if (prevTs != null && h) {
          const dt = Math.min(row.ts - prevTs, 5 * 60 * 1000);
          if (dt > 0) heatingMs += dt;
        }
        prevTs = row.ts;
        lastHeating = h;
      }
      ins.run(nid, heatingMs, prevTs, lastHeating);
    }
  }

  getReadingsSince(sinceMs, maxPoints = 600, nodeId = 1, untilMs = null) {
    const nid = Math.max(1, Math.floor(Number(nodeId || 1)));
    const rows = untilMs != null
      ? this.db.prepare(`
          SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, solar_wm2, presence_home, reason
          FROM readings
          WHERE node_id = ? AND ts >= ? AND ts < ?
          ORDER BY ts ASC
        `).all(nid, sinceMs, untilMs)
      : this.db.prepare(`
          SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, solar_wm2, presence_home, reason
          FROM readings
          WHERE node_id = ? AND ts >= ?
          ORDER BY ts ASC
        `).all(nid, sinceMs);

    if (rows.length <= maxPoints) return rows;
    const step = Math.ceil(rows.length / maxPoints);
    return rows.filter((_, i) => i % step === 0 || i === rows.length - 1);
  }

  logEvent(category, title, detail = "") {
    this.db.prepare(`
      INSERT INTO events (ts, category, title, detail)
      VALUES (?, ?, ?, ?)
    `).run(Date.now(), category, title, typeof detail === "string" ? detail : JSON.stringify(detail));
  }

  getRecentEvents(limit = 50) {
    return this.db.prepare(`
      SELECT id, ts, category, title, detail
      FROM events
      ORDER BY ts DESC
      LIMIT ?
    `).all(limit);
  }

  getEventsSince(sinceMs, categories = null) {
    if (Array.isArray(categories) && categories.length > 0) {
      const ph = categories.map(() => "?").join(", ");
      return this.db.prepare(`
        SELECT id, ts, category, title, detail
        FROM events
        WHERE ts >= ? AND category IN (${ph})
        ORDER BY ts ASC
      `).all(sinceMs, ...categories);
    }
    return this.db.prepare(`
      SELECT id, ts, category, title, detail
      FROM events
      WHERE ts >= ?
      ORDER BY ts ASC
    `).all(sinceMs);
  }

  getTotalHeatingHours(nodeId = 1) {
    const nid = Math.max(1, Math.floor(Number(nodeId || 1)));
    let row = this.db.prepare("SELECT heating_ms FROM heating_totals WHERE node_id = ?").get(nid);
    if (!row) {
      const hasAny = this.db.prepare("SELECT 1 FROM readings WHERE node_id = ? LIMIT 1").get(nid);
      if (!hasAny) return 0;
      this.rebuildHeatingTotals();
      row = this.db.prepare("SELECT heating_ms FROM heating_totals WHERE node_id = ?").get(nid);
    }
    return Number(((row?.heating_ms || 0) / 3600000).toFixed(2));
  }

  getLastHeatingTs(nodeId = 1) {
    const nid = Math.max(1, Math.floor(Number(nodeId || 1)));
    const row = this.db.prepare(`
      SELECT ts
      FROM readings
      WHERE node_id = ? AND heating_inferred = 1
      ORDER BY ts DESC
      LIMIT 1
    `).get(nid);
    return row?.ts ?? null;
  }

  addThermalSample(kind, rateCPerHr, deltaTC, windKmh, solarWm2, boilerFlowC = null) {
    this.db.prepare(`
      INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(Date.now(), kind, rateCPerHr, deltaTC, windKmh ?? null, solarWm2 ?? null, boilerFlowC ?? null);
  }

  getThermalSamplesSince(sinceMs = 0, kind = null) {
    if (kind) {
      return this.db.prepare(`
        SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c
        FROM thermal_samples
        WHERE ts >= ? AND kind = ?
        ORDER BY ts ASC
      `).all(Number(sinceMs || 0), String(kind));
    }
    return this.db.prepare(`
      SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c
      FROM thermal_samples
      WHERE ts >= ?
      ORDER BY ts ASC
    `).all(Number(sinceMs || 0));
  }

  getThermalStats(currentFlowC = null) {
    const since = Date.now() - 30 * 86400 * 1000;
    const heatup = currentFlowC != null
      ? this.db.prepare(`
          SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate,
                 AVG(delta_t_c) as avg_delta_t, AVG(wind_kmh) as avg_wind_kmh
          FROM thermal_samples
          WHERE kind = 'heatup' AND ts >= ?
            AND (boiler_flow_c IS NULL OR ABS(boiler_flow_c - ?) <= 5)
        `).get(since, currentFlowC)
      : this.db.prepare(`
          SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate,
                 AVG(delta_t_c) as avg_delta_t, AVG(wind_kmh) as avg_wind_kmh
          FROM thermal_samples
          WHERE kind = 'heatup' AND ts >= ?
        `).get(since);

    const cooldown = this.db.prepare(`
      SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate
      FROM thermal_samples
      WHERE kind = 'cooldown' AND ts >= ?
    `).get(since);

    const overshoot = this.db.prepare(`
      SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_overshoot
      FROM thermal_samples
      WHERE kind = 'overshoot' AND ts >= ?
    `).get(since);

    return {
      heatupSamples: heatup?.n || 0,
      heatupAvgRate: heatup?.avg_rate || null,
      heatupAvgDeltaT: heatup?.avg_delta_t != null ? Number(heatup.avg_delta_t.toFixed(1)) : null,
      heatupAvgWindKmh: heatup?.avg_wind_kmh != null ? Number(heatup.avg_wind_kmh.toFixed(1)) : null,
      cooldownSamples: cooldown?.n || 0,
      cooldownAvgRate: cooldown?.avg_rate || null,
      overshootSamples: overshoot?.n || 0,
      overshootAvgC: overshoot?.avg_overshoot ? Number(overshoot.avg_overshoot.toFixed(2)) : null,
    };
  }

  getDailySummary(sinceMs, nodeId = 1, untilMs = null) {
    const nid = Math.max(1, Math.floor(Number(nodeId || 1)));
    const rows = untilMs != null
      ? this.db.prepare(`
          SELECT ts, indoor_c, target_c, humidity_pct, mode, heating_inferred, outdoor_c, presence_home, reason
          FROM readings
          WHERE node_id = ? AND ts >= ? AND ts < ?
          ORDER BY ts ASC
        `).all(nid, sinceMs, untilMs)
      : this.db.prepare(`
          SELECT ts, indoor_c, target_c, humidity_pct, mode, heating_inferred, outdoor_c, presence_home, reason
          FROM readings
          WHERE node_id = ? AND ts >= ?
          ORDER BY ts ASC
        `).all(nid, sinceMs);

    if (rows.length === 0) {
      return {
        samples: 0,
        heatingMinutes: 0,
        awayMinutes: 0,
        windowPausedMinutes: 0,
        optimalStopMinutes: 0,
        hdd: 0,
        avgIndoorC: null,
        minIndoorC: null,
        maxIndoorC: null,
        avgOutdoorC: null,
        avgHumidityPct: null,
        comfortScore: null,
      };
    }

    let heatingMs = 0;
    let awayMs = 0;
    let windowMs = 0;
    let optimalStopMs = 0;
    let hdd = 0;
    let sumIn = 0, cntIn = 0, minIn = Infinity, maxIn = -Infinity;
    let sumOut = 0, cntOut = 0;
    let sumAbsErr = 0, cntErr = 0;
    let sumHum = 0, cntHum = 0;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.indoor_c != null) {
        sumIn += r.indoor_c;
        cntIn++;
        if (r.indoor_c < minIn) minIn = r.indoor_c;
        if (r.indoor_c > maxIn) maxIn = r.indoor_c;
        // Measure comfort tracking only when occupied, heating active, and not in deliberate setback cooldown
        const occupied = r.presence_home !== 0 && r.reason !== "away" && r.reason !== "holiday";
        const notCoolingSetback = r.target_c != null && (r.indoor_c - r.target_c) <= 1.2;
        if (occupied && r.mode !== "off" && r.target_c != null && notCoolingSetback) {
          sumAbsErr += Math.abs(r.indoor_c - r.target_c);
          cntErr++;
        }
      }
      if (r.humidity_pct != null) {
        sumHum += r.humidity_pct;
        cntHum++;
      }
      if (r.outdoor_c != null) {
        sumOut += r.outdoor_c;
        cntOut++;
      }
      if (i > 0) {
        const dt = Math.min(r.ts - rows[i - 1].ts, 5 * 60 * 1000);
        if (dt > 0) {
          if (r.heating_inferred) heatingMs += dt;
          if (r.reason === "away") awayMs += dt;
          else if (r.reason === "open_window") windowMs += dt;
          else if (r.reason === "optimal_stop") optimalStopMs += dt;
          if (r.outdoor_c != null) {
            hdd += Math.max(0, 15.5 - r.outdoor_c) * (dt / 3600000) / 24;
          }
        }
      }
    }

    // Comfort stability score (0-100): rewards tight tracking of target + healthy 40-60% humidity
    let comfortScore = null;
    if (cntErr > 0) {
      const avgErr = sumAbsErr / cntErr;
      const tempScore = Math.max(0, Math.min(100, 100 - Math.max(0, avgErr - 0.15) * 45));
      const avgHum = cntHum ? sumHum / cntHum : 50;
      const humPenalty = avgHum < 35 ? (35 - avgHum) * 1.2 : avgHum > 65 ? (avgHum - 65) * 1.2 : 0;
      comfortScore = Math.round(Math.max(0, Math.min(100, tempScore - humPenalty)));
    }

    return {
      samples: rows.length,
      heatingMinutes: Math.round(heatingMs / 60000),
      awayMinutes: Math.round(awayMs / 60000),
      windowPausedMinutes: Math.round(windowMs / 60000),
      optimalStopMinutes: Math.round(optimalStopMs / 60000),
      hdd: Number(hdd.toFixed(2)),
      avgIndoorC: cntIn ? Number((sumIn / cntIn).toFixed(2)) : null,
      minIndoorC: cntIn ? Number(minIn.toFixed(2)) : null,
      maxIndoorC: cntIn ? Number(maxIn.toFixed(2)) : null,
      avgOutdoorC: cntOut ? Number((sumOut / cntOut).toFixed(1)) : null,
      avgHumidityPct: cntHum ? Number((sumHum / cntHum).toFixed(1)) : null,
      comfortScore,
    };
  }

  pruneOldData(daysToKeep = 90) {
    const cutoff = Date.now() - daysToKeep * 86400 * 1000;
    this.db.prepare("DELETE FROM readings WHERE ts < ?").run(cutoff);
    this.db.prepare("DELETE FROM events WHERE ts < ?").run(cutoff);
  }

  checkpoint() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
  }

  runIntegrityCheck() {
    const checkedAt = Date.now();
    try {
      const rows = this.db.prepare("PRAGMA quick_check;").all();
      const details = rows.map((r) => Object.values(r)[0]).filter(Boolean);
      const ok = details.length === 1 && String(details[0]).toLowerCase() === "ok";
      return { ok, detail: details.join("; ") || "ok", checkedAt };
    } catch (err) {
      return { ok: false, detail: err.message, checkedAt };
    }
  }

  getDbStats() {
    let dbBytes = 0;
    let walBytes = 0;
    try {
      if (this.dbPath && fs.existsSync(this.dbPath)) dbBytes = fs.statSync(this.dbPath).size;
      const walPath = `${this.dbPath}-wal`;
      if (this.dbPath && fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
    } catch {}
    const readingsCount = this.db.prepare("SELECT COUNT(*) as n FROM readings").get()?.n || 0;
    const eventsCount = this.db.prepare("SELECT COUNT(*) as n FROM events").get()?.n || 0;
    const thermalSamplesCount = this.db.prepare("SELECT COUNT(*) as n FROM thermal_samples").get()?.n || 0;
    const meterReadingsCount = this.db.prepare("SELECT COUNT(*) as n FROM meter_readings").get()?.n || 0;
    return { dbBytes, walBytes, readingsCount, eventsCount, thermalSamplesCount, meterReadingsCount };
  }

  iterateAllReadings(nodeId = null) {
    if (nodeId != null) {
      const nid = Math.max(1, Math.floor(Number(nodeId)));
      return this.db.prepare(`
        SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
               outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
        FROM readings
        WHERE node_id = ?
        ORDER BY ts ASC
      `).iterate(nid);
    }
    return this.db.prepare(`
      SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
             outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      FROM readings
      ORDER BY ts ASC
    `).iterate();
  }

  upsertMeterReadings(fuel, items = [], source = "glowmarkt") {
    if (!fuel || !Array.isArray(items) || items.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO meter_readings (fuel, ts, kwh, source)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(fuel, ts) DO UPDATE SET kwh = excluded.kwh, source = excluded.source
    `);
    let count = 0;
    this.db.exec("BEGIN");
    try {
      for (const item of items) {
        const ts = Number(item.ts);
        const kwh = Number(item.kwh);
        if (!Number.isFinite(ts) || !Number.isFinite(kwh) || kwh < 0) continue;
        stmt.run(String(fuel), Math.round(ts), Number(kwh.toFixed(4)), String(source || "glowmarkt"));
        count++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return count;
  }

  getMeterReadingsSince(fuel, sinceMs, untilMs = null) {
    if (untilMs != null) {
      return this.db.prepare(`
        SELECT ts, kwh, source
        FROM meter_readings
        WHERE fuel = ? AND ts >= ? AND ts < ?
        ORDER BY ts ASC
      `).all(String(fuel), Number(sinceMs || 0), Number(untilMs));
    }
    return this.db.prepare(`
      SELECT ts, kwh, source
      FROM meter_readings
      WHERE fuel = ? AND ts >= ?
      ORDER BY ts ASC
    `).all(String(fuel), Number(sinceMs || 0));
  }

  getFirstNonZeroMeterTs() {
    const row = this.db.prepare("SELECT MIN(ts) as ts FROM meter_readings WHERE kwh > 0").get();
    return row?.ts != null ? Number(row.ts) : null;
  }

  getLatestNonZeroMeterTs() {
    const row = this.db.prepare("SELECT MAX(ts) as ts FROM meter_readings WHERE kwh > 0").get();
    return row?.ts != null ? Number(row.ts) : null;
  }

  pruneTrailingZeroMeterReadings() {
    const watermark = this.getLatestNonZeroMeterTs();
    if (watermark == null) return 0;
    const res = this.db.prepare("DELETE FROM meter_readings WHERE ts > ? AND kwh <= 0").run(watermark);
    return Number(res?.changes || 0);
  }

  getMeterSummary(sinceMs) {
    const gas = this.db.prepare(`
      SELECT COALESCE(SUM(kwh), 0) as total_kwh, COUNT(*) as n, MAX(ts) as latest_ts
      FROM meter_readings
      WHERE fuel = 'gas' AND ts >= ?
    `).get(Number(sinceMs || 0));
    const elec = this.db.prepare(`
      SELECT COALESCE(SUM(kwh), 0) as total_kwh, COUNT(*) as n, MAX(ts) as latest_ts
      FROM meter_readings
      WHERE fuel = 'electricity' AND ts >= ?
    `).get(Number(sinceMs || 0));
    return {
      gasKwh: Number((gas?.total_kwh || 0).toFixed(2)),
      gasIntervals: gas?.n || 0,
      gasLatestTs: gas?.latest_ts || null,
      elecKwh: Number((elec?.total_kwh || 0).toFixed(2)),
      elecIntervals: elec?.n || 0,
      elecLatestTs: elec?.latest_ts || null,
    };
  }

  getAllReadings(nodeId = null) {
    if (nodeId != null) {
      const nid = Math.max(1, Math.floor(Number(nodeId)));
      return this.db.prepare(`
        SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
               outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
        FROM readings
        WHERE node_id = ?
        ORDER BY ts ASC
      `).all(nid);
    }
    return this.db.prepare(`
      SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
             outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      FROM readings
      ORDER BY ts ASC
    `).all();
  }

  exportBackup({ includeSecrets = false } = {}) {
    const cfg = includeSecrets ? this.getConfig() : redactConfigSecrets(this.getConfig(), { includeFlags: false });
    return {
      format: "unbound-heat-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      includesSecrets: Boolean(includeSecrets),
      config: cfg,
      runtime: this.getRuntimeState(),
      readings: this.getAllReadings(),
      events: this.db.prepare("SELECT ts, category, title, detail FROM events ORDER BY ts ASC").all(),
      thermal_samples: this.db.prepare(
        "SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c FROM thermal_samples ORDER BY ts ASC"
      ).all(),
      meter_readings: this.db.prepare(
        "SELECT fuel, ts, kwh, source FROM meter_readings ORDER BY fuel ASC, ts ASC"
      ).all(),
    };
  }

  importBackup(payload) {
    if (
      !payload ||
      payload.format !== "unbound-heat-backup" ||
      payload.version !== 1 ||
      !payload.config ||
      typeof payload.config !== "object" ||
      Array.isArray(payload.config)
    ) {
      throw new Error("Invalid Unbound Heat backup file");
    }
    const existingCfg = this.getConfig();
    const cleanPatch = validateConfigPatch(payload.config, { currentConfig: existingCfg, allowWsUrl: false });

    // Preserve existing local secrets if restoring a redacted backup
    if (cleanPatch.smartMeter && !cleanPatch.smartMeter.password && existingCfg.smartMeter?.password) {
      cleanPatch.smartMeter.password = existingCfg.smartMeter.password;
    }
    if (cleanPatch.presence && !cleanPatch.presence.arrivalWebhookSecret && existingCfg.presence?.arrivalWebhookSecret) {
      cleanPatch.presence.arrivalWebhookSecret = existingCfg.presence.arrivalWebhookSecret;
    }
    if (cleanPatch.notifications?.ntfy && !cleanPatch.notifications.ntfy.token && existingCfg.notifications?.ntfy?.token) {
      cleanPatch.notifications.ntfy.token = existingCfg.notifications.ntfy.token;
    }
    if (cleanPatch.notifications?.telegram && !cleanPatch.notifications.telegram.botToken && existingCfg.notifications?.telegram?.botToken) {
      cleanPatch.notifications.telegram.botToken = existingCfg.notifications.telegram.botToken;
    }
    if (cleanPatch.notifications?.webhook && !cleanPatch.notifications.webhook.url && existingCfg.notifications?.webhook?.url) {
      cleanPatch.notifications.webhook.url = existingCfg.notifications.webhook.url;
    }

    const readings = Array.isArray(payload.readings) ? payload.readings : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    const samples = Array.isArray(payload.thermal_samples) ? payload.thermal_samples : [];
    const meterReadings = Array.isArray(payload.meter_readings) ? payload.meter_readings : [];

    let insertedReadings = 0;
    let insertedEvents = 0;
    let insertedSamples = 0;
    let insertedMeter = 0;

    this.db.exec("BEGIN");
    try {
      this.saveConfig(deepMerge(existingCfg, cleanPatch));
      if (payload.runtime && typeof payload.runtime === "object" && !Array.isArray(payload.runtime)) {
        this.saveRuntimeState(payload.runtime);
      } else {
        this.saveRuntimeState({ boost: null, manualHold: null, openWindow: null });
      }
      this.db.exec("DELETE FROM readings; DELETE FROM events; DELETE FROM thermal_samples; DELETE FROM meter_readings;");

      const insR = this.db.prepare(`
        INSERT INTO readings (
          ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
          outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of readings) {
        const ts = finiteNumOrNull(r?.ts);
        if (ts === null) continue;
        const nid = finiteNumOrNull(r?.node_id);
        insR.run(
          Math.round(ts),
          nid !== null && nid > 0 ? Math.floor(nid) : 1,
          finiteNumOrNull(r?.indoor_c),
          finiteNumOrNull(r?.target_c),
          finiteNumOrNull(r?.humidity_pct),
          r?.mode != null ? String(r.mode) : null,
          r?.heating_inferred ? 1 : 0,
          finiteNumOrNull(r?.outdoor_c),
          finiteNumOrNull(r?.apparent_c),
          finiteNumOrNull(r?.wind_kmh),
          finiteNumOrNull(r?.wind_dir),
          finiteNumOrNull(r?.solar_wm2),
          r?.presence_home == null ? null : (r.presence_home ? 1 : 0),
          r?.reason != null ? String(r.reason) : null
        );
        insertedReadings++;
      }

      const insE = this.db.prepare("INSERT INTO events (ts, category, title, detail) VALUES (?, ?, ?, ?)");
      for (const e of events) {
        const ts = finiteNumOrNull(e?.ts);
        if (ts === null) continue;
        insE.run(Math.round(ts), String(e.category || "info"), String(e.title || ""), String(e.detail || ""));
        insertedEvents++;
      }

      const insS = this.db.prepare(`
        INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of samples) {
        const ts = finiteNumOrNull(s?.ts);
        const rate = finiteNumOrNull(s?.rate_c_per_hr);
        if (ts === null || rate === null) continue;
        insS.run(
          Math.round(ts),
          String(s.kind || "heatup"),
          rate,
          finiteNumOrNull(s?.delta_t_c) ?? 0,
          finiteNumOrNull(s?.wind_kmh),
          finiteNumOrNull(s?.solar_wm2),
          finiteNumOrNull(s?.boiler_flow_c)
        );
        insertedSamples++;
      }

      const insM = this.db.prepare(`
        INSERT INTO meter_readings (fuel, ts, kwh, source)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(fuel, ts) DO UPDATE SET kwh = excluded.kwh, source = excluded.source
      `);
      for (const m of meterReadings) {
        const ts = finiteNumOrNull(m?.ts);
        const kwh = finiteNumOrNull(m?.kwh);
        if (!m?.fuel || ts === null || kwh === null || kwh < 0) continue;
        insM.run(String(m.fuel), Math.round(ts), kwh, String(m.source || "glowmarkt"));
        insertedMeter++;
      }

      this.rebuildHeatingTotals();
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    this.checkpoint();
    return {
      readings: insertedReadings,
      events: insertedEvents,
      thermalSamples: insertedSamples,
      meterReadings: insertedMeter,
    };
  }
}
