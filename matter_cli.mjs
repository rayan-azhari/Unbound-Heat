#!/usr/bin/env node
// Local Matter CLI for Matter-over-Thread thermostats via python-matter-server / matterjs-server
import {
  detectEndpoints,
  parseMatterTemp,
  parseMatterHumidity,
  assertMatterWriteStatusOk,
} from "./src/matter-client.mjs";

const WS_URL = process.env.MATTER_WS_URL || "ws://127.0.0.1:5580/ws";
const NODE_ID = Number(process.env.MATTER_NODE_ID || 1);
const [,, cmd, ...args] = process.argv;

if (!cmd) {
  console.error(`Usage: node matter_cli.mjs <command>
Commands:
  status                       Show live temperature, target setpoint, mode, demand, and humidity
  set-temp <celsius>           Set target heating temperature (clamped to device limits)
  set-mode <heat|off|auto>     Set thermostat mode
  nodes                        Dump raw Matter node data
  commission <code> [--ble]    Commission a new Matter device (11/21-digit code or MT:... QR payload)
  info                         Show Matter server info`);
  process.exit(1);
}

const SYSTEM_MODES = {
  0: "off",
  1: "auto",
  3: "cool",
  4: "heat",
  5: "emergency_heat",
  6: "precooling",
  7: "fan_only",
  8: "dry",
  9: "sleep",
};

function formatStatus(node) {
  const a = node.attributes || {};
  const ep = detectEndpoints(a);
  const tPrefix = `${ep.thermostatEp}/513`;
  const hPrefix = `${ep.humidityEp}/1029`;
  const temp = parseMatterTemp(a[`${tPrefix}/0`]);
  const target = parseMatterTemp(a[`${tPrefix}/18`]);
  const absMin = parseMatterTemp(a[`${tPrefix}/3`]) ?? 5.0;
  const absMax = parseMatterTemp(a[`${tPrefix}/4`]) ?? 30.0;
  const minLim = parseMatterTemp(a[`${tPrefix}/21`]);
  const maxLim = parseMatterTemp(a[`${tPrefix}/22`]);
  const minT = Math.max(absMin, minLim ?? absMin);
  const maxT = Math.min(absMax, maxLim ?? absMax);
  const modeNum = a[`${tPrefix}/28`];
  const mode = SYSTEM_MODES[modeNum] ?? `unknown(${modeNum})`;
  const humidity = parseMatterHumidity(a[`${hPrefix}/0`]);
  const piDemand = a[`${tPrefix}/8`] != null ? Number(a[`${tPrefix}/8`]) : null;
  const runningState = a[`${tPrefix}/41`] != null ? Number(a[`${tPrefix}/41`]) : null;

  return {
    node_id: node.node_id,
    available: node.available,
    thermostat_ep: ep.thermostatEp,
    vendor: a["0/40/1"] ?? null,
    model: a["0/40/3"] ?? null,
    serial: a["0/40/15"] ?? null,
    firmware: a["0/40/10"] ?? null,
    temperature_c: temp,
    target_c: target,
    range_c: [Number(minT.toFixed(1)), Number(maxT.toFixed(1))],
    mode,
    pi_heating_demand_pct: Number.isFinite(piDemand) ? piDemand : null,
    running_state: Number.isFinite(runningState) ? runningState : null,
    humidity_pct: humidity,
  };
}

function cleanCommissionCode(raw) {
  const trimmed = String(raw || "").trim();
  if (/^MT:/i.test(trimmed)) {
    return trimmed.toUpperCase().replace(/[^0-9A-Z:.*-]/g, "");
  }
  return trimmed.replace(/[^0-9-]/g, "");
}

async function run() {
  const ws = new WebSocket(WS_URL);

  const sendCommand = (command, commandArgs = {}, timeoutMs = 25000) => new Promise((resolve, reject) => {
    const id = String(Date.now()) + "-" + Math.random().toString(36).slice(2, 6);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Matter command '${command}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onClose = () => {
      cleanup();
      reject(new Error("Matter WebSocket closed unexpectedly"));
    };
    const onError = (e) => {
      cleanup();
      reject(new Error(`WebSocket error: ${e.message || e}`));
    };
    const onMessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.message_id === id) {
        cleanup();
        if (msg.error_code !== undefined) {
          reject(new Error(`Matter error ${msg.error_code}: ${msg.details || "unknown"}`));
        } else {
          resolve(msg.result);
        }
      }
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    ws.send(JSON.stringify({ message_id: id, command, args: commandArgs }));
  });

  const serverInfo = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Matter server_info")), 10000);
    ws.addEventListener("error", (e) => { clearTimeout(timer); reject(new Error(`WebSocket error: ${e.message || e}`)); }, { once: true });
    ws.addEventListener("close", () => { clearTimeout(timer); reject(new Error("Matter server closed connection")); }, { once: true });
    ws.addEventListener("message", (event) => {
      clearTimeout(timer);
      try { resolve(JSON.parse(event.data)); } catch (err) { reject(err); }
    }, { once: true });
  });

  try {
    if (cmd === "info") {
      console.log(JSON.stringify(serverInfo, null, 2));
    } else if (cmd === "nodes") {
      console.log(JSON.stringify(await sendCommand("get_nodes"), null, 2));
    } else if (cmd === "status") {
      const node = await sendCommand("get_node", { node_id: NODE_ID });
      console.log(JSON.stringify(formatStatus(node), null, 2));
    } else if (cmd === "set-temp") {
      const c = Number(args[0]);
      if (!Number.isFinite(c) || c < 4 || c > 35) {
        throw new Error("Temperature must be a valid number between 4.0 and 35.0 °C");
      }
      const node = await sendCommand("get_node", { node_id: NODE_ID });
      const st = formatStatus(node);
      const clamped = Math.max(st.range_c[0], Math.min(st.range_c[1], Math.round(c * 2) / 2));
      const value = Math.round(clamped * 100);
      const res = await sendCommand("write_attribute", {
        node_id: NODE_ID,
        attribute_path: `${st.thermostat_ep}/513/18`,
        value,
      });
      assertMatterWriteStatusOk(res);
      console.log(JSON.stringify({ ok: true, target_c: value / 100, result: res }, null, 2));
    } else if (cmd === "set-mode") {
      const modeStr = (args[0] || "").toLowerCase();
      const map = { off: 0, auto: 1, heat: 4 };
      if (!(modeStr in map)) throw new Error("Mode must be 'heat', 'off', or 'auto'");
      const node = await sendCommand("get_node", { node_id: NODE_ID });
      const ep = detectEndpoints(node.attributes || {});
      const res = await sendCommand("write_attribute", {
        node_id: NODE_ID,
        attribute_path: `${ep.thermostatEp}/513/28`,
        value: map[modeStr],
      });
      assertMatterWriteStatusOk(res);
      console.log(JSON.stringify({ ok: true, mode: modeStr, result: res }, null, 2));
    } else if (cmd === "commission") {
      const code = args[0];
      if (!code) throw new Error("Missing pairing code");
      const useBle = args.includes("--ble");
      const cleaned = cleanCommissionCode(code);
      const res = await sendCommand("commission_with_code", {
        code: cleaned,
        network_only: !useBle,
      }, 95000);
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "raw") {
      const rawCmd = args[0];
      const rawArgs = args[1] ? JSON.parse(args[1]) : {};
      console.log(JSON.stringify(await sendCommand(rawCmd, rawArgs), null, 2));
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    try { ws.close(); } catch {}
  }
}

run().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
