#!/usr/bin/env node
// Local Matter CLI for tado° X Wireless Temperature Sensor X via python-matter-server

const WS_URL = process.env.MATTER_WS_URL || "ws://127.0.0.1:5580/ws";
const NODE_ID = Number(process.env.MATTER_NODE_ID || 1);
const [,, cmd, ...args] = process.argv;

if (!cmd) {
  console.error(`Usage: node matter_cli.mjs <command>
Commands:
  status                 Show live temperature, target setpoint, mode, and humidity
  set-temp <celsius>     Set target heating temperature (5.0 - 30.0 °C)
  set-mode <heat|off>    Set thermostat mode to heat or off
  nodes                  Dump raw Matter node data
  commission <code>      Commission a new Matter device over IPv6/Thread
  info                   Show Matter server info`);
  process.exit(1);
}

const SYSTEM_MODES = { 0: "off", 1: "auto", 4: "heat" };

function formatStatus(node) {
  const a = node.attributes || {};
  const temp = a["1/513/0"] != null ? (a["1/513/0"] / 100).toFixed(2) : "n/a";
  const target = a["1/513/18"] != null ? (a["1/513/18"] / 100).toFixed(2) : "n/a";
  const minT = a["1/513/3"] != null ? (a["1/513/3"] / 100).toFixed(1) : "5.0";
  const maxT = a["1/513/4"] != null ? (a["1/513/4"] / 100).toFixed(1) : "30.0";
  const modeNum = a["1/513/28"];
  const mode = SYSTEM_MODES[modeNum] ?? `unknown(${modeNum})`;
  const humidity = a["2/1029/0"] != null ? (a["2/1029/0"] / 100).toFixed(2) : "n/a";

  return {
    node_id: node.node_id,
    available: node.available,
    vendor: a["0/40/1"],
    model: a["0/40/3"],
    serial: a["0/40/15"],
    firmware: a["0/40/10"],
    temperature_c: Number(temp),
    target_c: Number(target),
    range_c: [Number(minT), Number(maxT)],
    mode,
    humidity_pct: Number(humidity),
  };
}

async function run() {
  const ws = new WebSocket(WS_URL);

  const sendCommand = (command, commandArgs = {}) => new Promise((resolve, reject) => {
    const id = String(Date.now()) + "-" + Math.random().toString(36).slice(2, 6);
    const onMessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.message_id === id) {
        ws.removeEventListener("message", onMessage);
        if (msg.error_code !== undefined) {
          reject(new Error(`Matter error ${msg.error_code}: ${msg.details}`));
        } else {
          resolve(msg.result);
        }
      }
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ message_id: id, command, args: commandArgs }));
  });

  const serverInfo = await new Promise((resolve, reject) => {
    ws.addEventListener("error", (e) => reject(new Error(`WebSocket error: ${e.message || e}`)));
    ws.addEventListener("message", (event) => resolve(JSON.parse(event.data)), { once: true });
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
      if (Number.isNaN(c) || c < 5 || c > 30) {
        throw new Error("Temperature must be between 5.0 and 30.0 °C");
      }
      const value = Math.round(c * 100);
      const res = await sendCommand("write_attribute", {
        node_id: NODE_ID,
        attribute_path: "1/513/18",
        value,
      });
      console.log(JSON.stringify({ ok: true, target_c: value / 100, result: res }, null, 2));
    } else if (cmd === "set-mode") {
      const modeStr = (args[0] || "").toLowerCase();
      const map = { off: 0, heat: 4 };
      if (!(modeStr in map)) throw new Error("Mode must be 'heat' or 'off'");
      const res = await sendCommand("write_attribute", {
        node_id: NODE_ID,
        attribute_path: "1/513/28",
        value: map[modeStr],
      });
      console.log(JSON.stringify({ ok: true, mode: modeStr, result: res }, null, 2));
    } else if (cmd === "commission") {
      const code = args[0];
      if (!code) throw new Error("Missing pairing code");
      const res = await sendCommand("commission_with_code", {
        code: code.replace(/[^0-9A-Za-z-]/g, ""),
        network_only: true,
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "raw") {
      const rawCmd = args[0];
      const rawArgs = args[1] ? JSON.parse(args[1]) : {};
      console.log(JSON.stringify(await sendCommand(rawCmd, rawArgs), null, 2));
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    ws.close();
  }
}

run().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
