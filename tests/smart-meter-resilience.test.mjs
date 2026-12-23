/**
 * Smart meter (Glowmarkt / Hildebrand Bright) sync resilience:
 * labelled errors, retry on timeouts, consecutive-failure tracking, and upstream DCC delay flag.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { EventEmitter } from "node:events";
import { ThermostatDB } from "../src/db.mjs";
import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import {
  SmartMeterService,
  resolveFuelWatermarkBounds,
  filterPublishedMeterRows,
  computeRoutineLookbackDays,
} from "../src/smart-meter.mjs";
import { EnergyCostService } from "../src/energy.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";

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
});
