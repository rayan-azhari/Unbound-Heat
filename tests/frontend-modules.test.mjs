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
