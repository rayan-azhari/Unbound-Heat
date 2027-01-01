import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { ThermostatDB } from "../src/db.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import {
  EMPC_PRESETS,
  evaluateEmpcObjectiveAndGradient,
  solveRecedingHorizonEmpc,
} from "../src/empc.mjs";
import {
  computeBoilerCondensingEfficiency,
  deriveRadiatorRatedKwAtDt50,
  resolveBoilerSpecs,
} from "../src/energy.mjs";
import {
  estimateNetHeatingPowerKw,
  createEkfState,
  discretize2R2CExact,
  warmStartEkfParams,
  sanitizeEkfParams,
  ekfParamsToPhysicalMetrics,
} from "../src/ekf-2r2c.mjs";
import { validateConfigPatch } from "../src/config.mjs";
import {
  BoilerBusService,
  computeOptimalFlowTempC,
} from "../src/boiler-bus.mjs";
import {
  SmartMeterService,
  computeRoutineLookbackDays,
  filterPublishedMeterRows,
  resolveFuelWatermarkBounds,
} from "../src/smart-meter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const EMS_FIXTURES = JSON.parse(
  fs.readFileSync(path.join(FIXTURES_DIR, "ems-esp-greenstar-4000.json"), "utf8")
);
const DCC_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(FIXTURES_DIR, "glowmarkt-dcc-edge-cases.json"), "utf8")
);

function makeTempDb(prefix = "uh-inv-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new ThermostatDB(path.join(dir, "thermostat.db"));
  return {
    db,
    cleanup: () => {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

class MockMatter extends EventEmitter {
  constructor(nodes) {
    super();
    this.connected = true;
    this.nodes = new Map(nodes.map((n) => [n.nodeId, { connected: true, available: true, ...n }]));
    this.writes = [];
  }
  getState(id = 1) { return this.nodes.get(Number(id)) || null; }
  getAllNodes() { return [...this.nodes.values()]; }
  getAllSensors() { return []; }
  getNodeIds() { return [...this.nodes.keys()]; }
  async setSystemMode(mode, { nodeId = 1 } = {}) {
    const n = this.nodes.get(Number(nodeId));
    if (n) n.mode = mode;
    this.writes.push({ nodeId: Number(nodeId), kind: "mode", value: mode });
    return { ok: true };
  }
  async setTargetTemperature(targetC, { nodeId = 1 } = {}) {
    const n = this.nodes.get(Number(nodeId));
    if (n) n.targetC = targetC;
    this.writes.push({ nodeId: Number(nodeId), kind: "target", value: targetC });
    return { ok: true };
  }
  start() {}
  stop() {}
}

function build24hHorizon({
  startTs = Date.UTC(2026, 0, 15, 14, 0, 0),
  outdoorC = 4.0,
  windKmh = 12,
  daySolarWm2 = 120,
  agileTariff = false,
} = {}) {
  const steps = [];
  for (let k = 0; k < 96; k++) {
    const ts = startTs + k * 15 * 60 * 1000;
    const endDate = new Date(ts + 15 * 60 * 1000);
    const hr = endDate.getUTCHours();
    const targetC = (hr >= 8 && hr < 23) ? 21.0 : 17.5;
    const solarWm2 = (hr >= 10 && hr <= 15) ? daySolarWm2 : 0;
    let unitRatePence = 6.24;
    let gridGco2 = 160;
    if (agileTariff) {
      if (hr >= 0 && hr < 6) { unitRatePence = 12.0; gridGco2 = 75; }
      else if (hr >= 16 && hr < 19) { unitRatePence = 34.0; gridGco2 = 270; }
      else { unitRatePence = 22.0; gridGco2 = 155; }
    }
    steps.push({
      ts,
      targetC,
      outdoorC: outdoorC - (hr >= 0 && hr < 7 ? 1.0 : 0),
      windKmh,
      solarWm2,
      unitRatePence,
      gridGco2,
    });
  }
  return steps;
}

// ============================================================================
// Suite A: End-to-End 2R2C Finite-Difference Adjoint Gradient Verifier
// ============================================================================
describe("Layer 2A: End-to-End 2R2C Adjoint Gradient Finite-Difference Verification", () => {
  const baseTs = Date.UTC(2026, 0, 15, 18, 0, 0);
  const horizon24 = Array.from({ length: 24 }, (_, k) => ({
    ts: baseTs + k * 15 * 60 * 1000,
    targetC: k < 8 ? 20.5 : (k < 16 ? 19.0 : 21.5),
    outdoorC: 3.5 + Math.sin(k / 5) * 1.5,
    windKmh: 10 + (k % 6) * 2,
    solarWm2: k >= 10 && k <= 14 ? 180 : 0,
    unitRatePence: k < 8 ? 24.0 : (k < 16 ? 11.5 : 28.0),
    gridGco2: k < 8 ? 240 : (k < 16 ? 85 : 210),
  }));

  // Control sequence strictly interior in (0.05, 0.95) that exercises active tMin, active tMax, and switching terms
  const uProbe = Float64Array.from([
    0.12, 0.08, 0.10, 0.15, 0.25, 0.55, 0.85, 0.92,
    0.88, 0.86, 0.82, 0.78, 0.40, 0.20, 0.12, 0.18,
    0.30, 0.50, 0.72, 0.84, 0.75, 0.60, 0.45, 0.35,
  ]);

  const ekfState = {
    tAir: 19.6,
    tEnv: 18.4,
    ts: baseTs,
    params: { rIe: 2.2, rEa: 6.8, cI: 0.55, cE: 2.4, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 },
  };

  const regimes = [
    {
      name: "gas_boiler relay_tpi",
      expectedEffCtrl: "relay_tpi",
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
      boilerBusCfg: null,
      boilerBusHealthy: false,
      carbonWeight: 0.25,
    },
    {
      name: "gas_boiler modulating (EMS-ESP active)",
      expectedEffCtrl: "modulating",
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
      boilerBusCfg: { enabled: true, autoModulateFlow: true, minFlowC: 38, maxFlowC: 65 },
      boilerBusHealthy: true,
      carbonWeight: 0.25,
    },
    {
      name: "heat_pump with carbonWeight=0.25",
      expectedEffCtrl: "modulating",
      flatProfile: { boilerFlowTempC: 45 },
      energyCfg: { heatingSource: "heat_pump", boiler: { controlType: "modulating", maxChKw: 8, warmupGasKw: 5.5 } },
      boilerBusCfg: null,
      boilerBusHealthy: false,
      carbonWeight: 0.25,
    },
    {
      name: "electric_direct with carbonWeight=0.25",
      expectedEffCtrl: "relay_tpi",
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "electric_direct", boiler: { controlType: "relay_tpi", maxChKw: 6, warmupGasKw: 4.5 } },
      boilerBusCfg: null,
      boilerBusHealthy: false,
      carbonWeight: 0.25,
    },
  ];

  for (const reg of regimes) {
    it(`matches central finite-difference gradient (< 1e-3) across full 24-step 2R2C horizon for ${reg.name}`, () => {
      const common = {
        ekfState,
        horizonSteps: horizon24,
        preset: "comfort",
        carbonWeight: reg.carbonWeight,
        flatProfile: reg.flatProfile,
        energyCfg: reg.energyCfg,
        boilerBusCfg: reg.boilerBusCfg,
        boilerBusHealthy: reg.boilerBusHealthy,
        prevU0: 0.35,
      };
      const base = evaluateEmpcObjectiveAndGradient({ ...common, u: uProbe });
      assert.equal(base.effControlType, reg.expectedEffCtrl);
      assert.ok(base.comfortPenalty > 0, `${reg.name}: probe must exercise active comfort penalties`);
      assert.ok(base.switchPenalty > 0, `${reg.name}: probe must exercise switching penalty`);

      const eps = 1e-6;
      let maxErr = 0;
      for (let k = 0; k < uProbe.length; k++) {
        const uPlus = Float64Array.from(uProbe);
        const uMinus = Float64Array.from(uProbe);
        uPlus[k] += eps;
        uMinus[k] -= eps;
        const jPlus = evaluateEmpcObjectiveAndGradient({ ...common, u: uPlus }).totalObj;
        const jMinus = evaluateEmpcObjectiveAndGradient({ ...common, u: uMinus }).totalObj;
        const numGrad = (jPlus - jMinus) / (2 * eps);
        const err = Math.abs(base.grad[k] - numGrad);
        if (err > maxErr) maxErr = err;
      }
      assert.ok(
        maxErr < 1e-3,
        `${reg.name}: analytical adjoint diverged from finite difference (maxErr=${maxErr.toExponential(3)})`
      );
    });
  }
});

// ============================================================================
// Suite B: Adversarial Multi-Home × Multi-Weather 24h eMPC Invariants & EN 442
// ============================================================================
describe("Layer 2B: Adversarial Multi-Home × Multi-Weather 24h eMPC Invariants & EN 442 Round-Trip", () => {
  const homes = [
    {
      name: "slowConcrete (tau~31h)",
      params: { rIe: 2.2, rEa: 7.05, cI: 0.55, cE: 2.8, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 },
    },
    {
      name: "fastCavity (tau~10h)",
      params: { rIe: 2.0, rEa: 4.9, cI: 0.42, cE: 1.4, aSol: 1.0, kWind: 0.16, qIntKw: 0.20 },
    },
  ];
  const weathers = [
    { name: "mild (10C)", outdoorC: 10.0, windKmh: 8, daySolarWm2: 160 },
    { name: "freezing (-2C)", outdoorC: -2.0, windKmh: 24, daySolarWm2: 40 },
  ];
  const systems = [
    {
      name: "gas_relay",
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
      boilerBusCfg: null,
      boilerBusHealthy: false,
      agileTariff: false,
      carbonWeight: 0.15,
    },
    {
      name: "gas_ems_modulating",
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
      boilerBusCfg: { enabled: true, autoModulateFlow: true, minFlowC: 38, maxFlowC: 65 },
      boilerBusHealthy: true,
      agileTariff: false,
      carbonWeight: 0.15,
    },
    {
      name: "heat_pump_agile",
      flatProfile: { boilerFlowTempC: 45 },
      energyCfg: { heatingSource: "heat_pump", boiler: { controlType: "modulating", maxChKw: 8, warmupGasKw: 5.5 } },
      boilerBusCfg: null,
      boilerBusHealthy: false,
      agileTariff: true,
      carbonWeight: 0.20,
    },
  ];

  const startTs = Date.UTC(2026, 0, 15, 14, 0, 0);

  it("holds evening comfort, shuts off cleanly at bedtime, arrives on time, and bounds overshoot across 12 scenarios", () => {
    for (const home of homes) {
      for (const weather of weathers) {
        for (const sys of systems) {
          const label = `${home.name} / ${weather.name} / ${sys.name}`;
          const steps = build24hHorizon({
            startTs,
            outdoorC: weather.outdoorC,
            windKmh: weather.windKmh,
            daySolarWm2: weather.daySolarWm2,
            agileTariff: sys.agileTariff,
          });
          const ekfState = {
            tAir: 21.0,
            tEnv: 19.6,
            ts: startTs,
            P: [[0.08, 0.02], [0.02, 0.75]],
            lastInnovationZ: 0.15,
            params: home.params,
          };
          const plan = solveRecedingHorizonEmpc({
            ekfState,
            horizonSteps: steps,
            preset: "balanced",
            carbonWeight: sys.carbonWeight,
            flatProfile: sys.flatProfile,
            energyCfg: sys.energyCfg,
            boilerBusCfg: sys.boilerBusCfg,
            boilerBusHealthy: sys.boilerBusHealthy,
          });
          assert.equal(plan.ok, true, `${label}: eMPC must succeed`);
          assert.ok(plan.solveMs < 250, `${label}: solveMs=${plan.solveMs}ms exceeded guard`);

          const atUtc = (hh, mm) => plan.trajectory.find((pt) => {
            const d = new Date(pt.ts);
            return d.getUTCHours() === hh && d.getUTCMinutes() === mm;
          });

          // 1. Evening hold at 22:15 (45m before 23:00 setback): never premature freeze-out!
          const pt2215 = atUtc(22, 15);
          assert.ok(pt2215, `${label}: missing 22:15 trajectory point`);
          assert.ok(
            pt2215.tAirC >= 20.45,
            `${label}: evening sagged prematurely at 22:15 (${pt2215.tAirC}C < 20.45C)`
          );

          // 2. Clean bedtime shutoff at 23:15 (unless fast-cooling home already hits the 17.5C floor by 23:45)
          const pt2315 = atUtc(23, 15);
          const pt2345 = atUtc(23, 45);
          assert.ok(pt2315 && pt2345, `${label}: missing 23:15/23:45 trajectory point`);
          const hittingNightFloor = pt2345.tAirC <= 17.8;
          assert.ok(
            pt2315.u <= 0.05 || hittingNightFloor,
            `${label}: failed to shut off at 23:15 bedtime while warm (u=${pt2315.u}, t2345=${pt2345.tAirC}C)`
          );

          // 3. Morning arrival on time at 08:15 (first comfort step)
          const pt0815 = atUtc(8, 15);
          assert.ok(pt0815, `${label}: missing 08:15 trajectory point`);
          assert.ok(
            pt0815.tAirC >= 20.45,
            `${label}: missed morning 08:15 arrival (${pt0815.tAirC}C < 20.45C)`
          );

          // 4. No morning overshoot (fixed-rate gas <= 21.15C; Agile HP may pre-charge within upperTolC <= 22.15C)
          const maxAirC = Math.max(...plan.trajectory.map((pt) => pt.tAirC));
          const maxAllowed = sys.agileTariff ? 22.15 : 21.15;
          assert.ok(
            maxAirC <= maxAllowed,
            `${label}: overshoot maxAirC=${maxAirC}C > ${maxAllowed}C`
          );

          // 4b. Comfort First on fixed-rate gas must ALSO land cleanly without morning overshoot (<= 21.15C)
          if (!sys.agileTariff) {
            const comfPlan = solveRecedingHorizonEmpc({
              ekfState,
              horizonSteps: steps,
              preset: "comfort",
              carbonWeight: sys.carbonWeight,
              flatProfile: sys.flatProfile,
              energyCfg: sys.energyCfg,
              boilerBusCfg: sys.boilerBusCfg,
              boilerBusHealthy: sys.boilerBusHealthy,
            });
            assert.equal(comfPlan.ok, true, `${label}/comfort: eMPC must succeed`);
            const comfMaxAirC = Math.max(...comfPlan.trajectory.map((pt) => pt.tAirC));
            assert.ok(
              comfMaxAirC <= 21.15,
              `${label}/comfort: morning overshoot comfMaxAirC=${comfMaxAirC}C > 21.15C`
            );
          }

          // 5. Comfort RMSE remains tight vs reactive baseline
          assert.ok(
            plan.comfortRmseC <= Math.max(0.30, plan.baselineComfortRmseC + 0.12),
            `${label}: comfortRmseC=${plan.comfortRmseC} worse than baseline=${plan.baselineComfortRmseC}`
          );
        }
      }
    }
  });

  it("enforces strict Eco <= Balanced <= Comfort cost monotonicity and reverse RMSE monotonicity", () => {
    const steps = build24hHorizon({ startTs, outdoorC: 1.0, windKmh: 16, daySolarWm2: 50 });
    const ekfState = {
      tAir: 20.8,
      tEnv: 19.2,
      ts: startTs,
      P: [[0.08, 0.02], [0.02, 0.75]],
      lastInnovationZ: 0.1,
      params: homes[0].params,
    };
    const common = {
      ekfState,
      horizonSteps: steps,
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
    };
    const eco = solveRecedingHorizonEmpc({ ...common, preset: "eco" });
    const bal = solveRecedingHorizonEmpc({ ...common, preset: "balanced" });
    const com = solveRecedingHorizonEmpc({ ...common, preset: "comfort" });

    assert.ok(eco.ok && bal.ok && com.ok);
    assert.ok(eco.projectedCostPence <= bal.projectedCostPence + 0.5, `eco=${eco.projectedCostPence} > bal=${bal.projectedCostPence}`);
    assert.ok(bal.projectedCostPence <= com.projectedCostPence + 0.5, `bal=${bal.projectedCostPence} > com=${com.projectedCostPence}`);
    assert.ok(com.comfortRmseC <= bal.comfortRmseC + 0.02, `comRmse=${com.comfortRmseC} > balRmse=${bal.comfortRmseC}`);
    assert.ok(bal.comfortRmseC <= eco.comfortRmseC + 0.02, `balRmse=${bal.comfortRmseC} > ecoRmse=${eco.comfortRmseC}`);
  });

  it("handles cold start at k=0, underpowered -12C blizzard saturation, and double-peak weekday schedules safely", () => {
    const gasCfg = { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" } };
    const doublePeakSteps = Array.from({ length: 96 }, (_, k) => {
      const ts = startTs + k * 15 * 60000;
      const hr = new Date(ts + 15 * 60000).getUTCHours();
      const targetC = ((hr >= 7 && hr < 9) || (hr >= 17 && hr < 23)) ? 21.0 : 16.5;
      return { ts, targetC, outdoorC: 4.0, windKmh: 10, solarWm2: (hr >= 10 && hr <= 15) ? 60 : 0, unitRatePence: 6.24, gridGco2: 160 };
    });

    const cases = [
      {
        name: "coldStart@k=0",
        ekfState: { tAir: 14.5, tEnv: 14.0, ts: startTs, P: [[0.08, 0.02], [0.02, 0.75]], lastInnovationZ: 0.1, params: homes[0].params },
        steps: build24hHorizon({ startTs, outdoorC: 2.0, windKmh: 12, daySolarWm2: 0 }),
        flowC: 55,
      },
      {
        name: "blizzard_-12C",
        ekfState: { tAir: 18.0, tEnv: 16.0, ts: startTs, P: [[0.08, 0.02], [0.02, 0.75]], lastInnovationZ: 0.1, params: homes[1].params },
        steps: build24hHorizon({ startTs, outdoorC: -12.0, windKmh: 35, daySolarWm2: 0 }),
        flowC: 45,
      },
      {
        name: "doublePeak_weekday",
        ekfState: { tAir: 20.8, tEnv: 19.2, ts: startTs, P: [[0.08, 0.02], [0.02, 0.75]], lastInnovationZ: 0.1, params: homes[0].params },
        steps: doublePeakSteps,
        flowC: 55,
      },
    ];

    for (const c of cases) {
      const plan = solveRecedingHorizonEmpc({
        ekfState: c.ekfState,
        horizonSteps: c.steps,
        preset: "comfort",
        flatProfile: { boilerFlowTempC: c.flowC },
        energyCfg: gasCfg,
      });
      assert.equal(plan.ok, true, `${c.name}: must succeed`);
      assert.ok(plan.solveMs < 150, `${c.name}: solveMs=${plan.solveMs}ms exceeded guard`);
      assert.ok(Number.isFinite(plan.desiredTargetC) && Number.isFinite(plan.projectedCostPence));
      const maxAirC = Math.max(...plan.trajectory.map((pt) => pt.tAirC));
      assert.ok(maxAirC <= 21.15, `${c.name}: overshoot maxAirC=${maxAirC}C > 21.15C`);
    }
  });

  it("satisfies BS EN 442 round-trip identity (deriveRadiatorRatedKwAtDt50 <-> computeOptimalFlowTempC) within +/-2C at 45/55/65C", () => {
    const energyCfg = {
      heatingSource: "gas_boiler",
      boiler: { model: "worcester_greenstar_4000_25", controlType: "relay_tpi" },
    };
    const specs = resolveBoilerSpecs(energyCfg);
    for (const flowC of [45, 55, 65]) {
      const flatProfile = { boilerFlowTempC: flowC, radDeltaTC: 11 };
      const qRad50 = deriveRadiatorRatedKwAtDt50({ flatProfile, energyCfg, roomTempC: 20, designDeltaTC: 11 });
      const refEff = computeBoilerCondensingEfficiency(flowC, { controlType: specs.controlType }) / 100;
      const refNetKw = Math.min(specs.maxChKw, Math.max(1.5, specs.warmupGasKw * refEff));
      const inv = computeOptimalFlowTempC({
        roomTempC: 20,
        outdoorTempC: 5,
        requiredKw: refNetKw,
        radiatorRatedKwAtDt50: qRad50,
        minFlowC: 35,
        maxFlowC: 75,
        radDeltaTC: 11,
      });
      assert.ok(
        Math.abs(inv.flowTempC - flowC) <= 2,
        `EN 442 round-trip drifted at ${flowC}C: qRad50=${qRad50}kW, refNetKw=${refNetKw.toFixed(2)}kW -> inv=${inv.flowTempC}C`
      );
    }
  });
});

// ============================================================================
// Suite C: Exhaustive Priority × Strategy × BoilerBus Matrix
// ============================================================================
describe("Layer 2C: Exhaustive Priority x Strategy x BoilerBus Auto-Modulation Matrix", () => {
  const strategies = ["priority_rules", "empc_shadow", "empc_active"];
  const fixedNow = Date.UTC(2026, 0, 15, 19, 0, 0); // 19:00 UTC (evening comfort 21C block)

  function createEngineForMatrix({ strategy, roomTempC = 19.5, isHome = true, heatingSource = "gas_boiler" }) {
    const { db, cleanup } = makeTempDb("uh-mat-");
    const matter = new MockMatter([
      { nodeId: 1, temperatureC: roomTempC, targetC: 20.0, humidityPct: 52, mode: "heat" },
    ]);
    const weather = Object.assign(new EventEmitter(), {
      getData: () => ({ current: { tempC: 4.0, windKmh: 10 }, upcoming: [] }),
      refresh() {},
    });
    const presence = Object.assign(new EventEmitter(), {
      getState: () => ({ isHome, forced: null }),
      poll() {},
    });
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    const boilerWrites = [];
    engine.updateConfig({
      location: { timezone: "UTC" },
      control: { strategy, empcPreset: "balanced", minOnMinutes: 0, minOffMinutes: 0 },
      temperatures: { frostMinC: 8.0, holidayC: 14.0, awayC: 16.0, ecoC: 18.5, dayC: 21.0, nightC: 17.5 },
      schedules: {
        weekday: [
          { start: "00:00", targetC: 17.5, label: "Night" },
          { start: "08:00", targetC: 21.0, label: "Day" },
          { start: "23:00", targetC: 17.5, label: "Night" },
        ],
        weekend: [
          { start: "00:00", targetC: 17.5, label: "Night" },
          { start: "08:00", targetC: 21.0, label: "Day" },
          { start: "23:00", targetC: 17.5, label: "Night" },
        ],
      },
      flatProfile: { boilerFlowTempC: 55, weatherCompEnabled: true, antiOvershootEnabled: false },
      energy: { heatingSource, boiler: { model: "worcester_greenstar_4000_25" } },
      presence: { enabled: true },
      bridges: {
        boilerBus: {
          enabled: true,
          autoModulateFlow: true,
          transport: "http",
          baseUrl: "http://192.168.1.40",
          minFlowC: 38,
          maxFlowC: 65,
        },
      },
    });
    engine.boilerBus.fetchImpl = async (_url, opts) => {
      if (opts?.method === "POST") {
        boilerWrites.push(JSON.parse(opts.body).value);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => EMS_FIXTURES.chModulating };
    };
    engine.boilerBus._ingest(EMS_FIXTURES.chModulating, Date.now());
    // Ensure EKF is fresh, healthy, and has realistic flat HTC (~111 W/K) for eMPC
    const ekfSt = engine.ensureEkfState(1);
    ekfSt.ts = Date.now();
    ekfSt.tAir = roomTempC;
    ekfSt.tEnv = roomTempC - 1.0;
    ekfSt.lastInnovationZ = 0.1;
    ekfSt.params = { rIe: 2.2, rEa: 6.8, cI: 0.55, cE: 2.4, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 };

    return { engine, db, matter, boilerWrites, cleanup };
  }

  for (const strategy of strategies) {
    it(`enforces all 12 priority & boilerBus invariants under strategy="${strategy}"`, async () => {
      const scenarios = [
        {
          name: "frost_guard",
          roomTempC: 6.5,
          setup: (e) => { e.updateConfig({ mode: { activeMode: "off" } }); },
          expectedReason: "frost_guard",
          expectedMode: "heat",
          minTarget: 8.5,
          expectFlowInRange: true, // At 6.5C indoor / 4C outdoor, 38C minFlow already has 31.5K delta-T (~3 kW!)
        },
        {
          name: "system_off",
          roomTempC: 20.0,
          setup: (e) => { e.updateConfig({ mode: { activeMode: "off" } }); },
          expectedReason: "system_off",
          expectedMode: "off",
          minTarget: 8.0,
          expectMinFlow: true,
        },
        {
          name: "open_window",
          roomTempC: 19.0,
          setup: (e) => { e.openWindow = { startedAt: Date.now() - 60000, expiresAt: Date.now() + 900000, dropC: 1.5 }; },
          expectedReason: "open_window",
          expectedMode: "off",
          minTarget: 8.0,
          expectMinFlow: true,
        },
        {
          name: "boost",
          roomTempC: 19.5,
          setup: (e) => { e.boost = { startedAt: Date.now(), expiresAt: Date.now() + 1800000, targetC: 22.5 }; },
          expectedReason: "boost",
          expectedMode: "heat",
          exactTarget: 22.5,
          expectFlowAboveMin: true,
        },
        {
          name: "manual_hold",
          roomTempC: 19.5,
          setup: (e) => { e.manualHold = { startedAt: Date.now(), expiresAt: Date.now() + 1800000, mode: "heat", targetC: 22.0, source: "app" }; },
          expectedReason: "manual_hold",
          expectedMode: "heat",
          exactTarget: 22.0,
          expectFlowAboveMin: true,
        },
        {
          name: "holiday",
          roomTempC: 19.5,
          setup: (e) => { e.updateConfig({ mode: { activeMode: "holiday" } }); },
          expectedReason: "holiday",
          expectedMode: "heat",
          exactTarget: 14.0,
          expectMinFlow: true,
        },
        {
          name: "away",
          roomTempC: 19.5,
          isHome: false,
          setup: () => {},
          expectedReason: "away",
          expectedMode: "heat",
          exactTarget: 16.0,
          expectMinFlow: true,
        },
        {
          name: "eco",
          roomTempC: 19.5,
          setup: (e) => { e.updateConfig({ mode: { activeMode: "eco" } }); },
          expectedReason: "eco",
          expectedMode: "heat",
          exactTarget: 18.5,
          expectMinFlow: true,
        },
        {
          name: "pre_arrival",
          roomTempC: 18.5,
          isHome: false,
          setup: (e) => {
            e.preArrival = { startedAt: Date.now(), expiresAt: Date.now() + 2700000, minutesAway: 15, person: "Rayan" };
            e.updateConfig({ schedules: { weekday: [{ start: "00:00", targetC: 21.0, label: "AllDay" }], weekend: [{ start: "00:00", targetC: 21.0, label: "AllDay" }] } });
          },
          expectedReason: "pre_arrival",
          expectedMode: "heat",
          exactTarget: 21.0,
          expectFlowAboveMin: true,
        },
        {
          name: "solar_pv_dump",
          roomTempC: 20.5,
          heatingSource: "heat_pump",
          setup: (e) => {
            e.updateConfig({
              schedules: { weekday: [{ start: "00:00", targetC: 21.0, label: "AllDay" }], weekend: [{ start: "00:00", targetC: 21.0, label: "AllDay" }] },
              bridges: { solarPv: { enabled: true, exportThresholdWatts: 1200, boostC: 1.5, maxIndoorC: 23.0 } },
            });
            e.localMeter.latestExportWatts = 2400;
          },
          expectedReason: "solar_pv_dump",
          expectedMode: "heat",
          minTarget: 22.0,
          expectFlowAboveMin: true,
        },
      ];

      for (const sc of scenarios) {
        const { engine, boilerWrites, cleanup } = createEngineForMatrix({
          strategy,
          roomTempC: sc.roomTempC,
          isHome: sc.isHome ?? true,
          heatingSource: sc.heatingSource || "gas_boiler",
        });
        try {
          sc.setup(engine);
          const dec = await engine.evaluateAndApply(`matrix_${sc.name}`);
          assert.equal(dec.reasonCode, sc.expectedReason, `${strategy}/${sc.name}: wrong reasonCode`);
          assert.equal(dec.desiredMode, sc.expectedMode, `${strategy}/${sc.name}: wrong desiredMode`);
          assert.ok(dec.desiredTargetC >= 8.0, `${strategy}/${sc.name}: violated frostMinC`);
          if (sc.exactTarget != null) {
            assert.equal(dec.desiredTargetC, sc.exactTarget, `${strategy}/${sc.name}: wrong target`);
          }
          if (sc.minTarget != null) {
            assert.ok(dec.desiredTargetC >= sc.minTarget, `${strategy}/${sc.name}: target ${dec.desiredTargetC} < ${sc.minTarget}`);
          }
          assert.ok(boilerWrites.length >= 1, `${strategy}/${sc.name}: expected boilerBus write`);
          const lastFlow = boilerWrites.at(-1);
          if (sc.expectMinFlow) {
            assert.equal(lastFlow, 38, `${strategy}/${sc.name}: expected minFlowC=38, got ${lastFlow}`);
          }
          if (sc.expectFlowAboveMin) {
            assert.ok(lastFlow > 38 && lastFlow <= 65, `${strategy}/${sc.name}: expected active flow in (38, 65], got ${lastFlow}`);
          }
          if (sc.expectFlowInRange) {
            assert.ok(lastFlow >= 38 && lastFlow <= 65, `${strategy}/${sc.name}: expected safe flow in [38, 65], got ${lastFlow}`);
          }
        } finally {
          cleanup();
        }
      }

      // Scenario 11: operative_boost preserved across ALL strategies including empc_active
      {
        const { engine, cleanup } = createEngineForMatrix({ strategy, roomTempC: 20.5 });
        try {
          engine.updateConfig({
            comfort: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
            schedules: { weekday: [{ start: "00:00", targetC: 21.0, label: "AllDay" }], weekend: [{ start: "00:00", targetC: 21.0, label: "AllDay" }] },
          });
          const ekfSt = engine.ensureEkfState(1);
          ekfSt.tAir = 20.5;
          ekfSt.tEnv = 14.5; // Cold exterior walls => full +0.5C operative boost
          const dec = engine.computeDecision(1, fixedNow, { dryRun: true });
          assert.match(dec.reasonText, /Operative cold-wall boost/, `${strategy}/operative_boost missing boost tag`);
          if (strategy !== "empc_active") {
            assert.equal(dec.desiredTargetC, 21.5);
          } else {
            assert.equal(dec.reasonCode, "empc_active");
            assert.ok(dec.desiredTargetC >= 21.0, `empc_active operative boost target too low: ${dec.desiredTargetC}`);
          }
        } finally {
          cleanup();
        }
      }

      // Scenario 12: steady_hold + 60s EMS-ESP keep-alive re-send (gap=+0.25C holds active steady-state CH)
      {
        const { engine, boilerWrites, cleanup } = createEngineForMatrix({ strategy, roomTempC: 20.75 });
        try {
          engine.updateConfig({
            schedules: { weekday: [{ start: "00:00", targetC: 21.0, label: "AllDay" }], weekend: [{ start: "00:00", targetC: 21.0, label: "AllDay" }] },
          });
          await engine.evaluateAndApply("steady_1");
          const countAfterFirst = boilerWrites.length;
          assert.ok(countAfterFirst >= 1, `${strategy}/steady_hold: initial flow write missing`);
          assert.ok(boilerWrites.at(-1) >= 38 && boilerWrites.at(-1) <= 65);

          // Simulate 65 seconds elapsed with identical setpoint -> keep-alive MUST re-send selflowtemp
          engine._lastAutoFlowCommandAt = Date.now() - 65 * 1000;
          await engine.evaluateAndApply("steady_keepalive");
          assert.equal(
            boilerWrites.length,
            countAfterFirst + 1,
            `${strategy}/steady_hold: 60s EMS-ESP keep-alive did not fire`
          );
        } finally {
          cleanup();
        }
      }
    });
  }
});

// ============================================================================
// Suite D: Real Vendor Fixture Contract Tests (EMS-ESP + Glowmarkt DCC)
// ============================================================================
describe("Layer 2D: Real Vendor Fixture Contract Tests", () => {
  it("parses Worcester Bosch Greenstar 4000 EMS-ESP v3.7 payloads accurately into DB & EKF net heating power", () => {
    const { db, cleanup } = makeTempDb("uh-ems-");
    try {
      const cfg = {
        bridges: { boilerBus: { enabled: true, protocol: "ems_esp" } },
        flatProfile: { boilerFlowTempC: 55 },
        energy: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25" } },
      };
      const svc = new BoilerBusService({ getConfig: () => cfg, db });
      const t0 = Date.UTC(2026, 0, 15, 18, 0, 0);

      // 1. Active modulating CH: curburnpow=28 MUST win over burngas2=0
      const ch = svc._ingest(EMS_FIXTURES.chModulating, t0);
      assert.equal(ch.modulationPct, 28);
      assert.equal(ch.burnerOn, true);
      assert.equal(ch.heatingActive, true);
      assert.equal(ch.dhwActive, false);
      assert.equal(ch.faultCode, null);

      const chNetKw = estimateNetHeatingPowerKw(
        { mode: "heat", indoor_c: 19.5, target_c: 21.0, heating_inferred: 1 },
        { flatProfile: cfg.flatProfile, energyCfg: cfg.energy, boilerTelemetry: ch }
      );
      assert.ok(chNetKw > 2.5 && chNetKw < 9.0, `Expected modulating CH net power in (2.5, 9.0) kW, got ${chNetKw}`);

      // 2. DHW shower burst: heatingActive=false, dhwActive=true -> EKF space heat power MUST be exact 0
      const dhw = svc._ingest(EMS_FIXTURES.dhwShower, t0 + 10000);
      assert.equal(dhw.heatingActive, false);
      assert.equal(dhw.dhwActive, true);
      assert.equal(dhw.modulationPct, 68);
      const dhwNetKw = estimateNetHeatingPowerKw(
        { mode: "heat", indoor_c: 20.0, target_c: 21.0, heating_inferred: 1 },
        { flatProfile: cfg.flatProfile, energyCfg: cfg.energy, boilerTelemetry: dhw }
      );
      assert.equal(dhwNetKw, 0, "DHW shower MUST inject 0 kW into 2R2C space-heating EKF");

      // 3. DHW comfort pre-heat trickle: heatingActive=false, wwactive=on -> exact 0 kW space heat
      const trickle = svc._ingest(EMS_FIXTURES.dhwComfortTrickle, t0 + 20000);
      assert.equal(trickle.heatingActive, false);
      assert.equal(trickle.dhwActive, true);
      assert.equal(
        estimateNetHeatingPowerKw(
          { mode: "heat", indoor_c: 20.0, target_c: 21.0, heating_inferred: 1 },
          { flatProfile: cfg.flatProfile, energyCfg: cfg.energy, boilerTelemetry: trickle }
        ),
        0
      );

      // 4. Ignition fault EA: persists immediately despite <30s throttle because stateKey transitions
      const fault = svc._ingest(EMS_FIXTURES.boilerFault, t0 + 25000);
      assert.equal(fault.faultCode, "EA");
      assert.equal(fault.burnerOn, false);
      assert.equal(fault.pressureBar, 0.4);

      const rows = db.getBoilerTelemetrySince(t0 - 1000);
      assert.equal(rows.length, 3, "Expected 3 persisted state transitions (CH, DHW, Fault)");
      assert.equal(rows[0].heating_active, 1);
      assert.equal(rows[0].dhw_active, 0);
      assert.equal(rows[1].heating_active, 0);
      assert.equal(rows[1].dhw_active, 1);
      assert.equal(rows[2].fault_code, "EA");
    } finally {
      cleanup();
    }
  });

  it("handles Bright/Glowmarkt stale /first-time, pre-enrolment zeros, holiday zeros, 17-slot DCC hole & FDD parity", () => {
    const { db, cleanup } = makeTempDb("uh-dcc-");
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const now = Date.now();
      const alignedNow = Math.floor(now / SLOT_MS) * SLOT_MS;
      // Anchor end of fixture 2 hours ago so everything sits inside the rolling 7-day window
      const totalReal = DCC_FIXTURE.totalRealSlotsAfterEnrolment;
      const firstRealTs = alignedNow - (totalReal + 4) * SLOT_MS;
      const staleFirstPubTs = firstRealTs + DCC_FIXTURE.staleFirstTimeOffsetDays * 86400 * 1000;
      const lastRealTs = firstRealTs + (totalReal - 1) * SLOT_MS;

      // 1. Insert 48 pre-enrolment zero slots before firstRealTs
      const gasItems = [];
      const elecItems = [];
      for (let i = DCC_FIXTURE.preEnrolmentZeroSlots; i >= 1; i--) {
        const ts = firstRealTs - i * SLOT_MS;
        gasItems.push({ ts, kwh: 0 });
        elecItems.push({ ts, kwh: 0 });
      }

      // 2. Insert post-enrolment slots with holiday zeros, 17-slot DCC hole, and shower burst
      const holidaySet = new Set(DCC_FIXTURE.holidayZeroSlotIndices);
      for (let i = 0; i < totalReal; i++) {
        const ts = firstRealTs + i * SLOT_MS;
        if (i >= DCC_FIXTURE.gapStartSlotIndex && i < DCC_FIXTURE.gapStartSlotIndex + DCC_FIXTURE.gapLengthSlots) {
          continue; // Missing 17-slot DCC hole
        }
        let gasKwh = DCC_FIXTURE.baseGasKwhPerActiveSlot;
        let elecKwh = DCC_FIXTURE.baseElecKwhPerSlot;
        if (holidaySet.has(i)) {
          gasKwh = 0;
        } else if (i === DCC_FIXTURE.showerBurstSlotIndex) {
          gasKwh = DCC_FIXTURE.showerBurstGasKwh;
          elecKwh = DCC_FIXTURE.showerBurstElecKwh;
        }
        gasItems.push({ ts, kwh: gasKwh });
        elecItems.push({ ts, kwh: elecKwh });
      }
      db.upsertMeterReadings("gas", gasItems, "glowmarkt");
      db.upsertMeterReadings("electricity", elecItems, "glowmarkt");

      // 3. Insert thermostat readings starting AFTER preInstallRealSlots (simulating app installed mid-week)
      const thStartSlot = DCC_FIXTURE.preInstallRealSlots;
      for (let i = thStartSlot; i < totalReal; i++) {
        const slotTs = firstRealTs + i * SLOT_MS;
        const isIdle = holidaySet.has(i) || i === DCC_FIXTURE.showerBurstSlotIndex;
        for (let m = 0; m < 30; m += 5) {
          db.insertReading({
            ts: slotTs + m * 60 * 1000,
            node_id: 1,
            indoor_c: isIdle ? 21.0 : 19.6,
            target_c: isIdle ? 17.5 : 21.0,
            humidity_pct: 52,
            mode: "heat",
            heating_inferred: isIdle ? 0 : 1,
            outdoor_c: 5.0,
            wind_kmh: 10,
            presence_home: 1,
            reason: "schedule",
          });
        }
      }

      const smCfg = {
        enabled: true,
        gasResourceId: "res-gas",
        elecResourceId: "res-elec",
        gasFirstPublishedTs: staleFirstPubTs,
        gasLastPublishedTs: lastRealTs,
        elecFirstPublishedTs: staleFirstPubTs,
        elecLastPublishedTs: lastRealTs,
      };

      // Check A: resolveFuelWatermarkBounds + filterPublishedMeterRows strips ALL 48 pre-enrolment zeros
      // while PRESERVING genuine post-enrolment holiday 0.0 kWh slots
      const gasBounds = resolveFuelWatermarkBounds(db, smCfg, "gas");
      assert.equal(gasBounds.firstPub, firstRealTs, "firstPub must clamp stale /first-time to first non-zero DB slot");
      const rawGas = db.getMeterReadingsSince("gas", staleFirstPubTs);
      const filteredGas = filterPublishedMeterRows(rawGas, gasBounds);
      assert.equal(filteredGas.length, totalReal - DCC_FIXTURE.gapLengthSlots);
      for (const hIdx of DCC_FIXTURE.holidayZeroSlotIndices) {
        const hRow = filteredGas.find((r) => r.ts === firstRealTs + hIdx * SLOT_MS);
        assert.ok(hRow && hRow.kwh === 0, `Genuine post-enrolment holiday zero at slot ${hIdx} must be preserved`);
      }

      // Check B: computeRoutineLookbackDays detects the 17-slot internal DCC hole and widens lookback
      const lookbackDays = computeRoutineLookbackDays({
        db,
        sm: smCfg,
        gasId: "res-gas",
        elecId: "res-elec",
        alignedEndMs: alignedNow,
      });
      assert.ok(lookbackDays >= 3 && lookbackDays <= 7, `Unexpected lookbackDays=${lookbackDays}`);

      // Check C: SmartMeterService reconciliation detects exact missingMeterSlots=17 and excludes pre-install slots
      const matter = new MockMatter([{ nodeId: 1, temperatureC: 20.5, targetC: 21.0, humidityPct: 50, mode: "heat" }]);
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 5.0, windKmh: 10 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.updateConfig({
        smartMeter: smCfg,
        flatProfile: { boilerFlowTempC: 55, hasGasHobOrOven: false },
        energy: { heatingSource: "gas_boiler", boiler: { model: "worcester_greenstar_4000_25" } },
      });

      const smSvc = new SmartMeterService({
        getConfig: () => engine.getConfig(),
        saveConfig: (p) => engine.updateConfig(p),
        db,
        energyService: engine.energy,
      });
      const sm7d = smSvc.getMeteredSummary({ sinceMs: now - 7 * 86400 * 1000, hours: 168, nodeId: 1 });
      assert.ok(sm7d.reconciliation, "Expected reconciliation object");
      assert.equal(
        sm7d.reconciliation.missingMeterSlots,
        DCC_FIXTURE.gapLengthSlots,
        `Expected exact ${DCC_FIXTURE.gapLengthSlots} missing DCC slots`
      );

      // Check D: FDD 7-day disaggregation aligns to thermostat start -> exact gas parity with smartMeter7d!
      const fdd = engine.evaluateFddDiagnostics(now, { force: true, notifyAcute: false });
      assert.ok(fdd.disaggregation, "Expected FDD disaggregation");
      assert.ok(
        Math.abs(fdd.disaggregation.totalGasKwh - sm7d.reconciliation.meteredGasKwh) < 0.05,
        `FDD totalGasKwh (${fdd.disaggregation.totalGasKwh}) diverged from smartMeter7d (${sm7d.reconciliation.meteredGasKwh})`
      );
      assert.ok(
        fdd.disaggregation.dhwKwh >= DCC_FIXTURE.showerBurstGasKwh - 0.1,
        `Idle shower burst (${DCC_FIXTURE.showerBurstGasKwh} kWh) should be attributed to DHW (got ${fdd.disaggregation.dhwKwh} kWh)`
      );
    } finally {
      cleanup();
    }
  });

  it("eMPC box-constrained maxU=0 and noPreheat strict-hold preserve exact finite-difference gradients and obey timed Off/Eco physics", () => {
    const now = Date.UTC(2026, 0, 15, 9, 0, 0);
    const ekfState = {
      tAir: 19.5,
      tEnv: 18.2,
      ts: now,
      P: [[0.08, 0.02], [0.02, 0.6]],
      lastInnovationZ: 0.1,
      params: { rIe: 1.5, rEa: 6.2, cI: 2.3, cE: 3.1, aSol: 1.2, kWind: 0.025, qIntKw: 0.22 },
    };

    // 1. Timed Off for 3h (12 steps with targetC=8, maxU=0) -> resume Auto 21C for remaining 9h
    const timedOffSteps = Array.from({ length: 48 }, (_, k) => ({
      ts: now + k * 15 * 60000,
      targetC: k < 12 ? 8.0 : 21.0,
      maxU: k < 12 ? 0 : 1,
      noPreheat: false,
      outdoorC: 4.0,
      windKmh: 12,
      solarWm2: 0,
      unitRatePence: 6.24,
      gridGco2: 0,
    }));
    const offPlan = solveRecedingHorizonEmpc({ ekfState, horizonSteps: timedOffSteps, preset: "balanced", frostMinC: 8.0 });
    assert.equal(offPlan.ok, true);
    assert.equal(offPlan.desiredMode, "off");
    assert.equal(offPlan.u0, 0);
    // First 6 sampled 30-min points (k=0,2,4,6,8,10 -> 0..3h) must have strictly zero burner duty u === 0
    for (let i = 0; i < 6; i++) {
      assert.equal(offPlan.trajectory[i].u, 0, `Timed Off slot ${i} must have u===0 (got ${offPlan.trajectory[i].u})`);
    }
    // Recovery heating must kick in once timed Off ends (slot 6+ corresponds to k>=12)
    assert.ok(offPlan.trajectory[6].u > 0.3, `Expected active recovery heating right after Off expiry, got u=${offPlan.trajectory[6].u}`);

    // 2. Timed Eco (18.5C) for 3h (12 steps with noPreheat=true) -> resume Auto 21C:
    //    must NOT pre-heat above 18.5C during the Eco window, and must preserve exact finite-difference adjoint gradient!
    const timedEcoSteps = Array.from({ length: 48 }, (_, k) => ({
      ts: now + k * 15 * 60000,
      targetC: k < 12 ? 18.5 : 21.0,
      maxU: 1,
      noPreheat: k < 12,
      outdoorC: 4.0,
      windKmh: 10,
      solarWm2: 0,
      unitRatePence: 6.24,
      gridGco2: 0,
    }));
    const ecoEkf = { ...ekfState, tAir: 18.5, tEnv: 17.8 };
    const ecoPlan = solveRecedingHorizonEmpc({ ekfState: ecoEkf, horizonSteps: timedEcoSteps, preset: "balanced", frostMinC: 8.0 });
    assert.equal(ecoPlan.ok, true);
    // During Eco (slots 0..5, i.e. 0..3h), air temp must remain anchored near 18.5C (never pre-heating to 20-21C)
    for (let i = 0; i < 6; i++) {
      assert.ok(
        ecoPlan.trajectory[i].tAirC <= 19.0,
        `Timed Eco slot ${i} illegally pre-heated to ${ecoPlan.trajectory[i].tAirC}°C before expiry`
      );
    }
    // After expiry (by hour 5, slot 10), room must recover cleanly toward 21C
    assert.ok(ecoPlan.trajectory[10].tAirC >= 20.5, `Expected recovery toward 21C after Eco expiry, got ${ecoPlan.trajectory[10].tAirC}°C`);

    // 3. Exact finite-difference adjoint gradient verification with noPreheat=true & interior u
    const testU = Array.from({ length: 48 }, (_, k) => (k < 12 ? 0.35 : 0.6));
    const evalBase = evaluateEmpcObjectiveAndGradient({ ekfState: ecoEkf, horizonSteps: timedEcoSteps, u: testU, preset: "balanced" });
    const eps = 1e-6;
    let maxGradErr = 0;
    for (const idx of [0, 5, 11, 12, 20]) {
      const uPlus = [...testU];
      const uMinus = [...testU];
      uPlus[idx] += eps;
      uMinus[idx] -= eps;
      const fPlus = evaluateEmpcObjectiveAndGradient({ ekfState: ecoEkf, horizonSteps: timedEcoSteps, u: uPlus, preset: "balanced" }).totalObj;
      const fMinus = evaluateEmpcObjectiveAndGradient({ ekfState: ecoEkf, horizonSteps: timedEcoSteps, u: uMinus, preset: "balanced" }).totalObj;
      const fd = (fPlus - fMinus) / (2 * eps);
      maxGradErr = Math.max(maxGradErr, Math.abs(fd - evalBase.grad[idx]));
    }
    assert.ok(maxGradErr < 1e-4, `Adjoint gradient mismatch under noPreheat=true: maxErr=${maxGradErr}`);
  });

  it("enforces Priority 0 frost_guard floor across minOffMinutes dwell guard and primary open_window multi-room relay (UH-AUD-01)", async () => {
    const { db, cleanup } = makeTempDb("uh-frost01-");
    try {
      const nodes = new Map([
        [1, { nodeId: 1, connected: true, available: true, temperatureC: 19.0, targetC: 21.0, humidityPct: 50, mode: "heat" }],
        [2, { nodeId: 2, connected: true, available: true, temperatureC: 6.5, targetC: 17.5, humidityPct: 60, mode: "heat" }],
      ]);
      const matter = Object.assign(new EventEmitter(), {
        connected: true,
        getState: (id = 1) => nodes.get(Number(id)),
        getAllNodes: () => [...nodes.values()],
        getAllSensors: () => [],
        async setSystemMode(m, { nodeId = 1 } = {}) { nodes.get(Number(nodeId)).mode = m; return { ok: true }; },
        async setTargetTemperature(t, { nodeId = 1 } = {}) { nodes.get(Number(nodeId)).targetC = t; return { ok: true }; },
      });
      const weather = Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: -4.0, windKmh: 15 } }), refresh() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      engine.updateConfig({
        mode: { activeMode: "auto" },
        temperatures: { frostMinC: 8.0, dayC: 21.0 },
        control: { minOnMinutes: 6, minOffMinutes: 15 },
        multiRoom: { masterBoilerRelayMode: "aggregated" },
        rooms: { 1: { name: "Living", offsetC: 0 }, 2: { name: "Nursery", offsetC: 0 } },
      });

      // Case 1: Secondary room at 6.5°C (frostGuardFloorActive under schedule) MUST override primary open_window relay suppression
      const now = Date.now();
      engine.getRoomOverrides(1).openWindow = { detectedAt: now - 60000, expiresAt: now + 900000, dropC: 1.1, minTempSeenC: 19.0 };
      await engine.evaluateAndApply("open_window_detected");
      assert.equal(engine.frostGuardActive.get(2), true);
      assert.equal(nodes.get(1).mode, "heat", "Primary master relay must turn ON for freezing secondary room even during primary open_window");
      assert.ok(nodes.get(1).targetC >= 20.0, `Expected primary relay target >= 20.0°C, got ${nodes.get(1).targetC}°C`);

      // Case 2: Primary room drops to 7.2°C right after an off-period within minOffMinutes -> must NEVER be held off by dwell guard
      nodes.get(2).temperatureC = 18.5; // Clear secondary frost demand
      await engine.evaluateAndApply("open_window_detected"); // Primary now OFF under open_window
      assert.equal(nodes.get(1).mode, "off");

      engine.getRoomOverrides(1).openWindow.expiresAt = Date.now() - 1000;
      nodes.get(1).temperatureC = 7.2;
      const dec = await engine.evaluateAndApply("tick");
      assert.equal(dec.details.frostGuardFloorActive, true);
      assert.notEqual(dec.details.dwellGuardActive, true, "Actuator dwell guard must never hold a freezing room OFF");
      assert.equal(dec.desiredMode, "heat");
      assert.equal(nodes.get(1).mode, "heat");
      assert.ok(nodes.get(1).targetC >= 8.5);

      // Case 3: Secondary room at 6.5°C MUST bypass primary minOffMinutes dwell hold (even when primary target >= minRelayTarget or primary temp is null)
      nodes.get(1).temperatureC = 20.0;
      nodes.get(2).temperatureC = 18.5;
      engine.frostGuardActive.clear();
      engine.getRoomOverrides(1).openWindow = { detectedAt: Date.now() - 30000, expiresAt: Date.now() + 900000, dropC: 1.1, minTempSeenC: 20.0 };
      await engine.evaluateAndApply("open_window_detected");
      assert.equal(nodes.get(1).mode, "off");

      engine.getRoomOverrides(1).openWindow.expiresAt = Date.now() - 1000;
      nodes.get(2).temperatureC = 6.5; // Secondary freezes while primary (20.0°C -> 21.0°C schedule) is inside minOffMinutes!
      const decSecDwell = await engine.evaluateAndApply("tick");
      assert.notEqual(decSecDwell.details.dwellGuardActive, true, "Secondary frost_guard must bypass primary minOffMinutes dwell hold");
      assert.equal(decSecDwell.desiredMode, "heat");
      assert.equal(nodes.get(1).mode, "heat");

      // Also rescues freezing secondary room when primary thermistor has 0x8000 fault (temperatureC === null)
      nodes.get(1).temperatureC = null;
      nodes.get(1).mode = "off";
      const decNullPrimary = await engine.evaluateAndApply("tick");
      assert.equal(decNullPrimary.desiredMode, "heat");
      assert.equal(nodes.get(1).mode, "heat");
    } finally {
      cleanup();
    }
  });

  it("drives weather-compensated boilerBus flow + 60s keep-alives when Follow-Me elevates empc_active demand (UH-AUD-12)", async () => {
    const { db, cleanup } = makeTempDb("uh-fm-empc12-");
    try {
      const now = Date.now();
      const primary = { nodeId: 1, connected: true, available: true, temperatureC: 21.5, targetC: 21.0, humidityPct: 50, mode: "heat", lastReportAt: now, lastTempReportAt: now };
      const bedroom = { nodeId: 2, connected: true, available: true, temperatureC: 19.0, humidityPct: 52, lastReportAt: now, lastTempReportAt: now };
      const matter = Object.assign(new EventEmitter(), {
        connected: true,
        getState: () => primary,
        getAllNodes: () => [primary],
        getAllSensors: () => [primary, bedroom],
        async setSystemMode(m) { primary.mode = m; return { ok: true }; },
        async setTargetTemperature(t) { primary.targetC = t; return { ok: true }; },
      });
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 2.0, windKmh: 10 }, upcoming: [] }), refresh() {} }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      const writes = [];
      engine.updateConfig({
        location: { timezone: "UTC" },
        control: { strategy: "empc_active", empcPreset: "balanced", minOnMinutes: 0, minOffMinutes: 0 },
        sensorControl: { mode: "schedule", nightStart: "00:00", nightEnd: "23:59", nightSensorIds: [2], daySensorIds: [2] },
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          weekend: [{ start: "00:00", targetC: 21.0, label: "Day" }],
        },
        bridges: { boilerBus: { enabled: true, autoModulateFlow: true, transport: "http", baseUrl: "http://192.168.1.40", minFlowC: 38, maxFlowC: 65 } },
      });
      engine.boilerBus.fetchImpl = async (_u, opts) => {
        if (opts?.method === "POST") writes.push(JSON.parse(opts.body).value);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };
      engine.boilerBus._ingest({ curflowtemp: 48, rettemp: 38, curburnpow: 30, burngas: "on", heatingactive: "on" }, now);
      Object.assign(engine.ensureEkfState(1), { ts: now, lastObsTs: now, tAir: 21.5, tEnv: 19.5, lastInnovationZ: 0.1 });

      const dec = await engine.evaluateAndApply("tick");
      assert.equal(dec.reasonCode, "empc_active");
      assert.equal(engine.lastEmpcPlan.u0, 0, "Primary-twin eMPC alone has u0=0 because primary air 21.5°C > 21.0°C");
      assert.equal(dec.desiredTargetC, 23.5, "Follow-Me must elevate desiredTargetC for cold 19.0°C bedroom");
      assert.ok(writes.length >= 1 && writes.at(-1) > 42, `BoilerBus must command weather-comp flow > 42°C (not starved 38°C), got ${writes.at(-1)}°C`);
      assert.equal(engine.getBridgesStatus().boilerBus.recommendedFlow.flowTempC, writes.at(-1), "API recommendedFlow must match commanded flow");

      // Verify 60s Worcester selflowtemp keep-alive fires during Follow-Me demand even when u0 === 0
      const prevCount = writes.length;
      engine._lastAutoFlowCommandAt = Date.now() - 65000;
      await engine.evaluateAndApply("keepalive_tick");
      assert.equal(writes.length, prevCount + 1, "60s selflowtemp keep-alive must fire during Follow-Me empc_active demand");

      // Follow-Me steady-state TPI hold (0.15 <= gap < 0.4, e.g. +0.3°C gap while u0=0) must hold maintenance flow (>38°C) + keep-alive
      primary.temperatureC = 21.2;
      bedroom.temperatureC = 20.7;
      Object.assign(engine.ensureEkfState(1), { ts: now, lastObsTs: now, tAir: 21.2, tEnv: 20.0, lastInnovationZ: 0.1 });
      engine._invalidateEmpcPlanCache();
      const decHold = await engine.evaluateAndApply("fm_steady_hold");
      assert.equal(decHold.reasonCode, "empc_active");
      assert.equal(decHold.desiredTargetC, 21.5);
      assert.ok(writes.at(-1) > 40, `Follow-Me +0.3°C TPI hold must keep condensing flow > 40°C (not 38°C), got ${writes.at(-1)}°C`);

      // Single-zone cold-wall operativeBoost (+0.5°C, no Follow-Me) must preserve low-duty empcKw & match energy.learned.htcWPerK in status
      engine.updateConfig({
        sensorControl: { mode: "primary", daySensorIds: [], nightSensorIds: [] },
        comfort: { operativeBoostEnabled: true, operativeBoostMaxC: 0.5 },
        control: { strategy: "empc_active", empcPreset: "eco", minOnMinutes: 0, minOffMinutes: 0 },
        energy: { learned: { htcWPerK: 210, ekfHtcWPerK: null }, boiler: { calibratedHtcWPerK: null } },
      });
      await engine.evalChain;
      primary.temperatureC = 20.6;
      Object.assign(engine.ensureEkfState(1), { ts: Date.now(), lastObsTs: Date.now(), tAir: 20.6, tEnv: 14.0, lastInnovationZ: 0.1 });
      engine._invalidateEmpcPlanCache();
      const decOp = await engine.evaluateAndApply("op_boost_only");
      const busOp = engine._resolveBoilerBusDemand(decOp, 20.6, 2.0, 210);
      assert.ok(engine.lastEmpcPlan.u0 > 0.05 && engine.lastEmpcPlan.u0 < 0.5);
      assert.equal(busOp.demandRatio, engine.lastEmpcPlan.u0, "Single-zone operativeBoost must not override low-duty empcU0 with 100% Follow-Me ramp");
      assert.equal(engine.getBridgesStatus().boilerBus.recommendedFlow.flowTempC, writes.at(-1), "learned.htcWPerK flow must match between command & status");
    } finally {
      cleanup();
    }
  });

  it("quantizes moderate-duty Agile pre-charging above flat schedule target and floors u0 >= 0.08 maintenance >= curAir (UH-AUD-13)", () => {
    const now = Date.UTC(2026, 0, 15, 14, 30, 0);
    // 1. Moderate-duty (0.25 <= u0 < 0.65) Agile pre-charging ahead of 16:00-19:00 48p/kWh peak
    const agileSteps = Array.from({ length: 48 }, (_, k) => {
      const ts = now + k * 900000;
      const hr = new Date(ts + 900000).getUTCHours() + new Date(ts + 900000).getUTCMinutes() / 60;
      const pk = hr > 16 && hr <= 19;
      return {
        ts,
        targetC: hr >= 8 && hr < 23 ? 21.0 : 17.5,
        outdoorC: 7.0,
        windKmh: 8,
        solarWm2: 0,
        unitRatePence: pk ? 48 : 6,
        gridGco2: pk ? 300 : 50,
      };
    });
    const pAgile = solveRecedingHorizonEmpc({
      ekfState: { tAir: 21.0, tEnv: 19.8, ts: now, lastObsTs: now, lastInnovationZ: 0.1, params: { rIe: 2, rEa: 6, cI: 0.6, cE: 2.8, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 } },
      horizonSteps: agileSteps,
      preset: "eco",
      carbonWeight: 0.3,
      flatProfile: { boilerFlowTempC: 45 },
      energyCfg: { heatingSource: "heat_pump", boiler: { controlType: "modulating", maxChKw: 8 }, boilerOutputKw: 5.5 },
    });
    assert.equal(pAgile.ok, true);
    assert.ok(pAgile.u0 >= 0.25, `Expected active pre-charge u0 >= 0.25, got ${pAgile.u0}`);
    assert.ok(
      pAgile.desiredTargetC >= 21.5 && pAgile.desiredTargetC <= 22.5,
      `Agile pre-charge at curAir=21.0°C must step desiredTargetC >= 21.5°C within tMax, got ${pAgile.desiredTargetC}°C`
    );

    // 2. Low-duty maintenance (u0 >= 0.08) at 0°C outdoor under eco preset must NEVER quantize below curAir (20.60°C)
    const coldSteps = Array.from({ length: 48 }, (_, k) => ({
      ts: now + k * 900000,
      targetC: 21.0,
      outdoorC: 0.0,
      windKmh: 15,
      solarWm2: 0,
      unitRatePence: 6.24,
      gridGco2: 180,
    }));
    const pMaint = solveRecedingHorizonEmpc({
      ekfState: { tAir: 20.60, tEnv: 19.1, ts: now, lastObsTs: now, lastInnovationZ: 0.1, params: { rIe: 2, rEa: 5.5, cI: 0.55, cE: 2.5, aSol: 1.2, kWind: 0.14, qIntKw: 0.21 } },
      horizonSteps: coldSteps,
      preset: "eco",
      flatProfile: { boilerFlowTempC: 55 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi" } },
    });
    assert.equal(pMaint.ok, true);
    assert.ok(pMaint.u0 >= 0.08, `Expected maintenance duty u0 >= 0.08, got ${pMaint.u0}`);
    assert.ok(pMaint.desiredTargetC >= 20.60, `u0=${pMaint.u0} >= 0.08 must never quantize desiredTargetC (${pMaint.desiredTargetC}°C) below curAir=20.60°C`);
  });

  it("harvests negative Octopus Agile plunge pricing within tMax without ratcheting and syncs GraphQL gasTariffCode (UH-AUD-34)", async () => {
    const now = Date.UTC(2026, 0, 15, 1, 0, 0);
    const ekf = createEkfState({ tAirC: 20.0, outdoorC: 4.0, ts: now });
    const mkSteps = (rateP) => Array.from({ length: 48 }, (_, k) => ({
      ts: now + k * 900000,
      outdoorC: 4.0,
      solarWm2: 0,
      targetC: 20.0,
      unitRatePence: k < 12 ? rateP : 28.0,
      gridGco2: 100,
    }));
    const hpCfg = { heatingSource: "heat_pump", unitRatePence: 24.5, boilerOutputKw: 6.0, boiler: { controlType: "modulating", maxChKw: 8 } };
    const pNeg12 = solveRecedingHorizonEmpc({ ekfState: ekf, horizonSteps: mkSteps(-12.0), preset: "balanced", energyCfg: hpCfg, flatProfile: { boilerFlowTempC: 45 } });
    const pPos05 = solveRecedingHorizonEmpc({ ekfState: ekf, horizonSteps: mkSteps(0.5), preset: "balanced", energyCfg: hpCfg, flatProfile: { boilerFlowTempC: 45 } });
    assert.equal(pNeg12.ok, true);
    assert.ok(
      pNeg12.projectedCostPence < pPos05.projectedCostPence - 15,
      `Negative -12p/kWh Agile plunge cost (${pNeg12.projectedCostPence}p) must be well below +0.5p cost (${pPos05.projectedCostPence}p)`
    );

    // Closed-loop 16-tick (4h) receding-horizon -30p/kWh plunge must strictly enforce tMax = 20.0 + 1.0 = 21.0°C (no ratchet!)
    let clEkf = createEkfState({ tAirC: 20.0, outdoorC: 4.0, ts: now });
    let maxAirSeen = 20.0;
    for (let tick = 0; tick < 16; tick++) {
      const tNow = now + tick * 900000;
      const hSteps = Array.from({ length: 32 }, (_, k) => ({
        ts: tNow + k * 900000,
        outdoorC: 4.0,
        solarWm2: 0,
        targetC: 20.0,
        unitRatePence: tick + k < 16 ? -30.0 : 28.0,
        gridGco2: 80,
      }));
      const pl = solveRecedingHorizonEmpc({
        ekfState: { ...clEkf, ts: tNow, lastObsTs: tNow },
        horizonSteps: hSteps,
        preset: "balanced",
        energyCfg: hpCfg,
        flatProfile: { boilerFlowTempC: 45 },
      });
      const { phi, g } = discretize2R2CExact(clEkf.params, { dtHours: 0.25, outdoorC: 4.0, pHeatNetKw: pl.u0 * pl.pMaxNetKw, windMult: 1.0 });
      clEkf = {
        ...clEkf,
        ts: tNow + 900000,
        lastObsTs: tNow + 900000,
        tAir: phi[0][0] * clEkf.tAir + phi[0][1] * clEkf.tEnv + g[0],
        tEnv: phi[1][0] * clEkf.tAir + phi[1][1] * clEkf.tEnv + g[1],
      };
      maxAirSeen = Math.max(maxAirSeen, clEkf.tAir);
    }
    assert.ok(maxAirSeen >= 20.7 && maxAirSeen <= 21.15, `Closed-loop plunge must pre-charge near 21.0°C tMax without ratcheting, got ${maxAirSeen.toFixed(2)}°C`);

    // Analytical adjoint gradient must match central finite differences under negative Agile rates
    const uCand = Array.from({ length: 24 }, (_, k) => 0.15 + 0.55 * ((k % 5) / 5));
    const plunge24 = mkSteps(-28.0).slice(0, 24);
    const evBase = evaluateEmpcObjectiveAndGradient({ ekfState: ekf, horizonSteps: plunge24, u: uCand, preset: "balanced", energyCfg: hpCfg, flatProfile: { boilerFlowTempC: 45 } });
    let maxFdErr = 0;
    for (let k = 0; k < 24; k++) {
      const eps = 1e-5;
      const up = [...uCand]; up[k] += eps;
      const um = [...uCand]; um[k] -= eps;
      const fp = evaluateEmpcObjectiveAndGradient({ ekfState: ekf, horizonSteps: plunge24, u: up, preset: "balanced", energyCfg: hpCfg, flatProfile: { boilerFlowTempC: 45 } }).totalObj;
      const fm = evaluateEmpcObjectiveAndGradient({ ekfState: ekf, horizonSteps: plunge24, u: um, preset: "balanced", energyCfg: hpCfg, flatProfile: { boilerFlowTempC: 45 } }).totalObj;
      maxFdErr = Math.max(maxFdErr, Math.abs((fp - fm) / (2 * eps) - evBase.grad[k]));
    }
    assert.ok(maxFdErr < 1e-4, `Adjoint FD mismatch under negative Agile plunge rates: ${maxFdErr}`);

    // syncOctopusTariffs persists GraphQL gasTariffCode into energy.octopusProduct & sets tariffMode="octopus" on Tracker gas homes
    const { db, cleanup } = makeTempDb("uh-oct-gas34-");
    try {
      const st = { nodeId: 1, connected: true, available: true, temperatureC: 20.0, targetC: 20.0, mode: "heat" };
      const engine = new HeatingAutomationEngine({
        db,
        matter: Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st], getAllSensors: () => [] }),
        weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 6.0 } }), refresh() {} }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({
        energy: { heatingSource: "gas_boiler", tariffMode: "fixed" },
        bridges: { octopus: { enabled: true, accountNumber: "A-GAS1234", apiKey: "sk_live_demo" } },
      });
      let n = 0;
      engine.localMeter.fetchImpl = async () => ({
        ok: true,
        status: 200,
        json: async () => (++n === 1
          ? { data: { obtainKrakenToken: { token: "jwt_tok" } } }
          : {
              data: {
                account: {
                  electricityAgreements: [{ tariff: { tariffCode: "E-1R-VAR-22-11-01-G" } }],
                  gasAgreements: [{ tariff: { tariffCode: "G-1R-SILVER-24-10-01-G" } }],
                },
              },
            }),
      });
      const syncRes = await engine.syncOctopusTariffs();
      assert.equal(syncRes.ok, true);
      assert.equal(engine.getConfig().energy.octopusProduct, "SILVER-24-10-01");
      assert.equal(engine.getConfig().energy.octopusRegion, "G");
      assert.equal(engine.getConfig().energy.tariffMode, "octopus");
    } finally {
      cleanup();
    }
  });

  it("supports large-home 2R2C PARAM_BOUNDS up to 500 m² / 2000 W/K without 714.3 W/K truncation (UH-AUD-39)", () => {
    for (const wallConstruction of ["insulated", "solid_brick", "uninsulated_concrete"]) {
      for (const targetHtc of [60, 180, 450, 750, 1050, 1500, 1900, 2000]) {
        const areaM2 = Math.min(500, Math.max(30, Math.round(targetHtc / 3.2)));
        const warm = warmStartEkfParams({
          flatProfile: { floorAreaM2: areaM2, wallConstruction },
          energyCfg: { boiler: { calibratedHtcWPerK: targetHtc } },
        });
        const metrics = ekfParamsToPhysicalMetrics(warm);
        assert.ok(
          Math.abs(metrics.htcWPerK - targetHtc) <= 1.0,
          `warmStartEkfParams(${wallConstruction}, ${targetHtc} W/K) truncated to ${metrics.htcWPerK} W/K`
        );
      }
    }
    // Verify 2000 W/K at maxRFrac=0.40 ("insulated" ceiling) stays strictly interior to PARAM_BOUNDS without 1818.2 W/K truncation
    const p2000MaxSplit = sanitizeEkfParams({ rIe: 0.20, rEa: 0.30, cI: 1.5, cE: 5.0 }, { minMassRatio: 1.8, minRFrac: 0.15, maxRFrac: 0.40 });
    assert.equal(ekfParamsToPhysicalMetrics(p2000MaxSplit).htcWPerK, 2000);
    assert.ok(p2000MaxSplit.rEa > 0.28 * Math.exp(0.04), "2000 W/K maxRFrac=0.40 must retain interior Fisher stencil clearance above rEa floor");

    const patch = validateConfigPatch({
      flatProfile: { floorAreaM2: 480 },
      energy: { boiler: { calibratedHtcWPerK: 1850 }, learned: { ekfHtcWPerK: 1850 } },
    });
    assert.equal(patch.energy.boiler.calibratedHtcWPerK, 1850);
    assert.equal(patch.energy.learned.ekfHtcWPerK, 1850);
  });

  it("enforces strict relay-TPI coast-down shutoff margin, prevents post-solve operative boost override/stacking, and preserves deep setbacks", () => {
    const baseTs = Date.UTC(2026, 11, 28, 9, 45, 0);
    const params = { rIe: 1.77, rEa: 5.62, cI: 2.5, cE: 5.5, aSol: 1.68, kWind: 0.085, qIntKw: 0.21 };
    const mkSteps = (targetC, qIntKw = 0.21) => Array.from({ length: 48 }, (_, k) => ({
      ts: baseTs + k * 15 * 60000,
      targetC,
      outdoorC: 10.0,
      windKmh: 14,
      solarWm2: 50,
      unitRatePence: 8.65,
      gridGco2: 0,
      qIntKw,
    }));

    // 1. Exact 28 Dec 09:47 regression sweep: curTarget = 20.5°C (Balanced, relay_tpi), curAir in [20.60..21.50°C]
    // Whenever u0 <= 0.04, desiredTargetC MUST sit at least 0.6°C below curAir and never jump upward to fire TPI!
    for (const curAir of [20.6, 20.74, 20.8, 20.95, 21.1, 21.3, 21.5]) {
      const plan = solveRecedingHorizonEmpc({
        ekfState: { tAir: curAir, tEnv: 18.2, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.05, P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]], params },
        horizonSteps: mkSteps(20.5),
        preset: "balanced",
        carbonWeight: 0,
        flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 },
        energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } },
      });
      assert.equal(plan.ok, true);
      assert.ok(plan.u0 <= 0.04, `Expected u0 <= 0.04 at curAir=${curAir}°C vs 20.5°C target, got ${plan.u0}`);
      assert.ok(
        curAir - plan.desiredTargetC >= 0.55 - 1e-9,
        `relay_tpi coast-down at curAir=${curAir}°C gave desiredTargetC=${plan.desiredTargetC}°C (margin ${(curAir - plan.desiredTargetC).toFixed(2)}°C < 0.55°C)`
      );
      assert.ok(plan.desiredTargetC <= 20.5, `Coast target ${plan.desiredTargetC}°C must never exceed curTarget 20.5°C`);
    }

    // 2. Deep setback preservation: Night 17.5°C & Holiday 14.0°C when curAir = 20.5°C must NOT droop -0.5°C
    for (const setbackC of [17.5, 14.0]) {
      const sbPlan = solveRecedingHorizonEmpc({
        ekfState: { tAir: 20.5, tEnv: 18.0, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.05, P: [[0.04, 0], [0, 0.5]], params },
        horizonSteps: mkSteps(setbackC),
        preset: "balanced",
        carbonWeight: 0,
        flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 },
        energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } },
      });
      assert.equal(sbPlan.ok, true);
      assert.equal(sbPlan.desiredTargetC, setbackC, `Deep setback ${setbackC}°C must stay exact at curAir=20.5°C`);
    }

    // 3. Dynamic per-step qIntKw: exact finite-difference adjoint gradient parity + positive live gain cuts immediate u0
    const stepsLowGain = mkSteps(20.5, 0.18);
    const stepsHighGain = stepsLowGain.map((s, k) => ({
      ...s,
      qIntKw: Number((0.35 + 0.90 * Math.exp(-((k + 0.5) * 0.25) / 2.5)).toFixed(3)),
    }));
    const ekfWarm = { tAir: 20.25, tEnv: 18.0, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.05, P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]], params };
    const uTest = new Float64Array(48).fill(0.25);
    const baseEval = evaluateEmpcObjectiveAndGradient({
      ekfState: ekfWarm,
      horizonSteps: stepsHighGain,
      u: uTest,
      preset: "balanced",
      carbonWeight: 0,
      flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 },
      energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } },
    });
    const eps = 1e-5;
    for (const idx of [0, 5, 20]) {
      const uPlus = Float64Array.from(uTest); uPlus[idx] += eps;
      const uMinus = Float64Array.from(uTest); uMinus[idx] -= eps;
      const jPlus = evaluateEmpcObjectiveAndGradient({ ekfState: ekfWarm, horizonSteps: stepsHighGain, u: uPlus, preset: "balanced", carbonWeight: 0, flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 }, energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } } }).totalObj;
      const jMinus = evaluateEmpcObjectiveAndGradient({ ekfState: ekfWarm, horizonSteps: stepsHighGain, u: uMinus, preset: "balanced", carbonWeight: 0, flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 }, energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } } }).totalObj;
      const fd = (jPlus - jMinus) / (2 * eps);
      assert.ok(Math.abs(baseEval.grad[idx] - fd) <= 1e-3, `Adjoint grad mismatch at k=${idx} with dynamic qIntKw: analytic=${baseEval.grad[idx]}, fd=${fd}`);
    }
    const pLow = solveRecedingHorizonEmpc({ ekfState: ekfWarm, horizonSteps: stepsLowGain, preset: "balanced", carbonWeight: 0, flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 }, energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } } });
    const pHigh = solveRecedingHorizonEmpc({ ekfState: ekfWarm, horizonSteps: stepsHighGain, preset: "balanced", carbonWeight: 0, flatProfile: { boilerFlowTempC: 55, floorAreaM2: 60 }, energyCfg: { heatingSource: "gas_boiler", boiler: { controlType: "relay_tpi" } } });
    assert.ok(pHigh.u0 < pLow.u0, `Higher dynamic internal gain must cut immediate duty u0 (${pHigh.u0} >= ${pLow.u0})`);
    assert.ok(pHigh.projectedCostPence < pLow.projectedCostPence, "Higher internal gains must reduce projected 24h fuel cost");
  });

  it("prevents steady-hold 22.0°C upward jumps, 20.5°C coast cliffs, freezing-day hold overshoot, and half-degree boundary chatter (29 Dec regression)", () => {
    const baseTs = Date.UTC(2026, 11, 29, 9, 15, 0);
    const params = { rIe: 1.77, rEa: 5.62, cI: 2.5, cE: 5.5, aSol: 1.68, kWind: 0.085, qIntKw: 0.21 };
    const flatCfg = { boilerFlowTempC: 55, floorAreaM2: 60 };
    const gasCfg = { heatingSource: "gas_boiler", boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi" } };
    const mkSteps = (targetC, outdoorC = 8.0, qIntKw = 0.22) => Array.from({ length: 48 }, (_, k) => ({
      ts: baseTs + k * 15 * 60000,
      targetC,
      outdoorC,
      windKmh: 15,
      solarWm2: 50,
      unitRatePence: 8.65,
      gridGco2: 0,
      qIntKw,
    }));

    // 1. No positive-feedback jump to 22.0°C when air drifts slightly above curTarget = 21.5°C during steady maintenance
    for (const curAir of [21.51, 21.52, 21.55, 21.60]) {
      const p = solveRecedingHorizonEmpc({
        ekfState: { tAir: curAir, tEnv: 17.65, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.1, P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]], params },
        mState: { temperatureC: curAir, available: true, lastTempReportAt: baseTs },
        horizonSteps: mkSteps(21.5, 7.0, 0.22),
        preset: "balanced",
        carbonWeight: 0,
        flatProfile: flatCfg,
        energyCfg: gasCfg,
        prevU0: 0.20,
        prevTargetC: 21.5,
        prevCoastActive: false,
        prevScheduleTargetC: 21.5,
      });
      assert.equal(p.ok, true);
      assert.ok(p.desiredTargetC <= 21.5, `Steady hold at curAir=${curAir}°C vs 21.5°C target must NEVER jump above 21.5°C, got ${p.desiredTargetC}°C (u0=${p.u0})`);
    }

    // 2. No freezing-day high-duty (u0 >= 0.65) hold overshoot above curTarget = 21.5°C on flat tariff
    const pFreeze = solveRecedingHorizonEmpc({
      ekfState: { tAir: 21.30, tEnv: 15.5, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.1, P: [[0.04, 0], [0, 0.5]], params },
      mState: { temperatureC: 21.30, available: true, lastTempReportAt: baseTs },
      horizonSteps: mkSteps(21.5, -6.0, 0.18),
      preset: "balanced",
      carbonWeight: 0,
      flatProfile: flatCfg,
      energyCfg: gasCfg,
      prevU0: 0.70,
    });
    assert.equal(pFreeze.ok, true);
    assert.ok(pFreeze.u0 >= 0.55, `Expected high freezing-day duty, got u0=${pFreeze.u0}`);
    assert.ok(pFreeze.desiredTargetC <= 21.5, `Freezing-day flat-tariff hold must not overshoot curTarget=21.5°C, got ${pFreeze.desiredTargetC}°C`);

    // 3. Sensor-aligned coast-down at mState=21.65°C (ekf.tAir=21.58°C) stops cleanly at 21.0°C (NOT 20.5°C)
    //    and holds 21.0°C steadily as room cools 21.65 -> 21.55 -> 21.50°C without chasing downward or chattering!
    let prevU0 = 0.02;
    let prevTgt = null;
    let prevCoast = false;
    const coastTrace = [];
    for (const [sensorC, ekfC] of [[21.65, 21.58], [21.61, 21.56], [21.55, 21.52], [21.50, 21.48]]) {
      const pc = solveRecedingHorizonEmpc({
        ekfState: { tAir: ekfC, tEnv: 17.65, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.1, P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]], params },
        mState: { temperatureC: sensorC, available: true, lastTempReportAt: baseTs },
        horizonSteps: mkSteps(21.5, 9.2, 0.55),
        preset: "balanced",
        carbonWeight: 0,
        flatProfile: flatCfg,
        energyCfg: gasCfg,
        prevU0,
        prevTargetC: prevTgt,
        prevCoastActive: prevCoast,
        prevScheduleTargetC: 21.5,
      });
      assert.equal(pc.ok, true);
      coastTrace.push(pc.desiredTargetC);
      prevU0 = pc.u0;
      prevTgt = pc.desiredTargetC;
      prevCoast = pc.coastActive;
    }
    assert.deepEqual(
      coastTrace,
      [21.0, 21.0, 21.0, 21.0],
      `Cooling coast trace (21.65 -> 21.50°C) must hold calmly at 21.0°C without plunging to 20.5°C or chattering, got ${JSON.stringify(coastTrace)}`
    );

    // 4. Midpoint roundHalf hysteresis holds 21.5°C smoothly during Balanced maintenance when u0 sits in (0.04, 0.08),
    //    yet bypasses hysteresis immediately on a Night setback transition (21.5 -> 17.5°C)!
    const pHold = solveRecedingHorizonEmpc({
      ekfState: { tAir: 21.54, tEnv: 17.65, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.1, P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]], params },
      mState: { temperatureC: 21.54, available: true, lastTempReportAt: baseTs },
      horizonSteps: mkSteps(21.5, 9.0, 0.45),
      preset: "balanced",
      carbonWeight: 0,
      flatProfile: flatCfg,
      energyCfg: gasCfg,
      prevU0: 0.12,
      prevTargetC: 21.5,
      prevCoastActive: false,
      prevScheduleTargetC: 21.5,
    });
    assert.equal(pHold.ok, true);
    assert.ok(pHold.u0 > 0.04 && pHold.u0 < 0.18, `Expected gentle maintenance u0, got ${pHold.u0}`);
    assert.equal(pHold.desiredTargetC, 21.5, `Maintenance hysteresis must hold 21.5°C instead of chattering down to 21.0°C, got ${pHold.desiredTargetC}°C`);

    const pSetback = solveRecedingHorizonEmpc({
      ekfState: { tAir: 21.54, tEnv: 17.65, ts: baseTs, lastObsTs: baseTs, lastInnovationZ: 0.1, P: [[0.04, 0, 0], [0, 0.5, 0], [0, 0, 0.09]], params },
      mState: { temperatureC: 21.54, available: true, lastTempReportAt: baseTs },
      horizonSteps: mkSteps(17.5, 7.0, 0.15),
      preset: "balanced",
      carbonWeight: 0,
      flatProfile: flatCfg,
      energyCfg: gasCfg,
      prevU0: 0.12,
      prevTargetC: 21.5,
      prevCoastActive: false,
      prevScheduleTargetC: 21.5,
    });
    assert.equal(pSetback.ok, true);
    assert.equal(pSetback.desiredTargetC, 17.5, "Schedule block drop (21.5 -> 17.5°C) must bypass hysteresis and emit 17.5°C immediately");
  });

  it("applies live wind compensation and continuous thermal-mass glide-slope on boiler-bus flow modulation", async () => {
    // 1. computeOptimalFlowTempC wind monotonicity & backwards-compatible default (windMult=1.0)
    const calmSteady = computeOptimalFlowTempC({
      roomTempC: 20.96,
      outdoorTempC: 3.2,
      demandRatio: 0.35,
      htcWPerK: 135.6,
      radiatorRatedKwAtDt50: 10.22,
      minFlowC: 38,
      maxFlowC: 60,
    });
    const windySteady = computeOptimalFlowTempC({
      roomTempC: 20.96,
      outdoorTempC: 3.2,
      demandRatio: 0.35,
      htcWPerK: 135.6,
      windMult: 1.3,
      radiatorRatedKwAtDt50: 10.22,
      minFlowC: 38,
      maxFlowC: 60,
    });
    assert.equal(calmSteady.windMult, 1.0);
    assert.equal(windySteady.windMult, 1.3);
    assert.ok(windySteady.requiredKw > calmSteady.requiredKw * 1.25, "1.30x wind must scale steady requiredKw by ~1.30x");
    assert.ok(windySteady.flowTempC >= calmSteady.flowTempC + 3, `Windy steady flow (${windySteady.flowTempC}°C) must exceed calm (${calmSteady.flowTempC}°C)`);
    assert.equal(windySteady.condensing, true, "Windy steady cruise must remain condensing");

    // 2. End-to-end engine continuous glide-slope across manual_hold, schedule, mild weather, and heat pump
    const { db, cleanup } = makeTempDb("uh-boiler-wind-ramp-");
    try {
      const now = Date.now();
      const primary = { nodeId: 1, connected: true, available: true, temperatureC: 20.96, targetC: 22.5, humidityPct: 45, mode: "heat", lastReportAt: now, lastTempReportAt: now };
      const matter = Object.assign(new EventEmitter(), {
        connected: true,
        getState: () => primary,
        getAllNodes: () => [primary],
        getAllSensors: () => [primary],
        async setSystemMode(m) { primary.mode = m; return { ok: true }; },
        async setTargetTemperature(t) { primary.targetC = t; return { ok: true }; },
      });
      let weatherData = {
        current: { tempC: 3.2, windKmh: 21.2, windDir: 5, directWm2: 0, tiltedWm2: 0 },
        exposure: { windHeatLossMultiplier: 1.3, currentTiltedWm2: 0 },
        upcoming: [],
      };
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: Object.assign(new EventEmitter(), { getData: () => weatherData, refresh() {} }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({
        flatProfile: { floorAreaM2: 60, boilerFlowTempC: 55, wallConstruction: "uninsulated_concrete", windLossSensitivity: 0.212 },
        energy: {
          heatingSource: "gas_boiler",
          boilerOutputKw: 5.5,
          boiler: { preset: "worcester_greenstar_4000_25", controlType: "relay_tpi", minChKw: 3.0, maxChKw: 24.0 },
          learned: { ekfHtcWPerK: 135.6, windSensitivity: 0.212 },
        },
        bridges: {
          boilerBus: { enabled: true, autoModulateFlow: true, transport: "http", baseUrl: "http://192.168.1.99", minFlowC: 38, maxFlowC: 60 },
        },
      });
      const writes = [];
      engine.boilerBus.fetchImpl = async (_url, opts) => {
        if (opts?.method === "POST") {
          writes.push(JSON.parse(opts.body).value);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ curflowtemp: 48, curburnpow: 17, burngas: "on", heatingactive: "on" }) };
      };
      engine.boilerBus._ingest({ curflowtemp: 48, curburnpow: 17, burngas: "on", heatingactive: "on" }, now);

      // Check monotonicity & smooth transition across 0.39 -> 0.41°C (zero step discontinuity)
      const gaps = [0.0, 0.15, 0.25, 0.39, 0.41, 0.55, 1.0, 1.55, 3.0];
      const holdFlows = [];
      for (const gap of gaps) {
        const dec = {
          desiredMode: "heat",
          desiredTargetC: 20.96 + gap,
          reasonCode: "manual_hold",
          details: { thermal: { thermalCapKwhPerK: 3.0 } },
        };
        const { opt } = engine._computeLiveBoilerBusFlow(dec, { temperatureC: 20.96, mode: "heat" });
        holdFlows.push(opt.flowTempC);
      }
      for (let i = 1; i < holdFlows.length; i++) {
        assert.ok(holdFlows[i] >= holdFlows[i - 1], `Flow must be monotonic in gap: ${JSON.stringify(holdFlows)}`);
      }
      assert.ok(
        Math.abs(holdFlows[4] - holdFlows[3]) <= 2,
        `No step jump allowed across 0.39->0.41°C (got ${holdFlows[3]}°C -> ${holdFlows[4]}°C)`
      );
      assert.ok(holdFlows[7] >= 57 && holdFlows[7] <= 60, `Windy +1.55°C manual_hold must command 57-60°C sprint, got ${holdFlows[7]}°C`);

      // Manual hold sprint > preheat normal ramp > heat_pump gentle ramp
      const decHold = { desiredMode: "heat", desiredTargetC: 22.0, reasonCode: "manual_hold", details: { thermal: { thermalCapKwhPerK: 3.0 } } };
      const decPre = { desiredMode: "heat", desiredTargetC: 22.0, reasonCode: "preheat", details: { thermal: { thermalCapKwhPerK: 3.0 } } };
      const holdDem = engine._resolveBoilerBusDemand(decHold, 20.5, 3.2, 135.6, { windMult: 1.3, thermalCapKwhPerK: 3.0, heatingSource: "gas_boiler" });
      const preDem = engine._resolveBoilerBusDemand(decPre, 20.5, 3.2, 135.6, { windMult: 1.3, thermalCapKwhPerK: 3.0, heatingSource: "gas_boiler" });
      const hpDem = engine._resolveBoilerBusDemand(decHold, 20.5, 3.2, 135.6, { windMult: 1.3, thermalCapKwhPerK: 3.0, heatingSource: "heat_pump" });
      assert.ok(holdDem.requiredKw > preDem.requiredKw + 0.5, "manual_hold sprint must provide more warm-up headroom than preheat");
      assert.ok(holdDem.requiredKw > hpDem.requiredKw + 0.4, "heat_pump must apply gentler COP-protective ramp gain than gas_boiler");

      // Mild calm weather (+1.55°C manual hold at 12°C outside) must NOT stall at 38°C minFlowC
      weatherData = { current: { tempC: 12.0, windKmh: 2 }, exposure: { windHeatLossMultiplier: 1.0 }, upcoming: [] };
      const mildHold = engine._computeLiveBoilerBusFlow(
        { desiredMode: "heat", desiredTargetC: 21.55, reasonCode: "manual_hold", details: { thermal: { thermalCapKwhPerK: 3.0 } } },
        { temperatureC: 20.0, mode: "heat" }
      );
      assert.ok(mildHold.opt.flowTempC >= 46 && mildHold.opt.condensing, `Mild +1.55°C boost must rise cleanly above 38°C (got ${mildHold.opt.flowTempC}°C)`);

      // Live evaluateAndApply() parity with getBridgesStatus() under manual_hold in windy weather
      weatherData = { current: { tempC: 3.2, windKmh: 21.2 }, exposure: { windHeatLossMultiplier: 1.3 }, upcoming: [] };
      primary.temperatureC = 20.96;
      primary.targetC = 22.5;
      engine.manualHold = { targetC: 22.5, mode: "heat", startedAt: now, expiresAt: now + 120 * 60000, source: "Dashboard" };
      const decLive = await engine.evaluateAndApply("manual_hold_wind_test");
      assert.equal(decLive.reasonCode, "manual_hold");
      const apiRec = engine.getBridgesStatus().boilerBus.recommendedFlow;
      assert.equal(writes.at(-1), apiRec.flowTempC, "Commanded boiler flow must match /api/status recommendedFlow exactly");
      assert.equal(apiRec.windMult, 1.3);
      assert.ok(writes.at(-1) >= 57, `Live windy 22.5°C manual_hold must command >= 57°C, got ${writes.at(-1)}°C`);
    } finally {
      cleanup();
    }
  });
});
