/**
 * Smart meter (Glowmarkt / Hildebrand Bright) sync resilience:
 * labelled errors, retry on timeouts, consecutive-failure tracking, and upstream DCC delay flag.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { EventEmitter } from "node:events";
import { ThermostatDB } from "../src/db.mjs";
import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import {
  SmartMeterService,
  resolveFuelWatermarkBounds,
  filterPublishedMeterRows,
  computeRoutineLookbackDays,
  computeElectricityMeterCost,
  disaggregateGasUsage,
} from "../src/smart-meter.mjs";
import { EnergyCostService } from "../src/energy.mjs";
import { aggregateBoilerTelemetrySlots } from "../src/boiler-bus.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { parseGlowCadPayload } from "../src/local-meter.mjs";

const execFileAsync = promisify(execFile);

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

describe("Smart meter sync resilience (Glowmarkt / Bright)", () => {
  it("retries timeouts, labels errors without leaking IDs, tracks consecutive failures, and flags upstream DCC delay", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-resil-"));
    const db = new ThermostatDB(path.join(tmpDir, "sm.db"));
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        smartMeter: {
          enabled: true,
          username: "user@example.com",
          password: "pw",
          gasResourceId: "secret-gas-resource-id",
          elecResourceId: "",
          resourcesDiscoveredAt: Date.now(),
        },
      });

      // 1. Timeouts on the readings endpoint are retried, then succeed
      let readingsCalls = 0;
      const flakyFetch = async (url) => {
        if (url.endsWith("/auth")) return jsonResponse(200, { valid: true, token: "t", exp: Math.floor(Date.now() / 1000) + 3600 });
        if (url.includes("/readings")) {
          readingsCalls++;
          if (readingsCalls === 1) {
            const e = new Error("The operation was aborted due to timeout");
            e.name = "TimeoutError";
            throw e;
          }
          return jsonResponse(200, { data: [] });
        }
        return jsonResponse(200, { data: {} });
      };
      const svc = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db, fetchImpl: flakyFetch });
      svc.runPhysicsCalibration = () => ({ calibratedKw: null });
      const ok = await svc.syncNow({ days: 1 });
      assert.equal(ok.ok, true, `Expected retry to recover from a single timeout, got ${ok.error}`);
      assert.equal(readingsCalls, 2);
      assert.equal(svc.consecutiveFailures, 0);

      // 2. Persistent HTTP 500s produce a labelled error (no resource ID) and increment failures
      const brokenFetch = async (url) => {
        if (url.endsWith("/auth")) return jsonResponse(200, { valid: true, token: "t", exp: Math.floor(Date.now() / 1000) + 3600 });
        if (url.includes("/readings")) return jsonResponse(500, { error: "An error has occurred" });
        return jsonResponse(200, { data: {} });
      };
      const svc2 = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db, fetchImpl: brokenFetch });
      svc2.runPhysicsCalibration = () => ({ calibratedKw: null });
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn) => origSetTimeout(fn, 0); // skip retry backoff delays
      try {
        const r1 = await svc2.syncNow({ days: 1 });
        const r2 = await svc2.syncNow({ days: 1 });
        assert.equal(r1.ok, false);
        assert.equal(r2.consecutiveFailures, 2);
        assert.match(svc2.lastError, /readings HTTP 500: An error has occurred/);
        assert.ok(!svc2.lastError.includes("secret-gas-resource-id"), "Error must not leak resource IDs");
      } finally {
        globalThis.setTimeout = origSetTimeout;
      }

      // 3. Upstream DCC delay is flagged separately from our own sync errors
      const staleTs = Date.now() - 40 * 3600000;
      const staleCfg = deepMerge(cfg, { smartMeter: { gasLastPublishedTs: staleTs } });
      const svc3 = new SmartMeterService({ getConfig: () => staleCfg, saveConfig: () => {}, db, fetchImpl: flakyFetch });
      const status = svc3.getMeteredSummary({ sinceMs: Date.now() - 24 * 3600000, hours: 24 });
      assert.equal(status.upstreamDelayed, true);
      assert.ok(status.dccLagHours >= 39);
      assert.equal(status.consecutiveFailures, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("excludes pre-enrolment zero slots even when provider /first-time is older, preserves mid-window zeros, and handles awaiting-DCC all-zero meters", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-preenrol-"));
    const db = new ThermostatDB(path.join(tmpDir, "sm.db"));
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const DAY_MS = 86400 * 1000;
      const nowMs = Date.now();
      const firstRealSlot = Math.floor((nowMs - 2 * DAY_MS) / SLOT_MS) * SLOT_MS;
      const staleApiFirst = firstRealSlot - 4 * DAY_MS;

      // Case 1: Brand-new meter with ONLY pre-enrolment zero rows and API first/last timestamps -> awaitingDcc
      const preZeroRows = [];
      for (let i = 1; i <= 48; i++) {
        preZeroRows.push({ ts: firstRealSlot - i * SLOT_MS, kwh: 0 });
      }
      db.upsertMeterReadings("gas", preZeroRows, "glowmarkt");
      const awaitingCfg = deepMerge(DEFAULT_CONFIG, {
        smartMeter: {
          enabled: true,
          gasFirstPublishedTs: staleApiFirst,
          gasLastPublishedTs: firstRealSlot - SLOT_MS,
        },
        energy: { standingChargePence: 30.0, unitRatePence: 6.0 },
      });
      const awaitingSvc = new SmartMeterService({
        getConfig: () => awaitingCfg,
        saveConfig: () => {},
        db,
        energyService: new EnergyCostService(() => awaitingCfg),
      });
      const awaitingSummary = awaitingSvc.getMeteredSummary({ sinceMs: nowMs - 7 * DAY_MS, hours: 168 });
      assert.equal(awaitingSummary.awaitingDcc, true);
      assert.equal(awaitingSummary.gas.intervals, 0);
      assert.equal(awaitingSummary.gas.standingGbp, 0);

      // Case 2: Real data starts at firstRealSlot, includes genuine mid-window 0.0 kWh idle slots, and ends at lastRealSlot
      const realRows = [
        { ts: firstRealSlot, kwh: 0.4 },
        { ts: firstRealSlot + SLOT_MS, kwh: 0.0 },     // genuine idle slot (must be kept!)
        { ts: firstRealSlot + 2 * SLOT_MS, kwh: 0.0 }, // genuine holiday/idle slot (must be kept!)
        { ts: firstRealSlot + 3 * SLOT_MS, kwh: 1.6 },
      ];
      const lastRealSlot = firstRealSlot + 3 * SLOT_MS;
      // Add trailing unpublished zeros after lastRealSlot
      const trailingZeros = [
        { ts: lastRealSlot + SLOT_MS, kwh: 0 },
        { ts: lastRealSlot + 2 * SLOT_MS, kwh: 0 },
      ];
      db.upsertMeterReadings("gas", [...realRows, ...trailingZeros], "glowmarkt");

      const liveCfg = deepMerge(awaitingCfg, {
        smartMeter: {
          gasFirstPublishedTs: staleApiFirst, // 4 days older than firstRealSlot!
          gasLastPublishedTs: lastRealSlot,
        },
      });
      const bounds = resolveFuelWatermarkBounds(db, liveCfg.smartMeter, "gas");
      assert.equal(bounds.firstPub, firstRealSlot, "firstPub must clamp stale /first-time up to first non-zero reading");
      assert.equal(bounds.lastPub, lastRealSlot);
      assert.equal(bounds.hasAnyNonZero, true);
      assert.deepEqual(filterPublishedMeterRows([], bounds), []);

      const liveSvc = new SmartMeterService({
        getConfig: () => liveCfg,
        saveConfig: () => {},
        db,
        energyService: new EnergyCostService(() => liveCfg),
      });
      const summary = liveSvc.getMeteredSummary({ sinceMs: nowMs - 7 * DAY_MS, hours: 168 });
      assert.equal(summary.awaitingDcc, false);
      assert.equal(summary.gas.intervals, 4, "48 pre-enrolment zeros and 2 trailing zeros must be excluded; 2 mid-window zeros kept");
      assert.equal(summary.gas.coveredHours, 2);
      assert.equal(summary.gas.kwh, 2.0);
      // Standing charge for 2 hours (2/24 day * 30p = 2.5p = £0.03), NOT 26 hours!
      assert.equal(summary.gas.standingGbp, 0.03);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("widens routine sync lookback automatically for DCC lag and internal 7-day gaps without extra chunks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-lookback-"));
    const db = new ThermostatDB(path.join(tmpDir, "sm.db"));
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const DAY_MS = 86400 * 1000;
      const nowMs = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;

      // 1. Empty DB -> 7 days; explicit override respected
      assert.equal(computeRoutineLookbackDays({ db, alignedEndMs: nowMs, gasId: "g1" }), 7);
      assert.equal(computeRoutineLookbackDays({ db, alignedEndMs: nowMs, gasId: "g1", explicitDays: 1 }), 1);

      // 2. Healthy contiguous DB with ~24h DCC lag -> 3 days
      const healthyStart = nowMs - 4 * DAY_MS;
      const healthyEnd = nowMs - 24 * 3600000;
      const contiguous = [];
      for (let t = healthyStart; t <= healthyEnd; t += SLOT_MS) {
        contiguous.push({ ts: t, kwh: 0.5 });
      }
      db.upsertMeterReadings("gas", contiguous, "glowmarkt");
      const healthyLookback = computeRoutineLookbackDays({
        db,
        sm: { gasLastPublishedTs: healthyEnd },
        gasId: "g1",
        alignedEndMs: nowMs,
      });
      assert.equal(healthyLookback, 3);

      // 3. Internal 8-hour hole 4 days ago -> widens to 5 days and heals via routine syncNow()
      const gapStart = nowMs - 4 * DAY_MS + 2 * SLOT_MS;
      const gapEnd = gapStart + 16 * SLOT_MS;
      db.db.prepare("DELETE FROM meter_readings WHERE fuel = 'gas' AND ts >= ? AND ts < ?").run(gapStart, gapEnd);

      const gapLookback = computeRoutineLookbackDays({
        db,
        sm: { gasLastPublishedTs: healthyEnd },
        gasId: "g1",
        alignedEndMs: nowMs,
      });
      assert.equal(gapLookback, 5, "Routine lookback must widen to cover internal 4-day-old hole");

      // Trigger routine syncNow() (no explicit days) and verify requested `from` covers the hole and heals all 16 slots
      let requestedSpanDays = null;
      let readingsReqCount = 0;
      const healFetch = async (url) => {
        if (url.endsWith("/auth")) return jsonResponse(200, { valid: true, token: "tok", exp: Math.floor(Date.now() / 1000) + 3600 });
        if (url.includes("/first-time")) return jsonResponse(200, { data: { firstTs: Math.floor(healthyStart / 1000) } });
        if (url.includes("/last-time")) return jsonResponse(200, { data: { lastTs: Math.floor(healthyEnd / 1000) } });
        if (url.includes("/readings")) {
          readingsReqCount++;
          const u = new URL(url);
          const fromMs = Date.parse(u.searchParams.get("from") + "Z");
          const toMs = Date.parse(u.searchParams.get("to") + "Z");
          requestedSpanDays = Math.round((toMs - fromMs) / DAY_MS);
          const healed = [];
          for (let t = gapStart; t < gapEnd; t += SLOT_MS) {
            healed.push([Math.floor(t / 1000), 0.75]);
          }
          return jsonResponse(200, { data: healed });
        }
        return jsonResponse(200, { data: {} });
      };
      const cfg = deepMerge(DEFAULT_CONFIG, {
        smartMeter: {
          enabled: true,
          username: "u@example.com",
          password: "pw",
          gasResourceId: "g1",
          elecResourceId: "",
          resourcesDiscoveredAt: nowMs,
          gasLastPublishedTs: healthyEnd,
        },
      });
      const svc = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db, fetchImpl: healFetch });
      svc.runPhysicsCalibration = () => ({ calibratedKw: null });
      const res = await svc.syncNow();
      assert.equal(res.ok, true);
      assert.equal(readingsReqCount, 1, "Widened 5-day lookback must still fit in 1 Glowmarkt chunk");
      assert.ok(requestedSpanDays >= 5, `Expected lookback >= 5d, got ${requestedSpanDays}d`);
      const afterRows = db.getMeterReadingsSince("gas", gapStart, gapEnd);
      assert.equal(afterRows.length, 16, "All 16 missing gap slots should be healed by routine sync");

      // 4. Local DB lagging 4 days behind nowMs -> widens to 5 days even when remote /last-time jumps ahead
      db.db.prepare("DELETE FROM meter_readings WHERE fuel = 'gas' AND ts > ?").run(nowMs - 4 * DAY_MS);
      const lagLookback = computeRoutineLookbackDays({
        db,
        sm: { gasLastPublishedTs: nowMs - SLOT_MS },
        gasId: "g1",
        alignedEndMs: nowMs,
      });
      assert.equal(lagLookback, 5);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reconciles strictly over overlapping metered slots when DCC gaps exist (modulating & linear fallback)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-gaprec-"));
    const db = new ThermostatDB(path.join(tmpDir, "sm.db"));
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const DAY_MS = 86400 * 1000;
      // Pick a clean UTC midnight 2 days ago (24h span = 48 slots)
      const dayStart = Math.floor((Date.now() - 2 * DAY_MS) / DAY_MS) * DAY_MS;

      // Seed 24h of continuous heating thermostat telemetry (every 5 min)
      for (let m = 0; m <= 24 * 60; m += 5) {
        db.insertReading({
          ts: dayStart + m * 60000,
          node_id: 1,
          indoor_c: 20.4,
          target_c: 21.0,
          outdoor_c: 5.0,
          wind_kmh: 12,
          mode: "heat",
          heating_inferred: 1,
        });
      }

      // Seed gas meter readings for slots 0..1 and 19..47 -> 17 missing internal slots (slots 2..18 = 8.5h gap!)
      const gappedGas = [];
      for (let s = 0; s < 48; s++) {
        if (s >= 2 && s <= 18) continue; // 17 missing slots
        gappedGas.push({ ts: dayStart + s * SLOT_MS, kwh: 2.0 });
      }
      assert.equal(gappedGas.length, 31);
      db.upsertMeterReadings("gas", gappedGas, "glowmarkt");

      const cfg = deepMerge(DEFAULT_CONFIG, {
        location: { timezone: "Europe/London" },
        smartMeter: { enabled: true, gasLastPublishedTs: dayStart + 47 * SLOT_MS },
        energy: { boilerOutputKw: 5.0 },
      });
      const svc = new SmartMeterService({
        getConfig: () => cfg,
        saveConfig: () => {},
        db,
        energyService: new EnergyCostService(() => cfg),
      });

      const gappedSummary = svc.getMeteredSummary({
        sinceMs: dayStart,
        untilMs: dayStart + DAY_MS,
        hours: 24,
        nodeId: 1,
      });
      const rec = gappedSummary.reconciliation;
      assert.ok(rec);
      assert.equal(rec.missingMeterSlots, 17);
      assert.equal(rec.alignedHours, 15.5, "alignedHours must equal matched metered hours (31 * 0.5h)");
      assert.equal(rec.meteredGasKwh, 62);
      const bucketEstSum = Number(rec.buckets.reduce((s, b) => s + b.estKwh, 0).toFixed(2));
      assert.ok(Math.abs(bucketEstSum - rec.estGasKwh) <= 0.15, "Bucket estimates must sum to slot-filtered estGasKwh");

      // Compare against a complete 48-slot day: full day estGasKwh must be ~48/31 (~1.55x) higher than gapped estGasKwh!
      const missingRows = [];
      for (let s = 2; s <= 18; s++) missingRows.push({ ts: dayStart + s * SLOT_MS, kwh: 2.0 });
      db.upsertMeterReadings("gas", missingRows, "glowmarkt");
      const fullSummary = svc.getMeteredSummary({
        sinceMs: dayStart,
        untilMs: dayStart + DAY_MS,
        hours: 24,
        nodeId: 1,
      });
      assert.equal(fullSummary.reconciliation.missingMeterSlots, 0);
      assert.equal(fullSummary.reconciliation.alignedHours, 24);
      const ratio = fullSummary.reconciliation.estGasKwh / rec.estGasKwh;
      assert.ok(ratio > 1.35 && ratio < 1.75, `Full-day estimate should scale proportionally over gapped estimate (~1.55x), got ${ratio.toFixed(2)}x`);
      assert.ok(fullSummary.reconciliation.estTotalGasKwh > rec.estTotalGasKwh);

      // Also verify linear fallback path + invalid timezone graceful UTC fallback
      const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-linrec-"));
      const db2 = new ThermostatDB(path.join(tmpDir2, "sm2.db"));
      try {
        // Minimal readings (<6) so simulateModulatingBoiler returns available: false -> triggers linear fallback
        db2.insertReading({ ts: dayStart, node_id: 1, indoor_c: 20, target_c: 21, mode: "heat", heating_inferred: 1 });
        db2.insertReading({ ts: dayStart + 5 * 60000, node_id: 1, indoor_c: 20, target_c: 21, mode: "heat", heating_inferred: 1 });
        db2.insertReading({ ts: dayStart + 65 * 60000, node_id: 1, indoor_c: 20, target_c: 21, mode: "heat", heating_inferred: 1 });
        db2.insertReading({ ts: dayStart + 70 * 60000, node_id: 1, indoor_c: 20, target_c: 21, mode: "heat", heating_inferred: 1 });
        // Only slot 0 and slot 2 have gas meter rows (slot 1 is missing)
        db2.upsertMeterReadings("gas", [
          { ts: dayStart, kwh: 1.0 },
          { ts: dayStart + 2 * SLOT_MS, kwh: 1.0 },
        ], "glowmarkt");
        const badTzCfg = deepMerge(cfg, { location: { timezone: "Invalid/Timezone_XYZ" }, smartMeter: { gasLastPublishedTs: dayStart + 2 * SLOT_MS } });
        const svc2 = new SmartMeterService({ getConfig: () => badTzCfg, saveConfig: () => {}, db: db2 });
        const lin = svc2.getMeteredSummary({ sinceMs: dayStart, untilMs: dayStart + 4 * SLOT_MS, hours: 24, nodeId: 1 });
        assert.equal(lin.reconciliation.missingMeterSlots, 1);
        assert.equal(lin.reconciliation.alignedHours, 1);
        assert.ok(lin.reconciliation.estGasKwh > 0);
      } finally {
        db2.close();
        fs.rmSync(tmpDir2, { recursive: true, force: true });
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs SQLite integrity check during startupTimer and filters pre-enrolment zeros in EKF & FDD", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-startup-int-"));
    const db = new ThermostatDB(path.join(tmpDir, "engine.db"));
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const DAY_MS = 86400 * 1000;
      const nowMs = Date.now();
      const firstReal = Math.floor((nowMs - DAY_MS) / SLOT_MS) * SLOT_MS;

      // Seed 3 days of pre-enrolment zeros + 1 day of real gas & elec readings
      const preGas = [];
      const preElec = [];
      for (let i = 1; i <= 144; i++) {
        preGas.push({ ts: firstReal - i * SLOT_MS, kwh: 0 });
        preElec.push({ ts: firstReal - i * SLOT_MS, kwh: 0 });
      }
      const realGas = [];
      const realElec = [];
      for (let i = 0; i < 24; i++) {
        // Non-space gas burst of 0.5 kWh with moderate 0.50 kWh elec (only +0.15 above 0.35 baseline -> NOT an elec spike,
        // whereas if 144 pre-enrolment 0.0 kWh rows leaked in, elecBaseline would drop to 0.0 and falsely classify 0.50 as a spike!)
        realGas.push({ ts: firstReal + i * SLOT_MS, kwh: i === 12 ? 0.5 : 0.05 });
        realElec.push({ ts: firstReal + i * SLOT_MS, kwh: i === 12 ? 0.50 : 0.35 });
      }
      db.upsertMeterReadings("gas", [...preGas, ...realGas], "glowmarkt");
      db.upsertMeterReadings("electricity", [...preElec, ...realElec], "glowmarkt");
      db.saveConfig(deepMerge(DEFAULT_CONFIG, {
        energy: { boiler: { hasGasHobOrOven: true } },
        smartMeter: {
          enabled: true,
          gasFirstPublishedTs: firstReal - 5 * DAY_MS,
          gasLastPublishedTs: firstReal + 23 * SLOT_MS,
          elecFirstPublishedTs: firstReal - 5 * DAY_MS,
          elecLastPublishedTs: firstReal + 23 * SLOT_MS,
        },
      }));

      const matter = new EventEmitter();
      matter.connected = true;
      matter.getAllThermostats = () => [{ nodeId: 1, temperatureC: 20.5, targetC: 21.0, mode: "heat", heatingInferred: true, available: true }];
      matter.getThermostatState = () => matter.getAllThermostats()[0];
      matter.setThermostat = async () => ({ ok: true });
      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 6.0, humidityPct: 70 }, exposure: { windHeatLossMultiplier: 1.0 } });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, enabled: true });
      presence.poll = () => {};

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      assert.equal(engine.dbIntegrity.detail, "pending");
      assert.equal(engine.dbIntegrity.checkedAt, null);

      // Run start() with accelerated startupTimer so we test the actual startupTimer callback without sleeping 3s
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 3000 ? 10 : ms, ...args);
      try {
        engine.start();
        await new Promise((r) => origSetTimeout(r, 60));
      } finally {
        globalThis.setTimeout = origSetTimeout;
      }

      assert.equal(engine.dbIntegrity.ok, true);
      assert.equal(engine.dbIntegrity.detail, "ok");
      assert.ok(Number.isFinite(engine.dbIntegrity.checkedAt) && engine.dbIntegrity.checkedAt > 0);

      // FDD disaggregation must filter out the 144 pre-enrolment 0.0 kWh rows so elecBaseline stays at 0.35 kWh
      // and slot 12 (0.50 kWh) does NOT falsely trigger elecSpike (+0.35 hob probability boost).
      const fddWithPreZeros = engine.evaluateFddDiagnostics(nowMs, { force: true });
      assert.ok(fddWithPreZeros?.disaggregation);
      assert.equal(fddWithPreZeros.disaggregation.totalGasKwh, Number((0.5 + 23 * 0.05).toFixed(2)));

      // Remove pre-enrolment zeros and confirm FDD disaggregation produces the exact same hob/dhw split!
      db.db.prepare("DELETE FROM meter_readings WHERE ts < ?").run(firstReal);
      const fddClean = engine.evaluateFddDiagnostics(nowMs, { force: true });
      assert.equal(fddWithPreZeros.disaggregation.hobOvenKwh, fddClean.disaggregation.hobOvenKwh);
      assert.equal(fddWithPreZeros.disaggregation.dhwKwh, fddClean.disaggregation.dhwKwh);

      // When thermostat history starts later than backfilled smart-meter history, FDD disaggregation
      // must exclude pre-install gas slots (before thermostat telemetry began) so pre-install space
      // heating is not misattributed to DHW.
      const thStart = firstReal + 12 * SLOT_MS;
      db.insertReading({ ts: thStart, node_id: 1, indoor_c: 20.5, target_c: 21.0, outdoor_c: 5.0, mode: "heat", heating_inferred: 1 });
      db.insertReading({ ts: thStart + 10 * 60000, node_id: 1, indoor_c: 20.6, target_c: 21.0, outdoor_c: 5.0, mode: "heat", heating_inferred: 1 });
      const fddAligned = engine.evaluateFddDiagnostics(nowMs, { force: true });
      assert.ok(fddAligned.disaggregation.totalGasKwh < fddClean.disaggregation.totalGasKwh, "Pre-install gas slots before first thermostat reading must be excluded from FDD disaggregation");
      assert.equal(fddAligned.disaggregation.totalGasKwh, Number((0.5 + 11 * 0.05).toFixed(2)));

      engine.stop();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists Agile tariff slots into SQLite tariff_rates and looks up evicted/offline historical rates (UH-AUD-18)", async () => {
    const db = new ThermostatDB(":memory:");
    const origFetch = globalThis.fetch;
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        energy: {
          heatingSource: "heat_pump",
          tariffMode: "octopus_agile",
          octopusAgileProduct: "AGILE-24-10-01",
          octopusRegion: "C",
        },
      });
      db.saveConfig(cfg);
      const oldMs = Date.parse("2026-01-10T02:00:00Z");
      const liveMs = Math.floor(Date.now() / 1800000) * 1800000;

      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { valid_from: new Date(oldMs).toISOString(), valid_to: new Date(oldMs + 1800000).toISOString(), value_inc_vat: 8.0 },
            { valid_from: new Date(liveMs).toISOString(), valid_to: new Date(liveMs + 1800000).toISOString(), value_inc_vat: 58.0 },
          ],
        }),
      });
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => ({}), getAllNodes: () => [] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 6 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      await engine.energy.refreshTariff();
      const persisted = db.getTariffRatesSince("AGILE-24-10-01", "electricity", 0);
      assert.equal(persisted.length, 2, "refreshTariff() must persist slots into SQLite tariff_rates");

      // Evict the historical slot from in-memory liveElecTariff via a narrower fetch
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { valid_from: new Date(liveMs).toISOString(), valid_to: new Date(liveMs + 1800000).toISOString(), value_inc_vat: 58.0 },
          ],
        }),
      });
      await engine.energy.refreshTariff();
      assert.equal(
        engine.energy.getActiveElectricityUnitRatePence(new Date(oldMs)).unitRatePence,
        8.0,
        "Evicted historical Agile slot must resolve from SQLite tariff_rates instead of live 58p spot rate"
      );

      // Defensive { db } wrapper unwrapping + offline restart SQLite lookup without any live fetch
      const offlineSvc = new EnergyCostService(() => cfg, { db });
      assert.equal(
        offlineSvc.getActiveElectricityUnitRatePence(new Date(oldMs)).unitRatePence,
        8.0,
        "Offline EnergyCostService with { db } wrapper must still resolve persisted historical slots from SQLite"
      );
    } finally {
      globalThis.fetch = origFetch;
      db.close();
    }
  });

  it("retains live glow_cad_mqtt readings (including 0.0 kWh slots) when Bright cloud watermark lags (UH-AUD-19)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const alignedNow = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
      const cfg = deepMerge(DEFAULT_CONFIG, {
        smartMeter: {
          enabled: true,
          gasResourceId: "g1",
          gasLastPublishedTs: alignedNow - 18 * 3600000, // 18h lagging Bright cloud watermark
        },
        bridges: { glowCad: { enabled: true } },
      });
      // Seed 24 half-hour local Glow CAD slots including genuine 0.0 kWh idle slots at the tail
      const cadRows = Array.from({ length: 24 }, (_, i) => ({
        ts: alignedNow - (24 - i) * SLOT_MS,
        kwh: i >= 20 ? 0.0 : 0.75,
      }));
      db.upsertMeterReadings("gas", cadRows, "glow_cad_mqtt");

      const bounds = resolveFuelWatermarkBounds(db, cfg.smartMeter, "gas");
      assert.equal(bounds.lastPub, alignedNow - SLOT_MS, "Watermark must advance to latest glow_cad_mqtt slot");
      const svc = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db });
      const summary = svc.getMeteredSummary({ sinceMs: alignedNow - 86400000, untilMs: alignedNow, hours: 24 });
      assert.equal(summary.gas.intervals, 24, "All 24 local Glow CAD slots (including trailing 0.0 kWh slots) must be retained");
      assert.equal(summary.gas.kwh, 15.0);
    } finally {
      db.close();
    }
  });

  it("rejects Glow CAD HAN 0-sentinel reboot spikes and scales W/kW/Wh payloads accurately (UH-AUD-20)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const matter = Object.assign(new EventEmitter(), { connected: true, getState: () => ({}), getAllNodes: () => [] });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 6 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      const slot = Math.floor(Date.now() / 1800000) * 1800000 + 60000;
      engine._ingestGlowCadReading({ ts: slot, fuel: "gas", dayKwh: 12.40, cumulativeKwh: null });
      engine._ingestGlowCadReading({ ts: slot + 10000, fuel: "gas", dayKwh: 0, cumulativeKwh: null }); // HAN drop sentinel
      engine._ingestGlowCadReading({ ts: slot + 20000, fuel: "gas", dayKwh: 12.41, cumulativeKwh: null }); // HAN recovery

      const rows = db.getMeterReadingsSince("gas", slot - 60000);
      assert.equal(rows.length, 1);
      assert.ok(Math.abs(rows[0].kwh - 0.01) < 0.001, `Expected 0.01 kWh real delta instead of 12.41 phantom spike, got ${rows[0].kwh}`);

      // Physically impossible > 45 kW jump (e.g. +5.0 kWh in 10s = 1800 kW) must also be rejected
      engine._ingestGlowCadReading({ ts: slot + 30000, fuel: "gas", dayKwh: 17.41, cumulativeKwh: null });
      const afterSpike = db.getMeterReadingsSince("gas", slot - 60000);
      assert.ok(Math.abs(afterSpike[0].kwh - 0.01) < 0.001, `Expected impossible 1800 kW spike to be rejected, got ${afterSpike[0].kwh}`);

      // Unit scaling across W, kW, and Wh
      const jitter5W = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({ powerWatts: -5 }));
      assert.equal(jitter5W.powerWatts, -5);
      assert.equal(jitter5W.exportWatts, 5, "Explicit powerWatts must never multiply by 1000");

      const exportKw = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({ power: { value: 0, export: 1.8, units: "kW" } }));
      assert.equal(exportKw.exportWatts, 1800, "1.8 kW export must scale to 1800 W");

      const elecWh = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({
        electricitymeter: {
          power: { value: 1250, units: "W" },
          energy: { import: { day: 3500, cumulative: 120000, units: "Wh" } },
        },
      }));
      assert.equal(elecWh.powerWatts, 1250);
      assert.equal(elecWh.dayKwh, 3.5);
      assert.equal(elecWh.cumulativeKwh, 120);

      const gasWh = parseGlowCadPayload("glow/CAD/SENSOR/gasmeter", JSON.stringify({
        gasmeter: {
          power: { value: 4500, units: "W" },
          energy: { import: { day: 2500, cumulative: 500000, units: "Wh" } },
        },
      }));
      assert.equal(gasWh.powerWatts, 4500);
      assert.equal(gasWh.dayKwh, 2.5);
      assert.equal(gasWh.cumulativeKwh, 500);

      // Edge cases: gas cumulative:0 with cumulativevol > 0, explicit exportUnits:"kW", explicit dayKwh under Wh units
      const gasVolFallback = parseGlowCadPayload("glow/CAD/SENSOR/gasmeter", JSON.stringify({
        gasmeter: { energy: { import: { day: 12.4, cumulative: 0, cumulativevol: 100, units: "kWh" } } },
      }));
      assert.ok(gasVolFallback.cumulativeKwh > 1118 && gasVolFallback.cumulativeKwh < 1120);
      const explicitKwExp = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({
        electricitymeter: { power: { value: 0, export: 60, exportUnits: "kW" } },
      }));
      assert.equal(explicitKwExp.exportWatts, 60000);
      const explicitDayKwh = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({
        electricitymeter: { dayKwh: 12.4, energy: { units: "Wh" } },
      }));
      assert.equal(explicitDayKwh.dayKwh, 12.4);

      // Same-day dayKwh downward glitch across a 30m boundary must NOT rebase & inject a phantom spike
      const t1359 = Date.parse("2026-01-15T13:59:00Z");
      engine._glowCadLastCum.clear();
      engine._ingestGlowCadReading({ ts: t1359, fuel: "electricity", dayKwh: 12.40, cumulativeKwh: null });
      engine._ingestGlowCadReading({ ts: t1359 + 60000, fuel: "electricity", dayKwh: 0.50, cumulativeKwh: null });
      engine._ingestGlowCadReading({ ts: t1359 + 21 * 60000, fuel: "electricity", dayKwh: 12.45, cumulativeKwh: null });
      const elecRows = db.getMeterReadingsSince("electricity", t1359 - 60000);
      assert.equal(elecRows.length, 1);
      assert.ok(Math.abs(elecRows[0].kwh - 0.05) < 0.001, `Expected 0.05 kWh (not 11.95 kWh phantom spike), got ${elecRows[0].kwh}`);

      // UK BST midnight day-counter reset (22:59Z = 23:59 BST -> 23:00Z = 00:00 BST) rebases cleanly and records 00:00 slot
      const tBst2359 = Date.parse("2026-07-15T22:59:00Z");
      engine._glowCadLastCum.clear();
      engine._ingestGlowCadReading({ ts: tBst2359, fuel: "electricity", dayKwh: 8.40, cumulativeKwh: null });
      engine._ingestGlowCadReading({ ts: tBst2359 + 60000, fuel: "electricity", dayKwh: 0, cumulativeKwh: null });
      engine._ingestGlowCadReading({ ts: tBst2359 + 11 * 60000, fuel: "electricity", dayKwh: 0.25, cumulativeKwh: null });
      const bstRows = db.getMeterReadingsSince("electricity", tBst2359);
      assert.equal(bstRows.length, 1);
      assert.ok(Math.abs(bstRows[0].kwh - 0.25) < 0.001, `Expected 0.25 kWh after BST midnight rollover, got ${bstRows[0].kwh}`);

      // cumulativeKwh: 0 (unpopulated register) must not mask positive dayKwh deltas
      const tCumZero = Date.parse("2026-01-16T10:00:00Z");
      engine._glowCadLastCum.clear();
      engine._ingestGlowCadReading({ ts: tCumZero, fuel: "electricity", dayKwh: 5.00, cumulativeKwh: 0 });
      engine._ingestGlowCadReading({ ts: tCumZero + 60000, fuel: "electricity", dayKwh: 5.40, cumulativeKwh: 0 });
      const cumZeroRows = db.getMeterReadingsSince("electricity", tCumZero - 60000);
      const hitZero = cumZeroRows.find((r) => r.ts === tCumZero);
      assert.ok(hitZero && Math.abs(hitZero.kwh - 0.40) < 0.001, `Expected 0.40 kWh from dayKwh when cumulativeKwh=0, got ${hitZero?.kwh}`);
    } finally {
      db.close();
    }
  });

  it("reports per-fuel gasDccLagHours independently and verifies audit-live.mjs Check #7 runtime behavior (UH-AUD-36)", async () => {
    const db = new ThermostatDB(":memory:");
    let mockServer = null;
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const t0 = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
      const cfg = deepMerge(DEFAULT_CONFIG, {
        energy: { heatingSource: "gas_boiler" },
        smartMeter: {
          enabled: true,
          gasResourceId: "g1",
          elecResourceId: "e1",
          gasLastPublishedTs: t0 - 48 * 3600000,
          elecLastPublishedTs: t0 - SLOT_MS,
        },
      });
      db.upsertMeterReadings("gas", [{ ts: t0 - 48.5 * 3600000, kwh: 1.8 }], "glowmarkt");
      db.upsertMeterReadings("electricity", Array.from({ length: 48 }, (_, i) => ({
        ts: t0 - (i + 1) * SLOT_MS,
        kwh: 0.35,
      })), "glowmarkt");

      const svc = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db });
      const summary = svc.getMeteredSummary({ sinceMs: t0 - 86400000, untilMs: t0, hours: 24 });
      assert.equal(summary.gas.intervals, 0);
      assert.equal(summary.electricity.intervals, 48);
      assert.ok(summary.gasDccLagHours >= 47, `Expected gasDccLagHours >= 47h, got ${summary.gasDccLagHours}`);
      assert.ok(summary.elecDccLagHours <= 1.0, `Expected elecDccLagHours <= 1h, got ${summary.elecDccLagHours}`);
      assert.ok(summary.dccLagHours >= 47, `Primary dccLagHours on gas_boiler must follow gas lag, got ${summary.dccLagHours}`);
      assert.equal(summary.upstreamDelayed, true);
      assert.equal(summary.awaitingDcc, true);

      // Fixed electric heating honors unitRatePence in computeElectricityMeterCost too (UH-AUD-33)
      const hpElecCost = computeElectricityMeterCost({
        readings: [{ ts: t0 - SLOT_MS, kwh: 10.0 }],
        energyCfg: { heatingSource: "heat_pump", tariffMode: "fixed", unitRatePence: 21.5, tou: { enabled: false, amberRatePence: 25, standingChargePence: 0 } },
        days: 1,
      });
      assert.equal(hpElecCost.unitCostGbp, 2.15);

      // Runtime-verify scripts/audit-live.mjs Check #7 against a local mock HTTP server
      let activeSm7 = {
        enabled: true,
        consecutiveFailures: 0,
        lastError: null,
        hasGasResource: true,
        gasDccLagHours: 48.0,
        elecDccLagHours: 0.5,
        dccLagHours: 48.0,
        upstreamDelayed: false, // Even if upstreamDelayed were false, Check #7 must catch gasDccLagHours >= 12!
        awaitingDcc: true,
        reconciliation: null,
      };
      mockServer = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/healthz") {
          return res.end(JSON.stringify({ ok: true, matterConnected: true, dbIntegrity: true }));
        }
        if (req.url === "/api/status") {
          return res.end(JSON.stringify({
            ok: true,
            matterConnected: true,
            config: { energy: { heatingSource: "gas_boiler" }, control: { strategy: "priority_rules", empcPreset: "balanced" }, bridges: { boilerBus: { enabled: false } } },
            thermostat: { available: true, temperatureC: 20.0, targetC: 20.5, mode: "heat", stale: false },
            decision: { reasonCode: "schedule", desiredTargetC: 20.5 },
            ekf: null,
            empc: null,
            smartMeter7d: activeSm7,
            energy7d: { heatingSource: "gas_boiler" },
            fdd: null,
            advisor: { recommendations: [] },
            bridges: { boilerBus: { enabled: false } },
          }));
        }
        if (req.url?.startsWith("/api/empc/plan")) {
          return res.end(JSON.stringify({ ok: false, reason: "disabled" }));
        }
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
      const { port } = mockServer.address();

      // Case A: 48h gas lag with 0.5h fresh elec must trigger WARN gas DCC delayed
      const runA = await execFileAsync(process.execPath, ["scripts/audit-live.mjs", "--url", `http://127.0.0.1:${port}`]).catch((e) => e);
      assert.match(String(runA.stdout || ""), /WARN.*7\. Smart-meter sync health.*gas DCC delayed \(gasLag=48h, elecLag=0\.5h\)/);

      // Case B: gasDccLagHours: null / elecDccLagHours: null must NOT coerce null -> 0h
      activeSm7 = {
        enabled: true,
        consecutiveFailures: 0,
        lastError: null,
        hasGasResource: true,
        gasDccLagHours: null,
        elecDccLagHours: null,
        dccLagHours: null,
        upstreamDelayed: false,
        awaitingDcc: true,
        reconciliation: null,
      };
      const runB = await execFileAsync(process.execPath, ["scripts/audit-live.mjs", "--url", `http://127.0.0.1:${port}`]).catch((e) => e);
      assert.match(String(runB.stdout || ""), /WARN.*7\. Smart-meter sync health.*awaiting initial gas DCC readings/);
      assert.doesNotMatch(String(runB.stdout || ""), /gas=0h|elec=0h/);
    } finally {
      if (mockServer) await new Promise((r) => mockServer.close(r));
      db.close();
    }
  });

  it("blends live boiler_telemetry CH/DHW across estimated/hybrid/boiler_bus modes, disaggregates gas with boiler ratios, and populates boilerLiveFallback while awaiting DCC", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const baseMs = Date.UTC(2026, 11, 30, 8, 0, 0);
      const endMs = baseMs + 4 * SLOT_MS; // 2-hour window (4 x 30m slots)
      const cfg = deepMerge(DEFAULT_CONFIG, {
        energy: {
          heatingSource: "gas_boiler",
          tariffMode: "octopus",
          octopusProduct: "SILVER-24-12-31",
          unitRatePence: 6.24,
          boiler: {
            preset: "worcester_greenstar_4000_25",
            hasGasHobOrOven: true,
            hobAllowanceKwhPerDay: 1.0,
          },
        },
        smartMeter: {
          enabled: true,
          username: "user@example.com",
          password: "secret",
          gasResourceId: "gas-res-1",
          gasFirstPublishedTs: baseMs - 48 * 3600000,
          gasLastPublishedTs: baseMs - 24 * 3600000,
        },
      });
      db.saveConfig(cfg);
      // Persist distinct per-slot gas tariff rates (5.0p in slots 0-1, 10.0p in slots 2-3)
      db.upsertTariffRates("SILVER-24-12-31", "gas", [
        { validFrom: baseMs, validTo: baseMs + 2 * SLOT_MS, ratePence: 5.0 },
        { validFrom: baseMs + 2 * SLOT_MS, validTo: endMs, ratePence: 10.0 },
      ]);

      // Thermostat readings across all 4 slots (calling for heat in slots 0-2, idle in slot 3)
      const readings = [];
      for (let m = 0; m <= 120; m += 5) {
        const ts = baseMs + m * 60000;
        const heating = m < 90;
        readings.push({
          ts,
          indoor_c: heating ? 19.5 : 21.2,
          target_c: 21.0,
          outdoor_c: 6.0,
          mode: "heat",
          heating_inferred: heating ? 1 : 0,
          reason: "schedule",
        });
      }
      const svc = new EnergyCostService(() => cfg, db);

      // 1. Zero boiler telemetry -> bit-for-bit estimated fallback
      const estOnly = svc.computeEnergySummary({
        summary: { heatingMinutes: 90 },
        readings,
        hours: 2,
        sinceMs: baseMs,
        untilMs: endMs,
        boilerTelemetryBySlot: null,
      });
      assert.equal(estOnly.consumptionSource, "estimated");
      assert.equal(estOnly.dhwKwh, null);
      assert.equal(estOnly.dhwCost, null);
      assert.equal(estOnly.boilerTotalKwh, null);
      assert.equal(estOnly.boilerCoveragePct, 0);
      assert.ok(estOnly.estKwh > 0);

      // Build covered boiler telemetry map:
      // Slot 0 (5p): 2.0 kWh CH (1.84 net -> 92% eff), 0.0 DHW, 12m burn
      // Slot 1 (5p): 0.0 kWh CH (truthful idle override even though thermostat called!), 1.0 kWh DHW, 8m DHW burn
      // Slot 2 (10p): 1.5 kWh CH (1.35 net -> 90% eff), 2.0 kWh DHW, 10m CH + 12m DHW burn
      // Slot 3 (10p): 0.0 kWh CH, 0.0 kWh DHW
      const fullBoilerMap = new Map([
        [baseMs, { coveredMs: SLOT_MS, chKwhEst: 2.0, chNetKwhEst: 1.84, dhwKwhEst: 0.0, chBurnMs: 12 * 60000, dhwBurnMs: 0 }],
        [baseMs + SLOT_MS, { coveredMs: SLOT_MS, chKwhEst: 0.0, chNetKwhEst: 0.0, dhwKwhEst: 1.0, chBurnMs: 0, dhwBurnMs: 8 * 60000 }],
        [baseMs + 2 * SLOT_MS, { coveredMs: SLOT_MS, chKwhEst: 1.5, chNetKwhEst: 1.35, dhwKwhEst: 2.0, chBurnMs: 10 * 60000, dhwBurnMs: 12 * 60000 }],
        [baseMs + 3 * SLOT_MS, { coveredMs: SLOT_MS, chKwhEst: 0.0, chNetKwhEst: 0.0, dhwKwhEst: 0.0, chBurnMs: 0, dhwBurnMs: 0 }],
      ]);

      // 2. Full boiler coverage (100% -> boiler_bus) with per-slot gas tariff pricing
      const fullRes = svc.computeEnergySummary({
        summary: { heatingMinutes: 90 },
        readings,
        hours: 2,
        sinceMs: baseMs,
        untilMs: endMs,
        boilerTelemetryBySlot: fullBoilerMap,
      });
      assert.equal(fullRes.consumptionSource, "boiler_bus");
      assert.equal(fullRes.boilerCoveragePct, 100);
      assert.equal(fullRes.boilerMeasuredHours, 2.0);
      assert.equal(fullRes.estKwh, 3.5);
      // CH cost = 2.0 * 5p + 1.5 * 10p = 25p = £0.25
      assert.equal(fullRes.estCost, 0.25);
      assert.equal(fullRes.dhwKwh, 3.0);
      // DHW cost = 1.0 * 5p + 2.0 * 10p = 25p = £0.25
      assert.equal(fullRes.dhwCost, 0.25);
      assert.equal(fullRes.dhwMinutes, 20);
      assert.equal(fullRes.effectiveBurnerMinutes, 22);
      assert.equal(fullRes.boilerTotalKwh, 6.5);
      assert.equal(fullRes.boilerTotalCost, 0.5);
      assert.equal(fullRes.boilerAvgEfficiencyPct, 91); // (1.84 + 1.35) / 3.5 = 91.1%
      assert.ok(fullRes.estTotalHouseholdGasKwh > fullRes.boilerTotalKwh, "Gas hob allowance must remain in household gas total");

      // 3. Partial boiler coverage (2 of 4 slots -> 50% hybrid)
      const partialMap = new Map([
        [baseMs + 2 * SLOT_MS, fullBoilerMap.get(baseMs + 2 * SLOT_MS)],
        [baseMs + 3 * SLOT_MS, fullBoilerMap.get(baseMs + 3 * SLOT_MS)],
      ]);
      const hybridRes = svc.computeEnergySummary({
        summary: { heatingMinutes: 90 },
        readings,
        hours: 2,
        sinceMs: baseMs,
        untilMs: endMs,
        boilerTelemetryBySlot: partialMap,
      });
      assert.equal(hybridRes.consumptionSource, "hybrid");
      assert.equal(hybridRes.boilerCoveragePct, 50);
      assert.equal(hybridRes.boilerMeasuredHours, 1.0);
      assert.equal(hybridRes.dhwKwh, 2.0);
      assert.equal(hybridRes.dhwCost, 0.2);
      assert.ok(hybridRes.estKwh > 1.5, "Hybrid mode must add simulated CH from uncovered slots 0-1 to measured slot 2");

      // 4. disaggregateGasUsage() with boilerTelemetryBySlot uses exact CH/DHW split & clamps gas-hob excess
      const gasMeterReadings = [
        { ts: baseMs, kwh: 2.0 }, // 100% CH
        { ts: baseMs + SLOT_MS, kwh: 1.0 }, // 100% DHW
        { ts: baseMs + 2 * SLOT_MS, kwh: 5.0 }, // boiler 1.5 CH + 2.0 DHW = 3.5; excess 5.0 - 3.5*1.15 = 0.975 hob -> DHW bucket
      ];
      const disagg = disaggregateGasUsage({
        gasMeterReadings,
        thermostatReadings: [],
        energyCfg: cfg.energy,
        boilerTelemetryBySlot: fullBoilerMap,
      });
      assert.equal(disagg.coveredSlots, 3);
      assert.equal(disagg.unclassifiedKwh, 0);
      // Slot 0: 2.0 CH; Slot 1: 0 CH; Slot 2: boilerFuel=4.025 * (1.5/3.5)=1.725 CH -> total ~3.73 CH
      assert.ok(Math.abs(disagg.spaceHeatingKwh - 3.73) < 0.03, `Expected ~3.73 kWh space heating, got ${disagg.spaceHeatingKwh}`);
      assert.ok(Math.abs(disagg.dhwKwh - 4.27) < 0.03, `Expected ~4.27 kWh DHW+hob, got ${disagg.dhwKwh}`);

      // 5. SmartMeterService.getMeteredSummary() populates boilerLiveFallback while awaitingDcc === true
      for (let k = 0; k < 60; k++) {
        const ts = baseMs + k * 30000;
        const dhwOn = k < 20;
        const chOn = k >= 30 && k < 50;
        db.insertBoilerTelemetry({
          ts,
          flowTempC: dhwOn ? 48 : (chOn ? 53 : 33),
          modulationPct: dhwOn ? 45 : (chOn ? 34 : 0),
          heatingActive: chOn,
          dhwActive: dhwOn,
          nrgHeatKwh: chOn ? (k - 30) * (1.10 / 20) : (k >= 50 ? 1.10 : 0),
          nrgDhwKwh: dhwOn ? k * (1.80 / 20) : 1.80,
        });
      }
      const smSvc = new SmartMeterService({ getConfig: () => cfg, db, energyService: svc });
      const smSummary = smSvc.getMeteredSummary({ sinceMs: baseMs, untilMs: baseMs + SLOT_MS, hours: 0.5, nodeId: 1 });
      assert.equal(smSummary.awaitingDcc, true);
      assert.ok(smSummary.boilerLiveFallback, "boilerLiveFallback must populate while awaiting DCC");
      assert.equal(smSummary.boilerLiveFallback.coveredHours, 0.5);
      assert.equal(smSummary.boilerLiveFallback.coveragePct, 100);
      assert.ok(smSummary.boilerLiveFallback.chKwh > 1.0 && smSummary.boilerLiveFallback.chKwh < 1.5);
      assert.ok(smSummary.boilerLiveFallback.dhwKwh > 1.7 && smSummary.boilerLiveFallback.dhwKwh < 2.3);
      assert.equal(
        smSummary.boilerLiveFallback.totalKwh,
        Number((smSummary.boilerLiveFallback.chKwh + smSummary.boilerLiveFallback.dhwKwh).toFixed(2))
      );
      assert.equal(
        smSummary.boilerLiveFallback.totalCostGbp,
        Number((smSummary.boilerLiveFallback.chCostGbp + smSummary.boilerLiveFallback.dhwCostGbp).toFixed(2))
      );
      // Verify aggregateBoilerTelemetrySlots helper agrees
      const aggCheck = aggregateBoilerTelemetrySlots(db.getBoilerTelemetrySince(baseMs, 2000, baseMs + SLOT_MS), { energyCfg: cfg.energy });
      assert.equal(aggCheck.size, 1);
    } finally {
      db.close();
    }
  });
});
