import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CONFIG, deepMerge } from "./config.mjs";

export class ThermostatDB {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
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
        solar_wm2 REAL
      );
      CREATE INDEX IF NOT EXISTS idx_thermal_ts ON thermal_samples(ts);
    `);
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
    this.db.prepare(`
      INSERT INTO readings (
        ts, indoor_c, target_c, humidity_pct, mode, heating_inferred,
        outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.ts ?? Date.now(),
      r.indoor_c ?? null,
      r.target_c ?? null,
      r.humidity_pct ?? null,
      r.mode ?? null,
      r.heating_inferred ? 1 : 0,
      r.outdoor_c ?? null,
      r.apparent_c ?? null,
      r.wind_kmh ?? null,
      r.wind_dir ?? null,
      r.solar_wm2 ?? null,
      r.presence_home == null ? null : (r.presence_home ? 1 : 0),
      r.reason ?? null
    );
  }

  getReadingsSince(sinceMs, maxPoints = 600) {
    const rows = this.db.prepare(`
      SELECT ts, indoor_c, target_c, humidity_pct, mode, heating_inferred,
             outdoor_c, apparent_c, wind_kmh, solar_wm2, presence_home, reason
      FROM readings
      WHERE ts >= ?
      ORDER BY ts ASC
    `).all(sinceMs);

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

  addThermalSample(kind, rateCPerHr, deltaTC, windKmh, solarWm2) {
    this.db.prepare(`
      INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(Date.now(), kind, rateCPerHr, deltaTC, windKmh ?? null, solarWm2 ?? null);
  }

  getThermalStats() {
    const heatup = this.db.prepare(`
      SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate
      FROM thermal_samples
      WHERE kind = 'heatup' AND ts >= ?
    `).get(Date.now() - 30 * 86400 * 1000);

    const cooldown = this.db.prepare(`
      SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate
      FROM thermal_samples
      WHERE kind = 'cooldown' AND ts >= ?
    `).get(Date.now() - 30 * 86400 * 1000);

    return {
      heatupSamples: heatup?.n || 0,
      heatupAvgRate: heatup?.avg_rate || null,
      cooldownSamples: cooldown?.n || 0,
      cooldownAvgRate: cooldown?.avg_rate || null,
    };
  }

  getDailySummary(sinceMs) {
    const rows = this.db.prepare(`
      SELECT ts, indoor_c, target_c, humidity_pct, heating_inferred, outdoor_c
      FROM readings
      WHERE ts >= ?
      ORDER BY ts ASC
    `).all(sinceMs);

    if (rows.length === 0) {
      return { samples: 0, heatingMinutes: 0, avgIndoorC: null, minIndoorC: null, maxIndoorC: null, avgOutdoorC: null };
    }

    let heatingMs = 0;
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
        if (r.target_c != null) {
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
      if (i > 0 && r.heating_inferred) {
        const dt = Math.min(r.ts - rows[i - 1].ts, 5 * 60 * 1000);
        if (dt > 0) heatingMs += dt;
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
}
