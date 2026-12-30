/**
 * Unbound Heat v2.6.0 — Control, Hardware, Integrations, Security, Scale & Ops Test Suite
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";

import { DEFAULT_CONFIG, deepMerge, validateConfigPatch } from "../src/config.mjs";
import { computeOptimalFlowTempC } from "../src/boiler-bus.mjs";
import { solveRecedingHorizonEmpc } from "../src/empc.mjs";
import {
  ThermostatDB,
  encryptBackupPayload,
  decryptBackupPayload,
  createEncryptedNdjsonStream,
  decryptNdjsonStreamBuffer,
} from "../src/db.mjs";
import { HeatingAutomationEngine, computeRcPreheatLeadMinutes } from "../src/automation.mjs";
import {
  parseMatterTemp,
  parseMatterHumidity,
  assertMatterWriteStatusOk,
  detectEndpoints,
  MatterThermostatClient,
} from "../src/matter-client.mjs";
import {
  extractGlowmarktResources,
  parseGlowmarktReadings,
  SmartMeterService,
} from "../src/smart-meter.mjs";
import { parseGbOutcode, computeGridShift } from "../src/grid.mjs";
import {
  encodeDnsQuery,
  parseMdnsPacket,
  unescapeAvahi,
  isWithinSleepLockWindow,
  isMdnsMatchEligible,
  PresenceService,
} from "../src/presence.mjs";
import {
  isBlockedIpAddress,
  pinnedPostRequest,
  NotificationService,
} from "../src/notifications.mjs";
import {
  computeOverheatingAdvisor,
  computeHydraulicBalance,
  computeTariffReplay,
} from "../src/insights.mjs";
import {
  createAppServer,
  isHostAllowed,
  isSameOriginAllowed,
  getLocalDayBoundsMs,
} from "../src/server.mjs";

class MockMatter extends EventEmitter {
  constructor(initialState = {}) {
    super();
    this.connected = true;
    this.nodes = new Map([
      [1, {
        nodeId: 1,
        available: true,
        temperatureC: 19.5,
        humidityPct: 50,
        targetC: 20.0,
        mode: "heat",
        piHeatingDemand: null,
        heatingActive: null,
        lastReportAt: Date.now(),
        ...initialState,
      }],
    ]);
    this.writes = [];
  }
  getState(nodeId = 1) { return this.nodes.get(nodeId) || this.nodes.get(1); }
  getAllNodes() { return [...this.nodes.values()]; }
  getAllSensors() { return [...this.nodes.values()]; }
  getPrimaryNodeId() { return 1; }
  async setTargetTemperature(c, nodeId = 1) {
    const n = this.nodes.get(nodeId);
    if (n) n.targetC = c;
    this.writes.push({ op: "temp", nodeId, value: c });
  }
  async setSystemMode(mode, nodeId = 1) {
    const n = this.nodes.get(nodeId);
    if (n) n.mode = mode;
    this.writes.push({ op: "mode", nodeId, value: mode });
  }
}

class MockWeather extends EventEmitter {
  constructor(data = null) {
    super();
    this.data = data || {
      current: { tempC: 6, humidityPct: 75, windKmh: 10, windDir: 270, directWm2: 0 },
      exposure: { solarGainActive: false, windHeatLossMultiplier: 1.0, effectiveWindKmh: 10 },
      hourly: [],
      fetchedAt: Date.now(),
    };
  }
  getData() { return this.data; }
  async refresh() { return this.data; }
}

class MockPresence extends EventEmitter {
  constructor(isHome = true) {
    super();
    this.isHome = isHome;
    this.status = { isHome, phones: [] };
  }
  getStatus() { return { ...this.status, isHome: this.isHome }; }
  getState() { return this.getStatus(); }
  isAnyoneHome() { return this.isHome; }
  async poll() { return this.getStatus(); }
  setHome(v) { this.isHome = v; this.emit("change", this.getStatus()); }
}

async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

function buildTestMdnsResponse() {
  const encodeName = (name) => {
    const parts = name.split(".").map((label) => {
      const b = Buffer.from(label, "utf8");
      return Buffer.concat([Buffer.from([b.length]), b]);
    });
    return Buffer.concat([...parts, Buffer.from([0])]);
  };
  const rr = (name, type, rdata) => {
    const n = encodeName(name);
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(type, 0);
    meta.writeUInt16BE(1, 2); // IN
    meta.writeUInt32BE(120, 4); // TTL
    meta.writeUInt16BE(rdata.length, 8);
    return Buffer.concat([n, meta, rdata]);
  };

  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(0x8400, 2); // Standard query response
  hdr.writeUInt16BE(4, 6); // 4 answers (PTR, SRV, TXT, A)

  const ptrRdata = encodeName("Rayan-iPhone._airplay._tcp.local");
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(7000, 4); // port
  const srvRdata = Buffer.concat([srvHead, encodeName("rayans-iphone.local")]);
  const txtEntry = Buffer.from("deviceid=AA:BB:CC:DD:EE:FF", "utf8");
  const txtRdata = Buffer.concat([Buffer.from([txtEntry.length]), txtEntry]);
  const aRdata = Buffer.from([192, 168, 1, 42]);

  return Buffer.concat([
    hdr,
    rr("_airplay._tcp.local", 12, ptrRdata),
    rr("Rayan-iPhone._airplay._tcp.local", 33, srvRdata),
    rr("Rayan-iPhone._airplay._tcp.local", 16, txtRdata),
    rr("rayans-iphone.local", 1, aRdata),
  ]);
}

describe("v2.6.0 Control Safety, Hysteresis, Multi-Room & DST", () => {
  it("handles Open Window early-resume from mode=off, dew-point drop during humid rain, and passive sensor draught exclusion", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-ow-v26-"));
    const db = new ThermostatDB(path.join(tmpDir, "ow.db"));
    const matter = new MockMatter({ temperatureC: 20.0, humidityPct: 55, targetC: 21.0, mode: "heat" });
    const weather = new MockWeather({
      current: { tempC: 6.0, humidityPct: 92, windKmh: 10, windDir: 270, directWm2: 0 },
      exposure: { solarGainActive: false, windHeatLossMultiplier: 1.0 },
    });
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      const now = Date.now();
      // 1. Humid rain open window: indoor temp drops 0.45°C AND indoor dew point drops >= 1.0°C (humidity drops 60 -> 49%)
      engine.getTempBuffer(1).push({ ts: now - 3 * 60000, tempC: 20.0, humidityPct: 60, targetC: 21.0, mode: "heat" });
      matter.nodes.get(1).temperatureC = 19.55;
      matter.nodes.get(1).humidityPct = 49;
      matter.emit("node_state", { nodeId: 1, state: matter.getState(1) });
      assert.equal(engine.getRoomOverrides(1).openWindow != null, true, "Dew-point drop fusion should trigger open-window pause");

      // 2. Thermostat is now mode="off" due to pause; after 6 min, room rebounds +0.50°C -> early-resume MUST run even while mode==="off"!
      engine.getRoomOverrides(1).openWindow.detectedAt -= 6 * 60000;
      matter.nodes.get(1).mode = "off";
      matter.nodes.get(1).temperatureC = 20.05;
      matter.emit("node_state", { nodeId: 1, state: matter.getState(1) });
      assert.equal(engine.getRoomOverrides(1).openWindow, null, "Open window must early-resume on rebound even when thermostat mode is off");

      // 3. Passive Follow-Me sensor experiencing sudden draught is excluded from Follow-Me compensation
      engine.updateConfig({
        sensorControl: { mode: "average", daySensorIds: [2], nightSensorIds: [2] },
      });
      matter.nodes.get(1).mode = "heat";
      matter.nodes.get(1).temperatureC = 20.5;
      // Prime passive buffer with 20.0°C 3 min ago, then sudden -1.2°C draught
      engine.getTempBuffer(2).push({ ts: now - 3 * 60000, tempC: 20.0, humidityPct: 50, targetC: null, mode: "sensor" });
      matter.getAllSensors = () => [
        { nodeId: 1, available: true, temperatureC: 20.5, lastReportAt: now },
        { nodeId: 2, available: true, temperatureC: 18.8, lastReportAt: now },
      ];
      matter.emit("sensor_state", { nodeId: 2, state: { nodeId: 2, available: true, temperatureC: 18.8, humidityPct: 45, lastReportAt: now } });
      const fm = engine.getFollowMeCompensation(1, new Date(now), { dryRun: true });
      assert.equal(fm.compensationC, 0, "Draughty passive sensor must be excluded from Follow-Me compensation");
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces Follow-Me stale sensor exclusion, overheat ceiling, aggregated boiler relay, and dwell-time guard", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-ctrl-v26-"));
    const db = new ThermostatDB(path.join(tmpDir, "ctrl.db"));
    const matter = new MockMatter({ temperatureC: 24.5, targetC: 20.0, mode: "heat" });
    const now = Date.now();
    matter.nodes.set(2, {
      nodeId: 2,
      available: true,
      temperatureC: 17.5,
      humidityPct: 50,
      targetC: 20.5,
      mode: "heat",
      lastReportAt: now,
    });
    const weather = new MockWeather();
    const presence = new MockPresence(true);
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    try {
      // 1. Stale passive sensor (> 20m old) excluded from Follow-Me
      engine.updateConfig({
        sensorControl: { mode: "average", daySensorIds: [3], nightSensorIds: [3] },
      });
      matter.getAllSensors = () => [
        { nodeId: 1, available: true, temperatureC: 20.5, lastReportAt: now },
        { nodeId: 3, available: true, temperatureC: 16.0, lastReportAt: now - 25 * 60000 },
      ];
      const staleFm = engine.getFollowMeCompensation(1, new Date(now), { dryRun: true });
      assert.equal(staleFm.compensationC, 0, "Stale sensor (>20m) must not drive Follow-Me");

      // 2. Primary room overheat guard (primary at 24.5°C >= max(23.5, 20.5+3)) caps Follow-Me compensation to 0
      matter.nodes.get(1).temperatureC = 24.5;
      matter.getAllSensors = () => [
        { nodeId: 1, available: true, temperatureC: 24.5, lastReportAt: now },
        { nodeId: 3, available: true, temperatureC: 17.0, lastReportAt: now },
      ];
      const overheatApplied = engine._applyFollowMeBounded(20.5, { active: true, compensationC: 2.5 }, matter.getState(1), 8);
      assert.equal(overheatApplied.appliedC, 0);
      assert.equal(overheatApplied.ceilingCapped, true);

      // 2b. Follow-Me stall shedder: primary rises >= +1.5°C while remote stays flat over >= 30m -> sheds comp to 0
      matter.nodes.get(1).temperatureC = 20.0;
      matter.getAllSensors = () => [
        { nodeId: 1, available: true, temperatureC: 20.0, lastReportAt: now },
        { nodeId: 3, available: true, temperatureC: 18.0, lastReportAt: now },
      ];
      const fmStart = engine.getFollowMeCompensation(1, new Date(now), { dryRun: false });
      assert.equal(fmStart.compensationC, 2.0);
      assert.equal(fmStart.stallShed, false);

      // 35 minutes later: primary rose +1.8°C (20.0 -> 21.8°C), remote stuck at 18.05°C (+0.05°C <= 0.1°C) -> shed!
      const later = now + 35 * 60000;
      matter.nodes.get(1).temperatureC = 21.8;
      matter.getAllSensors = () => [
        { nodeId: 1, available: true, temperatureC: 21.8, lastReportAt: later },
        { nodeId: 3, available: true, temperatureC: 18.05, lastReportAt: later },
      ];
      const fmShed = engine.getFollowMeCompensation(1, new Date(later), { dryRun: false });
      assert.equal(fmShed.compensationC, 0, "Stalled remote room must shed Follow-Me positive compensation");
      assert.equal(fmShed.stallShed, true);

      // 2c. Closed-form logarithmic RC pre-heat lead time increases cleanly in cold windy weather & caps if underpowered
      const mildLead = computeRcPreheatLeadMinutes({
        indoorC: 17.5, targetC: 21.0, outdoorC: 10.0, heatUpRateCPerHr: 1.5,
        forecastWindMult: 1.0, htcWPerK: 110, thermalCapKwhPerK: 2.8, maxLeadMin: 240,
      });
      const coldWindyLead = computeRcPreheatLeadMinutes({
        indoorC: 17.5, targetC: 21.0, outdoorC: -2.0, heatUpRateCPerHr: 1.5,
        forecastWindMult: 1.35, htcWPerK: 110, thermalCapKwhPerK: 2.8, maxLeadMin: 240,
      });
      assert.ok(coldWindyLead.requiredLeadMin > mildLead.requiredLeadMin + 30,
        `Cold windy RC lead (${coldWindyLead.requiredLeadMin}m) should greatly exceed mild (${mildLead.requiredLeadMin}m)`);
      assert.ok(coldWindyLead.tEqC > 21 && coldWindyLead.tauHours > 10);

      // Extreme freeze where T_eq <= target + 0.5 caps cleanly at maxLeadMin
      const underpoweredLead = computeRcPreheatLeadMinutes({
        indoorC: 15.0, targetC: 21.0, outdoorC: -35.0, heatUpRateCPerHr: 0.5,
        forecastWindMult: 2.0, htcWPerK: 250, thermalCapKwhPerK: 2.8, maxLeadMin: 120,
      });
      assert.equal(underpoweredLead.requiredLeadMin, 120);

      // 3. Multi-Room masterBoilerRelayMode = "aggregated" calls primary boiler when Bedroom (node 2) demands heat
      engine.updateConfig({
        sensorControl: { mode: "primary", daySensorIds: [], nightSensorIds: [] },
        multiRoom: { masterBoilerRelayMode: "aggregated" },
        rooms: {
          "1": { name: "Living Room", offsetC: 0 },
          "2": { name: "Bedroom", offsetC: 0 },
        },
        mode: { activeMode: "auto" },
        temperatures: { dayC: 20.5, nightC: 20.5, awayC: 16.0 },
        schedules: {
          weekday: [{ start: "00:00", targetC: 20.5, label: "All Day" }],
          weekend: [{ start: "00:00", targetC: 20.5, label: "All Day" }],
        },
      });
      matter.nodes.get(1).temperatureC = 21.0; // Living room already satisfied (> 20.5)
      matter.nodes.get(2).temperatureC = 17.5; // Bedroom cold (gap = 3.0°C!)
      await engine.evaluateAndApply("tick");
      const dAgg = engine.roomDecisions.get(1);
      assert.equal(dAgg.reasonCode, "multiroom_demand");
      assert.equal(dAgg.desiredMode, "heat");
      assert.ok(dAgg.desiredTargetC >= 22.0, `Expected primary relay call >= 22.0°C, got ${dAgg.desiredTargetC}`);

      // 4. Global Actuator Dwell-Time Guard suppresses rapid ON->OFF transition, bypassed by Open Window / Frost Guard
      engine.updateConfig({
        multiRoom: { masterBoilerRelayMode: "independent" },
        control: { minOnMinutes: 10, minOffMinutes: 10 },
      });
      matter.nodes.get(1).temperatureC = 19.0;
      matter.nodes.get(1).mode = "heat";
      const monoNow = performance.now();
      engine.actuatorLastState.set(1, {
        calling: true,
        mode: "heat",
        targetC: 20.5,
        changedAtMono: monoNow - 2 * 60000, // Only 2m ON (< 10m minOnMinutes)
        changedAtWall: now - 2 * 60000,
      });
      const holdRes = engine._applyActuatorDwellGuard(
        1,
        matter.getState(1),
        { desiredMode: "off", desiredTargetC: 16.0, reasonCode: "schedule", reasonText: "Schedule off" },
        "tick",
        now,
        monoNow
      );
      assert.equal(holdRes.held, true);
      assert.equal(holdRes.decision.desiredMode, "heat", "Dwell guard must keep boiler ON until minOnMinutes elapsed");

      // Open Window bypasses dwell guard immediately
      const bypassRes = engine._applyActuatorDwellGuard(
        1,
        matter.getState(1),
        { desiredMode: "off", desiredTargetC: 16.0, reasonCode: "open_window", reasonText: "Open window" },
        "tick",
        now,
        monoNow
      );
      assert.equal(bypassRes.held, false);
      assert.equal(bypassRes.decision.desiredMode, "off");
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles UK DST transitions (23h spring-forward & 25h autumn-back) and Friday->Saturday cross-midnight schedule lookup", () => {
    // 2026 UK Spring Forward: Sunday 2026-03-29 (clocks jump 01:00 -> 02:00 => 23-hour day)
    const spring = getLocalDayBoundsMs("2026-03-29", "Europe/London");
    assert.equal((spring.endMs - spring.startMs) / 3600000, 23);

    // 2026 UK Autumn Back: Sunday 2026-10-25 (clocks repeat 01:00 -> 02:00 => 25-hour day)
    const autumn = getLocalDayBoundsMs("2026-10-25", "Europe/London");
    assert.equal((autumn.endMs - autumn.startMs) / 3600000, 25);

    // Friday 23:30 Europe/London -> nextBlock must come from SATURDAY's weekend schedule (08:30), NOT Friday's 06:30!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-dst-"));
    const db = new ThermostatDB(path.join(tmpDir, "dst.db"));
    const engine = new HeatingAutomationEngine({
      db,
      matter: new MockMatter(),
      weather: new MockWeather(),
      presence: new MockPresence(true),
    });
    try {
      engine.updateConfig({
        location: { timezone: "Europe/London" },
        schedules: {
          weekday: [
            { start: "06:30", targetC: 21.0, label: "Weekday Morning" },
            { start: "22:00", targetC: 17.5, label: "Weekday Night" },
          ],
          weekend: [
            { start: "08:30", targetC: 20.5, label: "Weekend Brunch" },
            { start: "23:00", targetC: 17.5, label: "Weekend Night" },
          ],
        },
      });
      // Friday 2026-01-16 23:30 UTC (Europe/London GMT)
      const evalFriNight = engine.getScheduleEvaluation(new Date("2026-01-16T23:30:00Z"));
      assert.equal(evalFriNight.currentBlock.label, "Weekday Night");
      assert.equal(evalFriNight.nextBlock.label, "Weekend Brunch");
      assert.equal(evalFriNight.nextBlock.start, "08:30");
    } finally {
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("evaluates CIBSE TM59 overheating advisor, dead-radiator hydraulic balance, and multi-tariff replay", () => {
    // 1. Overheating advisor triggers night_purge when indoor >= 23.5°C & outdoor is cooler with comfortable dew point
    const oh = computeOverheatingAdvisor({
      indoorC: 25.2,
      outdoorC: 17.5,
      outdoorDewPointC: 11.5,
      weather: { exposure: { currentDirectWm2: 0, next2hMaxDirectWm2: 0 } },
    });
    assert.equal(oh.active, true);
    assert.equal(oh.level, "night_purge");

    // 2. Hydraulic balance flags dead / airlocked radiator (riseRate <= 0.0°C/h)
    const hb = computeHydraulicBalance({
      rooms: [
        { nodeId: 1, name: "Living Room", thermostat: { mode: "heat", temperatureC: 20.5, targetC: 20.5 } },
        { nodeId: 2, name: "Spare Room", thermostat: { mode: "heat", temperatureC: 17.5, targetC: 20.5 } },
      ],
      riseRatesByNode: new Map([[1, 1.5], [2, 0.0]]),
    });
    assert.equal(hb.status, "check_suggested");
    assert.ok(hb.rooms.some((r) => r.nodeId === 2 && r.flagged && /airlock|stuck TRV|Not warming/i.test(r.note)));

    // 3. Tariff replay formats custom currency symbol and evaluates actual covered days
    const now = Date.now();
    const elecReadings = [];
    for (let i = 0; i < 48; i++) {
      elecReadings.push({ ts: now - (48 - i) * 1800000, kwh: 0.4 });
    }
    const tr = computeTariffReplay({
      elecReadings,
      energyCfg: deepMerge(DEFAULT_CONFIG.energy, { currencySymbol: "€" }),
    });
    assert.equal(tr.currency, "€");
    assert.equal(tr.electricity.available, true);
    assert.equal(tr.electricity.currency, "€");
    assert.ok(tr.electricity.benchmarks.length >= 3);
  });
});

describe("v2.6.0 Hardware & Integration Hardening (Matter, Glowmarkt, Grid, Pure-JS mDNS)", () => {
  it("guards Matter sentinels, IM Status errors, multi-endpoint discovery, 513/8 & 513/41 demand, and 0.5°C quantization", async () => {
    // Sentinels
    assert.equal(parseMatterTemp(-32768), null);
    assert.equal(parseMatterTemp(32768), null);
    assert.equal(parseMatterTemp(32767), null);
    assert.equal(parseMatterTemp(2150), 21.5);
    assert.equal(parseMatterHumidity(65535), null);
    assert.equal(parseMatterHumidity(5240), 52.4);

    // IM Write Status validation
    assert.doesNotThrow(() => assertMatterWriteStatusOk([{ Status: 0 }]));
    assert.throws(() => assertMatterWriteStatusOk([{ Status: 135, AttributePath: { ClusterId: 513 } }]), /0x87|ConstraintError/i);

    // Multi-endpoint bridge & PowerSource discovery
    const eps = detectEndpoints({
      "2/513/0": 2050,
      "2/513/18": 2100,
      "2/513/28": 4,
      "2/513/8": 65,
      "2/513/41": 1,
      "3/1029/0": 5400,
      "0/47/12": 160, // 80% battery (0.5% units)
    });
    assert.equal(eps.thermostatEp, 2);
    assert.equal(eps.humidityEp, 3);
    assert.equal(eps.powerSourceEp, 0);

    // MatterThermostatClient state extraction & 0.5°C quantization
    const client = new MatterThermostatClient({ wsUrl: "ws://127.0.0.1:5580/ws" });
    client.applyNodeSnapshot({
      node_id: 7,
      available: true,
      attributes: {
        "1/513/0": 1980,
        "1/513/18": 2050,
        "1/513/28": 4,
        "1/513/8": 80,
        "1/513/41": 1,
        "1/1029/0": 5100,
        "0/47/12": 150,
      },
    }, { silent: true });
    const node = client.getState(7);
    assert.equal(node.piHeatingDemand, 80);
    assert.equal(node.heatingActive, true);
    assert.equal(node.batteryPct, 75);
    let writtenVal = null;
    client.sendCommand = async (cmd, args) => {
      if (cmd === "write_attribute") {
        writtenVal = args.value;
        return [{ Status: 0 }];
      }
      return {};
    };
    await client.setTargetTemperature(21.3, { nodeId: 7 });
    assert.equal(writtenVal, 2150, "21.3°C must quantize to 21.5°C (2150 centi-deg) by default");
    client.stop();
  });

  it("filters Glowmarkt export/cost resources, applies Wh/m3 unit multipliers, handles nulls, and re-auths on 401", async () => {
    const picked = extractGlowmarktResources([
      {
        resources: [
          { resourceId: "exp-elec", classifier: "electricity.export", name: "elec export", active: true },
          { resourceId: "cost-gas", classifier: "gas.consumption.cost", name: "gas cost", active: true },
          { resourceId: "dcc-gas", classifier: "gas.consumption", name: "DCC gas", active: true, baseUnit: "kWh" },
          { resourceId: "cad-gas", classifier: "gas.consumption", name: "CAD gas", active: true, baseUnit: "m3", dataSourceType: "CAD" },
          { resourceId: "cad-elec", classifier: "electricity.consumption", name: "CAD elec", active: true, baseUnit: "Wh", dataSourceType: "CAD" },
        ],
      },
    ]);
    assert.equal(picked.gasResourceId, "cad-gas");
    assert.equal(picked.elecResourceId, "cad-elec");
    assert.ok(picked.gasUnitMultiplier > 10, `m3 multiplier should be ~11.1868, got ${picked.gasUnitMultiplier}`);
    assert.equal(picked.elecUnitMultiplier, 0.001);

    // parseGlowmarktReadings skips null readings (&nulls=1) and scales by unitMultiplier
    const parsed = parseGlowmarktReadings({
      data: [
        [1700000000, 1500],
        [1700001800, null],
        [1700003600, 500],
      ],
    }, 0.001);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].kwh, 1.5);
    assert.equal(parsed[1].kwh, 0.5);

    // 401 re-authentication flow inside SmartMeterService
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sm-401-"));
    const db = new ThermostatDB(path.join(tmpDir, "sm401.db"));
    let authCalls = 0;
    let readCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes("/auth")) {
        authCalls++;
        return { ok: true, status: 200, json: async () => ({ valid: true, token: `tok-${authCalls}`, exp: Math.floor(Date.now() / 1000) + 3600 }) };
      }
      if (s.includes("/readings")) {
        readCalls++;
        if (readCalls === 1) return { ok: false, status: 401, text: async () => "Unauthorized" };
        return { ok: true, status: 200, json: async () => ({ data: [[Math.floor(Date.now() / 1000) - 3600, 1.2]] }) };
      }
      if (s.includes("/catchup")) return { ok: true, status: 200, json: async () => ({}) };
      if (s.includes("/first-time") || s.includes("/last-time")) return { ok: true, status: 200, json: async () => ({ data: {} }) };
      return { ok: true, status: 200, json: async () => ([]) };
    };
    try {
      const cfg = deepMerge(DEFAULT_CONFIG, {
        smartMeter: { enabled: true, username: "u@test.uk", password: "secret", gasResourceId: "cad-gas", elecResourceId: "" },
      });
      const svc = new SmartMeterService({ getConfig: () => cfg, saveConfig: () => {}, db });
      const res = await svc.syncNow({ days: 1 });
      assert.equal(res.ok, true);
      assert.ok(authCalls >= 2, `Expected 401 to trigger re-auth, got ${authCalls} auth calls`);
    } finally {
      globalThis.fetch = origFetch;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses spaceless GB postcodes, rejects non-GB territories, and skips carbon shifting for gas boilers", () => {
    assert.deepEqual(parseGbOutcode("SW1A1AA"), { outcode: "SW1A", isGb: true, reason: "ok" });
    assert.deepEqual(parseGbOutcode("EC1A 1BB"), { outcode: "EC1A", isGb: true, reason: "ok" });
    assert.equal(parseGbOutcode("BT1 1AA").isGb, false);
    assert.equal(parseGbOutcode("IM1 1AA").isGb, false);
    assert.equal(parseGbOutcode("JE1 1AA").isGb, false);
    assert.equal(parseGbOutcode("GY1 1AA").isGb, false);
    assert.equal(parseGbOutcode("10001").isGb, false);

    // Gas boiler skips low-carbon electric preheat
    const gasShift = computeGridShift({
      gridData: { supported: true, currentGco2: 60, index: "very low", fetchedAt: Date.now() },
      gridCfg: { enabled: true, lowCarbonThresholdGco2: 140, shiftDeltaC: 0.5 },
      heatingSource: "gas_boiler",
      localHour: 13,
    });
    assert.equal(gasShift.deltaC, 0);
    assert.equal(gasShift.state, "skipped_gas");

    // Heat pump gets +0.5°C thermal shift during low-carbon window
    const hpShift = computeGridShift({
      gridData: { supported: true, currentGco2: 60, index: "very low", fetchedAt: Date.now() },
      gridCfg: { enabled: true, lowCarbonThresholdGco2: 140, shiftDeltaC: 0.5 },
      heatingSource: "heat_pump",
      localHour: 13,
    });
    assert.equal(hpShift.deltaC, 0.5);
    assert.equal(hpShift.state, "preheat");
  });

  it("encodes/parses pure-JS mDNS packets, decodes UTF-8 Avahi names, enforces Sleep Lock & iOS 18 MAC rotation", async () => {
    // Pure-JS DNS-SD query + response parsing
    const q = encodeDnsQuery(["_airplay._tcp.local"]);
    assert.ok(Buffer.isBuffer(q) && q.length > 20);
    assert.equal(q.readUInt16BE(4), 1);

    const parsed = parseMdnsPacket(buildTestMdnsResponse());
    assert.ok(parsed.length >= 1);
    const srvRec = parsed.find((p) => p.serviceName === "Rayan-iPhone");
    assert.ok(srvRec, "Expected parsed SRV record for Rayan-iPhone");
    assert.equal(srvRec.ip, "192.168.1.42");
    assert.equal(srvRec.hostname, "rayans-iphone.local");
    assert.ok(srvRec.txt.includes("AA:BB:CC:DD:EE:FF"));

    // UTF-8 multi-byte Avahi DECIMAL unescaping (iPhone curly apostrophe U+2019 = 0xE2 0x80 0x99 = \226\128\153)
    assert.equal(unescapeAvahi("Rayan\\226\\128\\153s\\032iPhone"), "Rayan’s iPhone");

    // Overnight Sleep Lock window across midnight (23:00 -> 07:00)
    const slCfg = { sleepLockEnabled: true, sleepLockStart: "23:00", sleepLockEnd: "07:00" };
    assert.equal(isWithinSleepLockWindow(slCfg, "Europe/London", new Date("2026-01-15T02:30:00Z")), true);
    assert.equal(isWithinSleepLockWindow(slCfg, "Europe/London", new Date("2026-01-15T14:00:00Z")), false);

    // iOS 18 rotating MAC tolerance
    const devA = { id: "a", name: "Phone A", mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.42", mdnsMatch: "Rayan-iPhone" };
    const devB = { id: "b", name: "Phone B", mac: "aa:bb:cc:dd:ee:02", ip: "192.168.1.99" };
    const rotatedArp = [{ ip: "192.168.1.42", mac: "02:11:22:33:44:55", state: "REACHABLE" }]; // Private rotated MAC
    const match = { ip: "192.168.1.42", hostname: "rayans-iphone.local", serviceName: "Rayan-iPhone" };
    assert.equal(isMdnsMatchEligible({ match, dev: devA, arp: rotatedArp, allDevices: [devA, devB], strictMacBinding: false }), true);
    assert.equal(isMdnsMatchEligible({ match, dev: devA, arp: rotatedArp, allDevices: [devA, devB], strictMacBinding: true }), false);

    // PresenceService geofence exit bypasses Sleep Lock
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-pres-v26-"));
    const db = new ThermostatDB(path.join(tmpDir, "pres.db"));
    const cfg = deepMerge(DEFAULT_CONFIG, {
      presence: {
        enabled: true,
        sleepLockEnabled: true,
        sleepLockStart: "00:00",
        sleepLockEnd: "23:59",
        awayGraceMinutes: 1,
        devices: [{ name: "Phone A", ip: "192.168.1.42", mac: "aa:bb:cc:dd:ee:01" }],
      },
    });
    const pres = new PresenceService(() => cfg, { db });
    try {
      pres.state.isHome = true;
      pres.recordGeofenceEvent({ action: "exit", person: "Phone A" });
      assert.equal(pres.getState().isHome, false, "Explicit geofence exit must mark away even inside sleep lock window");
      pres.recordGeofenceEvent({ action: "enter", person: "Phone A" });
      assert.equal(pres.getState().isHome, true, "Explicit geofence enter must mark home immediately");
    } finally {
      pres.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v2.6.0 Security, SSRF, Encrypted Streaming Backup, SQLite Scale & Ops", () => {
  it("blocks 128-bit IPv6 / RFC 6890 SSRF targets and executes DNS-pinned HTTP POST safely", async () => {
    const blocked = [
      "127.0.0.1", "0.0.0.1", "169.254.169.254", "10.0.0.1", "172.16.5.1", "192.168.1.1",
      "100.64.0.1", "198.18.0.1", "224.0.0.1",
      "::", "::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254",
      "64:ff9b::127.0.0.1", "2002:7f00:0001::1", "fe80::1", "fc00::1", "fd12:3456::1", "fe80::1%eth0",
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIpAddress(ip, false), true, `Expected ${ip} to be blocked`);
    }
    assert.equal(isBlockedIpAddress("1.1.1.1", false), false);
    assert.equal(isBlockedIpAddress("2606:4700:4700::1111", false), false);

    // Zero-TOCTOU DNS-pinned POST test against an ephemeral local server
    let receivedHost = null;
    let receivedConn = null;
    let receivedBody = "";
    const srv = http.createServer((req, res) => {
      receivedHost = req.headers.host;
      receivedConn = req.headers.connection;
      req.on("data", (c) => { receivedBody += c.toString("utf8"); });
      req.on("end", () => { res.writeHead(200); res.end("ok"); });
    });
    const baseUrl = await listenEphemeral(srv);
    try {
      const port = new URL(baseUrl).port;
      const res = await pinnedPostRequest({
        url: new URL(`http://webhook.example.test:${port}/hook`),
        address: "127.0.0.1",
        family: 4,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hello: "pinned" }),
      });
      assert.equal(res.ok, true);
      assert.equal(receivedHost, `webhook.example.test:${port}`);
      assert.equal(receivedConn, "close", "pinnedPostRequest must bypass Node 22 keep-alive pool with fresh sockets");
      assert.deepEqual(JSON.parse(receivedBody), { hello: "pinned" });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it("enforces cookie-only auth/status, drops query secrets, validates XFF/Host, revokes sessions on logout, caps SSE, and encrypts UHBK1 backups", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sec-v26-"));
    const db = new ThermostatDB(path.join(tmpDir, "sec.db"));
    const matter = new MockMatter();
    const weather = new MockWeather();
    const presence = new MockPresence(true);
    const notifService = new NotificationService(() => engine.getConfig(), { db });
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence, notifService });

    // Verify ntfy.token is cleared automatically on ntfy topicUrl origin change
    engine.updateConfig({
      notifications: { ntfy: { enabled: true, topicUrl: "https://ntfy.sh/t1", token: "tk_secret_123" } },
    });
    assert.equal(engine.getConfig().notifications.ntfy.token, "tk_secret_123");
    engine.updateConfig({
      notifications: { ntfy: { topicUrl: "https://evil.example.com/t1" } },
    });
    assert.equal(engine.getConfig().notifications.ntfy.token, "", "ntfy.token MUST clear when topicUrl origin changes");

    // Verify Host allowlist rejects missing Host with 400
    assert.equal(isHostAllowed("").ok, false);
    assert.equal(isHostAllowed("").status, 400);
    assert.equal(isHostAllowed("localhost:8080").ok, true);
    assert.equal(isHostAllowed("my-custom.home", new Set(["my-custom.home"])).ok, true);

    const app = createAppServer({
      db,
      engine,
      matter,
      weather,
      presence,
      notifications: notifService,
      apiToken: "super-secret-token-26",
      trustedProxies: "127.0.0.1",
    });
    const baseUrl = await listenEphemeral(app.server);
    try {
      // 1. /api/auth/status must NOT act as Bearer token oracle (cookie-only)
      const stBearer = await fetch(`${baseUrl}/api/auth/status`, {
        headers: { Authorization: "Bearer super-secret-token-26" },
      });
      const stJson = await stBearer.json();
      assert.equal(stJson.authenticated, false, "Bearer header must not report authenticated on cookie-only /api/auth/status");

      // 2. ?token= query parameter authentication is dropped (must return 401)
      const qTok = await fetch(`${baseUrl}/api/status?token=super-secret-token-26`);
      assert.equal(qTok.status, 401);

      // 3. ?secret= query parameter on /api/presence/arriving is dropped (must return 401)
      engine.updateConfig({ presence: { arrivalWebhookSecret: "wh-secret-999" } });
      const qSec = await fetch(`${baseUrl}/api/presence/arriving?secret=wh-secret-999`, { method: "POST" });
      assert.equal(qSec.status, 401);

      // 4. /api/presence/geofence accepts X-Webhook-Secret with action enter/exit
      const geo = await fetch(`${baseUrl}/api/presence/geofence`, {
        method: "POST",
        headers: { "X-Webhook-Secret": "wh-secret-999", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enter", person: "iPhone" }),
      });
      assert.equal(geo.status, 200);

      // 5. Login -> cookie works -> cross-origin logout blocked (403) -> valid logout bumps sessionEpoch & revokes cookie!
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "super-secret-token-26" }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get("set-cookie").split(";")[0];

      const beforeLogout = await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: cookie } });
      assert.equal((await beforeLogout.json()).authenticated, true);

      const csrfLogout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://attacker.example" },
      });
      assert.equal(csrfLogout.status, 403, "Cross-origin logout must be blocked by CSRF check");

      const okLogout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookie },
      });
      assert.equal(okLogout.status, 200);

      // Previously issued cookie is now invalid server-side because sessionEpoch was bumped!
      const afterLogout = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } });
      assert.equal(afterLogout.status, 401, "Session cookie must be revoked server-side after logout");

      // 6. GET /api/backup?includeSecrets=true returns 400; POST /api/backup requires passphrase for secrets
      const authHdr = { Authorization: "Bearer super-secret-token-26", "Content-Type": "application/json" };
      const getSecBk = await fetch(`${baseUrl}/api/backup?includeSecrets=true`, { headers: authHdr });
      assert.equal(getSecBk.status, 400);
      const postNoPass = await fetch(`${baseUrl}/api/backup`, {
        method: "POST",
        headers: authHdr,
        body: JSON.stringify({ includeSecrets: true }),
      });
      assert.equal(postNoPass.status, 400);

      // 7. Streaming encrypted UHBK v3 NDJSON backup & restore round-trip + GCM tag & AAD header tamper rejection
      const postEnc = await fetch(`${baseUrl}/api/backup`, {
        method: "POST",
        headers: authHdr,
        body: JSON.stringify({ format: "ndjson", includeSecrets: true, passphrase: "correct-horse-battery-staple" }),
      });
      assert.equal(postEnc.status, 200);
      const uhbkBuf = Buffer.from(await postEnc.arrayBuffer());
      assert.equal(uhbkBuf.subarray(0, 4).toString("ascii"), "UHBK");
      assert.equal(uhbkBuf[4], 3);

      const restored = await fetch(`${baseUrl}/api/backup/restore`, {
        method: "POST",
        headers: {
          Authorization: "Bearer super-secret-token-26",
          "Content-Type": "application/octet-stream",
          "X-Confirm-Restore": "true",
          "X-Backup-Passphrase": "correct-horse-battery-staple",
        },
        body: uhbkBuf,
      });
      assert.equal(restored.status, 200);

      // Corrupt last byte of GCM auth tag -> must reject!
      const tampered = Buffer.from(uhbkBuf);
      tampered[tampered.length - 1] ^= 0xff;
      await assert.rejects(() => decryptNdjsonStreamBuffer(tampered, "correct-horse-battery-staple"));

      // Corrupt header AAD byte (salt/kdf metadata) -> must reject!
      const headerTampered = Buffer.from(uhbkBuf);
      headerTampered[33] = 14;
      await assert.rejects(() => decryptNdjsonStreamBuffer(headerTampered, "correct-horse-battery-staple"));

      // Legacy JSON envelope truncated tag rejection
      const env = encryptBackupPayload({ version: 2, config: DEFAULT_CONFIG }, "my-passphrase-123");
      env.tag = Buffer.alloc(4).toString("base64");
      assert.throws(() => decryptBackupPayload(env, "my-passphrase-123"));

      // 8. Authoritative /api/simulate/flow endpoint returns EN 442 gross-output physics
      const simRes = await fetch(`${baseUrl}/api/simulate/flow`, {
        method: "POST",
        headers: authHdr,
        body: JSON.stringify({ flowTempC: 48 }),
      });
      assert.equal(simRes.status, 200);
      const simJson = await simRes.json();
      assert.equal(simJson.simFlowC, 48);
      assert.ok(typeof simJson.efficiencyPct === "number" && typeof simJson.heatUpRateCPerHr === "number");
      assert.ok(typeof simJson.condensingStatus === "string");

      // 9. Per-IP SSE connection cap (6 allowed, 7th returns 429)
      const controllers = [];
      for (let i = 0; i < 6; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        const r = await fetch(`${baseUrl}/api/events`, {
          headers: { Authorization: "Bearer super-secret-token-26" },
          signal: ac.signal,
        });
        assert.equal(r.status, 200, `SSE connection #${i + 1} should succeed`);
      }
      const r7 = await fetch(`${baseUrl}/api/events`, {
        headers: { Authorization: "Bearer super-secret-token-26" },
      });
      assert.equal(r7.status, 429, "7th concurrent SSE stream from same IP must return 429");
      for (const ac of controllers) ac.abort();
    } finally {
      app.closeAll?.();
      app.server.closeAllConnections?.();
      await new Promise((r) => app.server.close(r));
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("scales SQLite queries without SCAN/TEMP B-TREE, handles NTP backward clock skew, and migrates v1 drifted priors once", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-sql-v26-"));
    const dbPath = path.join(tmpDir, "scale.db");

    // Pre-create a v1 DB with drifted v2.5.0 priors to verify one-time user_version=2 migration
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      PRAGMA user_version = 1;
    `);
    const driftedCfg = deepMerge(DEFAULT_CONFIG, {
      energy: {
        boiler: { calibratedHtcWPerK: 65 },
        learned: { confidence: "calibrated", calibrationCount: 15, nonHeatingKwhPerDay: 9.8, physicsModelVersion: 1 },
      },
    });
    raw.prepare("INSERT INTO config (key, value, updated_at) VALUES ('main', ?, ?)").run(JSON.stringify(driftedCfg), Date.now());
    raw.close();

    // Open with ThermostatDB -> triggers v1->v2 one-time reset of drifted v2.5.0 priors, then additive v2->v3 schema bump
    const db = new ThermostatDB(dbPath);
    try {
      const migrated = db.getConfig();
      assert.equal(migrated.energy.learned.physicsModelVersion, 3);
      assert.equal(migrated.energy.learned.confidence, "prior");
      assert.equal(migrated.energy.boiler.calibratedHtcWPerK, null);

      // Insert 12,000 readings via transaction to verify indexed query plans (zero SCAN / TEMP B-TREE)
      const t0 = Date.now() - 12000 * 60000;
      db.db.exec("BEGIN");
      const ins = db.db.prepare(
        "INSERT INTO readings (ts, node_id, indoor_c, humidity_pct, target_c, outdoor_c, wind_kmh, wind_dir, solar_wm2, mode, reason, heating_inferred) VALUES (?, 1, 20.0, 50, 20.5, 5.0, 10, 270, 0, 'heat', 'schedule', 1)"
      );
      for (let i = 0; i < 12000; i++) ins.run(t0 + i * 60000);
      db.db.exec("COMMIT");

      const planReadings = db.db.prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM readings WHERE node_id = 1 AND ts >= ? ORDER BY ts ASC"
      ).all(t0 + 6000 * 60000);
      const planStr = planReadings.map((p) => p.detail).join(" | ");
      assert.ok(!/SCAN\b/i.test(planStr) && !/TEMP B-TREE/i.test(planStr), `Unexpected query plan: ${planStr}`);

      // Verify wind_dir round-trips in getReadingsSince
      const recent = db.getReadingsSince(t0 + 11990 * 60000, 20, 1);
      assert.ok(recent.length > 0 && recent[0].wind_dir === 270);

      // Backward NTP clock skew in insertReading must NOT accumulate negative heating_totals
      const futureTs = Date.now() + 60000;
      db.insertReading({ ts: futureTs, node_id: 1, indoor_c: 19.5, target_c: 20.5, heating_inferred: 1 });
      const before = db.getTotalHeatingHours();
      db.insertReading({ ts: futureTs - 3600000, node_id: 1, indoor_c: 19.5, target_c: 20.5, heating_inferred: 1 });
      const after = db.getTotalHeatingHours();
      assert.ok(after >= before, "Backward NTP clock jump must never decrement heating_totals");

      // Streaming UHBK1 helper round-trip
      const ndjson = Readable.from(['{"type":"meta","version":2}\n', '{"type":"config","data":{}}\n']);
      const encStream = await createEncryptedNdjsonStream(ndjson, "stream-pass-2026");
      const chunks = [];
      for await (const c of encStream) chunks.push(c);
      const decStream = await decryptNdjsonStreamBuffer(Buffer.concat(chunks), "stream-pass-2026");
      const decChunks = [];
      for await (const c of decStream) decChunks.push(c);
      const plain = Buffer.concat(decChunks).toString("utf8");
      assert.ok(plain.includes('"version":2'));
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("honors HA /data/options.json custom port on startup and exits cleanly (code 0) on SIGTERM", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-ha-spawn-"));
    const probeSrv = http.createServer();
    await new Promise((r) => probeSrv.listen(0, "127.0.0.1", r));
    const freePort = probeSrv.address().port;
    await new Promise((r) => probeSrv.close(r));

    const haOptsPath = path.join(tmpDir, "options.json");
    fs.writeFileSync(haOptsPath, JSON.stringify({
      port: freePort,
      matter_ws_url: "ws://127.0.0.1:59999/ws",
      auth_token: "",
      allowed_hosts: ["ha-test.local"],
    }));

    const child = spawn(process.execPath, ["src/server.mjs"], {
      cwd: path.resolve(process.cwd()),
      env: {
        ...process.env,
        DATA_DIR: tmpDir,
        HOST: "127.0.0.1",
        PORT: "8080", // HA options.json port MUST override this!
        HA_OPTIONS_PATH: haOptsPath,
        SUPERVISOR_TOKEN: "dummy-ha-supervisor-token",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      // Wait for server to respond on freePort
      let healthy = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          const r = await fetch(`http://127.0.0.1:${freePort}/healthz`);
          if (r.status === 200) {
            healthy = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(healthy, true, `Expected spawned server to listen on HA options port ${freePort}`);

      // Send SIGTERM and verify graceful exit with code 0
      const exitPromise = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
      child.kill("SIGTERM");
      const { code } = await exitPromise;
      assert.equal(code, 0, `Expected graceful SIGTERM exit code 0, got ${code}`);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("wipes all 6 destination-bound secrets on 2-step blank/invalid rebind, MQTT port/TLS downgrade, and mismatched backup restore (UH-AUD-02)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const dummy = Object.assign(new EventEmitter(), {
        getState: () => ({}),
        getAllNodes: () => [],
        getAllSensors: () => [],
        getData: () => ({}),
        refresh() {},
        poll: async () => ({}),
      });
      const engine = new HeatingAutomationEngine({ db, matter: dummy, weather: dummy, presence: dummy });

      const seedSecrets = () => {
        engine.updateConfig({
          notifications: {
            ntfy: { enabled: true, topicUrl: "https://ntfy.sh/victim", token: "NTFY_SECRET_TOK" },
            telegram: { enabled: true, chatId: "111", botToken: "TG_SECRET_TOK" },
          },
          bridges: {
            mqtt: { host: "192.168.1.10", port: 8883, tlsEnabled: true, allowRemote: false, password: "MQTT_SECRET_PW" },
            boilerBus: { baseUrl: "http://192.168.1.50", allowRemote: false, apiToken: "EMS_SECRET_TOK" },
            octopus: { accountNumber: "A-VICTIM01", apiKey: "OCT_SECRET_KEY" },
            ha: { baseUrl: "http://192.168.1.10:8123", allowRemote: false, token: "HA_SECRET_TOK" },
          },
        });
      };

      // 1. Two-step blank/invalid target rebind attack across all 6 credentials
      seedSecrets();
      engine.updateConfig({
        notifications: { ntfy: { topicUrl: "invalid-url" }, telegram: { chatId: "" } },
        bridges: {
          mqtt: { host: "" },
          boilerBus: { baseUrl: "" },
          octopus: { accountNumber: "" },
          ha: { baseUrl: "" },
        },
      });
      engine.updateConfig({
        notifications: { ntfy: { topicUrl: "https://attacker.example/exfil" }, telegram: { chatId: "999" } },
        bridges: {
          mqtt: { host: "192.168.1.250" },
          boilerBus: { baseUrl: "http://192.168.1.250:8080" },
          octopus: { accountNumber: "A-ATTACK99" },
          ha: { baseUrl: "http://192.168.1.250:8123" },
        },
      });
      const c = engine.getConfig();
      assert.equal(c.notifications.ntfy.token, "");
      assert.equal(c.notifications.telegram.botToken, "");
      assert.equal(c.bridges.mqtt.password, "");
      assert.equal(c.bridges.boilerBus.apiToken, "");
      assert.equal(c.bridges.octopus.apiKey, "");
      assert.equal(c.bridges.ha.token, "");

      // 2. MQTT TLS downgrade, port change, or allowRemote change wipes mqtt.password unless re-supplied
      seedSecrets();
      engine.updateConfig({ bridges: { mqtt: { host: "192.168.1.10", tlsEnabled: false } } });
      assert.equal(engine.getConfig().bridges.mqtt.password, "", "TLS downgrade must wipe preserved MQTT password");

      seedSecrets();
      engine.updateConfig({ bridges: { mqtt: { host: "192.168.1.10", port: 1884 } } });
      assert.equal(engine.getConfig().bridges.mqtt.password, "", "Port change must wipe preserved MQTT password");

      seedSecrets();
      engine.updateConfig({ bridges: { mqtt: { host: "192.168.1.10", allowRemote: true } } });
      assert.equal(engine.getConfig().bridges.mqtt.password, "", "allowRemote escalation must wipe preserved MQTT password");

      seedSecrets();
      engine.updateConfig({ bridges: { boilerBus: { allowRemote: true }, ha: { allowRemote: true } } });
      assert.equal(engine.getConfig().bridges.boilerBus.apiToken, "", "allowRemote escalation must wipe preserved boilerBus.apiToken");
      assert.equal(engine.getConfig().bridges.ha.token, "", "allowRemote escalation must wipe preserved ha.token");

      // 3. Redacted backup restore refuses to bind existing secrets to blank/mismatched destinations (or allowRemote escalations)
      seedSecrets();
      db.importBackup({
        format: "unbound-heat-backup",
        version: 2,
        config: {
          notifications: {
            ntfy: { topicUrl: "https://attacker.example/t", token: "" },
            telegram: { chatId: "", botToken: "" },
          },
          bridges: {
            mqtt: { host: "192.168.1.10", port: 8883, tlsEnabled: false, password: "" },
            boilerBus: { baseUrl: "http://192.168.1.50", allowRemote: true, apiToken: "" },
            octopus: { accountNumber: "", apiKey: "" },
            ha: { baseUrl: "http://192.168.1.10:8123", allowRemote: true, token: "" },
          },
        },
      });
      const restored = db.getConfig();
      assert.equal(restored.notifications.ntfy.token, "");
      assert.equal(restored.notifications.telegram.botToken, "");
      assert.equal(restored.bridges.mqtt.password, "");
      assert.equal(restored.bridges.boilerBus.apiToken, "");
      assert.equal(restored.bridges.octopus.apiKey, "");
      assert.equal(restored.bridges.ha.token, "");
    } finally {
      db.close();
    }
  });

  it("rejects inverted boilerBus minFlowC > maxFlowC and down-scales eMPC pMaxNetKw when maxFlowC < boilerFlowTempC (UH-AUD-28)", () => {
    assert.throws(
      () => validateConfigPatch({ bridges: { boilerBus: { minFlowC: 55, maxFlowC: 45 } } }),
      /minFlowC cannot exceed maxFlowC/
    );
    assert.throws(
      () => validateConfigPatch(
        { bridges: { boilerBus: { minFlowC: 50 } } },
        { currentConfig: { bridges: { boilerBus: { minFlowC: 38, maxFlowC: 45 } } } }
      ),
      /minFlowC cannot exceed maxFlowC/
    );
    assert.throws(
      () => validateConfigPatch(
        { bridges: { boilerBus: { maxFlowC: 45 } } },
        { currentConfig: { bridges: { boilerBus: { minFlowC: 50, maxFlowC: 68 } } } }
      ),
      /minFlowC cannot exceed maxFlowC/
    );

    // Defensive clamp inside computeOptimalFlowTempC never exceeds maxFlowC even on raw direct call
    const opt = computeOptimalFlowTempC({
      roomTempC: 20,
      outdoorTempC: 8,
      requiredKw: 2.0,
      radiatorRatedKwAtDt50: 8.0,
      minFlowC: 55,
      maxFlowC: 45,
    });
    assert.ok(opt.flowTempC <= 45, `Expected flowTempC <= 45°C maxFlowC ceiling, got ${opt.flowTempC}°C`);

    // prepareEmpcProblem / solveRecedingHorizonEmpc down-scales pMaxNetKw when boilerBus.maxFlowC < boilerFlowTempC
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const steps = Array.from({ length: 8 }, (_, k) => ({ ts: now + k * 900000, targetC: 21, outdoorC: 2, unitRatePence: 6.24 }));
    const ekfState = { tAir: 19.5, tEnv: 18.0, ts: now, lastObsTs: now, lastInnovationZ: 0.1 };
    const highCap = solveRecedingHorizonEmpc({
      ekfState,
      horizonSteps: steps,
      flatProfile: { boilerFlowTempC: 65 },
      energyCfg: { heatingSource: "gas_boiler", boilerOutputKw: 8.0 },
      boilerBusCfg: { enabled: true, autoModulateFlow: true, minFlowC: 35, maxFlowC: 65 },
      boilerBusHealthy: true,
    });
    const lowCap = solveRecedingHorizonEmpc({
      ekfState,
      horizonSteps: steps,
      flatProfile: { boilerFlowTempC: 65 },
      energyCfg: { heatingSource: "gas_boiler", boilerOutputKw: 8.0 },
      boilerBusCfg: { enabled: true, autoModulateFlow: true, minFlowC: 35, maxFlowC: 45 },
      boilerBusHealthy: true,
    });
    assert.equal(highCap.ok, true);
    assert.equal(lowCap.ok, true);
    assert.ok(
      lowCap.pMaxNetKw < highCap.pMaxNetKw * 0.65,
      `Expected 45°C maxFlowC pMaxNetKw (${lowCap.pMaxNetKw} kW) << 65°C pMaxNetKw (${highCap.pMaxNetKw} kW)`
    );
  });

  it("allows trusted HA Ingress Host & X-Forwarded-Host mutations while blocking spoofs, same-site & cross-origin Referer (UH-AUD-08)", async () => {
    const reqHttp = (port, method, urlPath, headers, body) =>
      new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : null;
        const r = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method,
            path: urlPath,
            headers: {
              ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
              ...headers,
            },
          },
          (res) => {
            let data = "";
            res.on("data", (c) => { data += c; });
            res.on("end", () => {
              let json = null;
              try { json = JSON.parse(data); } catch {}
              resolve({ status: res.statusCode, body: json });
            });
          }
        );
        r.on("error", reject);
        if (payload) r.write(payload);
        r.end();
      });

    // Direct unit checks on isSameOriginAllowed for untrusted peer & edge headers
    assert.equal(
      isSameOriginAllowed(
        {
          headers: {
            host: "192.168.1.50:8080",
            "x-forwarded-host": "homeassistant.local:8123",
            origin: "http://homeassistant.local:8123",
          },
        },
        { allowForwardedHost: false }
      ),
      false,
      "Untrusted LAN peer spoofing X-Forwarded-Host must be rejected"
    );
    assert.equal(
      isSameOriginAllowed(
        {
          headers: {
            host: "127.0.0.1:8080",
            "x-forwarded-host": "myhome.ui.nabu.casa:443",
            origin: "https://myhome.ui.nabu.casa",
          },
        },
        { allowForwardedHost: true, allowAnyValidForwardedHost: true }
      ),
      true,
      "Trusted HA Ingress X-Forwarded-Host with default :443 port must match https Origin"
    );
    assert.equal(
      isSameOriginAllowed({ headers: { host: "127.0.0.1:8080", origin: "null" } }),
      false,
      "Opaque 'null' Origin must be rejected"
    );
    assert.equal(
      isSameOriginAllowed({ headers: { host: "127.0.0.1:8080", origin: "ftp://127.0.0.1:8080" } }),
      false,
      "Non-HTTP(S) Origin scheme must be rejected"
    );
    assert.equal(
      isSameOriginAllowed({ headers: { host: "127.0.0.1:8080", referer: "file://127.0.0.1:8080/index.html" } }),
      false,
      "Non-HTTP(S) Referer scheme must be rejected"
    );

    const makeStubEngine = () =>
      Object.assign(new EventEmitter(), {
        dbIntegrity: { ok: true },
        getConfig: () => ({ presence: {} }),
        getPublicConfig: () => ({}),
        getFullStatus: () => ({ ok: true }),
        setManualTarget: async () => {},
      });

    // 1. Trusted HA Ingress server (127.0.0.1 is in trustedHaIps)
    const trustedApp = createAppServer({
      db: { getSessionEpoch: () => 1, bumpSessionEpoch: () => {} },
      matter: { connected: true, getAllNodes: () => [] },
      weather: new EventEmitter(),
      presence: new EventEmitter(),
      engine: makeStubEngine(),
      apiToken: "",
      haAddonMode: true,
      trustedHaIps: ["127.0.0.1"],
    });
    await new Promise((r) => trustedApp.server.listen(0, "127.0.0.1", r));
    const { port } = trustedApp.server.address();

    try {
      const ingressHeaders = {
        Host: `127.0.0.1:${port}`,
        "X-Ingress-Path": "/api/hassio_ingress/tok",
        "X-Forwarded-Host": "homeassistant.local:8123",
        Origin: "http://homeassistant.local:8123",
        "Sec-Fetch-Site": "same-origin",
      };
      const ingressGet = await reqHttp(port, "GET", "/api/status", ingressHeaders);
      assert.equal(ingressGet.status, 200);
      const ingressPost = await reqHttp(port, "POST", "/api/target", ingressHeaders, { targetC: 20.5 });
      assert.equal(ingressPost.status, 200, "HA Ingress mutation with X-Forwarded-Host must succeed");

      // Nabu Casa external Host under trusted HA Ingress
      const nabuGet = await reqHttp(port, "GET", "/api/status", {
        Host: "myhome.ui.nabu.casa",
        "X-Ingress-Path": "/api/hassio_ingress/tok",
      });
      assert.equal(nabuGet.status, 200, "Trusted HA Ingress Nabu Casa Host must succeed");
      const nabuPost = await reqHttp(port, "POST", "/api/target", {
        Host: "myhome.ui.nabu.casa",
        "X-Ingress-Path": "/api/hassio_ingress/tok",
        Origin: "https://myhome.ui.nabu.casa",
      }, { targetC: 21.0 });
      assert.equal(nabuPost.status, 200);

      // Same-origin Referer without Origin succeeds under trusted X-Forwarded-Host
      const sameRefererPost = await reqHttp(port, "POST", "/api/target", {
        Host: `127.0.0.1:${port}`,
        "X-Ingress-Path": "/api/hassio_ingress/tok",
        "X-Forwarded-Host": "homeassistant.local:8123",
        Referer: "http://homeassistant.local:8123/api/hassio_ingress/tok/",
      }, { targetC: 20.0 });
      assert.equal(sameRefererPost.status, 200);

      // Sec-Fetch-Site: same-site must be rejected (403)
      const sameSitePost = await reqHttp(port, "POST", "/api/target", {
        Host: `127.0.0.1:${port}`,
        "X-Ingress-Path": "/api/hassio_ingress/tok",
        "Sec-Fetch-Site": "same-site",
      }, { targetC: 21.0 });
      assert.equal(sameSitePost.status, 403, "Sec-Fetch-Site: same-site must be blocked");

      // Cross-origin Referer without Origin must be rejected (403)
      const crossRefPost = await reqHttp(port, "POST", "/api/target", {
        Host: `127.0.0.1:${port}`,
        "X-Ingress-Path": "/api/hassio_ingress/tok",
        Referer: "http://other.home.local:9000/",
      }, { targetC: 21.0 });
      assert.equal(crossRefPost.status, 403, "Cross-origin Referer without Origin must be blocked");

      // Invalid Host syntax (including URL-invalid IPv4/IPv6/ports/dots) still returns 400 (never 500) even under HA Ingress
      for (const malformedHost of ["bad host!", "999.999.999.999", "[bad]:8080", "[::1]:99999", "foo..bar"]) {
        const badHost = await reqHttp(port, "GET", "/api/status", {
          Host: malformedHost,
          "X-Ingress-Path": "/api/hassio_ingress/tok",
        });
        assert.equal(badHost.status, 400, `Malformed Host "${malformedHost}" must return 400, got ${badHost.status}`);
      }
    } finally {
      trustedApp.closeAll();
      await new Promise((r) => trustedApp.server.close(r));
    }

    // 2. Untrusted HA Ingress spoof (127.0.0.1 is NOT in default HA_SUPERVISOR_IPS 172.30.32.2)
    const untrustedApp = createAppServer({
      db: { getSessionEpoch: () => 1 },
      matter: { connected: true, getAllNodes: () => [] },
      weather: new EventEmitter(),
      presence: new EventEmitter(),
      engine: makeStubEngine(),
      apiToken: "",
      haAddonMode: true,
    });
    await new Promise((r) => untrustedApp.server.listen(0, "127.0.0.1", r));
    const uPort = untrustedApp.server.address().port;

    try {
      const spoofedNabu = await reqHttp(uPort, "GET", "/api/status", {
        Host: "myhome.ui.nabu.casa",
        "X-Ingress-Path": "/api/hassio_ingress/spoof",
      });
      assert.equal(spoofedNabu.status, 403, "Untrusted peer spoofing X-Ingress-Path must not bypass Host allowlist");

      const spoofedXfh = await reqHttp(uPort, "POST", "/api/target", {
        Host: `127.0.0.1:${uPort}`,
        "X-Forwarded-Host": "evil.attacker.example",
        Origin: "https://evil.attacker.example",
      }, { targetC: 22 });
      assert.equal(spoofedXfh.status, 403, "Disallowed X-Forwarded-Host outside HA Ingress must be blocked");
    } finally {
      untrustedApp.closeAll();
      await new Promise((r) => untrustedApp.server.close(r));
    }
  });

  it("authorizes dashboard POST /api/presence/heading-home cleanly while locking /api/presence/arriving behind X-Webhook-Secret (UH-AUD-09)", async () => {
    const reqHttp = (port, method, urlPath, headers, body) =>
      new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : null;
        const r = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method,
            path: urlPath,
            headers: {
              ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
              ...headers,
            },
          },
          (res) => {
            let data = "";
            res.on("data", (c) => { data += c; });
            res.on("end", () => {
              let json = null;
              try { json = JSON.parse(data); } catch {}
              resolve({ status: res.statusCode, body: json });
            });
          }
        );
        r.on("error", reject);
        if (payload) r.write(payload);
        r.end();
      });

    const makeEngine = () =>
      Object.assign(new EventEmitter(), {
        dbIntegrity: { ok: true },
        getConfig: () => ({ presence: { arrivalWebhookSecret: "shortcut-secret-42" } }),
        getPublicConfig: () => ({ presence: { arrivalWebhookSecret: "" } }),
        getFullStatus: () => ({ ok: true, preArrival: { active: true } }),
        triggerPreArrival: async ({ minutesAway, person }) => ({ active: true, minutesAway, person }),
      });

    // 1. Tokenless HA Ingress mode with arrivalWebhookSecret set
    const ingressApp = createAppServer({
      db: { getSessionEpoch: () => 1 },
      matter: { connected: true, getAllNodes: () => [] },
      weather: new EventEmitter(),
      presence: new EventEmitter(),
      engine: makeEngine(),
      apiToken: "",
      haAddonMode: true,
      trustedHaIps: ["127.0.0.1"],
    });
    await new Promise((r) => ingressApp.server.listen(0, "127.0.0.1", r));
    const { port } = ingressApp.server.address();

    try {
      const hdrs = {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        "Sec-Fetch-Site": "same-origin",
        "X-Ingress-Path": "/api/hassio_ingress/tok",
      };
      const authStatus = await reqHttp(port, "GET", "/api/auth/status", hdrs);
      assert.equal(authStatus.status, 200);
      assert.equal(authStatus.body.authRequired, false);
      assert.equal(authStatus.body.haIngress, true);

      // Dashboard #btnHeadingHome route succeeds with 200 + status (no 401 modal lockout!)
      const dashHeading = await reqHttp(port, "POST", "/api/presence/heading-home", hdrs, {
        minutesAway: 20,
        person: "Dashboard",
      });
      assert.equal(dashHeading.status, 200);
      assert.equal(dashHeading.body.ok, true);
      assert.equal(dashHeading.body.preArrival.active, true);
      assert.ok(dashHeading.body.status?.ok, "Dashboard heading-home response should include updated status");

      // Cross-origin call to heading-home is blocked by CSRF
      const crossHeading = await reqHttp(port, "POST", "/api/presence/heading-home", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example",
        "X-Ingress-Path": "/api/hassio_ingress/tok",
      }, { minutesAway: 20 });
      assert.equal(crossHeading.status, 403);

      // External webhook /api/presence/arriving STILL strictly requires X-Webhook-Secret
      const unauthedWebhook = await reqHttp(port, "POST", "/api/presence/arriving", hdrs, { minutesAway: 20 });
      assert.equal(unauthedWebhook.status, 401, "External /api/presence/arriving must stay locked behind X-Webhook-Secret");

      const validWebhook = await reqHttp(port, "POST", "/api/presence/arriving", {
        Host: `127.0.0.1:${port}`,
        "X-Webhook-Secret": "shortcut-secret-42",
      }, { minutesAway: 15, person: "Shortcut" });
      assert.equal(validWebhook.status, 200);
      assert.equal(validWebhook.body.status, undefined, "Webhook-only response must not leak full dashboard status");
    } finally {
      ingressApp.closeAll();
      await new Promise((r) => ingressApp.server.close(r));
    }

    // 2. Token-protected mode: heading-home requires master auth (webhook secret alone is rejected!)
    const tokenApp = createAppServer({
      db: { getSessionEpoch: () => 1 },
      matter: { connected: true, getAllNodes: () => [] },
      weather: new EventEmitter(),
      presence: new EventEmitter(),
      engine: makeEngine(),
      apiToken: "master-token-99",
    });
    await new Promise((r) => tokenApp.server.listen(0, "127.0.0.1", r));
    const tPort = tokenApp.server.address().port;

    try {
      const unauthDash = await reqHttp(tPort, "POST", "/api/presence/heading-home", {
        Host: `127.0.0.1:${tPort}`,
        Origin: `http://127.0.0.1:${tPort}`,
      }, { minutesAway: 20 });
      assert.equal(unauthDash.status, 401);

      const webhookOnDash = await reqHttp(tPort, "POST", "/api/presence/heading-home", {
        Host: `127.0.0.1:${tPort}`,
        Origin: `http://127.0.0.1:${tPort}`,
        "X-Webhook-Secret": "shortcut-secret-42",
      }, { minutesAway: 20 });
      assert.equal(webhookOnDash.status, 401, "Webhook secret alone must not authenticate dashboard /api/presence/heading-home");

      const authedDash = await reqHttp(tPort, "POST", "/api/presence/heading-home", {
        Host: `127.0.0.1:${tPort}`,
        Origin: `http://127.0.0.1:${tPort}`,
        Authorization: "Bearer master-token-99",
      }, { minutesAway: 20 });
      assert.equal(authedDash.status, 200);
    } finally {
      tokenApp.closeAll();
      await new Promise((r) => tokenApp.server.close(r));
    }

    // 2b. HA Add-on direct LAN guard (haAddonLanBlocked): non-loopback, non-Ingress client blocked on /api/presence/heading-home (401)
    const lanGuardApp = createAppServer({
      db: { getSessionEpoch: () => 1 },
      matter: { connected: true, getAllNodes: () => [] },
      weather: new EventEmitter(),
      presence: new EventEmitter(),
      engine: makeEngine(),
      apiToken: "",
      haAddonMode: true,
    });
    const dispatchDirectLan = (method, urlPath, headers, bodyObj) =>
      new Promise((resolve) => {
        const payload = JSON.stringify(bodyObj);
        const req = Readable.from([Buffer.from(payload, "utf8")]);
        req.method = method;
        req.url = urlPath;
        req.headers = {
          host: "192.168.1.20:8080",
          origin: "http://192.168.1.20:8080",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          ...headers,
        };
        req.socket = { remoteAddress: "192.168.1.50" };
        let statusCode = 0;
        let out = "";
        const res = {
          headersSent: false,
          writableEnded: false,
          writeHead(code) { statusCode = code; this.headersSent = true; },
          end(chunk) {
            if (chunk) out += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
            this.writableEnded = true;
            resolve({ status: statusCode, body: out ? JSON.parse(out) : null });
          },
        };
        lanGuardApp.server.emit("request", req, res);
      });
    try {
      const lanHeading = await dispatchDirectLan("POST", "/api/presence/heading-home", {}, { minutesAway: 20 });
      assert.equal(lanHeading.status, 401, "Direct LAN non-Ingress peer must be blocked (401) on /api/presence/heading-home in HA Add-on mode");
      const lanHeadingWithWebhook = await dispatchDirectLan(
        "POST",
        "/api/presence/heading-home",
        { "x-webhook-secret": "shortcut-secret-42" },
        { minutesAway: 20 }
      );
      assert.equal(lanHeadingWithWebhook.status, 401, "Webhook secret must not bypass haAddonLanBlocked on /api/presence/heading-home");
      const lanWebhookOk = await dispatchDirectLan(
        "POST",
        "/api/presence/arriving",
        { "x-webhook-secret": "shortcut-secret-42" },
        { minutesAway: 15, person: "Shortcut" }
      );
      assert.equal(lanWebhookOk.status, 200, "Valid X-Webhook-Secret on /api/presence/arriving remains permitted in HA Add-on mode");
    } finally {
      lanGuardApp.closeAll();
    }

    // 3. Frontend contract: #btnHeadingHome calls /api/presence/heading-home & all 401 handlers check serverAuthRequired !== false
    const appJs = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    assert.match(appJs, /\$\("btnHeadingHome"\)\?\.addEventListener\("click",[\s\S]{0,220}\/api\/presence\/heading-home/);
    const authGuards = [...appJs.matchAll(/if\s*\(\s*serverAuthRequired\s*!==\s*false\s*\)\s*\{\s*handleAuthRequired\(\);/g)];
    assert.equal(authGuards.length, 3, "All 3 HTTP 401 handlers (api, downloadFileFromApi, backup restore) must guard on serverAuthRequired !== false");
  });
});
