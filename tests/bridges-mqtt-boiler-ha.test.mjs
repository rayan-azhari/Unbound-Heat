/**
 * Unbound Heat v3.0.0 Milestone 3D — Pillars 3 & 4: Zero-Dependency Local Bridges
 * End-to-end tests with real local mock TCP MQTT broker, mock EMS-ESP/OpenTherm HTTP server,
 * Glow CAD MQTT payloads, Solar PV dumping, Octopus GraphQL sync, and Home Assistant 0s window shutoff.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { ThermostatDB } from "../src/db.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";
import { redactConfigSecrets } from "../src/config.mjs";
import {
  isLocalLanHost,
  encodeRemainingLength,
  decodeRemainingLength,
  buildPublishPacket,
  parseMqttPacket,
  MqttClient,
} from "../src/mqtt-client.mjs";
import {
  DEFAULT_HYDRONIC_TAU_HOURS,
  stepHydronicEmitterKw,
  aggregateBoilerTelemetrySlots,
  isBoilerSlotCovered,
  computeOptimalFlowTempC,
  normalizeBoilerTelemetry,
  BoilerBusService,
} from "../src/boiler-bus.mjs";
import { estimateNetHeatingPowerKw } from "../src/ekf-2r2c.mjs";
import {
  parseGlowCadPayload,
  evaluateSolarPvDump,
  planHeatPumpLegionellaCycle,
  syncOctopusAccountTariffs,
  LocalMeterBridgeService,
} from "../src/local-meter.mjs";
import { HomeAssistantBridge } from "../src/ha-bridge.mjs";

/**
 * Minimal local MQTT 3.1.1 TCP mock broker for real socket integration testing.
 */
function createMockMqttBroker() {
  const receivedPublishes = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const pkt = parseMqttPacket(buf);
        if (!pkt) break;
        buf = buf.subarray(pkt.totalLen);
        if (pkt.type === 1) {
          // CONNECT -> send CONNACK (0x20, 0x02, 0x00, 0x00)
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (pkt.type === 8) {
          // SUBSCRIBE -> send SUBACK
          const pid = pkt.body.readUInt16BE(0);
          sock.write(Buffer.from([0x90, 0x03, pid >> 8, pid & 0xff, 0x00]));
        } else if (pkt.type === 3) {
          receivedPublishes.push({ topic: pkt.topic, payload: pkt.payloadStr });
        } else if (pkt.type === 12) {
          // PINGREQ -> PINGRESP
          sock.write(Buffer.from([0xd0, 0x00]));
        }
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });

  return {
    server,
    receivedPublishes,
    broadcast(topic, payload, qos = 0) {
      const pkt = buildPublishPacket(topic, payload, { qos, packetId: 7 });
      for (const s of sockets) s.write(pkt);
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

class MockMatter extends EventEmitter {
  constructor(initial = {}) {
    super();
    this.connected = true;
    this.state = {
      nodeId: 1, available: true, temperatureC: 20.0, humidityPct: 50,
      targetC: 21.0, mode: "heat", lastReportAt: Date.now(), ...initial,
    };
  }
  getState() { return this.state; }
  getAllNodes() { return [this.state]; }
  getAllSensors() { return [this.state]; }
  getPrimaryNodeId() { return 1; }
  async setTargetTemperature(c) { this.state.targetC = c; }
  async setSystemMode(m) { this.state.mode = m; }
}

describe("v3.0.0 Pillar 3 & 4: Pure-JS MQTT 3.1.1, Boiler Bus (EMS-ESP/OpenTherm), Glow CAD, Solar PV & HA Bridge", () => {
  it("connects pure-JS MQTT 3.1.1 client over real TCP, blocks public hosts by default, and exchanges PUB/SUB packets", async () => {
    assert.equal(isLocalLanHost("192.168.1.50"), true);
    assert.equal(isLocalLanHost("10.0.0.5"), true);
    assert.equal(isLocalLanHost("127.0.0.1"), true);
    assert.equal(isLocalLanHost("ems-esp.local"), true);
    assert.equal(isLocalLanHost("evil.example.com"), false);
    assert.equal(isLocalLanHost("8.8.8.8"), false);

    // Remaining length codec round-trip across multi-byte boundaries
    for (const n of [0, 127, 128, 16383, 16384, 2097151]) {
      const enc = encodeRemainingLength(n);
      const dec = decodeRemainingLength(Buffer.concat([Buffer.from([0x30]), enc]), 1);
      assert.equal(dec.length, n);
    }

    // Reject public host when allowRemote=false
    const blocked = new MqttClient({ host: "broker.example.com", allowRemote: false });
    let errSeen = null;
    blocked.on("error", (e) => { errSeen = e.message; });
    assert.equal(blocked.connect(), false);
    assert.match(errSeen, /Blocked non-local MQTT host/i);

    // Real local TCP broker exchange
    const broker = createMockMqttBroker();
    await new Promise((r) => broker.server.listen(0, "127.0.0.1", r));
    const port = broker.server.address().port;

    const client = new MqttClient({ host: "127.0.0.1", port, username: "uh", password: "pw", keepaliveSec: 20 });
    try {
      const connectedP = new Promise((r) => client.once("connect", r));
      client.subscribe("ems-esp/boiler_data");
      assert.equal(client.connect(), true);
      await connectedP;
      assert.equal(client.connected, true);

      const msgP = new Promise((r) => client.once("message", (t, p) => r({ t, p })));
      broker.broadcast("ems-esp/boiler_data", JSON.stringify({ curflowtemp: 48.5, rettemp: 39.0, curburnpow: 35, burngas: "on", wwactive: "off", syspress: 1.4 }), 1);
      const rx = await msgP;
      assert.equal(rx.t, "ems-esp/boiler_data");
      assert.equal(JSON.parse(rx.p).curflowtemp, 48.5);

      client.publish("ems-esp/boiler/selflowtemp", "49");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(broker.receivedPublishes.length, 1);
      assert.equal(broker.receivedPublishes[0].topic, "ems-esp/boiler/selflowtemp");
      assert.equal(broker.receivedPublishes[0].payload, "49");
    } finally {
      client.disconnect();
      await broker.close();
    }
  });

  it("computes Inverse-EN442 condensing flow temp, polls & commands mock EMS-ESP HTTP server, and reverts to fail-safe on outage", async () => {
    const mild = computeOptimalFlowTempC({ roomTempC: 20, outdoorTempC: 10, demandRatio: 0.4, htcWPerK: 115 });
    const cold = computeOptimalFlowTempC({ roomTempC: 20, outdoorTempC: -2, demandRatio: 0.9, htcWPerK: 115 });
    assert.ok(mild.condensing, `Mild weather flow (${mild.flowTempC}°C / ret ${mild.estReturnTempC}°C) should condense`);
    assert.ok(cold.flowTempC > mild.flowTempC + 8, `Freezing demand (${cold.flowTempC}°C) must raise flow above mild (${mild.flowTempC}°C)`);

    // OpenTherm normalization
    const ot = normalizeBoilerTelemetry({ boiler_temp: 51.2, return_temp: 41.0, rel_mod_level: 42, flame: true, dhw_active: true, ch_pressure: 1.5 }, "opentherm");
    assert.equal(ot.flowTempC, 51.2);
    assert.equal(ot.dhwActive, true);
    assert.equal(ot.burnerOn, true);

    // Mock local EMS-ESP HTTP server
    let lastFlowPosted = null;
    const emsServer = http.createServer((req, res) => {
      if (req.url === "/api/boiler" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ curflowtemp: 50.2, rettemp: 40.8, curburnpow: 30, burngas: "on", wwactive: "off", syspress: 1.3 }));
      }
      if (req.url === "/api/boiler/selflowtemp" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          lastFlowPosted = JSON.parse(body).value;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => emsServer.listen(0, "127.0.0.1", r));
    const emsUrl = `http://127.0.0.1:${emsServer.address().port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-m3d-boiler-"));
    const db = new ThermostatDB(path.join(tmpDir, "b.db"));
    try {
      const bus = new BoilerBusService({
        getConfig: () => ({ bridges: { boilerBus: { enabled: true, protocol: "ems_esp", transport: "http", baseUrl: emsUrl, staleAfterSec: 60 } } }),
        db,
      });
      const tel = await bus.poll();
      assert.equal(tel.flowTempC, 50.2);
      assert.equal(tel.burnerOn, true);
      assert.equal(bus.getStatus().healthy, true);

      const cmd = await bus.setFlowTemperature(47);
      assert.equal(cmd.ok, true);
      assert.equal(lastFlowPosted, 47);

      // Fail-safe reversion when telemetry ages past staleAfterSec
      const future = Date.now() + 180 * 1000;
      const fsStatus = bus.getStatus(future);
      assert.equal(fsStatus.healthy, false);
      assert.equal(fsStatus.failSafeReverted, true);

      // Verify boiler telemetry persisted to SQLite boiler_telemetry table
      const rows = db.getBoilerTelemetrySince(Date.now() - 60000);
      assert.ok(rows.length >= 1);
      assert.equal(rows[0].flow_c, 50.2);
    } finally {
      await new Promise((r) => emsServer.close(r));
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses Glow CAD MQTT gas/elec, evaluates Solar PV thermal dumping, plans HP Legionella, and syncs Octopus GraphQL", async () => {
    const gas = parseGlowCadPayload("glow/CAD/SENSOR/gasmeter", JSON.stringify({
      gasmeter: { energy: { import: { day: 1.5, cumulative: 100.0, units: "m3" } } },
    }));
    assert.equal(gas.fuel, "gas");
    assert.ok(gas.dayKwh > 16.5 && gas.dayKwh < 17.0, `1.5 m3 should convert to ~16.78 kWh, got ${gas.dayKwh}`);

    const elec = parseGlowCadPayload("glow/CAD/SENSOR/electricitymeter", JSON.stringify({
      electricitymeter: { power: { value: 0.42, units: "kW", export: 2600 }, energy: { import: { day: 6.2 } } },
    }));
    assert.equal(elec.fuel, "electricity");
    assert.equal(elec.powerWatts, 420);
    assert.equal(elec.exportWatts, 2600);

    // Solar PV dump: active for heat pump, strictly skipped for gas boiler
    const hpDump = evaluateSolarPvDump({ exportWatts: 2600, indoorC: 20.0, targetC: 20.5, heatingSource: "heat_pump", solarCfg: { enabled: true, minExportWatts: 1200, maxBoostC: 1.5 } });
    assert.equal(hpDump.active, true);
    assert.equal(hpDump.boostC, 1.5);
    const gasDump = evaluateSolarPvDump({ exportWatts: 2600, indoorC: 20.0, targetC: 20.5, heatingSource: "gas_boiler", solarCfg: { enabled: true } });
    assert.equal(gasDump.active, false);

    // Heat-Pump weekly Legionella cycle picks cheapest/cleanest upcoming slot
    const leg = planHeatPumpLegionellaCycle({
      heatingSource: "heat_pump",
      lastCycleAt: Date.now() - 8 * 86400000,
      upcomingSlots: [
        { fromMs: 1000, unitRatePence: 35, gco2: 260 },
        { fromMs: 2000, unitRatePence: 9, gco2: 65 },
      ],
    });
    assert.equal(leg.due, true);
    assert.equal(leg.recommendedSlot.fromMs, 2000);

    // Octopus GraphQL sync with mocked fetch
    let callN = 0;
    const mockFetch = async () => ({
      ok: true,
      json: async () => (++callN === 1
        ? { data: { obtainKrakenToken: { token: "jwt_123" } } }
        : { data: { account: { electricityAgreements: [{ tariff: { tariffCode: "E-1R-AGILE-24-10-01-C" } }], gasAgreements: [{ tariff: { tariffCode: "G-1R-SILVER-24-10-01-C" } }] } } }),
    });
    const oct = await syncOctopusAccountTariffs({ apiKey: "sk_live_test", accountNumber: "A-1234", fetchImpl: mockFetch });
    assert.equal(oct.ok, true);
    assert.equal(oct.elecTariffCode, "E-1R-AGILE-24-10-01-C");
    assert.equal(oct.gasTariffCode, "G-1R-SILVER-24-10-01-C");
  });

  it("triggers 0-second Open Window shutoff from Home Assistant binary contact, redacts bridge secrets, and serves bridge HTTP API", async () => {
    let contactState = "on";
    const haServer = http.createServer((req, res) => {
      if (req.url === "/api/states/binary_sensor.living_window") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ entity_id: "binary_sensor.living_window", state: contactState, attributes: {} }));
      }
      if (req.url === "/api/states/person.rayan") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ entity_id: "person.rayan", state: "home", attributes: {} }));
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => haServer.listen(0, "127.0.0.1", r));
    const haUrl = `http://127.0.0.1:${haServer.address().port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-m3d-ha-"));
    const db = new ThermostatDB(path.join(tmpDir, "ha.db"));
    const matter = new MockMatter({ temperatureC: 19.5, targetC: 21.0, mode: "heat" });
    const weather = Object.assign(new EventEmitter(), {
      getData: () => ({ current: { tempC: 5 }, exposure: { solarGainActive: false, windHeatLossMultiplier: 1.0 }, hourly: [] }),
      refresh: async () => {},
    });
    const presence = Object.assign(new EventEmitter(), {
      getState: () => ({ isHome: true, phones: [] }),
      isAnyoneHome: () => true,
      poll: async () => ({ isHome: true }),
    });
    const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
    const app = createAppServer({ db, engine, matter, weather, presence });
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      engine.updateConfig({
        bridges: {
          mqtt: { password: "secret-mqtt-pw" },
          boilerBus: { apiToken: "secret-ems-tok" },
          octopus: { apiKey: "secret-oct-key" },
          ha: {
            enabled: true,
            baseUrl: haUrl,
            token: "secret-ha-llat",
            windowContactEntities: ["binary_sensor.living_window"],
            personEntities: ["person.rayan"],
          },
        },
      });

      // Verify ALL bridge secrets are redacted from public config!
      const pub = redactConfigSecrets(engine.getConfig());
      assert.equal(pub.bridges.mqtt.password, "");
      assert.equal(pub.bridges.mqtt.hasPassword, true);
      assert.equal(pub.bridges.boilerBus.apiToken, "");
      assert.equal(pub.bridges.boilerBus.hasApiToken, true);
      assert.equal(pub.bridges.octopus.apiKey, "");
      assert.equal(pub.bridges.octopus.hasApiKey, true);
      assert.equal(pub.bridges.ha.token, "");
      assert.equal(pub.bridges.ha.hasToken, true);

      // Poll HA -> binary window contact is ON -> 0-second Open Window shutoff!
      const ok = await engine.haBridge.poll();
      assert.equal(ok, true);
      const decOpen = engine.computeDecision(1, new Date(), { dryRun: true });
      assert.equal(decOpen.reasonCode, "open_window");
      assert.equal(decOpen.desiredMode, "off");

      // Close window -> immediate resume to normal heating!
      contactState = "off";
      await engine.haBridge.poll();
      const decClosed = engine.computeDecision(1, new Date(), { dryRun: true });
      assert.notEqual(decClosed.reasonCode, "open_window");

      // HTTP GET /api/bridges/status & POST /api/simulate/what-if
      const bRes = await fetch(`${baseUrl}/api/bridges/status`);
      assert.equal(bRes.status, 200);
      const bJson = await bRes.json();
      assert.equal(bJson.ha.connected, true);
      assert.equal(bJson.ha.persons["person.rayan"], true);

      const wiRes = await fetch(`${baseUrl}/api/simulate/what-if`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deltaTargetC: -0.5, flowTempC: 52, awaySetbackC: 15 }),
      });
      assert.equal(wiRes.status, 200);
    } finally {
      app.closeAll?.();
      app.server.closeAllConnections?.();
      await new Promise((r) => app.server.close(r));
      await new Promise((r) => haServer.close(r));
      engine.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries failed offline BoilerBus fail-safe resets, resets on bridge disable, and recovers persisted flow after crash (UH-AUD-06)", async () => {
    const db = new ThermostatDB(":memory:");
    try {
      const calls = [];
      let online = true;
      const st = { connected: true, available: true, nodeId: 1, temperatureC: 21.0, targetC: 17.5, mode: "off" };
      const mkEngine = () => {
        const matter = Object.assign(new EventEmitter(), {
          connected: true,
          nodeId: 1,
          getState: () => st,
          getAllNodes: () => [st],
          getAllSensors: () => [],
          setTargetTemperature: async () => ({ ok: true }),
          setSystemMode: async () => ({ ok: true }),
        });
        const dummy = Object.assign(new EventEmitter(), {
          getData: () => ({ current: { tempC: 8.0 } }),
          refresh() {},
          getState: () => ({ isHome: true }),
          poll: async () => ({}),
        });
        const eng = new HeatingAutomationEngine({ db, matter, weather: dummy, presence: dummy });
        eng.boilerBus.fetchImpl = async (_url, opts) => {
          const val = opts?.body ? JSON.parse(opts.body).value : null;
          calls.push({ val, online });
          if (!online) throw new Error("EHOSTUNREACH");
          return { ok: true, status: 200, json: async () => ({}) };
        };
        return eng;
      };

      const engine = mkEngine();
      engine.updateConfig({
        flatProfile: { boilerFlowTempC: 55 },
        bridges: {
          boilerBus: {
            enabled: true,
            transport: "http",
            baseUrl: "http://192.168.1.50",
            autoModulateFlow: true,
            minFlowC: 38,
            maxFlowC: 68,
            staleAfterSec: 60,
          },
        },
      });
      const t0 = Date.now();
      engine.boilerBus._ingest({ curflowtemp: 40, burngas: "off", curburnpow: 0, servicecode: "0H" }, t0);
      await engine.evaluateAndApply("idle");
      assert.equal(engine.boilerBus.lastCommandedFlowC, 38);
      assert.equal(db.getRuntimeState().boilerBusLastCommandedFlowC, 38, "Commanded 38°C flow must persist in runtime state");

      // 1. Offline stale check fails -> subsequent checkFailSafe when online MUST retry and succeed (resetting to 55°C)
      online = false;
      engine.boilerBus.checkFailSafe(t0 + 70000);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(engine.boilerBus.lastCommandedFlowC, 38, "Failed offline reset must retain lastCommandedFlowC=38 for retry");
      assert.equal(engine.boilerBus.pendingFailSafeReset, true);

      online = true;
      engine.boilerBus.checkFailSafe(t0 + 95000);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(engine.boilerBus.lastCommandedFlowC, null, "Recovered retry must clear lastCommandedFlowC");
      assert.equal(calls.at(-1)?.val, 55);
      assert.equal(db.getRuntimeState().boilerBusLastCommandedFlowC, null);

      // 2. Disabling bridges.boilerBus.enabled while pinned at 38°C resets hardware back to 55°C before stopping
      engine.boilerBus._ingest({ curflowtemp: 40, burngas: "off", curburnpow: 0, servicecode: "0H" }, t0 + 100000);
      await engine.evaluateAndApply("idle2");
      assert.equal(engine.boilerBus.lastCommandedFlowC, 38);

      const countBeforeDisable = calls.length;
      engine.updateConfig({ bridges: { boilerBus: { enabled: false } } });
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(calls.length > countBeforeDisable, "Disabling boilerBus must send hardware flow reset");
      assert.equal(calls.at(-1)?.val, 55);
      assert.equal(engine.boilerBus.lastCommandedFlowC, null);

      // 3. Crash recovery: persisted boilerBusLastCommandedFlowC=38 hydrates on restart and resets on checkFailSafe
      engine.updateConfig({ bridges: { boilerBus: { enabled: true, autoModulateFlow: true } } });
      await engine.evalChain;
      db.saveRuntimeState({ ...db.getRuntimeState(), boilerBusLastCommandedFlowC: 38 });
      const crashedEngine = mkEngine();
      assert.equal(crashedEngine.boilerBus.lastCommandedFlowC, 38);
      crashedEngine.boilerBus.checkFailSafe(t0 + 300000);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(crashedEngine.boilerBus.lastCommandedFlowC, null);
      assert.equal(calls.at(-1)?.val, 55);

      // 4. Disabled while EMS-ESP is offline: periodic evaluateAndApply("tick") retries reset once EMS-ESP recovers
      crashedEngine.boilerBus._ingest({ curflowtemp: 40, burngas: "off", curburnpow: 0, servicecode: "0H" }, t0 + 310000);
      await crashedEngine.evaluateAndApply("idle3");
      assert.equal(crashedEngine.boilerBus.lastCommandedFlowC, 38);
      online = false;
      crashedEngine.updateConfig({ bridges: { boilerBus: { enabled: false } } });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(crashedEngine.boilerBus.lastCommandedFlowC, 38);
      assert.equal(crashedEngine.boilerBus.pendingFailSafeReset, true);

      online = true;
      crashedEngine.boilerBus._lastFailSafeAttemptAt = t0 - 60000;
      await crashedEngine.evaluateAndApply("tick");
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(crashedEngine.boilerBus.lastCommandedFlowC, null, "Offline disable must complete 55°C reset on later tick once online");

      // 5. Real TCP MQTT crash recovery & MQTT-only bridge disable flush 55°C reset cleanly
      const broker = createMockMqttBroker();
      await new Promise((r) => broker.server.listen(0, "127.0.0.1", r));
      const mPort = broker.server.address().port;
      try {
        const dbMq = new ThermostatDB(":memory:");
        dbMq.saveConfig({
          flatProfile: { boilerFlowTempC: 55 },
          bridges: {
            mqtt: { enabled: true, host: "127.0.0.1", port: mPort },
            boilerBus: { enabled: true, transport: "mqtt", baseUrl: "", autoModulateFlow: false, minFlowC: 38, maxFlowC: 68 },
          },
        });
        dbMq.saveRuntimeState({ boilerBusLastCommandedFlowC: 38 });
        const mqEng = new HeatingAutomationEngine({
          db: dbMq,
          matter: crashedEngine.matter,
          weather: crashedEngine.weather,
          presence: crashedEngine.presence,
        });
        mqEng.startBridges();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(mqEng.boilerBus.lastCommandedFlowC, null, "MQTT crash recovery must reset 38°C -> 55°C once MQTT connects");
        assert.equal(broker.receivedPublishes.at(-1)?.payload, "55");

        // Command 38°C over MQTT, then disable ONLY bridges.mqtt.enabled -> must flush 55°C before disconnecting
        broker.receivedPublishes.length = 0;
        mqEng.timer = setInterval(() => {}, 60000);
        mqEng.timer.unref();
        mqEng.updateConfig({ bridges: { boilerBus: { autoModulateFlow: true } } });
        await new Promise((r) => setTimeout(r, 60));
        mqEng.boilerBus._ingest({ curflowtemp: 40, burngas: "off", curburnpow: 0, servicecode: "0H" }, Date.now());
        await mqEng.evaluateAndApply("idle_mqtt");
        assert.equal(mqEng.boilerBus.lastCommandedFlowC, 38);
        mqEng.updateConfig({ bridges: { mqtt: { enabled: false } } });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(mqEng.boilerBus.lastCommandedFlowC, null);
        assert.equal(broker.receivedPublishes.at(-1)?.payload, "55", "Disabling bridges.mqtt must flush 55°C fail-safe reset first");
        clearInterval(mqEng.timer);
        mqEng.stopBridges();
        dbMq.close();
      } finally {
        await broker.close();
      }
    } finally {
      db.close();
    }
  });

  it("prunes removed HA entities, tolerates per-entity 404s, resyncs on WS auth_ok, and expires stale HA overrides after 60m (UH-AUD-07)", async () => {
    const db = new ThermostatDB(":memory:");
    try {
      const st = { connected: true, available: true, nodeId: 1, temperatureC: 19.0, targetC: 21.0, mode: "heat" };
      const matter = Object.assign(new EventEmitter(), { connected: true, nodeId: 1, getState: () => st, getAllNodes: () => [st], getAllSensors: () => [] });
      const dummy = Object.assign(new EventEmitter(), {
        getData: () => ({ current: { tempC: 5.0 } }),
        refresh() {},
        getState: () => ({ isHome: false, effectiveState: "away" }),
        poll: async () => ({}),
      });
      const engine = new HeatingAutomationEngine({ db, matter, weather: dummy, presence: dummy });

      let lastWs = null;
      class MockWs {
        constructor(url) { this.url = url; this.handlers = {}; lastWs = this; }
        addEventListener(ev, fn) { (this.handlers[ev] ||= []).push(fn); }
        send() {}
        close() { (this.handlers.close || []).forEach((fn) => fn()); }
        emit(ev, payload) { (this.handlers[ev] || []).forEach((fn) => fn(payload)); }
      }
      engine.haBridge.WebSocketImpl = MockWs;

      const entityStates = {
        "binary_sensor.faulty_win": { status: 200, state: "on" },
        "person.guest": { status: 200, state: "home" },
        "person.rayan": { status: 200, state: "not_home" },
      };
      let haReachable = true;
      engine.haBridge.fetchImpl = async (url) => {
        if (!haReachable) throw new Error("ECONNREFUSED");
        const id = decodeURIComponent(url.split("/api/states/")[1]);
        const entry = entityStates[id] || { status: 404 };
        return {
          ok: entry.status === 200,
          status: entry.status,
          json: async () => ({ entity_id: id, state: entry.state, attributes: {} }),
        };
      };

      const t0 = Date.now();
      engine.updateConfig({
        bridges: {
          ha: {
            enabled: true,
            baseUrl: "http://192.168.1.10:8123",
            token: "tok",
            windowContactEntities: ["binary_sensor.faulty_win"],
            personEntities: ["person.guest", "person.rayan"],
          },
        },
      });
      await engine.haBridge.poll();
      assert.equal(engine.computeDecision(1, t0, { dryRun: true }).reasonCode, "open_window");
      assert.equal(engine.getEffectivePresenceState(t0).effectiveState, "home");

      // 1. Single-entity 404 clears that stale entity without aborting remaining entities
      entityStates["binary_sensor.faulty_win"] = { status: 404 };
      entityStates["person.rayan"] = { status: 200, state: "home" };
      const pollOk = await engine.haBridge.poll();
      assert.equal(pollOk, true);
      assert.equal(engine.haBridge.isAnyWindowContactOpen(t0 + 1000), false);
      assert.equal(engine.haBridge.personHomeStates.get("person.rayan"), true);

      // 2. Removing configured entities in updateConfig immediately unlatches open_window & guest presence
      entityStates["binary_sensor.faulty_win"] = { status: 200, state: "on" };
      entityStates["person.rayan"] = { status: 200, state: "not_home" };
      await engine.haBridge.poll();
      assert.equal(engine.computeDecision(1, t0 + 2000, { dryRun: true }).reasonCode, "open_window");

      engine.updateConfig({
        bridges: {
          ha: {
            windowContactEntities: [],
            personEntities: ["person.rayan"],
          },
        },
      });
      assert.notEqual(engine.computeDecision(1, t0 + 3000, { dryRun: true }).reasonCode, "open_window");
      assert.equal(engine.getEffectivePresenceState(t0 + 3000).effectiveState, "away");

      // 3. WebSocket auth_ok immediately triggers poll() resync for transitions missed while disconnected
      engine.updateConfig({
        bridges: {
          ha: {
            windowContactEntities: ["binary_sensor.faulty_win"],
            personEntities: ["person.rayan"],
          },
        },
      });
      entityStates["binary_sensor.faulty_win"] = { status: 200, state: "off" };
      engine.haBridge.openContactEntities.add("binary_sensor.faulty_win");
      engine.haBridge.stopped = false;
      engine.haBridge._connectWebSocket();
      assert.ok(lastWs);
      lastWs.emit("message", { data: JSON.stringify({ type: "auth_ok" }) });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(engine.haBridge.isAnyWindowContactOpen(Date.now()), false, "WS auth_ok must resync missed window closure");

      // 4. 60-minute continuous HA outage fail-safe releases stale open-window & presence and logs warning event
      const outageStart = Date.now();
      engine.haBridge.ingestEntityState({ entity_id: "binary_sensor.faulty_win", state: "on" }, outageStart);
      engine.haBridge.ingestEntityState({ entity_id: "person.rayan", state: "home" }, outageStart);
      haReachable = false;
      lastWs.close();
      await engine.haBridge.poll();
      assert.equal(engine.haBridge.connected, false);
      assert.equal(engine.haBridge.wsConnected, false);

      // At +30m (< 60m), state is still held
      assert.equal(engine.haBridge.isAnyWindowContactOpen(outageStart + 30 * 60000), true);
      // At +61m (> 60m), stale overrides auto-release and log a warning event
      assert.equal(engine.computeDecision(1, outageStart + 61 * 60000, { dryRun: true }).reasonCode !== "open_window", true);
      assert.equal(engine.getEffectivePresenceState(outageStart + 61 * 60000).effectiveState, "away");
      const warnEvents = db.getRecentEvents(10).filter((e) => e.title.includes("Home Assistant bridge stale states released"));
      assert.equal(warnEvents.length, 1, "Expected one-time warning event when stale HA states auto-release after 60m");

      // 5. Half-open zombie WebSocket (wsConnected=true without TCP FIN while HTTP poll is offline >60m) ALSO auto-releases
      const zombieStart = outageStart + 120 * 60000;
      engine.haBridge.ingestEntityState({ entity_id: "binary_sensor.faulty_win", state: "on" }, zombieStart);
      engine.haBridge.wsConnected = true;
      engine.haBridge.connected = false;
      assert.equal(engine.haBridge.isAnyWindowContactOpen(zombieStart + 61 * 60000), false, "Zombie half-open WS must expire after 60m when HTTP is down");
      assert.equal(engine.haBridge.wsConnected, false);
      engine.haBridge.stop();
    } finally {
      db.close();
    }
  });

  it("blocks DNS-rebound .lan / .local non-LAN IPs on MqttClient and HomeAssistantBridge WebSocket (UH-AUD-27)", async () => {
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const metadataLookup = async () => [{ address: "169.254.169.254", family: 4 }];

    // 1. MqttClient refuses to open socket or transmit credentials when rebind.lan resolves to public IP
    const mqErrors = [];
    const mq = new MqttClient({
      host: "rebind.lan",
      port: 1883,
      username: "u",
      password: "secret",
      allowRemote: false,
      lookupImpl: publicLookup,
    });
    mq.on("error", (err) => mqErrors.push(err.message));
    mq.connect();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mq.socket, null, "MqttClient must never open TCP socket to DNS-rebound public IP");
    assert.equal(mqErrors.length, 1);
    assert.match(mqErrors[0], /Blocked non-local resolved IP "93\.184\.216\.34"/);
    mq.disconnect();

    // 2. HomeAssistantBridge refuses to instantiate WebSocket when ha.local resolves to 169.254.169.254
    let wsOpened = false;
    class SpyWs {
      constructor() { wsOpened = true; }
      addEventListener() {}
      close() {}
    }
    const ha = new HomeAssistantBridge({
      WebSocketImpl: SpyWs,
      lookupImpl: metadataLookup,
      getConfig: () => ({
        bridges: {
          ha: {
            enabled: true,
            allowRemote: false,
            baseUrl: "http://ha.local:8123",
            token: "llat-secret",
          },
        },
      }),
    });
    ha.stopped = false;
    ha._connectWebSocket();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(wsOpened, false, "HomeAssistantBridge must never open WebSocket when .local resolves to 169.254.169.254");
    assert.match(ha.lastError || "", /Blocked non-local resolved IP "169\.254\.169\.254"/);
    ha.stop();
  });

  it("normalizes OpenTherm string flags, delivers minChKw on active 0% modulation flame, and ignores normal Worcester service codes (UH-AUD-14)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      // 1. OpenTherm string "off" / "0" / "false" flags must never coerce to true
      const otStr = normalizeBoilerTelemetry({
        boiler_temp: 48,
        return_temp: 38,
        rel_mod_level: 45,
        flame: "on",
        dhw_mode: "off",
        ch_mode: "on",
        fault: "off",
      }, "opentherm");
      assert.equal(otStr.burnerOn, true);
      assert.equal(otStr.dhwActive, false, 'OpenTherm dhw_mode: "off" must normalize to false');
      assert.equal(otStr.heatingActive, true);
      assert.equal(otStr.faultCode, null, 'OpenTherm fault: "off" must normalize to null');
      const otStrKw = estimateNetHeatingPowerKw(
        { indoor_c: 19.5, target_c: 21, mode: "heat", heating_inferred: 1 },
        { boilerTelemetry: otStr }
      );
      assert.ok(otStrKw > 10.0 && otStrKw < 13.5, `Expected ~11.7 kW active OpenTherm CH output, got ${otStrKw}`);

      // 2. OpenTherm v2.2 MsgID 17: rel_mod_level = 0% with active CH flame means firing at minChKw (~2.84 kW net), NOT 0 kW!
      const otMin = normalizeBoilerTelemetry({
        boiler_temp: 42,
        return_temp: 34,
        rel_mod_level: 0,
        flame: true,
        dhw_active: false,
        ch_active: true,
      }, "opentherm");
      const otMinKw = estimateNetHeatingPowerKw(
        { indoor_c: 20.5, target_c: 21, mode: "heat", heating_inferred: 1 },
        { boilerTelemetry: otMin }
      );
      assert.ok(otMinKw >= 2.5 && otMinKw <= 3.1, `Expected minChKw * eff (~2.84 kW) on active 0% OT flame, got ${otMinKw}`);

      // Whereas flame: "off" (or false) at rel_mod_level: 0 (or residual non-zero) MUST return 0 kW
      const otOff = normalizeBoilerTelemetry({
        boiler_temp: 38,
        return_temp: 34,
        rel_mod_level: 15,
        flame: "off",
        dhw_mode: "off",
        ch_mode: "on",
      }, "opentherm");
      assert.equal(otOff.burnerOn, false);
      assert.equal(estimateNetHeatingPowerKw({ indoor_c: 19, target_c: 21, mode: "heat", heating_inferred: 1 }, { boilerTelemetry: otOff }), 0);

      // OpenTherm gateways omitting MsgID 17 (rel_mod_level -> modulationPct: null) with active CH flame must still deliver >= minChKw * eff
      const otNoMod = normalizeBoilerTelemetry({
        boiler_temp: 48,
        return_temp: 39,
        flame: 1,
        ch_active: 1,
        dhw_active: 0,
      }, "opentherm");
      assert.equal(otNoMod.modulationPct, null);
      assert.equal(otNoMod.burnerOn, true);
      const otNoModKw = estimateNetHeatingPowerKw(
        { indoor_c: 21.4, target_c: 21.0, outdoor_c: 3.0, mode: "heat", heating_inferred: 0 },
        { boilerTelemetry: otNoMod }
      );
      assert.ok(otNoModKw >= 2.5, `Active OT flame without MsgID 17 must deliver >= minChKw * eff, got ${otNoModKw} kW`);

      // 3. Normal Worcester Bosch / Buderus operating service codes (including boot "---" & "~H") map to faultCode: null, while "EA" reports fault
      const svc = new BoilerBusService({
        db,
        getConfig: () => ({ bridges: { boilerBus: { enabled: true, protocol: "ems_esp" } } }),
      });
      const t0 = Date.UTC(2026, 0, 15, 10, 0, 0);
      const normalCodes = ["0H", "=H", "-H", "~H", "0A", "0C", "0E", "0L", "0P", "0U", "0Y", "200", "201", "202", "203", "204", "205", "208", "305", "---"];
      normalCodes.forEach((code, idx) => {
        const norm = svc._ingest({ curflowtemp: 48, rettemp: 39, burngas: "on", curburnpow: 25, heatingactive: "on", wwactive: "off", servicecode: code }, t0 + idx * 1000);
        assert.equal(norm.faultCode, null, `Normal EMS service code "${code}" must not be classified as a fault`);
      });
      assert.equal(db.getBoilerTelemetrySince(t0 - 1000).length, 1, "Cycling normal service codes within 30s must not bypass DB throttle");

      const realFault = svc._ingest({ curflowtemp: 35, burngas: "off", curburnpow: 0, servicecode: "EA" }, t0 + 20000);
      assert.equal(realFault.faultCode, "EA");
      assert.equal(db.getBoilerTelemetrySince(t0 - 1000).length, 2, "Genuine EA fault transition must persist immediately");
    } finally {
      db.close();
    }
  });

  it("prevents HA binary window contacts from polluting thermal_samples cooldown physics and syncs eMPC/modulation/watchdog state (UH-AUD-30)", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const t0 = Date.now();
      const st = { nodeId: 1, connected: true, available: true, temperatureC: 21.0, targetC: 21.0, humidityPct: 50, mode: "heat", lastTempReportAt: t0 };
      const engine = new HeatingAutomationEngine({
        db,
        matter: Object.assign(new EventEmitter(), { connected: true, getState: () => st, getAllNodes: () => [st], getAllSensors: () => [] }),
        weather: Object.assign(new EventEmitter(), { getData: () => ({ current: { tempC: 2.0, windKmh: 10 }, upcoming: [] }), refresh() {} }),
        presence: Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll() {} }),
      });
      engine.updateConfig({ bridges: { ha: { enabled: true, windowContactEntities: ["binary_sensor.win"] } } });

      // Start an in-flight cooldown tracker BEFORE window opens, then open HA window contact during rapid -1.4°C draught
      engine.updateThermalLearning({ temperatureC: 21.2, targetC: 19.0, mode: "off" }, t0 - 10 * 60000);
      assert.ok(engine.thermalTracker, "Pre-window passive cooldown tracker should be armed");

      engine.haBridge.ingestEntityState({ entity_id: "binary_sensor.win", state: "on" }, t0);
      engine.updateThermalLearning({ temperatureC: 21.0, targetC: 21.0, mode: "off" }, t0);
      engine.updateThermalLearning({ temperatureC: 19.6, targetC: 21.0, mode: "off" }, t0 + 40 * 60000);

      assert.equal(engine.thermalTracker, null, "HA open window must clear in-flight thermalTracker");
      assert.equal(
        db.getThermalSamplesSince(t0 - 3600000, "cooldown").length,
        0,
        "HA binary window draught must record ZERO polluted cooldown samples"
      );

      const dec = engine.computeDecision(1, t0, { dryRun: true });
      assert.equal(dec.reasonCode, "open_window");
      const plan = engine.computeEmpcPlan(1, { now: t0, mutateCache: false });
      assert.equal(plan.forecastMode, "open_window");
      const steps = engine.buildEmpcHorizonSteps(1, { now: t0, horizonHours: 12 });
      assert.equal(steps[0].maxU, 0, "First eMPC horizon step must enforce maxU=0 during HA open window");

      const mod = engine.getBoilerModulationState({ ...st, targetC: 22.0 }, 1);
      assert.equal(mod.regime, "off");
      assert.equal(mod.regimeLabel, "Paused");

      // Boiler fault watchdog must also remain silent while HA window contact is open
      st.temperatureC = 19.0;
      st.targetC = 22.0;
      engine.evaluateWatchdogs(t0);
      engine.evaluateWatchdogs(t0 + 60 * 60000);
      assert.equal(engine.getWatchdogStatus(t0 + 60 * 60000).boilerFaults.length, 0);
    } finally {
      db.close();
    }
  });

  it("detects EMS-ESP physical bus disconnect (loose cable while Wi-Fi stays online), notifies user, raises watchdog banner, and clears on reconnect", async () => {
    let busState = "connected";
    let httpUp = true;
    let flowC = 46.2;
    const emsServer = http.createServer((req, res) => {
      if (!httpUp) {
        res.writeHead(503);
        return res.end("offline");
      }
      if (req.url === "/api/system/info" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          bus: {
            busStatus: busState,
            busProtocol: "HT3",
            busRxLineQuality: busState === "connected" ? 100 : 0,
            busTxLineQuality: busState === "connected" ? 100 : 0,
          },
        }));
      }
      if (req.url === "/api/boiler" && req.method === "GET") {
        // Real EMS-ESP continues serving cached stale /api/boiler JSON even when physical EMS bus is disconnected
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          curflowtemp: flowC,
          curburnpow: 34,
          burngas: "on",
          heatingactive: "on",
          tapwateractive: "off",
          syspress: 1.1,
          servicecode: " --",
        }));
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => emsServer.listen(0, "127.0.0.1", r));
    const emsUrl = `http://127.0.0.1:${emsServer.address().port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-ems-bus-disc-"));
    const db = new ThermostatDB(path.join(tmpDir, "bus.db"));
    const notificationsSent = [];
    try {
      const st = { available: true, temperatureC: 21.0, targetC: 21.5, mode: "heat", humidityPct: 45 };
      const matter = {
        getState: () => ({ ...st, nodeId: 1 }),
        getAllNodes: () => [{ ...st, nodeId: 1 }],
        getAllSensors: () => [],
        getNodeState: () => ({ ...st, nodeId: 1 }),
        setHeatingSetpoint: async () => ({ ok: true }),
        setSystemMode: async () => ({ ok: true }),
        on: () => {},
      };
      const engine = new HeatingAutomationEngine({
        db,
        matter,
        weather: { getData: () => ({ current: { tempC: 7, humidityPct: 75, windKmh: 10 }, upcoming: [] }) },
        presence: { getState: () => ({ isHome: true }) },
        notifications: { notify: (n) => { notificationsSent.push(n); return { sent: true }; } },
      });
      engine.config.bridges.boilerBus.enabled = true;
      engine.config.bridges.boilerBus.protocol = "ems_esp";
      engine.config.bridges.boilerBus.transport = "http";
      engine.config.bridges.boilerBus.baseUrl = emsUrl;
      engine.config.bridges.boilerBus.staleAfterSec = 60;

      // 1. Healthy poll succeeds and watchdog is clean
      const ok1 = await engine.boilerBus.poll();
      assert.equal(ok1.flowTempC, 46.2);
      assert.equal(engine.boilerBus.getStatus().healthy, true);
      assert.equal(engine.boilerBus.getStatus().busDisconnected, false);
      assert.equal(engine.getWatchdogStatus().boilerBusAlert, null);
      assert.equal(notificationsSent.length, 0);

      // 2. Simulate loose 3.3V wire: ESP32 Wi-Fi still answers /api/boiler 200 OK with frozen data,
      //    but /api/system/info reports busStatus="disconnected"
      busState = "disconnected";
      const rowsBefore = db.getBoilerTelemetrySince(0).length;
      const pollDown = await engine.boilerBus.poll();
      assert.equal(pollDown, null, "Must refuse to ingest frozen cached /api/boiler data when EMS bus is disconnected");
      assert.equal(db.getBoilerTelemetrySince(0).length, rowsBefore, "Must not log bogus telemetry rows while bus is disconnected");

      const stDown = engine.boilerBus.getStatus();
      assert.equal(stDown.healthy, false);
      assert.equal(stDown.busDisconnected, true);
      assert.equal(stDown.failSafeReverted, true);
      assert.match(stDown.lastError, /EMS bus disconnected/i);

      // Notification & Watchdog Banner both fire immediately
      assert.equal(notificationsSent.length, 1);
      assert.equal(notificationsSent[0].eventType, "boilerFault");
      assert.equal(notificationsSent[0].title, "Boiler EMS Bus Disconnected");
      assert.equal(notificationsSent[0].severity, "warning");
      assert.equal(notificationsSent[0].dedupeKey, "boiler_bus_failsafe");

      const wdDown = engine.getWatchdogStatus();
      assert.equal(wdDown.hasActiveAlert, true);
      assert.ok(wdDown.boilerBusAlert);
      assert.equal(wdDown.boilerBusAlert.busDisconnected, true);

      // 3. Re-seat wire: busStatus returns to "connected" -> recovers cleanly & sends recovery notification
      busState = "connected";
      flowC = 44.5;
      const okBack = await engine.boilerBus.poll();
      assert.equal(okBack.flowTempC, 44.5);
      assert.equal(engine.boilerBus.getStatus().healthy, true);
      assert.equal(engine.boilerBus.getStatus().busDisconnected, false);
      assert.equal(engine.getWatchdogStatus().boilerBusAlert, null);
      assert.equal(notificationsSent.length, 2);
      assert.equal(notificationsSent[1].title, "Boiler Controller Reconnected");
      assert.equal(notificationsSent[1].severity, "info");

      // 4. Total ESP32 Wi-Fi / power loss (HTTP 503 + staleAfterSec elapsed) -> notifies & raises watchdog alert
      httpUp = false;
      const pollOffline = await engine.boilerBus.poll();
      assert.equal(pollOffline, null);
      const staleNow = Date.now() + 120 * 1000;
      const fsOutage = engine.boilerBus.checkFailSafe(staleNow);
      assert.equal(fsOutage.healthy, false);
      assert.equal(fsOutage.reverted, true);
      assert.equal(notificationsSent.length, 3);
      assert.equal(notificationsSent[2].title, "Boiler Controller Disconnected");
      assert.match(notificationsSent[2].message, /HTTP 503/);
      const wdOutage = engine.getWatchdogStatus(staleNow);
      assert.equal(wdOutage.hasActiveAlert, true);
      assert.equal(wdOutage.boilerBusAlert.busDisconnected, false);
    } finally {
      db.close();
      await new Promise((r) => emsServer.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces startup grace window, jitter-tolerant 30s HTTP persist throttle, rich Greenstar 4000 parsing, hydronic conservation, and single-source slot aggregation", () => {
    const db = new ThermostatDB(":memory:");
    try {
      let transport = "http";
      const svc = new BoilerBusService({
        db,
        getConfig: () => ({
          bridges: {
            boilerBus: {
              enabled: true,
              protocol: "ems_esp",
              transport,
              pollIntervalSec: 30,
              staleAfterSec: 90,
            },
          },
        }),
      });
      const failsafes = [];
      svc.on("failsafe", (ev) => failsafes.push(ev));

      // 1. Bug #2 regression: during initial startup grace window (< 22.5s), checkFailSafe returns warmingUp without firing failsafe!
      const bootTs = Date.UTC(2026, 11, 30, 14, 0, 0);
      svc.startedAt = bootTs;
      const warm = svc.checkFailSafe(bootTs + 500);
      assert.equal(warm.healthy, false);
      assert.equal(warm.reverted, false);
      assert.equal(warm.warmingUp, true);
      assert.equal(failsafes.length, 0, "Startup grace must suppress spurious boot disconnect alerts");

      // After grace expires (> 22.5s) with still no telemetry -> trips failsafe normally
      const afterGrace = svc.checkFailSafe(bootTs + 25000);
      assert.equal(afterGrace.healthy, false);
      assert.equal(afterGrace.reverted, true);
      assert.equal(failsafes.length, 1);

      // 2. Bug #3 regression: 30s HTTP polls with -50ms jitter (29,950ms apart) all persist cleanly instead of dropping every 2nd row
      const t0 = bootTs + 30000;
      const baseRaw = {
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
        dhw: { gasmeter: 3155.4, nrg: 0.42 },
      };
      const normFire = svc._ingest(baseRaw, t0);
      svc._ingest(baseRaw, t0 + 29950);
      svc._ingest(baseRaw, t0 + 59900);
      assert.equal(db.getBoilerTelemetrySince(t0 - 1000).length, 3, "30s HTTP polls arriving at 29.95s jitter must all persist");

      // Rich Greenstar 4000 fields parsed accurately, while standby exhausttemp=0 sanitizes to null
      assert.equal(normFire.selFlowTempC, 54);
      assert.equal(normFire.exhaustTempC, 23.7);
      assert.equal(normFire.pumpModPct, 85);
      assert.equal(normFire.gasMeterHeatKwh, 23825.3);
      assert.equal(normFire.gasMeterDhwKwh, 3155.4);
      assert.equal(normFire.nrgHeatKwh, 1.74);
      assert.equal(normFire.nrgDhwKwh, 0.42);
      assert.equal(normFire.heatStarts, 21638);

      const normIdle = normalizeBoilerTelemetry({
        curflowtemp: 34.0,
        exhausttemp: 0,
        burngas: "off",
        curburnpow: 0,
        heatingactive: "off",
        tapwateractive: "off",
        servicecode: " --",
      }, "ems_esp");
      assert.equal(normIdle.exhaustTempC, null, "Standby exhausttemp=0 must sanitize to null");

      // MQTT transport retains strict 30s throttle on unchanged state
      transport = "mqtt";
      svc._ingest(baseRaw, t0 + 59900 + 25000);
      assert.equal(db.getBoilerTelemetrySince(t0 - 1000).length, 3, "MQTT unchanged state within 30s must stay throttled");

      // 3. Hydronic emitter 1st-order buffer strictly conserves cycle energy while smoothing 7.36 kW bursts
      let qEmit = 0;
      let peakEmit = 0;
      let lastCycleEnergy = 0;
      const dtHr = 30 / 3600;
      for (let cyc = 0; cyc < 20; cyc++) {
        let cycEnergy = 0;
        for (let step = 0; step < 29; step++) { // 29 * 30s = 14.5m cycle (9 steps ON = 4.5m, 20 steps OFF = 10m)
          const burnerKw = step < 9 ? 7.36 : 0;
          const s = stepHydronicEmitterKw(qEmit, burnerKw, dtHr, DEFAULT_HYDRONIC_TAU_HOURS);
          qEmit = s.nextEmitKw;
          if (qEmit > peakEmit) peakEmit = qEmit;
          cycEnergy += s.avgEmitKw * dtHr;
        }
        lastCycleEnergy = cycEnergy;
      }
      const exactBurnerCycleKwh = 7.36 * (4.5 / 60);
      assert.ok(
        Math.abs(lastCycleEnergy - exactBurnerCycleKwh) / exactBurnerCycleKwh < 0.005,
        `Hydronic buffer must conserve cycle energy within 0.5% (${lastCycleEnergy.toFixed(4)} vs ${exactBurnerCycleKwh.toFixed(4)})`
      );
      assert.ok(peakEmit < 4.5, `Hydronic lag must attenuate 7.36 kW TPI burst peaks (got ${peakEmit.toFixed(2)} kW)`);

      // 4. Single-source aggregateBoilerTelemetrySlots(): nrg_heat_kwh cross-check, midnight reset safety & OpenTherm 0% flame
      const SLOT_MS = 30 * 60 * 1000;
      const slot0 = Date.UTC(2026, 11, 30, 12, 0, 0);
      const slot1 = slot0 + SLOT_MS;
      const btRows = [];
      // Slot 0: 9 min @ 34% (net ~1.11 kWh), nrg_heat_kwh cleanly tracks +1.10 kWh across 60 rows with 2 heat_starts
      for (let k = 0; k < 60; k++) {
        const on = k < 18;
        btRows.push({
          ts: slot0 + k * 30000,
          flow_c: on ? 53.3 : 35.0,
          exhaust_c: on ? 23.7 : null,
          mod_pct: on ? 34 : 0,
          heating_active: on ? 1 : 0,
          dhw_active: 0,
          nrg_heat_kwh: 1.20 + Math.min(18, k) * (1.10 / 18),
          heat_starts: 21638 + (k >= 10 ? 2 : (k >= 1 ? 1 : 0)),
        });
      }
      // Slot 1: midnight reset of nrg_heat_kwh (2.30 -> 0.00 -> 0.55) across 4.5 min burn
      for (let k = 0; k < 60; k++) {
        const on = k >= 20 && k < 29;
        const nrg = k < 10 ? 2.30 : (k < 20 ? 0.00 : Math.min(9, k - 20) * (0.55 / 9));
        btRows.push({
          ts: slot1 + k * 30000,
          flow_c: on ? 52.0 : 33.0,
          mod_pct: on ? 34 : 0,
          heating_active: on ? 1 : 0,
          dhw_active: 0,
          nrg_heat_kwh: nrg,
          heat_starts: 21640 + (k >= 21 ? 1 : 0),
        });
      }
      const agg = aggregateBoilerTelemetrySlots(btRows, {
        energyCfg: { boiler: { preset: "worcester_greenstar_4000_25" } },
        protocol: "ems_esp",
      });
      const s0 = agg.get(slot0);
      const s1 = agg.get(slot1);
      assert.equal(s0.energySource, "nrg_counter");
      assert.ok(Math.abs(s0.chNetKwhEst - 1.10) < 0.08, `Expected nrg_counter net ~1.10 kWh, got ${s0.chNetKwhEst}`);
      assert.ok(s0.chKwhEst > s0.chNetKwhEst, "Gross chKwhEst must exceed net chNetKwhEst");
      assert.equal(s0.heatStartsDelta, 2);
      assert.equal(s0.avgExhaustC, 23.7);
      assert.equal(s1.energySource, "nrg_counter", "Midnight nrg_heat_kwh reset must ignore negative drop cleanly");
      assert.ok(s1.chNetKwhEst >= 0.45 && s1.chNetKwhEst <= 0.65, `Expected post-midnight net ~0.55 kWh, got ${s1.chNetKwhEst}`);
      assert.equal(s1.heatStartsDelta, 1);

      // OpenTherm 0% modulation with heating_active=1 integrates minChKw (~3 kW * 0.5h = ~1.5 kWh gross)
      const otRows = Array.from({ length: 60 }, (_, k) => ({
        ts: slot0 + k * 30000,
        flow_c: 44,
        mod_pct: 0,
        heating_active: 1,
        dhw_active: 0,
      }));
      const otAgg = aggregateBoilerTelemetrySlots(otRows, { protocol: "opentherm" }).get(slot0);
      assert.ok(otAgg.chKwhEst >= 1.3 && otAgg.chKwhEst <= 1.7, `OpenTherm 0% active flame must integrate minChKw, got ${otAgg.chKwhEst}`);
    } finally {
      db.close();
    }
  });

  it("tracks CH/DHW burn durations, flow-weighted DHW condensing efficiency, in-progress slot coverage, and untilTs bounds", () => {
    const db = new ThermostatDB(":memory:");
    try {
      const SLOT_MS = 30 * 60 * 1000;
      const slot0 = Date.UTC(2026, 11, 30, 15, 0, 0);
      const slot1 = slot0 + SLOT_MS;
      const btRows = [];
      // Slot 0: pure 15-min DHW condensing run at 48°C flow, 42% mod (Greenstar 4000), nrg_dhw_kwh +2.40 kWh
      for (let k = 0; k < 60; k++) {
        const dhwOn = k >= 10 && k < 40;
        const ts = slot0 + k * 30000;
        const nrgDhw = 10.0 + Math.max(0, Math.min(30, k - 10)) * (2.40 / 30);
        const row = {
          ts,
          flow_c: dhwOn ? 48.0 : 32.0,
          mod_pct: dhwOn ? 42 : 0,
          heating_active: 0,
          dhw_active: dhwOn ? 1 : 0,
          nrg_dhw_kwh: nrgDhw,
        };
        btRows.push(row);
        db.insertBoilerTelemetry({
          ts,
          flowTempC: row.flow_c,
          modulationPct: row.mod_pct,
          heatingActive: false,
          dhwActive: dhwOn,
          nrgDhwKwh: nrgDhw,
        });
      }
      // Slot 1: 8 minutes elapsed (in-progress current slot), 4 minutes CH burn
      for (let k = 0; k < 16; k++) {
        const chOn = k < 8;
        const ts = slot1 + k * 30000;
        const row = {
          ts,
          flow_c: chOn ? 52.0 : 35.0,
          mod_pct: chOn ? 30 : 0,
          heating_active: chOn ? 1 : 0,
          dhw_active: 0,
          nrg_heat_kwh: 5.0 + Math.min(8, k) * (0.45 / 8),
        };
        btRows.push(row);
        db.insertBoilerTelemetry({
          ts,
          flowTempC: row.flow_c,
          modulationPct: row.mod_pct,
          heatingActive: chOn,
          dhwActive: false,
          nrgHeatKwh: row.nrg_heat_kwh,
        });
      }

      // SQLite untilTs upper bound strictly excludes rows >= slot1
      const slot0Only = db.getBoilerTelemetrySince(slot0, 2000, slot1);
      assert.equal(slot0Only.length, 60);
      assert.ok(slot0Only.every((r) => r.ts < slot1));

      const agg = aggregateBoilerTelemetrySlots(btRows, {
        energyCfg: { boiler: { preset: "worcester_greenstar_4000_25" } },
        protocol: "ems_esp",
      });
      const s0 = agg.get(slot0);
      const s1 = agg.get(slot1);

      // Pure DHW slot: nrg_counter used with real flow-dependent avgDhwEff (> 0.89 at 48°C condensing flow)
      assert.equal(s0.chBurnMs, 0);
      assert.equal(s0.dhwBurnMs, 15 * 60 * 1000);
      assert.equal(s0.dhwEnergySource, "nrg_counter");
      assert.equal(s0.energySource, "nrg_counter", "DHW-only slot using nrg_dhw_kwh must report nrg_counter");
      assert.ok(s0.avgDhwEff > 0.89 && s0.avgDhwEff <= 0.96, `Expected condensing DHW eff > 0.89 at 48°C, got ${s0.avgDhwEff}`);
      assert.ok(Math.abs(s0.dhwNetKwhEst - 2.40) < 0.12);
      assert.ok(Math.abs(s0.dhwKwhEst - s0.dhwNetKwhEst / s0.avgDhwEff) < 0.02);

      // In-progress slot 1: 4 min CH burn, 8 min total covered
      assert.equal(s1.chBurnMs, 4 * 60 * 1000);
      assert.equal(s1.dhwBurnMs, 0);

      // isBoilerSlotCovered(): 20m threshold on completed slot vs 60% elapsed on in-progress slot
      const winStart = slot0;
      const winEnd = slot1 + 8 * 60 * 1000;
      assert.equal(isBoilerSlotCovered({ coveredMs: 19 * 60000 }, slot0, winStart, winEnd), false);
      assert.equal(isBoilerSlotCovered({ coveredMs: 20 * 60000 }, slot0, winStart, winEnd), true);
      assert.equal(isBoilerSlotCovered({ coveredMs: 4 * 60000 }, slot1, winStart, winEnd), false);
      assert.equal(isBoilerSlotCovered({ coveredMs: 5 * 60000 }, slot1, winStart, winEnd), true);
      assert.equal(isBoilerSlotCovered(s1, slot1, winStart, winEnd), true);
    } finally {
      db.close();
    }
  });
});
