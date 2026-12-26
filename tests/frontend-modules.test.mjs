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
  formatDayCardLabel,
  formatHomeTime,
  formatHomeDateTime,
  getHomeMinutesOfDay,
  toHomeDateTimeInputValue,
  timeAgo,
} from "../public/js/time.mjs";
import { buildTimelineSegments, parseMin, tempColor } from "../public/js/timeline.mjs";
import { polarPoint, pointerToDialTemp, createDialRequestGuard } from "../public/js/dial.mjs";
import {
  computeAxisBounds,
  findNearestReadingIndex,
  splitContiguousSegments,
  formatChartAxisLabel,
  renderTempChartCanvas,
} from "../public/js/chart.mjs";
import { buildBackupExportRequest, classifyBackupUpload } from "../public/js/backup-io.mjs";
import {
  extractEverydaySummary,
  extractLabPanelsViewModel,
  buildAdaptiveBoostPresets,
  saveCachedStatusSnapshot,
  loadCachedStatusSnapshot,
} from "../public/js/status-adapter.mjs";
import { computeRovingNextIndex, bindRovingKeyNavigation } from "../public/js/roving-a11y.mjs";
import {
  GUIDE_CATEGORIES,
  GUIDE_CHAPTERS,
  PRIORITY_LADDER,
  QUICK_SCENARIOS,
  PLAIN_GLOSSARY,
  HELP_TOPIC_TO_GUIDE_ID,
  getAllGuideArticles,
  getGuideArticleById,
  getGuideArticleForHelpTopic,
  getAdjacentGuideArticles,
  searchGuideArticles,
  renderUserGuideMarkdown,
} from "../public/js/user-guide.mjs";
import { createAppServer } from "../src/server.mjs";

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
    assert.match(sum.headline, /Forecast £2\.15/);
    assert.match(sum.headline, /42p peak/);
    assert.match(sum.savingsText, /18p.*forecast weather/);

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
    assert.equal((out.yMax - out.yMin) % out.yStep, 0, "Predictive timeline Y-axis must divide evenly by exact integer yStep");
  });

  it("snaps Predictive Timeline and History Chart Y-axes to exact integer gridlines (zero fractional label rounding drift)", () => {
    // Regression: previously a 7C span (16..23) divided by 4 produced fractional ticks (17.75, 19.5, 21.25)
    // rounded to 18, 20, 21 — making a constant 21.0C target look like ~20.75C and jump between Eco/Balanced/Comfort!
    const now = Date.UTC(2026, 11, 23, 13, 45, 0);
    const hist = [
      { ts: now - 6 * 3600000, indoor_c: 18.6, target_c: 17.5, heating_inferred: 0 },
      { ts: now - 2 * 3600000, indoor_c: 21.5, target_c: 21.0, heating_inferred: 1 },
      { ts: now - 60000, indoor_c: 20.9, target_c: 21.0, heating_inferred: 0 },
    ];
    const makeTraj = (minEnvC, maxHigh95C) => [
      { ts: now + 30 * 60000, tAirC: 20.8, tEnvC: 19.0, targetC: 21.0, tAirLow95C: 20.2, tAirHigh95C: maxHigh95C, u: 0.2 },
      { ts: now + 14 * 3600000, tAirC: 18.8, tEnvC: minEnvC, targetC: 17.5, tAirLow95C: 17.6, tAirHigh95C: 20.0, u: 0 },
      { ts: now + 20 * 3600000, tAirC: 20.9, tEnvC: 18.4, targetC: 21.0, tAirLow95C: 19.8, tAirHigh95C: maxHigh95C, u: 0.4 },
    ];
    const captureLabels = (trajectory) => {
      const yLabels = [];
      const mockCtx = {
        save() {}, restore() {}, scale() {}, clearRect() {},
        beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
        stroke() {}, fill() {}, fillRect() {}, setLineDash() {},
        fillText(txt, x, y) { if (String(txt).endsWith("°")) yLabels.push({ txt, x, y }); },
      };
      const canvas = { width: 480, height: 215, clientWidth: 480, clientHeight: 215, getContext: () => mockCtx };
      const out = renderPredictiveTimelineCanvas(canvas, { historyReadings: hist, trajectory, nowMs: now, isDark: true });
      return { out, yLabels };
    };

    const comfort = captureLabels(makeTraj(17.53, 22.42));
    const balanced = captureLabels(makeTraj(17.30, 22.10));
    const eco = captureLabels(makeTraj(16.90, 21.80));

    for (const [name, res] of [["comfort", comfort], ["balanced", balanced], ["eco", eco]]) {
      const nums = res.yLabels.map((l) => Number(l.txt.replace("°", "")));
      assert.ok(nums.length >= 4 && nums.length <= 6, `${name}: expected 4-6 Y ticks, got ${nums}`);
      for (let i = 1; i < nums.length; i++) {
        assert.equal(nums[i] - nums[i - 1], res.out.yStep, `${name}: uneven Y-axis step in ${nums.join(",")}`);
      }
      assert.equal(nums[0], res.out.yMin);
      assert.equal(nums.at(-1), res.out.yMax);
    }
    // Identical Y-axis bounds across all 3 presets => constant 21.0C Target line stays pixel-locked!
    assert.equal(comfort.out.yMin, eco.out.yMin);
    assert.equal(comfort.out.yMax, eco.out.yMax);
    assert.equal(balanced.out.yMin, eco.out.yMin);
    assert.equal(balanced.out.yMax, eco.out.yMax);

    // History chart computeAxisBounds: spanY is ALWAYS divisible by 4 across odd/even temp ranges
    for (const [lo, hi] of [[17.5, 21.5], [16.8, 21.5], [17.5, 21.0], [3.0, 22.9], [19.5, 20.5]]) {
      const b = computeAxisBounds(
        [{ ts: 1, indoor_c: lo, target_c: hi, humidity_pct: 45 }, { ts: 2, indoor_c: hi, target_c: lo, humidity_pct: 72 }],
        { indoor: true, target: true, humidity: true }
      );
      assert.equal(b.spanY % 4, 0, `chart.mjs spanY=${b.spanY} (${b.minY}..${b.maxY}) not divisible by 4`);
      assert.equal(b.spanHum % 4, 0, `chart.mjs spanHum=${b.spanHum} not divisible by 4`);
      assert.ok(b.minY <= lo && b.maxY >= hi);
    }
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

  it("classifies UHBK v1/v2/v3, gzip, NDJSON meta/header & JSON backups in backup-io.mjs", () => {
    const plainReq = buildBackupExportRequest({ encrypted: false });
    assert.equal(plainReq.url, "/api/backup?format=ndjson");
    assert.equal(plainReq.options.method, "GET");

    const encReq = buildBackupExportRequest({ encrypted: true, passphrase: "correct horse" });
    assert.equal(encReq.url, "/api/backup");
    assert.equal(encReq.options.method, "POST");
    assert.equal(encReq.options.body.format, "ndjson");
    assert.equal(encReq.options.body.includeSecrets, true);

    assert.throws(() => classifyBackupUpload(new Uint8Array(0)), /empty/i);

    for (const ver of [1, 2, 3, 0x31]) {
      const uhbk = new Uint8Array([0x55, 0x48, 0x42, 0x4b, ver, 0x00, 0x01]);
      const res = classifyBackupUpload(uhbk);
      assert.equal(res.kind, "uhbk_binary");
      assert.equal(res.contentType, "application/octet-stream");
      assert.equal(res.needsPassphrase, true);
    }

    const gz = classifyBackupUpload(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]));
    assert.equal(gz.kind, "gzip");
    assert.equal(gz.contentType, "application/gzip");
    assert.equal(gz.needsPassphrase, false);

    const enc = new TextEncoder();
    const ndjsonMeta = classifyBackupUpload(enc.encode('{"type":"meta","format":"unbound-heat-backup-ndjson","version":2}\n'));
    assert.equal(ndjsonMeta.kind, "ndjson");
    assert.equal(ndjsonMeta.contentType, "application/x-ndjson");

    const ndjsonHeader = classifyBackupUpload(enc.encode('{"type":"header","version":1}\n'));
    assert.equal(ndjsonHeader.kind, "ndjson");

    const jsonEnc = classifyBackupUpload(enc.encode(JSON.stringify({ format: "unbound-heat-encrypted-backup", iv: "abc" })));
    assert.equal(jsonEnc.kind, "json_encrypted");
    assert.equal(jsonEnc.needsPassphrase, true);

    const jsonPlain = classifyBackupUpload(enc.encode(JSON.stringify({ config: {} })));
    assert.equal(jsonPlain.kind, "json");
    assert.equal(jsonPlain.needsPassphrase, false);

    assert.throws(() => classifyBackupUpload(enc.encode("{bad json")), SyntaxError);
  });

  it("extracts Everyday summary from real status paths and round-trips offline snapshots in status-adapter.mjs", () => {
    const empty = extractEverydaySummary(null);
    assert.equal(empty.outdoorTempText, "--°C");
    assert.equal(empty.effSubText, "--% eff");

    const status = {
      now: 1700000000000,
      primaryNodeId: 1,
      config: { energy: { currencySymbol: "£" }, flatProfile: { boilerFlowTempC: 55 } },
      weather: { current: { tempC: 7.4, condition: "Cloudy" } },
      energy24h: { estCost: 2.35, regimes: { effectiveEfficiencyPct: 91.4 } },
      hygrothermal: { mouldRiskLevel: "watch" },
      fdd: { healthy: false, incidentCount: 2 },
      rooms: [
        {
          nodeId: 1,
          name: "Living Room",
          decision: {
            reasonText: "Schedule Evening 21.0°C",
            details: { sched: { nextBlock: { start: "22:30", targetC: 17.5 } } },
          },
        },
      ],
    };
    const sum = extractEverydaySummary(status, status.rooms[0]);
    assert.equal(sum.outdoorTempText, "7.4°C");
    assert.equal(sum.cost24hText, "£2.35");
    assert.equal(sum.effSubText, "91% eff");
    assert.equal(sum.nextTargetText, "17.5°");
    assert.equal(sum.nextTimeText, "at 22:30");
    assert.equal(sum.mouldBadgeText, "Watch Moisture");
    assert.match(sum.summaryLine, /2 boiler\/TRV notice/);

    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
    const t0 = 1700000000000;
    assert.equal(saveCachedStatusSnapshot(storage, status, t0), true);
    const loaded = loadCachedStatusSnapshot(storage, t0 + 12 * 60000);
    assert.equal(loaded.ageLabel, "12m ago");
    assert.equal(loaded.status.primaryNodeId, 1);

    // Expired snapshot (> 24h) returns null
    assert.equal(loadCachedStatusSnapshot(storage, t0 + 25 * 3600000), null);
  });

  it("supports WAI-ARIA roving keyboard navigation in roving-a11y.mjs", () => {
    assert.equal(computeRovingNextIndex("ArrowRight", 0, 3), 1);
    assert.equal(computeRovingNextIndex("ArrowRight", 2, 3), 0);
    assert.equal(computeRovingNextIndex("ArrowLeft", 0, 3), 2);
    assert.equal(computeRovingNextIndex("Home", 2, 3), 0);
    assert.equal(computeRovingNextIndex("End", 0, 3), 2);
    assert.equal(computeRovingNextIndex("Enter", 0, 3), -1);
    assert.equal(computeRovingNextIndex("ArrowRight", 0, 0), -1);

    let keydownHandler = null;
    const focused = [];
    const clicked = [];
    const mkItem = (name) => ({
      disabled: false,
      classList: { contains: () => false },
      focus: () => focused.push(name),
      click: () => clicked.push(name),
      closest: () => container,
    });
    const items = [mkItem("a"), mkItem("b"), mkItem("c")];
    const container = {
      getAttribute: () => "tablist",
      querySelectorAll: () => items,
    };
    const root = { addEventListener: (ev, fn) => { if (ev === "keydown") keydownHandler = fn; } };
    bindRovingKeyNavigation(root);

    let prevented = false;
    keydownHandler({ key: "ArrowRight", target: items[0], preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(focused, ["b"]);
    assert.deepEqual(clicked, ["b"]);
  });

  it("serves static assets with weak ETag and 304 Not Modified", async () => {
    const mockEngine = {
      on: () => {},
      off: () => {},
      getConfig: () => ({}),
      getStatus: () => ({ now: Date.now(), rooms: [] }),
      db: { verifyIntegrity: () => true },
      matter: { isConnected: () => true },
    };
    const app = createAppServer({
      engine: mockEngine,
      presence: { on: () => {} },
      weather: { on: () => {} },
      host: "127.0.0.1",
      port: 0,
      apiToken: "",
    });
    const port = await new Promise((resolve) => {
      app.server.listen(0, "127.0.0.1", () => resolve(app.server.address().port));
    });
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/styles.css`);
      assert.equal(r1.status, 200);
      const etag = r1.headers.get("etag");
      assert.ok(etag && etag.startsWith('W/"'), `Expected weak ETag, got ${etag}`);
      await r1.text();

      const r2 = await fetch(`http://127.0.0.1:${port}/styles.css`, {
        headers: { "If-None-Match": etag },
      });
      assert.equal(r2.status, 304);
      assert.equal(r2.headers.get("etag"), etag);
    } finally {
      app.closeAll();
      await new Promise((resolve) => app.server.close(resolve));
    }
  });

  it("exercises time.mjs, timeline.mjs, room-grid.mjs & status-adapter.mjs edge branches", () => {
    // time.mjs edge formats
    assert.equal(formatDayCardLabel("2026-03-20", "2026-03-20"), "Today");
    assert.equal(formatDayCardLabel("2026-03-19", "2026-03-20"), "Yesterday");
    assert.match(formatDayCardLabel("2026-03-15", "2026-03-20"), /15/);
    assert.equal(formatDayNavLabel("bad-date", "2026-03-20"), "bad-date");
    assert.equal(formatHomeTime("not-a-date"), "--:--");
    assert.equal(formatHomeDateTime("not-a-date"), "--");
    assert.match(formatHomeDateTime(Date.UTC(2026, 0, 15, 14, 30), "Europe/London"), /15 Jan/);
    assert.ok(getHomeMinutesOfDay("Europe/London", Date.UTC(2026, 0, 15, 14, 30)) === 14 * 60 + 30);
    assert.equal(timeAgo(null), "never");
    assert.match(timeAgo(Date.now() - 10_000), /s ago|just now/i);
    assert.match(timeAgo(Date.now() - 5 * 60_000), /m ago/);
    assert.match(timeAgo(Date.now() - 3 * 3600_000), /3h/);
    assert.match(timeAgo(Date.now() - 2 * 86400_000), /2d|48h/);

    // timeline.mjs tempColor bands
    assert.match(tempColor(22), /#c2410c/);
    assert.match(tempColor(19.5), /#b45309/);
    assert.match(tempColor(17.5), /#1d4ed8/);
    assert.match(tempColor(15), /#1e3a5f/);
    assert.deepEqual(buildTimelineSegments([]), []);

    // room-grid.mjs state tones & empty states
    const cards = buildRoomCardsModel({
      rooms: [
        { nodeId: 1, name: "Offline", thermostat: { available: false } },
        { nodeId: 2, name: "Window", thermostat: { available: true, temperatureC: 19 }, decision: { reasonCode: "open_window" } },
        { nodeId: 3, name: "Frost", thermostat: { available: true, temperatureC: 6 }, decision: { reasonCode: "frost_guard" } },
        { nodeId: 4, name: "Off", thermostat: { available: true, mode: "off", temperatureC: 18 }, decision: { desiredMode: "off" } },
        { nodeId: 5, name: "AtTarget", thermostat: { available: true, mode: "heat", temperatureC: 20.5, targetC: 20.5, batteryPct: 85 } },
      ],
      hydraulicBalance: { rooms: [{ nodeId: 5, flagged: true, note: "Slow radiator" }] },
    });
    assert.deepEqual(cards.map((c) => c.stateLabel), ["Offline", "Window Open", "Frost Guard", "Off", "At Target"]);
    const html = renderRoomGridHtml(cards, 5);
    assert.match(html, /Check radiator/);
    assert.match(renderRoomGridHtml([]), /No Matter rooms paired/);
    assert.match(renderFddDisaggHtml({ disaggregation: null, incidents: [] }), /Connect Hildebrand Bright/);

    // status-adapter.mjs high-risk & throwing storage branches
    const highSum = extractEverydaySummary({
      hygrothermal: { mouldRiskLevel: "high" },
      energy24h: { estCost: 1.5, regimes: { effectiveEfficiencyPct: 89 } },
      decision: { reasonText: "Manual" },
    });
    assert.equal(highSum.mouldBadgeText, "Mould Risk");
    assert.equal(highSum.effSubText, "89% eff");

    const throwingStorage = { setItem() { throw new Error("quota"); }, getItem() { return "{bad"; } };
    assert.equal(saveCachedStatusSnapshot(throwingStorage, { now: 1 }), false);
    assert.equal(loadCachedStatusSnapshot(throwingStorage), null);
    assert.equal(loadCachedStatusSnapshot(null), null);

    const mem = new Map();
    const okStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
    saveCachedStatusSnapshot(okStorage, { now: 1 }, 1000);
    const oldSnap = loadCachedStatusSnapshot(okStorage, 1000 + 3 * 3600_000);
    assert.equal(oldSnap.ageLabel, "3h ago");

    // chart.mjs renderTempChartCanvas (empty + full multi-series + hover crosshair + light/dark)
    const calls = [];
    const mockCtx = {
      save() {},
      restore() {},
      scale() {},
      clearRect() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      roundRect() {},
      stroke() { calls.push("stroke"); },
      fill() { calls.push("fill"); },
      fillRect() { calls.push("fillRect"); },
      arc() {},
      setLineDash() {},
      fillText(txt) { calls.push(`text:${txt}`); },
      measureText(txt) { return { width: String(txt).length * 6 }; },
      createLinearGradient() { return { addColorStop() {} }; },
    };
    const mockCanvas = {
      width: 0,
      height: 0,
      getBoundingClientRect: () => ({ width: 420, height: 245 }),
      getContext: () => mockCtx,
    };
    const allSeries = { indoor: true, target: true, outdoor: true, humidity: true, heating: true };
    renderTempChartCanvas(null, [], { chartSeries: allSeries });
    renderTempChartCanvas(mockCanvas, [], { chartSeries: allSeries, isLight: true });
    assert.ok(calls.some((c) => c.includes("No telemetry")));

    const baseTs = Date.UTC(2026, 1, 10, 8, 0, 0);
    const chartReadings = [
      { ts: baseTs, indoor_c: 19.2, target_c: 20.5, outdoor_c: 5.5, humidity_pct: 52, heating_inferred: 1 },
      { ts: baseTs + 300_000, indoor_c: 19.8, target_c: 20.5, outdoor_c: 5.6, humidity_pct: 51, heating_inferred: 1 },
      { ts: baseTs + 600_000, indoor_c: 20.4, target_c: 20.5, outdoor_c: 5.8, humidity_pct: 50, heating_inferred: 0 },
    ];
    renderTempChartCanvas(mockCanvas, chartReadings, { chartSeries: allSeries, hoverIdx: 1, isLight: false });
    renderTempChartCanvas(mockCanvas, chartReadings, { chartSeries: allSeries, hoverIdx: 1, isLight: true });
    assert.ok(calls.includes("stroke") && calls.includes("fillRect"));

    // predictive-timeline.mjs empty + light mode + real tAirLow95C/tAirHigh95C branches
    assert.equal(renderPredictiveTimelineCanvas(null, {}), null);
    assert.ok(renderPredictiveTimelineCanvas(mockCanvas, { historyReadings: [], trajectory: [], isDark: false }));
    assert.ok(
      renderPredictiveTimelineCanvas(mockCanvas, {
        historyReadings: chartReadings,
        trajectory: [
          { ts: baseTs + 900_000, tAirC: 20.6, tEnvC: 19.5, targetC: 20.5, tAirLow95C: 20.1, tAirHigh95C: 21.1, u: 0.4 },
          { ts: baseTs + 1800_000, tAirC: 20.8, tEnvC: 19.6, targetC: 20.5, tAirLow95C: 20.2, tAirHigh95C: 21.4, u: 0.2 },
        ],
        nowMs: baseTs + 600_000,
        isDark: false,
      })
    );
    assert.equal(summarizePredictiveTimeline(null).ready, false);
  });

  it("computes Hybrid physics-adaptive Quick Boost chips from learned heat-up rate, weather & loop state", () => {
    // Realistic flat at 1.24 °C/hr, cold loop, 19.5°C room, 7.5°C outside
    const coldModel = buildAdaptiveBoostPresets(
      {
        thermal: { heatUpRateCPerHour: 1.24, heatupRefDeltaT: 13.0, heatupRefWindMult: 1.0 },
        weather: { current: { tempC: 7.5 }, exposure: { windHeatLossMultiplier: 1.0 } },
        config: { temperatures: { dayC: 21.0 } },
      },
      { thermostat: { temperatureC: 19.5, targetC: 19.5, heatingInferred: false } }
    );
    assert.equal(coldModel.presets.length, 4);
    assert.equal(coldModel.loopWarm, false);
    assert.equal(coldModel.presets[0].primaryLabel, "30 min");
    assert.ok(coldModel.presets[0].predictedRiseC >= 0.4 && coldModel.presets[0].predictedRiseC <= 0.6,
      `30m cold burst at 1.24°/hr should predict ~0.5°C, got ${coldModel.presets[0].predictedRiseC}`);
    assert.equal(coldModel.presets[1].primaryLabel, "1 hour");
    assert.ok(coldModel.presets[1].predictedRiseC >= 1.0 && coldModel.presets[1].predictedRiseC <= 1.2);
    assert.equal(coldModel.presets[2].primaryLabel, "+1.0°");
    assert.ok(coldModel.presets[2].minutes >= 55 && coldModel.presets[2].minutes <= 75,
      `+1.0° at 1.24°/hr cold should take ~65m, got ${coldModel.presets[2].minutes}m`);
    assert.equal(coldModel.presets[3].primaryLabel, "22.0°");
    assert.ok(coldModel.presets[3].minutes > coldModel.presets[2].minutes);

    // Warm loop gets higher 30m gain and shorter +1.0° duration than cold loop
    const warmModel = buildAdaptiveBoostPresets(
      {
        thermal: { heatUpRateCPerHour: 1.24, heatupRefDeltaT: 13.0, heatupRefWindMult: 1.0 },
        weather: { current: { tempC: 7.5 }, exposure: { windHeatLossMultiplier: 1.0 } },
        config: { temperatures: { dayC: 21.0 } },
      },
      { thermostat: { temperatureC: 19.5, targetC: 20.5, heatingInferred: true } }
    );
    assert.equal(warmModel.loopWarm, true);
    assert.ok(warmModel.presets[0].predictedRiseC >= coldModel.presets[0].predictedRiseC);
    assert.ok(warmModel.presets[2].minutes <= coldModel.presets[2].minutes);

    // Already warm room (21.8°C) shifts smart cozy target above indoor temp (never cools!)
    const alreadyWarm = buildAdaptiveBoostPresets(
      { thermal: { heatUpRateCPerHour: 1.24 } },
      { thermostat: { temperatureC: 21.8, targetC: 21.5 } }
    );
    assert.ok(alreadyWarm.presets[3].targetC >= 23.0, `Cozy target should shift above 21.8°C, got ${alreadyWarm.presets[3].targetC}`);

    // Null/empty status still returns safe fallback chips
    const fallback = buildAdaptiveBoostPresets(null);
    assert.equal(fallback.presets.length, 4);
    assert.ok(fallback.presets.every((p) => p.minutes >= 25));

    // Warm loop detected via real thermostat.piHeatingDemand >= 15 even when heatingInferred is false
    const piWarm = buildAdaptiveBoostPresets(
      { thermal: { heatUpRateCPerHour: 1.24 } },
      { thermostat: { temperatureC: 19.5, targetC: 20.5, heatingInferred: false, piHeatingDemand: 30 } }
    );
    assert.equal(piWarm.loopWarm, true);
  });

  it("extracts Lab/Bridges/Maintenance view-model cleanly in extractLabPanelsViewModel()", () => {
    // Null/empty status returns safe defaults
    const empty = extractLabPanelsViewModel(null);
    assert.equal(empty.hasEkf, false);
    assert.equal(empty.ekfHtcValText, "-- W/K");
    assert.equal(empty.ekfHtcCiText, "Calibrating…");
    assert.equal(empty.operativeTempText, "Operative --°C");
    assert.equal(empty.maintAlerts, false);
    assert.equal(empty.bridgesStatusText, "No optional bridges enabled.");
    assert.equal(empty.bridgesSummaryBadgeText, "Optional");

    // Full converged status with all bridges + Legionella slot + maintenance alert
    const slotMs = Date.UTC(2026, 6, 15, 2, 30, 0); // 03:30 BST in Europe/London
    const vm = extractLabPanelsViewModel({
      ekf: { tAirC: 20.05, tEnvC: 18.59, htcWPerK: 143.7, htcCi95: 4.4 },
      hygrothermal: { vttMouldIndex: 1.4, mouldRiskLevel: "watch", tSurfC: 15.2, rhSurfPct: 79, tOperativeC: 19.72 },
      occupancy: { ready: true, minHistoryDays: 14, histogramSummary: { distinctDays: 18 } },
      maintenance: { serviceDue: false, serviceOverdue: false, bleedCheckDue: true, valveExerciseDue: false },
      config: { bridges: { mqtt: { enabled: true } } },
      bridges: {
        mqtt: { connected: true },
        boilerBus: { enabled: true, healthy: true, latest: { flowTempC: 48 } },
        localMeter: {
          glowCadEnabled: true,
          solarPvEnabled: true,
          latestExportWatts: 1800,
          legionellaAdvisory: { due: true, recommendedSlot: { fromMs: slotMs } },
        },
        ha: { enabled: true, connected: true },
      },
    }, "Europe/London");

    assert.equal(vm.ekfTwinTempsText, "20.1° / 18.6°");
    assert.equal(vm.ekfHtcValText, "143.7 W/K");
    assert.equal(vm.ekfHtcCiText, "95% CI ±4.4 W/K · calm");
    assert.equal(vm.vttRiskBadgeClass, "pill pill-warn");
    assert.equal(vm.operativeTempText, "Operative 19.7°C");
    assert.equal(vm.occToggleText, "Predictive Occupancy Pre-Heat (18d learned)");
    assert.equal(vm.maintAlerts, true);
    assert.equal(vm.bridgesSummaryBadgeText, "6 active");
    assert.ok(vm.bridgesStatusText.includes("MQTT connected"));
    assert.ok(vm.bridgesStatusText.includes("Boiler Bus (48°C)"));
    assert.ok(vm.bridgesStatusText.includes("Glow CAD"));
    assert.ok(vm.bridgesStatusText.includes("Solar PV (1800W)"));
    assert.ok(vm.bridgesStatusText.includes("Home Assistant live"));
    assert.ok(vm.bridgesStatusText.includes("HP Legionella window: 03:30"));

    // Secondary branch coverage: connecting MQTT/HA, fail-safe boiler bus, high mould risk, pending Legionella, learning occ
    const degraded = extractLabPanelsViewModel({
      ekf: { tAirC: 19.0, tEnvC: 17.5, htcWPerK: 130, htcCi95: null },
      hygrothermal: { vttMouldIndex: 3.2, mouldRiskLevel: "high", tSurfC: 12.1, rhSurfPct: 91, tOperativeC: null },
      occupancy: { ready: false, distinctDays: 5, minHistoryDays: 14 },
      config: { bridges: { mqtt: { enabled: true } } },
      bridges: {
        mqtt: { connected: false },
        boilerBus: { enabled: true, healthy: false },
        localMeter: { legionellaAdvisory: { due: true, recommendedSlot: null } },
        ha: { enabled: true, connected: false },
      },
    });
    assert.equal(degraded.ekfHtcCiText, "Calibrating…");
    assert.equal(degraded.vttRiskBadgeClass, "pill pill-danger");
    assert.equal(degraded.occToggleText, "Predictive Occupancy Pre-Heat (5/14d learning)");
    assert.ok(degraded.bridgesStatusText.includes("MQTT connecting"));
    assert.ok(degraded.bridgesStatusText.includes("Boiler Bus fail-safe"));
    assert.ok(degraded.bridgesStatusText.includes("HA connecting"));
    assert.ok(degraded.bridgesStatusText.includes("HP Legionella window: pending"));
  });

  it("formats mode-aware Predictive Timeline headlines and Everyday timed-mode auto-resume summaries", () => {
    const now = Date.UTC(2026, 0, 15, 7, 30, 0);
    const untilIso = new Date(now + 3 * 3600000).toISOString(); // 10:30 UTC/London
    const baseTraj = [
      { ts: now + 30 * 60000, tAirC: 18.5, targetC: 18.5, unitPence: 6.24, u: 0.1 },
      { ts: now + 4 * 3600000, tAirC: 20.8, targetC: 21.0, unitPence: 6.24, u: 0.6 },
    ];

    const ecoTimed = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "eco",
      forecastModeUntil: untilIso,
      forecastTargetC: 18.5,
      projectedCostPence: 145,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(ecoTimed.headline, /^Eco until 10:30 · Next 24h:/);
    assert.match(ecoTimed.savingsText, /Holding Eco until 10:30, then resuming Auto/);

    const ecoFlat = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "eco",
      forecastModeUntil: null,
      forecastTargetC: 18.5,
      projectedCostPence: 90,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(ecoFlat.headline, /^Eco mode · Next 24h:/);
    assert.match(ecoFlat.savingsText, /18\.5°C/);

    const offTimed = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "off",
      forecastModeUntil: untilIso,
      projectedCostPence: 80,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(offTimed.headline, /^Off until 10:30 · Next 24h:/);
    assert.match(offTimed.savingsText, /Heating paused until 10:30/);

    const offForever = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "off",
      forecastModeUntil: null,
      projectedCostPence: 0,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(offForever.headline, /^Heating Off · Next 24h:/);
    assert.match(offForever.savingsText, /Frost Guard armed/);

    const holTimed = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "holiday",
      forecastModeUntil: untilIso,
      projectedCostPence: 50,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(holTimed.headline, /^Holiday until 10:30 · Next 24h:/);

    const awayForced = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "away_forced",
      projectedCostPence: 60,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(awayForced.headline, /^Forced Away · Next 24h:/);

    const boostSum = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "boost",
      forecastModeUntil: untilIso,
      projectedCostPence: 190,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(boostSum.headline, /^Boost until 10:30 · Next 24h:/);

    const holdSum = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "manual_hold",
      forecastModeUntil: untilIso,
      projectedCostPence: 170,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(holdSum.headline, /^Manual hold until 10:30 · Next 24h:/);

    const owSum = summarizePredictiveTimeline({
      ok: true,
      forecastMode: "open_window",
      forecastModeUntil: untilIso,
      projectedCostPence: 120,
      trajectory: baseTraj,
    }, "£", "Europe/London");
    assert.match(owSum.headline, /^Window pause until 10:30 · Next 24h:/);

    // Everyday summary shows "Auto" / "at 10:30" when a timed Eco/Off mode is active
    const ev = extractEverydaySummary({
      now,
      config: {
        location: { timezone: "Europe/London" },
        energy: { currencySymbol: "£" },
        mode: { activeMode: "eco", modeUntil: untilIso },
      },
      rooms: [{ decision: { reasonText: "Eco mode active (18.5°C) · resumes Auto in 3h (10:30)", details: { sched: { nextBlock: { start: "22:30", targetC: 17.5 } } } } }],
    });
    assert.equal(ev.nextTargetText, "Auto");
    assert.equal(ev.nextTimeText, "at 10:30");
  });

  it("validates dual-edition User Guide structure, 100% data-help deep-link parity, search, and synced docs", () => {
    const validCategories = new Set(GUIDE_CATEGORIES.map((c) => c.id));
    assert.ok(GUIDE_CHAPTERS.length >= 8);
    assert.ok(PRIORITY_LADDER.length >= 7);
    assert.ok(QUICK_SCENARIOS.length >= 5);
    assert.ok(PLAIN_GLOSSARY.length >= 8);

    const allArticles = getAllGuideArticles();
    assert.ok(allArticles.length >= 25);

    const seenIds = new Set();
    for (const art of allArticles) {
      assert.ok(art.id && !seenIds.has(art.id), `Duplicate or missing guide article id: ${art.id}`);
      seenIds.add(art.id);
      assert.ok(validCategories.has(art.category), `Unknown category ${art.category} on ${art.id}`);
      assert.ok(art.title.length > 5 && art.summary.length > 15);
      assert.ok(Array.isArray(art.whatItDoes) && art.whatItDoes.length > 0);
      assert.ok(Array.isArray(art.whenToUse) && art.whenToUse.length > 0);
      assert.ok(Array.isArray(art.howItBehaves) && art.howItBehaves.length > 0);
      assert.ok(art.lab && Array.isArray(art.lab.mechanism) && art.lab.mechanism.length > 0);
      for (const relId of art.related || []) {
        assert.ok(getGuideArticleById(relId), `Dangling related guide link ${relId} in ${art.id}`);
      }
    }

    // Lookup and adjacent navigation edge cases
    assert.equal(getGuideArticleById(null), null);
    assert.equal(getGuideArticleById("does-not-exist"), null);
    assert.equal(getGuideArticleForHelpTopic(""), null);
    assert.equal(getGuideArticleForHelpTopic("nonexistent_topic"), null);
    const firstAdj = getAdjacentGuideArticles(allArticles[0].id);
    assert.equal(firstAdj.prev, null);
    assert.equal(firstAdj.next.id, allArticles[1].id);
    const lastAdj = getAdjacentGuideArticles(allArticles[allArticles.length - 1].id);
    assert.equal(lastAdj.next, null);
    assert.equal(lastAdj.prev.id, allArticles[allArticles.length - 2].id);
    assert.deepEqual(getAdjacentGuideArticles("missing-id"), { prev: null, next: null });

    // 100% parity between every data-help="..." in public/index.html and HELP_TOPIC_TO_GUIDE_ID
    const htmlSrc = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const htmlTopics = new Set([...htmlSrc.matchAll(/data-help="([^"]+)"/g)].map((m) => m[1]));
    assert.ok(htmlTopics.size >= 36);
    for (const topic of htmlTopics) {
      const linked = getGuideArticleForHelpTopic(topic);
      assert.ok(linked, `data-help="${topic}" missing valid User Guide article mapping`);
    }
    for (const mappedKey of Object.keys(HELP_TOPIC_TO_GUIDE_ID)) {
      assert.ok(htmlTopics.has(mappedKey), `Orphan HELP_TOPIC_TO_GUIDE_ID key: ${mappedKey}`);
    }

    // Search & category filtering across everyday and Thermal Lab queries
    assert.equal(searchGuideArticles("").length, allArticles.length);
    const controlOnly = searchGuideArticles("", { category: "control" });
    assert.ok(controlOnly.length > 0 && controlOnly.every((a) => a.category === "control"));

    const coldWallHits = searchGuideArticles("cold wall");
    assert.equal(coldWallHits[0]?.id, "thermal-twin-and-cold-wall");

    const ekfHits = searchGuideArticles("EKF", { level: "lab" });
    assert.ok(ekfHits.some((a) => a.id === "thermal-twin-and-cold-wall"));

    const cusumHits = searchGuideArticles("CUSUM", { level: "lab" });
    assert.equal(cusumHits[0]?.id, "boiler-health-and-fuel");

    const noHits = searchGuideArticles("zzzxxyy_nomatch_term");
    assert.equal(noHits.length, 0);

    // Quick scenarios all point to valid articles
    for (const sc of QUICK_SCENARIOS) {
      assert.ok(getGuideArticleById(sc.articleId), `Scenario points to missing article: ${sc.articleId}`);
    }

    // Docs sync: docs/USER_GUIDE.md and docs/THERMAL_LAB_GUIDE.md match single-source renderer exactly
    const everydayMd = renderUserGuideMarkdown({ level: "everyday" });
    const labMd = renderUserGuideMarkdown({ level: "lab" });
    assert.match(everydayMd, /# Unbound Heat — Everyday User Manual/);
    assert.match(everydayMd, /## Quick Everyday Cheat Sheet/);
    assert.match(labMd, /# Unbound Heat — Thermal Lab Technical Guide/);
    assert.match(labMd, /#### Key Equations/);
    assert.equal(
      fs.readFileSync(new URL("../docs/USER_GUIDE.md", import.meta.url), "utf8"),
      everydayMd,
      "docs/USER_GUIDE.md is out of sync with renderUserGuideMarkdown({ level: 'everyday' })"
    );
    assert.equal(
      fs.readFileSync(new URL("../docs/THERMAL_LAB_GUIDE.md", import.meta.url), "utf8"),
      labMd,
      "docs/THERMAL_LAB_GUIDE.md is out of sync with renderUserGuideMarkdown({ level: 'lab' })"
    );
  });
});
