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
      CREATE INDEX IF NOT EXISTS idx_meter_fuel_ts ON meter_readings(fuel, ts);
    `);

    // Safe forward-compatible migrations for existing databases
    this.ensureColumn("readings", "node_id", "INTEGER DEFAULT 1");
    this.ensureColumn("thermal_samples", "boiler_flow_c", "REAL");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_readings_node_ts ON readings(node_id, ts);");
  }

  ensureColumn(table, col, colDef) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${colDef};`);
    }
  }

  close() {
    try {
      this.db.close();
    } catch {}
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
        ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
        outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.ts ?? Date.now(),
      r.node_id ?? 1,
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

  getReadingsSince(sinceMs, maxPoints = 600, nodeId = 1) {
    const rows = this.db.prepare(`
      SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
             outdoor_c, apparent_c, wind_kmh, solar_wm2, presence_home, reason
      FROM readings
      WHERE ts >= ? AND (node_id = ? OR (node_id IS NULL AND ? = 1))
      ORDER BY ts ASC
    `).all(sinceMs, nodeId, nodeId);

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
    const rows = this.db.prepare(`
      SELECT ts, heating_inferred
      FROM readings
      WHERE (node_id = ? OR (node_id IS NULL AND ? = 1))
      ORDER BY ts ASC
    `).all(nodeId, nodeId);
    let heatingMs = 0;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].heating_inferred) {
        const dt = Math.min(rows[i].ts - rows[i - 1].ts, 5 * 60 * 1000);
        if (dt > 0) heatingMs += dt;
      }
    }
    return Number((heatingMs / 3600000).toFixed(2));
  }

  addThermalSample(kind, rateCPerHr, deltaTC, windKmh, solarWm2, boilerFlowC = null) {
    this.db.prepare(`
      INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(Date.now(), kind, rateCPerHr, deltaTC, windKmh ?? null, solarWm2 ?? null, boilerFlowC ?? null);
  }

  getThermalStats(currentFlowC = null) {
    const since = Date.now() - 30 * 86400 * 1000;
    const heatup = currentFlowC != null
      ? this.db.prepare(`
          SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate
          FROM thermal_samples
          WHERE kind = 'heatup' AND ts >= ?
            AND (boiler_flow_c IS NULL OR ABS(boiler_flow_c - ?) <= 5)
        `).get(since, currentFlowC)
      : this.db.prepare(`
          SELECT COUNT(*) as n, AVG(rate_c_per_hr) as avg_rate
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
      cooldownSamples: cooldown?.n || 0,
      cooldownAvgRate: cooldown?.avg_rate || null,
      overshootSamples: overshoot?.n || 0,
      overshootAvgC: overshoot?.avg_overshoot ? Number(overshoot.avg_overshoot.toFixed(2)) : null,
    };
  }

  getDailySummary(sinceMs, nodeId = 1) {
    const rows = this.db.prepare(`
      SELECT ts, indoor_c, target_c, humidity_pct, mode, heating_inferred, outdoor_c, presence_home, reason
      FROM readings
      WHERE ts >= ? AND (node_id = ? OR (node_id IS NULL AND ? = 1))
      ORDER BY ts ASC
    `).all(sinceMs, nodeId, nodeId);

    if (rows.length === 0) {
      return { samples: 0, heatingMinutes: 0, avgIndoorC: null, minIndoorC: null, maxIndoorC: null, avgOutdoorC: null, avgHumidityPct: null, comfortScore: null };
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

  checkpoint() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {}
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

  getMeterReadingsSince(fuel, sinceMs) {
    return this.db.prepare(`
      SELECT ts, kwh, source
      FROM meter_readings
      WHERE fuel = ? AND ts >= ?
      ORDER BY ts ASC
    `).all(String(fuel), Number(sinceMs || 0));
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
      return this.db.prepare(`
        SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
               outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
        FROM readings
        WHERE node_id = ? OR (node_id IS NULL AND ? = 1)
        ORDER BY ts ASC
      `).all(nodeId, nodeId);
    }
    return this.db.prepare(`
      SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
             outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      FROM readings
      ORDER BY ts ASC
    `).all();
  }

  exportBackup() {
    return {
      format: "unbound-heat-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      config: this.getConfig(),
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
    if (!payload || payload.format !== "unbound-heat-backup" || typeof payload.config !== "object") {
      throw new Error("Invalid Unbound Heat backup file");
    }
    const readings = Array.isArray(payload.readings) ? payload.readings : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    const samples = Array.isArray(payload.thermal_samples) ? payload.thermal_samples : [];
    const meterReadings = Array.isArray(payload.meter_readings) ? payload.meter_readings : [];

    this.db.exec("BEGIN");
    try {
      this.saveConfig(payload.config);
      if (payload.runtime && typeof payload.runtime === "object") {
        this.saveRuntimeState(payload.runtime);
      }
      this.db.exec("DELETE FROM readings; DELETE FROM events; DELETE FROM thermal_samples; DELETE FROM meter_readings;");

      const insR = this.db.prepare(`
        INSERT INTO readings (
          ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
          outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of readings) {
        if (!Number.isFinite(Number(r.ts))) continue;
        insR.run(
          Number(r.ts),
          r.node_id ?? 1,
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

      const insE = this.db.prepare("INSERT INTO events (ts, category, title, detail) VALUES (?, ?, ?, ?)");
      for (const e of events) {
        if (!Number.isFinite(Number(e.ts))) continue;
        insE.run(Number(e.ts), String(e.category || "info"), String(e.title || ""), String(e.detail || ""));
      }

      const insS = this.db.prepare(`
        INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, solar_wm2, boiler_flow_c)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of samples) {
        if (!Number.isFinite(Number(s.ts)) || !Number.isFinite(Number(s.rate_c_per_hr))) continue;
        insS.run(
          Number(s.ts),
          String(s.kind || "heatup"),
          Number(s.rate_c_per_hr),
          Number(s.delta_t_c ?? 0),
          s.wind_kmh ?? null,
          s.solar_wm2 ?? null,
          s.boiler_flow_c ?? null
        );
      }

      const insM = this.db.prepare(`
        INSERT INTO meter_readings (fuel, ts, kwh, source)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(fuel, ts) DO UPDATE SET kwh = excluded.kwh, source = excluded.source
      `);
      for (const m of meterReadings) {
        if (!m?.fuel || !Number.isFinite(Number(m.ts)) || !Number.isFinite(Number(m.kwh))) continue;
        insM.run(String(m.fuel), Math.round(Number(m.ts)), Number(m.kwh), String(m.source || "glowmarkt"));
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    this.checkpoint();
    return {
      readings: readings.length,
      events: events.length,
      thermalSamples: samples.length,
      meterReadings: meterReadings.length,
    };
  }
}
