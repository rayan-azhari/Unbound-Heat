/**
 * Smart meter (Glowmarkt / Hildebrand Bright) sync resilience:
 * labelled errors, retry on timeouts, consecutive-failure tracking, and upstream DCC delay flag.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ThermostatDB } from "../src/db.mjs";
import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { SmartMeterService } from "../src/smart-meter.mjs";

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
});
