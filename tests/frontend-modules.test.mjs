/**
 * Unbound Heat v2.6.0 — Zero-Build Frontend ES Module Unit Tests
 * Imports public/js/*.mjs directly in Node.js to verify UI geometry, timezone, storage, and chart invariants.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { safeGetStorage, safeSetStorage, safeGetJsonStorage } from "../public/js/storage.mjs";
import {
  normalizeApiUrl,
  getHomeTodayDateStr,
  shiftDateStr,
  formatDayNavLabel,
  formatHomeTime,
  toHomeDateTimeInputValue,
  timeAgo,
} from "../public/js/time.mjs";
import { buildTimelineSegments, parseMin } from "../public/js/timeline.mjs";
import { polarPoint, pointerToDialTemp, createDialRequestGuard } from "../public/js/dial.mjs";
import {
  computeAxisBounds,
  findNearestReadingIndex,
  splitContiguousSegments,
  formatChartAxisLabel,
} from "../public/js/chart.mjs";

describe("v2.6.0 Frontend ES Modules (public/js/*.mjs)", () => {
  it("handles Safari Private Mode throwing localStorage safely in storage.mjs", () => {
    const throwingStorage = {
      getItem() { throw new Error("SecurityError: storage disabled"); },
      setItem() { throw new Error("QuotaExceededError"); },
    };
    assert.equal(safeGetStorage("k", "fallback", throwingStorage), "fallback");
    assert.equal(safeSetStorage("k", "v", throwingStorage), false);
    assert.deepEqual(safeGetJsonStorage("k", { ok: true }, throwingStorage), { ok: true });

    const mem = new Map();
    const okStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, v),
    };
    assert.equal(safeSetStorage("obj", JSON.stringify({ a: 1 }), okStorage), true);
    assert.deepEqual(safeGetJsonStorage("obj", null, okStorage), { a: 1 });
  });

  it("normalizes Home Assistant Ingress API URLs without trailing slash and formats dates in home timezone", () => {
    assert.equal(
      normalizeApiUrl("/api/status", "https://ha.local/api/hassio_ingress/abc123token"),
      "https://ha.local/api/hassio_ingress/abc123token/api/status"
    );
    assert.equal(
      normalizeApiUrl("api/status", "https://ha.local/api/hassio_ingress/abc123token/"),
      "https://ha.local/api/hassio_ingress/abc123token/api/status"
    );
    assert.equal(
      normalizeApiUrl("/api/status", "http://192.168.1.50:8080/index.html"),
      "http://192.168.1.50:8080/api/status"
    );

    // Home-timezone formatting (BST in July = UTC+1)
    assert.equal(toHomeDateTimeInputValue("2026-07-15T18:30:00Z", "Europe/London"), "2026-07-15T19:30");
    assert.equal(formatHomeTime(Date.UTC(2026, 6, 15, 18, 30, 0), "Europe/London"), "19:30");
    assert.equal(getHomeTodayDateStr("Europe/London", Date.UTC(2026, 6, 15, 23, 30, 0)), "2026-07-16");
    assert.equal(shiftDateStr("2026-03-01", -1), "2026-02-28");
    assert.ok(formatDayNavLabel("2026-01-15", "2026-01-15").startsWith("Today"));
    assert.ok(formatDayNavLabel("2026-01-14", "2026-01-15").startsWith("Yesterday"));
    assert.equal(timeAgo(1000, 1000 + 30000), "just now");
    assert.equal(timeAgo(1000, 1000 + 5 * 60000), "5m ago");
  });

  it("prepends midnight wrap-around block in 24h schedule timeline geometry", () => {
    assert.equal(parseMin("07:30"), 450);
    const segs = buildTimelineSegments([
      { start: "22:00", targetC: 17.5, label: "Night" },
      { start: "07:00", targetC: 21.0, label: "Morning" },
    ]);
    assert.equal(segs.length, 3);
    assert.equal(segs[0].wrapped, true);
    assert.equal(segs[0].startMin, 0);
    assert.equal(segs[0].endMin, 420);
    assert.equal(segs[0].targetC, 17.5);
    const totalPct = segs.reduce((a, s) => a + s.widthPct, 0);
    assert.ok(Math.abs(totalPct - 100) < 1e-6);
  });

  it("computes rotary dial geometry with inner dead radius, 0.5°C snap, and monotonic request guard", () => {
    const pMid = polarPoint(17.5);
    assert.ok(Math.abs(pMid.pct - 0.5) < 1e-6);

    const rect = { left: 0, top: 0, width: 280, height: 280 };
    // Tap right on the center readout -> ignored
    assert.equal(pointerToDialTemp({ clientX: 140, clientY: 140, rect }), null);
    // Tap directly at top (12 o'clock = 270° = midpoint of 135°..405° => 17.5°C)
    assert.equal(pointerToDialTemp({ clientX: 140, clientY: 30, rect }), 17.5);

    const guard = createDialRequestGuard();
    const t1 = guard.next();
    const t2 = guard.next();
    assert.equal(guard.isLatest(t1), false);
    assert.equal(guard.isLatest(t2), true);
  });

  it("computes chart bounds on 100k points without stack overflow, binary-searches across gaps, and splits outage segments", () => {
    const large = new Array(100000);
    for (let i = 0; i < large.length; i++) {
      large[i] = {
        ts: 1700000000000 + i * 60000,
        indoor_c: 18 + (i % 50) * 0.1,
        target_c: 20.5,
        outdoor_c: 3 + (i % 20) * 0.2,
        humidity_pct: 45 + (i % 30),
      };
    }
    const bounds = computeAxisBounds(large, { indoor: true, target: true, outdoor: true, humidity: true });
    assert.ok(bounds.minY <= 3 && bounds.maxY >= 23);
    assert.ok(bounds.minHum <= 20 && bounds.maxHum >= 80);

    // Binary search nearest timestamp across a 2-hour telemetry outage
    const gapped = [
      { ts: 0, indoor_c: 19.0 },
      { ts: 600000, indoor_c: 19.2 },
      { ts: 7800000, indoor_c: 20.0 },
      { ts: 8400000, indoor_c: 20.2 },
    ];
    assert.equal(findNearestReadingIndex(gapped, 700000), 1);
    assert.equal(findNearestReadingIndex(gapped, 7500000), 2);

    const segs = splitContiguousSegments(gapped, "indoor_c", 20 * 60000);
    assert.equal(segs.length, 2);
    assert.equal(segs[0].length, 2);
    assert.equal(segs[1].length, 2);

    // Axis label switches from HH:MM (intraday) to date ("15 Jan") for multi-day span
    const t = Date.UTC(2026, 0, 15, 14, 30, 0);
    assert.equal(formatChartAxisLabel(t, 12 * 3600000, "Europe/London"), "14:30");
    assert.match(formatChartAxisLabel(t, 72 * 3600000, "Europe/London"), /15\s+Jan/);
  });
});

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarizePredictiveTimeline, renderPredictiveTimelineCanvas } from "../public/js/predictive-timeline.mjs";
import { buildRoomCardsModel, renderRoomGridHtml, renderFddDisaggHtml } from "../public/js/room-grid.mjs";
import { resolveUiExperienceState, persistUiMode, persistKioskMode, isNightDimHour, applyExperienceClasses } from "../public/js/kiosk.mjs";
import { isBarcodeDetectorSupported, extractMatterPairingPayload } from "../public/js/qr-scanner.mjs";
import { computeWhatIfReplay } from "../src/insights.mjs";

const __testsDir = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__testsDir, "..");

describe("v3.0.0 Pillar 8: Everyday/Thermal Lab, Predictive Timeline, Room Grid, Kiosk, QR & What-If Coach", () => {
  it("renders Past 12h -> Next 24h Predictive Timeline canvas and summarizes trajectory cleanly", () => {
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const historyReadings = Array.from({ length: 24 }, (_, i) => ({
      ts: now - (24 - i) * 30 * 60000,
      indoor_c: 19.2 + i * 0.03,
      target_c: 20.0,
      heating_inferred: i % 3 === 0 ? 1 : 0,
    }));
    const trajectory = Array.from({ length: 48 }, (_, i) => ({
      ts: now + i * 30 * 60000,
      tAirC: 19.9 + Math.sin(i / 6) * 0.6,
      tEnvC: 19.1,
      targetC: 20.5,
      u: i >= 8 && i < 14 ? 0 : 0.45,
      unitPence: i >= 8 && i < 14 ? 42.0 : 14.0,
      gco2: 110,
    }));

    const sum = summarizePredictiveTimeline({
      ok: true,
      projectedCostPence: 215,
      counterfactualSavingsPence: 18,
      counterfactualSavingsPct: 7.7,
      trajectory,
    }, "£");
    assert.equal(sum.ready, true);
    assert.match(sum.headline, /£2\.15/);
    assert.match(sum.headline, /42p peak/);
    assert.match(sum.savingsText, /18p/);

    // Mock 2D canvas context
    let strokes = 0;
    let fills = 0;
    const mockCtx = {
      save() {}, restore() {}, scale() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
      stroke() { strokes++; }, fill() { fills++; },
      fillRect() { fills++; }, fillText() {}, setLineDash() {},
    };
    const canvas = { width: 480, height: 215, clientWidth: 480, clientHeight: 215, getContext: () => mockCtx };
    const out = renderPredictiveTimelineCanvas(canvas, { historyReadings, trajectory, nowMs: now, isDark: true });
    assert.equal(out.histCount, 24);
    assert.equal(out.trajCount, 48);
    assert.ok(strokes >= 8 && fills >= 6);
  });

  it("builds Whole-Home Room Grid cards, escapes XSS, and renders FDD stacked gas breakdown", () => {
    const cards = buildRoomCardsModel({
      rooms: [
        { nodeId: 1, name: "Living <script>", thermostat: { available: true, temperatureC: 19.2, targetC: 21.0, mode: "heat", batteryPct: 88 }, decision: { desiredMode: "heat", desiredTargetC: 21.0, reasonCode: "schedule" } },
        { nodeId: 2, name: "Bedroom", thermostat: { available: true, temperatureC: 20.5, targetC: 20.5, mode: "heat" }, decision: { desiredMode: "heat", desiredTargetC: 20.5, reasonCode: "schedule" } },
      ],
      hydraulicBalance: { rooms: [{ nodeId: 1, flagged: true, note: "Slow warm-up" }] },
    });
    assert.equal(cards.length, 2);
    assert.equal(cards[0].balanceFlagged, true);
    assert.equal(cards[0].stateTone, "heat");
    assert.equal(cards[1].stateTone, "ok");

    const html = renderRoomGridHtml(cards, 1);
    assert.ok(!html.includes("<script>"), "Room name must be HTML-escaped");
    assert.match(html, /Check radiator/);

    const fddHtml = renderFddDisaggHtml({
      healthy: false,
      incidents: [{ title: "Boiler short-cycling", detail: "6.0 cycles/hr", immediatePush: true }],
      disaggregation: { totalGasKwh: 80, spaceHeatingKwh: 56, dhwKwh: 16, hobOvenKwh: 5, standbyTrickleKwh: 3, standbyDailyKwh: 0.43, spacePct: 70, dhwPct: 20, hobPct: 6.2, standbyPct: 3.8 },
    });
    assert.match(fddHtml, /7-Day Gas Breakdown/);
    assert.match(fddHtml, /ACUTE/);
  });

  it("manages Everyday vs Thermal Lab mode, Kiosk auto-dim, QR payload parsing, What-If Replay & SW precache list", () => {
    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };

    // Default experience is calm Everyday Mode with Kiosk off
    assert.deepEqual(resolveUiExperienceState({ search: "", storage }), { mode: "everyday", kiosk: false });
    persistUiMode("lab", storage);
    persistKioskMode(true, storage);
    assert.deepEqual(resolveUiExperienceState({ search: "", storage }), { mode: "lab", kiosk: true });
    assert.deepEqual(resolveUiExperienceState({ search: "?mode=everyday&kiosk=0", storage }), { mode: "everyday", kiosk: false });

    assert.equal(isNightDimHour(23), true);
    assert.equal(isNightDimHour(2), true);
    assert.equal(isNightDimHour(14), false);

    const toggled = new Map();
    applyExperienceClasses({ classList: { toggle: (c, v) => toggled.set(c, v) } }, { mode: "everyday", kiosk: true, nightDim: true });
    assert.equal(toggled.get("ui-everyday"), true);
    assert.equal(toggled.get("kiosk-mode"), true);
    assert.equal(toggled.get("kiosk-night-dim"), true);

    // Matter QR payload parser
    assert.equal(isBarcodeDetectorSupported({}), false);
    assert.equal(extractMatterPairingPayload("MT:Y.K9042C00KA0648G00"), "MT:Y.K9042C00KA0648G00");
    assert.equal(extractMatterPairingPayload("3497-011-2332"), "34970112332");
    assert.equal(extractMatterPairingPayload("https://example.com"), null);

    // 30-Day What-If Replay Coach: lowering target by -1.0°C and flow to 50°C saves money!
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const readings = Array.from({ length: 240 }, (_, i) => ({
      ts: t0 + i * 30 * 60000,
      indoor_c: 20.5,
      target_c: 20.5,
      outdoor_c: 5.0,
      heating_inferred: 1,
      presence_home: i % 8 === 0 ? 0 : 1,
    }));
    const wi = computeWhatIfReplay({
      readings,
      flatProfile: { boilerFlowTempC: 62 },
      energyCfg: { unitRatePence: 6.24, awayC: 16 },
      deltaTargetC: -1.0,
      simFlowTempC: 50,
      awaySetbackC: 15,
    });
    assert.equal(wi.available, true);
    assert.ok(wi.deltaMonthlyGbp < -5, `Lowering target + flow temp should save > £5/mo, got ${wi.deltaMonthlyGbp}`);

    // Verify public/sw.js precaches EVERY public/js/*.mjs module!
    const swSrc = fs.readFileSync(path.join(REPO_ROOT, "public", "sw.js"), "utf8");
    const jsFiles = fs.readdirSync(path.join(REPO_ROOT, "public", "js")).filter((f) => f.endsWith(".mjs"));
    for (const f of jsFiles) {
      assert.ok(swSrc.includes(`./js/${f}`), `public/sw.js must precache ./js/${f}`);
    }
  });
});
