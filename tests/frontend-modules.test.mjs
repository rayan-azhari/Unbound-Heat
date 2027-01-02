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
  computeChartTooltipSide,
} from "../public/js/chart.mjs";
import { buildBackupExportRequest, classifyBackupUpload } from "../public/js/backup-io.mjs";
import {
  extractEverydaySummary,
  extractLabPanelsViewModel,
  buildAdaptiveBoostPresets,
  buildDialMicroSignals,
  buildBoilerBusDisplay,
  saveCachedStatusSnapshot,
  loadCachedStatusSnapshot,
  formatDriverLabel,
  buildConnectionBannerState,
} from "../public/js/status-adapter.mjs";
import {
  findNearestBoilerIndex,
  formatBoilerTooltip,
  renderBoilerTimelineCanvas,
  formatPressureTooltip,
  renderPressureSparklineCanvas,
  findDailyBarIndex,
  formatDailyEnergyTooltip,
  renderDailyEnergyChartCanvas,
  formatDiurnalElecTooltip,
  renderDiurnalElecCanvas,
  findNearestSignatureIndex,
  formatEnergySignatureTooltip,
  renderEnergySignatureCanvas,
  formatEmpcScorecardTooltip,
  renderEmpcScorecardCanvas,
  renderOccupancyRibbonHtml,
  renderTariffBenchmarksHtml,
  renderRegimeAndSavingsHtml,
} from "../public/js/analytics-charts.mjs";
import {
  computeTariffReplay,
  downsampleBoilerTelemetry,
  computeBoilerPeriodStats,
  buildDailyEnergySeries,
  buildPressureHistorySeries,
  computeEnergySignature,
  buildEmpcScorecardSeries,
  buildDiurnalElectricityProfile,
} from "../src/insights.mjs";
import { computeRovingNextIndex, syncRovingTabindex, syncAllRovingTabindexes, bindRovingKeyNavigation } from "../public/js/roving-a11y.mjs";
import {
  trapFocusInModal,
  openModalElement,
  closeModalElement,
  getTopModal,
  openConfirmModal,
  openPassphraseModal,
} from "../public/js/modal.mjs";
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
import {
  summarizePredictiveTimeline,
  renderPredictiveTimelineCanvas,
  findPredictiveHoverPoint,
  formatPredictiveTooltip,
} from "../public/js/predictive-timeline.mjs";
import { buildRoomCardsModel, renderRoomGridHtml, renderFddDisaggHtml } from "../public/js/room-grid.mjs";
import {
  resolveUiExperienceState,
  persistUiMode,
  persistKioskMode,
  isNightDimHour,
  applyExperienceClasses,
  resolveInsightsGroup,
  persistInsightsGroup,
} from "../public/js/kiosk.mjs";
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

  it("supports predictive chart scrubbing, smart tooltip flipping, and Insights sub-tab persistence", () => {
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const historyReadings = [
      { ts: now - 6 * 3600000, indoor_c: 19.2, target_c: 20.0, heating_inferred: 1 },
      { ts: now - 2 * 3600000, indoor_c: 20.4, target_c: 21.0, heating_inferred: 0 },
    ];
    const trajectory = [
      { ts: now + 3600000, tAirC: 20.8, tEnvC: 19.5, targetC: 21.0, tAirLow95C: 20.3, tAirHigh95C: 21.3, u: 0.4, unitPence: 6.2 },
      { ts: now + 12 * 3600000, tAirC: 18.4, tEnvC: 18.9, targetC: 17.5, u: 0.0, unitPence: 28.5 },
    ];
    const rect = { left: 10, width: 410 };

    // Null / empty safety
    assert.equal(findPredictiveHoverPoint({ clientX: 50, rect: null, historyReadings, trajectory, nowMs: now }), null);
    assert.equal(findPredictiveHoverPoint({ clientX: 50, rect, historyReadings: [], trajectory: [], nowMs: now }), null);
    assert.equal(formatPredictiveTooltip(null), null);

    // Past hit (left third of 36h window)
    const pastHit = findPredictiveHoverPoint({ clientX: 10 + 36 + 60, rect, historyReadings, trajectory, nowMs: now });
    assert.equal(pastHit.kind, "past");
    assert.equal(pastHit.ts, historyReadings[0].ts);
    const pastTip = formatPredictiveTooltip(pastHit, { tz: "Europe/London", currency: "£" });
    assert.match(pastTip.title, /Past/);
    assert.match(pastTip.line1, /Air 19\.2°C/);
    assert.match(pastTip.line2, /Heating active/);

    // Idle past hit
    const idleHit = findPredictiveHoverPoint({ clientX: 10 + 36 + 100, rect, historyReadings, trajectory, nowMs: now });
    assert.equal(idleHit.kind, "past");
    const idleTip = formatPredictiveTooltip(idleHit, { tz: "Europe/London" });
    assert.match(idleTip.line2, /Burner idle/);

    // Future hit (right two-thirds of 36h window)
    const futHit = findPredictiveHoverPoint({ clientX: 10 + 36 + 150, rect, historyReadings, trajectory, nowMs: now });
    assert.equal(futHit.kind, "future");
    assert.equal(futHit.ts, trajectory[0].ts);
    const futTipGbp = formatPredictiveTooltip(futHit, { tz: "Europe/London", currency: "£" });
    assert.match(futTipGbp.title, /Forecast/);
    assert.match(futTipGbp.line1, /Air 20\.8°C \(20\.3–21\.3°\)/);
    assert.match(futTipGbp.line2, /Wall 19\.5°C · Heat 40% · 6\.2p\/kWh/);
    const futTipEur = formatPredictiveTooltip(futHit, { tz: "Europe/London", currency: "€" });
    assert.match(futTipEur.line2, /€0\.06\/kWh/);

    // Single-side fallback (trajectory only)
    const trajOnly = findPredictiveHoverPoint({ clientX: 10 + 36 + 20, rect, historyReadings: [], trajectory, nowMs: now });
    assert.equal(trajOnly.kind, "future");

    // Canvas crosshair + arc highlight rendering when hoverTs is supplied (past & future)
    let arcs = 0;
    const mockCtx = {
      save() {}, restore() {}, scale() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
      stroke() {}, fill() {}, fillRect() {}, fillText() {}, setLineDash() {},
      arc() { arcs++; },
    };
    const canvas = { width: 480, height: 215, clientWidth: 480, clientHeight: 215, getContext: () => mockCtx };
    renderPredictiveTimelineCanvas(canvas, { historyReadings, trajectory, nowMs: now, isDark: false, hoverTs: pastHit.ts });
    assert.equal(arcs, 1);
    renderPredictiveTimelineCanvas(canvas, { historyReadings, trajectory, nowMs: now, isDark: true, hoverTs: futHit.ts });
    assert.equal(arcs, 3);

    // Smart tooltip side flip
    assert.equal(computeChartTooltipSide(0.2), "right");
    assert.equal(computeChartTooltipSide(0.51), "right");
    assert.equal(computeChartTooltipSide(0.52), "left");
    assert.equal(computeChartTooltipSide(0.9), "left");

    // Insights sub-tab persistence in kiosk.mjs
    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
    assert.equal(resolveInsightsGroup({ storage }), "plan");
    assert.equal(persistInsightsGroup("energy", storage), "energy");
    assert.equal(resolveInsightsGroup({ storage }), "energy");
    assert.equal(persistInsightsGroup("invalid_tab", storage), "plan");
    assert.equal(resolveInsightsGroup({ storage }), "plan");
  });

  it("enforces WCAG light-mode chart contrast, target hover dot, past outage gap-splitting, and 375px predictive X-ticks", () => {
    const baseTs = Date.UTC(2026, 1, 10, 8, 0, 0);
    const chartStrokeColors = [];
    const chartFillColors = [];
    let chartArcs = 0;
    const chartCtx = {
      save() {}, restore() {}, scale() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
      stroke() { chartStrokeColors.push(this.strokeStyle); },
      fill() { chartFillColors.push(this.fillStyle); },
      fillRect() {},
      arc() { chartArcs++; },
      setLineDash() {},
      fillText() {},
      createLinearGradient() { return { addColorStop() {} }; },
      strokeStyle: "",
      fillStyle: "",
    };
    const chartCanvas = {
      width: 0, height: 0,
      getBoundingClientRect: () => ({ width: 380, height: 245 }),
      getContext: () => chartCtx,
    };
    const readings = [
      { ts: baseTs, indoor_c: 19.5, target_c: 20.5, outdoor_c: 6.0, humidity_pct: 52, heating_inferred: 1 },
      { ts: baseTs + 300_000, indoor_c: 19.9, target_c: 20.5, outdoor_c: 6.1, humidity_pct: 51, heating_inferred: 1 },
    ];
    renderTempChartCanvas(chartCanvas, readings, {
      chartSeries: { indoor: true, target: true, outdoor: true, humidity: true, heating: true },
      hoverIdx: 1,
      isLight: true,
    });
    assert.equal(chartArcs, 4, "Hover should draw dots for indoor, target, outdoor, and humidity");
    assert.ok(chartStrokeColors.includes("#c2410c"), "Light-mode indoor stroke must use WCAG >=3:1 #c2410c");
    assert.ok(chartStrokeColors.includes("#0369a1"), "Light-mode outdoor stroke must use WCAG >=3:1 #0369a1");
    assert.ok(!chartStrokeColors.includes("#f97316") && !chartStrokeColors.includes("#0ea5e9"));

    // Custom emptyMessage support for error states
    const texts = [];
    const emptyCtx = { ...chartCtx, fillText(t) { texts.push(t); } };
    renderTempChartCanvas({ ...chartCanvas, getContext: () => emptyCtx }, [], {
      chartSeries: { indoor: true },
      isLight: true,
      emptyMessage: "Could not load history",
    });
    assert.ok(texts.includes("Could not load history"));

    // Predictive timeline: past outage gap splits air segments & skips outage heating shading + narrow 375px ticks
    const now = Date.UTC(2026, 1, 10, 14, 0, 0);
    const gappedHist = [
      { ts: now - 10 * 3600000, indoor_c: 18.5, target_c: 19.0, heating_inferred: 1 },
      { ts: now - 9.5 * 3600000, indoor_c: 19.0, target_c: 19.0, heating_inferred: 1 },
      // 4-hour outage gap (> 45m threshold)
      { ts: now - 5 * 3600000, indoor_c: 19.5, target_c: 20.0, heating_inferred: 1 },
      { ts: now - 4.5 * 3600000, indoor_c: 20.0, target_c: 20.0, heating_inferred: 1 },
    ];
    const traj = [
      { ts: now + 30 * 60000, tAirC: 20.2, tEnvC: 19.2, targetC: 20.5, u: 0.3, unitPence: 6.2 },
      { ts: now + 6 * 3600000, tAirC: 20.5, tEnvC: 19.4, targetC: 20.5, u: 0.2, unitPence: 6.2 },
    ];
    const predStrokes = [];
    const predHeatRects = [];
    const predXLabels = [];
    const predCtx = {
      strokeStyle: "", fillStyle: "", textAlign: "left", textBaseline: "top",
      save() {}, restore() {}, scale() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
      stroke() { predStrokes.push(this.strokeStyle); },
      fill() {},
      fillRect(x, y, w, h) { if (h === 18) predHeatRects.push({ x, w }); },
      fillText(t, x, y) { if (y >= 195) predXLabels.push({ t, x, align: this.textAlign }); },
      setLineDash() {},
    };
    const narrowCanvas = { width: 320, height: 215, clientWidth: 320, clientHeight: 215, getContext: () => predCtx };
    renderPredictiveTimelineCanvas(narrowCanvas, { historyReadings: gappedHist, trajectory: traj, nowMs: now, isDark: false });
    assert.equal(predHeatRects.length, 2, "Heating bar must NOT bridge across the 4h outage gap");
    assert.equal(predStrokes.filter((c) => c === "#c2410c").length, 2, "Past air stroke must split into 2 contiguous segments");
    assert.ok(predStrokes.includes("#b45309"), "Light-mode forecast stroke must use WCAG >=3:1 #b45309");
    assert.ok(predStrokes.includes("#0369a1"), "Light-mode wall fabric stroke must use WCAG >=3:1 #0369a1");
    assert.equal(predXLabels.length, 4, "Narrow 320px/375px predictive canvas must reduce X-axis ticks to 4");
    assert.equal(predXLabels[0].align, "left");
    assert.equal(predXLabels[predXLabels.length - 1].align, "right");
  });

  it("enforces roving tabindex, horizontal tablist arrow guard, manual radiogroups, and nested modal inert/focus recovery", () => {
    // 1. roving-a11y.mjs: horizontal tablist ignores ArrowUp/ArrowDown; vertical supports them
    assert.equal(computeRovingNextIndex("ArrowDown", 0, 3, { orientation: "horizontal" }), -1);
    assert.equal(computeRovingNextIndex("ArrowUp", 1, 3, { orientation: "horizontal" }), -1);
    assert.equal(computeRovingNextIndex("ArrowDown", 0, 3, { orientation: "vertical" }), 1);
    assert.equal(computeRovingNextIndex("ArrowUp", 0, 3, { orientation: "vertical" }), 2);

    const makeEl = (name, attrs = {}) => {
      const map = new Map(Object.entries(attrs));
      const classes = new Set();
      return {
        name,
        disabled: false,
        classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
        getAttribute: (k) => map.get(k) ?? null,
        setAttribute: (k, v) => map.set(k, String(v)),
        hasAttribute: (k) => map.has(k),
        focused: 0,
        clicked: 0,
        focus() { this.focused += 1; },
        click() { this.clicked += 1; },
        closest(sel) {
          if (sel.includes("radiogroup")) return radioGroup;
          if (sel.includes("radio")) return this;
          return null;
        },
      };
    };

    const r1 = makeEl("auto", { "aria-checked": "true" });
    const r2 = makeEl("eco", { "aria-checked": "false" });
    const r3 = makeEl("off", { "aria-checked": "false" });
    const radioGroup = {
      getAttribute: (k) => (k === "role" ? "radiogroup" : null),
      hasAttribute: (k) => k === "data-roving-manual",
      querySelectorAll: () => [r1, r2, r3],
    };

    const listeners = {};
    const fakeRoot = {
      querySelectorAll: () => [radioGroup],
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
    };
    bindRovingKeyNavigation(fakeRoot);
    assert.equal(r1.getAttribute("tabindex"), "0");
    assert.equal(r2.getAttribute("tabindex"), "-1");
    assert.equal(r3.getAttribute("tabindex"), "-1");

    // Pressing ArrowRight on radiogroup moves focus + roving tabindex WITHOUT calling .click() (no live POST spam)
    let prevented = false;
    listeners.keydown({ key: "ArrowRight", target: r1, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(r2.focused, 1);
    assert.equal(r2.clicked, 0, "Radiogroup arrow traversal must not fire .click()");
    assert.equal(r1.getAttribute("tabindex"), "-1");
    assert.equal(r2.getAttribute("tabindex"), "0");

    // Tabbing away (focusout to external element) restores tabindex="0" back to the truly checked radio (r1)
    listeners.focusout({ target: r2, relatedTarget: null });
    assert.equal(r1.getAttribute("tabindex"), "0", "focusout must restore tabindex='0' to the checked radio");
    assert.equal(r2.getAttribute("tabindex"), "-1");

    // Clicking updates roving tabindex
    listeners.click({ target: r3 });
    assert.equal(r3.getAttribute("tabindex"), "0");
    assert.equal(r2.getAttribute("tabindex"), "-1");
    syncRovingTabindex(radioGroup, r1);
    assert.equal(r1.getAttribute("tabindex"), "0");
    syncAllRovingTabindexes(fakeRoot);

    // 2. modal.mjs: nested modal inert management, re-open prevFocus preservation & trapFocusInModal recovery
    const prevDocument = globalThis.document;
    const shell = { inert: false };
    const mkBtn = (id) => ({ id, offsetParent: {}, focused: 0, focus() { this.focused += 1; if (globalThis.document) globalThis.document.activeElement = this; } });
    const mkModal = (id, buttons) => {
      const classes = new Set(["hidden"]);
      return {
        id,
        inert: false,
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        querySelector: () => buttons[0] || null,
        querySelectorAll: () => buttons,
        contains: (el) => buttons.includes(el),
      };
    };
    const triggerBtn = mkBtn("trigger");
    const m1Btn1 = mkBtn("m1b1");
    const m1Btn2 = mkBtn("m1b2");
    const m2Btn1 = mkBtn("m2b1");
    const modal1 = mkModal("modal1", [m1Btn1, m1Btn2]);
    const modal2 = mkModal("modal2", [m2Btn1]);
    globalThis.document = {
      activeElement: triggerBtn,
      querySelector: (sel) => (sel === ".app-shell" ? shell : null),
    };
    try {
      openModalElement(modal1, m1Btn1);
      assert.equal(shell.inert, true);
      assert.equal(modal1.inert, false);
      assert.equal(getTopModal(), modal1);

      // Re-opening an already-open modal must NOT overwrite its original prevFocus with an internal element
      globalThis.document.activeElement = m1Btn2;
      openModalElement(modal1, m1Btn1);

      // Simulate dynamic innerHTML detaching activeElement -> Tab must recover inside modal1
      globalThis.document.activeElement = { id: "detached" };
      let tabPrevented = false;
      trapFocusInModal(modal1, { key: "Tab", shiftKey: false, preventDefault: () => { tabPrevented = true; } });
      assert.equal(tabPrevented, true);
      assert.equal(globalThis.document.activeElement, m1Btn1);

      // Shift+Tab from first wraps to last
      tabPrevented = false;
      trapFocusInModal(modal1, { key: "Tab", shiftKey: true, preventDefault: () => { tabPrevented = true; } });
      assert.equal(tabPrevented, true);
      assert.equal(globalThis.document.activeElement, m1Btn2);

      // Nested modal2 inerts modal1
      openModalElement(modal2, m2Btn1);
      assert.equal(modal1.inert, true);
      assert.equal(modal2.inert, false);
      assert.equal(getTopModal(), modal2);

      // Closing modal2 restores modal1 (shell remains inert)
      closeModalElement(modal2);
      assert.equal(modal1.inert, false);
      assert.equal(shell.inert, true);
      assert.equal(getTopModal(), modal1);

      // Closing modal1 restores shell and original triggerBtn focus (not m1Btn2)
      closeModalElement(modal1);
      assert.equal(shell.inert, false);
      assert.equal(getTopModal(), null);
      assert.equal(globalThis.document.activeElement, triggerBtn);
    } finally {
      globalThis.document = prevDocument;
    }
  });

  it("covers openConfirmModal and openPassphraseModal lifecycle & accessibility labels", async () => {
    const prevDocument = globalThis.document;
    const shell = { inert: false };
    const mkDomEl = (id) => {
      const cls = new Set();
      const ev = new Map();
      const attrs = new Map();
      return {
        id,
        textContent: "",
        value: "",
        placeholder: "",
        className: "",
        offsetParent: {},
        focused: 0,
        focus() { this.focused += 1; if (globalThis.document) globalThis.document.activeElement = this; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        classList: {
          add: (c) => cls.add(c),
          remove: (c) => cls.delete(c),
          contains: (c) => cls.has(c),
        },
        addEventListener(type, fn) { ev.set(type, fn); },
        removeEventListener(type, fn) { if (ev.get(type) === fn) ev.delete(type); },
        emit(type, payload = {}) { ev.get(type)?.(payload); },
        querySelector: () => null,
        querySelectorAll: () => [],
        contains: () => true,
      };
    };
    const triggerBtn = mkDomEl("triggerBtn");
    const dialogModal = mkDomEl("dialogModal");
    dialogModal.classList.add("hidden");
    const domMap = new Map([
      ["dialogModal", dialogModal],
      ["dialogModalTitle", mkDomEl("dialogModalTitle")],
      ["dialogModalBody", mkDomEl("dialogModalBody")],
      ["dialogInputWrap", mkDomEl("dialogInputWrap")],
      ["dialogInput", mkDomEl("dialogInput")],
      ["dialogInputLabel", mkDomEl("dialogInputLabel")],
      ["dialogError", mkDomEl("dialogError")],
      ["btnDialogConfirm", mkDomEl("btnDialogConfirm")],
      ["btnDialogCancel", mkDomEl("btnDialogCancel")],
      ["btnCloseDialog", mkDomEl("btnCloseDialog")],
      ["dialogBackdrop", mkDomEl("dialogBackdrop")],
      ["dialogForm", mkDomEl("dialogForm")],
    ]);
    const docEv = new Map();
    globalThis.document = {
      activeElement: triggerBtn,
      querySelector: (sel) => (sel === ".app-shell" ? shell : null),
      getElementById: (id) => domMap.get(id) || null,
      addEventListener: (t, fn) => docEv.set(t, fn),
      removeEventListener: (t, fn) => { if (docEv.get(t) === fn) docEv.delete(t); },
    };
    try {
      const pConfirm = openConfirmModal({ title: "Unpair?", body: "Sure?", confirmLabel: "Unpair", danger: true });
      assert.equal(domMap.get("btnDialogConfirm").className, "btn-primary btn-danger");
      domMap.get("dialogForm").emit("submit", { preventDefault() {} });
      assert.equal(await pConfirm, true);

      const pCancel = openConfirmModal({ title: "Reset?" });
      docEv.get("keydown")?.({ key: "Escape" });
      assert.equal(await pCancel, false);

      const pPass = openPassphraseModal({ title: "Backup", placeholder: "Enter key", minLength: 6 });
      assert.equal(domMap.get("dialogInput").getAttribute("aria-label"), "Enter key");
      assert.equal(domMap.get("dialogInputLabel").textContent, "Enter key");
      domMap.get("dialogInput").value = "abc";
      domMap.get("dialogForm").emit("submit", { preventDefault() {} });
      assert.match(domMap.get("dialogError").textContent, /at least 6/);
      domMap.get("dialogInput").value = "secret123";
      domMap.get("dialogForm").emit("submit", { preventDefault() {} });
      assert.equal(await pPass, "secret123");
      assert.equal(domMap.get("dialogInput").value, "", "passphrase input cleared on finish");

      const pPassEsc = openPassphraseModal({ title: "Backup" });
      docEv.get("keydown")?.({ key: "Escape" });
      assert.equal(await pPassEsc, null);
    } finally {
      globalThis.document = prevDocument;
    }
  });

  it("verifies PWA UI/UX & Accessibility audit regression invariants across index.html, styles.css, app.js & sw.js", () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, "public", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(REPO_ROOT, "public", "styles.css"), "utf8");
    const appJs = fs.readFileSync(path.join(REPO_ROOT, "public", "app.js"), "utf8");
    const swJs = fs.readFileSync(path.join(REPO_ROOT, "public", "sw.js"), "utf8");

    // Zero <button> tags missing type="..."
    const buttonsWithoutType = html.split("\n").filter((l) => /<button\b/.test(l) && !/type=/.test(l));
    assert.deepEqual(buttonsWithoutType, [], "Every <button> in index.html must declare an explicit type attribute");

    // Heading hierarchy & ARIA attributes
    assert.match(html, /<h1[^>]+id="topbarTitle"/);
    assert.match(html, /<h2[^>]+class="card-title/);
    assert.match(html, /id="dialogError"[^>]*role="alert"/);
    assert.match(html, /id="authError"[^>]*role="alert"/);
    assert.match(html, /id="guideSearchMeta"[^>]*aria-live="polite"/);
    assert.match(html, /id="predictiveCanvas"[^>]*aria-describedby="predSummaryStrip"/);
    assert.match(html, /id="tempChart"[^>]*aria-describedby="tempChartSummary"/);
    assert.match(html, /id="cfgAreaM2"/);
    assert.match(html, /min="20" max="500" id="cfgAreaM2"/);
    assert.match(html, /id="cfgKioskModeToggle"/);
    assert.ok(!/id="btnUiMode"[^>]*aria-label=/.test(html), "#btnUiMode must not override its visible text with aria-label");

    // DOM order matches visual order for #energyDateInput and mobile .block-row (no CSS order mismatch)
    assert.ok(html.indexOf('id="btnEnergyNextDay"') < html.indexOf('id="energyDateInput"'));
    assert.ok(!/\.energy-date-input[\s\S]{0,80}order:\s*4/.test(css));
    assert.ok(!/\.block-row\s+input\[data-field="label"\][^}]*order:/m.test(css), "Mobile .block-row must preserve DOM-to-visual Tab order without CSS order");

    // Kiosk night dim uses ::after overlay, not filter on body
    assert.ok(!/body\.kiosk-night-dim\s*\{[^}]*filter:/m.test(css));
    assert.match(css, /body\.kiosk-night-dim::after\s*\{/);

    // Sensor check item & focus ring / hit-slop fixes
    assert.match(css, /\.sensor-check-item\s*\{/);
    assert.ok(!/details\.settings-section\s*\{[^}]*overflow:\s*hidden/m.test(css));
    assert.match(css, /details\.settings-section\s*\{[^}]*scroll-margin-top:/m);
    assert.ok(!/\.series-btn:not\(\.active\)\s*\{[^}]*opacity:\s*0\.4/m.test(css));

    // app.js fixes: dirty guard, backspace-safe Settings filter, visibility-gated canvas redraws, pointercancel, no v3.3.0, cache parity v61
    assert.match(appJs, /NON_CONFIG_SETTINGS_SELECTOR/);
    assert.match(appJs, /node !== root && cl\?\.contains\("filter-hidden"\)/, "Settings search must never skip previously .filter-hidden root sections on backspace/refinement");
    assert.match(appJs, /function isCanvasVisible\(/);
    assert.match(appJs, /tempCanvas\.addEventListener\("pointercancel"/);
    assert.match(appJs, /predCanvas\.addEventListener\("pointercancel"/);
    assert.ok(!appJs.includes("v3.3.0"), "Thermal Lab Guide header must not hardcode v3.3.0");
    assert.equal((appJs.match(/fetchEmpcPlanIfNeeded\(false\)/g) || []).length, 3, "Only switchTab + 60s interval (history & kiosk) should call fetchEmpcPlanIfNeeded(false)");
    const swCacheVer = swJs.match(/const CACHE_NAME = "(unbound-heat-v\d+)"/)?.[1];
    const appCacheVer = appJs.match(/const CLIENT_PWA_CACHE = "(unbound-heat-v\d+)"/)?.[1];
    assert.ok(swCacheVer, "sw.js must declare CACHE_NAME");
    assert.equal(appCacheVer, swCacheVer, "app.js CLIENT_PWA_CACHE must match sw.js CACHE_NAME");
    assert.match(swJs, /"\.\/js\/analytics-charts\.mjs"/);
  });

  it("renders all 6 telemetry analytics charts, HTML builders, dial micro-signals, and multi-room overlay cleanly", () => {
    const now = Date.UTC(2026, 1, 15, 14, 0, 0);
    const makeCanvas = (w = 460, h = 210) => {
      let strokes = 0;
      let fills = 0;
      let arcs = 0;
      const ctx = {
        strokeStyle: "", fillStyle: "", lineWidth: 1, font: "", textAlign: "left", textBaseline: "alphabetic", globalAlpha: 1,
        save() {}, restore() {}, scale() {}, clearRect() {}, clip() {}, rect() {},
        beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
        stroke() { strokes++; }, fill() { fills++; },
        fillRect() { fills++; }, strokeRect() { strokes++; },
        fillText() {}, setLineDash() {},
        arc() { arcs++; },
        createLinearGradient() { return { addColorStop() {} }; },
      };
      return {
        canvas: { width: w, height: h, clientWidth: w, clientHeight: h, getBoundingClientRect: () => ({ width: w, height: h, left: 0, top: 0 }), getContext: () => ctx },
        stats: () => ({ strokes, fills, arcs }),
      };
    };

    // 1. Backend pure analytics builders
    const rawBt = Array.from({ length: 420 }, (_, i) => ({
      ts: now - (420 - i) * 60_000,
      flow_c: i % 10 === 0 ? 58 : 47.5,
      return_c: null,
      sel_flow_c: 48,
      mod_pct: i % 3 === 0 ? 0 : (i % 10 === 0 ? 60 : 22),
      pump_mod_pct: i % 3 === 0 ? 0 : 65,
      exhaust_c: 42.1,
      pressure_bar: 1.2 - i * 0.0002,
      heating_active: i % 10 !== 0 && i % 3 !== 0 ? 1 : 0,
      dhw_active: i % 10 === 0 ? 1 : 0,
      heat_starts: 100 + Math.floor(i / 30),
    }));
    const dsBt = downsampleBoilerTelemetry(rawBt, 120);
    assert.equal(dsBt.length, 120);
    const btStats = computeBoilerPeriodStats(rawBt);
    assert.ok(btStats.sampleCount === 420 && btStats.condensingPct != null && btStats.heatStartsDelta >= 10);
    assert.equal(computeBoilerPeriodStats([]).sampleCount, 0);

    // Boiler timeline chart + hit-test + tooltip
    const btC = makeCanvas(460, 200);
    const btOut = renderBoilerTimelineCanvas(btC.canvas, dsBt, { isLight: true, tz: "Europe/London", hoverIdx: 10 });
    assert.equal(btOut.count, 120);
    assert.ok(btC.stats().arcs >= 1);
    assert.equal(renderBoilerTimelineCanvas(makeCanvas().canvas, [], { isLight: false }).count, 0);
    const btIdx = findNearestBoilerIndex(dsBt, dsBt[5].ts + 1000);
    assert.equal(btIdx, 5);
    const btTip = formatBoilerTooltip(dsBt[5], "Europe/London");
    assert.match(btTip.line1, /Flow/);
    assert.equal(formatBoilerTooltip(null), null);

    // 2. Pressure 30d trend + sparkline
    const pressRows = Array.from({ length: 10 }, (_, d) => ({
      ts: now - (9 - d) * 86400_000,
      pressure_bar: 1.4 - d * 0.03,
    }));
    const ph = buildPressureHistorySeries(pressRows, { days: 30, timezone: "Europe/London", now });
    assert.equal(ph.points.length, 10);
    assert.equal(ph.status, "falling");
    const pC = makeCanvas(460, 118);
    assert.equal(renderPressureSparklineCanvas(pC.canvas, ph.points, { isLight: false, hoverIdx: 4 }).count, 10);
    assert.equal(renderPressureSparklineCanvas(makeCanvas().canvas, [], { isLight: true }).count, 0);
    assert.match(formatPressureTooltip(ph.points[0]).line1, /bar/);
    assert.equal(formatPressureTooltip(null), null);

    // 3. Daily Energy hybrid series (metered + boiler_live + estimated) + stacked chart
    const dailyReadings = [];
    const gasRows = [];
    const boilerSlots = new Map();
    for (let d = 0; d < 10; d++) {
      const dayBase = now - (9 - d) * 86400_000;
      const outTemp = 2 + d * 1.4;
      for (let h = 0; h < 24; h++) {
        dailyReadings.push({ ts: dayBase - h * 3600_000, indoor_c: 20.5, outdoor_c: outTemp, wind_kmh: 12, heating_inferred: h < 10 ? 1 : 0 });
      }
      if (d < 8) {
        for (let s = 0; s < 24; s++) {
          gasRows.push({ ts: dayBase - s * 1800_000, kwh: Math.max(0.1, (16 - outTemp) * 0.08) });
        }
      } else if (d === 8) {
        for (let s = 0; s < 10; s++) {
          const slotTs = Math.floor((dayBase - s * 1800_000) / 1800_000) * 1800_000;
          boilerSlots.set(slotTs, { chGrossKwh: 0.7, dhwGrossKwh: 0.2 });
        }
      }
    }
    const daily = buildDailyEnergySeries({ days: 10, timezone: "Europe/London", readings: dailyReadings, gasRows, boilerSlots, energyCfg: { unitRatePence: 6.2, hasGasHob: true }, now });
    assert.ok(daily.some((d) => d.source === "metered"));
    assert.ok(daily.some((d) => d.source === "boiler_live"));
    const deC = makeCanvas(460, 215);
    assert.equal(renderDailyEnergyChartCanvas(deC.canvas, daily, { metric: "cost", currency: "£", isLight: true, hoverIdx: 2 }).count, daily.length);
    assert.equal(renderDailyEnergyChartCanvas(deC.canvas, daily, { metric: "kwh", currency: "£", isLight: false, hoverIdx: 8 }).count, daily.length);
    assert.equal(renderDailyEnergyChartCanvas(makeCanvas().canvas, [], { isLight: false }).count, 0);
    assert.equal(findDailyBarIndex(daily, 0.5), Math.floor(0.5 * daily.length));
    assert.match(formatDailyEnergyTooltip(daily.find((d) => d.source === "boiler_live"), { metric: "cost", currency: "£" }).title, /Live Boiler/);
    assert.equal(formatDailyEnergyTooltip(null), null);

    // 4. Energy signature scatter
    const sig = computeEnergySignature(daily, { ekfHtcWPerK: 138 });
    assert.equal(sig.available, true);
    assert.ok(sig.slopeWPerK > 0 && sig.r2 >= 0);
    const sigC = makeCanvas(440, 200);
    assert.equal(renderEnergySignatureCanvas(sigC.canvas, sig, { isLight: true, hoverIdx: 1 }).count, sig.points.length);
    assert.equal(renderEnergySignatureCanvas(makeCanvas().canvas, { points: [] }, { isLight: false }).count, 0);
    const nearSig = findNearestSignatureIndex(sig.points, 200, 100, { left: 0, top: 0, width: 440, height: 200 });
    assert.ok(nearSig >= -1);
    assert.match(formatEnergySignatureTooltip(sig.points[0]).line1, /kWh space heat/);
    assert.equal(formatEnergySignatureTooltip(null), null);

    // 5. eMPC Scorecard
    const shadowRuns = Array.from({ length: 10 }, (_, i) => ({
      ts: now - (10 - i) * 3600_000,
      shadow_cost_p: 180 - i * 2,
      actual_cost_p: 195,
      shadow_comfort_err: 0.16,
      actual_comfort_err: 0.35,
    }));
    const sc = buildEmpcScorecardSeries(shadowRuns);
    assert.equal(sc.runsCount, 10);
    assert.ok(sc.totalSavingsP > 0);
    const scC = makeCanvas(440, 185);
    assert.equal(renderEmpcScorecardCanvas(scC.canvas, sc, { currency: "£", isLight: false, hoverIdx: 5 }).count, 10);
    assert.equal(renderEmpcScorecardCanvas(makeCanvas().canvas, { runs: [] }, { isLight: true }).count, 0);
    assert.match(formatEmpcScorecardTooltip(sc.runs[0], "£").line1, /Cumulative/);
    assert.equal(formatEmpcScorecardTooltip(null), null);

    // 6. Diurnal electricity profile
    const learned24 = Array.from({ length: 24 }, (_, h) => (h >= 17 && h <= 20 ? 0.85 : 0.25));
    const di = buildDiurnalElectricityProfile({ learnedDiurnalKw: learned24, energyCfg: { tou: { enabled: true, greenStart: "23:00", greenEnd: "06:00", redStart: "16:00", redEnd: "19:00" } } });
    assert.equal(di.available, true);
    assert.equal(di.slots.length, 24);
    assert.equal(di.slots[2].band, "green");
    assert.equal(di.slots[17].band, "red");
    const diC = makeCanvas(460, 155);
    assert.equal(renderDiurnalElecCanvas(diC.canvas, di, { isLight: true, hoverIdx: 17 }).count, 24);
    assert.equal(renderDiurnalElecCanvas(makeCanvas().canvas, { available: false, slots: [] }, { isLight: false }).count, 0);
    assert.match(formatDiurnalElecTooltip(di.slots[17]).title, /Red Peak/);
    assert.equal(formatDiurnalElecTooltip(null), null);

    // Regression guard: High-DPR (3x mobile) repeated hover redraws must NEVER exponentially grow canvas height
    const prevWin = globalThis.window;
    globalThis.window = { devicePixelRatio: 3 };
    try {
      const dprMock = makeCanvas(320, 155);
      // Simulate real HTML5 Canvas where setting .height updates getAttribute("height")
      dprMock.canvas.getAttribute = (attr) => (attr === "height" ? String(dprMock.canvas.height) : null);
      dprMock.canvas.getBoundingClientRect = () => ({ width: 320, height: 155 });
      for (let i = 0; i < 10; i++) {
        renderDiurnalElecCanvas(dprMock.canvas, di, { isLight: false, hoverIdx: i });
      }
      assert.equal(dprMock.canvas.width, 960, "3x DPR width must remain stable at 320 * 3 after 10 redraws");
      assert.equal(dprMock.canvas.height, 465, "3x DPR height must remain stable at 155 * 3 after 10 redraws");
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }

    // 7. HTML builders (Occupancy Ribbon, Tariff Benchmarks, Regime & Savings)
    const occHtml = renderOccupancyRibbonHtml(
      { distinctDays: 14, minHistoryDays: 14, weekdayProb: Array.from({ length: 96 }, (_, s) => (s >= 36 && s < 64 ? 0.1 : 0.85)), weekendProb: Array(96).fill(0.8) },
      "weekday",
      [{ start: "07:00", targetC: 21.0 }, { start: "22:00", targetC: 17.5 }]
    );
    assert.match(occHtml, /warm-empty/, "Scheduled 21°C during <25% occupancy hours must highlight warm-empty");
    const tariffHtml = renderTariffBenchmarksHtml({
      currency: "£",
      electricity: { available: true, bestOption: "EDF Green", potentialAnnualSavingGbp: 45, benchmarks: [{ name: "Current", totalGbp: 10.5, isCurrent: true }, { name: "EDF Green", totalGbp: 9.2 }] },
      gas: { available: true, days: 7, currentGbp: 18.0, priceCapGbp: 15.0 },
    });
    assert.match(tariffHtml, /EDF Green/);
    assert.match(tariffHtml, /Ofgem Price Cap/);
    const regHtml = renderRegimeAndSavingsHtml(
      { currency: "£", regimes: { rampKwh: 1.5, heatupKwh: 10.0, maintenanceKwh: 14.0 } },
      { condensingSavedGbp: 2.4, automationSavedGbp: 1.8, awayMinutes: 180, windowPausedMinutes: 20, optimalStopMinutes: 30, auxElecCostGbp: 0.45 }
    );
    assert.match(regHtml, /Firing Regimes/);
    assert.match(regHtml, /Condensing £2\.40/);
    assert.match(regHtml, /Auto-Away 3\.0h/);

    // 8. Dial micro-signals, extended BoilerBus display & Multi-room chart overlay
    const sigWarm = buildDialMicroSignals({
      now,
      thermal: { heatUpRateCPerHour: 1.2 },
      bridges: { boilerBus: { enabled: true, healthy: true, liveMetrics: { burnerOn: true, mode: "heating", modulationPct: 24, flowTempC: 49.5 } } },
    }, { thermostat: { mode: "heat", temperatureC: 19.6, targetC: 21.0, heatingInferred: true } });
    assert.match(sigWarm.etaText, /Warming · ~1h 10m to 21\.0°C/);
    assert.equal(sigWarm.burnerChipText, "Burner 24% · 49.5°C");

    const sigCalling = buildDialMicroSignals({
      now,
      thermal: { heatUpRateCPerHour: 1.2 },
      bridges: { boilerBus: { enabled: true, healthy: true, liveMetrics: { burnerOn: false, mode: "standby", flowTempC: 28.3 } } },
    }, { boost: { targetC: 22.0 }, thermostat: { mode: "heat", temperatureC: 21.1, targetC: 22.0, heatingInferred: false } });
    assert.match(sigCalling.etaText, /^Calling · ~\d+m to 22\.0°C$/);
    assert.equal(sigCalling.burnerChipText, null);

    const sigIdle = buildDialMicroSignals({
      now,
      bridges: { boilerBus: { enabled: true, healthy: true, liveMetrics: { burnerOn: false, mode: "standby", flowTempC: 34.0 } } },
    }, { thermostat: { mode: "heat", temperatureC: 21.0, targetC: 21.0, heatingInferred: false } });
    assert.equal(sigIdle.etaText, null);
    assert.equal(sigIdle.burnerChipText, null);

    const bbVm = buildBoilerBusDisplay({
      enabled: true, healthy: true, protocol: "ems_esp",
      liveMetrics: { burnerOn: true, mode: "heating", flowTempC: 49, estReturnTempC: 42, condensing: true, efficiencyPct: 92, modulationPct: 20, netKw: 4.4, pressureBar: 1.3, pumpModPct: 62, startsPerHour24h: 1.4, heatStarts: 21659, condensingPct24h: 94 },
    });
    assert.equal(bbVm.badgeClass, "pill pill-heat");
    assert.equal(bbVm.pumpModText, "62%");
    assert.equal(bbVm.startsRateText, "1.4/hr");
    assert.equal(bbVm.condensing24hText, "94%");

    const labVm = extractLabPanelsViewModel({ ekf: { tAirC: 20.5, tEnvC: 19.4, htcWPerK: 138, lastInnovationZ: 0.4, rmseC: 0.16 } });
    assert.equal(labVm.ekfHealthMeter.available, true);
    assert.equal(labVm.ekfHealthMeter.statusTone, "ok");

    // Multi-room overlay renders dashed room strokes cleanly
    const mrC = makeCanvas(400, 245);
    renderTempChartCanvas(mrC.canvas, [
      { ts: now - 3600_000, indoor_c: 20.0, target_c: 21.0 },
      { ts: now, indoor_c: 20.6, target_c: 21.0 },
    ], {
      chartSeries: { indoor: true, target: true },
      isLight: false,
      showRoomCompare: true,
      roomSeries: [{ nodeId: 2, name: "Bedroom", points: [{ ts: now - 3600_000, indoor_c: 18.2 }, { ts: now, indoor_c: 18.5 }] }],
    });
    assert.ok(mrC.stats().strokes >= 4);

    // 9. Regression guards for analytics physics, Tariff Replay contract, Signature hit-test, Boiler stats & Diurnal units
    // 9a. renderTariffBenchmarksHtml must render real computeTariffReplay() output (periodGbp + id: "current")
    const realElecRows = Array.from({ length: 48 * 7 }, (_, i) => ({
      ts: now - (48 * 7 - i) * 1800_000,
      kwh: (i % 48 >= 32 && i % 48 < 38) ? 0.55 : 0.14,
    }));
    const realGasRows = Array.from({ length: 48 * 7 }, (_, i) => ({
      ts: now - (48 * 7 - i) * 1800_000,
      kwh: 0.75,
    }));
    const realReplay = computeTariffReplay({
      gasKwh: realGasRows.reduce((a, r) => a + r.kwh, 0),
      elecReadings: realElecRows,
      gasReadings: realGasRows,
      energyCfg: {
        currencySymbol: "£",
        unitRatePence: 8.65,
        standingChargePence: 30.2,
        tou: { enabled: true, name: "EDF Freephase", greenStart: "23:00", greenEnd: "06:00", redStart: "16:00", redEnd: "19:00", greenRatePence: 15, amberRatePence: 24, redRatePence: 44 },
      },
    });
    const realTariffHtml = renderTariffBenchmarksHtml(realReplay);
    assert.match(realTariffHtml, /Electricity Benchmarks/, "Real computeTariffReplay() output (periodGbp) must render Electricity Benchmarks");
    assert.match(realTariffHtml, /UK Standard Flat/, "Benchmark rows must not be filtered out as cost=0");
    assert.match(realTariffHtml, /tariff-fill (best|current)/, "Current/best tariff must be styled via id='current' / bestOption");
    assert.match(realTariffHtml, /Gas vs UK Price Cap/);

    // 9b. findNearestSignatureIndex must match renderEnergySignatureCanvas axis when balancePointC > 18°C
    const sigPts = [
      { dateStr: "2026-12-20", avgOutdoorC: 4, spaceKwh: 38 },
      { dateStr: "2026-12-21", avgOutdoorC: 10, spaceKwh: 26 },
      { dateStr: "2026-12-22", avgOutdoorC: 14, spaceKwh: 16 },
    ];
    const sigRect = { left: 0, top: 0, width: 440, height: 200 };
    // With balancePointC = 24 -> xMin=3, xMax=25, plotW=386 -> point at 14°C sits at x = 40 + ((14-3)/22)*386 = 233px
    const xAt14WithBal24 = 40 + ((14 - 3) / (25 - 3)) * (440 - 40 - 14);
    const yAt16 = 16 + (1 - 16 / 40) * (200 - 16 - 26);
    assert.equal(
      findNearestSignatureIndex(sigPts, xAt14WithBal24, yAt16, sigRect, { balancePointC: 24 }),
      2,
      "Hit-test with balancePointC=24 must pick the exact plotted dot"
    );

    // 9c. computeBoilerPeriodStats: OpenTherm 0% active flame, EMS-ESP idle DHW, 30s cadence & transient 0 heat_starts
    const otRows = [
      { ts: now - 120_000, flow_c: 44, mod_pct: 0, heating_active: 1, dhw_active: 0, heat_starts: 500 },
      { ts: now - 90_000, flow_c: 45, mod_pct: 0, heating_active: 1, dhw_active: 0, heat_starts: 0 }, // transient glitch
      { ts: now - 60_000, flow_c: 46, mod_pct: 0, heating_active: 1, dhw_active: 0, heat_starts: 502 },
    ];
    const otStats = computeBoilerPeriodStats(otRows, { protocol: "opentherm" });
    assert.equal(otStats.condensingPct, 100, "OpenTherm mod_pct=0 with heating_active must count as CH burn");
    assert.equal(otStats.heatStartsDelta, 2, "Transient 0 heat_starts must not corrupt counter delta");
    const emsIdleDhw = computeBoilerPeriodStats([
      { ts: now - 60_000, flow_c: 38, mod_pct: 0, heating_active: 0, dhw_active: 1 },
      { ts: now - 30_000, flow_c: 38, mod_pct: 0, heating_active: 0, dhw_active: 1 },
    ], { protocol: "ems_esp" });
    assert.equal(emsIdleDhw.dhwMinutes, 0, "EMS-ESP mod_pct=0 post-purge must not accumulate DHW minutes");

    // 9d. buildDailyEnergySeries: standingChargePence key, DST spring-forward, expectedSpaceBySlot parity, partial boiler blend & gross->net HTC
    const dstNow = Date.parse("2026-03-29T00:30:00Z"); // UK BST spring-forward night
    const dstSeries = buildDailyEnergySeries({ days: 10, timezone: "Europe/London", energyCfg: { standingChargePence: 30.2, unitRatePence: 8.65 }, now: dstNow });
    assert.equal(dstSeries.length, 10, "DST spring-forward must never skip a calendar day");
    assert.equal(dstSeries[0].standingGbp, 0.3, "standingChargePence (30.2p -> £0.30) must be respected");

    // Partial boiler-bus day blends covered live slots + uncovered simulated slots
    const dayStart = Math.floor((now - 86400_000) / 86400_000) * 86400_000;
    const partExp = new Map();
    const partBt = new Map();
    for (let s = 0; s < 48; s++) {
      const sTs = dayStart + s * 1800_000;
      partExp.set(sTs, 0.6);
      if (s >= 24) partBt.set(sTs, { coveredMs: 1800_000, chKwhEst: 0.7, dhwKwhEst: 0.1 });
    }
    const blended = buildDailyEnergySeries({ days: 7, timezone: "UTC", expectedSpaceBySlot: partExp, boilerSlots: partBt, energyCfg: { unitRatePence: 8.65 }, now: dayStart + 86400_000 + 3600_000 });
    const yday = blended.find((d) => d.source === "boiler_live");
    assert.ok(yday, "Unsettled day with 24 covered boiler slots must report boiler_live");
    assert.ok(Math.abs(yday.spaceKwh - (24 * 0.7 + 24 * 0.6)) < 0.2, `Partial boiler day must blend uncovered slots (got ${yday.spaceKwh})`);

    // Gross -> Net condensing efficiency scaling in computeEnergySignature
    const cleanDays = [
      { dateStr: "2026-12-20", source: "metered", avgOutdoorC: 4, spaceKwh: 44, readingCount: 300, isPartialDay: false },
      { dateStr: "2026-12-21", source: "metered", avgOutdoorC: 8, spaceKwh: 32, readingCount: 300, isPartialDay: false },
      { dateStr: "2026-12-22", source: "metered", avgOutdoorC: 12, spaceKwh: 20, readingCount: 300, isPartialDay: false },
      { dateStr: "2026-12-23", source: "estimated", avgOutdoorC: 5, spaceKwh: 2, readingCount: 300, isPartialDay: true }, // partial day must be excluded!
    ];
    const sigNet = computeEnergySignature(cleanDays, { ekfHtcWPerK: 114, avgEfficiency: 0.91, heatingSource: "gas_boiler" });
    assert.equal(sigNet.points.length, 3, "isPartialDay entries must be excluded from Energy Signature");
    assert.equal(sigNet.slopeWPerK, Math.round((3.0 * 0.91 * 1000) / 24), "Gas boiler slopeWPerK must scale gross slope by condensing efficiency");

    // 9e. buildDiurnalElectricityProfile: consistent electrical kW vs 85% heatGainKw across metered and learned branches
    const diMetered = buildDiurnalElectricityProfile({ elecRows: realElecRows, learnedDiurnalKw: learned24, timezone: "Europe/London" });
    assert.equal(diMetered.source, "metered", "Raw metered elecRows should be preferred over thermal-scaled learned profile");
    assert.ok(Math.abs(diMetered.totalDailyHeatGainKwh - diMetered.totalDailyKwh * 0.85) < 0.15);
    const diLearned = buildDiurnalElectricityProfile({ elecRows: [], learnedDiurnalKw: learned24, timezone: "Europe/London" });
    assert.equal(diLearned.source, "learned");
    assert.ok(Math.abs(diLearned.slots[17].kw - 1.0) < 0.01, "Learned thermal 0.85 kW must convert back to 1.00 kW electrical");
    assert.equal(diLearned.slots[17].heatGainKw, 0.85);
  });

  it("verifies Phase D 4-step Setup Wizard, Demo Mode banner, universal Settings panels, packaging & sw.js precache parity", async () => {
    const fs = await import("node:fs");
    const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const appJs = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    const swJs = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
    const composeYml = fs.readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
    const haConfigYml = fs.readFileSync(new URL("../unbound-heat/config.yaml", import.meta.url), "utf8");
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

    // 1. 4-Step Setup Wizard & Demo Mode banner DOM structure
    for (const id of [
      "demoModeBanner", "btnExitDemoMode", "setupWizardCard", "wizStepper",
      "wizStep1", "wizStep2", "wizStep3", "wizStep4",
      "wizDriverGroup", "wizPanelHa", "wizPanelMatter", "wizPanelMqtt", "wizPanelDemo",
      "btnWizHaDiscover", "btnWizHaConnect", "btnWizPair", "btnWizMqttConnect", "btnWizStartDemo",
      "wizHeatingSource", "wizBoilerPreset", "wizBoilerBusProto", "wizBoilerEndpointLabelText", "wizMeterType", "wizMeterHint", "btnWizSkip3",
      "wizLocQuery", "btnWizLookupLoc", "wizCurrency", "wizTempUnit", "wizTariffMode", "btnWizFinish",
      "btnOpenSetupWizard", "cfgThermostatDriver", "bindingsEditor", "btnAddBinding", "btnSettingsHaDiscover",
      "cfgLocaleCurrency", "cfgLocaleTempUnit", "cfgTimezone", "cfgHaTariffEntity", "cfgGridCarbonProvider",
      "cfgHaCarbonEntity", "cfgBoilerEbusdCircuit", "cfgBoilerHaFlow", "cfgBoilerGenericTelPath",
      "cfgHaEnergyEnabled", "cfgMqttMeterEnabled",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `Missing Phase D DOM element #${id}`);
    }

    // 2. All 5 boiler protocols & neutral presets exposed in Settings
    for (const proto of ["ems_esp", "opentherm", "ebusd", "ha_heat_source", "generic_json"]) {
      assert.match(html, new RegExp(`value="${proto}"`), `Missing boiler bus protocol option "${proto}"`);
    }
    for (const preset of ["generic_combi_24", "generic_ashp_7", "generic_electric_panel"]) {
      assert.match(html, new RegExp(`value="${preset}"`), `Missing neutral preset option "${preset}"`);
    }

    // 3. Pure status-adapter driver labels & connection banners across all 5 drivers
    assert.equal(formatDriverLabel("ha_climate"), "Home Assistant");
    assert.equal(formatDriverLabel("mqtt_climate"), "MQTT");
    assert.equal(formatDriverLabel("matter"), "Matter");
    assert.equal(formatDriverLabel("hybrid"), "Hybrid");
    assert.equal(formatDriverLabel("simulated"), "Demo Simulator");
    assert.equal(formatDriverLabel("unknown_drv"), "Thermostat");

    const haOff = buildConnectionBannerState({ serverReachable: true, th: { connected: false, available: false }, needsSetup: false, driver: "ha_climate" });
    assert.equal(haOff.visible, true);
    assert.match(haOff.text, /Home Assistant/);
    const mqttOff = buildConnectionBannerState({ serverReachable: true, th: { connected: false, available: false }, needsSetup: false, driver: "mqtt_climate" });
    assert.match(mqttOff.text, /MQTT/);
    const hybOff = buildConnectionBannerState({ serverReachable: true, th: { connected: false, available: false }, needsSetup: false, driver: "hybrid" });
    assert.match(hybOff.text, /configured thermostat bridges/);
    const simOff = buildConnectionBannerState({ serverReachable: true, th: { connected: false, available: false }, needsSetup: false, driver: "simulated" });
    assert.match(simOff.text, /Demo Mode/);
    const srvDown = buildConnectionBannerState({ serverReachable: false, offlineSnapshotAgeLabel: "3m ago" });
    assert.equal(srvDown.visible, true);
    assert.match(srvDown.text, /3m ago/);
    const onlineOk = buildConnectionBannerState({ serverReachable: true, th: { connected: true, available: true }, needsSetup: false, driver: "ha_climate" });
    assert.equal(onlineOk.isOnline, true);
    assert.equal(onlineOk.visible, false);

    // 4. Packaging & PWA precache parity (v4.0.0, --profile matter, optional matter_ws_url, units.mjs precached)
    assert.equal(pkg.version, "4.0.0");
    assert.match(haConfigYml, /^version:\s*"4\.0\.0"/m);
    assert.match(haConfigYml, /thermostat_driver:\s*"auto"/);
    assert.match(haConfigYml, /matter_ws_url:\s*str\?/);
    assert.match(composeYml, /profiles:\s*\n\s*-\s*matter/);
    assert.ok(!/depends_on:\s*\n\s*-\s*matter-server/.test(composeYml), "unbound-heat must not hard-depend on profiled matter-server");
    assert.match(swJs, /"\.\/js\/units\.mjs"/);
    assert.match(swJs, /const CACHE_NAME = "unbound-heat-v68"/);
    assert.match(appJs, /const CLIENT_PWA_CACHE = "unbound-heat-v68"/);
  });
});
