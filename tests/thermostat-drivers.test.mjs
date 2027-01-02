/**
 * Unbound Heat v4.0.0 (Phase A): Hybrid ThermostatHub, HaClimateDriver,
 * MqttClimateDriver, Override Authority (manual_hold vs enforce),
 * Capability-Aware eMPC Quantization, and Matter-Free Server Boot.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { ThermostatDB } from "../src/db.mjs";
import { validateConfigPatch } from "../src/config.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";
import { HomeAssistantBridge } from "../src/ha-bridge.mjs";
import { MqttClient, buildPublishPacket, parseMqttPacket } from "../src/mqtt-client.mjs";
import { ThermostatHub, createWriteEchoTracker, allocateStableNodeId } from "../src/thermostat-hub.mjs";
import { MatterThermostatClient } from "../src/matter-client.mjs";
import { HaClimateDriver, normalizeHaClimatePayload } from "../src/ha-climate-driver.mjs";
import { MqttClimateDriver, resolveMqttBindingTopics, parseMqttThermostatJson } from "../src/mqtt-climate-driver.mjs";
import {
  safeGetPath,
  isValidDotPath,
  fahrenheitToCelsius,
  celsiusToFahrenheit,
  detectTemperatureUnit,
} from "../src/thermostat-utils.mjs";
import {
  solveRecedingHorizonEmpc,
  roundToStep,
  floorToStep,
  ceilToStep,
  roundStepWithHysteresis,
} from "../src/empc.mjs";
import { createEkfState, warmStartEkfParams } from "../src/ekf-2r2c.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function makeTempDir(prefix = "uh-phase-a-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeStubWeather(tempC = 6.0) {
  return Object.assign(new EventEmitter(), {
    getData: () => ({
      current: { tempC, humidityPct: 75, windKmh: 10, windDir: 240 },
      exposure: { solarGainActive: false, windHeatLossMultiplier: 1.0 },
      hourly: [],
      upcoming: [],
    }),
    refresh: async () => {},
    start: () => {},
    stop: () => {},
  });
}

function makeStubPresence(isHome = true) {
  return Object.assign(new EventEmitter(), {
    getState: () => ({ isHome, effectiveState: isHome ? "home" : "away", forced: false, devices: [] }),
    poll: async () => ({ isHome }),
    start: () => {},
    stop: () => {},
  });
}

/**
 * Minimal local MQTT 3.1.1 TCP mock broker for real socket integration testing.
 */
function createMockMqttBroker() {
  const receivedPublishes = [];
  const subscriptions = [];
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
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (pkt.type === 8) {
          const pid = pkt.body.readUInt16BE(0);
          let pos = 2;
          while (pos + 2 <= pkt.body.length) {
            const len = pkt.body.readUInt16BE(pos);
            pos += 2;
            const topic = pkt.body.subarray(pos, pos + len).toString("utf8");
            subscriptions.push(topic);
            pos += len + 1;
          }
          sock.write(Buffer.from([0x90, 0x03, pid >> 8, pid & 0xff, 0x00]));
        } else if (pkt.type === 3) {
          receivedPublishes.push({ topic: pkt.topic, payload: pkt.payloadStr });
        } else if (pkt.type === 12) {
          sock.write(Buffer.from([0xd0, 0x00]));
        }
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });

  return {
    server,
    receivedPublishes,
    subscriptions,
    broadcast(topic, payload, qos = 0) {
      const pkt = buildPublishPacket(topic, payload, { qos, packetId: 9 });
      for (const s of sockets) s.write(pkt);
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

class MockMatterDriver extends EventEmitter {
  constructor(initialNodes = []) {
    super();
    this.connected = false;
    this.started = false;
    this.startCount = 0;
    this.stopCount = 0;
    this.nodes = new Map();
    this.sensors = new Map();
    this.writes = [];
    for (const n of initialNodes) {
      this.nodes.set(Number(n.nodeId), {
        available: true,
        vendor: "tado",
        model: "Smart Thermostat X",
        temperatureC: 20.0,
        targetC: 21.0,
        minC: 5.0,
        maxC: 25.0,
        setpointStepC: 0.5,
        mode: "heat",
        heatingActive: false,
        humidityPct: 50,
        lastReportAt: Date.now(),
        lastTempReportAt: Date.now(),
        ...n,
      });
    }
    this.nodeId = initialNodes[0]?.nodeId ?? 1;
  }
  start() {
    this.started = true;
    this.startCount++;
    this.connected = true;
    this.emit("ready", this.getState());
  }
  stop() {
    this.started = false;
    this.stopCount++;
    this.connected = false;
    this.emit("state", this.getState());
  }
  getState(id = this.nodeId) {
    const st = this.nodes.get(Number(id));
    return st ? { connected: this.connected, stale: false, ...st } : null;
  }
  getAllNodes() {
    return [...this.nodes.values()].map((n) => ({ connected: this.connected, stale: false, ...n }));
  }
  getAllSensors() {
    return [...this.nodes.values()].map((n) => ({ connected: this.connected, stale: false, isPassiveSensor: false, ...n }));
  }
  async setTargetTemperature(tempC, { nodeId = this.nodeId } = {}) {
    const st = this.nodes.get(Number(nodeId));
    this.writes.push({ kind: "target", nodeId: Number(nodeId), value: tempC });
    if (st) st.targetC = tempC;
    this.emit("node_state", { nodeId: Number(nodeId), state: this.getState(nodeId) });
    return { ok: true, nodeId: Number(nodeId), targetC: tempC };
  }
  async setSystemMode(mode, { nodeId = this.nodeId } = {}) {
    const st = this.nodes.get(Number(nodeId));
    this.writes.push({ kind: "mode", nodeId: Number(nodeId), value: mode });
    if (st) st.mode = mode;
    this.emit("node_state", { nodeId: Number(nodeId), state: this.getState(nodeId) });
    return { ok: true, nodeId: Number(nodeId), mode };
  }
  async commissionWithCode(code) {
    return { nodeId: 2, available: true, vendor: "Matter", model: `Paired:${code}` };
  }
  async removeNode(id) {
    this.nodes.delete(Number(id));
    return { ok: true, removedNodeId: Number(id) };
  }
}

async function httpJson(baseUrl, method, urlPath, body = null, headers = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body != null ? { "Content-Type": "application/json" } : {}),
      Origin: baseUrl,
      ...headers,
    },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.ok, json, text };
}

describe("v4.0.0 Phase A: Hybrid ThermostatHub, HA/MQTT Climate Drivers & Capability-Aware eMPC", () => {
  it("tracks write echoes with createWriteEchoTracker and safely guards dot-paths & unit conversions", () => {
    const t0 = 1_700_000_000_000;
    const tracker = createWriteEchoTracker(15000);

    // Target & mode write echoes match within window and consume once
    tracker.recordWrite(1, { targetC: 21.0, mode: "heat", ts: t0 });
    assert.equal(tracker.size(t0 + 1000), 2);
    assert.equal(tracker.isEcho(1, "target", 21.04, { now: t0 + 5000 }), true);
    assert.equal(tracker.isEcho(1, "target", 21.04, { now: t0 + 5001 }), false, "consumed echo must not match twice");
    assert.equal(tracker.isEcho(1, "mode", "heat", { now: t0 + 6000 }), true);

    // Expiry outside 15 s window
    const e2 = tracker.recordWrite(2, "target", 19.5, { now: t0 });
    assert.equal(tracker.isEcho(2, "target", 19.5, { now: t0 + 16000 }), false);
    tracker.extendWrite(e2, 20000, t0);
    tracker.recordWrite(2, "target_after_mode", 19.5, { now: t0, windowMs: 8000 });
    assert.equal(tracker.isEcho(2, "target", 19.5, { now: t0 + 3000 }), true);

    // removeWrite & clear
    const e3 = tracker.recordWrite(3, "mode", "off", { now: t0 });
    tracker.removeWrite(e3);
    assert.equal(tracker.isEcho(3, "mode", "off", { now: t0 + 1000 }), false);
    tracker.recordWrite(4, "target", 20.0, { now: t0 });
    tracker.clear(4);
    assert.equal(tracker.size(t0 + 100), 0);

    // Prototype-pollution-safe dot-path extraction
    const obj = { nested: { temp: 20.5, arr: [{ v: 42 }] } };
    assert.equal(safeGetPath(obj, "nested.temp"), 20.5);
    assert.equal(safeGetPath(obj, "nested.arr.0.v"), 42);
    assert.equal(safeGetPath(obj, "__proto__.toString"), undefined);
    assert.equal(safeGetPath(obj, "nested.constructor.name"), undefined);
    assert.equal(safeGetPath(obj, "prototype.x"), undefined);
    assert.equal(safeGetPath(obj, "nested.toString"), undefined, "must not walk prototype chain");
    assert.equal(isValidDotPath("nested.temp"), true);
    assert.equal(isValidDotPath("__proto__.polluted"), false);

    // °F <-> °C helpers & detection
    assert.equal(fahrenheitToCelsius(68), 20);
    assert.equal(celsiusToFahrenheit(20), 68);
    assert.equal(detectTemperatureUnit("°F", [20]), "F");
    assert.equal(detectTemperatureUnit("°C", [50]), "C", "explicit °C must never be coerced to °F");
    assert.equal(detectTemperatureUnit(null, [70]), "F", ">45 heuristic detects Fahrenheit");
    assert.equal(detectTemperatureUnit(null, [21.5]), "C");
  });

  it("validates config.thermostat strictly and rejects prototype pollution & duplicate bindings", () => {
    const valid = validateConfigPatch({
      thermostat: {
        driver: "hybrid",
        defaultControlStyle: "relay_hysteresis",
        defaultDeadbandC: 0.4,
        bindings: [
          {
            nodeId: 101,
            driver: "ha_climate",
            externalId: "climate.living_room",
            name: "Living Room",
            role: "thermostat",
            controlStyle: "relay_hysteresis",
            deadbandC: 0.5,
            setpointStepC: 0.1,
            externalOverrideMode: "enforce",
            humidityEntity: "sensor.living_humidity",
          },
          {
            nodeId: 102,
            driver: "mqtt_climate",
            externalId: "zigbee2mqtt/bedroom_trv",
            name: "Bedroom TRV",
            preset: "generic_json",
            fieldMap: { tempPath: "sensors.temp", targetPath: "setpoint", commandFormat: "json" },
          },
        ],
      },
    });
    assert.equal(valid.thermostat.driver, "hybrid");
    assert.equal(valid.thermostat.bindings.length, 2);
    assert.equal(valid.thermostat.bindings[0].setpointStepC, 0.1);
    assert.equal(valid.thermostat.bindings[0].externalOverrideMode, "enforce");

    // Reject invalid driver, duplicates, invalid HA entity, unsafe fieldMap, invalid step
    assert.throws(() => validateConfigPatch({ thermostat: { driver: "nest_cloud" } }), /thermostat\.driver/);
    assert.throws(() => validateConfigPatch({
      thermostat: {
        bindings: [
          { nodeId: 1, driver: "ha_climate", externalId: "climate.a" },
          { nodeId: 1, driver: "ha_climate", externalId: "climate.b" },
        ],
      },
    }), /duplicate thermostat binding nodeId/i);
    assert.throws(() => validateConfigPatch({
      thermostat: {
        bindings: [
          { nodeId: 1, driver: "ha_climate", externalId: "climate.a" },
          { nodeId: 2, driver: "ha_climate", externalId: "climate.a" },
        ],
      },
    }), /duplicate thermostat binding/i);
    assert.throws(() => validateConfigPatch({
      thermostat: { bindings: [{ nodeId: 1, driver: "ha_climate", externalId: "bad entity!" }] },
    }), /valid HA entity_id/i);
    assert.throws(() => validateConfigPatch({
      thermostat: { bindings: [{ nodeId: 1, driver: "ha_climate", externalId: "climate.a", setpointStepC: 0.25 }] },
    }), /setpointStepC/i);
    assert.throws(() => validateConfigPatch({
      thermostat: {
        bindings: [{
          nodeId: 1,
          driver: "mqtt_climate",
          externalId: "custom/dev",
          preset: "generic_json",
          fieldMap: { tempPath: "__proto__.x" },
        }],
      },
    }), /unsafe path segment/i);
    assert.throws(() => validateConfigPatch({
      thermostat: { bindings: [{ nodeId: 1, driver: "ha_climate", externalId: "climate.a", externalOverrideMode: "ignore" }] },
    }), /externalOverrideMode/i);
  });

  it("drives HaClimateDriver over real local mock HA HTTP + WS with °F↔°C conversion, paired sensors, SSRF & SUPERVISOR_TOKEN guards", async () => {
    const serviceCalls = [];
    const states = new Map([
      ["climate.us_ecobee", {
        entity_id: "climate.us_ecobee",
        state: "heat",
        attributes: {
          friendly_name: "Ecobee Living",
          current_temperature: 68.0,
          temperature: 70.0,
          hvac_action: "heating",
          hvac_modes: ["off", "heat", "auto"],
          current_humidity: 48,
          min_temp: 45,
          max_temp: 90,
          target_temp_step: 1,
          temperature_unit: "°F",
        },
      }],
      ["climate.eu_trv", {
        entity_id: "climate.eu_trv",
        state: "heat",
        attributes: {
          friendly_name: "Bedroom TRV",
          current_temperature: 19.2,
          temperature: 20.0,
          hvac_action: "idle",
          hvac_modes: ["off", "heat"],
          min_temp: 5,
          max_temp: 30,
          target_temp_step: 0.1,
          temperature_unit: "°C",
          pi_heating_demand: 25,
          battery: 82,
        },
      }],
      ["sensor.bedroom_humidity", {
        entity_id: "sensor.bedroom_humidity",
        state: "54.5",
        attributes: { unit_of_measurement: "%", friendly_name: "Bedroom RH" },
      }],
      ["sensor.hall_temp", {
        entity_id: "sensor.hall_temp",
        state: "66.2",
        attributes: { unit_of_measurement: "°F", friendly_name: "Hallway Sensor" },
      }],
      ["binary_sensor.front_door", {
        entity_id: "binary_sensor.front_door",
        state: "off",
        attributes: { device_class: "door", friendly_name: "Front Door", secret_token: "must_not_leak" },
      }],
    ]);

    const haServer = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer test_ha_token") {
        res.writeHead(401);
        return res.end("Unauthorized");
      }
      if (req.method === "GET" && req.url === "/api/states") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify([...states.values()]));
      }
      if (req.method === "GET" && req.url.startsWith("/api/states/")) {
        const id = decodeURIComponent(req.url.slice("/api/states/".length));
        const st = states.get(id);
        if (!st) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(st));
      }
      if (req.method === "POST" && req.url.startsWith("/api/services/")) {
        const [, , , domain, service] = req.url.split("/");
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const data = JSON.parse(body || "{}");
          serviceCalls.push({ domain, service, data });
          const st = states.get(data.entity_id);
          if (st) {
            if (service === "set_temperature" && data.temperature != null) {
              st.attributes.temperature = data.temperature;
            } else if (service === "set_hvac_mode" && data.hvac_mode != null) {
              st.state = data.hvac_mode;
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([]));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => haServer.listen(0, "127.0.0.1", r));
    const haUrl = `http://127.0.0.1:${haServer.address().port}`;

    try {
      const haBridge = new HomeAssistantBridge({
        getConfig: () => ({ bridges: { ha: { enabled: false, baseUrl: haUrl, token: "test_ha_token", allowRemote: false } } }),
        WebSocketImpl: null,
      });

      // 1. callService strict domain/service validation & SSRF/SUPERVISOR_TOKEN guards
      await assert.rejects(() => haBridge.callService("../states", "set_temperature", {}), /Invalid Home Assistant service domain/i);
      await assert.rejects(() => haBridge.callService("climate", "set_temp?evil=1", {}), /Invalid Home Assistant service name/i);

      const publicHa = new HomeAssistantBridge({
        getConfig: () => ({ bridges: { ha: { enabled: true, baseUrl: "http://evil.example.com", token: "tok", allowRemote: false } } }),
        env: { SUPERVISOR_TOKEN: "sup_secret" },
      });
      await assert.rejects(() => publicHa.callService("climate", "set_temperature", { entity_id: "climate.x" }), /Blocked non-local/i);
      await assert.rejects(() => publicHa.listEntities(["climate"]), /Blocked non-local/i);

      const supHa = new HomeAssistantBridge({
        getConfig: () => ({ bridges: { ha: { enabled: true, baseUrl: "", token: "" } } }),
        env: { SUPERVISOR_TOKEN: "sup_secret" },
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://supervisor/core/api/services/climate/set_temperature");
          assert.equal(init.headers.Authorization, "Bearer sup_secret");
          return { ok: true, status: 200, text: async () => "[]" };
        },
      });
      await supHa.callService("climate", "set_temperature", { entity_id: "climate.a", temperature: 21 });

      // 2. listEntities returns sanitized objects without arbitrary extra attributes
      const listed = await haBridge.listEntities(["climate", "binary_sensor"]);
      assert.equal(listed.length, 3);
      const door = listed.find((e) => e.entityId === "binary_sensor.front_door");
      assert.equal(door.attributes.device_class, "door");
      assert.equal(door.attributes.secret_token, undefined);

      // 3. HaClimateDriver binds °F thermostat, 0.1°C thermostat with paired humidity, and °F passive sensor
      const driver = new HaClimateDriver({
        haBridge,
        bindings: [
          { nodeId: 1, driver: "ha_climate", externalId: "climate.us_ecobee", name: "Ecobee Living", role: "thermostat" },
          {
            nodeId: 2,
            driver: "ha_climate",
            externalId: "climate.eu_trv",
            name: "Bedroom TRV",
            role: "thermostat",
            humidityEntity: "sensor.bedroom_humidity",
          },
          { nodeId: 3, driver: "ha_climate", externalId: "sensor.hall_temp", name: "Hallway", role: "sensor" },
        ],
      });
      driver.start();
      const pollOk = await haBridge.poll();
      assert.equal(pollOk, true);

      const s1 = driver.getState(1);
      assert.equal(s1.available, true);
      assert.equal(s1.temperatureC, 20.0, "68°F must normalize to 20.0°C");
      assert.equal(s1.targetC, 21.11, "70°F must normalize to 21.11°C");
      assert.equal(s1.heatingActive, true);
      assert.equal(s1.humidityPct, 48);
      assert.equal(s1.reportedUnit, "F");

      const s2 = driver.getState(2);
      assert.equal(s2.temperatureC, 19.2);
      assert.equal(s2.targetC, 20.0);
      assert.equal(s2.setpointStepC, 0.1);
      assert.equal(s2.heatingActive, false);
      assert.equal(s2.humidityPct, 54.5, "paired humidityEntity must populate thermostat humidityPct");
      assert.equal(s2.piHeatingDemand, 25);
      assert.equal(s2.batteryPct, 82);

      const sensors = driver.getAllSensors();
      const hall = sensors.find((s) => s.nodeId === 3);
      assert.equal(hall.isPassiveSensor, true);
      assert.equal(hall.temperatureC, 19.0, "66.2°F sensor must normalize to 19.0°C");

      // 4. Writing °C to °F thermostat converts to rounded °F and suppresses own echo
      const overrides = [];
      driver.on("external_override", (e) => overrides.push(e));

      const wRes = await driver.setTargetTemperature(22.2, { nodeId: 1 });
      assert.equal(wRes.ok, true);
      assert.equal(wRes.unit, "F");
      assert.equal(wRes.sentTemperature, 72, "22.2°C -> 72°F");
      assert.equal(serviceCalls.at(-1).service, "set_temperature");
      assert.equal(serviceCalls.at(-1).data.temperature, 72);

      // Echo arriving from HA poll must NOT emit external_override
      await haBridge.poll();
      assert.equal(overrides.length, 0, "write echo for °F thermostat must be suppressed");

      // Genuine +2°F wall dial turn (72°F -> 74°F = 23.33°C) MUST emit external_override
      states.get("climate.us_ecobee").attributes.temperature = 74;
      await haBridge.poll();
      assert.equal(overrides.length, 1);
      assert.equal(overrides[0].nodeId, 1);
      assert.equal(overrides[0].kind, "target");
      assert.equal(overrides[0].value, 23.33);

      // 5. setSystemMode & 0.1°C write + coalescing
      await driver.setSystemMode("off", { nodeId: 2 });
      assert.equal(serviceCalls.at(-1).service, "set_hvac_mode");
      assert.equal(serviceCalls.at(-1).data.hvac_mode, "off");
      await driver.setSystemMode("heat", { nodeId: 2 });

      const [rA, rB] = await Promise.all([
        driver.setTargetTemperature(20.3, { nodeId: 2 }),
        driver.setTargetTemperature(20.7, { nodeId: 2 }),
      ]);
      assert.equal(rA.skipped || rB.ok, true);
      assert.equal(driver.getState(2).targetC, 20.7);

      // Heuristic >45 without unit_of_measurement
      const heur = normalizeHaClimatePayload({
        state: "heat",
        attributes: { current_temperature: 71.6, temperature: 73.4 },
      });
      assert.equal(heur.reportedUnit, "F");
      assert.equal(heur.temperatureC, 22);

      driver.stop();
      haBridge.stop();
    } finally {
      await new Promise((r) => haServer.close(r));
    }
  });

  it("enforces manual_hold vs enforce override authority (with rate-limiting) and hybrid multi-driver routing in ThermostatHub", async () => {
    const tmp = makeTempDir("uh-hybrid-");
    const db = new ThermostatDB(path.join(tmp.dir, "hybrid.db"));
    const matterMock = new MockMatterDriver([{ nodeId: 1, temperatureC: 20.0, targetC: 21.0, mode: "heat" }]);
    const haCalls = [];
    const haBridge = new HomeAssistantBridge({
      getConfig: () => engine.getConfig(),
      WebSocketImpl: null,
      fetchImpl: async (url, init) => {
        if (url.includes("/api/services/")) {
          haCalls.push({ url, body: JSON.parse(init.body || "{}") });
          return { ok: true, status: 200, text: async () => "[]" };
        }
        return { ok: true, status: 200, json: async () => ({ entity_id: "climate.stubborn", state: "heat", attributes: { current_temperature: 19.5, temperature: 21.0, hvac_action: "heating" } }) };
      },
    });
    haBridge.connected = true;

    let engine = null;
    const hub = new ThermostatHub({
      getConfig: () => (engine ? engine.getConfig() : db.getConfig()),
      matterClient: matterMock,
      haBridge,
      enforceCooldownMs: 250,
    });
    engine = new HeatingAutomationEngine({
      db,
      matter: hub,
      weather: makeStubWeather(6.0),
      presence: makeStubPresence(true),
      haBridge,
    });

    try {
      // Configure hybrid mode: Matter node 1 + HA node 101 (enforce) + HA node 102 (manual_hold)
      engine.updateConfig({
        bridges: { ha: { enabled: true, baseUrl: "http://127.0.0.1:8123", token: "tok" } },
        thermostat: {
          driver: "hybrid",
          bindings: [
            {
              nodeId: 101,
              driver: "ha_climate",
              externalId: "climate.stubborn",
              name: "Stubborn TRV",
              role: "thermostat",
              externalOverrideMode: "enforce",
            },
            {
              nodeId: 102,
              driver: "ha_climate",
              externalId: "climate.office",
              name: "Office TRV",
              role: "thermostat",
              externalOverrideMode: "manual_hold",
            },
          ],
        },
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          weekend: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          wfh: [{ start: "00:00", targetC: 21.0, label: "Day" }],
        },
      });
      hub.start();
      assert.equal(matterMock.startCount, 1);
      await engine.evalChain;

      // Seed initial states for both HA entities
      haBridge.ingestEntityState({
        entity_id: "climate.stubborn",
        state: "heat",
        attributes: { current_temperature: 19.5, temperature: 21.0, hvac_action: "heating" },
      }, 1000);
      haBridge.ingestEntityState({
        entity_id: "climate.office",
        state: "heat",
        attributes: { current_temperature: 19.5, temperature: 21.0, hvac_action: "heating" },
      }, 1000);

      // Verify hybrid getAllNodes contains Matter node 1 + HA nodes 101 & 102
      const allNodes = hub.getAllNodes();
      assert.deepEqual(allNodes.map((n) => n.nodeId), [1, 101, 102]);
      assert.equal(allNodes[0].driver, "matter");
      assert.equal(allNodes[1].driver, "ha_climate");

      // Route commands to each driver cleanly
      await hub.setTargetTemperature(21.5, 1);
      assert.equal(matterMock.writes.at(-1).value, 21.5);
      await hub.setTargetTemperature(21.5, { nodeId: 101 });
      assert.equal(haCalls.at(-1).body.entity_id, "climate.stubborn");

      // 1. manual_hold mode on node 102: external change sets manualHold!
      haBridge.ingestEntityState({
        entity_id: "climate.office",
        state: "heat",
        attributes: { current_temperature: 19.5, temperature: 23.0, hvac_action: "heating" },
      }, 20000);
      await engine.evalChain;
      assert.ok(engine.getRoomOverrides(102).manualHold, "manual_hold binding must engage manualHold on external change");
      assert.equal(engine.getRoomOverrides(102).manualHold.targetC, 23.0);

      // 2. enforce mode on node 101: external vendor drift does NOT set manualHold, re-asserts 21.0°C, and rate-limits spam!
      const drifts = [];
      hub.on("external_drift", (d) => drifts.push(d));
      const callsBefore = haCalls.length;

      haBridge.ingestEntityState({
        entity_id: "climate.stubborn",
        state: "heat",
        attributes: { current_temperature: 19.5, temperature: 17.0, hvac_action: "idle" },
      }, 25000);
      await engine.evalChain;
      assert.equal(engine.getRoomOverrides(101).manualHold, null, "enforce binding must NEVER engage manualHold");
      assert.equal(drifts.length, 1);
      assert.equal(drifts[0].rateLimited, false);
      assert.ok(haCalls.length > callsBefore, "enforce mode must re-assert Unbound Heat target");
      assert.equal(haCalls.at(-1).body.temperature, 21.0);

      // Immediate second drift within 250ms cooldown MUST be rate-limited (no write loop!)
      const callsAfterFirst = haCalls.length;
      haBridge.ingestEntityState({
        entity_id: "climate.stubborn",
        state: "heat",
        attributes: { current_temperature: 19.5, temperature: 16.5, hvac_action: "idle" },
      }, 25050);
      await engine.evalChain;
      assert.equal(drifts.length, 2);
      assert.equal(drifts[1].rateLimited, true);
      assert.equal(haCalls.length, callsAfterFirst, "rate-limited drift must not trigger a write storm");

      // 3. Priority 0 frost guard still overrides system_off on HA climate node!
      engine.updateConfig({ mode: { activeMode: "off" } });
      haBridge.ingestEntityState({
        entity_id: "climate.office",
        state: "off",
        attributes: { current_temperature: 6.5, temperature: 18.0, hvac_action: "idle" },
      }, 30000);
      const frostDec = engine.computeDecision(102);
      assert.equal(frostDec.reasonCode, "frost_guard");
      assert.equal(frostDec.desiredMode, "heat");
      assert.ok(frostDec.desiredTargetC >= 8.0);

      // 4. Switching driver from hybrid -> ha_climate stops Matter driver cleanly!
      engine.updateConfig({ thermostat: { driver: "ha_climate" } });
      assert.equal(matterMock.stopCount, 1);
      assert.equal(hub.isMatterConnected(), false);
      await assert.rejects(() => hub.commissionWithCode("12345678901"), /Matter commissioning requires/i);

      // Verify stable nodeId allocation helper
      assert.equal(allocateStableNodeId([{ nodeId: 101 }], { bindingDriver: "ha_climate", hubDriver: "hybrid", extraUsedIds: [1] }), 102);
      assert.equal(allocateStableNodeId([{ nodeId: 1 }], { bindingDriver: "ha_climate", hubDriver: "ha_climate" }), 2);

      hub.stop();
      engine.stop();
    } finally {
      db.close();
      tmp.cleanup();
    }
  });

  it("round-trips Zigbee2MQTT, ESPHome, Shelly TRV, Generic JSON & standalone sensors on MqttClimateDriver over real TCP", async () => {
    const broker = createMockMqttBroker();
    await new Promise((r) => broker.server.listen(0, "127.0.0.1", r));
    const port = broker.server.address().port;

    const mqttClient = new MqttClient({ host: "127.0.0.1", port, keepaliveSec: 30 });
    const bindings = [
      { nodeId: 1, driver: "mqtt_climate", externalId: "zigbee2mqtt/living_trv", name: "Living Z2M", preset: "zigbee2mqtt_trv" },
      { nodeId: 2, driver: "mqtt_climate", externalId: "esphome/study/climate/main", name: "Study ESPHome", preset: "esphome_climate" },
      { nodeId: 3, driver: "mqtt_climate", externalId: "shellies/shellytrv-01", name: "Hall Shelly", preset: "shelly_trv" },
      {
        nodeId: 4,
        driver: "mqtt_climate",
        externalId: "diy/thermostat",
        name: "DIY Generic",
        preset: "generic_json",
        stateTopic: "diy/thermostat/status",
        commandTopic: "diy/thermostat/cmd",
        fieldMap: {
          tempPath: "env.temp_c",
          targetPath: "ctrl.sp",
          modePath: "ctrl.mode",
          actionPath: "ctrl.firing",
          humidityPath: "env.rh",
          commandTargetKey: "setpoint",
          commandModeKey: "hvac_mode",
          commandFormat: "json",
        },
      },
      {
        nodeId: 5,
        driver: "mqtt_climate",
        externalId: "zigbee2mqtt/bedroom_sensor",
        name: "Bedroom Sensor",
        role: "sensor",
        preset: "zigbee2mqtt_trv",
      },
    ];

    const driver = new MqttClimateDriver({ mqttClient, bindings });
    try {
      const connP = new Promise((r) => driver.once("connected", r));
      driver.start();
      mqttClient.connect();
      await connP;
      await new Promise((r) => setTimeout(r, 30));

      // 1. Zigbee2MQTT TRV telemetry + write + echo vs external override
      broker.broadcast("zigbee2mqtt/living_trv", JSON.stringify({
        local_temperature: 19.6,
        current_heating_setpoint: 20.5,
        system_mode: "heat",
        running_state: "heat",
        pi_heating_demand: 65,
        humidity: 49,
        battery: 90,
      }));
      // 2. ESPHome Climate attribute topics
      broker.broadcast("esphome/study/climate/main/current_temperature/state", "18.8");
      broker.broadcast("esphome/study/climate/main/target_temperature/state", "20.0");
      broker.broadcast("esphome/study/climate/main/mode/state", "heat");
      broker.broadcast("esphome/study/climate/main/action/state", "heating");
      broker.broadcast("esphome/study/climate/main/current_humidity/state", "52");
      // 3. Shelly TRV /info JSON
      broker.broadcast("shellies/shellytrv-01/info", JSON.stringify({
        thermostats: [{ pos: 40, target_t: { enabled: true, value: 21.0, units: "C" }, tmp: { value: 19.9, units: "C" } }],
        bat: { value: 78 },
      }));
      // 4. Generic JSON nested dot-path payload
      broker.broadcast("diy/thermostat/status", JSON.stringify({
        env: { temp_c: 20.2, rh: 47 },
        ctrl: { sp: 21.0, mode: "heat", firing: true },
      }));
      // 5. Standalone MQTT Follow-Me sensor
      broker.broadcast("zigbee2mqtt/bedroom_sensor", JSON.stringify({ temperature: 18.4, humidity: 56, battery: 95 }));

      await new Promise((r) => setTimeout(r, 60));

      const n1 = driver.getState(1);
      assert.equal(n1.temperatureC, 19.6);
      assert.equal(n1.targetC, 20.5);
      assert.equal(n1.heatingActive, true);
      assert.equal(n1.piHeatingDemand, 65);
      assert.equal(n1.batteryPct, 90);

      const n2 = driver.getState(2);
      assert.equal(n2.temperatureC, 18.8);
      assert.equal(n2.targetC, 20.0);
      assert.equal(n2.mode, "heat");
      assert.equal(n2.heatingActive, true);
      assert.equal(n2.humidityPct, 52);

      const n3 = driver.getState(3);
      assert.equal(n3.temperatureC, 19.9);
      assert.equal(n3.targetC, 21.0);
      assert.equal(n3.piHeatingDemand, 40);
      assert.equal(n3.heatingActive, true);
      assert.equal(n3.batteryPct, 78);

      const n4 = driver.getState(4);
      assert.equal(n4.temperatureC, 20.2);
      assert.equal(n4.targetC, 21.0);
      assert.equal(n4.heatingActive, true);
      assert.equal(n4.humidityPct, 47);

      const s5 = driver.getAllSensors().find((s) => s.nodeId === 5);
      assert.equal(s5.isPassiveSensor, true);
      assert.equal(s5.temperatureC, 18.4);
      assert.equal(s5.humidityPct, 56);

      // Issue writes across all 4 presets and verify exact published payloads
      await driver.setTargetTemperature(21.5, { nodeId: 1 });
      await driver.setSystemMode("off", { nodeId: 1 });
      await driver.setTargetTemperature(21.0, { nodeId: 2 });
      await driver.setSystemMode("off", { nodeId: 2 });
      await driver.setTargetTemperature(22.0, { nodeId: 3 });
      await driver.setSystemMode("off", { nodeId: 3 });
      await driver.setTargetTemperature(22.5, { nodeId: 4 });
      await driver.setSystemMode("off", { nodeId: 4 });
      await new Promise((r) => setTimeout(r, 60));

      assert.ok(broker.receivedPublishes.some((p) => p.topic === "zigbee2mqtt/living_trv/set" && p.payload === '{"current_heating_setpoint":21.5}'));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "zigbee2mqtt/living_trv/set" && p.payload === '{"system_mode":"off"}'));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "esphome/study/climate/main/target_temperature/command" && p.payload === "21"));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "esphome/study/climate/main/mode/command" && p.payload === "off"));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "shellies/shellytrv-01/thermostat/0/command/target_t" && p.payload === "22"));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "shellies/shellytrv-01/thermostat/0/command/target_t" && p.payload === "4"));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "diy/thermostat/cmd" && p.payload === '{"setpoint":22.5}'));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "diy/thermostat/cmd" && p.payload === '{"hvac_mode":"off"}'));

      // External override on Z2M vs availability offline
      const overrides = [];
      driver.on("external_override", (e) => overrides.push(e));
      broker.broadcast("zigbee2mqtt/living_trv", JSON.stringify({ current_heating_setpoint: 23.0 }));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(overrides.length, 1);
      assert.equal(overrides[0].value, 23.0);

      broker.broadcast("zigbee2mqtt/living_trv/availability", "offline");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(driver.getState(1).available, false);

      // Verify prototype pollution blocked in generic_json parser directly
      const polluted = parseMqttThermostatJson('{"temperature":20}', {
        preset: "generic_json",
        fieldMap: { tempPath: "__proto__.toString" },
      });
      assert.equal(polluted.temperatureC, null);
      assert.equal(resolveMqttBindingTopics(bindings[0]).targetCommandTopic, "zigbee2mqtt/living_trv/set");

      driver.stop();
    } finally {
      mqttClient.disconnect();
      await broker.close();
    }
  });

  it("generalizes eMPC setpoint quantization (0.1 / 0.5 / 1.0°C) and controlStyle coast margins (relay_tpi / relay_hysteresis / modulating)", () => {
    assert.equal(roundToStep(20.34, 0.1), 20.3);
    assert.equal(roundToStep(20.34, 0.5), 20.5);
    assert.equal(roundToStep(20.34, 1.0), 20);
    assert.equal(floorToStep(20.49, 0.1), 20.4);
    assert.equal(floorToStep(20.49, 0.5), 20.0);
    assert.equal(floorToStep(20.49, 1.0), 20.0);
    assert.equal(ceilToStep(20.01, 0.1), 20.1);
    assert.equal(ceilToStep(20.01, 0.5), 20.5);
    assert.equal(ceilToStep(20.01, 1.0), 21.0);
    assert.equal(roundStepWithHysteresis(20.78, 20.5, 0.10, 0.5), 20.5, "within 0.25+0.10 hysteresis stays at 20.5");
    assert.equal(roundStepWithHysteresis(20.90, 20.5, 0.10, 0.5), 21.0, "outside hysteresis steps to 21.0");
    assert.equal(roundStepWithHysteresis(20.37, 20.3, 0.10, 0.1), 20.3, "0.1°C step scales hysteresis to 0.05+0.04");
    assert.equal(roundStepWithHysteresis(20.42, 20.3, 0.10, 0.1), 20.4);

    // Build a coasting horizon (room already warm at 21.0°C, target drops to 18.0°C soon, u0 <= 0.04)
    const now = Date.UTC(2026, 1, 15, 21, 0, 0);
    const params = warmStartEkfParams({ flatProfile: { floorAreaM2: 60 }, energyCfg: {} });
    const ekfState = createEkfState({ tAirC: 21.0, outdoorC: 12.0, ts: now, params });
    const steps = Array.from({ length: 48 }, (_, k) => ({
      ts: now + k * 15 * 60 * 1000,
      targetC: k < 2 ? 21.0 : 17.5,
      outdoorC: 12.0,
      solarWm2: 0,
      windKmh: 5,
      unitRatePence: 6.24,
      gridGco2: 150,
    }));

    // 1. Compare 0.1°C vs 0.5°C vs 1.0°C quantization on coast shutoff (balanced lowerTolC=0.2 -> tolTargetC=20.8)
    const p01 = solveRecedingHorizonEmpc({
      ekfState,
      mState: { available: true, temperatureC: 21.0, setpointStepC: 0.1, controlStyle: "relay_tpi" },
      horizonSteps: steps,
      preset: "balanced",
    });
    const p05 = solveRecedingHorizonEmpc({
      ekfState,
      mState: { available: true, temperatureC: 21.0, setpointStepC: 0.5, controlStyle: "relay_tpi" },
      horizonSteps: steps,
      preset: "balanced",
    });
    const p10 = solveRecedingHorizonEmpc({
      ekfState,
      mState: { available: true, temperatureC: 21.0, setpointStepC: 1.0, controlStyle: "relay_tpi" },
      horizonSteps: steps,
      preset: "balanced",
    });

    assert.equal(p01.ok, true);
    assert.equal(p01.coastActive, true);
    assert.equal(p01.desiredTargetC, 20.4, "relay_tpi 0.55°C coast from 21.0°C at 0.1°C step -> floor(20.45, 0.1) = 20.4°C");
    assert.equal(p05.desiredTargetC, 20.0, "relay_tpi 0.55°C coast from 21.0°C at 0.5°C step -> floor(20.45, 0.5) = 20.0°C");
    assert.equal(p10.desiredTargetC, 20.0, "relay_tpi 0.55°C coast from 21.0°C at 1.0°C step -> floor(20.45, 1.0) = 20.0°C");

    // 2. Compare controlStyle margins at 0.1°C resolution:
    //    - relay_hysteresis (deadband=0.2): enter=max(0.35, 0.30)=0.35 -> floor(20.65, 0.1) = 20.6°C
    //    - modulating: enter=0.45 -> floor(20.55, 0.1) = 20.5°C
    //    - relay_tpi: enter=0.55 -> floor(20.45, 0.1) = 20.4°C
    //    - relay_hysteresis (deadband=0.7): enter=max(0.35, 0.80)=0.80 -> floor(20.20, 0.1) = 20.2°C
    const pHystTight = solveRecedingHorizonEmpc({
      ekfState,
      mState: { available: true, temperatureC: 21.0, setpointStepC: 0.1, controlStyle: "relay_hysteresis", deadbandC: 0.2 },
      horizonSteps: steps,
      preset: "balanced",
    });
    const pMod = solveRecedingHorizonEmpc({
      ekfState,
      mState: { available: true, temperatureC: 21.0, setpointStepC: 0.1, controlStyle: "modulating" },
      horizonSteps: steps,
      preset: "balanced",
    });
    const pHystWide = solveRecedingHorizonEmpc({
      ekfState,
      mState: { available: true, temperatureC: 21.0, setpointStepC: 0.1, controlStyle: "relay_hysteresis", deadbandC: 0.7 },
      horizonSteps: steps,
      preset: "balanced",
    });

    assert.equal(pHystTight.desiredTargetC, 20.6);
    assert.equal(pMod.desiredTargetC, 20.5);
    assert.equal(p01.desiredTargetC, 20.4);
    assert.equal(pHystWide.desiredTargetC, 20.2);
  });

  it("serves GET /api/bridges/ha/entities, POST /api/thermostat/bindings, and boots Matter-free server process cleanly", async () => {
    // 1. Local mock HA server for discovery + state polling
    const haServer = http.createServer((req, res) => {
      if (req.url === "/api/states") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify([
          { entity_id: "climate.lounge", state: "heat", attributes: { friendly_name: "Lounge", current_temperature: 20.1, temperature: 21.0, hvac_action: "heating" } },
          { entity_id: "sensor.lounge_temp", state: "20.1", attributes: { friendly_name: "Lounge Temp", unit_of_measurement: "°C" } },
        ]));
      }
      if (req.url === "/api/states/climate.lounge") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          entity_id: "climate.lounge",
          state: "heat",
          attributes: { friendly_name: "Lounge", current_temperature: 20.1, temperature: 21.0, hvac_action: "heating" },
        }));
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => haServer.listen(0, "127.0.0.1", r));
    const haUrl = `http://127.0.0.1:${haServer.address().port}`;

    // 2. In-process HTTP API contract test (Matter client never started!)
    const tmp = makeTempDir("uh-api-phase-a-");
    const db = new ThermostatDB(path.join(tmp.dir, "thermostat.db"));
    const matterMock = new MockMatterDriver([]);
    let engine = null;
    const hub = new ThermostatHub({
      getConfig: () => (engine ? engine.getConfig() : db.getConfig()),
      matterClient: matterMock,
    });
    const weather = makeStubWeather(7.0);
    const presence = makeStubPresence(true);
    engine = new HeatingAutomationEngine({ db, matter: hub, weather, presence });
    const { server, closeAll } = createAppServer({ db, matter: hub, weather, presence, engine });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // Configure HA bridge credentials (no Matter!)
      const putCfg = await httpJson(baseUrl, "PUT", "/api/config", {
        bridges: { ha: { enabled: true, baseUrl: haUrl, token: "ha_tok" } },
      });
      assert.equal(putCfg.status, 200);

      // Discover HA entities via GET /api/bridges/ha/entities
      const entRes = await httpJson(baseUrl, "GET", "/api/bridges/ha/entities?domains=climate,sensor");
      assert.equal(entRes.status, 200);
      assert.equal(entRes.json.ok, true);
      assert.equal(entRes.json.entities.length, 2);

      // Save binding via POST /api/thermostat/bindings (auto-allocates stable integer nodeId=1!)
      const bindRes = await httpJson(baseUrl, "POST", "/api/thermostat/bindings", {
        driver: "ha_climate",
        bindings: [{ driver: "ha_climate", externalId: "climate.lounge", name: "Lounge" }],
      });
      assert.equal(bindRes.status, 200);
      assert.equal(bindRes.json.ok, true);
      assert.equal(bindRes.json.driver, "ha_climate");
      assert.equal(bindRes.json.bindings[0].nodeId, 1);
      assert.deepEqual(bindRes.json.allocatedNodeIds, [1]);

      hub.start();
      await engine.haBridge.poll();
      assert.equal(matterMock.startCount, 0, "Matter client must NEVER connect in ha_climate mode");

      const hz = await httpJson(baseUrl, "GET", "/healthz");
      assert.equal(hz.status, 200);
      assert.equal(hz.json.ok, true);
      assert.equal(hz.json.thermostatDriver, "ha_climate");
      assert.equal(hz.json.thermostatConnected, true);
      assert.equal(hz.json.matterConnected, false);

      const st = await httpJson(baseUrl, "GET", "/api/status");
      assert.equal(st.status, 200);
      assert.equal(st.json.thermostatDriver, "ha_climate");
      assert.equal(st.json.thermostatConnected, true);
      assert.equal(st.json.matterConnected, false);
      assert.equal(st.json.thermostat.temperatureC, 20.1);

      const metrics = await httpJson(baseUrl, "GET", "/metrics");
      assert.equal(metrics.status, 200);
      assert.match(metrics.text, /unbound_heat_thermostat_connected 1/);
      assert.match(metrics.text, /unbound_heat_matter_connected 0/);

      // Invalid binding returns HTTP 400
      const badBind = await httpJson(baseUrl, "POST", "/api/thermostat/bindings", {
        bindings: [{ driver: "ha_climate", externalId: "not valid" }],
      });
      assert.equal(badBind.status, 400);

      // 3. Real standalone child-process Matter-free boot (MATTER_WS_URL points to dead port!)
      const bootTmp = makeTempDir("uh-boot-nomatter-");
      const bootDb = new ThermostatDB(path.join(bootTmp.dir, "thermostat.db"));
      bootDb.saveConfig({
        ...bootDb.getConfig(),
        bridges: {
          ...bootDb.getConfig().bridges,
          ha: { ...bootDb.getConfig().bridges.ha, enabled: true, baseUrl: haUrl, token: "ha_tok" },
        },
        thermostat: {
          driver: "ha_climate",
          defaultControlStyle: "relay_tpi",
          defaultDeadbandC: 0.3,
          bindings: [{ nodeId: 1, driver: "ha_climate", externalId: "climate.lounge", name: "Lounge", role: "thermostat" }],
        },
      });
      bootDb.close();

      // Pick a free ephemeral port for child process
      const portProbe = net.createServer();
      await new Promise((r) => portProbe.listen(0, "127.0.0.1", r));
      const childPort = portProbe.address().port;
      await new Promise((r) => portProbe.close(r));

      const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", path.join(ROOT_DIR, "src", "server.mjs")], {
        env: {
          ...process.env,
          DATA_DIR: bootTmp.dir,
          HOST: "127.0.0.1",
          PORT: String(childPort),
          MATTER_WS_URL: "ws://127.0.0.1:1/ws",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let childStderr = "";
      child.stderr.on("data", (d) => { childStderr += d.toString(); });
      try {
        let readyHz = null;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 100));
          try {
            const r = await httpJson(`http://127.0.0.1:${childPort}`, "GET", "/healthz");
            if (r.status === 200 && r.json?.thermostatConnected === true) {
              readyHz = r.json;
              break;
            }
          } catch {}
        }
        assert.ok(readyHz, `Matter-free server did not become healthy. stderr: ${childStderr}`);
        assert.equal(readyHz.ok, true);
        assert.equal(readyHz.thermostatDriver, "ha_climate");
        assert.equal(readyHz.thermostatConnected, true);
        assert.equal(readyHz.matterConnected, false);
        assert.doesNotMatch(childStderr, /Matter/i, "Matter-free boot must emit zero Matter connection errors");
      } finally {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
        bootTmp.cleanup();
      }
    } finally {
      hub.stop();
      engine.stop();
      closeAll();
      await new Promise((r) => server.close(r));
      await new Promise((r) => haServer.close(r));
      db.close();
      tmp.cleanup();
    }
  });

  it("handles paired temperatureEntity precedence, 404/unavailable recovery, 0.1°C eMPC end-to-end dispatch, and single-upsert/remove bindings", async () => {
    const tmp = makeTempDir("uh-edge-ha-");
    const db = new ThermostatDB(path.join(tmp.dir, "edge.db"));
    const serviceCalls = [];
    let pairedTempState = "21.0";
    let climateState = {
      entity_id: "climate.trv_precision",
      state: "heat",
      attributes: {
        friendly_name: "Precision TRV",
        current_temperature: 23.5,
        temperature: 20.5,
        hvac_action: "heating",
        hvac_modes: ["off", "heat"],
        target_temp_step: 0.1,
        temperature_unit: "°C",
      },
    };
    let missingEntity = false;

    const haBridge = new HomeAssistantBridge({
      getConfig: () => engine.getConfig(),
      WebSocketImpl: null,
      fetchImpl: async (url, init) => {
        if (url.includes("/api/services/")) {
          const body = JSON.parse(init.body || "{}");
          serviceCalls.push({ url, body });
          if (url.endsWith("/set_temperature")) climateState.attributes.temperature = body.temperature;
          if (url.endsWith("/set_hvac_mode")) climateState.state = body.hvac_mode;
          return { ok: true, status: 200, text: async () => "[]" };
        }
        if (url.endsWith("/climate.trv_precision")) {
          if (missingEntity) return { ok: false, status: 404, json: async () => ({}) };
          return { ok: true, status: 200, json: async () => climateState };
        }
        if (url.endsWith("/sensor.wall_temp")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ entity_id: "sensor.wall_temp", state: pairedTempState, attributes: { unit_of_measurement: "°C" } }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });

    let engine = null;
    const hub = new ThermostatHub({ getConfig: () => (engine ? engine.getConfig() : db.getConfig()), haBridge });
    engine = new HeatingAutomationEngine({
      db,
      matter: hub,
      weather: makeStubWeather(12.0),
      presence: makeStubPresence(true),
      haBridge,
    });

    try {
      engine.updateConfig({
        bridges: { ha: { enabled: true, baseUrl: "http://127.0.0.1:8123", token: "tok" } },
        control: { strategy: "empc_active", empcPreset: "balanced", minOnMinutes: 0, minOffMinutes: 0 },
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.0, label: "Day" }, { start: "22:30", targetC: 17.5, label: "Night" }],
          weekend: [{ start: "00:00", targetC: 21.0, label: "Day" }, { start: "22:30", targetC: 17.5, label: "Night" }],
          wfh: [{ start: "00:00", targetC: 21.0, label: "Day" }, { start: "22:30", targetC: 17.5, label: "Night" }],
        },
      });

      // Single-binding upsert via saveThermostatBindings (auto-allocates nodeId=1)
      const up1 = await engine.saveThermostatBindings({
        driver: "ha_climate",
        binding: {
          driver: "ha_climate",
          externalId: "climate.trv_precision",
          name: "Precision Room",
          temperatureEntity: "sensor.wall_temp",
          controlStyle: "relay_hysteresis",
          deadbandC: 0.2,
          setpointStepC: 0.1,
        },
      });
      assert.equal(up1.bindings[0].nodeId, 1);

      // Renaming binding via single upsert keeps nodeId=1 and updates room name
      const up2 = await engine.saveThermostatBindings({
        binding: { driver: "ha_climate", externalId: "climate.trv_precision", name: "Precision Lounge" },
      });
      assert.equal(up2.bindings.length, 1);
      assert.equal(up2.bindings[0].nodeId, 1);
      assert.equal(engine.getRoomConfig(1).name, "Precision Lounge");

      hub.start();
      await haBridge.poll();

      // Paired sensor.wall_temp (21.0°C) MUST take precedence over climate.current_temperature (23.5°C)
      assert.equal(hub.getState(1).temperatureC, 21.0);
      assert.equal(hub.getDriverStatus().haConnected, true);

      // When paired sensor goes unavailable, climate entity's own current_temperature resumes cleanly
      pairedTempState = "unavailable";
      await haBridge.poll();
      assert.equal(hub.getState(1).temperatureC, 23.5);
      pairedTempState = "21.0";
      await haBridge.poll();
      assert.equal(hub.getState(1).temperatureC, 21.0);

      // 404 on subscribed entity marks node unavailable; recovery does NOT trigger false external_override
      const overrides = [];
      hub.on("external_override", (e) => overrides.push(e));
      missingEntity = true;
      await haBridge.poll();
      assert.equal(hub.getState(1).available, false);
      missingEntity = false;
      climateState.attributes.temperature = 20.3;
      await haBridge.poll();
      assert.equal(hub.getState(1).available, true);
      assert.equal(overrides.length, 0, "recovery from 404/unavailable must not trigger false external_override");

      // Test 0.1°C manual target dispatch (20.3 -> 20.4 exercises IEEE-754 >= 0.05 threshold!)
      await engine.setManualTarget(20.4, 60, 1);
      assert.equal(serviceCalls.at(-1).body.temperature, 20.4);
      assert.equal(hub.getState(1).targetC, 20.4);

      // Test refreshNode & removeNode via engine.removeRoom
      const refreshed = await hub.refreshNode(1);
      assert.equal(refreshed.nodeId, 1);
      const removed = await engine.removeRoom(1);
      assert.equal(removed.ok, true);
      assert.equal(engine.getConfig().thermostat.bindings.length, 0);

      // Remove via saveThermostatBindings({ removeNodeId })
      await engine.saveThermostatBindings({
        bindings: [{ nodeId: 7, driver: "ha_climate", externalId: "climate.trv_precision", name: "Temp" }],
      });
      const afterRem = await engine.saveThermostatBindings({ removeNodeId: 7 });
      assert.equal(afterRem.bindings.length, 0);

      hub.stop();
      engine.stop();
    } finally {
      db.close();
      tmp.cleanup();
    }
  });

  it("integrates HeatingAutomationEngine + ThermostatHub + MqttClimateDriver end-to-end with scalar generic_json, standalone sensor & echo suppression", async () => {
    const broker = createMockMqttBroker();
    await new Promise((r) => broker.server.listen(0, "127.0.0.1", r));
    const port = broker.server.address().port;

    const tmp = makeTempDir("uh-mqtt-e2e-");
    const db = new ThermostatDB(path.join(tmp.dir, "mqtt.db"));
    let engine = null;
    const hub = new ThermostatHub({ getConfig: () => (engine ? engine.getConfig() : db.getConfig()) });
    engine = new HeatingAutomationEngine({
      db,
      matter: hub,
      weather: makeStubWeather(5.0),
      presence: makeStubPresence(true),
    });

    try {
      // Configure mqtt_climate with bridges.mqtt.enabled=false (auto-starts MQTT client because mqtt_climate is active!)
      engine.updateConfig({
        bridges: { mqtt: { enabled: false, host: "127.0.0.1", port } },
        thermostat: {
          driver: "mqtt_climate",
          bindings: [
            {
              nodeId: 1,
              driver: "mqtt_climate",
              externalId: "custom/heater",
              name: "Scalar Heater",
              preset: "generic_json",
              stateTopic: "custom/heater/state",
              commandTopic: "custom/heater/set_temp",
              modeCommandTopic: "custom/heater/set_mode",
              fieldMap: { tempPath: "t", targetPath: "sp", modePath: "m", commandFormat: "scalar" },
            },
            {
              nodeId: 2,
              driver: "mqtt_climate",
              externalId: "sensors/hall_temp",
              name: "Hall Scalar Sensor",
              role: "sensor",
              preset: "generic_json",
              stateTopic: "sensors/hall_temp",
              humidityTopic: "sensors/hall_rh",
              temperatureUnit: "F",
            },
          ],
        },
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          weekend: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          wfh: [{ start: "00:00", targetC: 21.0, label: "Day" }],
        },
      });

      const connP = new Promise((r) => hub.once("connected", r));
      hub.start();
      engine.startBridges();
      await connP;
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(hub.connected, true);
      assert.equal(hub.getDriverStatus().mqttConnected, true);
      assert.equal(hub.isMatterConnected(), false);

      // Malformed JSON must be ignored without crashing
      broker.broadcast("custom/heater/state", "{not valid json");
      broker.broadcast("custom/heater/state", JSON.stringify({ t: 19.0, sp: 19.5, m: "heat" }));
      broker.broadcast("sensors/hall_temp", "68.0");
      broker.broadcast("sensors/hall_rh", "51.5");
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(hub.getState(1).temperatureC, 19.0);
      const hallSens = hub.getAllSensors().find((s) => s.nodeId === 2);
      assert.equal(hallSens.temperatureC, 20.0, "68.0°F scalar MQTT sensor must convert to 20.0°C");
      assert.equal(hallSens.humidityPct, 51.5);

      // Trigger automation evaluation: engine should push scalar "21" to custom/heater/set_temp
      const overrides = [];
      hub.on("external_override", (e) => overrides.push(e));
      await engine.evaluateAndApply("test_mqtt");
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(broker.receivedPublishes.some((p) => p.topic === "custom/heater/set_temp" && p.payload === "21"));

      // Echo from broker matching our write must NOT trigger external_override
      broker.broadcast("custom/heater/state", JSON.stringify({ t: 19.1, sp: 21.0, m: "heat" }));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(overrides.length, 0, "MQTT write echo must be suppressed");

      // Priority 0 frost guard over MQTT even when system mode is off!
      engine.updateConfig({ mode: { activeMode: "off" } });
      broker.broadcast("custom/heater/state", JSON.stringify({ t: 6.0, sp: 18.0, m: "off" }));
      await new Promise((r) => setTimeout(r, 40));
      const frost = engine.computeDecision(1);
      assert.equal(frost.reasonCode, "frost_guard");
      assert.equal(frost.desiredMode, "heat");

      // Remove MQTT node cleanly via removeRoom
      const remRes = await engine.removeRoom(1);
      assert.equal(remRes.ok, true);
      assert.equal(hub.getAllNodes().length, 0);

      hub.stop();
      engine.stop();
    } finally {
      db.close();
      tmp.cleanup();
      await broker.close();
    }
  });

  it("wraps a real MatterThermostatClient inside ThermostatHub across WS ready, attribute_updated, manual_hold vs enforce, 1.0°C step, disconnect & hot-reconfig", async () => {
    let activeWs = null;
    const wsSent = [];
    class MockMatterWs {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.listeners = new Map();
        activeWs = this;
        queueMicrotask(() => this.emit("open", {}));
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        wsSent.push(msg);
        if (msg.command === "start_listening") {
          queueMicrotask(() => {
            this.emit("message", {
              data: JSON.stringify({
                message_id: msg.message_id,
                result: [
                  {
                    node_id: 1,
                    available: true,
                    attributes: {
                      "0/40/1": "tado",
                      "0/40/3": "Smart Thermostat X",
                      "1/513/0": 1980,
                      "1/513/18": 2100,
                      "1/513/28": 4,
                      "1/513/8": 45,
                      "1/513/3": 500,
                      "1/513/4": 2500,
                    },
                  },
                ],
              }),
            });
          });
        } else if (msg.command === "write_attribute") {
          queueMicrotask(() => {
            this.emit("message", {
              data: JSON.stringify({ message_id: msg.message_id, result: [{ Status: 0 }] }),
            });
          });
        }
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      close() {
        this.readyState = 3;
        this.emit("close", {});
      }
    }

    const tmp = makeTempDir("uh-real-matter-hub-");
    const db = new ThermostatDB(path.join(tmp.dir, "matter-hub.db"));
    let engine = null;
    const realMatter = new MatterThermostatClient({
      wsUrl: "ws://127.0.0.1:5580/ws",
      nodeId: 1,
      WebSocketImpl: MockMatterWs,
      heartbeatMs: 60000,
      handshakeTimeoutMs: 5000,
    });
    const hub = new ThermostatHub({
      getConfig: () => (engine ? engine.getConfig() : db.getConfig()),
      matterClient: realMatter,
      enforceCooldownMs: 200,
    });
    engine = new HeatingAutomationEngine({
      db,
      matter: hub,
      weather: makeStubWeather(6.0),
      presence: makeStubPresence(true),
    });

    try {
      const readyP = new Promise((r) => hub.once("ready", r));
      hub.start();
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(activeWs, "real MatterThermostatClient WS must open");
      activeWs.emit("message", { data: JSON.stringify({ fabric_id: 1, schema_version: 11 }) });
      await readyP;

      assert.equal(hub.connected, true);
      assert.equal(hub.isMatterConnected(), true);
      assert.equal(hub.getState(1).temperatureC, 19.8);
      assert.equal(hub.getState(1).targetC, 21.0);

      // 1. Matter binding with setpointStepC=1.0 and externalOverrideMode="enforce"
      engine.updateConfig({
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          weekend: [{ start: "00:00", targetC: 21.0, label: "Day" }],
          wfh: [{ start: "00:00", targetC: 21.0, label: "Day" }],
        },
      });
      await engine.saveThermostatBindings({
        driver: "matter",
        bindings: [
          {
            nodeId: 1,
            driver: "matter",
            externalId: "1",
            name: "Living Matter",
            setpointStepC: 1.0,
            externalOverrideMode: "enforce",
          },
        ],
      });
      await engine.evalChain;
      await hub.setTargetTemperature(20.4, 1);
      const lastWrite = wsSent.filter((m) => m.command === "write_attribute").at(-1);
      assert.equal(lastWrite.args.value, 2000, "1.0°C step binding on Matter must quantize 20.4°C to 20.0°C (2000)");

      // External attribute_updated on Matter node 1 in enforce mode triggers external_drift, NOT manualHold
      const drifts = [];
      hub.on("external_drift", (d) => drifts.push(d));
      activeWs.emit("message", {
        data: JSON.stringify({ event: "attribute_updated", data: [1, "1/513/18", 1800] }),
      });
      await engine.evalChain;
      assert.equal(drifts.length, 1);
      assert.equal(engine.getRoomOverrides(1).manualHold, null);

      // 2. Switching Matter binding back to manual_hold engages manualHold on attribute_updated
      await engine.saveThermostatBindings({
        bindings: [
          {
            nodeId: 1,
            driver: "matter",
            externalId: "1",
            name: "Living Matter",
            setpointStepC: 0.5,
            externalOverrideMode: "manual_hold",
          },
        ],
      });
      activeWs.emit("message", {
        data: JSON.stringify({ event: "attribute_updated", data: [1, "1/513/18", 2350] }),
      });
      await engine.evalChain;
      assert.ok(engine.getRoomOverrides(1).manualHold, "manual_hold Matter binding must engage manualHold");
      assert.equal(engine.getRoomOverrides(1).manualHold.targetC, 23.5);

      // 3. Matter WS disconnect propagates hub disconnected event cleanly
      const disconnP = new Promise((r) => hub.once("disconnected", r));
      activeWs.close();
      await disconnP;
      assert.equal(hub.connected, false);
      assert.equal(hub.isMatterConnected(), false);

      hub.stop();
      engine.stop();
    } finally {
      db.close();
      tmp.cleanup();
    }
  });

  it("prevents HA/MQTT unit misclassification, auto-only mode override loops, dual-setpoint heat_cool errors, WS+poll races & stale echo swallowing", async () => {
    // 1. Real HA Celsius climate entity with max_temp=50 and NO temperature_unit attribute MUST stay Celsius
    const cel50 = normalizeHaClimatePayload({
      state: "heat",
      attributes: { current_temperature: 21.0, temperature: 21.5, min_temp: 5, max_temp: 50 },
    });
    assert.equal(cel50.reportedUnit, "C");
    assert.equal(cel50.temperatureC, 21.0);
    assert.equal(cel50.targetC, 21.5);

    // 2. Real HA WebSocket state_changed + simultaneous in-flight HTTP poll race + /api/config unit + dual-setpoint heat_cool + large /api/states
    let lastHaWs = null;
    class MockHaWs {
      constructor(url) {
        this.url = url;
        this.listeners = new Map();
        lastHaWs = this;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      send() {}
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      close() {
        this.emit("close", {});
      }
    }

    const serviceCalls = [];
    const slowPollResolvers = [];
    const haServer = http.createServer((req, res) => {
      if (req.url === "/api/config") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ unit_system: { temperature: "°F" } }));
      }
      if (req.url === "/api/states") {
        // Build a >2.3 MiB /api/states response to verify discovery handles real large HA installs (>2 MiB default cap)
        const bigList = [
          { entity_id: "climate.auto_trv", state: "auto", attributes: { friendly_name: "Auto TRV", hvac_modes: ["off", "auto"] } },
        ];
        const pad = "x".repeat(4096);
        for (let i = 0; i < 620; i++) {
          bigList.push({ entity_id: `automation.filler_${i}`, state: "on", attributes: { friendly_name: pad } });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(bigList));
      }
      if (req.url === "/api/states/climate.race_room") {
        // Hold this HTTP poll response open until test releases it AFTER setTargetTemperature completes!
        slowPollResolvers.push(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            entity_id: "climate.race_room",
            state: "heat",
            attributes: { current_temperature: 20.0, temperature: 20.0, temperature_unit: "°C" },
          }));
        });
        return;
      }
      if (req.url.startsWith("/api/states/")) {
        res.writeHead(404);
        return res.end();
      }
      if (req.method === "POST" && req.url.startsWith("/api/services/")) {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          serviceCalls.push({ url: req.url, body: JSON.parse(body || "{}") });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => haServer.listen(0, "127.0.0.1", r));
    const haUrl = `http://127.0.0.1:${haServer.address().port}`;

    const tmp = makeTempDir("uh-ha-edge-races-");
    const db = new ThermostatDB(path.join(tmp.dir, "races.db"));
    const haBridge = new HomeAssistantBridge({
      getConfig: () => engine.getConfig(),
      WebSocketImpl: MockHaWs,
    });
    let engine = null;
    const hub = new ThermostatHub({ getConfig: () => (engine ? engine.getConfig() : db.getConfig()), haBridge });
    engine = new HeatingAutomationEngine({
      db,
      matter: hub,
      weather: makeStubWeather(6.0),
      presence: makeStubPresence(true),
      haBridge,
    });

    try {
      engine.updateConfig({
        bridges: { ha: { enabled: true, baseUrl: haUrl, token: "tok" } },
        schedules: {
          weekday: [{ start: "00:00", targetC: 21.5, label: "Day" }],
          weekend: [{ start: "00:00", targetC: 21.5, label: "Day" }],
          wfh: [{ start: "00:00", targetC: 21.5, label: "Day" }],
        },
      });

      // Large >2.3 MiB /api/states discovery MUST succeed via pinnedLocalHttpRequest
      const discovered = await haBridge.listEntities(["climate"]);
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].entityId, "climate.auto_trv");

      // Validate driver-only update, explicit nodeId ordering, uppercase HA normalization & MQTT wildcard rejection
      const drvOnly = await engine.saveThermostatBindings({ driver: "ha_climate", defaultControlStyle: "relay_hysteresis" });
      assert.equal(drvOnly.driver, "ha_climate");

      assert.throws(
        () => validateConfigPatch({ thermostat: { bindings: [{ nodeId: 1, driver: "mqtt_climate", externalId: "z2m/+/trv" }] } }),
        /wildcards/i
      );

      const ordered = await engine.saveThermostatBindings({
        driver: "ha_climate",
        bindings: [
          { driver: "ha_climate", externalId: "Climate.Race_Room", name: "Race Room" },
          { nodeId: 1, driver: "ha_climate", externalId: "climate.auto_only", name: "Auto Only" },
          { nodeId: 3, driver: "ha_climate", externalId: "climate.dual_us", name: "US Dual" },
          { nodeId: 4, driver: "ha_climate", externalId: "climate.null_then_f", name: "Null Then F" },
          { nodeId: 5, driver: "ha_climate", externalId: "sensor.extra_rh", name: "Extra Sensor", role: "sensor" },
        ],
      });
      assert.equal(ordered.bindings.find((b) => b.externalId === "climate.race_room").nodeId, 2);
      assert.equal(ordered.bindings.find((b) => b.externalId === "climate.auto_only").nodeId, 1);

      hub.start();
      haBridge.start();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(lastHaWs, "HA WebSocket must connect");
      lastHaWs.emit("message", { data: JSON.stringify({ type: "auth_required" }) });
      lastHaWs.emit("message", { data: JSON.stringify({ type: "auth_ok" }) });

      // Wait for initial slow HTTP poll of climate.race_room to open (it also fetched /api/config -> °F!)
      for (let i = 0; i < 30 && slowPollResolvers.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(slowPollResolvers.length > 0, "HTTP poll should have started");
      await engine.evalChain;

      // Stream initial state for node 2 via HA WebSocket
      const overrides = [];
      hub.on("external_override", (e) => overrides.push(e));
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: {
            data: {
              new_state: {
                entity_id: "climate.race_room",
                state: "heat",
                attributes: { current_temperature: 20.0, temperature: 20.0, temperature_unit: "°C" },
              },
            },
          },
        }),
      });
      assert.equal(hub.getState(2).targetC, 20.0);

      // Write 21.5°C while the old HTTP poll (carrying 20.0°C) is still in flight, then release the stale poll!
      await hub.setTargetTemperature(21.5, 2);
      while (slowPollResolvers.length > 0) slowPollResolvers.shift()();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(overrides.length, 0, "stale pre-write HTTP poll must NOT fire false external_override");
      assert.equal(hub.getState(2).targetC, 21.5, "stale pre-write HTTP poll must NOT revert commanded target");

      // Confirm 21.5°C via WS, write 22.0°C, confirm 22.0°C, then user physically turns dial back to 21.5°C -> MUST fire external_override!
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.race_room", state: "heat", attributes: { current_temperature: 20.0, temperature: 21.5, temperature_unit: "°C" } } } },
        }),
      });
      await hub.setTargetTemperature(22.0, 2);
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.race_room", state: "heat", attributes: { current_temperature: 20.0, temperature: 22.0, temperature_unit: "°C" } } } },
        }),
      });
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.race_room", state: "heat", attributes: { current_temperature: 20.0, temperature: 21.5, temperature_unit: "°C" } } } },
        }),
      });
      assert.equal(overrides.length, 1, "genuine user turn 22.0 -> 21.5 must NOT be swallowed by stale echo from earlier 21.5 write");
      assert.equal(overrides[0].value, 21.5);

      // Auto-only thermostat: setSystemMode("heat") maps to "auto", echoes cleanly without false override, and isHeatingInferred=true!
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.auto_only", state: "off", attributes: { current_temperature: 19.0, temperature: 20.5, hvac_modes: ["off", "auto"], temperature_unit: "°C" } } } },
        }),
      });
      const mRes = await hub.setSystemMode("heat", 1);
      assert.equal(mRes.mode, "auto");
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.auto_only", state: "auto", attributes: { current_temperature: 19.0, temperature: 20.5, hvac_action: "heating", hvac_modes: ["off", "auto"], temperature_unit: "°C" } } } },
        }),
      });
      assert.equal(overrides.length, 1, "auto-only mode echo must NOT trigger false external_override");
      assert.equal(engine.isHeatingInferred(hub.getState(1), 1), true, "mode=auto with heatingActive=true must be treated as heating");
      assert.ok(engine.getBoilerModulationState(hub.getState(1), 1).demandPct > 0);
      const mSkip = await hub.setSystemMode("heat", 1);
      assert.equal(mSkip.skipped, true);

      // Dual-setpoint heat_cool entity (temperature=null, target_temp_low=68, target_temp_high=76)
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.dual_us", state: "heat_cool", attributes: { current_temperature: 67, temperature: null, target_temp_low: 68, target_temp_high: 76, temperature_unit: "°F" } } } },
        }),
      });
      assert.equal(hub.getState(3).targetC, 20.0);
      await hub.setTargetTemperature(21.1, 3);
      const dualCall = serviceCalls.at(-1);
      assert.equal(dualCall.body.target_temp_low, 70);
      assert.equal(dualCall.body.target_temp_high, 76);
      assert.equal(dualCall.body.temperature, undefined);

      // Null-init thermostat later reporting 70/72°F detects °F (and /api/config °F works even for 40°F freezing room!)
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.null_then_f", state: "off", attributes: { current_temperature: null, temperature: null } } } },
        }),
      });
      lastHaWs.emit("message", {
        data: JSON.stringify({
          type: "event",
          event: { data: { new_state: { entity_id: "climate.null_then_f", state: "heat", attributes: { current_temperature: 40, temperature: 42 } } } },
        }),
      });
      assert.equal(hub.getState(4).reportedUnit, "F", "HA /api/config °F unit must apply even when room is < 45°F");
      assert.equal(hub.getState(4).temperatureC, 4.44);

      // Passive sensor removal purges HA subscription immediately & hot-reconfig leaks zero listeners
      assert.equal(haBridge.isDynamicSubscribed("sensor.extra_rh"), true);
      const remSens = await hub.removeNode(5);
      assert.equal(remSens.ok, true);
      assert.equal(haBridge.isDynamicSubscribed("sensor.extra_rh"), false);

      const listenerCountBefore = haBridge.listenerCount("entity_state");
      await engine.saveThermostatBindings({ driver: "mqtt_climate", bindings: [] });
      await engine.saveThermostatBindings({ driver: "hybrid", bindings: [{ nodeId: 101, driver: "ha_climate", externalId: "climate.auto_only", name: "Auto Only" }] });
      await engine.saveThermostatBindings({ driver: "ha_climate" });
      assert.equal(haBridge.listenerCount("entity_state"), listenerCountBefore, "hot-reconfiguring hub drivers must leak zero haBridge listeners");

      // 0.1°C startBoost & Follow-Me precision preservation
      await engine.saveThermostatBindings({
        driver: "ha_climate",
        bindings: [{ nodeId: 1, driver: "ha_climate", externalId: "climate.auto_only", name: "Precision", setpointStepC: 0.1 }],
      });
      await engine.startBoost({ targetC: 21.3, minutes: 30, nodeId: 1 });
      assert.equal(engine.getRoomOverrides(1).boost.targetC, 21.3, "startBoost must preserve 0.1°C step precision");

      hub.stop();
      haBridge.stop();
      engine.stop();
    } finally {
      await new Promise((r) => haServer.close(r));
      db.close();
      tmp.cleanup();
    }
  });

  it("handles Shelly TRV off/heat restoration without false overrides, ESPHome °F/JSON & owned MQTT client coalescing", async () => {
    const broker = createMockMqttBroker();
    await new Promise((r) => broker.server.listen(0, "127.0.0.1", r));
    const port = broker.server.address().port;

    const driver = new MqttClimateDriver({
      mqttOptions: { host: "127.0.0.1", port, keepaliveSec: 30 },
      bindings: [
        { nodeId: 1, driver: "mqtt_climate", externalId: "shellies/trv_bath", name: "Bath Shelly", preset: "shelly_trv" },
        { nodeId: 2, driver: "mqtt_climate", externalId: "esphome/us_wall", name: "US ESPHome", preset: "esphome_climate" },
        { nodeId: 3, driver: "mqtt_climate", externalId: "esphome/json_wall", name: "JSON ESPHome", preset: "esphome_climate", stateTopic: "esphome/json_wall/state" },
      ],
    });

    const waitUntil = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    try {
      const connP = new Promise((r) => driver.once("connected", r));
      driver.start();
      await connP;
      await waitUntil(() => broker.subscriptions.includes("esphome/json_wall/state"));

      const overrides = [];
      driver.on("external_override", (e) => overrides.push(e));

      // Offline node receiving malformed JSON stays available=false
      broker.broadcast("shellies/trv_bath/info", "{broken");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(driver.getState(1).available, false);

      // Shelly TRV turns off (target_t=4), echoes /info with enabled=true & value=4 -> mode="off", 0 false overrides, heat restores 21!
      broker.broadcast("shellies/trv_bath/info", JSON.stringify({
        thermostats: [{ pos: 50, target_t: { enabled: true, value: 21, units: "C" }, tmp: { value: 20, units: "C" } }],
        bat: { value: 85 },
      }));
      await waitUntil(() => driver.getState(1).targetC === 21);
      await driver.setSystemMode("off", { nodeId: 1 });
      broker.broadcast("shellies/trv_bath/info", JSON.stringify({
        thermostats: [{ pos: 0, target_t: { enabled: true, value: 4, units: "C" }, tmp: { value: 20, units: "C" } }],
      }));
      await waitUntil(() => driver.getState(1).piHeatingDemand === 0);
      assert.equal(driver.getState(1).mode, "off");
      assert.equal(overrides.length, 0, "Shelly TRV off echo (target_t=4) must not trigger false external_override");

      await driver.setSystemMode("heat", { nodeId: 1 });
      await waitUntil(() => broker.receivedPublishes.some((p) => p.payload === "21"));
      assert.equal(broker.receivedPublishes.at(-1).payload, "21", "Shelly TRV heat must restore pre-off target (21), never '4'");

      // ESPHome auto-detects Fahrenheit without explicit binding.temperatureUnit + JSON availability & coalesced writes
      broker.broadcast("esphome/us_wall/availability", JSON.stringify({ state: "online" }));
      broker.broadcast("esphome/us_wall/current_temperature/state", "68.0");
      broker.broadcast("esphome/us_wall/target_temperature/state", "70.0");
      broker.broadcast("esphome/us_wall/mode/state", "heat");
      broker.broadcast("esphome/json_wall/state", JSON.stringify({ current_temperature: 20.5, target_temperature: 21.0, mode: "heat", action: "idle", current_humidity: 50 }));
      await waitUntil(() => driver.getState(2).mode === "heat" && driver.getState(3).temperatureC === 20.5);

      assert.equal(driver.getState(2).reportedUnit, "F");
      assert.equal(driver.getState(2).temperatureC, 20.0);
      assert.equal(driver.getState(2).targetC, 21.11);
      assert.equal(driver.getState(3).temperatureC, 20.5);
      assert.equal(driver.getState(3).heatingActive, false);

      // Coalesce rapid target writes on MQTT
      const [c1, c2] = await Promise.all([
        driver.setTargetTemperature(21.5, { nodeId: 3 }),
        driver.setTargetTemperature(22.5, { nodeId: 3 }),
      ]);
      assert.equal(c1.skipped || c2.ok, true);
      assert.equal(driver.getState(3).targetC, 22.5);

      driver.stop();
      assert.equal(driver.connected, false);
    } finally {
      driver.stop();
      await broker.close();
    }
  });
});
