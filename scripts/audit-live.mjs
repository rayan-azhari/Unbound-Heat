#!/usr/bin/env node
/**
 * Unbound Heat — Read-Only Live Host Runtime Audit (Layer 3 Guardrail)
 *
 * Verifies 13 cross-module runtime, physics, eMPC, smart-meter, FDD, Advisor,
 * Boiler Bus, and API-to-UI contract invariants against a running Unbound Heat instance using strictly
 * read-only HTTP GET requests. Never mutates state and never prints secrets.
 *
 * Usage:
 *   node scripts/audit-live.mjs [--url http://127.0.0.1:8080]
 *   UNBOUND_HEAT_TOKEN=... node scripts/audit-live.mjs
 */

import { EMPC_PRESETS } from "../src/empc.mjs";

const args = process.argv.slice(2);
let baseUrl = "http://127.0.0.1:8080";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--url" && args[i + 1]) {
    baseUrl = args[++i];
  } else if (args[i].startsWith("--url=")) {
    baseUrl = args[i].slice("--url=".length);
  }
}
baseUrl = baseUrl.replace(/\/+$/, "");

const token = process.env.UNBOUND_HEAT_TOKEN || "";
const headers = { Accept: "application/json" };
if (token) headers.Authorization = `Bearer ${token}`;

async function fetchJson(pathname) {
  const url = `${baseUrl}${pathname}`;
  const res = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`GET ${pathname} returned non-JSON (HTTP ${res.status})`);
  }
  return { status: res.status, ok: res.ok, json };
}

const results = [];
function record(name, level, detail) {
  results.push({ name, level, detail });
}

function fail(name, detail) { record(name, "FAIL", detail); }
function warn(name, detail) { record(name, "WARN", detail); }
function pass(name, detail) { record(name, "PASS", detail); }

async function main() {
  let healthz;
  let statusRes;
  let planRes;
  try {
    [healthz, statusRes, planRes] = await Promise.all([
      fetchJson("/healthz"),
      fetchJson("/api/status"),
      fetchJson("/api/empc/plan?hours=24"),
    ]);
  } catch (err) {
    console.error(`[audit:live] Could not reach ${baseUrl}: ${err.message}`);
    process.exit(1);
  }

  // 1. /healthz
  const hz = healthz.json || {};
  const thConnected = hz.thermostatConnected ?? hz.matterConnected;
  const driverLabel = hz.thermostatDriver || "matter";
  if (healthz.ok && hz.ok === true && thConnected === true && hz.dbIntegrity === true) {
    pass("1. /healthz", `ok=true, driver=${driverLabel}, thermostatConnected=true, matterConnected=${Boolean(hz.matterConnected)}, dbIntegrity=true`);
  } else {
    fail("1. /healthz", `HTTP ${healthz.status}: ok=${hz.ok}, driver=${driverLabel}, thermostatConnected=${hz.thermostatConnected}, matterConnected=${hz.matterConnected}, dbIntegrity=${hz.dbIntegrity}`);
  }

  if (!statusRes.ok || !statusRes.json || typeof statusRes.json !== "object") {
    fail("2-12. /api/status", `HTTP ${statusRes.status} (if auth is enabled, pass UNBOUND_HEAT_TOKEN)`);
    printSummary();
    process.exit(1);
  }

  const st = statusRes.json;
  const plan = planRes.ok && planRes.json ? planRes.json : null;

  // 2. watchdog.dbIntegrity
  const dbi = st.watchdog?.dbIntegrity;
  if (dbi && dbi.ok === true && dbi.detail === "ok" && Number.isFinite(Number(dbi.checkedAt))) {
    pass("2. SQLite integrity watchdog", `detail="ok", checkedAt=${new Date(dbi.checkedAt).toISOString()}`);
  } else {
    fail("2. SQLite integrity watchdog", `ok=${dbi?.ok}, detail=${JSON.stringify(dbi?.detail)}, checkedAt=${dbi?.checkedAt}`);
  }

  // 3. Primary thermostat
  const th = st.thermostat;
  const activeDriver = st.thermostatDriver || th?.driver || "matter";
  if (th && th.connected === true && th.stale !== true && Number.isFinite(Number(th.temperatureC))) {
    pass("3. Primary thermostat", `driver=${activeDriver}, connected=true, temp=${th.temperatureC}C, target=${th.targetC}C, mode=${th.mode}`);
  } else {
    fail("3. Primary thermostat", `driver=${activeDriver}, connected=${th?.connected}, stale=${th?.stale}, temp=${th?.temperatureC}`);
  }

  // 4. 2R2C EKF twin
  const ekf = st.ekf;
  const absZ = Math.abs(Number(ekf?.lastInnovationZ ?? NaN));
  const ekfAirErrC = Math.abs(Number(th?.temperatureC ?? NaN) - Number(ekf?.tAirC ?? NaN));
  if (
    ekf &&
    ekf.healthy === true &&
    Number.isFinite(absZ) &&
    absZ < 3.5 &&
    Number.isFinite(ekfAirErrC) &&
    ekfAirErrC < 1.0 &&
    Number.isFinite(Number(ekf.htcWPerK))
  ) {
    pass("4. 2R2C EKF digital twin", `healthy=true, |z|=${absZ.toFixed(2)}, |dT|=${ekfAirErrC.toFixed(2)}C, HTC=${ekf.htcWPerK} W/K, tauEnv=${ekf.tauEnvHours}h`);
  } else {
    fail("4. 2R2C EKF digital twin", `healthy=${ekf?.healthy}, z=${ekf?.lastInnovationZ}, |dT|=${Number.isFinite(ekfAirErrC) ? ekfAirErrC.toFixed(2) : "NaN"}C, HTC=${ekf?.htcWPerK}`);
  }

  // 5. Live 24h eMPC plan
  const presetKey = plan?.preset || st.empc?.preset || "balanced";
  const lowerTolC = EMPC_PRESETS[presetKey]?.lowerTolC ?? 0.2;
  if (!plan || plan.ok !== true) {
    fail("5. Live 24h eMPC plan", `plan unavailable or failed (reason=${plan?.reason || "HTTP " + planRes.status})`);
  } else {
    const rmseLimit = Math.max(0.35, Number(plan.baselineComfortRmseC ?? 0.35) + 0.10);
    const rmseOk = presetKey === "eco" || Number(plan.comfortRmseC) <= rmseLimit;
    const speedOk = Number(plan.solveMs) < 80;
    const pMaxOk = Number(plan.pMaxNetKw) > 0;
    if (rmseOk && speedOk && pMaxOk) {
      pass(
        "5. Live 24h eMPC plan",
        `ok=true, mode=${plan.forecastMode || "auto"}, preset=${presetKey}, solveMs=${plan.solveMs}ms, pMaxNetKw=${plan.pMaxNetKw}kW, rmse=${plan.comfortRmseC}C (base ${plan.baselineComfortRmseC}C)`
      );
    } else {
      fail(
        "5. Live 24h eMPC plan",
        `solveMs=${plan.solveMs}ms (<80), pMaxNetKw=${plan.pMaxNetKw} (>0), rmse=${plan.comfortRmseC}C (limit ${rmseLimit.toFixed(2)}C)`
      );
    }
  }

  // 6. Live eMPC trajectory sanity
  const traj = Array.isArray(plan?.trajectory) ? plan.trajectory : [];
  if (traj.length < 8) {
    fail("6. Live eMPC trajectory sanity", `insufficient trajectory points (${traj.length})`);
  } else {
    const targets = traj.map((p) => Number(p.targetC)).filter(Number.isFinite);
    const maxTarget = Math.max(...targets);
    const minTarget = Math.min(...targets);
    const hasSetback = (maxTarget - minTarget) >= 1.5;
    const isDynamicElec = ["octopus_agile", "octopus_cosy", "ha_tariff_sensor"].includes(st.config?.energy?.tariffMode) &&
      (st.config?.energy?.heatingSource || "gas_boiler") !== "gas_boiler";

    let worstPlateauSag = 0;
    let worstPlateauPt = null;
    let worstSetbackU = 0;
    let worstSetbackPt = null;
    let comfortRunLen = 0;
    let reachedComfort = false;

    for (let i = 0; i < traj.length; i++) {
      const pt = traj[i];
      const isComfort = pt.targetC >= maxTarget - 0.1;
      if (isComfort) {
        comfortRunLen++;
        if (pt.tAirC >= pt.targetC - lowerTolC - 0.25) reachedComfort = true;
        // Exclude final 45m (2 half-hour slots) before setback, initial cold warm-up, and full-power recovery right after a timed Off pause
        const nearSetback = (i + 1 < traj.length && traj[i + 1].targetC < pt.targetC - 0.5) ||
          (i + 2 < traj.length && traj[i + 2].targetC < pt.targetC - 0.5);
        const recoveringAfterPause = plan?.forecastMode === "off" && Boolean(plan?.forecastModeUntil) && !reachedComfort && Number(pt.u) >= 0.95;
        if (!nearSetback && !recoveringAfterPause && (reachedComfort || comfortRunLen >= 5)) {
          const sag = pt.targetC - pt.tAirC;
          if (sag > worstPlateauSag) {
            worstPlateauSag = sag;
            worstPlateauPt = pt;
          }
        }
      } else {
        comfortRunLen = 0;
        reachedComfort = false;
      }

      if (hasSetback && !isDynamicElec && pt.targetC <= minTarget + 0.1) {
        // Exclude 3.0h (6 half-hour slots) pre-heat window ahead of upward step (covers cold-weather deep morning recovery)
        let nearPreheat = false;
        for (let f = 1; f <= 6 && i + f < traj.length; f++) {
          if (traj[i + f].targetC > pt.targetC + 0.5) {
            nearPreheat = true;
            break;
          }
        }
        if (!nearPreheat && pt.tAirC > pt.targetC + 0.5 && pt.u > worstSetbackU) {
          worstSetbackU = pt.u;
          worstSetbackPt = pt;
        }
      }
    }

    const sagAllowed = lowerTolC + 0.35;
    const sagOk = worstPlateauSag <= sagAllowed;
    const setbackOk = worstSetbackU <= 0.15;
    if (sagOk && setbackOk) {
      pass(
        "6. Live eMPC trajectory sanity",
        `maxPlateauSag=${worstPlateauSag.toFixed(2)}C (<=${sagAllowed.toFixed(2)}C), maxMidSetbackU=${worstSetbackU.toFixed(2)} (<=0.15)`
      );
    } else {
      const msgs = [];
      if (!sagOk) {
        msgs.push(`plateau sag ${worstPlateauSag.toFixed(2)}C > ${sagAllowed.toFixed(2)}C at ${new Date(worstPlateauPt.ts).toISOString()}`);
      }
      if (!setbackOk) {
        msgs.push(`mid-setback u=${worstSetbackU.toFixed(2)} > 0.15 at ${new Date(worstSetbackPt.ts).toISOString()}`);
      }
      fail("6. Live eMPC trajectory sanity", msgs.join("; "));
    }
  }

  // 7. Smart-meter sync health
  const sm7 = st.smartMeter7d;
  const heatingSource = st.config?.energy?.heatingSource || st.energy7d?.heatingSource || "gas_boiler";
  const gasLag = sm7?.gasDccLagHours != null && sm7.gasDccLagHours !== "" && Number.isFinite(Number(sm7.gasDccLagHours))
    ? Number(sm7.gasDccLagHours)
    : null;
  const elecLag = sm7?.elecDccLagHours != null && sm7.elecDccLagHours !== "" && Number.isFinite(Number(sm7.elecDccLagHours))
    ? Number(sm7.elecDccLagHours)
    : null;
  if (!sm7 || !sm7.enabled) {
    pass("7. Smart-meter sync health", "disabled");
  } else if (sm7.consecutiveFailures === 0 && sm7.lastError == null) {
    if (heatingSource === "gas_boiler" && sm7.hasGasResource && gasLag != null && gasLag >= 12) {
      warn(
        "7. Smart-meter sync health",
        `sync healthy, but gas DCC delayed (gasLag=${gasLag}h${elecLag != null ? `, elecLag=${elecLag}h` : ""})`
      );
    } else if (heatingSource === "gas_boiler" && sm7.hasGasResource && gasLag == null && sm7.awaitingDcc) {
      warn(
        "7. Smart-meter sync health",
        `sync healthy, awaiting initial gas DCC readings (${elecLag != null ? `elecLag=${elecLag}h` : "no published slots yet"})`
      );
    } else if (sm7.upstreamDelayed) {
      warn("7. Smart-meter sync health", `sync healthy, but upstream DCC delayed (${sm7.dccLagHours}h lag)`);
    } else {
      const lagDetail = gasLag != null || elecLag != null
        ? `dccLagHours=${sm7.dccLagHours ?? "n/a"}h (gas=${gasLag ?? "n/a"}h, elec=${elecLag ?? "n/a"}h)`
        : `dccLagHours=${sm7.dccLagHours ?? "n/a"}h`;
      pass("7. Smart-meter sync health", `consecutiveFailures=0, ${lagDetail}`);
    }
  } else {
    fail("7. Smart-meter sync health", `consecutiveFailures=${sm7.consecutiveFailures}, lastError=${sm7.lastError}`);
  }

  // 8. Smart-meter reconciliation
  const rec = sm7?.reconciliation;
  if (!sm7 || !sm7.enabled) {
    pass("8. Smart-meter reconciliation", "smart meter disabled");
  } else if (!rec) {
    warn("8. Smart-meter reconciliation", "awaiting aligned smart-meter data");
  } else if (Number(rec.alignedHours) <= 0) {
    fail("8. Smart-meter reconciliation", `alignedHours=${rec.alignedHours} (expected > 0)`);
  } else if (Number(rec.missingMeterSlots) > 0) {
    warn(
      "8. Smart-meter reconciliation",
      `alignedHours=${rec.alignedHours}h, missingMeterSlots=${rec.missingMeterSlots} DCC hole(s) detected`
    );
  } else {
    pass(
      "8. Smart-meter reconciliation",
      `alignedHours=${rec.alignedHours}h, missingMeterSlots=0, metered=${rec.meteredGasKwh} kWh`
    );
  }

  // 9. Cross-module FDD <-> Smart-Meter gas parity
  const fddGas = st.fdd?.disaggregation?.totalGasKwh;
  const smGas = rec?.meteredGasKwh;
  if (fddGas != null && smGas != null && Number.isFinite(Number(fddGas)) && Number.isFinite(Number(smGas))) {
    const diff = Math.abs(Number(fddGas) - Number(smGas));
    if (diff <= 1.5) {
      pass("9. FDD <-> Smart-Meter parity", `FDD=${fddGas} kWh vs SM7d=${smGas} kWh (diff=${diff.toFixed(2)} kWh)`);
    } else {
      fail("9. FDD <-> Smart-Meter parity", `FDD=${fddGas} kWh diverged from SM7d=${smGas} kWh (diff=${diff.toFixed(2)} kWh > 1.5)`);
    }
  } else {
    pass("9. FDD <-> Smart-Meter parity", "skipped (insufficient overlapping gas data)");
  }

  // 10. Advisor fingerprint & recommendation hygiene
  const adv = st.optimalAdvisor;
  if (!adv) {
    fail("10. Optimal Advisor hygiene", "optimalAdvisor missing from /api/status");
  } else {
    const recs = Array.isArray(adv.recommendations) ? adv.recommendations : [];
    const seenIds = new Set();
    const bad = [];
    for (const r of recs) {
      if (!r.id || typeof r.id !== "string") bad.push("missing id");
      else if (seenIds.has(r.id)) bad.push(`duplicate id "${r.id}"`);
      seenIds.add(r.id);
      if (!Number.isFinite(Number(r.monthlySavingsGbp)) || Number(r.monthlySavingsGbp) < 0) {
        bad.push(`${r.id}: invalid monthlySavingsGbp=${r.monthlySavingsGbp}`);
      }
      if (r.fingerprint !== undefined) {
        if (!r.fingerprint || typeof r.fingerprint !== "string" || /(?:gbp|£|rmse|sav|\d{10,})/i.test(r.fingerprint)) {
          bad.push(`${r.id}: volatile/invalid fingerprint "${r.fingerprint}"`);
        }
      }
    }
    if (bad.length > 0) {
      fail("10. Optimal Advisor hygiene", bad.join("; "));
    } else {
      pass(
        "10. Optimal Advisor hygiene",
        `available=${adv.available}, ${recs.length} active rec(s), snoozed=${adv.snoozedCount ?? 0}`
      );
    }
  }

  // 11. Boiler Bus recommendation & health
  const bb = st.bridges?.boilerBus;
  const bbCfg = st.config?.bridges?.boilerBus || {};
  const minF = Number(bbCfg.minFlowC ?? 38);
  const maxF = Number(bbCfg.maxFlowC ?? 68);
  const recFlow = bb?.recommendedFlow?.flowTempC;
  if (!bb) {
    fail("11. Boiler Bus status", "bridges.boilerBus missing from /api/status");
  } else if (!Number.isFinite(Number(recFlow)) || Number(recFlow) < minF || Number(recFlow) > maxF) {
    fail("11. Boiler Bus status", `recommendedFlow.flowTempC=${recFlow} outside [${minF}, ${maxF}]`);
  } else if (bb.enabled && (!bb.healthy || bb.failSafeReverted)) {
    fail("11. Boiler Bus status", `enabled=true but healthy=${bb.healthy}, failSafeReverted=${bb.failSafeReverted}`);
  } else {
    pass(
      "11. Boiler Bus status",
      `enabled=${Boolean(bb.enabled)}, recommendedFlow=${recFlow}C in [${minF}, ${maxF}]C`
    );
  }

  // 12. FDD incidents
  const incidents = Array.isArray(st.fdd?.incidents) ? st.fdd.incidents : [];
  const acute = incidents.filter((i) => i.immediatePush);
  if (acute.length > 0) {
    warn("12. FDD fault diagnostics", `${acute.length} acute incident(s): ${acute.map((i) => i.id).join(", ")}`);
  } else if (incidents.length > 0) {
    warn("12. FDD fault diagnostics", `${incidents.length} slow-drift notice(s): ${incidents.map((i) => i.id).join(", ")}`);
  } else {
    pass("12. FDD fault diagnostics", "0 active incidents (all 5 CUSUM detectors healthy)");
  }

  // 13. API <-> UI contract parity (critical UI fields exist & populated)
  const contractMissing = [];
  if (ekf && ekf.healthy === true && ekf.lastIdentifiedAt != null && !Number.isFinite(Number(ekf.htcCi95))) {
    contractMissing.push("ekf.htcCi95");
  }
  if (st.hygrothermal?.available) {
    for (const k of ["tOperativeC", "tSurfC", "rhSurfPct", "vttMouldIndex"]) {
      if (!Number.isFinite(Number(st.hygrothermal[k]))) contractMissing.push(`hygrothermal.${k}`);
    }
  }
  if (!st.thermostat || !Object.prototype.hasOwnProperty.call(st.thermostat, "piHeatingDemand")) {
    contractMissing.push("thermostat.piHeatingDemand");
  }
  for (const k of ["serviceDue", "serviceOverdue", "bleedCheckDue", "valveExerciseDue"]) {
    if (typeof st.maintenance?.[k] !== "boolean") contractMissing.push(`maintenance.${k}`);
  }
  const legAdv = st.bridges?.localMeter?.legionellaAdvisory;
  if (!legAdv || typeof legAdv.due !== "boolean" || !Object.prototype.hasOwnProperty.call(legAdv, "recommendedSlot")) {
    contractMissing.push("bridges.localMeter.legionellaAdvisory");
  }
  if (sm7?.enabled && sm7?.htc?.htcWPerK != null && !Number.isFinite(Number(sm7.htc.calmHtcWPerK))) {
    contractMissing.push("smartMeter7d.htc.calmHtcWPerK");
  }
  if (contractMissing.length > 0) {
    fail("13. API <-> UI contract parity", `missing/invalid: ${contractMissing.join(", ")}`);
  } else {
    pass(
      "13. API <-> UI contract parity",
      `ekf.htcCi95=${ekf?.htcCi95 ?? "n/a"}, hygro.tOperativeC=${st.hygrothermal?.tOperativeC ?? "n/a"}, piHeatingDemand & maintenance/bridges keys valid`
    );
  }

  const failed = printSummary();
  process.exit(failed > 0 ? 1 : 0);
}

function printSummary() {
  let passCount = 0;
  let warnCount = 0;
  let failCount = 0;
  console.log(`\nUnbound Heat Live Audit (${baseUrl})`);
  console.log("=".repeat(64));
  for (const r of results) {
    if (r.level === "PASS") passCount++;
    else if (r.level === "WARN") warnCount++;
    else failCount++;
    const tag = r.level === "PASS" ? "PASS" : r.level === "WARN" ? "WARN" : "FAIL";
    console.log(`[${tag}] ${r.name}: ${r.detail}`);
  }
  console.log("=".repeat(64));
  console.log(`Summary: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL\n`);
  return failCount;
}

main().catch((err) => {
  console.error(`[audit:live] Unexpected error: ${err.message}`);
  process.exit(1);
});
