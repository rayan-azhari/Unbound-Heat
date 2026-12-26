import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { ThermostatDB } from "../src/db.mjs";
import { DEFAULT_CONFIG, deepMerge } from "../src/config.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";
import { computeOptimalSettingsAdvisor, computeWhatIfReplay } from "../src/insights.mjs";
import { renderOptimalAdvisorHtml } from "../public/js/room-grid.mjs";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uh-advisor-"));
  const db = new ThermostatDB(path.join(dir, "thermostat.db"));
  return {
    db,
    cleanup: () => {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeReadings(days = 5, { startMs = Date.UTC(2026, 1, 1, 0, 0, 0), outdoorC = 5.5, awayRatio = 0.15 } = {}) {
  const out = [];
  const totalSlots = days * 48;
  for (let i = 0; i < totalSlots; i++) {
    const ts = startMs + i * 30 * 60000;
    const hr = (i % 48) / 2;
    const isNight = hr < 8 || hr >= 23;
    const isAway = !isNight && awayRatio > 0 && hr >= 11 && hr < 11 + awayRatio * 15;
    out.push({
      ts,
      indoor_c: isNight ? 18.5 : isAway ? 17.5 : 21.0,
      target_c: isNight ? 17.5 : isAway ? 17.5 : 21.0,
      outdoor_c: outdoorC,
      heating_inferred: isNight || isAway ? 0 : 1,
      presence_home: isAway ? 0 : 1,
    });
  }
  return out;
}

class StubMatter extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.state = {
      nodeId: 1,
      connected: true,
      available: true,
      temperatureC: 21.0,
      targetC: 21.0,
      humidityPct: 48,
      mode: "heat",
      model: "Wireless Temperature Sensor X",
    };
  }
  getState() { return this.state; }
  getAllNodes() { return [this.state]; }
  getAllSensors() { return []; }
  getNodeIds() { return [1]; }
  async setSystemMode(mode) { this.state.mode = mode; return { ok: true }; }
  async setTargetTemperature(targetC) { this.state.targetC = targetC; return { ok: true }; }
}

describe("Optimal Settings Advisor (insights, automation, HTTP API & UI renderer)", () => {
  it("sweeps boiler flow temp against 0°C design day, gates Active eMPC, respects VTT moisture floor & flags tariff excess", () => {
    const now = Date.UTC(2026, 1, 10, 12, 0, 0);
    const readings = makeReadings(5, { startMs: now - 5 * 86400000, awayRatio: 0.25 });
    const cfg = deepMerge(DEFAULT_CONFIG, {
      flatProfile: {
        boilerFlowTempC: 55,
        optimalStopEnabled: false,
        antiOvershootEnabled: false,
        westSolarGainEnabled: false,
      },
      temperatures: { awayC: 18.0 },
      presence: { enabled: false, devices: [{ name: "Phone", ip: "192.168.1.50" }] },
      energy: { unitRatePence: 8.65, currencySymbol: "£" },
      control: { strategy: "empc_shadow", empcPreset: "balanced" },
      schedules: {
        weekday: [
          { start: "08:00", targetC: 21.0, label: "Day" },
          { start: "23:00", targetC: 17.5, label: "Night" },
        ],
      },
    });

    const adv = computeOptimalSettingsAdvisor({
      config: cfg,
      readings,
      thermal: { heatUpRateCPerHour: 1.24, coolDownRateCPerHour: 0.4, heatupRefDeltaT: 13 },
      ekf: { healthy: true, rmseC: 0.08, lastInnovationZ: 0.2, htcWPerK: 130 },
      empcPlan: { ok: true, counterfactualSavingsPence: 11.0 },
      hygrothermal: { vttMouldIndex: 0.05, mouldRiskLevel: "safe" },
      tariffReplay: {
        gas: { available: true, days: 7, currentGbp: 9.61, priceCapGbp: 7.53 },
        electricity: { available: true, bestOption: "Octopus Agile", potentialAnnualSavingGbp: 48 },
      },
      energy7d: { estKwh: 110 },
      now,
    });

    assert.equal(adv.available, true);
    assert.equal(adv.dataReadiness, "ready");
    assert.ok(adv.combinedMonthlySavingsGbp > 5);
    assert.ok(adv.optionalSensitivity && adv.optionalSensitivity.deltaTargetC === -0.5);

    const ids = adv.recommendations.map((r) => r.id);
    assert.ok(ids.includes("boiler_flow"), "Should recommend lower condensing flow temp (50°C)");
    const flowRec = adv.recommendations.find((r) => r.id === "boiler_flow");
    assert.equal(flowRec.applyPatch.flatProfile.boilerFlowTempC, 50);
    assert.equal(flowRec.kind, "dial_sync");
    assert.ok(ids.includes("empc_promote"), "Should recommend Active eMPC when EKF healthy & >= 3 days");
    assert.ok(ids.includes("feature_optimal_stop"));
    assert.ok(ids.includes("feature_anti_overshoot"));
    assert.ok(ids.includes("feature_west_solar"));
    assert.ok(ids.includes("feature_auto_away"));
    assert.ok(ids.includes("tariff_gas"));
    assert.ok(ids.includes("tariff_elec"));

    // 1. Switchover when EMS-ESP autoModulateFlow is active -> no manual dial recommendation
    const emsCfg = deepMerge(cfg, {
      bridges: { boilerBus: { enabled: true, autoModulateFlow: true } },
    });
    const emsAdv = computeOptimalSettingsAdvisor({
      config: emsCfg,
      readings,
      thermal: { heatUpRateCPerHour: 1.24, coolDownRateCPerHour: 0.4 },
      bridges: { boilerBus: { enabled: true, healthy: true } },
      now,
    });
    assert.ok(!emsAdv.recommendations.some((r) => r.id === "boiler_flow"));
    assert.ok(emsAdv.alreadyOptimal.some((t) => /EMS-ESP/i.test(t)));

    // 2. VTT moisture guard blocks lowering Away setback & warns if Night < 17°C
    const dampCfg = deepMerge(cfg, {
      schedules: {
        weekday: [
          { start: "08:00", targetC: 21.0, label: "Day" },
          { start: "23:00", targetC: 15.5, label: "Night" },
        ],
      },
    });
    const dampAdv = computeOptimalSettingsAdvisor({
      config: dampCfg,
      readings,
      hygrothermal: { vttMouldIndex: 1.2, mouldRiskLevel: "watch" },
      now,
    });
    assert.ok(!dampAdv.recommendations.some((r) => r.id === "setback_away"));
    assert.ok(dampAdv.recommendations.some((r) => r.id === "setback_moisture_guard"));

    // 3. Heat pump & warming-up (< 3 days) gracefully skip gas dial & gate eMPC promotion
    const hpAdv = computeOptimalSettingsAdvisor({
      config: deepMerge(DEFAULT_CONFIG, { energy: { heatingSource: "heat_pump" } }),
      readings: makeReadings(1, { startMs: now - 86400000 }),
      ekf: { healthy: true, rmseC: 0.12, lastInnovationZ: 0.1, htcWPerK: 110 },
      empcPlan: { ok: true, counterfactualSavingsPence: 15 },
      now,
    });
    assert.equal(hpAdv.dataReadiness, "warming_up");
    assert.ok(!hpAdv.recommendations.some((r) => r.id === "boiler_flow"));
    assert.ok(!hpAdv.recommendations.some((r) => r.id === "empc_promote"));
    assert.ok(hpAdv.learningNotes.some((n) => /warming up/i.test(n)));

    // 4. empc_promote snooze fingerprint stays stable across daily savings fluctuations,
    //    and only invalidates when strategy or empcPreset changes
    const empcBaseArgs = {
      config: deepMerge(DEFAULT_CONFIG, {
        control: { strategy: "empc_shadow", empcPreset: "balanced" },
      }),
      readings,
      ekf: { healthy: true, rmseC: 0.05, lastInnovationZ: 0.1, htcWPerK: 130 },
      now,
    };
    const empcFirst = computeOptimalSettingsAdvisor({
      ...empcBaseArgs,
      empcPlan: { ok: true, counterfactualSavingsPence: 6.4 },
    });
    const empcRec = empcFirst.recommendations.find((r) => r.id === "empc_promote");
    assert.ok(empcRec, "Expected empc_promote recommendation");
    assert.equal(empcRec.fingerprint, "empc:empc_shadow:balanced");

    const snoozedAdvice = {
      empc_promote: { snoozedUntil: now + 14 * 86400000, fingerprint: empcRec.fingerprint },
    };
    // Savings swing from 6.4p -> 19.2p -> 3.1p must NOT break the 14-day snooze
    for (const driftedPence of [19.2, 3.1, 11.7]) {
      const drifted = computeOptimalSettingsAdvisor({
        ...empcBaseArgs,
        empcPlan: { ok: true, counterfactualSavingsPence: driftedPence },
        snoozedAdvice,
      });
      assert.ok(
        !drifted.recommendations.some((r) => r.id === "empc_promote"),
        `empc_promote must remain snoozed when projected savings drift to ${driftedPence}p/day`
      );
      assert.equal(drifted.snoozedCount, 1);
    }
    // Switching empcPreset balanced -> eco MUST invalidate the snooze
    const changedPreset = computeOptimalSettingsAdvisor({
      ...empcBaseArgs,
      config: deepMerge(DEFAULT_CONFIG, {
        control: { strategy: "empc_shadow", empcPreset: "eco" },
      }),
      empcPlan: { ok: true, counterfactualSavingsPence: 19.2 },
      snoozedAdvice,
    });
    assert.ok(changedPreset.recommendations.some((r) => r.id === "empc_promote"));
    assert.equal(changedPreset.snoozedCount, 0);

    // 5. empc_promote is withheld if eMPC Shadow comfort RMSE exceeds preset tolerance
    const poorComfort = computeOptimalSettingsAdvisor({
      ...empcBaseArgs,
      empcPlan: { ok: true, counterfactualSavingsPence: 22, comfortRmseC: 0.48, baselineComfortRmseC: 0.17 },
    });
    assert.ok(!poorComfort.recommendations.some((r) => r.id === "empc_promote"), "Must withhold Active eMPC promotion when shadow comfort RMSE exceeds balanced bound");
    assert.ok(poorComfort.learningNotes.some((n) => /comfort bound/i.test(n)));
  });

  it("persists 14-day snooze in SQLite runtime, auto-clears on fingerprint change, and applies allowlisted advisor patches over HTTP", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        flatProfile: { boilerFlowTempC: 62, optimalStopEnabled: false },
      });
      db.saveConfig(cfg);
      const nowMs = Date.now();
      for (let i = 0; i < 48; i++) {
        db.insertReading({
          ts: nowMs - (48 - i) * 30 * 60000,
          nodeId: 1,
          indoorC: 20.8,
          targetC: 21.0,
          humidityPct: 48,
          mode: "heat",
          heatingInferred: 1,
          outdoorC: 4.0,
          presenceHome: 1,
          reason: "schedule",
        });
      }
      const matter = new StubMatter();
      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 5.5, humidityPct: 75 }, exposure: { windHeatLossMultiplier: 1.0 } });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, enabled: true });
      presence.poll = () => {};

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      const app = createAppServer({ engine, presence, weather, db, matter, host: "127.0.0.1", port: 0, apiToken: "" });
      const port = await new Promise((resolve) => app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port)));
      const base = `http://127.0.0.1:${port}`;
      const postHeaders = { "Content-Type": "application/json", Origin: base };

      try {
        // GET /api/advisor returns recommendations
        const adv1 = await (await fetch(`${base}/api/advisor`)).json();
        assert.equal(adv1.available, true);
        assert.ok(adv1.recommendations.some((r) => r.id === "feature_optimal_stop"));
        assert.ok(adv1.recommendations.some((r) => r.id === "boiler_flow"));

        // Reject unknown recommendation ID safely
        const badRes = await fetch(`${base}/api/advisor/apply`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ id: "nonexistent_patch" }),
        });
        assert.equal(badRes.status, 400);

        // Snooze boiler_flow for 14 days -> persists in SQLite runtime & hides item
        const snz = await (await fetch(`${base}/api/advisor/snooze`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ id: "boiler_flow", days: 14 }),
        })).json();
        assert.equal(snz.ok, true);
        assert.equal(snz.status.optimalAdvisor.snoozedCount, 1);
        assert.ok(!snz.status.optimalAdvisor.recommendations.some((r) => r.id === "boiler_flow"));
        assert.ok(db.getRuntimeState().snoozedAdvice?.boiler_flow?.snoozedUntil > Date.now());

        // Reset snooze restores boiler_flow
        const rst = await (await fetch(`${base}/api/advisor/reset-snooze`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({}),
        })).json();
        assert.equal(rst.ok, true);
        assert.equal(rst.status.optimalAdvisor.snoozedCount, 0);
        assert.ok(rst.status.optimalAdvisor.recommendations.some((r) => r.id === "boiler_flow"));

        // Apply software recommendation (feature_optimal_stop) via allowlisted endpoint
        const appRes = await (await fetch(`${base}/api/advisor/apply`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ id: "feature_optimal_stop" }),
        })).json();
        assert.equal(appRes.ok, true);
        assert.equal(engine.getConfig().flatProfile.optimalStopEnabled, true);
        assert.ok(!appRes.status.optimalAdvisor.recommendations.some((r) => r.id === "feature_optimal_stop"));
      } finally {
        app.closeAll();
        await new Promise((resolve) => app.server.close(resolve));
      }
    } finally {
      cleanup();
    }
  });

  it("renders Optimal Settings Advisor HTML safely with XSS escaping in room-grid.mjs", () => {
    assert.match(renderOptimalAdvisorHtml(null), /Analysing your flat/);

    const html = renderOptimalAdvisorHtml({
      available: true,
      currency: "£",
      scheduleSummary: "21.0°C Day / 17.5°C Night",
      summary: "2 optimisations found",
      recommendations: [
        {
          id: "boiler_flow",
          kind: "dial_sync",
          title: "Lower <script>alert(1)</script> dial",
          detail: "Raises condensing efficiency",
          actionLabel: "I've set dial to 50°C",
          confirmTitle: "Confirm",
          confirmBody: "Turn dial",
          monthlySavingsGbp: 2.28,
        },
        {
          id: "tariff_gas",
          kind: "settings_link",
          settingsTarget: "tariff",
          title: "Review gas tariff",
          detail: "Above cap",
          actionLabel: "Open Tariff Settings",
          monthlySavingsGbp: 8.5,
        },
        {
          id: "setback_moisture_guard",
          kind: "info",
          title: "Keep night setback >= 17.5°C",
          detail: "Moisture elevated",
          monthlySavingsGbp: 0,
        },
      ],
      alreadyOptimal: ["Optimal Stop active"],
      learningNotes: ["Warming up"],
      optionalSensitivity: { text: "Optional: -0.5°C saves £4.39/mo" },
      snoozedCount: 1,
    });

    assert.ok(!html.includes("<script>"), "Must escape HTML injection");
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /data-advisor-apply="boiler_flow"/);
    assert.match(html, /data-advisor-jump="tariff"/);
    assert.match(html, /data-advisor-snooze="boiler_flow"/);
    assert.match(html, /data-advisor-reset-snooze="1"/);
    assert.match(html, /Optional: -0.5°C saves £4.39\/mo/);

    const emptyHtml = renderOptimalAdvisorHtml({
      available: true,
      scheduleSummary: "21.0°C Day / 17.5°C Night",
      summary: "Already optimal",
      recommendations: [],
      alreadyOptimal: ["All tuned"],
      snoozedCount: 0,
    });
    assert.match(emptyHtml, /No further zero-comfort-loss changes needed/);
  });

  it("applies empc_promote recommendation via POST /api/advisor/apply without crashing (UH-AUD-10)", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        control: { strategy: "empc_shadow", empcPreset: "balanced" },
      });
      db.saveConfig(cfg);
      const nowMs = Date.now();
      for (let d = 0; d < 5; d++) {
        for (let h = 0; h < 24; h += 2) {
          db.insertReading({
            ts: nowMs - ((5 - d) * 24 - h) * 3600000,
            node_id: 1,
            indoor_c: 20.8,
            target_c: 21.0,
            humidity_pct: 48,
            mode: "heat",
            heating_inferred: 1,
            outdoor_c: 5.0,
            presence_home: 1,
            reason: "schedule",
          });
        }
      }

      const matter = new StubMatter();
      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 5.0, humidityPct: 70 }, exposure: { windHeatLossMultiplier: 1.0 }, upcoming: [] });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, enabled: true });
      presence.poll = () => {};

      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      Object.assign(engine.ensureEkfState(1), {
        ts: nowMs,
        lastObsTs: nowMs,
        tAir: 20.8,
        tEnv: 19.5,
        lastInnovationZ: 0.1,
        prequentialRmseC: 0.14,
      });
      engine.lastEmpcPlan = {
        ok: true,
        computedAt: nowMs,
        counterfactualSavingsPence: 18.0,
        comfortRmseC: 0.16,
        baselineComfortRmseC: 0.20,
      };
      const app = createAppServer({ engine, presence, weather, db, matter, host: "127.0.0.1", port: 0, apiToken: "" });
      const port = await new Promise((resolve) => app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port)));
      const base = `http://127.0.0.1:${port}`;

      try {
        const adv = await (await fetch(`${base}/api/advisor`)).json();
        assert.ok(adv.recommendations.some((r) => r.id === "empc_promote"), "Expected empc_promote recommendation");

        const res = await fetch(`${base}/api/advisor/apply`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base },
          body: JSON.stringify({ id: "empc_promote" }),
        });
        assert.equal(res.status, 200, "POST /api/advisor/apply empc_promote must return HTTP 200");
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.equal(engine.getConfig().control.strategy, "empc_active");
      } finally {
        app.closeAll();
        await new Promise((resolve) => app.server.close(resolve));
      }
    } finally {
      cleanup();
    }
  });

  it("keeps no-op GET /api/simulate/what-if neutral, logs zero fuel when mode=off, and uses COP on heat pumps (UH-AUD-23, UH-AUD-17)", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        flatProfile: { boilerFlowTempC: 58 },
        temperatures: { awayC: 18.0 },
      });
      db.saveConfig(cfg);
      const nowMs = Date.now();
      for (let i = 0; i < 48 * 4; i++) {
        db.insertReading({
          ts: nowMs - (48 * 4 - i) * 30 * 60000,
          node_id: 1,
          indoor_c: 20.5,
          target_c: 20.5,
          outdoor_c: 6.0,
          mode: "heat",
          heating_inferred: i % 3 === 0 ? 1 : 0,
          presence_home: 1,
        });
      }

      const matter = new StubMatter();
      const weather = new EventEmitter();
      weather.getData = () => ({ current: { tempC: 6.0, humidityPct: 70 }, exposure: { windHeatLossMultiplier: 1.0 } });
      weather.refresh = () => {};
      const presence = new EventEmitter();
      presence.getState = () => ({ isHome: true, enabled: true });
      presence.poll = () => {};
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      const app = createAppServer({ engine, presence, weather, db, matter, host: "127.0.0.1", port: 0, apiToken: "" });
      const port = await new Promise((resolve) => app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port)));
      const base = `http://127.0.0.1:${port}`;

      try {
        // 1. Omitted flowTempC & awaySetbackC over HTTP must NOT coerce null -> 40°C / 10°C
        const noop = await (await fetch(`${base}/api/simulate/what-if`)).json();
        assert.equal(noop.available, true);
        assert.equal(noop.simFlowTempC, 58);
        assert.equal(noop.awaySetbackC, 18);
        assert.equal(noop.deltaMonthlyGbp, 0);
      } finally {
        app.closeAll();
        await new Promise((resolve) => app.server.close(resolve));
      }

      // 2. 30-day mode === "off" must report 0 kWh baseline & simulated fuel
      const offNow = Date.parse("2026-01-20T12:00:00Z");
      const offRows = Array.from({ length: 14 * 288 }, (_, i) => ({
        ts: offNow - i * 300000,
        indoor_c: 20.0,
        outdoor_c: 13.5,
        target_c: 7.0,
        mode: "off",
        heating_inferred: 0,
        presence_home: 1,
      }));
      const offReplay = computeWhatIfReplay({
        readings: offRows,
        flatProfile: { ...DEFAULT_CONFIG.flatProfile, boilerFlowTempC: 65 },
        energyCfg: DEFAULT_CONFIG.energy,
        deltaTargetC: -1.0,
        simFlowTempC: 50,
        awaySetbackC: 16,
      });
      assert.equal(offReplay.baselineKwh, 0);
      assert.equal(offReplay.simKwh, 0);
      assert.equal(offReplay.deltaMonthlyGbp, 0);

      // 3. Heat pump What-If replay uses COP (not gas condensing curve) and allows flow down to 30°C
      const hpRows = Array.from({ length: 7 * 96 }, (_, i) => ({
        ts: offNow - i * 900000,
        indoor_c: 20.5,
        outdoor_c: 5.0,
        target_c: 20.5,
        mode: "heat",
        heating_inferred: 1,
        presence_home: 1,
      }));
      const hpReplay = computeWhatIfReplay({
        readings: hpRows,
        flatProfile: { ...DEFAULT_CONFIG.flatProfile, boilerFlowTempC: 50 },
        energyCfg: { ...DEFAULT_CONFIG.energy, heatingSource: "heat_pump", unitRatePence: 24.5, awayC: 16 },
        deltaTargetC: 0,
        simFlowTempC: 35,
        awaySetbackC: null,
      });
      assert.equal(hpReplay.heatingSource, "heat_pump");
      assert.equal(hpReplay.simFlowTempC, 35);
      assert.ok(hpReplay.simSeasonalCop >= 3.5, `Expected seasonal COP >= 3.5 at 35°C flow / 5°C outdoor, got ${hpReplay.simSeasonalCop}`);
      assert.ok(hpReplay.deltaMonthlyGbp < -5, `Lowering HP flow 50->35°C should save > £5/mo via COP boost, got ${hpReplay.deltaMonthlyGbp}`);
      assert.match(hpReplay.summary, /seasonal COP/);

      // 4. Passive non-firing Away coasting above both baseAwayC and simAwayC must NOT add fake reheat penalty on return
      const coastRows = Array.from({ length: 60 }, (_, i) => ({
        ts: offNow + i * 300000,
        indoor_c: 20.5,
        outdoor_c: 12.0,
        target_c: i < 48 ? 16.0 : 20.5,
        mode: "heat",
        heating_inferred: 0,
        presence_home: i < 48 ? 0 : 1,
      }));
      const coastReplay = computeWhatIfReplay({
        readings: coastRows,
        flatProfile: DEFAULT_CONFIG.flatProfile,
        energyCfg: { ...DEFAULT_CONFIG.energy, awayC: 16.0 },
        deltaTargetC: 0,
        simFlowTempC: null,
        awaySetbackC: 14.0,
      });
      assert.equal(coastReplay.simKwh, coastReplay.baselineKwh);
      assert.equal(coastReplay.deltaMonthlyGbp, 0);
    } finally {
      cleanup();
    }
  });
});
