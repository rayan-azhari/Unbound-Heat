/**
 * Unbound Heat — Layer 2 Guardrail: Real-Engine API <-> UI Contract Suite
 *
 * Spins up a real HeatingAutomationEngine + HTTP server (against a temp SQLite DB)
 * and verifies that:
 *   1. Every dotted property chain read from canonical API/status objects across
 *      public/app.js and public/js/*.mjs actually exists on real backend payloads.
 *   2. Feeding a real /api/status response into every pure frontend view-model
 *      adapter (Everyday Summary, Lab Panels, Quick Boost, Room Grid, FDD, Advisor)
 *      populates real values without silent undefined/placeholder regressions.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { ThermostatDB } from "../src/db.mjs";
import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";
import {
  extractEverydaySummary,
  extractLabPanelsViewModel,
  buildAdaptiveBoostPresets,
} from "../public/js/status-adapter.mjs";
import {
  buildRoomCardsModel,
  renderFddDisaggHtml,
  renderOptimalAdvisorHtml,
} from "../public/js/room-grid.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uh-contract-"));
  const db = new ThermostatDB(path.join(dir, "thermostat.db"));
  return {
    db,
    cleanup: () => {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

class ContractStubMatter extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.nodes = [
      {
        nodeId: 1,
        physicalNodeId: 1,
        connected: true,
        stale: false,
        available: true,
        vendor: "tado",
        model: "Smart Thermostat X",
        serial: "TX-001",
        firmware: "1.0",
        temperatureC: 20.4,
        targetC: 21.0,
        minC: 5,
        maxC: 25,
        setpointStepC: 0.5,
        mode: "heat",
        piHeatingDemand: 45,
        runningState: 1,
        heatingActive: true,
        humidityPct: 51,
        batteryPct: 92,
        lastUpdatedAt: Date.now(),
        lastReportAt: Date.now(),
        lastTempReportAt: Date.now(),
        heatingInferred: false,
      },
    ];
  }
  getState(nodeId = 1) { return this.nodes.find((n) => n.nodeId === Number(nodeId)) || this.nodes[0]; }
  getAllNodes() { return this.nodes; }
  getAllSensors() { return []; }
  getNodeIds() { return this.nodes.map((n) => n.nodeId); }
  async setSystemMode(mode) { this.nodes[0].mode = mode; return { ok: true }; }
  async setTargetTemperature(targetC) { this.nodes[0].targetC = targetC; return { ok: true }; }
}

const JS_AND_DOM_PROPS = new Set([
  "length", "map", "filter", "forEach", "find", "some", "every", "reduce", "slice", "join",
  "includes", "push", "pop", "sort", "concat", "flat", "flatMap", "toFixed", "toString",
  "toLowerCase", "toUpperCase", "trim", "split", "replace", "match", "test", "startsWith",
  "endsWith", "padStart", "indexOf", "keys", "values", "entries", "hasOwnProperty",
  "textContent", "innerHTML", "value", "checked", "classList", "className", "style", "dataset",
  "addEventListener", "querySelector", "querySelectorAll", "closest", "appendChild", "remove",
  "focus", "blur", "setAttribute", "getAttribute", "hasAttribute", "preventDefault",
  "stopPropagation", "target", "currentTarget", "disabled", "hidden", "title", "id", "width",
  "height", "open", "ok", "error", "_fetchedAt", "message", "stack", "name", "code", "status",
]);

/**
 * Scan source text for dotted chains rooted at canonical API payload variable names
 * and verify every accessed property exists on the real payload objects.
 */
function findSchemaMismatches(sourceText, relPath, rootMap) {
  const findings = [];
  const lines = sourceText.split("\n");
  const chainRe = /\b([A-Za-z_][A-Za-z0-9_]*)((?:\??\.[A-Za-z_][A-Za-z0-9_]*)+)/g;

  lines.forEach((line, idx) => {
    // Strip single-line comments
    const code = line.replace(/\/\/.*$/, "");
    let m;
    while ((m = chainRe.exec(code))) {
      const rootName = m[1];
      if (!Object.prototype.hasOwnProperty.call(rootMap, rootName)) continue;
      // Ignore property names that are themselves preceded by `.` (e.g. `foo.s.bar`)
      const prevChar = m.index > 0 ? code[m.index - 1] : "";
      if (prevChar === ".") continue;

      const segs = m[2].split(/\??\./).filter(Boolean);
      let cur = rootMap[rootName];
      let pathSoFar = rootName;
      for (let k = 0; k < segs.length; k++) {
        const seg = segs[k];
        if (JS_AND_DOM_PROPS.has(seg)) break;
        if (cur == null || typeof cur !== "object" || Array.isArray(cur)) break;
        if (!Object.prototype.hasOwnProperty.call(cur, seg)) {
          findings.push(`${relPath}:${idx + 1}: missing ${pathSoFar}.${seg} (in ${rootName}${m[2]})`);
          break;
        }
        cur = cur[seg];
        pathSoFar += `.${seg}`;
      }
    }
  });
  return findings;
}

describe("API <-> UI Contract Guardrail (real engine payloads vs public/ consumers)", () => {
  it("flags injected ghost field typos in the dotted-chain verifier (negative self-test)", () => {
    const mockRoots = {
      ekf: { htcWPerK: 140, htcCi95: 4.4 },
      hygro: { tOperativeC: 19.7 },
      th: { piHeatingDemand: 45 },
    };
    const brokenSnippet = [
      "const a = ekf.htcCi95WPerK;",
      "const b = hygro.operative?.tOpC;",
      "const c = Number(th.piHeatingDemandPct);",
    ].join("\n");

    const errs = findSchemaMismatches(brokenSnippet, "synthetic.js", mockRoots);
    assert.equal(errs.length, 3);
    assert.ok(errs.some((e) => e.includes("ekf.htcCi95WPerK")));
    assert.ok(errs.some((e) => e.includes("hygro.operative")));
    assert.ok(errs.some((e) => e.includes("th.piHeatingDemandPct")));
  });

  it("verifies zero property-name mismatches across public/app.js & public/js/*.mjs against real HTTP API payloads", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const nowMs = Date.now();
      const cfg = deepMerge(DEFAULT_CONFIG, {
        flatProfile: { boilerFlowTempC: 55 },
        maintenance: {
          enabled: true,
          lastServiceDate: "2024-01-01", // overdue so serviceDue/serviceOverdue are true
          serviceIntervalMonths: 12,
        },
        energy: {
          heatingSource: "gas_boiler",
          learned: {
            ekfHtcWPerK: 138.4,
            ekfRmseC: 0.05,
            ekfLastIdentifiedAt: nowMs - 60_000,
            ekfUncertainty: { htcCi95: 4.2, cEnvCi95: 0.1, aSolCi95: 0.4, kWindCi95: 0.01 },
          },
        },
        control: { strategy: "empc_shadow", empcPreset: "balanced" },
      });
      db.saveConfig(cfg);

      // Seed realistic readings + smart meter slots so energy24h, thermal, ekf, hygro, fdd, advisor populate
      for (let i = 0; i < 60; i++) {
        const ts = nowMs - (60 - i) * 30 * 60_000;
        db.insertReading({
          ts,
          nodeId: 1,
          indoorC: 20.0 + Math.sin(i / 6) * 0.6,
          targetC: 21.0,
          humidityPct: 50,
          mode: "heat",
          heatingInferred: i % 2 === 0 ? 1 : 0,
          outdoorC: 5.5,
          windKmh: 12,
          presenceHome: 1,
          reason: "schedule",
        });
      }

      const matter = new ContractStubMatter();
      const weather = new EventEmitter();
      weather.getData = () => ({
        fetchedAt: nowMs,
        stale: false,
        location: cfg.location,
        current: { tempC: 5.5, apparentC: 3.1, humidityPct: 78, windKmh: 12, windDir: 240, windCompass: "WSW", condition: "Cloudy", icon: "☁️" },
        exposure: { windHeatLossMultiplier: 1.08, solarGainActive: false },
        upcoming: Array.from({ length: 26 }, (_, h) => ({
          ts: nowMs + h * 3600_000,
          time: new Date(nowMs + h * 3600_000).toISOString(),
          temp_c: 5.5 + Math.sin(h / 4),
          humidity_pct: 78,
          wind_kmh: 12,
          wind_dir: 240,
          shortwave_radiation: 60,
          direct_radiation: 30,
          tilted_radiation: 25,
        })),
      });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, effectiveState: "home", forced: null, sleepLocked: false, devices: [] });
      presence.poll = () => {};

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      await engine.evaluateAndApply("contract_test");

      const app = createAppServer({ engine, presence, weather, db, matter, host: "127.0.0.1", port: 0, apiToken: "" });
      const port = await new Promise((resolve) => app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port)));
      const base = `http://127.0.0.1:${port}`;

      try {
        const [status, plan, fdd, bridges, advisor, flow, whatIf, history, diag] = await Promise.all([
          fetch(`${base}/api/status`).then((r) => r.json()),
          fetch(`${base}/api/empc/plan?hours=24`).then((r) => r.json()),
          fetch(`${base}/api/fdd`).then((r) => r.json()),
          fetch(`${base}/api/bridges/status`).then((r) => r.json()),
          fetch(`${base}/api/advisor`).then((r) => r.json()),
          fetch(`${base}/api/simulate/flow?flowTempC=55`).then((r) => r.json()),
          fetch(`${base}/api/simulate/what-if`).then((r) => r.json()),
          fetch(`${base}/api/history?hours=24`).then((r) => r.json()),
          fetch(`${base}/api/diagnostics`).then((r) => r.json()),
        ]);

        // 1. Static-over-real-payload dotted-chain audit across ALL frontend JS files
        const rootMap = {
          status,
          s: status,
          lastStatus: status,
          plan,
          ekf: status.ekf,
          hygro: status.hygrothermal,
          empc: status.empc,
          fdd,
          occ: status.occupancy,
          adv: advisor,
          thermal: status.thermal,
          th: status.thermostat,
          e24: status.energy24h,
          e7: status.energy7d,
          hdd: status.hddPerformance,
          tr: status.tariffReplay,
          bb: bridges.boilerBus,
          ha: bridges.ha,
          lm: bridges.localMeter,
          flow,
          whatIf,
          diag,
        };

        // Verify /api/history payload contract explicitly (variable name `history` is browser global window.history)
        assert.ok(history && Array.isArray(history.readings) && history.summary && history.energy);

        const frontendFiles = [
          "public/app.js",
          ...fs.readdirSync(path.join(ROOT, "public", "js"))
            .filter((f) => f.endsWith(".mjs"))
            .map((f) => `public/js/${f}`),
        ];

        const allMismatches = [];
        for (const rel of frontendFiles) {
          const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
          allMismatches.push(...findSchemaMismatches(src, rel, rootMap));
        }

        assert.deepEqual(
          allMismatches,
          [],
          `Frontend references keys missing from real backend API payloads:\n${allMismatches.join("\n")}`
        );

        // 2. End-to-end view-model contract assertions on the real /api/status response
        const everyday = extractEverydaySummary(status, status.rooms[0]);
        assert.notEqual(everyday.outdoorTempText, "--°C");
        assert.match(everyday.effSubText, /\d+% eff/);

        const lab = extractLabPanelsViewModel(status, "Europe/London");
        assert.equal(lab.hasEkf, true);
        assert.match(lab.ekfHtcCiText, /^95% CI ±\d+(\.\d+)? W\/K · calm$/, `Expected converged CI, got "${lab.ekfHtcCiText}"`);
        assert.match(lab.operativeTempText, /^Operative \d+\.\d°C$/, `Expected real operative temp, got "${lab.operativeTempText}"`);
        assert.equal(lab.maintAlerts, true, "Overdue boiler service must raise maintAlerts=true");

        const roomCards = buildRoomCardsModel(status);
        assert.equal(roomCards.length, 1);
        assert.equal(roomCards[0].demandPct, 45, "Room Grid must read real Matter thermostat.piHeatingDemand (45%)");
        assert.equal(roomCards[0].stateLabel, "Heating 45%");

        const boost = buildAdaptiveBoostPresets(status, status.rooms[0]);
        assert.equal(boost.loopWarm, true, "Hybrid Quick Boost must detect warm loop from thermostat.piHeatingDemand >= 15");

        const fddHtml = renderFddDisaggHtml(fdd);
        assert.match(fddHtml, /CUSUM/);

        const advHtml = renderOptimalAdvisorHtml(advisor);
        assert.ok(advHtml.length > 20);
      } finally {
        app.closeAll();
        await new Promise((resolve) => app.server.close(resolve));
      }
    } finally {
      cleanup();
    }
  });
});
