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
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { ThermostatDB, encryptBackupPayload } from "../src/db.mjs";
import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";
import { classifyBackupUpload } from "../public/js/backup-io.mjs";
import { getHomeMinutesOfDay } from "../public/js/time.mjs";
import { isNightDimHour } from "../public/js/kiosk.mjs";
import { renderPredictiveTimelineCanvas } from "../public/js/predictive-timeline.mjs";
import { renderTariffBenchmarksHtml } from "../public/js/analytics-charts.mjs";
import { GUIDE_CHAPTERS } from "../public/js/user-guide.mjs";
import {
  extractEverydaySummary,
  extractLabPanelsViewModel,
  buildAdaptiveBoostPresets,
  formatPwaVersionTag,
  buildAppVersionDisplay,
  buildBoilerBusDisplay,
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
        const [status, plan, fdd, bridges, advisor, flow, whatIf, history, diag, analytics] = await Promise.all([
          fetch(`${base}/api/status`).then((r) => r.json()),
          fetch(`${base}/api/empc/plan?hours=24`).then((r) => r.json()),
          fetch(`${base}/api/fdd`).then((r) => r.json()),
          fetch(`${base}/api/bridges/status`).then((r) => r.json()),
          fetch(`${base}/api/advisor`).then((r) => r.json()),
          fetch(`${base}/api/simulate/flow?flowTempC=55`).then((r) => r.json()),
          fetch(`${base}/api/simulate/what-if`).then((r) => r.json()),
          fetch(`${base}/api/history?hours=24`).then((r) => r.json()),
          fetch(`${base}/api/diagnostics`).then((r) => r.json()),
          fetch(`${base}/api/analytics?days=30`).then((r) => r.json()),
        ]);

        // 1. Static-over-real-payload dotted-chain audit across ALL frontend JS files
        const rootMap = {
          status,
          s: status,
          lastStatus: status,
          lastAnalyticsData: analytics,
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

  it("maintains per-room & 24h+ Kiosk #predictiveCanvas freshness and cache invalidation (UH-AUD-26)", async () => {
    const appJs = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");

    // 1. Static lifecycle invariants on public/app.js
    assert.ok(!appJs.includes("if (empc.latestPlan && !lastEmpcPlanData)"), "SSE empc.latestPlan must not latch forever on first load");
    assert.match(appJs, /lastEmpcPlanNodeId/, "eMPC plan cache must be keyed by nodeId");
    assert.match(appJs, /last12hNodeId/, "12h history cache must be keyed by nodeId");
    assert.match(appJs, /last12hFetchedAt/, "12h history cache must track fetchedAt TTL");
    assert.match(appJs, /nextComputed\s*>\s*prevComputed/, "SSE updates must overwrite cached plan when computedAt advances");
    assert.match(appJs, /invalidateEmpcForecastCache\(\{\s*clearHistory:\s*true\s*\}\)/, "Room switches must clear both plan and 12h history caches");
    assert.match(appJs, /if\s*\(\s*seq !== empcFetchSeq \|\| reqNodeId !== getEffectiveNodeId\(\)\s*\)\s*return;/, "fetchEmpcPlanIfNeeded must discard out-of-order and stale-room responses");
    assert.match(appJs, /function applyEmpcStrategyResponse\(res\)[\s\S]{0,600}invalidateEmpcForecastCache\(\);/, "Secondary-room strategy switches must invalidate & refetch Room 2 plan instead of blanking canvas");
    assert.match(
      appJs,
      /setInterval\(\(\) => \{[\s\S]{0,240}fetchEmpcPlanIfNeeded\(false\)[\s\S]{0,160}\}, 60000\)/,
      "60s refresh timer must refresh #predictiveCanvas plan & 12h history on Insights and Kiosk views"
    );

    // 2. Real multi-room server check: Room 1 & Room 2 return distinct 12h histories and 24h eMPC plans
    const { db, cleanup } = makeTempDb();
    try {
      const nowMs = Date.now();
      for (let i = 0; i < 16; i++) {
        const ts = nowMs - (15 - i) * 30 * 60_000;
        db.insertReading({ ts, node_id: 1, indoor_c: 20.4, target_c: 21.0, humidity_pct: 48, mode: "heat", outdoor_c: 6, presence_home: 1 });
        db.insertReading({ ts, node_id: 2, indoor_c: 17.4, target_c: 18.0, humidity_pct: 54, mode: "heat", outdoor_c: 6, presence_home: 1 });
      }
      const matter = new ContractStubMatter();
      matter.nodes.push({
        ...matter.nodes[0],
        nodeId: 2,
        physicalNodeId: 2,
        temperatureC: 17.4,
        targetC: 18.0,
      });
      const weather = new EventEmitter();
      weather.getData = () => ({
        fetchedAt: nowMs,
        stale: false,
        current: { tempC: 6, windKmh: 10 },
        exposure: { windHeatLossMultiplier: 1.0 },
        upcoming: Array.from({ length: 26 }, (_, h) => ({
          ts: nowMs + h * 3600_000,
          temp_c: 6,
          wind_kmh: 10,
          shortwave_radiation: 40,
          tilted_irradiance: 30,
        })),
      });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, effectiveState: "home" });
      presence.poll = () => {};

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      await engine.evaluateAndApply("multi_room_contract");
      const app = createAppServer({ engine, presence, weather, db, matter, host: "127.0.0.1", port: 0, apiToken: "" });
      const port = await new Promise((resolve) => app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port)));
      const base = `http://127.0.0.1:${port}`;
      try {
        const [hist1, hist2, plan1, plan2] = await Promise.all([
          fetch(`${base}/api/history?hours=12&nodeId=1`).then((r) => r.json()),
          fetch(`${base}/api/history?hours=12&nodeId=2`).then((r) => r.json()),
          fetch(`${base}/api/empc/plan?hours=24&nodeId=1`).then((r) => r.json()),
          fetch(`${base}/api/empc/plan?hours=24&nodeId=2`).then((r) => r.json()),
        ]);
        assert.ok(hist1.readings.length >= 10 && hist2.readings.length >= 10);
        assert.ok(hist1.readings.every((r) => Number(r.node_id) === 1));
        assert.ok(hist2.readings.every((r) => Number(r.node_id) === 2));
        assert.ok(plan1.trajectory.length > 0 && plan2.trajectory.length > 0);
        assert.notEqual(
          Number(plan1.trajectory[0].tAirC).toFixed(1),
          Number(plan2.trajectory[0].tAirC).toFixed(1),
          "Room 2 eMPC plan must reflect Room 2 temperature instead of leaking Room 1"
        );

        // Canvas stays populated after 25h Kiosk advance once refreshed with current-window history & plan
        const noop = () => {};
        const ctx = new Proxy(
          { measureText: (t) => ({ width: String(t).length * 6 }), createLinearGradient: () => ({ addColorStop: noop }) },
          { get: (t, p) => (p in t ? t[p] : noop), set: () => true }
        );
        const cv = { width: 640, height: 220, getBoundingClientRect: () => ({ width: 640, height: 220 }), getContext: () => ctx };
        const t25 = nowMs + 25 * 3600_000;
        const freshHist = hist2.readings.map((r) => ({ ...r, ts: r.ts + 25 * 3600_000 }));
        const freshTraj = plan2.trajectory.map((p) => ({ ...p, ts: p.ts + 25 * 3600_000 }));
        const rendered = renderPredictiveTimelineCanvas(cv, { historyReadings: freshHist, trajectory: freshTraj, nowMs: t25 });
        assert.ok(rendered.histCount > 0 && rendered.trajCount > 0);
      } finally {
        app.closeAll();
        await new Promise((resolve) => app.server.close(resolve));
      }
    } finally {
      cleanup();
    }
  });

  it("enforces HTML slider [min, max] parity with app.js clamping & post-assignment badge sync (UH-AUD-40)", () => {
    const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
    const appJs = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");

    const getInputBounds = (id) => {
      const m = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
      assert.ok(m, `Missing <input id="${id}"> in public/index.html`);
      const tag = m[0];
      return {
        min: Number(tag.match(/min="([^"]+)"/)?.[1]),
        max: Number(tag.match(/max="([^"]+)"/)?.[1]),
      };
    };

    const cfgBoiler = getInputBounds("cfgBoilerFlow");
    const whatIfFlow = getInputBounds("whatIfFlowSlider");
    const flowSim = getInputBounds("flowSimSlider");
    const whatIfAway = getInputBounds("whatIfAwaySlider");
    const whatIfTemp = getInputBounds("whatIfTempSlider");
    const empcCarbon = getInputBounds("empcCarbonSlider");

    assert.equal(cfgBoiler.min, 40);
    assert.equal(whatIfFlow.min, 40, "#whatIfFlowSlider min must match 40°C config & app.js clamp");
    assert.equal(whatIfFlow.max, 75);
    assert.equal(flowSim.min, 40, "#flowSimSlider min must match 40°C config floor");
    assert.equal(flowSim.max, 75);
    assert.equal(whatIfAway.min, 12);
    assert.equal(whatIfAway.max, 19);
    assert.equal(whatIfTemp.min, -2);
    assert.equal(whatIfTemp.max, 1);
    assert.equal(empcCarbon.min, 0);
    assert.equal(empcCarbon.max, 100);

    // Verify app.js clamping bounds match HTML and badge reads post-assignment slider.value
    assert.match(appJs, /Math\.max\(40,\s*Math\.min\(75,\s*Math\.round\(flow\)\)\)/);
    assert.match(appJs, /Math\.max\(12,\s*Math\.min\(19,\s*Math\.round\(away \* 2\) \/ 2\)\)/);
    assert.match(appJs, /const effectiveFlow = Number\(flowSlider\.value\);\s*if \(\$\("whatIfFlowVal"\)\) \$\("whatIfFlowVal"\)\.textContent = `\$\{effectiveFlow\}°C`;/);
  });

  it("populates #smSettingsStatus directly in renderStatus and enforces 60s TTL on Tab 2 activation (UH-AUD-41)", () => {
    const appJs = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");

    assert.match(appJs, /function updateSmartMeterSettingsBadge\(sm\)/);
    // Called unconditionally in renderStatus(s) regardless of historyRange === "today" vs "24"
    assert.match(
      appJs,
      /if \(s\.smartMeter24h\) \{\s*updateSmartMeterSettingsBadge\(s\.smartMeter24h\);\s*\}/
    );
    // Tab 2 click handler tracks lastHistoryFetchedAt with >= 60000ms TTL and guards out-of-order room responses
    assert.match(appJs, /if\s*\(\s*seq !== historyFetchSeq \|\| reqNodeId !== getEffectiveNodeId\(\)\s*\)\s*return;\s*lastHistoryNodeId = reqNodeId;/);
    assert.match(appJs, /lastHistoryFetchedAt = Date\.now\(\);/);
    assert.match(
      appJs,
      /const historyStale = !lastHistoryFetchedAt \|\| \(Date\.now\(\) - lastHistoryFetchedAt >= 60000\);\s*if \(lastHistoryNodeId !== getEffectiveNodeId\(\) \|\| lastReadings\.length === 0 \|\| historyStale\) \{\s*loadHistory\(\);/
    );
  });

  it("aligns classifyBackupUpload() formats with explicit POST /api/backup/restore responses (zero 'Invalid JSON' contract drift, UH-AUD-42)", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new ContractStubMatter();
      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 8 }, upcoming: [] });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true });
      presence.poll = () => {};
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      await engine.evaluateAndApply("multi_room_contract");
      const app = createAppServer({ engine, presence, weather, db, matter, host: "127.0.0.1", port: 0, apiToken: "" });
      const port = await new Promise((resolve) => app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port)));

      let restoreSeq = 0;
      const postRestore = (contentType, body, extraHeaders = {}) =>
        new Promise((resolve, reject) => {
          const buf = Buffer.isBuffer(body)
            ? body
            : (body instanceof ArrayBuffer ? Buffer.from(new Uint8Array(body)) : Buffer.from(body));
          restoreSeq++;
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              method: "POST",
              path: "/api/backup/restore",
              headers: {
                Host: `127.0.0.1:${port}`,
                Origin: `http://127.0.0.1:${port}`,
                "X-Forwarded-For": `192.168.50.${restoreSeq}`,
                "X-Confirm-Restore": "true",
                "Content-Type": contentType,
                "Content-Length": buf.length,
                ...extraHeaders,
              },
            },
            (res) => {
              let data = "";
              res.on("data", (c) => { data += c; });
              res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            }
          );
          req.on("error", reject);
          req.end(buf);
        });

      try {
        const enc = new TextEncoder();

        // 1. UHBK v1 (0x01) & ASCII '1' (0x31) -> explicit unsupported version error (never Invalid JSON)
        for (const ver of [1, 0x31]) {
          const cls = classifyBackupUpload(new Uint8Array([0x55, 0x48, 0x42, 0x4b, ver, 0, 0, 0]));
          assert.equal(cls.kind, "uhbk_binary");
          const resp = await postRestore(cls.contentType, cls.body, { "X-Backup-Passphrase": "test-passphrase-123" });
          assert.equal(resp.status, 400);
          assert.match(resp.body.error, /Unsupported encrypted backup stream version/i);
        }

        // 2. Truncated UHBK v2/v3 -> explicit invalid encrypted backup stream error (never Invalid JSON)
        const truncCls = classifyBackupUpload(new Uint8Array([0x55, 0x48, 0x42, 0x4b, 3, 0, 0, 0]));
        const truncResp = await postRestore(truncCls.contentType, truncCls.body, { "X-Backup-Passphrase": "test-passphrase-123" });
        assert.equal(truncResp.status, 400);
        assert.match(truncResp.body.error, /Invalid encrypted backup stream/i);

        // 3. Unsupported NDJSON {"type":"header"} -> explicit Invalid NDJSON backup metadata (never Invalid JSON)
        const hdrCls = classifyBackupUpload(enc.encode('{"type":"header","version":1}\n'));
        assert.equal(hdrCls.kind, "ndjson");
        const hdrResp = await postRestore(hdrCls.contentType, hdrCls.body);
        assert.equal(hdrResp.status, 400);
        assert.match(hdrResp.body.error, /Invalid NDJSON backup metadata/i);

        // 4. Valid plain NDJSON & gzipped NDJSON round-trip -> 200 OK
        const validNdjson = `${JSON.stringify({ type: "meta", format: "unbound-heat-backup-ndjson", version: 2, config: DEFAULT_CONFIG })}\n`;
        const plainNdjsonCls = classifyBackupUpload(enc.encode(validNdjson));
        assert.equal(plainNdjsonCls.kind, "ndjson");
        const plainNdjsonResp = await postRestore(plainNdjsonCls.contentType, plainNdjsonCls.body);
        assert.equal(plainNdjsonResp.status, 200);

        const gzCls = classifyBackupUpload(zlib.gzipSync(Buffer.from(validNdjson, "utf8")));
        assert.equal(gzCls.kind, "gzip");
        const gzResp = await postRestore(gzCls.contentType, gzCls.body);
        assert.equal(gzResp.status, 200);

        // 5. Valid encrypted JSON backup round-trip -> 200 OK
        const encJson = JSON.stringify(encryptBackupPayload(db.exportBackup(), "json-pass-2026"));
        const encJsonCls = classifyBackupUpload(enc.encode(encJson));
        assert.equal(encJsonCls.kind, "json_encrypted");
        const encJsonResp = await postRestore(encJsonCls.contentType, encJsonCls.body, { "X-Backup-Passphrase": "json-pass-2026" });
        assert.equal(encJsonResp.status, 200);

        // 6. Valid UHBK v3 streaming binary export -> restore round-trip -> 200 OK
        const expRes = await fetch(`http://127.0.0.1:${port}/api/backup`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: `http://127.0.0.1:${port}`,
          },
          body: JSON.stringify({ format: "ndjson", includeSecrets: true, passphrase: "stream-pass-2026" }),
        });
        assert.equal(expRes.status, 200);
        const uhbkBytes = new Uint8Array(await expRes.arrayBuffer());
        const uhbkCls = classifyBackupUpload(uhbkBytes);
        assert.equal(uhbkCls.kind, "uhbk_binary");
        const uhbkResp = await postRestore(uhbkCls.contentType, uhbkCls.body, { "X-Backup-Passphrase": "stream-pass-2026" });
        assert.equal(uhbkResp.status, 200);
      } finally {
        app.closeAll();
        await new Promise((resolve) => app.server.close(resolve));
      }
    } finally {
      cleanup();
    }
  });

  it("uses home timezone for Kiosk overnight auto-dim and keeps user-guide.mjs accurate to live defaults & routes (UH-AUD-44)", () => {
    const appJs = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
    const utc2230InSummer = Date.UTC(2026, 6, 15, 22, 30, 0); // 23:30 BST in Europe/London
    assert.equal(isNightDimHour(Math.floor(getHomeMinutesOfDay("Europe/London", utc2230InSummer) / 60)), true);
    assert.match(appJs, /function syncExperienceUi\(\) \{\s*const hr = Math\.floor\(getHomeMinutesOfDay\(getHomeTz\(\)\) \/ 60\);/);
    assert.match(appJs, /updateSmartMeterSettingsBadge\(s\.smartMeter24h\);\s*\}\s*syncExperienceUi\(\);/);

    const articles = GUIDE_CHAPTERS.flatMap((c) => c.articles);
    const whatIfArt = articles.find((a) => a.id === "what-if-savings-coach");
    assert.ok(whatIfArt?.lab?.mechanism?.some((m) => m.includes("POST /api/simulate/what-if")));
    assert.ok(whatIfArt?.lab?.thresholds?.some((t) => t.includes("40–75°C")));

    const presenceArt = articles.find((a) => a.id === "wifi-presence");
    const defaultSleepRange = `${DEFAULT_CONFIG.presence.sleepLockStart}–${DEFAULT_CONFIG.presence.sleepLockEnd}`;
    assert.ok(
      presenceArt?.lab?.mechanism?.some((m) => m.includes(defaultSleepRange)),
      `user-guide.mjs must match DEFAULT_CONFIG sleep lock (${defaultSleepRange})`
    );
    const settingsPresenceArt = articles.find((a) => a.id === "settings-presence-geofence");
    assert.ok(settingsPresenceArt?.lab?.summary?.includes("POST /api/presence/heading-home"));
  });

  it("persists ekf_state.q_dist_kw across SQLite + NDJSON backup/restore and formats live internal gains in Lab UI adapter", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Date.now();
      const params = { rIe: 1.8, rEa: 5.6, cI: 2.5, cE: 5.5, aSol: 1.6, kWind: 0.085, qIntKw: 0.21 };
      const P3 = [[0.03, 0.005, 0.01], [0.005, 0.4, 0.002], [0.01, 0.002, 0.08]];
      db.saveEkfState(1, {
        ts: now,
        lastObsTs: now,
        tAir: 20.8,
        tEnv: 18.2,
        qDistKw: 0.345,
        P: P3,
        params,
        lastInnovationC: 0.01,
        lastInnovationZ: 0.08,
      });
      const loaded = db.getEkfState(1);
      assert.equal(loaded.qDistKw, 0.345);
      assert.equal(loaded.P.length, 3);

      // Stream NDJSON export -> restore into fresh DB and verify q_dist_kw round-trips
      let ndjson = "";
      for await (const chunk of db.exportBackupNdjsonStream({ includeSecrets: false })) ndjson += chunk;
      const { db: db2, cleanup: cleanup2 } = makeTempDb();
      try {
        await db2.importBackupNdjsonStream(ndjson);
        const restored = db2.getEkfState(1);
        assert.equal(restored.qDistKw, 0.345);
        assert.equal(restored.P.length, 3);

        // Legacy backup line omitting q_dist_kw must default cleanly to 0
        const legacyNdjson = ndjson
          .split("\n")
          .map((line) => {
            if (!line.trim()) return line;
            const rec = JSON.parse(line);
            if (rec.type === "ekf_state" && rec.data) delete rec.data.q_dist_kw;
            return JSON.stringify(rec);
          })
          .join("\n");
        await db2.importBackupNdjsonStream(legacyNdjson);
        assert.equal(db2.getEkfState(1).qDistKw, 0);
      } finally {
        cleanup2();
      }

      // Live Lab adapter formats dynamic internal gains cleanly
      const vm = extractLabPanelsViewModel({
        ekf: {
          tAirC: 20.8,
          tEnvC: 18.2,
          htcWPerK: 135.2,
          htcCi95: 12.9,
          qIntSchedKw: 0.31,
          qDistKw: 0.14,
          qIntEffectiveKw: 0.45,
          elecHeatProfileLearned: true,
        },
        hygrothermal: { vttMouldIndex: 0, mouldRiskLevel: "safe", tSurfC: 17.1, rhSurfPct: 60, tOperativeC: 20.4 },
      });
      assert.equal(vm.ekfIntGainText, "Internal gains: 0.45 kW (0.31 sched +0.14 live · elec profile)");
    } finally {
      cleanup();
    }
  });

  it("exposes live appVersion & pwaCache in /api/status and formats Settings version line across runtime modes", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new ContractStubMatter();
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: { getData: () => null },
        presence: { getState: () => ({ isHome: true }) },
        notifications: { send: async () => ({ ok: true }) },
      });
      const status = engine.getFullStatus();
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
      const swSrc = fs.readFileSync(path.join(ROOT, "public", "sw.js"), "utf8");
      const swCache = swSrc.match(/const\s+CACHE_NAME\s*=\s*"([^"]+)"/)?.[1];

      assert.equal(status.appVersion, pkg.version);
      assert.equal(status.pwaCache, swCache);
      assert.equal(formatPwaVersionTag("unbound-heat-v49"), "v49");
      assert.equal(formatPwaVersionTag("custom-tag"), "custom-tag");
      assert.equal(formatPwaVersionTag("   "), null);
      assert.equal(formatPwaVersionTag(null), null);

      const standalone = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: "unbound-heat-v49",
        clientPwaCache: "unbound-heat-v49",
        activeCacheName: "unbound-heat-v49",
        isStandalone: true,
        swControlled: true,
      });
      assert.equal(standalone.text, "Unbound Heat v3.3.1 · PWA v49 · Standalone");
      assert.equal(standalone.showReload, false);
      assert.equal(standalone.cacheVerified, true);

      const browserTab = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: "unbound-heat-v49",
        clientPwaCache: "unbound-heat-v49",
        activeCacheName: "unbound-heat-v49",
        isStandalone: false,
        swControlled: true,
      });
      assert.equal(browserTab.text, "Unbound Heat v3.3.1 · PWA v49 · Browser");

      const serverOnly = buildAppVersionDisplay({
        serverPwaCache: "unbound-heat-v49",
        isSecureContext: true,
      });
      assert.equal(serverOnly.text, "Unbound Heat · PWA v49 · Live");

      const behind = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: "unbound-heat-v50",
        clientPwaCache: "unbound-heat-v49",
        activeCacheName: "unbound-heat-v49",
        isStandalone: true,
        swControlled: true,
      });
      assert.equal(behind.text, "Unbound Heat v3.3.1 · PWA v49 → v50 ready");
      assert.equal(behind.showReload, true);

      const updateFlag = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: "unbound-heat-v49",
        clientPwaCache: "unbound-heat-v49",
        updateReady: true,
        swControlled: true,
      });
      assert.equal(updateFlag.text, "Unbound Heat v3.3.1 · PWA v49 (update ready)");
      assert.equal(updateFlag.showReload, true);

      const httpLan = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: "unbound-heat-v49",
        clientPwaCache: "unbound-heat-v49",
        isSecureContext: false,
      });
      assert.equal(httpLan.text, "Unbound Heat v3.3.1 · UI v49 · HTTP (no SW)");
      assert.equal(httpLan.showReload, false);

      const haIngress = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: "unbound-heat-v49",
        clientPwaCache: "unbound-heat-v49",
        isHaIngress: true,
      });
      assert.equal(haIngress.text, "Unbound Heat v3.3.1 · UI v49 · HA Ingress");

      const offline = buildAppVersionDisplay({
        serverVersion: "3.3.1",
        serverPwaCache: null,
        clientPwaCache: "unbound-heat-v49",
        activeCacheName: "unbound-heat-v49",
        fromOfflineCache: true,
      });
      assert.equal(offline.text, "Unbound Heat v3.3.1 · PWA v49 · Offline cache");
    } finally {
      cleanup();
    }
  });

  it("computes liveMetrics on bridges.boilerBus and formats Live Boiler Telemetry cards across all states", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new ContractStubMatter();
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: { getData: () => null },
        presence: { getState: () => ({ isHome: true }) },
        notifications: { send: async () => ({ ok: true }) },
      });
      // Disabled by default -> hidden card
      const offStatus = engine.getBridgesStatus();
      assert.equal(offStatus.boilerBus.liveMetrics, null);
      assert.deepEqual(buildBoilerBusDisplay(offStatus.boilerBus), { visible: false });
      assert.deepEqual(buildBoilerBusDisplay(null), { visible: false });

      // Enable EMS-ESP and ingest real Worcester Bosch Greenstar 4000 heating payload (no return sensor)
      engine.config.bridges.boilerBus.enabled = true;
      engine.config.bridges.boilerBus.minFlowC = 38;
      engine.config.bridges.boilerBus.maxFlowC = 54;
      engine.config.bridges.boilerBus.autoModulateFlow = false;
      engine.boilerBus._ingest({
        curflowtemp: 53.3,
        curburnpow: 34,
        burngas: "on",
        heatingactive: "on",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
      });
      const heatStatus = engine.getBridgesStatus();
      const hm = heatStatus.boilerBus.liveMetrics;
      assert.ok(hm, "liveMetrics should be populated once telemetry arrives");
      assert.equal(hm.flowTempC, 53.3);
      assert.equal(hm.returnTempC, null);
      assert.equal(hm.returnIsEstimated, true);
      assert.ok(hm.estReturnTempC > 40 && hm.estReturnTempC < 50, `Expected estReturnTempC ~45.6C, got ${hm.estReturnTempC}`);
      assert.equal(hm.condensing, true);
      assert.ok(hm.efficiencyPct > 88 && hm.efficiencyPct < 94, `Expected condensing eff ~90%, got ${hm.efficiencyPct}`);
      assert.equal(hm.modulationPct, 34);
      assert.ok(hm.netKw > 6 && hm.netKw < 9, `Expected netKw ~7.4kW, got ${hm.netKw}`);
      assert.equal(hm.mode, "heating");
      assert.equal(hm.faultCode, null);

      const vmHeat = buildBoilerBusDisplay(heatStatus.boilerBus);
      assert.equal(vmHeat.visible, true);
      assert.equal(vmHeat.badgeText, "Heating");
      assert.equal(vmHeat.badgeClass, "pill pill-heat");
      assert.equal(vmHeat.flowValText, "53.3°C");
      assert.match(vmHeat.returnSubText, /^Est\. ret ~/);
      assert.equal(vmHeat.modValText, "34%");
      assert.match(vmHeat.powerSubText, /kW net$/);
      assert.equal(vmHeat.effClass, "metric-val accent-green");
      assert.equal(vmHeat.pressureValText, "1.1 bar");
      assert.equal(vmHeat.pressureSubText, "Healthy (1.0–2.0)");
      assert.match(vmHeat.targetFlowSubText, /Read-only · rec\. \(38–54°C\)/);

      // DHW with measured return sensor + Auto-Modulating commanded flow + non-condensing high flow
      engine.config.bridges.boilerBus.autoModulateFlow = true;
      engine.boilerBus.lastCommandedFlowC = 44;
      engine.boilerBus._ingest({
        curflowtemp: 68.0,
        rettemp: 57.5,
        curburnpow: 70,
        burngas: "on",
        heatingactive: "off",
        tapwateractive: "on",
        syspress: 2.7,
        servicecode: "201",
      });
      const dhwStatus = engine.getBridgesStatus();
      const vmDhw = buildBoilerBusDisplay(dhwStatus.boilerBus);
      assert.equal(vmDhw.badgeText, "Hot Water");
      assert.equal(vmDhw.badgeClass, "pill pill-warn");
      assert.equal(vmDhw.returnSubText, "Return 57.5°C");
      assert.equal(vmDhw.effClass, "metric-val accent-amber");
      assert.equal(vmDhw.condensingSubText, "Non-condensing");
      assert.equal(vmDhw.pressureSubText, "High (>2.5 bar)");
      assert.equal(vmDhw.targetFlowValText, "44°C");
      assert.match(vmDhw.targetFlowSubText, /Commanded \(38–54°C\)/);

      // Standby + low pressure + fault + offline/fail-safe display branches
      const vmFault = buildBoilerBusDisplay({
        enabled: true,
        healthy: true,
        protocol: "opentherm",
        autoModulateFlow: true,
        minFlowC: 38,
        maxFlowC: 60,
        recommendedFlow: { flowTempC: 42 },
        liveMetrics: { flowTempC: 39, estReturnTempC: 35, condensing: true, efficiencyPct: 94, modulationPct: 0, netKw: 0, mode: "standby", pressureBar: 0.6, faultCode: "EA" },
      });
      assert.equal(vmFault.badgeText, "Fault EA");
      assert.equal(vmFault.badgeClass, "pill pill-danger");
      assert.equal(vmFault.pressureSubText, "Low (<0.8 bar)");
      assert.equal(vmFault.powerSubText, "Burner idle");
      assert.match(vmFault.summaryLine, /fault code EA/);

      const vmFailSafe = buildBoilerBusDisplay({
        enabled: true,
        healthy: false,
        failSafeReverted: true,
        lastError: "ETIMEDOUT",
        protocol: "ems_esp",
      });
      assert.equal(vmFailSafe.badgeText, "Fail-Safe");
      assert.equal(vmFailSafe.badgeClass, "pill pill-danger");
      assert.equal(vmFailSafe.targetFlowSubText, "Reverted to boiler dial");
      assert.match(vmFailSafe.summaryLine, /ETIMEDOUT/);

      // Standby (burner off, cooling pipe at 33.9C): must NOT claim 95% efficiency
      engine.boilerBus._ingest({
        curflowtemp: 33.9,
        curburnpow: 0,
        burngas: "off",
        heatingactive: "off",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
      });
      const sbStatus = engine.getBridgesStatus();
      assert.equal(sbStatus.boilerBus.liveMetrics.mode, "standby");
      assert.equal(sbStatus.boilerBus.liveMetrics.efficiencyPct, null);
      assert.equal(sbStatus.boilerBus.liveMetrics.estReturnTempC, null);
      const vmSb = buildBoilerBusDisplay(sbStatus.boilerBus);
      assert.equal(vmSb.badgeText, "Standby");
      assert.equal(vmSb.effValText, "Idle");
      assert.equal(vmSb.condensingSubText, "Burner off");
      assert.equal(vmSb.returnSubText, "Pipe cooling");
      assert.equal(engine.isHeatingInferred({ mode: "heat", temperatureC: 21.4, targetC: 21.5, piHeatingDemand: null, heatingActive: null }, 1), false);

      // Pre-purge / pump overrun (heatingactive=on, burngas=off, 0% mod)
      engine.boilerBus._ingest({
        curflowtemp: 32.2,
        curburnpow: 0,
        burngas: "off",
        heatingactive: "on",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
      });
      const ppStatus = engine.getBridgesStatus();
      assert.equal(ppStatus.boilerBus.liveMetrics.mode, "pump_purge");
      assert.equal(ppStatus.boilerBus.liveMetrics.efficiencyPct, null);
      const vmPp = buildBoilerBusDisplay(ppStatus.boilerBus);
      assert.equal(vmPp.badgeText, "Pump / Purge");
      assert.equal(vmPp.effValText, "Idle");
      assert.equal(vmPp.condensingSubText, "Pre-purge / pump");
      assert.equal(vmPp.powerSubText, "No flame yet");
      assert.equal(engine.isHeatingInferred({ mode: "heat", temperatureC: 21.4, targetC: 21.5, piHeatingDemand: null, heatingActive: null }, 1), false);

      // Live TPI maintenance burn at 21.4C vs 21.5C (0.1C gap): ground-truth boiler flame syncs dial & Rooms card
      engine.boilerBus._ingest({
        curflowtemp: 44.6,
        curburnpow: 29,
        burngas: "on",
        heatingactive: "on",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
      });
      assert.equal(engine.isHeatingInferred({ mode: "heat", temperatureC: 21.4, targetC: 21.5, piHeatingDemand: null, heatingActive: null }, 1), true);
      const syncedRooms = buildRoomCardsModel({
        rooms: [{
          nodeId: 1,
          name: "Living Room",
          thermostat: { available: true, mode: "heat", temperatureC: 21.4, targetC: 21.5, piHeatingDemand: null, heatingInferred: true },
          decision: { desiredMode: "heat", desiredTargetC: 21.5, reasonCode: "empc" },
        }],
        bridges: engine.getBridgesStatus(),
      });
      assert.equal(syncedRooms[0].stateLabel, "Heating 29%");
      assert.equal(syncedRooms[0].stateTone, "heat");

      // Standby burner while 0.9C below target (boost / TPI off-phase): must report Calling · Standby (0% bar), never Heating 39%
      engine.boilerBus._ingest({
        curflowtemp: 28.3,
        curburnpow: 0,
        burngas: "off",
        heatingactive: "off",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
      });
      const callingRooms = buildRoomCardsModel({
        rooms: [{
          nodeId: 1,
          name: "Living Room",
          boost: { targetC: 22.0 },
          thermostat: { available: true, mode: "heat", temperatureC: 21.1, targetC: 22.0, piHeatingDemand: null, heatingInferred: false },
          decision: { desiredMode: "heat", desiredTargetC: 22.0, reasonCode: "boost" },
        }],
        bridges: engine.getBridgesStatus(),
      });
      assert.equal(callingRooms[0].stateLabel, "Calling · Standby");
      assert.equal(callingRooms[0].stateTone, "warn");
      assert.equal(callingRooms[0].demandPct, 0);
    } finally {
      cleanup();
    }
  });

  it("round-trips all 8 additive boiler_telemetry columns through SQLite + NDJSON backup/restore and formats Flue temp in Live Boiler UI", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const t0 = Date.UTC(2026, 11, 30, 14, 15, 0);
      db.insertBoilerTelemetry({
        ts: t0,
        flowTempC: 53.3,
        returnTempC: null,
        modulationPct: 34,
        heatingActive: true,
        dhwActive: false,
        pressureBar: 1.1,
        faultCode: null,
        selFlowTempC: 54,
        exhaustTempC: 23.7,
        pumpModPct: 85,
        gasMeterHeatKwh: 23825.3,
        gasMeterDhwKwh: 3155.4,
        nrgHeatKwh: 1.74,
        nrgDhwKwh: 0.42,
        heatStarts: 21638,
      });

      const rows = db.getBoilerTelemetrySince(t0 - 1000, 60000);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sel_flow_c, 54);
      assert.equal(rows[0].exhaust_c, 23.7);
      assert.equal(rows[0].pump_mod_pct, 85);
      assert.equal(rows[0].gas_heat_kwh, 23825.3);
      assert.equal(rows[0].gas_dhw_kwh, 3155.4);
      assert.equal(rows[0].nrg_heat_kwh, 1.74);
      assert.equal(rows[0].nrg_dhw_kwh, 0.42);
      assert.equal(rows[0].heat_starts, 21638);

      // Streaming NDJSON export -> fresh DB import round-trips all 8 columns cleanly
      let ndjson = "";
      for await (const chunk of db.exportBackupNdjsonStream({ includeSecrets: false })) ndjson += chunk;
      const { db: db2, cleanup: cleanup2 } = makeTempDb();
      try {
        await db2.importBackupNdjsonStream(ndjson);
        const restored = db2.getBoilerTelemetrySince(t0 - 1000, 60000);
        assert.equal(restored.length, 1);
        assert.equal(restored[0].sel_flow_c, 54);
        assert.equal(restored[0].exhaust_c, 23.7);
        assert.equal(restored[0].pump_mod_pct, 85);
        assert.equal(restored[0].gas_heat_kwh, 23825.3);
        assert.equal(restored[0].gas_dhw_kwh, 3155.4);
        assert.equal(restored[0].nrg_heat_kwh, 1.74);
        assert.equal(restored[0].nrg_dhw_kwh, 0.42);
        assert.equal(restored[0].heat_starts, 21638);

        // Legacy NDJSON omitting the 8 additive columns imports cleanly with null defaults
        const legacyNdjson = ndjson
          .split("\n")
          .map((line) => {
            if (!line.trim()) return line;
            const rec = JSON.parse(line);
            if (rec.type === "boiler_telemetry" && rec.data) {
              for (const k of ["sel_flow_c", "exhaust_c", "pump_mod_pct", "gas_heat_kwh", "gas_dhw_kwh", "nrg_heat_kwh", "nrg_dhw_kwh", "heat_starts"]) {
                delete rec.data[k];
              }
            }
            return JSON.stringify(rec);
          })
          .join("\n");
        await db2.importBackupNdjsonStream(legacyNdjson);
        const legacyRow = db2.getBoilerTelemetrySince(t0 - 1000, 60000)[0];
        assert.equal(legacyRow.flow_c, 53.3);
        assert.equal(legacyRow.exhaust_c, null);
        assert.equal(legacyRow.heat_starts, null);
      } finally {
        cleanup2();
      }

      // Live Boiler UI card displays Flue temp when condensing and sanitizes idle exhausttemp=0 to null
      const matter = new ContractStubMatter();
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: { getData: () => null },
        presence: { getState: () => ({ isHome: true }) },
        notifications: { send: async () => ({ ok: true }) },
      });
      engine.config.bridges.boilerBus.enabled = true;
      engine.boilerBus._ingest({
        curflowtemp: 53.3,
        selflowtemp: 54,
        exhausttemp: 23.7,
        heatingpumpmod: 85,
        curburnpow: 34,
        burngas: "on",
        heatingactive: "on",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
        gasmeterheat: 23825.3,
        nrgheat: 1.74,
        heatstarts: 21638,
      });
      const stFire = engine.getBridgesStatus().boilerBus;
      assert.equal(stFire.liveMetrics.exhaustTempC, 23.7);
      assert.equal(stFire.liveMetrics.selFlowTempC, 54);
      assert.equal(stFire.liveMetrics.pumpModPct, 85);
      assert.equal(stFire.liveMetrics.gasMeterHeatKwh, 23825.3);
      assert.equal(stFire.liveMetrics.nrgHeatKwh, 1.74);
      assert.equal(stFire.liveMetrics.heatStarts, 21638);
      const vmFire = buildBoilerBusDisplay(stFire);
      assert.equal(vmFire.condensingSubText, "Condensing · Flue 23.7°C");

      engine.boilerBus._ingest({
        curflowtemp: 34.0,
        exhausttemp: 0,
        curburnpow: 0,
        burngas: "off",
        heatingactive: "off",
        tapwateractive: "off",
        syspress: 1.1,
        servicecode: " --",
      });
      const stIdle = engine.getBridgesStatus().boilerBus;
      assert.equal(stIdle.liveMetrics.exhaustTempC, null);
    } finally {
      cleanup();
    }
  });

  it("exposes live boiler CH/DHW consumption on /api/status & /api/history and formats Everyday summary HW suffix", async () => {
    const { db, cleanup } = makeTempDb();
    let app = null;
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        energy: {
          heatingSource: "gas_boiler",
          unitRatePence: 6.24,
          boiler: { preset: "worcester_greenstar_4000_25", hasGasHobOrOven: true },
        },
        bridges: { boilerBus: { enabled: true, protocol: "ems_esp" } },
      });
      db.saveConfig(cfg);

      // Seed 60 minutes of recent readings + boiler_telemetry with both CH and DHW burns
      const nowMs = Date.now();
      const SLOT_MS = 30 * 60 * 1000;
      const slot0 = Math.floor((nowMs - 45 * 60000) / SLOT_MS) * SLOT_MS;
      for (let m = 0; m <= 45; m += 5) {
        db.insertReading({
          ts: slot0 + m * 60000,
          node_id: 1,
          indoor_c: 20.5,
          target_c: 21.0,
          outdoor_c: 7.0,
          mode: "heat",
          heating_inferred: m < 20 ? 1 : 0,
          reason: "schedule",
        });
      }
      for (let k = 0; k < 60; k++) {
        const chOn = k < 20;
        const dhwOn = k >= 30 && k < 50;
        db.insertBoilerTelemetry({
          ts: slot0 + k * 30000,
          flowTempC: chOn ? 53.0 : (dhwOn ? 49.0 : 34.0),
          modulationPct: chOn ? 34 : (dhwOn ? 45 : 0),
          heatingActive: chOn,
          dhwActive: dhwOn,
          nrgHeatKwh: chOn ? k * (1.20 / 20) : 1.20,
          nrgDhwKwh: dhwOn ? (k - 30) * (1.80 / 20) : (k >= 50 ? 1.80 : 0),
        });
      }

      const matter = new ContractStubMatter();
      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 7.0, humidityPct: 70 }, exposure: { windHeatLossMultiplier: 1.0 } });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, enabled: true });
      presence.poll = () => {};
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      app = createAppServer({ db, matter, weather, presence, engine, smartMeterService: engine.smartMeter });
      await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
      const { port } = app.server.address();

      const stRes = await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json());
      assert.ok(stRes.energy24h, "energy24h present");
      assert.ok(["hybrid", "boiler_bus"].includes(stRes.energy24h.consumptionSource));
      assert.ok(stRes.energy24h.dhwKwh > 1.5, `Expected live DHW kWh > 1.5, got ${stRes.energy24h.dhwKwh}`);
      assert.ok(stRes.energy24h.dhwCost > 0);
      assert.equal(stRes.energy24h.boilerTotalKwh, Number((stRes.energy24h.estKwh + stRes.energy24h.dhwKwh).toFixed(2)));
      assert.equal(stRes.energy24h.boilerTotalCost, Number((stRes.energy24h.estCost + stRes.energy24h.dhwCost).toFixed(2)));
      assert.ok(stRes.smartMeter24h?.boilerLiveFallback?.dhwKwh > 1.5);

      // Use hours=6 instead of range=today so the 45-min seeded slot never crosses midnight UTC between 00:00–00:59
      const histRes = await fetch(`http://127.0.0.1:${port}/api/history?hours=6`).then((r) => r.json());
      assert.ok(["hybrid", "boiler_bus"].includes(histRes.energy.consumptionSource));
      assert.ok(histRes.energy.dhwKwh > 1.5);
      assert.ok(histRes.smartMeter?.boilerLiveFallback?.totalKwh > 2.5);

      // Everyday summary adapter formats effSubText cleanly across estimated / boiler_bus / +HW states
      const vmWithHw = extractEverydaySummary(stRes, stRes.rooms?.[0]);
      assert.match(vmWithHw.effSubText, /% eff · \+£\d+\.\d{2} HW$/);

      const vmBoilerOnly = extractEverydaySummary({
        ...stRes,
        energy24h: { ...stRes.energy24h, consumptionSource: "boiler_bus", dhwCost: 0, boilerAvgEfficiencyPct: 93 },
      }, stRes.rooms?.[0]);
      assert.equal(vmBoilerOnly.effSubText, "93% eff · Boiler");

      const vmEstimated = extractEverydaySummary({
        ...stRes,
        energy24h: { ...stRes.energy24h, consumptionSource: "estimated", dhwCost: null, boilerAvgEfficiencyPct: null, regimes: { effectiveEfficiencyPct: 91 } },
      }, stRes.rooms?.[0]);
      assert.equal(vmEstimated.effSubText, "91% eff");

      // Enriched /api/history includes boilerTelemetry + boilerPeriodStats, and /api/analytics returns all 6 suites
      assert.ok(Array.isArray(histRes.boilerTelemetry) && histRes.boilerTelemetry.length > 0, "history must return boilerTelemetry when boilerBus enabled");
      assert.ok(histRes.boilerPeriodStats && histRes.boilerPeriodStats.sampleCount > 0, "history must return boilerPeriodStats");
      assert.ok(Array.isArray(histRes.roomSeries), "history must return roomSeries array");

      const anRes = await fetch(`http://127.0.0.1:${port}/api/analytics?days=14`).then((r) => r.json());
      assert.equal(anRes.days, 14);
      assert.ok(Array.isArray(anRes.dailyEnergy) && anRes.dailyEnergy.length >= 14);
      assert.ok(anRes.pressureHistory && Array.isArray(anRes.pressureHistory.points));
      assert.ok(anRes.energySignature && Array.isArray(anRes.energySignature.points));
      assert.ok(anRes.empcScorecard && Array.isArray(anRes.empcScorecard.runs));
      assert.ok(anRes.diurnalElec && typeof anRes.diurnalElec.available === "boolean");
      assert.ok(anRes.occupancy && typeof anRes.occupancy.distinctDays === "number");

      // DB newest-first boiler telemetry truncation guard + multi-day shadow runs query
      const latest5 = db.getBoilerTelemetrySince(slot0, 5);
      assert.equal(latest5.length, 5);
      assert.equal(latest5[4].ts, slot0 + 59 * 30000, "getBoilerTelemetrySince must retain the NEWEST rows in chronological order when capped");
      assert.ok(latest5[0].ts < latest5[4].ts, "Returned boiler telemetry must stay sorted ts ASC");

      for (let m = 0; m < 120; m++) {
        db.insertMpcShadowRun({ ts: nowMs - (120 - m) * 900_000, horizon: [{ t: 21 }], shadowCostP: 210, actualCostP: 220, shadowComfortErr: 0.15, actualComfortErr: 0.3 });
      }
      const multiShadow = db.getMpcShadowRunsSince(nowMs - 7 * 86400_000, 3000);
      assert.equal(multiShadow.length, 120, "getMpcShadowRunsSince must return >96 multi-day runs");
      assert.equal(multiShadow[0].horizon_json, undefined, "getMpcShadowRunsSince should omit bulky horizon_json");

      // Watermark filtering, configRevision cache invalidation, nodeId cache bound & getAllNodes roomSeries
      db.upsertMeterReadings("gas", [
        { ts: nowMs - 10 * 86400_000, kwh: 0 },
        { ts: nowMs - 2 * 86400_000, kwh: 2.1 },
        { ts: nowMs - 1800_000, kwh: 0 }, // trailing unpublished zero
      ]);
      db.upsertMeterReadings("electricity", [{ ts: nowMs - 2 * 86400_000, kwh: 0.4 }]);
      engine.configRevision++;
      const anAfter = engine.getAnalyticsDashboard({ days: 14 });
      assert.equal(anAfter.dailyEnergy[0].standingGbp, Number(((engine.config.energy.standingChargePence ?? 30.2) / 100).toFixed(2)));
      assert.equal(anAfter.empcScorecard.runsCount, 120, "Analytics scorecard must include all multi-day runs within window");

      // Arbitrary nodeIds normalize to primary and never grow cache unboundedly
      for (let badId = 900; badId < 925; badId++) {
        const res = engine.getAnalyticsDashboard({ days: 14, nodeId: badId });
        assert.equal(res.nodeId, engine.getPrimaryNodeId());
      }
      assert.ok(engine._analyticsDashCache.size <= 12, "Analytics cache must stay bounded");

      // Multi-room history uses matter.getAllNodes() even for rooms not yet listed in config.rooms
      matter.getAllNodes = () => [{ nodeId: 1, temperatureC: 20.5 }, { nodeId: 2, temperatureC: 18.8 }];
      db.insertReading({ ts: nowMs - 1800_000, node_id: 2, indoor_c: 18.8, target_c: 19.0, humidity_pct: 52, mode: "heat", heating_inferred: 0, outdoor_c: 7.0 });
      const histMulti = engine.getHistoryEnhancements({ sinceMs: nowMs - 3 * 3600_000, hours: 3, nodeId: 1 });
      assert.equal(histMulti.roomSeries.length, 1, "roomSeries must discover unconfigured paired nodes via matter.getAllNodes()");
      assert.equal(histMulti.roomSeries[0].nodeId, 2);

      // Tariff Replay UI contract on real engine status payload
      if (stRes.tariffReplay?.electricity?.available) {
        assert.match(renderTariffBenchmarksHtml(stRes.tariffReplay), /Electricity Benchmarks/);
      }
    } finally {
      if (app?.server) await new Promise((r) => app.server.close(r));
      cleanup();
    }
  });
});
