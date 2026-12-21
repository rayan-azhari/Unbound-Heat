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
  computeOptimalFlowTempC,
  normalizeBoilerTelemetry,
  BoilerBusService,
} from "../src/boiler-bus.mjs";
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
});
