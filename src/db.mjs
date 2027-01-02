import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";
import readline from "node:readline";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_CONFIG,
  DEFAULT_LEARNED_PHYSICS,
  CURRENT_PHYSICS_MODEL_VERSION,
  deepMerge,
  validateConfigPatch,
  redactConfigSecrets,
  cloneClean,
} from "./config.mjs";

const scryptAsync = promisify(crypto.scrypt);
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const SCRYPT_V2_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_SANE_EPOCH_MS = Date.UTC(2020, 0, 1);

function finiteNumOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function saneEpochOrNull(v, maxMs = Date.now() + 7 * 86400 * 1000) {
  const n = finiteNumOrNull(v);
  if (n === null) return null;
  const r = Math.round(n);
  if (r < MIN_SANE_EPOCH_MS || r > maxMs) return null;
  return r;
}

function safeNodeId(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function sanitizeRoomOverride(ov) {
  if (!ov || typeof ov !== "object" || Array.isArray(ov)) {
    return { boost: null, manualHold: null, openWindow: null, openWindowClearedAt: 0 };
  }
  const clean = cloneClean(ov);
  const clampTarget = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(5, Math.min(28, Number(n.toFixed(1)))) : null;
  };
  let boost = null;
  if (clean.boost && typeof clean.boost === "object") {
    const tc = clampTarget(clean.boost.targetC);
    const exp = finiteNumOrNull(clean.boost.expiresAt);
    if (tc != null && exp != null && exp > MIN_SANE_EPOCH_MS && exp < 8.64e15) {
      boost = {
        targetC: tc,
        expiresAt: Math.round(exp),
        startedAt: Math.round(finiteNumOrNull(clean.boost.startedAt) ?? Date.now()),
      };
    }
  }
  let manualHold = null;
  if (clean.manualHold && typeof clean.manualHold === "object") {
    const tc = clampTarget(clean.manualHold.targetC);
    const exp = finiteNumOrNull(clean.manualHold.expiresAt);
    const mode = clean.manualHold.mode === "off" ? "off" : "heat";
    if (tc != null && exp != null && exp > MIN_SANE_EPOCH_MS && exp < 8.64e15) {
      manualHold = {
        targetC: tc,
        mode,
        expiresAt: Math.round(exp),
        source: String(clean.manualHold.source || "restored").slice(0, 64),
      };
    }
  }
  let openWindow = null;
  if (clean.openWindow && typeof clean.openWindow === "object") {
    const exp = finiteNumOrNull(clean.openWindow.expiresAt);
    const det = finiteNumOrNull(clean.openWindow.detectedAt);
    const minT = finiteNumOrNull(clean.openWindow.minTempSeenC);
    if (exp != null && det != null && minT != null && exp > MIN_SANE_EPOCH_MS && exp < 8.64e15) {
      openWindow = {
        detectedAt: Math.round(det),
        expiresAt: Math.round(exp),
        minTempSeenC: Math.max(-20, Math.min(50, minT)),
        dropC: Math.max(0, Math.min(20, finiteNumOrNull(clean.openWindow.dropC) ?? 0.6)),
      };
    }
  }
  const openWindowClearedAt = Math.max(0, Math.round(finiteNumOrNull(clean.openWindowClearedAt) ?? 0));
  return { boost, manualHold, openWindow, openWindowClearedAt };
}

export function sanitizeRuntimeState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { boost: null, manualHold: null, openWindow: null, rooms: {} };
  }
  const clean = cloneClean(raw);
  const out = {
    boost: null,
    manualHold: null,
    openWindow: null,
    rooms: {},
  };
  if (clean.rooms && typeof clean.rooms === "object" && !Array.isArray(clean.rooms)) {
    for (const [k, v] of Object.entries(clean.rooms)) {
      if (!/^[1-9]\d*$/.test(k)) continue;
      out.rooms[k] = sanitizeRoomOverride(v);
    }
  }
  const top = sanitizeRoomOverride(clean);
  out.boost = top.boost;
  out.manualHold = top.manualHold;
  out.openWindow = top.openWindow;
  if (clean.openWindowClearedAt && typeof clean.openWindowClearedAt === "object" && !Array.isArray(clean.openWindowClearedAt)) {
    const clearedMap = {};
    for (const [k, v] of Object.entries(clean.openWindowClearedAt)) {
      if (!/^[1-9]\d*$/.test(k)) continue;
      const ts = finiteNumOrNull(v);
      if (ts != null && ts > 0 && ts < 8.64e15) {
        clearedMap[k] = Math.round(ts);
      }
    }
    if (Object.keys(clearedMap).length > 0) {
      out.openWindowClearedAt = clearedMap;
    }
  } else if (top.openWindowClearedAt > 0) {
    out.openWindowClearedAt = top.openWindowClearedAt;
  }
  if (clean.preArrival && typeof clean.preArrival === "object" && !Array.isArray(clean.preArrival)) {
    const exp = finiteNumOrNull(clean.preArrival.expiresAt);
    const st = finiteNumOrNull(clean.preArrival.startedAt);
    if (exp != null && exp > MIN_SANE_EPOCH_MS && exp < 8.64e15) {
      const pre = {
        startedAt: Math.round(st ?? exp),
        expiresAt: Math.round(exp),
        minutesAway: Math.max(0, Math.min(180, Math.round(finiteNumOrNull(clean.preArrival.minutesAway) ?? 20))),
        person: String(clean.preArrival.person || "Household").trim().slice(0, 40) || "Household",
      };
      const eta = finiteNumOrNull(clean.preArrival.etaAt);
      if (eta != null && eta > MIN_SANE_EPOCH_MS && eta < 8.64e15) {
        pre.etaAt = Math.round(eta);
      }
      out.preArrival = pre;
    }
  }
  if (clean.valveExercise && typeof clean.valveExercise === "object" && !Array.isArray(clean.valveExercise)) {
    const valveMap = {};
    for (const [k, v] of Object.entries(clean.valveExercise)) {
      if (!/^[1-9]\d*$/.test(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const exp = finiteNumOrNull(v.expiresAt);
      const tgt = finiteNumOrNull(v.targetC);
      const st = finiteNumOrNull(v.startedAt);
      if (exp != null && tgt != null && exp > MIN_SANE_EPOCH_MS && exp < 8.64e15) {
        valveMap[k] = {
          startedAt: Math.round(st ?? exp),
          expiresAt: Math.round(exp),
          targetC: Math.max(5, Math.min(30, tgt)),
        };
      }
    }
    if (Object.keys(valveMap).length > 0) {
      out.valveExercise = valveMap;
    }
  }
  if ("boilerBusLastCommandedFlowC" in clean) {
    const flowC = finiteNumOrNull(clean.boilerBusLastCommandedFlowC);
    out.boilerBusLastCommandedFlowC = flowC != null && flowC >= 30 && flowC <= 80 ? Math.round(flowC) : null;
  }
  if (typeof clean.lastDigestWeek === "string" && /^\d{4}-\d{2}-\d{2}$/.test(clean.lastDigestWeek)) {
    out.lastDigestWeek = clean.lastDigestWeek;
  }
  if (clean.snoozedAdvice && typeof clean.snoozedAdvice === "object" && !Array.isArray(clean.snoozedAdvice)) {
    const snoozed = {};
    for (const [k, v] of Object.entries(clean.snoozedAdvice)) {
      if (!/^[a-z0-9_]{1,48}$/.test(k)) continue;
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const until = Number(v.snoozedUntil);
      const fp = typeof v.fingerprint === "string" ? v.fingerprint.slice(0, 120) : "";
      if (Number.isFinite(until) && until > 0 && fp) {
        snoozed[k] = { snoozedUntil: Math.round(until), fingerprint: fp };
      }
    }
    if (Object.keys(snoozed).length > 0) {
      out.snoozedAdvice = snoozed;
    }
  }
  return out;
}

function validateEnvelopeParams(envelope) {
  if (!envelope || envelope.format !== "unbound-heat-encrypted-backup" || ![1, 2].includes(envelope.version)) {
    throw new Error("Invalid encrypted backup envelope");
  }
  const salt = Buffer.from(String(envelope.salt || ""), "base64");
  const iv = Buffer.from(String(envelope.iv || ""), "base64");
  const tag = Buffer.from(String(envelope.tag || ""), "base64");
  const ciphertext = Buffer.from(String(envelope.ciphertext || ""), "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Invalid encrypted backup parameters (salt/iv/tag length)");
  }
  const sp = envelope.scryptParams;
  const scryptOpts = sp && typeof sp === "object"
    ? {
        N: Math.min(131072, Math.max(16384, Number(sp.N) || 32768)),
        r: Math.min(16, Math.max(8, Number(sp.r) || 8)),
        p: Math.min(4, Math.max(1, Number(sp.p) || 1)),
        maxmem: 128 * 1024 * 1024,
      }
    : { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  return { salt, iv, tag, ciphertext, scryptOpts };
}

export function encryptBackupPayload(backupObj, passphrase) {
  const pw = String(passphrase || "");
  if (pw.length < 8) {
    throw new Error("Backup passphrase must be at least 8 characters");
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pw, salt, 32, SCRYPT_V2_PARAMS);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(backupObj), "utf8"));
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: "unbound-heat-encrypted-backup",
    version: 2,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    scryptParams: { N: SCRYPT_V2_PARAMS.N, r: SCRYPT_V2_PARAMS.r, p: SCRYPT_V2_PARAMS.p },
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptBackupPayload(envelope, passphrase) {
  const pw = String(passphrase || "");
  if (!pw) {
    throw new Error("Passphrase required to decrypt backup");
  }
  const { salt, iv, tag, ciphertext, scryptOpts } = validateEnvelopeParams(envelope);
  const key = crypto.scryptSync(pw, salt, 32, scryptOpts);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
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

export async function encryptBackupPayloadAsync(backupObj, passphrase) {
  const pw = String(passphrase || "");
  if (pw.length < 8) {
    throw new Error("Backup passphrase must be at least 8 characters");
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await scryptAsync(pw, salt, 32, SCRYPT_V2_PARAMS);
  const gz = await gzipAsync(Buffer.from(JSON.stringify(backupObj), "utf8"));
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: "unbound-heat-encrypted-backup",
    version: 2,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    scryptParams: { N: SCRYPT_V2_PARAMS.N, r: SCRYPT_V2_PARAMS.r, p: SCRYPT_V2_PARAMS.p },
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export async function decryptBackupPayloadAsync(envelope, passphrase) {
  const pw = String(passphrase || "");
  if (!pw) {
    throw new Error("Passphrase required to decrypt backup");
  }
  const { salt, iv, tag, ciphertext, scryptOpts } = validateEnvelopeParams(envelope);
  const key = await scryptAsync(pw, salt, 32, scryptOpts);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  let gz;
  try {
    gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Incorrect backup passphrase or corrupted backup file");
  }
  const raw = await gunzipAsync(gz, { maxOutputLength: 200 * 1024 * 1024 });
  return JSON.parse(raw.toString("utf8"));
}

/**
 * Streaming AES-256-GCM binary framing for arbitrary-size NDJSON backups:
 * Magic "UHBK" (4B) | ver 0x03 (1B, AAD-bound header; v2 legacy read supported) | salt (16B) | iv (12B) | log2(N) (1B) | r (1B) | p (1B)
 * followed by gzipped NDJSON ciphertext, ending with 16-byte GCM auth tag.
 */
const STREAM_MAGIC = Buffer.from("UHBK", "ascii");
const MAX_GUNZIP_BYTES = 200 * 1024 * 1024;

export async function createEncryptedNdjsonStream(ndjsonReadable, passphrase) {
  const pw = String(passphrase || "");
  if (pw.length < 8) throw new Error("Backup passphrase must be at least 8 characters");
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await scryptAsync(pw, salt, 32, SCRYPT_V2_PARAMS);
  const header = Buffer.alloc(36);
  STREAM_MAGIC.copy(header, 0);
  header[4] = 3; // v3: full 36-byte header authenticated via GCM AAD
  salt.copy(header, 5);
  iv.copy(header, 21);
  header[33] = 15; // 2^15 = 32768
  header[34] = SCRYPT_V2_PARAMS.r;
  header[35] = SCRYPT_V2_PARAMS.p;

  const gzip = zlib.createGzip({ level: 6 });
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(header);

  async function* generate() {
    yield header;
    const piped = ndjsonReadable.pipe(gzip).pipe(cipher);
    for await (const chunk of piped) {
      yield chunk;
    }
    yield cipher.getAuthTag();
  }
  return Readable.from(generate());
}

export async function decryptNdjsonStreamBuffer(buf, passphrase) {
  const pw = String(passphrase || "");
  if (!pw) throw new Error("Passphrase required to decrypt backup");
  if (!Buffer.isBuffer(buf) || buf.length < 5 || !buf.subarray(0, 4).equals(STREAM_MAGIC)) {
    throw new Error("Invalid encrypted backup stream");
  }
  const ver = buf[4];
  if (ver !== 2 && ver !== 3) throw new Error("Unsupported encrypted backup stream version");
  if (buf.length < 36 + 16 + 1) {
    throw new Error("Invalid encrypted backup stream");
  }
  const header = buf.subarray(0, 36);
  const salt = buf.subarray(5, 21);
  const iv = buf.subarray(21, 33);
  // Pin scrypt restore cost strictly so untrusted envelopes cannot force >32 MB KDF memory DoS
  const log2N = buf[33];
  const r = buf[34];
  const p = buf[35];
  if (log2N < 14 || log2N > 15 || r !== 8 || p !== 1) {
    throw new Error("Unsupported backup KDF parameters");
  }
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(36, buf.length - 16);
  const key = await scryptAsync(pw, salt, 32, { N: 1 << log2N, r, p, maxmem: 64 * 1024 * 1024 });
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  if (ver === 3) {
    decipher.setAAD(header);
  }
  decipher.setAuthTag(tag);
  let gz;
  try {
    gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Incorrect backup passphrase or corrupted backup file");
  }
  return Readable.from(gz).pipe(zlib.createGunzip({ maxOutputLength: MAX_GUNZIP_BYTES }));
}

export class ThermostatDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
    this.db = new DatabaseSync(dbPath);
    try { fs.chmodSync(dbPath, 0o600); } catch {}
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_size_limit = 16777216;");
    this._statsCache = null;
    this._statsCacheAt = 0;
    this.initSchema();
    for (const suffix of ["-wal", "-shm"]) {
      try {
        if (fs.existsSync(`${dbPath}${suffix}`)) fs.chmodSync(`${dbPath}${suffix}`, 0o600);
      } catch {}
    }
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
        kind TEXT NOT NULL,
        rate_c_per_hr REAL NOT NULL,
        delta_t_c REAL NOT NULL,
        wind_kmh REAL,
        wind_dir INTEGER,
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

      CREATE TABLE IF NOT EXISTS tariff_rates (
        product TEXT NOT NULL,
        fuel TEXT NOT NULL,
        valid_from INTEGER NOT NULL,
        valid_to INTEGER NOT NULL,
        rate_pence REAL NOT NULL,
        PRIMARY KEY (product, fuel, valid_from)
      );
      CREATE INDEX IF NOT EXISTS idx_tariff_rates_lookup ON tariff_rates(product, fuel, valid_from, valid_to);

      -- v3.0.0 tables (Pillars 1-7: additive, zero-loss)
      CREATE TABLE IF NOT EXISTS ekf_state (
        node_id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        t_air REAL,
        t_env REAL,
        p_json TEXT NOT NULL,
        params_json TEXT NOT NULL,
        info_matrix_json TEXT,
        vtt_mould_index REAL NOT NULL DEFAULT 0,
        vtt_updated_ts INTEGER
      );

      CREATE TABLE IF NOT EXISTS mpc_shadow_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        horizon_json TEXT NOT NULL,
        shadow_cost_p REAL,
        actual_cost_p REAL,
        shadow_comfort_err REAL,
        actual_comfort_err REAL
      );
      CREATE INDEX IF NOT EXISTS idx_mpc_shadow_ts ON mpc_shadow_runs(ts);

      CREATE TABLE IF NOT EXISTS boiler_telemetry (
        ts INTEGER PRIMARY KEY,
        flow_c REAL,
        return_c REAL,
        mod_pct REAL,
        pressure_bar REAL,
        dhw_active INTEGER,
        heating_active INTEGER,
        fault_code TEXT,
        sel_flow_c REAL,
        exhaust_c REAL,
        pump_mod_pct REAL,
        gas_heat_kwh REAL,
        gas_dhw_kwh REAL,
        nrg_heat_kwh REAL,
        nrg_dhw_kwh REAL,
        heat_starts INTEGER
      );

      CREATE TABLE IF NOT EXISTS fdd_incidents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        node_id INTEGER,
        severity TEXT NOT NULL,
        score REAL,
        first_seen_ts INTEGER NOT NULL,
        last_seen_ts INTEGER NOT NULL,
        resolved_ts INTEGER,
        detail TEXT
      );

      CREATE TABLE IF NOT EXISTS occupancy_histograms (
        key TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    // Safe forward-compatible migrations for existing databases
    this.ensureColumn("readings", "node_id", "INTEGER DEFAULT 1");
    this.ensureColumn("thermal_samples", "boiler_flow_c", "REAL");
    this.ensureColumn("thermal_samples", "wind_dir", "INTEGER");
    this.ensureColumn("ekf_state", "vtt_dry_hours", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("ekf_state", "last_innovation_c", "REAL");
    this.ensureColumn("ekf_state", "last_innovation_z", "REAL");
    this.ensureColumn("ekf_state", "last_obs_ts", "INTEGER");
    this.ensureColumn("ekf_state", "q_dist_kw", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("boiler_telemetry", "sel_flow_c", "REAL");
    this.ensureColumn("boiler_telemetry", "exhaust_c", "REAL");
    this.ensureColumn("boiler_telemetry", "pump_mod_pct", "REAL");
    this.ensureColumn("boiler_telemetry", "gas_heat_kwh", "REAL");
    this.ensureColumn("boiler_telemetry", "gas_dhw_kwh", "REAL");
    this.ensureColumn("boiler_telemetry", "nrg_heat_kwh", "REAL");
    this.ensureColumn("boiler_telemetry", "nrg_dhw_kwh", "REAL");
    this.ensureColumn("boiler_telemetry", "heat_starts", "INTEGER");

    // Targeted scale indexes (eliminates summer full-scans, meter full-scans, and thermal scans)
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_readings_node_ts ON readings(node_id, ts);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_readings_node_heat_ts ON readings(node_id, ts DESC) WHERE heating_inferred = 1;");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_meter_fuel_nonzero_ts ON meter_readings(fuel, ts) WHERE kwh > 0;");
    this.db.exec("DROP INDEX IF EXISTS idx_meter_nonzero_ts;");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_thermal_kind_ts ON thermal_samples(kind, ts);");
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
    if (userVersion < 2) {
      this.db.exec("BEGIN");
      try {
        // One-time v2.6.0 migration: reset drifted v2.5.0 energy.learned priors cleanly
        const cfgRow = this.db.prepare("SELECT value FROM config WHERE key = 'main'").get();
        if (cfgRow) {
          try {
            const parsed = JSON.parse(cfgRow.value);
            const curLearned = parsed?.energy?.learned;
            const prevVer = Number(curLearned?.physicsModelVersion || 1);
            if (prevVer < 2) {
              const hadDriftedState = Boolean(
                curLearned && (
                  Number(curLearned.calibrationCount || 0) > 0 ||
                  curLearned.lastCalibratedAt != null ||
                  curLearned.windSensitivity != null ||
                  curLearned.rampMultiplier != null
                )
              );
              parsed.energy = parsed.energy || {};
              parsed.energy.learned = { ...DEFAULT_LEARNED_PHYSICS, physicsModelVersion: 2 };
              if (parsed.energy.boiler) {
                parsed.energy.boiler.calibratedHtcWPerK = null;
              }
              const merged = deepMerge(DEFAULT_CONFIG, parsed);
              this.db.prepare(`
                INSERT INTO config (key, value, updated_at)
                VALUES ('main', ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
              `).run(JSON.stringify(merged), Date.now());
              if (hadDriftedState) {
                this.db.prepare(`
                  INSERT INTO events (ts, category, title, detail)
                  VALUES (?, 'system', 'Physics model upgraded to v2', 'Reset v2.5.0 adaptive parameters once so wind-direction, watermark-gated calibration starts cleanly.')
                `).run(Date.now());
              }
            }
          } catch {}
        }
        this.db.exec("PRAGMA user_version = 2;");
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    }
    if (userVersion < 3) {
      this.db.exec("BEGIN");
      try {
        // Additive v3.0.0 migration: preserve v2.6.0 calibrated priors and bump physicsModelVersion to 3
        const cfgRow = this.db.prepare("SELECT value FROM config WHERE key = 'main'").get();
        if (cfgRow) {
          try {
            const parsed = JSON.parse(cfgRow.value);
            parsed.energy = parsed.energy || {};
            parsed.energy.learned = parsed.energy.learned || { ...DEFAULT_LEARNED_PHYSICS };
            if (Number(parsed.energy.learned.physicsModelVersion || 0) < CURRENT_PHYSICS_MODEL_VERSION) {
              parsed.energy.learned.physicsModelVersion = CURRENT_PHYSICS_MODEL_VERSION;
              const merged = deepMerge(DEFAULT_CONFIG, parsed);
              this.db.prepare(`
                INSERT INTO config (key, value, updated_at)
                VALUES ('main', ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
              `).run(JSON.stringify(merged), Date.now());
            }
          } catch {}
        }
        this.db.exec("PRAGMA user_version = 3;");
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
      this.checkpoint("TRUNCATE");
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

  getSessionEpoch() {
    const val = this.getRawEntry("auth_session_epoch");
    const n = Number(val?.epoch);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  }

  bumpSessionEpoch() {
    const next = this.getSessionEpoch() + 1;
    this.saveRawEntry("auth_session_epoch", { epoch: next, updatedAt: Date.now() });
    return next;
  }

  hasSavedConfig() {
    const row = this.db.prepare("SELECT 1 AS found FROM config WHERE key = 'main'").get();
    return Boolean(row?.found);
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
    if (!row) return { boost: null, manualHold: null, openWindow: null, rooms: {} };
    try {
      return sanitizeRuntimeState(JSON.parse(row.value));
    } catch {
      return { boost: null, manualHold: null, openWindow: null, rooms: {} };
    }
  }

  saveRuntimeState(runtime) {
    this.db.prepare(`
      INSERT INTO config (key, value, updated_at)
      VALUES ('runtime', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(sanitizeRuntimeState(runtime)), Date.now());
  }

  insertReading(r) {
    const ts = Number.isFinite(Number(r.ts)) ? Math.round(Number(r.ts)) : Date.now();
    const nodeId = safeNodeId(r.node_id);
    const heating = r.heating_inferred ? 1 : 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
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
      this.db.exec("COMMIT");
      this._statsCache = null;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  updateHeatingTotalOnInsert(nodeId, ts, heating) {
    const cur = this.db.prepare("SELECT heating_ms, last_ts FROM heating_totals WHERE node_id = ?").get(nodeId);
    if (!cur) {
      this.db.prepare("INSERT INTO heating_totals (node_id, heating_ms, last_ts, last_heating) VALUES (?, 0, ?, ?)").run(nodeId, ts, heating);
      return;
    }
    if (cur.last_ts == null || ts >= cur.last_ts) {
      const dt = (cur.last_ts != null && heating) ? Math.min(ts - cur.last_ts, 5 * 60 * 1000) : 0;
      const nextMs = cur.heating_ms + (dt > 0 ? dt : 0);
      this.db.prepare("UPDATE heating_totals SET heating_ms = ?, last_ts = ?, last_heating = ? WHERE node_id = ?").run(nextMs, ts, heating, nodeId);
    } else if (cur.last_ts - ts > 60 * 1000) {
      // Significant backward NTP clock jump: reset anchor to ts without subtracting accumulated ms
      // so future ticks keep accumulating instead of freezing indefinitely
      this.db.prepare("UPDATE heating_totals SET last_ts = ?, last_heating = ? WHERE node_id = ?").run(ts, heating, nodeId);
    }
  }

  rebuildHeatingTotals() {
    this.db.exec("DELETE FROM heating_totals;");
    const nodeRows = this.db.prepare("SELECT DISTINCT node_id FROM readings WHERE node_id IS NOT NULL").all();
    const ins = this.db.prepare("INSERT INTO heating_totals (node_id, heating_ms, last_ts, last_heating) VALUES (?, ?, ?, ?)");
    const sel = this.db.prepare("SELECT ts, heating_inferred FROM readings WHERE node_id = ? ORDER BY ts ASC");
    for (const nr of nodeRows) {
      const nid = safeNodeId(nr.node_id);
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
    const nid = safeNodeId(nodeId);
    const rows = untilMs != null
      ? this.db.prepare(`
          SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM readings
          WHERE node_id = ? AND ts >= ? AND ts < ?
          ORDER BY ts ASC
        `).all(nid, sinceMs, untilMs)
      : this.db.prepare(`
          SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM readings
          WHERE node_id = ? AND ts >= ?
          ORDER BY ts ASC
        `).all(nid, sinceMs);

    if (maxPoints == null || !Number.isFinite(maxPoints) || rows.length <= maxPoints) return rows;
    const step = Math.ceil(rows.length / maxPoints);
    return rows.filter((_, i) => i % step === 0 || i === rows.length - 1);
  }

  getAllNodesReadingsSince(sinceMs, untilMs = null) {
    return untilMs != null
      ? this.db.prepare(`
          SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM readings
          WHERE ts >= ? AND ts < ?
          ORDER BY ts ASC
        `).all(sinceMs, untilMs)
      : this.db.prepare(`
          SELECT ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM readings
          WHERE ts >= ?
          ORDER BY ts ASC
        `).all(sinceMs);
  }

  logEvent(category, title, detail = "") {
    this.db.prepare(`
      INSERT INTO events (ts, category, title, detail)
      VALUES (?, ?, ?, ?)
    `).run(Date.now(), category, title, typeof detail === "string" ? detail : JSON.stringify(detail));
    this._statsCache = null;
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
    const nid = safeNodeId(nodeId);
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
    const nid = safeNodeId(nodeId);
    const row = this.db.prepare(`
      SELECT ts
      FROM readings
      WHERE node_id = ? AND heating_inferred = 1
      ORDER BY ts DESC
      LIMIT 1
    `).get(nid);
    return row?.ts ?? null;
  }

  addThermalSample(kind, rateCPerHr, deltaTC, windKmh, solarWm2, boilerFlowC = null, windDir = null) {
    this.db.prepare(`
      INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Date.now(),
      kind,
      rateCPerHr,
      deltaTC,
      windKmh ?? null,
      windDir ?? null,
      solarWm2 ?? null,
      boilerFlowC ?? null
    );
    this._statsCache = null;
  }

  getThermalSamplesSince(sinceMs = 0, kind = null, limit = null) {
    const limitClause = Number.isFinite(Number(limit)) && Number(limit) > 0
      ? ` LIMIT ${Math.floor(Number(limit))}`
      : "";
    if (kind) {
      if (limitClause) {
        return this.db.prepare(`
          SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c
          FROM (
            SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c
            FROM thermal_samples
            WHERE ts >= ? AND kind = ?
            ORDER BY ts DESC
            ${limitClause}
          )
          ORDER BY ts ASC
        `).all(Number(sinceMs || 0), String(kind));
      }
      return this.db.prepare(`
        SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c
        FROM thermal_samples
        WHERE ts >= ? AND kind = ?
        ORDER BY ts ASC
      `).all(Number(sinceMs || 0), String(kind));
    }
    return this.db.prepare(`
      SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c
      FROM thermal_samples
      WHERE ts >= ?
      ORDER BY ts ASC
    `).all(Number(sinceMs || 0));
  }

  getThermalStats(currentFlowC = null) {
    // Retain up to 100 recent samples within 365 days so summer inactivity never wipes winter physics
    const since = Date.now() - 365 * 86400 * 1000;
    const heatupRows = currentFlowC != null
      ? this.db.prepare(`
          SELECT rate_c_per_hr, delta_t_c, wind_kmh
          FROM thermal_samples
          WHERE kind = 'heatup' AND ts >= ?
            AND (boiler_flow_c IS NULL OR ABS(boiler_flow_c - ?) <= 5)
          ORDER BY ts DESC
          LIMIT 100
        `).all(since, currentFlowC)
      : this.db.prepare(`
          SELECT rate_c_per_hr, delta_t_c, wind_kmh
          FROM thermal_samples
          WHERE kind = 'heatup' AND ts >= ?
          ORDER BY ts DESC
          LIMIT 100
        `).all(since);

    const cooldownRows = this.db.prepare(`
      SELECT rate_c_per_hr, delta_t_c
      FROM thermal_samples
      WHERE kind = 'cooldown' AND ts >= ?
      ORDER BY ts DESC
      LIMIT 100
    `).all(since);

    const overshootRows = this.db.prepare(`
      SELECT rate_c_per_hr
      FROM thermal_samples
      WHERE kind = 'overshoot' AND ts >= ?
      ORDER BY ts DESC
      LIMIT 100
    `).all(since);

    const avgField = (rows, key) => {
      const vals = rows.map((r) => Number(r[key])).filter((v) => Number.isFinite(v));
      if (!vals.length) return null;
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    };

    const heatupAvgRate = avgField(heatupRows, "rate_c_per_hr");
    const heatupAvgDeltaT = avgField(heatupRows, "delta_t_c");
    const heatupAvgWindKmh = avgField(heatupRows, "wind_kmh");
    const cooldownAvgRate = avgField(cooldownRows, "rate_c_per_hr");
    const cooldownAvgDeltaT = avgField(cooldownRows, "delta_t_c");
    const overshootAvg = avgField(overshootRows, "rate_c_per_hr");

    return {
      heatupSamples: heatupRows.length,
      heatupAvgRate,
      heatupAvgDeltaT: heatupAvgDeltaT != null ? Number(heatupAvgDeltaT.toFixed(1)) : null,
      heatupAvgWindKmh: heatupAvgWindKmh != null ? Number(heatupAvgWindKmh.toFixed(1)) : null,
      cooldownSamples: cooldownRows.length,
      cooldownAvgRate,
      cooldownAvgDeltaT: cooldownAvgDeltaT != null ? Number(cooldownAvgDeltaT.toFixed(1)) : null,
      overshootSamples: overshootRows.length,
      overshootAvgC: overshootAvg != null ? Number(overshootAvg.toFixed(2)) : null,
    };
  }

  getDailySummary(sinceMs, nodeId = 1, untilMs = null) {
    const nid = safeNodeId(nodeId);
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

  clearSimulatedTelemetry() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const counts = {
        readings: Number(this.db.prepare("DELETE FROM readings").run().changes || 0),
        thermalSamples: Number(this.db.prepare("DELETE FROM thermal_samples").run().changes || 0),
        boilerTelemetry: Number(this.db.prepare("DELETE FROM boiler_telemetry").run().changes || 0),
        ekfState: Number(this.db.prepare("DELETE FROM ekf_state").run().changes || 0),
        mpcShadowRuns: Number(this.db.prepare("DELETE FROM mpc_shadow_runs").run().changes || 0),
        fddIncidents: Number(this.db.prepare("DELETE FROM fdd_incidents").run().changes || 0),
        heatingTotals: Number(this.db.prepare("DELETE FROM heating_totals").run().changes || 0),
      };
      this.db.exec("COMMIT");
      this._statsCache = null;
      return counts;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  pruneOldData(daysToKeep = 90) {
    const cutoff = Date.now() - daysToKeep * 86400 * 1000;
    this.db.prepare("DELETE FROM readings WHERE ts < ?").run(cutoff);
    this.db.prepare("DELETE FROM events WHERE ts < ?").run(cutoff);
    this.pruneBoilerAndMpcData(Math.min(daysToKeep, 60), Math.min(daysToKeep, 30));
    this._statsCache = null;
  }

  pruneBoilerAndMpcData(
    boilerDays = 60,
    mpcDays = 30,
    { tariffDays = 400, eventDays = 365, resolvedFddDays = 365, nowTs = Date.now() } = {}
  ) {
    const now = Math.round(Number(nowTs || Date.now()));
    const boilerCutoff = now - Math.max(7, Number(boilerDays || 60)) * 86400 * 1000;
    const mpcCutoff = now - Math.max(7, Number(mpcDays || 30)) * 86400 * 1000;
    this.db.prepare("DELETE FROM boiler_telemetry WHERE ts < ?").run(boilerCutoff);
    this.db.prepare("DELETE FROM mpc_shadow_runs WHERE ts < ?").run(mpcCutoff);
    if (tariffDays != null && Number.isFinite(Number(tariffDays)) && Number(tariffDays) > 0) {
      const tariffCutoff = now - Math.max(30, Number(tariffDays)) * 86400 * 1000;
      this.db.prepare("DELETE FROM tariff_rates WHERE valid_to < ?").run(tariffCutoff);
    }
    if (eventDays != null && Number.isFinite(Number(eventDays)) && Number(eventDays) > 0) {
      const eventCutoff = now - Math.max(30, Number(eventDays)) * 86400 * 1000;
      this.db.prepare("DELETE FROM events WHERE ts < ?").run(eventCutoff);
    }
    if (resolvedFddDays != null && Number.isFinite(Number(resolvedFddDays)) && Number(resolvedFddDays) > 0) {
      const fddCutoff = now - Math.max(30, Number(resolvedFddDays)) * 86400 * 1000;
      this.db.prepare("DELETE FROM fdd_incidents WHERE resolved_ts IS NOT NULL AND resolved_ts < ?").run(fddCutoff);
    }
    this._statsCache = null;
  }

  checkpoint(mode = "PASSIVE") {
    const safeMode = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(String(mode).toUpperCase())
      ? String(mode).toUpperCase()
      : "PASSIVE";
    try {
      const row = this.db.prepare(`PRAGMA wal_checkpoint(${safeMode});`).get();
      const result = {
        busy: Number(row?.busy || 0),
        log: Number(row?.log || 0),
        checkpointed: Number(row?.checkpointed || 0),
      };
      if (result.busy !== 0 && result.log > 8000) {
        console.warn(`[db] WAL checkpoint (${safeMode}) busy with ${result.log} uncheckpointed frames`);
      }
      return result;
    } catch (err) {
      console.warn(`[db] WAL checkpoint (${safeMode}) failed: ${err.message}`);
      return { busy: -1, log: 0, checkpointed: 0, error: err.message };
    }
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

  getDbStats({ useCache = false, cacheTtlMs = 60000 } = {}) {
    if (useCache && this._statsCache && (Date.now() - this._statsCacheAt) < cacheTtlMs) {
      return this._statsCache;
    }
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
    const boilerTelemetryCount = this.db.prepare("SELECT COUNT(*) as n FROM boiler_telemetry").get()?.n || 0;
    const stats = { dbBytes, walBytes, readingsCount, eventsCount, thermalSamplesCount, meterReadingsCount, boilerTelemetryCount };
    this._statsCache = stats;
    this._statsCacheAt = Date.now();
    return stats;
  }

  iterateAllReadings(nodeId = null) {
    if (nodeId != null) {
      const nid = safeNodeId(nodeId);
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

  *iterateReadingsBatches(nodeId = null, batchSize = 1000) {
    const limit = Math.max(100, Math.min(10000, Math.floor(Number(batchSize) || 1000)));
    let lastId = 0;
    const stmt = nodeId != null
      ? this.db.prepare(`
          SELECT id, ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM readings
          WHERE node_id = ? AND id > ?
          ORDER BY id ASC
          LIMIT ?
        `)
      : this.db.prepare(`
          SELECT id, ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
                 outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM readings
          WHERE id > ?
          ORDER BY id ASC
          LIMIT ?
        `);
    const nid = nodeId != null ? safeNodeId(nodeId) : null;
    while (true) {
      const rows = nid != null ? stmt.all(nid, lastId, limit) : stmt.all(lastId, limit);
      if (!rows.length) break;
      lastId = rows[rows.length - 1].id;
      yield rows;
      if (rows.length < limit) break;
    }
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
      this._statsCache = null;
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

  getFirstNonZeroMeterTs(fuel = null) {
    if (fuel) {
      const row = this.db.prepare("SELECT MIN(ts) as ts FROM meter_readings WHERE fuel = ? AND kwh > 0").get(String(fuel));
      return row?.ts != null ? Number(row.ts) : null;
    }
    const row = this.db.prepare("SELECT MIN(ts) as ts FROM meter_readings WHERE kwh > 0").get();
    return row?.ts != null ? Number(row.ts) : null;
  }

  getLatestNonZeroMeterTs(fuel = null) {
    if (fuel) {
      const row = this.db.prepare("SELECT MAX(ts) as ts FROM meter_readings WHERE fuel = ? AND kwh > 0").get(String(fuel));
      return row?.ts != null ? Number(row.ts) : null;
    }
    const row = this.db.prepare("SELECT MAX(ts) as ts FROM meter_readings WHERE kwh > 0").get();
    return row?.ts != null ? Number(row.ts) : null;
  }

  getLatestMeterTs(fuel) {
    const row = this.db.prepare("SELECT MAX(ts) as ts FROM meter_readings WHERE fuel = ?").get(String(fuel));
    return row?.ts != null ? Number(row.ts) : null;
  }

  getFirstMeterTs(fuel) {
    const row = this.db.prepare("SELECT MIN(ts) as ts FROM meter_readings WHERE fuel = ?").get(String(fuel));
    return row?.ts != null ? Number(row.ts) : null;
  }

  getLatestMeterTsBySource(fuel, source) {
    const row = this.db.prepare("SELECT MAX(ts) as ts FROM meter_readings WHERE fuel = ? AND source = ?").get(String(fuel), String(source));
    return row?.ts != null ? Number(row.ts) : null;
  }

  getFirstMeterTsBySource(fuel, source) {
    const row = this.db.prepare("SELECT MIN(ts) as ts FROM meter_readings WHERE fuel = ? AND source = ?").get(String(fuel), String(source));
    return row?.ts != null ? Number(row.ts) : null;
  }

  pruneTrailingZeroMeterReadings(fuel = null) {
    // Only prune per-fuel if explicitly requested; avoids cross-fuel truncation bugs
    const watermark = this.getLatestNonZeroMeterTs(fuel);
    if (watermark == null) return 0;
    const res = fuel
      ? this.db.prepare("DELETE FROM meter_readings WHERE fuel = ? AND ts > ? AND kwh <= 0").run(String(fuel), watermark)
      : this.db.prepare("DELETE FROM meter_readings WHERE ts > ? AND kwh <= 0").run(watermark);
    this._statsCache = null;
    return Number(res?.changes || 0);
  }

  upsertTariffRates(product, fuel, slots = []) {
    if (!product || !fuel || !Array.isArray(slots) || !slots.length) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO tariff_rates (product, fuel, valid_from, valid_to, rate_pence)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(product, fuel, valid_from) DO UPDATE SET
        valid_to = excluded.valid_to,
        rate_pence = excluded.rate_pence
    `);
    let count = 0;
    this.db.exec("BEGIN");
    try {
      for (const s of slots) {
        const from = Number(s.validFrom ?? s.valid_from);
        const to = Number(s.validTo ?? s.valid_to);
        const rate = Number(s.ratePence ?? s.rate_pence);
        if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(rate)) continue;
        stmt.run(String(product), String(fuel), Math.round(from), Math.round(to), Number(rate.toFixed(4)));
        count++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return count;
  }

  getTariffRatesSince(product, fuel, sinceMs = 0) {
    const since = Math.round(Number(sinceMs || 0));
    const minValidFrom = Math.max(0, since - 86400 * 1000);
    return this.db.prepare(`
      SELECT valid_from as validFrom, valid_to as validTo, rate_pence as ratePence
      FROM tariff_rates
      WHERE product = ? AND fuel = ? AND valid_from >= ? AND valid_to >= ?
      ORDER BY valid_from ASC
    `).all(String(product), String(fuel), minValidFrom, since);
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

  // --- v3.0.0 State Persistence (EKF, VTT Mould, eMPC Shadow, Boiler Telemetry, FDD, Occupancy) ---

  getEkfState(nodeId = 1) {
    const row = this.db.prepare(`
      SELECT node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json,
             vtt_mould_index, vtt_updated_ts, vtt_dry_hours,
             last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw
      FROM ekf_state WHERE node_id = ?
    `).get(safeNodeId(nodeId));
    if (!row) return null;
    try {
      const state = {
        nodeId: row.node_id,
        ts: row.ts,
        tAir: row.t_air,
        tEnv: row.t_env,
        qDistKw: Number.isFinite(Number(row.q_dist_kw)) ? Number(row.q_dist_kw) : 0,
        P: JSON.parse(row.p_json),
        params: JSON.parse(row.params_json),
        infoMatrix: row.info_matrix_json ? JSON.parse(row.info_matrix_json) : null,
        vttMouldIndex: Number(row.vtt_mould_index || 0),
        vttUpdatedTs: row.vtt_updated_ts ?? null,
        vttDryHours: Math.max(0, Number(row.vtt_dry_hours || 0)),
      };
      if (row.last_innovation_c != null && Number.isFinite(Number(row.last_innovation_c))) {
        state.lastInnovationC = Number(row.last_innovation_c);
      }
      if (row.last_innovation_z != null && Number.isFinite(Number(row.last_innovation_z))) {
        state.lastInnovationZ = Number(row.last_innovation_z);
      }
      if (row.last_obs_ts != null && Number.isFinite(Number(row.last_obs_ts))) {
        state.lastObsTs = Math.round(Number(row.last_obs_ts));
      }
      return state;
    } catch {
      return null;
    }
  }

  saveEkfState(nodeId = 1, state = {}) {
    const nid = safeNodeId(nodeId);
    const ts = Math.round(Number(state.ts || Date.now()));
    const tAir = finiteNumOrNull(state.tAir);
    const tEnv = finiteNumOrNull(state.tEnv);
    const qDistKw = Number.isFinite(Number(state.qDistKw)) ? Number(state.qDistKw) : 0;
    const pJson = JSON.stringify(state.P || [[0.25, 0], [0, 1.0]]);
    const paramsJson = JSON.stringify(state.params || {});
    const infoJson = state.infoMatrix ? JSON.stringify(state.infoMatrix) : null;
    const vttIdx = Math.max(0, Math.min(6, Number(state.vttMouldIndex || 0)));
    const vttTs = state.vttUpdatedTs != null ? Math.round(Number(state.vttUpdatedTs)) : null;
    const vttDry = Math.max(0, Number.isFinite(Number(state.vttDryHours)) ? Number(state.vttDryHours) : 0);
    const lastInnC = finiteNumOrNull(state.lastInnovationC);
    const lastInnZ = finiteNumOrNull(state.lastInnovationZ);
    const lastObsTs = state.lastObsTs != null && Number.isFinite(Number(state.lastObsTs))
      ? Math.round(Number(state.lastObsTs))
      : null;
    this.db.prepare(`
      INSERT INTO ekf_state (
        node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json,
        vtt_mould_index, vtt_updated_ts, vtt_dry_hours,
        last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        ts = excluded.ts,
        t_air = excluded.t_air,
        t_env = excluded.t_env,
        p_json = excluded.p_json,
        params_json = excluded.params_json,
        info_matrix_json = excluded.info_matrix_json,
        vtt_mould_index = excluded.vtt_mould_index,
        vtt_updated_ts = excluded.vtt_updated_ts,
        vtt_dry_hours = excluded.vtt_dry_hours,
        last_innovation_c = excluded.last_innovation_c,
        last_innovation_z = excluded.last_innovation_z,
        last_obs_ts = excluded.last_obs_ts,
        q_dist_kw = excluded.q_dist_kw
    `).run(nid, ts, tAir, tEnv, pJson, paramsJson, infoJson, vttIdx, vttTs, vttDry, lastInnC, lastInnZ, lastObsTs, qDistKw);
  }

  getAllEkfStates() {
    const rows = this.db.prepare("SELECT node_id FROM ekf_state ORDER BY node_id ASC").all();
    return rows.map((r) => this.getEkfState(r.node_id)).filter(Boolean);
  }

  insertBoilerTelemetry({
    ts = Date.now(),
    flowTempC = null,
    returnTempC = null,
    modulationPct = null,
    pressureBar = null,
    dhwActive = false,
    heatingActive = null,
    burnerOn = false,
    faultCode = null,
    selFlowTempC = null,
    exhaustTempC = null,
    pumpModPct = null,
    gasMeterHeatKwh = null,
    gasMeterDhwKwh = null,
    nrgHeatKwh = null,
    nrgDhwKwh = null,
    heatStarts = null,
  } = {}) {
    const heatFlag = heatingActive != null ? Boolean(heatingActive) : Boolean(burnerOn && !dhwActive);
    const startsInt = heatStarts != null && Number.isFinite(Number(heatStarts)) ? Math.round(Number(heatStarts)) : null;
    this.db.prepare(`
      INSERT OR REPLACE INTO boiler_telemetry (
        ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
        sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Math.round(Number(ts || Date.now())),
      finiteNumOrNull(flowTempC),
      finiteNumOrNull(returnTempC),
      finiteNumOrNull(modulationPct),
      finiteNumOrNull(pressureBar),
      dhwActive ? 1 : 0,
      heatFlag ? 1 : 0,
      faultCode != null ? String(faultCode).slice(0, 32) : null,
      finiteNumOrNull(selFlowTempC),
      finiteNumOrNull(exhaustTempC),
      finiteNumOrNull(pumpModPct),
      finiteNumOrNull(gasMeterHeatKwh),
      finiteNumOrNull(gasMeterDhwKwh),
      finiteNumOrNull(nrgHeatKwh),
      finiteNumOrNull(nrgDhwKwh),
      startsInt
    );
  }

  getBoilerTelemetrySince(sinceTs, limit = 2000, untilTs = null) {
    const safeLimit = Math.max(1, Math.min(60000, Number(limit) || 2000));
    const since = Math.round(Number(sinceTs || 0));
    const rows = (untilTs != null && Number.isFinite(Number(untilTs)))
      ? this.db.prepare(`
          SELECT ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
                 sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
          FROM boiler_telemetry WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?
        `).all(since, Math.round(Number(untilTs)), safeLimit)
      : this.db.prepare(`
          SELECT ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
                 sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
          FROM boiler_telemetry WHERE ts >= ? ORDER BY ts DESC LIMIT ?
        `).all(since, safeLimit);
    return rows.reverse();
  }

  insertMpcShadowRun({ ts = Date.now(), horizon = [], shadowCostP = null, actualCostP = null, shadowComfortErr = null, actualComfortErr = null } = {}) {
    this.db.prepare(`
      INSERT INTO mpc_shadow_runs (ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      Math.round(Number(ts)),
      JSON.stringify(horizon),
      finiteNumOrNull(shadowCostP),
      finiteNumOrNull(actualCostP),
      finiteNumOrNull(shadowComfortErr),
      finiteNumOrNull(actualComfortErr)
    );
  }

  getRecentMpcShadowRuns(limit = 48) {
    return this.db.prepare(`
      SELECT id, ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err
      FROM mpc_shadow_runs ORDER BY ts DESC LIMIT ?
    `).all(Math.max(1, Math.min(500, Math.round(Number(limit || 48)))));
  }

  getMpcShadowRunsSince(sinceTs = 0, limit = 3000) {
    const safeLimit = Math.max(1, Math.min(3000, Math.round(Number(limit || 3000))));
    const since = Math.round(Number(sinceTs || 0));
    const rows = this.db.prepare(`
      SELECT id, ts, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err
      FROM mpc_shadow_runs WHERE ts >= ? ORDER BY ts DESC LIMIT ?
    `).all(since, safeLimit);
    return rows.reverse();
  }

  upsertFddIncident({ id, kind, nodeId = 1, severity = "info", score = 0, ts = Date.now(), detail = "" }) {
    const cleanId = String(id || "").trim().slice(0, 64);
    if (!cleanId) return;
    const nowTs = Math.round(Number(ts));
    this.db.prepare(`
      INSERT INTO fdd_incidents (id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        severity = excluded.severity,
        score = excluded.score,
        last_seen_ts = excluded.last_seen_ts,
        resolved_ts = NULL,
        detail = excluded.detail
    `).run(cleanId, String(kind || "unknown").slice(0, 48), safeNodeId(nodeId), String(severity).slice(0, 16), Number(score || 0), nowTs, nowTs, String(detail || "").slice(0, 512));
  }

  getActiveFddIncidents() {
    return this.db.prepare("SELECT * FROM fdd_incidents WHERE resolved_ts IS NULL ORDER BY last_seen_ts DESC").all();
  }

  resolveClearedFddIncidents(activeIds = [], nowTs = Date.now()) {
    const resolvedAt = Math.round(Number(nowTs || Date.now()));
    const ids = Array.isArray(activeIds)
      ? activeIds.map((x) => String(x || "").trim()).filter(Boolean)
      : [];
    if (ids.length === 0) {
      const info = this.db.prepare("UPDATE fdd_incidents SET resolved_ts = ? WHERE resolved_ts IS NULL").run(resolvedAt);
      return Number(info?.changes || 0);
    }
    const placeholders = ids.map(() => "?").join(", ");
    const info = this.db.prepare(
      `UPDATE fdd_incidents SET resolved_ts = ? WHERE resolved_ts IS NULL AND id NOT IN (${placeholders})`
    ).run(resolvedAt, ...ids);
    return Number(info?.changes || 0);
  }

  getOccupancyHistogram(key = "default") {
    const row = this.db.prepare("SELECT json, updated_at FROM occupancy_histograms WHERE key = ?").get(String(key));
    if (!row) return null;
    try { return { ...JSON.parse(row.json), updatedAt: row.updated_at }; } catch { return null; }
  }

  saveOccupancyHistogram(key = "default", data = {}) {
    this.db.prepare(`
      INSERT INTO occupancy_histograms (key, json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
    `).run(String(key), JSON.stringify(data || {}), Date.now());
  }

  getAllReadings(nodeId = null) {
    if (nodeId != null) {
      const nid = safeNodeId(nodeId);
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
      version: 2,
      exportedAt: new Date().toISOString(),
      includesSecrets: Boolean(includeSecrets),
      config: cfg,
      runtime: this.getRuntimeState(),
      readings: this.getAllReadings(),
      events: this.db.prepare("SELECT ts, category, title, detail FROM events ORDER BY ts ASC").all(),
      thermal_samples: this.db.prepare(
        "SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c FROM thermal_samples ORDER BY ts ASC"
      ).all(),
      meter_readings: this.db.prepare(
        "SELECT fuel, ts, kwh, source FROM meter_readings ORDER BY fuel ASC, ts ASC"
      ).all(),
      tariff_rates: this.db.prepare(
        "SELECT product, fuel, valid_from, valid_to, rate_pence FROM tariff_rates ORDER BY product ASC, fuel ASC, valid_from ASC"
      ).all(),
      ekf_state: this.db.prepare(
        "SELECT node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json, vtt_mould_index, vtt_updated_ts, vtt_dry_hours, last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw FROM ekf_state ORDER BY node_id ASC"
      ).all(),
      fdd_incidents: this.db.prepare(
        "SELECT id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail FROM fdd_incidents ORDER BY first_seen_ts ASC"
      ).all(),
      occupancy_histograms: this.db.prepare(
        "SELECT key, json, updated_at FROM occupancy_histograms ORDER BY key ASC"
      ).all(),
      boiler_telemetry: this.db.prepare(
        "SELECT ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code, sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts FROM boiler_telemetry ORDER BY ts ASC"
      ).all(),
      mpc_shadow_runs: this.db.prepare(
        "SELECT ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err FROM mpc_shadow_runs ORDER BY ts ASC"
      ).all(),
    };
  }

  /**
   * Constant-memory NDJSON stream export for multi-year databases (1M+ rows).
   */
  exportBackupNdjsonStream({ includeSecrets = false } = {}) {
    const db = this;
    const cfg = includeSecrets ? this.getConfig() : redactConfigSecrets(this.getConfig(), { includeFlags: false });
    const runtime = this.getRuntimeState();

    async function* generate() {
      yield JSON.stringify({
        type: "meta",
        format: "unbound-heat-backup-ndjson",
        version: 2,
        exportedAt: new Date().toISOString(),
        includesSecrets: Boolean(includeSecrets),
        config: cfg,
        runtime,
      }) + "\n";

      for (const batch of db.iterateReadingsBatches(null, 1000)) {
        let chunk = "";
        for (const r of batch) {
          const { id: _id, ...row } = r;
          chunk += JSON.stringify({ type: "reading", data: row }) + "\n";
        }
        yield chunk;
      }

      for (const e of db.db.prepare("SELECT ts, category, title, detail FROM events ORDER BY ts ASC").iterate()) {
        yield JSON.stringify({ type: "event", data: e }) + "\n";
      }
      for (const s of db.db.prepare("SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c FROM thermal_samples ORDER BY ts ASC").iterate()) {
        yield JSON.stringify({ type: "thermal_sample", data: s }) + "\n";
      }
      for (const m of db.db.prepare("SELECT fuel, ts, kwh, source FROM meter_readings ORDER BY fuel ASC, ts ASC").iterate()) {
        yield JSON.stringify({ type: "meter_reading", data: m }) + "\n";
      }
      for (const tr of db.db.prepare("SELECT product, fuel, valid_from, valid_to, rate_pence FROM tariff_rates ORDER BY product ASC, fuel ASC, valid_from ASC").iterate()) {
        yield JSON.stringify({ type: "tariff_rate", data: tr }) + "\n";
      }
      for (const ekf of db.db.prepare("SELECT node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json, vtt_mould_index, vtt_updated_ts, vtt_dry_hours, last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw FROM ekf_state ORDER BY node_id ASC").iterate()) {
        yield JSON.stringify({ type: "ekf_state", data: ekf }) + "\n";
      }
      for (const fdd of db.db.prepare("SELECT id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail FROM fdd_incidents ORDER BY first_seen_ts ASC").iterate()) {
        yield JSON.stringify({ type: "fdd_incident", data: fdd }) + "\n";
      }
      for (const occ of db.db.prepare("SELECT key, json, updated_at FROM occupancy_histograms ORDER BY key ASC").iterate()) {
        yield JSON.stringify({ type: "occupancy_histogram", data: occ }) + "\n";
      }
      for (const bt of db.db.prepare("SELECT ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code, sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts FROM boiler_telemetry ORDER BY ts ASC").iterate()) {
        yield JSON.stringify({ type: "boiler_telemetry", data: bt }) + "\n";
      }
      for (const sr of db.db.prepare("SELECT ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err FROM mpc_shadow_runs ORDER BY ts ASC").iterate()) {
        yield JSON.stringify({ type: "mpc_shadow_run", data: sr }) + "\n";
      }
    }
    return Readable.from(generate());
  }

  _mergeRestoredConfig(rawConfig, existingCfg) {
    const cleanPatch = validateConfigPatch(rawConfig, { currentConfig: DEFAULT_CONFIG, allowWsUrl: false });
    const safeOrigin = (u) => {
      try { return u ? new URL(String(u)).origin.toLowerCase() : ""; } catch { return ""; }
    };
    // Restore onto DEFAULT_CONFIG so old ghost rooms/keys from the destination host do not leak in;
    // only carry over redacted local secrets when omitted from a redacted backup and target origin matches.
    const nextCfg = deepMerge(DEFAULT_CONFIG, cleanPatch);
    if (!nextCfg.smartMeter.password && existingCfg.smartMeter?.password) {
      nextCfg.smartMeter.password = existingCfg.smartMeter.password;
    }
    if (!nextCfg.presence.arrivalWebhookSecret && existingCfg.presence?.arrivalWebhookSecret) {
      nextCfg.presence.arrivalWebhookSecret = existingCfg.presence.arrivalWebhookSecret;
    }
    if (!nextCfg.notifications.ntfy.topicUrl && existingCfg.notifications?.ntfy?.topicUrl) {
      nextCfg.notifications.ntfy.topicUrl = existingCfg.notifications.ntfy.topicUrl;
    }
    if (!nextCfg.notifications.ntfy.token && existingCfg.notifications?.ntfy?.token) {
      const oldOrigin = safeOrigin(existingCfg.notifications?.ntfy?.topicUrl);
      const newOrigin = safeOrigin(nextCfg.notifications?.ntfy?.topicUrl);
      if (Boolean(oldOrigin && newOrigin && oldOrigin === newOrigin)) {
        nextCfg.notifications.ntfy.token = existingCfg.notifications.ntfy.token;
      }
    }
    if (!nextCfg.notifications.telegram.botToken && existingCfg.notifications?.telegram?.botToken) {
      const oldChat = String(existingCfg.notifications?.telegram?.chatId || "").trim();
      const newChat = String(nextCfg.notifications?.telegram?.chatId || "").trim();
      if (Boolean(oldChat && newChat && oldChat === newChat)) {
        nextCfg.notifications.telegram.botToken = existingCfg.notifications.telegram.botToken;
      }
    }
    if (!nextCfg.notifications.webhook.url && existingCfg.notifications?.webhook?.url) {
      nextCfg.notifications.webhook.url = existingCfg.notifications.webhook.url;
    }
    // Preserve v3.0+ bridge secrets only when non-empty host:port:tls:allowRemote / baseUrl origin / accountNumber matches
    const mqttBind = (m) => {
      const h = String(m?.host || "").trim().toLowerCase();
      if (!h) return "";
      const tls = Boolean(m?.tlsEnabled);
      const port = Number(m?.port ?? (tls ? 8883 : 1883));
      const rem = Boolean(m?.allowRemote);
      return `${h}:${port}:${tls ? 1 : 0}:${rem ? 1 : 0}`;
    };
    const oldMqttBind = mqttBind(existingCfg.bridges?.mqtt);
    const newMqttBind = mqttBind(nextCfg.bridges?.mqtt);
    if (
      !nextCfg.bridges.mqtt.password &&
      existingCfg.bridges?.mqtt?.password &&
      Boolean(oldMqttBind && newMqttBind && oldMqttBind === newMqttBind)
    ) {
      nextCfg.bridges.mqtt.password = existingCfg.bridges.mqtt.password;
    }
    const bbBind = (b) => {
      const orig = safeOrigin(b?.baseUrl);
      return orig ? `${orig}:${b?.allowRemote ? 1 : 0}` : "";
    };
    const oldBbBind = bbBind(existingCfg.bridges?.boilerBus);
    const newBbBind = bbBind(nextCfg.bridges?.boilerBus);
    if (
      !nextCfg.bridges.boilerBus.apiToken &&
      existingCfg.bridges?.boilerBus?.apiToken &&
      Boolean(oldBbBind && newBbBind && oldBbBind === newBbBind)
    ) {
      nextCfg.bridges.boilerBus.apiToken = existingCfg.bridges.boilerBus.apiToken;
    }
    const oldOctAcc = String(existingCfg.bridges?.octopus?.accountNumber || "").trim().toLowerCase();
    const newOctAcc = String(nextCfg.bridges?.octopus?.accountNumber || "").trim().toLowerCase();
    if (
      !nextCfg.bridges.octopus.apiKey &&
      existingCfg.bridges?.octopus?.apiKey &&
      Boolean(oldOctAcc && newOctAcc && oldOctAcc === newOctAcc)
    ) {
      nextCfg.bridges.octopus.apiKey = existingCfg.bridges.octopus.apiKey;
    }
    const haBind = (h) => {
      const orig = safeOrigin(h?.baseUrl);
      return orig ? `${orig}:${h?.allowRemote ? 1 : 0}` : "";
    };
    const oldHaBind = haBind(existingCfg.bridges?.ha);
    const newHaBind = haBind(nextCfg.bridges?.ha);
    if (
      !nextCfg.bridges.ha.token &&
      existingCfg.bridges?.ha?.token &&
      Boolean(oldHaBind && newHaBind && oldHaBind === newHaBind)
    ) {
      nextCfg.bridges.ha.token = existingCfg.bridges.ha.token;
    }
    if (existingCfg.matter?.wsUrl) {
      nextCfg.matter.wsUrl = existingCfg.matter.wsUrl;
    }
    return nextCfg;
  }

  importBackup(payload) {
    if (
      !payload ||
      payload.format !== "unbound-heat-backup" ||
      ![1, 2].includes(payload.version) ||
      !payload.config ||
      typeof payload.config !== "object" ||
      Array.isArray(payload.config)
    ) {
      throw new Error("Invalid Unbound Heat backup file");
    }
    const existingCfg = this.getConfig();
    const nextCfg = this._mergeRestoredConfig(payload.config, existingCfg);

    const readings = Array.isArray(payload.readings) ? payload.readings : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    const samples = Array.isArray(payload.thermal_samples) ? payload.thermal_samples : [];
    const meterReadings = Array.isArray(payload.meter_readings) ? payload.meter_readings : [];
    const tariffRates = Array.isArray(payload.tariff_rates) ? payload.tariff_rates : [];
    const ekfStates = Array.isArray(payload.ekf_state) ? payload.ekf_state : [];
    const fddIncidents = Array.isArray(payload.fdd_incidents) ? payload.fdd_incidents : [];
    const occupancyHistograms = Array.isArray(payload.occupancy_histograms) ? payload.occupancy_histograms : [];
    const boilerTelemetry = Array.isArray(payload.boiler_telemetry) ? payload.boiler_telemetry : [];
    const mpcShadowRuns = Array.isArray(payload.mpc_shadow_runs) ? payload.mpc_shadow_runs : [];

    let insertedReadings = 0;
    let insertedEvents = 0;
    let insertedSamples = 0;
    let insertedMeter = 0;
    const maxTs = Date.now() + 7 * 86400 * 1000;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.saveConfig(nextCfg);
      this.saveRuntimeState(payload.runtime);
      this.db.exec(
        "DELETE FROM readings; DELETE FROM events; DELETE FROM thermal_samples; DELETE FROM meter_readings; " +
        "DELETE FROM tariff_rates; DELETE FROM ekf_state; DELETE FROM fdd_incidents; DELETE FROM occupancy_histograms; " +
        "DELETE FROM boiler_telemetry; DELETE FROM mpc_shadow_runs;"
      );

      const insR = this.db.prepare(`
        INSERT INTO readings (
          ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
          outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of readings) {
        const ts = saneEpochOrNull(r?.ts, maxTs);
        if (ts === null) continue;
        insR.run(
          ts,
          safeNodeId(r?.node_id),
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
        const ts = saneEpochOrNull(e?.ts, maxTs);
        if (ts === null) continue;
        insE.run(ts, String(e.category || "info").slice(0, 32), String(e.title || "").slice(0, 256), String(e.detail || "").slice(0, 1024));
        insertedEvents++;
      }

      const insS = this.db.prepare(`
        INSERT INTO thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of samples) {
        const ts = saneEpochOrNull(s?.ts, maxTs);
        const rate = finiteNumOrNull(s?.rate_c_per_hr);
        if (ts === null || rate === null) continue;
        insS.run(
          ts,
          String(s.kind || "heatup").slice(0, 24),
          rate,
          finiteNumOrNull(s?.delta_t_c) ?? 0,
          finiteNumOrNull(s?.wind_kmh),
          finiteNumOrNull(s?.wind_dir),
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
        const ts = saneEpochOrNull(m?.ts, maxTs);
        const kwh = finiteNumOrNull(m?.kwh);
        if (!m?.fuel || ts === null || kwh === null || kwh < 0) continue;
        insM.run(String(m.fuel).slice(0, 24), ts, kwh, String(m.source || "glowmarkt").slice(0, 32));
        insertedMeter++;
      }

      const insTr = this.db.prepare(`
        INSERT INTO tariff_rates (product, fuel, valid_from, valid_to, rate_pence)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(product, fuel, valid_from) DO UPDATE SET valid_to = excluded.valid_to, rate_pence = excluded.rate_pence
      `);
      for (const tr of tariffRates) {
        const vf = saneEpochOrNull(tr?.valid_from, maxTs);
        const vt = saneEpochOrNull(tr?.valid_to, maxTs);
        const rate = finiteNumOrNull(tr?.rate_pence);
        if (!tr?.product || !tr?.fuel || vf === null || vt === null || rate === null) continue;
        insTr.run(String(tr.product).slice(0, 96), String(tr.fuel).slice(0, 24), vf, vt, rate);
      }

      const insEkf = this.db.prepare(`
        INSERT INTO ekf_state (
          node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json,
          vtt_mould_index, vtt_updated_ts, vtt_dry_hours,
          last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          ts = excluded.ts, t_air = excluded.t_air, t_env = excluded.t_env,
          p_json = excluded.p_json, params_json = excluded.params_json,
          info_matrix_json = excluded.info_matrix_json,
          vtt_mould_index = excluded.vtt_mould_index, vtt_updated_ts = excluded.vtt_updated_ts,
          vtt_dry_hours = excluded.vtt_dry_hours,
          last_innovation_c = excluded.last_innovation_c,
          last_innovation_z = excluded.last_innovation_z,
          last_obs_ts = excluded.last_obs_ts,
          q_dist_kw = excluded.q_dist_kw
      `);
      for (const e of ekfStates) {
        const ts = saneEpochOrNull(e?.ts, maxTs);
        if (ts === null || !e?.p_json || !e?.params_json) continue;
        insEkf.run(
          safeNodeId(e.node_id), ts, finiteNumOrNull(e.t_air), finiteNumOrNull(e.t_env),
          String(e.p_json), String(e.params_json), e.info_matrix_json ? String(e.info_matrix_json) : null,
          Math.max(0, Math.min(6, Number(e.vtt_mould_index || 0))), saneEpochOrNull(e.vtt_updated_ts, maxTs),
          Math.max(0, Number.isFinite(Number(e.vtt_dry_hours)) ? Number(e.vtt_dry_hours) : 0),
          finiteNumOrNull(e.last_innovation_c), finiteNumOrNull(e.last_innovation_z),
          saneEpochOrNull(e.last_obs_ts, maxTs),
          Number.isFinite(Number(e.q_dist_kw)) ? Number(e.q_dist_kw) : 0
        );
      }

      const insFdd = this.db.prepare(`
        INSERT INTO fdd_incidents (id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          severity = excluded.severity, score = excluded.score,
          last_seen_ts = excluded.last_seen_ts, resolved_ts = excluded.resolved_ts, detail = excluded.detail
      `);
      for (const f of fddIncidents) {
        const fTs = saneEpochOrNull(f?.first_seen_ts, maxTs);
        const lTs = saneEpochOrNull(f?.last_seen_ts, maxTs);
        if (!f?.id || fTs === null || lTs === null) continue;
        insFdd.run(
          String(f.id).slice(0, 64), String(f.kind || "unknown").slice(0, 48), safeNodeId(f.node_id),
          String(f.severity || "info").slice(0, 16), Number(f.score || 0), fTs, lTs,
          saneEpochOrNull(f.resolved_ts, maxTs), String(f.detail || "").slice(0, 512)
        );
      }

      const insOcc = this.db.prepare(`
        INSERT INTO occupancy_histograms (key, json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
      `);
      for (const o of occupancyHistograms) {
        const uTs = saneEpochOrNull(o?.updated_at, maxTs);
        if (!o?.key || !o?.json || uTs === null) continue;
        insOcc.run(String(o.key).slice(0, 64), String(o.json), uTs);
      }

      const insBt = this.db.prepare(`
        INSERT INTO boiler_telemetry (
          ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
          sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ts) DO UPDATE SET
          flow_c = excluded.flow_c, return_c = excluded.return_c, mod_pct = excluded.mod_pct,
          pressure_bar = excluded.pressure_bar, dhw_active = excluded.dhw_active,
          heating_active = excluded.heating_active, fault_code = excluded.fault_code,
          sel_flow_c = excluded.sel_flow_c, exhaust_c = excluded.exhaust_c,
          pump_mod_pct = excluded.pump_mod_pct, gas_heat_kwh = excluded.gas_heat_kwh,
          gas_dhw_kwh = excluded.gas_dhw_kwh, nrg_heat_kwh = excluded.nrg_heat_kwh,
          nrg_dhw_kwh = excluded.nrg_dhw_kwh, heat_starts = excluded.heat_starts
      `);
      for (const bt of boilerTelemetry) {
        const ts = saneEpochOrNull(bt?.ts, maxTs);
        if (ts === null) continue;
        const startsVal = bt.heat_starts != null && Number.isFinite(Number(bt.heat_starts)) ? Math.round(Number(bt.heat_starts)) : null;
        insBt.run(
          ts, finiteNumOrNull(bt.flow_c), finiteNumOrNull(bt.return_c), finiteNumOrNull(bt.mod_pct),
          finiteNumOrNull(bt.pressure_bar), bt.dhw_active ? 1 : 0, bt.heating_active ? 1 : 0,
          bt.fault_code != null ? String(bt.fault_code).slice(0, 32) : null,
          finiteNumOrNull(bt.sel_flow_c), finiteNumOrNull(bt.exhaust_c), finiteNumOrNull(bt.pump_mod_pct),
          finiteNumOrNull(bt.gas_heat_kwh), finiteNumOrNull(bt.gas_dhw_kwh),
          finiteNumOrNull(bt.nrg_heat_kwh), finiteNumOrNull(bt.nrg_dhw_kwh), startsVal
        );
      }

      const insSr = this.db.prepare(`
        INSERT INTO mpc_shadow_runs (ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const sr of mpcShadowRuns) {
        const ts = saneEpochOrNull(sr?.ts, maxTs);
        if (ts === null || !sr?.horizon_json) continue;
        insSr.run(
          ts, String(sr.horizon_json), finiteNumOrNull(sr.shadow_cost_p), finiteNumOrNull(sr.actual_cost_p),
          finiteNumOrNull(sr.shadow_comfort_err), finiteNumOrNull(sr.actual_comfort_err)
        );
      }

      this.rebuildHeatingTotals();
      this.db.exec("COMMIT");
      this._statsCache = null;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    this.checkpoint("TRUNCATE");
    return {
      readings: insertedReadings,
      events: insertedEvents,
      thermalSamples: insertedSamples,
      meterReadings: insertedMeter,
    };
  }

  async importBackupNdjsonStream(readable) {
    if (this._restoreInFlight) {
      throw new Error("Backup restore already in progress");
    }
    this._restoreInFlight = true;
    let rl = null;
    try {
      const input = typeof readable === "string" ? Readable.from([readable]) : readable;
      rl = readline.createInterface({ input, crlfDelay: Infinity });
    } catch (err) {
      this._restoreInFlight = false;
      throw err;
    }
    const existingCfg = this.getConfig();
    const maxTs = Date.now() + 7 * 86400 * 1000;
    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const BATCH_SIZE = 2000;
    let sawMeta = false;
    let nextCfg = null;
    let metaRuntime = null;
    let insertedReadings = 0;
    let insertedEvents = 0;
    let insertedSamples = 0;
    let insertedMeter = 0;

    try {
      // Stage all streamed rows into an isolated SQLite-managed temporary database so any mid-stream
      // JSON/gunzip/length error leaves main.* and config/runtime 100% untouched.
      try { this.db.exec("DETACH DATABASE restore_stage;"); } catch {}
      this.db.exec("ATTACH DATABASE '' AS restore_stage;");
    this.db.exec(`
      CREATE TABLE restore_stage.readings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        node_id INTEGER DEFAULT 1,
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
      CREATE TABLE restore_stage.events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT
      );
      CREATE TABLE restore_stage.thermal_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        rate_c_per_hr REAL NOT NULL,
        delta_t_c REAL NOT NULL,
        wind_kmh REAL,
        wind_dir INTEGER,
        solar_wm2 REAL,
        boiler_flow_c REAL
      );
      CREATE TABLE restore_stage.meter_readings (
        fuel TEXT NOT NULL,
        ts INTEGER NOT NULL,
        kwh REAL NOT NULL,
        source TEXT DEFAULT 'glowmarkt',
        PRIMARY KEY (fuel, ts)
      );
      CREATE TABLE restore_stage.tariff_rates (
        product TEXT NOT NULL,
        fuel TEXT NOT NULL,
        valid_from INTEGER NOT NULL,
        valid_to INTEGER NOT NULL,
        rate_pence REAL NOT NULL,
        PRIMARY KEY (product, fuel, valid_from)
      );
      CREATE TABLE restore_stage.ekf_state (
        node_id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        t_air REAL,
        t_env REAL,
        p_json TEXT NOT NULL,
        params_json TEXT NOT NULL,
        info_matrix_json TEXT,
        vtt_mould_index REAL NOT NULL DEFAULT 0,
        vtt_updated_ts INTEGER,
        vtt_dry_hours REAL NOT NULL DEFAULT 0,
        last_innovation_c REAL,
        last_innovation_z REAL,
        last_obs_ts INTEGER,
        q_dist_kw REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE restore_stage.fdd_incidents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        node_id INTEGER,
        severity TEXT NOT NULL,
        score REAL,
        first_seen_ts INTEGER NOT NULL,
        last_seen_ts INTEGER NOT NULL,
        resolved_ts INTEGER,
        detail TEXT
      );
      CREATE TABLE restore_stage.occupancy_histograms (
        key TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE restore_stage.boiler_telemetry (
        ts INTEGER PRIMARY KEY,
        flow_c REAL,
        return_c REAL,
        mod_pct REAL,
        pressure_bar REAL,
        dhw_active INTEGER,
        heating_active INTEGER,
        fault_code TEXT,
        sel_flow_c REAL,
        exhaust_c REAL,
        pump_mod_pct REAL,
        gas_heat_kwh REAL,
        gas_dhw_kwh REAL,
        nrg_heat_kwh REAL,
        nrg_dhw_kwh REAL,
        heat_starts INTEGER
      );
      CREATE TABLE restore_stage.mpc_shadow_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        horizon_json TEXT NOT NULL,
        shadow_cost_p REAL,
        actual_cost_p REAL,
        shadow_comfort_err REAL,
        actual_comfort_err REAL
      );
    `);

    const insR = this.db.prepare(`
      INSERT INTO restore_stage.readings (
        ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
        outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insE = this.db.prepare("INSERT INTO restore_stage.events (ts, category, title, detail) VALUES (?, ?, ?, ?)");
    const insS = this.db.prepare(`
      INSERT INTO restore_stage.thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insM = this.db.prepare(`
      INSERT INTO restore_stage.meter_readings (fuel, ts, kwh, source)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(fuel, ts) DO UPDATE SET kwh = excluded.kwh, source = excluded.source
    `);
    const insTr = this.db.prepare(`
      INSERT INTO restore_stage.tariff_rates (product, fuel, valid_from, valid_to, rate_pence)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(product, fuel, valid_from) DO UPDATE SET valid_to = excluded.valid_to, rate_pence = excluded.rate_pence
    `);
    const insEkf = this.db.prepare(`
      INSERT INTO restore_stage.ekf_state (
        node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json,
        vtt_mould_index, vtt_updated_ts, vtt_dry_hours,
        last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        ts = excluded.ts, t_air = excluded.t_air, t_env = excluded.t_env,
        p_json = excluded.p_json, params_json = excluded.params_json,
        info_matrix_json = excluded.info_matrix_json,
        vtt_mould_index = excluded.vtt_mould_index, vtt_updated_ts = excluded.vtt_updated_ts,
        vtt_dry_hours = excluded.vtt_dry_hours,
        last_innovation_c = excluded.last_innovation_c,
        last_innovation_z = excluded.last_innovation_z,
        last_obs_ts = excluded.last_obs_ts,
        q_dist_kw = excluded.q_dist_kw
    `);
    const insFdd = this.db.prepare(`
      INSERT INTO restore_stage.fdd_incidents (id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        severity = excluded.severity, score = excluded.score,
        last_seen_ts = excluded.last_seen_ts, resolved_ts = excluded.resolved_ts, detail = excluded.detail
    `);
    const insOcc = this.db.prepare(`
      INSERT INTO restore_stage.occupancy_histograms (key, json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
    `);
    const insBt = this.db.prepare(`
      INSERT INTO restore_stage.boiler_telemetry (
        ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
        sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ts) DO UPDATE SET
        flow_c = excluded.flow_c, return_c = excluded.return_c, mod_pct = excluded.mod_pct,
        pressure_bar = excluded.pressure_bar, dhw_active = excluded.dhw_active,
        heating_active = excluded.heating_active, fault_code = excluded.fault_code,
        sel_flow_c = excluded.sel_flow_c, exhaust_c = excluded.exhaust_c,
        pump_mod_pct = excluded.pump_mod_pct, gas_heat_kwh = excluded.gas_heat_kwh,
        gas_dhw_kwh = excluded.gas_dhw_kwh, nrg_heat_kwh = excluded.nrg_heat_kwh,
        nrg_dhw_kwh = excluded.nrg_dhw_kwh, heat_starts = excluded.heat_starts
    `);
    const insSr = this.db.prepare(`
      INSERT INTO restore_stage.mpc_shadow_runs (ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    // Apply buffered records into restore_stage in short synchronous SQLite transactions (never holding BEGIN across await!)
    const pendingBatch = [];
    const flushBatch = () => {
      if (pendingBatch.length === 0) return;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const rec of pendingBatch) {
          if (rec.type === "reading") {
            const r = rec.data;
            const ts = saneEpochOrNull(r?.ts, maxTs);
            if (ts === null) continue;
            insR.run(
              ts, safeNodeId(r?.node_id),
              finiteNumOrNull(r?.indoor_c), finiteNumOrNull(r?.target_c), finiteNumOrNull(r?.humidity_pct),
              r?.mode != null ? String(r.mode) : null, r?.heating_inferred ? 1 : 0,
              finiteNumOrNull(r?.outdoor_c), finiteNumOrNull(r?.apparent_c), finiteNumOrNull(r?.wind_kmh),
              finiteNumOrNull(r?.wind_dir), finiteNumOrNull(r?.solar_wm2),
              r?.presence_home == null ? null : (r.presence_home ? 1 : 0),
              r?.reason != null ? String(r.reason) : null
            );
            insertedReadings++;
          } else if (rec.type === "event") {
            const e = rec.data;
            const ts = saneEpochOrNull(e?.ts, maxTs);
            if (ts === null) continue;
            insE.run(ts, String(e.category || "info").slice(0, 32), String(e.title || "").slice(0, 256), String(e.detail || "").slice(0, 1024));
            insertedEvents++;
          } else if (rec.type === "thermal_sample") {
            const s = rec.data;
            const ts = saneEpochOrNull(s?.ts, maxTs);
            const rate = finiteNumOrNull(s?.rate_c_per_hr);
            if (ts === null || rate === null) continue;
            insS.run(
              ts, String(s.kind || "heatup").slice(0, 24), rate,
              finiteNumOrNull(s?.delta_t_c) ?? 0, finiteNumOrNull(s?.wind_kmh),
              finiteNumOrNull(s?.wind_dir), finiteNumOrNull(s?.solar_wm2), finiteNumOrNull(s?.boiler_flow_c)
            );
            insertedSamples++;
          } else if (rec.type === "meter_reading") {
            const m = rec.data;
            const ts = saneEpochOrNull(m?.ts, maxTs);
            const kwh = finiteNumOrNull(m?.kwh);
            if (!m?.fuel || ts === null || kwh === null || kwh < 0) continue;
            insM.run(String(m.fuel).slice(0, 24), ts, kwh, String(m.source || "glowmarkt").slice(0, 32));
            insertedMeter++;
          } else if (rec.type === "tariff_rate") {
            const tr = rec.data;
            const vf = saneEpochOrNull(tr?.valid_from, maxTs);
            const vt = saneEpochOrNull(tr?.valid_to, maxTs);
            const rate = finiteNumOrNull(tr?.rate_pence);
            if (!tr?.product || !tr?.fuel || vf === null || vt === null || rate === null) continue;
            insTr.run(String(tr.product).slice(0, 96), String(tr.fuel).slice(0, 24), vf, vt, rate);
          } else if (rec.type === "ekf_state") {
            const e = rec.data;
            const ts = saneEpochOrNull(e?.ts, maxTs);
            if (ts === null || !e?.p_json || !e?.params_json) continue;
            insEkf.run(
              safeNodeId(e.node_id), ts, finiteNumOrNull(e.t_air), finiteNumOrNull(e.t_env),
              String(e.p_json), String(e.params_json), e.info_matrix_json ? String(e.info_matrix_json) : null,
              Math.max(0, Math.min(6, Number(e.vtt_mould_index || 0))), saneEpochOrNull(e.vtt_updated_ts, maxTs),
              Math.max(0, Number.isFinite(Number(e.vtt_dry_hours)) ? Number(e.vtt_dry_hours) : 0),
              finiteNumOrNull(e.last_innovation_c), finiteNumOrNull(e.last_innovation_z),
              saneEpochOrNull(e.last_obs_ts, maxTs),
              Number.isFinite(Number(e.q_dist_kw)) ? Number(e.q_dist_kw) : 0
            );
          } else if (rec.type === "fdd_incident") {
            const f = rec.data;
            const fTs = saneEpochOrNull(f?.first_seen_ts, maxTs);
            const lTs = saneEpochOrNull(f?.last_seen_ts, maxTs);
            if (!f?.id || fTs === null || lTs === null) continue;
            insFdd.run(
              String(f.id).slice(0, 64), String(f.kind || "unknown").slice(0, 48), safeNodeId(f.node_id),
              String(f.severity || "info").slice(0, 16), Number(f.score || 0), fTs, lTs,
              saneEpochOrNull(f.resolved_ts, maxTs), String(f.detail || "").slice(0, 512)
            );
          } else if (rec.type === "occupancy_histogram") {
            const o = rec.data;
            const uTs = saneEpochOrNull(o?.updated_at, maxTs);
            if (!o?.key || !o?.json || uTs === null) continue;
            insOcc.run(String(o.key).slice(0, 64), String(o.json), uTs);
          } else if (rec.type === "boiler_telemetry") {
            const bt = rec.data;
            const ts = saneEpochOrNull(bt?.ts, maxTs);
            if (ts === null) continue;
            const startsVal = bt.heat_starts != null && Number.isFinite(Number(bt.heat_starts)) ? Math.round(Number(bt.heat_starts)) : null;
            insBt.run(
              ts, finiteNumOrNull(bt.flow_c), finiteNumOrNull(bt.return_c), finiteNumOrNull(bt.mod_pct),
              finiteNumOrNull(bt.pressure_bar), bt.dhw_active ? 1 : 0, bt.heating_active ? 1 : 0,
              bt.fault_code != null ? String(bt.fault_code).slice(0, 32) : null,
              finiteNumOrNull(bt.sel_flow_c), finiteNumOrNull(bt.exhaust_c), finiteNumOrNull(bt.pump_mod_pct),
              finiteNumOrNull(bt.gas_heat_kwh), finiteNumOrNull(bt.gas_dhw_kwh),
              finiteNumOrNull(bt.nrg_heat_kwh), finiteNumOrNull(bt.nrg_dhw_kwh), startsVal
            );
          } else if (rec.type === "mpc_shadow_run") {
            const sr = rec.data;
            const ts = saneEpochOrNull(sr?.ts, maxTs);
            if (ts === null || !sr?.horizon_json) continue;
            insSr.run(
              ts, String(sr.horizon_json), finiteNumOrNull(sr.shadow_cost_p), finiteNumOrNull(sr.actual_cost_p),
              finiteNumOrNull(sr.shadow_comfort_err), finiteNumOrNull(sr.actual_comfort_err)
            );
          }
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw err;
      } finally {
        pendingBatch.length = 0;
      }
    };

      for await (const line of rl) {
        if (line.length > MAX_LINE_BYTES) {
          throw new Error("NDJSON backup line exceeds maximum length");
        }
        const trimmed = line.trim();
        if (!trimmed) continue;
        const rec = JSON.parse(trimmed);
        if (rec?.type === "meta") {
          if (
            sawMeta ||
            rec.format !== "unbound-heat-backup-ndjson" ||
            ![1, 2].includes(rec.version) ||
            !rec.config ||
            typeof rec.config !== "object" ||
            Array.isArray(rec.config)
          ) {
            throw new Error("Invalid NDJSON backup metadata");
          }
          nextCfg = this._mergeRestoredConfig(rec.config, existingCfg);
          metaRuntime = rec.runtime;
          sawMeta = true;
        } else if (!sawMeta) {
          throw new Error("Invalid NDJSON backup metadata");
        } else {
          pendingBatch.push(rec);
          if (pendingBatch.length >= BATCH_SIZE) {
            flushBatch();
          }
        }
      }
      if (!sawMeta) throw new Error("Empty or invalid NDJSON backup stream");
      flushBatch();

      // Atomic synchronous cutover from restore_stage into main.* only after 100% of the stream succeeded
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.saveConfig(nextCfg);
        this.saveRuntimeState(metaRuntime);
        this.db.exec(`
          DELETE FROM main.readings;
          INSERT INTO main.readings (
            ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
            outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          )
          SELECT
            ts, node_id, indoor_c, target_c, humidity_pct, mode, heating_inferred,
            outdoor_c, apparent_c, wind_kmh, wind_dir, solar_wm2, presence_home, reason
          FROM restore_stage.readings ORDER BY id ASC;

          DELETE FROM main.events;
          INSERT INTO main.events (ts, category, title, detail)
          SELECT ts, category, title, detail FROM restore_stage.events ORDER BY id ASC;

          DELETE FROM main.thermal_samples;
          INSERT INTO main.thermal_samples (ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c)
          SELECT ts, kind, rate_c_per_hr, delta_t_c, wind_kmh, wind_dir, solar_wm2, boiler_flow_c
          FROM restore_stage.thermal_samples ORDER BY id ASC;

          DELETE FROM main.meter_readings;
          INSERT INTO main.meter_readings (fuel, ts, kwh, source)
          SELECT fuel, ts, kwh, source FROM restore_stage.meter_readings;

          DELETE FROM main.tariff_rates;
          INSERT INTO main.tariff_rates (product, fuel, valid_from, valid_to, rate_pence)
          SELECT product, fuel, valid_from, valid_to, rate_pence FROM restore_stage.tariff_rates;

          DELETE FROM main.ekf_state;
          INSERT INTO main.ekf_state (
            node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json,
            vtt_mould_index, vtt_updated_ts, vtt_dry_hours,
            last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw
          )
          SELECT
            node_id, ts, t_air, t_env, p_json, params_json, info_matrix_json,
            vtt_mould_index, vtt_updated_ts, vtt_dry_hours,
            last_innovation_c, last_innovation_z, last_obs_ts, q_dist_kw
          FROM restore_stage.ekf_state;

          DELETE FROM main.fdd_incidents;
          INSERT INTO main.fdd_incidents (id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail)
          SELECT id, kind, node_id, severity, score, first_seen_ts, last_seen_ts, resolved_ts, detail
          FROM restore_stage.fdd_incidents;

          DELETE FROM main.occupancy_histograms;
          INSERT INTO main.occupancy_histograms (key, json, updated_at)
          SELECT key, json, updated_at FROM restore_stage.occupancy_histograms;

          DELETE FROM main.boiler_telemetry;
          INSERT INTO main.boiler_telemetry (
            ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
            sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
          )
          SELECT ts, flow_c, return_c, mod_pct, pressure_bar, dhw_active, heating_active, fault_code,
                 sel_flow_c, exhaust_c, pump_mod_pct, gas_heat_kwh, gas_dhw_kwh, nrg_heat_kwh, nrg_dhw_kwh, heat_starts
          FROM restore_stage.boiler_telemetry;

          DELETE FROM main.mpc_shadow_runs;
          INSERT INTO main.mpc_shadow_runs (ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err)
          SELECT ts, horizon_json, shadow_cost_p, actual_cost_p, shadow_comfort_err, actual_comfort_err
          FROM restore_stage.mpc_shadow_runs ORDER BY id ASC;
        `);
        this.rebuildHeatingTotals();
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      this._statsCache = null;
    } finally {
      rl?.close();
      try {
        this.db.exec("DETACH DATABASE restore_stage;");
      } catch {
        try { this.db.exec("ROLLBACK"); } catch {}
        try { this.db.exec("DETACH DATABASE restore_stage;"); } catch {}
      }
      this._restoreInFlight = false;
    }
    this.checkpoint("TRUNCATE");
    return {
      readings: insertedReadings,
      events: insertedEvents,
      thermalSamples: insertedSamples,
      meterReadings: insertedMeter,
    };
  }
}
