import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";

import { ThermostatDB, createEncryptedNdjsonStream, decryptNdjsonStreamBuffer } from "../src/db.mjs";
import { DEFAULT_CONFIG, redactConfigSecrets, validateConfigPatch } from "../src/config.mjs";
import { trimTrailingUnpublishedSlots } from "../src/smart-meter.mjs";
import { isLocalLanHost, parseMqttPacket } from "../src/mqtt-client.mjs";
import { HomeAssistantBridge } from "../src/ha-bridge.mjs";
import { PresenceService, tcpWakeProbe } from "../src/presence.mjs";
import { HeatingAutomationEngine } from "../src/automation.mjs";
import { createAppServer } from "../src/server.mjs";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uh-stage1-"));
  const dbPath = path.join(dir, "thermostat.db");
  const db = new ThermostatDB(dbPath);
  return {
    db,
    cleanup: () => {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

class StubMatter extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.nodes = new Map([[1, { nodeId: 1, connected: true, available: true, temperatureC: 20, targetC: 20, humidityPct: 50, mode: "heat" }]]);
  }
  getState(id = 1) { return this.nodes.get(id) || null; }
  getAllStates() { return [...this.nodes.values()]; }
  getNodeIds() { return [...this.nodes.keys()]; }
  async setSystemMode() { return { ok: true }; }
  async setTargetTemperature() { return { ok: true }; }
  start() {}
  stop() {}
}

describe("Stage 1 Hardening: Data, Streaming Backups & Security", () => {
  it("advances Glowmarkt watermark using max(lastPublishedTs, maxNonZero) when /last-time lags", () => {
    const t1 = 1700000000000;
    const t2 = t1 + 1800000;
    const t3 = t2 + 1800000;
    const t4 = t3 + 1800000;
    const res = trimTrailingUnpublishedSlots(
      [
        { ts: t1, kwh: 0.4 },
        { ts: t2, kwh: 0.9 },
        { ts: t3, kwh: 1.2 },
        { ts: t4, kwh: 0 },
      ],
      [{ ts: t1, kwh: 0.1 }, { ts: t2, kwh: 0.2 }],
      { gasLastPublishedTs: t1, elecLastPublishedTs: t1 }
    );
    assert.equal(res.gasWatermarkTs, t3);
    assert.equal(res.gas.length, 3);
    assert.equal(res.elecWatermarkTs, t2);
    assert.equal(res.electricity.length, 2);
  });

  it("blocks fc*/fd* external domains and 169.254/16 in isLocalLanHost while allowing real local IPs/ULA", () => {
    assert.equal(isLocalLanHost("fc.attacker.tld"), false);
    assert.equal(isLocalLanHost("fd-evil.example.com"), false);
    assert.equal(isLocalLanHost("169.254.169.254"), false);
    assert.equal(isLocalLanHost("::ffff:169.254.169.254"), false);
    assert.equal(isLocalLanHost("::ffff:8.8.8.8"), false);
    assert.equal(isLocalLanHost("::ffff:192.168.1.10"), true);
    assert.equal(isLocalLanHost("fd12:3456::1"), true);
    assert.equal(isLocalLanHost("fe80::1"), true);
    assert.equal(isLocalLanHost("supervisor"), true);
  });

  it("rejects oversized MQTT packets and reserved QoS 3 in parseMqttPacket", () => {
    // Remaining length = 268435455 (0xff 0xff 0xff 0x7f)
    const huge = Buffer.from([0x30, 0xff, 0xff, 0xff, 0x7f, 0x00]);
    assert.throws(() => parseMqttPacket(huge), /exceeds/);
    // PUBLISH with QoS=3 (flags = 0x06 -> header 0x36)
    const badQos = Buffer.from([0x36, 0x04, 0x00, 0x01, 0x61, 0x62]);
    assert.throws(() => parseMqttPacket(badQos), /QoS 3/);
  });

  it("scopes HA SUPERVISOR_TOKEN strictly to http://supervisor/core", () => {
    const haCustom = new HomeAssistantBridge({
      getConfig: () => ({ bridges: { ha: { enabled: true, baseUrl: "http://192.168.1.99:8123", token: "" } } }),
      env: { SUPERVISOR_TOKEN: "sup_secret_token" },
    });
    assert.equal(haCustom._resolveEndpoint(), null);

    const haSup = new HomeAssistantBridge({
      getConfig: () => ({ bridges: { ha: { enabled: true, baseUrl: "", token: "" } } }),
      env: { SUPERVISOR_TOKEN: "sup_secret_token" },
    });
    assert.deepEqual(haSup._resolveEndpoint(), {
      baseUrl: "http://supervisor/core",
      token: "sup_secret_token",
      isSupervisor: true,
    });
  });

  it("redacts ntfy.topicUrl and preserves/clears bridge & notification secrets by target origin", () => {
    const { db, cleanup } = makeTempDb();
    try {
      const matter = new StubMatter();
      const weather = Object.assign(new EventEmitter(), { getData: () => null, refresh: () => {}, start() {}, stop() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll: () => {}, start() {}, stop() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });

      engine.updateConfig({
        notifications: {
          ntfy: { enabled: true, topicUrl: "https://ntfy.sh/my-private-topic", token: "tk_1" },
          telegram: { enabled: true, chatId: "111", botToken: "bot_1" },
        },
        bridges: {
          mqtt: { host: "192.168.1.10", password: "mpw" },
          boilerBus: { baseUrl: "http://192.168.1.20", apiToken: "btok" },
          octopus: { accountNumber: "A-123", apiKey: "ok_1" },
          ha: { baseUrl: "http://192.168.1.30:8123", token: "htok" },
        },
      });

      const red = redactConfigSecrets(engine.getConfig());
      assert.equal(red.notifications.ntfy.topicUrl, "");
      assert.equal(red.notifications.ntfy.hasTopicUrl, true);
      assert.equal(red.notifications.ntfy.hasToken, true);

      // Same host/origin blank update preserves secrets
      engine.updateConfig({
        notifications: { ntfy: { topicUrl: "", token: "" } },
        bridges: {
          mqtt: { host: "192.168.1.10", password: "" },
          boilerBus: { baseUrl: "http://192.168.1.20", apiToken: "" },
          octopus: { accountNumber: "A-123", apiKey: "" },
          ha: { baseUrl: "http://192.168.1.30:8123", token: "" },
        },
      });
      assert.equal(engine.getConfig().notifications.ntfy.topicUrl, "https://ntfy.sh/my-private-topic");
      assert.equal(engine.getConfig().bridges.boilerBus.apiToken, "btok");
      assert.equal(engine.getConfig().bridges.ha.token, "htok");

      // Changing origin/host/chatId clears stored credential automatically
      engine.updateConfig({
        notifications: { telegram: { chatId: "222", botToken: "" } },
        bridges: {
          mqtt: { host: "192.168.1.99", password: "" },
          boilerBus: { baseUrl: "http://192.168.1.99", apiToken: "" },
          ha: { baseUrl: "http://192.168.1.99:8123", token: "" },
        },
      });
      assert.equal(engine.getConfig().notifications.telegram.botToken, "");
      assert.equal(engine.getConfig().bridges.mqtt.password, "");
      assert.equal(engine.getConfig().bridges.boilerBus.apiToken, "");
      assert.equal(engine.getConfig().bridges.ha.token, "");

      // validateConfigPatch bounds bridge URL/topic strings
      const v = validateConfigPatch({ bridges: { boilerBus: { baseUrl: "  http://192.168.1.50  " }, solarPv: { exportTopic: "  pv/out  " } } });
      assert.equal(v.bridges.boilerBus.baseUrl, "http://192.168.1.50");
      assert.equal(v.bridges.solarPv.exportTopic, "pv/out");
    } finally {
      cleanup();
    }
  });

  it("streams unencrypted NDJSON backups, preserves tariff_rates & bridges secrets on restore, and enforces /healthz 503 + camera=(self)", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const now = Date.now();
      db.saveConfig({
        ...DEFAULT_CONFIG,
        bridges: {
          ...DEFAULT_CONFIG.bridges,
          boilerBus: { ...DEFAULT_CONFIG.bridges.boilerBus, baseUrl: "http://192.168.1.25", apiToken: "keep-me-boiler" },
        },
      });
      db.upsertTariffRates("AGILE-24", "electricity", [{ validFrom: now - 3600000, validTo: now, ratePence: 12.5 }]);
      db.insertBoilerTelemetry({ ts: now - 60000, flowTempC: 48, returnTempC: 39, modulationPct: 35, pressureBar: 1.5, dhwActive: false, burnerOn: true });

      const matter = new StubMatter();
      const weather = Object.assign(new EventEmitter(), { getData: () => null, refresh: () => {}, start() {}, stop() {} });
      const presence = Object.assign(new EventEmitter(), { getState: () => ({ isHome: true }), poll: () => {}, start() {}, stop() {} });
      const engine = new HeatingAutomationEngine({ db, matter, weather, presence });
      const { server, closeAll } = createAppServer({ db, matter, weather, presence, engine, haAddonMode: false });

      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // 1. Permissions-Policy allows same-origin camera for QR scanner
        const hzOk = await fetch(`${baseUrl}/healthz`);
        assert.equal(hzOk.status, 200);
        assert.match(hzOk.headers.get("permissions-policy") || "", /camera=\(self\)/);

        // 2. /healthz returns 503 when DB integrity fails
        engine.dbIntegrity = { ok: false, detail: "corrupt", checkedAt: now };
        const hzBad = await fetch(`${baseUrl}/healthz`);
        assert.equal(hzBad.status, 503);
        const hzBadJson = await hzBad.json();
        assert.equal(hzBadJson.ok, false);
        engine.dbIntegrity = { ok: true, detail: "ok", checkedAt: now };

        // 3. Unencrypted GET /api/backup?format=ndjson streams valid gzipped NDJSON (previously threw TypeError!)
        const ndRes = await fetch(`${baseUrl}/api/backup?format=ndjson`);
        assert.equal(ndRes.status, 200);
        const ndGz = Buffer.from(await ndRes.arrayBuffer());
        const ndText = zlib.gunzipSync(ndGz).toString("utf8");
        assert.ok(ndText.includes('"type":"meta"'));
        assert.ok(ndText.includes('"type":"tariff_rate"'));
        assert.ok(ndText.includes('"type":"boiler_telemetry"'));

        // 4. Redacted NDJSON restore preserves boilerBus.apiToken & restores tariff_rates
        const restRes = await fetch(`${baseUrl}/api/backup/restore`, {
          method: "POST",
          headers: { "Content-Type": "application/gzip", "X-Confirm-Restore": "true" },
          body: ndGz,
        });
        assert.equal(restRes.status, 200);
        assert.equal(engine.getConfig().bridges.boilerBus.apiToken, "keep-me-boiler");
        assert.equal(db.getTariffRatesSince("AGILE-24", "electricity", now - 7200000).length, 1);

        // 5. UHBK v3 encrypt/decrypt helper round-trip
        const encStream = await createEncryptedNdjsonStream(db.exportBackupNdjsonStream({ includeSecrets: true }), "passphrase-v3-test");
        const chunks = [];
        for await (const c of encStream) chunks.push(c);
        const buf = Buffer.concat(chunks);
        assert.equal(buf[4], 3);
        const dec = await decryptNdjsonStreamBuffer(buf, "passphrase-v3-test");
        let decText = "";
        for await (const c of dec) decText += c.toString("utf8");
        assert.ok(decText.includes("keep-me-boiler"));
      } finally {
        closeAll();
        await new Promise((r) => server.close(r));
      }
    } finally {
      cleanup();
    }
  });

  it("verifies STALE MAC-matched ARP entries via on-demand tcpProbe and skips unscoped fe80::", async () => {
    const ll = await tcpWakeProbe("fe80::1");
    assert.equal(ll.alive, false);
    assert.equal(ll.code, "UNSCOPED_LINK_LOCAL");

    let probedIp = null;
    const presence = new PresenceService(
      () => ({
        presence: {
          enabled: true,
          awayGraceMinutes: 15,
          sleepLockEnabled: false,
          devices: [{ id: "p1", name: "Phone", ip: "", mac: "aa:bb:cc:dd:ee:ff", mdnsMatch: "", enabled: true }],
        },
        location: { timezone: "Europe/London" },
      }),
      {
        execAsyncImpl: async (cmd, args) => {
          if (cmd === "ip" && args.includes("-4")) {
            return { ok: true, stdout: "192.168.1.77 dev eth0 lladdr aa:bb:cc:dd:ee:ff STALE\n" };
          }
          if (cmd === "ping") return { ok: false, stderr: "Operation not permitted" };
          return { ok: true, stdout: "" };
        },
        tcpProbeImpl: async (ip) => {
          probedIp = ip;
          return { alive: ip === "192.168.1.77", code: "ECONNREFUSED" };
        },
      }
    );

    const st = await presence.poll();
    assert.equal(probedIp, "192.168.1.77");
    assert.equal(st.isHome, true);
    assert.equal(st.devices[0].method, "arp-mac+tcp");
  });

  it("atomically rolls back >2,000-row truncated NDJSON, .ndjson.gz, and inner-corrupt UHBK3 restores (UH-AUD-03)", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const baseTs = Date.now() - 3600 * 1000;
      db.saveConfig({ ...DEFAULT_CONFIG, location: { ...DEFAULT_CONFIG.location, city: "Edinburgh" } });
      db.saveRuntimeState({
        boost: { targetC: 22.5, startedAt: baseTs, expiresAt: baseTs + 7200 * 1000, durationMinutes: 60 },
      });
      db.insertReading({ ts: baseTs, node_id: 1, indoor_c: 21.2, target_c: 21.5, heating_inferred: 1 });
      db.logEvent("action", "Original Event", "must survive failed restore");
      db.upsertMeterReadings("gas", [{ ts: baseTs, kwh: 3.5 }], "glowmarkt");
      db.upsertTariffRates("AGILE-ORIG", "electricity", [{ validFrom: baseTs, validTo: baseTs + 1800000, ratePence: 14.2 }]);

      const assertPreExistingIntact = (label) => {
        assert.equal(db.getConfig().location.city, "Edinburgh", `${label}: config must remain Edinburgh`);
        assert.equal(db.getRuntimeState().boost?.targetC, 22.5, `${label}: runtime boost must remain intact`);
        const stats = db.getDbStats();
        assert.equal(stats.readingsCount, 1, `${label}: readingsCount must remain 1`);
        assert.equal(stats.eventsCount, 1, `${label}: eventsCount must remain 1`);
        assert.equal(stats.meterReadingsCount, 1, `${label}: meterReadingsCount must remain 1`);
        assert.equal(db.getTariffRatesSince("AGILE-ORIG", "electricity", baseTs - 1000).length, 1, `${label}: tariff_rates must remain intact`);
      };

      // Build >2,500 valid NDJSON rows (crosses BATCH_SIZE = 2000) followed by a truncated JSON line
      const lines = [
        JSON.stringify({
          type: "meta",
          format: "unbound-heat-backup-ndjson",
          version: 2,
          config: { location: { city: "WipedCity" } },
          runtime: { boost: null },
        }),
      ];
      for (let i = 0; i < 2505; i++) {
        lines.push(JSON.stringify({
          type: "reading",
          data: { ts: baseTs - (2600 - i) * 60000, node_id: 1, indoor_c: 19.0, target_c: 20.0, heating_inferred: 0 },
        }));
      }
      lines.push('{"type":"reading","data":{"TRUNCATED');
      const corruptNdjson = lines.join("\n");

      // 1. Plain NDJSON failing after first 2,000-row batch flush
      await assert.rejects(() => db.importBackupNdjsonStream(Readable.from([corruptNdjson])));
      assertPreExistingIntact("truncated >2000-row NDJSON");

      // 2. Truncated .ndjson.gz gunzip stream aborting mid-decompression
      const validNdjson = lines.slice(0, 2200).join("\n") + "\n";
      const gzFull = zlib.gzipSync(Buffer.from(validNdjson, "utf8"));
      const gzTrunc = gzFull.subarray(0, gzFull.length - 10);
      const gunzip = zlib.createGunzip();
      Readable.from([gzTrunc]).pipe(gunzip);
      await assert.rejects(() => db.importBackupNdjsonStream(gunzip));
      assertPreExistingIntact("truncated .ndjson.gz");

      // 3. Valid UHBK3 AES-256-GCM outer tag wrapping inner-corrupt >2,500-row NDJSON
      const enc = await createEncryptedNdjsonStream(Readable.from([corruptNdjson]), "correct-horse-battery");
      const chunks = [];
      for await (const c of enc) chunks.push(c);
      const decStream = await decryptNdjsonStreamBuffer(Buffer.concat(chunks), "correct-horse-battery");
      await assert.rejects(() => db.importBackupNdjsonStream(decStream));
      assertPreExistingIntact("inner-corrupt UHBK3");

      // 4. Non-meta leading {"type":"header"} record rejected with explicit Invalid NDJSON backup metadata
      await assert.rejects(
        () => db.importBackupNdjsonStream('{"type":"header","version":1}\n'),
        /Invalid NDJSON backup metadata/
      );
      assertPreExistingIntact("non-meta header record");

      // 5. Concurrent overlapping restore is rejected cleanly & interleaved WAL telemetry writes during >2,000-row restore succeed atomically
      const validBigLines = lines.slice(0, 2205);
      async function* interleavedChunks() {
        for (let i = 0; i < validBigLines.length; i += 450) {
          yield validBigLines.slice(i, i + 450).join("\n") + "\n";
          db.insertReading({ ts: baseTs - 9999000 + i, node_id: 1, indoor_c: 18.0, target_c: 18.0, heating_inferred: 0 });
          db.insertBoilerTelemetry({ ts: baseTs - 9999000 + i, flowTempC: 45, returnTempC: 35, modulationPct: 20, heatingActive: true });
          await new Promise((r) => setTimeout(r, 4));
        }
      }
      const pFirst = db.importBackupNdjsonStream(Readable.from(interleavedChunks()));
      await new Promise((r) => setTimeout(r, 2));
      await assert.rejects(
        () => db.importBackupNdjsonStream(Readable.from([validNdjson])),
        /Backup restore already in progress/
      );
      const okRes = await pFirst;
      assert.equal(okRes.readings, 2204);
      assert.equal(db.getDbStats().readingsCount, 2204);
      assert.equal(db.getDbStats().boilerTelemetryCount, 0);
      assert.equal(db.db.prepare("PRAGMA database_list").all().length, 1, "restore_stage must always be detached");
    } finally {
      cleanup();
    }
  });
});
