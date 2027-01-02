/**
 * Unbound Heat v3.0.0 (Pillar 8): Whole-Home Room Grid & Multi-Fuel FDD Renderers
 */
import { resolveLocale, formatCurrency, formatTemp } from "./units.mjs";

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

/**
 * Build normalized card models for every paired Matter room.
 */
export function buildRoomCardsModel(status) {
  const rooms = Array.isArray(status?.rooms) ? status.rooms : [];
  const balRooms = Array.isArray(status?.hydraulicBalance?.rooms) ? status.hydraulicBalance.rooms : [];
  const balById = new Map(balRooms.map((r) => [Number(r.nodeId), r]));

  const bb = status?.bridges?.boilerBus;
  const bbHealthy = Boolean(bb?.enabled && bb?.healthy);
  const bbBurnerHeating = Boolean(bbHealthy && bb?.latest?.burnerOn && (bb?.latest?.heatingActive || !bb?.latest?.dhwActive));
  const bbLiveModPct = (bbBurnerHeating && Number.isFinite(Number(bb?.latest?.modulationPct)))
    ? Math.round(Number(bb.latest.modulationPct))
    : null;

  return rooms.map((r) => {
    const t = r.thermostat || {};
    const d = r.decision || {};
    const bal = balById.get(Number(r.nodeId));
    const temp = Number.isFinite(t.temperatureC) ? t.temperatureC : null;
    const target = Number.isFinite(d.desiredTargetC)
      ? d.desiredTargetC
      : (Number.isFinite(t.targetC) ? t.targetC : null);
    const gap = temp != null && target != null ? target - temp : 0;
    const bbStandbyOverride = bbHealthy && !bbBurnerHeating && !t.heatingInferred;
    const demandPct = bbStandbyOverride
      ? 0
      : (Number.isFinite(t.piHeatingDemand)
        ? Math.round(t.piHeatingDemand)
        : (t.heatingInferred && bbLiveModPct != null && bbLiveModPct > 0
          ? bbLiveModPct
          : (t.mode === "heat" && gap > 0.2 ? Math.min(100, Math.round(gap * 45)) : 0)));

    let stateLabel = "Idle";
    let stateTone = "idle";
    if (!t.available) {
      stateLabel = "Offline";
      stateTone = "danger";
    } else if (d.reasonCode === "open_window") {
      stateLabel = "Window Open";
      stateTone = "warn";
    } else if (d.reasonCode === "frost_guard") {
      stateLabel = "Frost Guard";
      stateTone = "danger";
    } else if (d.desiredMode === "off" || t.mode === "off") {
      stateLabel = "Off";
      stateTone = "muted";
    } else if (bbStandbyOverride) {
      if (gap >= 0.25 || r.boost) {
        stateLabel = "Calling · Standby";
        stateTone = "warn";
      } else {
        stateLabel = "At Target";
        stateTone = "ok";
      }
    } else if (demandPct >= 10 || gap >= 0.4 || t.heatingInferred) {
      stateLabel = demandPct > 0 ? `Heating ${demandPct}%` : "Heating";
      stateTone = "heat";
    } else {
      stateLabel = "At Target";
      stateTone = "ok";
    }

    return {
      nodeId: Number(r.nodeId),
      name: r.name || `Room ${r.nodeId}`,
      temperatureC: temp,
      targetC: target,
      humidityPct: Number.isFinite(t.humidityPct) ? Math.round(t.humidityPct) : null,
      demandPct,
      batteryPct: Number.isFinite(t.batteryPct) ? Math.round(t.batteryPct) : null,
      stateLabel,
      stateTone,
      balanceFlagged: Boolean(bal?.flagged),
      balanceNote: bal?.note || "",
    };
  });
}

/**
 * Render accessible Whole-Home Room Grid HTML.
 */
export function renderRoomGridHtml(cards, selectedNodeId = null, locale = null) {
  if (!Array.isArray(cards) || cards.length === 0) {
    return `<div class="muted" style="font-size:12px;">No Matter rooms paired yet.</div>`;
  }
  const loc = resolveLocale(locale);
  const tgtDecimals = loc.tempUnit === "F" ? 0 : 1;
  return cards.map((c) => {
    const active = Number(selectedNodeId) === c.nodeId ? " active" : "";
    const tempStr = c.temperatureC != null ? formatTemp(c.temperatureC, loc, { decimals: 1, withUnit: false }) : "--.-°";
    const tgtStr = c.targetC != null ? formatTemp(c.targetC, loc, { decimals: tgtDecimals, withUnit: false }) : "--°";
    const batStr = c.batteryPct != null ? `<span class="room-bat">${c.batteryPct}%</span>` : "";
    const balStr = c.balanceFlagged
      ? `<span class="room-flag" title="${esc(c.balanceNote)}">Check radiator</span>`
      : "";
    return `
      <button type="button" class="room-grid-card tone-${esc(c.stateTone)}${active}" data-room-select="${c.nodeId}" aria-pressed="${active ? "true" : "false"}">
        <div class="rg-top">
          <span class="rg-name">${esc(c.name)}</span>
          ${batStr}
        </div>
        <div class="rg-temp">${tempStr}</div>
        <div class="rg-sub">Target ${tgtStr} · ${esc(c.stateLabel)}</div>
        <div class="rg-bar"><i style="width:${Math.max(0, Math.min(100, c.demandPct))}%"></i></div>
        ${balStr}
      </button>
    `;
  }).join("");
}

/**
 * Render Pillar 5 Multi-Fuel Gas Disaggregation & CUSUM FDD incidents HTML.
 */
export function renderFddDisaggHtml(fdd) {
  const dis = fdd?.disaggregation;
  const incidents = Array.isArray(fdd?.incidents) ? fdd.incidents : [];

  let disHtml = `<div class="muted" style="font-size:12px;">Connect Hildebrand Bright smart meter for 7-day Space / DHW / Hob / Standby gas disaggregation.</div>`;
  if (dis && dis.totalGasKwh > 0.1) {
    disHtml = `
      <div class="fdd-disagg-head">
        <span>7-Day Gas Breakdown (${dis.totalGasKwh.toFixed(1)} kWh)</span>
        <span class="muted">Standby ${dis.standbyDailyKwh.toFixed(2)} kWh/d</span>
      </div>
      <div class="fdd-stack-bar" role="img" aria-label="Gas breakdown: Space ${dis.spacePct}%, Hot Water ${dis.dhwPct}%, Cooking ${dis.hobPct}%, Standby ${dis.standbyPct}%">
        <span class="fdd-seg space" style="width:${dis.spacePct}%" title="Space Heating ${dis.spaceHeatingKwh} kWh"></span>
        <span class="fdd-seg dhw" style="width:${dis.dhwPct}%" title="Hot Water ${dis.dhwKwh} kWh"></span>
        <span class="fdd-seg hob" style="width:${dis.hobPct}%" title="Gas Hob/Oven ${dis.hobOvenKwh} kWh"></span>
        <span class="fdd-seg standby" style="width:${dis.standbyPct}%" title="Boiler Standby ${dis.standbyTrickleKwh} kWh"></span>
      </div>
      <div class="fdd-legend">
        <span><i class="fdd-dot space"></i>Space ${dis.spacePct}% (${dis.spaceHeatingKwh.toFixed(1)} kWh)</span>
        <span><i class="fdd-dot dhw"></i>DHW ${dis.dhwPct}% (${dis.dhwKwh.toFixed(1)} kWh)</span>
        <span><i class="fdd-dot hob"></i>Hob ${dis.hobPct}% (${dis.hobOvenKwh.toFixed(1)} kWh)</span>
        <span><i class="fdd-dot standby"></i>Standby ${dis.standbyPct}%</span>
      </div>
    `;
  }

  let incHtml = `<div class="fdd-ok">All 5 CUSUM boiler, radiator, valve &amp; envelope checks healthy.</div>`;
  if (incidents.length > 0) {
    incHtml = incidents.map((inc) => {
      const badge = inc.immediatePush ? "ACUTE" : "DRIFT";
      const cls = inc.immediatePush ? "acute" : "drift";
      return `
        <div class="fdd-incident ${cls}">
          <div class="fdd-inc-head">
            <strong>${esc(inc.title)}</strong>
            <span class="fdd-pill ${cls}">${badge}</span>
          </div>
          <div class="fdd-inc-detail">${esc(inc.detail)}</div>
        </div>
      `;
    }).join("");
  }

  return `${disHtml}<div class="fdd-incidents">${incHtml}</div>`;
}

/**
 * Render Unified Optimal Settings Advisor HTML (100% XSS-escaped).
 */
export function renderOptimalAdvisorHtml(advisor, locale = null) {
  if (!advisor || !advisor.available) {
    return `<div class="muted" style="font-size:12px;">Analysing your flat's thermal physics, boiler, and tariffs…</div>`;
  }
  const loc = resolveLocale(locale || advisor.currencyCode || advisor.currency);
  const recs = Array.isArray(advisor.recommendations) ? advisor.recommendations : [];
  const optimal = Array.isArray(advisor.alreadyOptimal) ? advisor.alreadyOptimal : [];
  const notes = Array.isArray(advisor.learningNotes) ? advisor.learningNotes : [];

  const intro = `<div class="advisor-intro">${esc(advisor.summary || "")}</div>`;

  let recsHtml = "";
  if (recs.length > 0) {
    recsHtml = `<div class="advisor-list">${recs.map((it) => {
      const savPill = Number(it.monthlySavingsGbp) > 0
        ? `<span class="advisor-sav">Save ~${esc(formatCurrency(Number(it.monthlySavingsGbp), loc))}/mo</span>`
        : `<span class="advisor-sav info">Safety</span>`;
      let actionBtn = "";
      if (it.kind === "software" || it.kind === "dial_sync") {
        actionBtn = `<button type="button" class="btn-primary sm" data-advisor-apply="${esc(it.id)}" data-advisor-kind="${esc(it.kind)}" data-confirm-title="${esc(it.confirmTitle || "")}" data-confirm-body="${esc(it.confirmBody || "")}">${esc(it.actionLabel || "Apply")}</button>`;
      } else if (it.kind === "settings_link") {
        actionBtn = `<button type="button" class="btn-secondary sm" data-advisor-jump="${esc(it.settingsTarget || "tariff")}">${esc(it.actionLabel || "Open Settings")}</button>`;
      }
      const snoozeBtn = `<button type="button" class="link-btn" data-advisor-snooze="${esc(it.id)}">Snooze 14d</button>`;
      return `
        <div class="advisor-item">
          <div class="advisor-head">
            <strong>${esc(it.title)}</strong>
            ${savPill}
          </div>
          <div class="advisor-detail">${esc(it.detail)}</div>
          <div class="advisor-actions">
            ${actionBtn}
            ${snoozeBtn}
          </div>
        </div>
      `;
    }).join("")}</div>`;
  } else {
    recsHtml = `<div class="fdd-ok">No further zero-comfort-loss changes needed for your ${esc(advisor.scheduleSummary || "current")} schedule.</div>`;
  }

  const optimalHtml = optimal.length > 0
    ? `<div class="advisor-optimal-list">${optimal.map((txt) => `<span class="advisor-ok-chip">✓ ${esc(txt)}</span>`).join("")}</div>`
    : "";

  const notesHtml = notes.length > 0
    ? `<div class="advisor-notes">${notes.map((n) => `<div>• ${esc(n)}</div>`).join("")}</div>`
    : "";

  const footnoteHtml = advisor.optionalSensitivity?.text
    ? `<div class="advisor-footnote">${esc(advisor.optionalSensitivity.text)}</div>`
    : "";

  const snoozedHtml = Number(advisor.snoozedCount) > 0
    ? `<div class="advisor-snoozed-row"><button type="button" class="link-btn" data-advisor-reset-snooze="1">Show ${Number(advisor.snoozedCount)} snoozed suggestion${Number(advisor.snoozedCount) === 1 ? "" : "s"}</button></div>`
    : "";

  return `${intro}${recsHtml}${optimalHtml}${notesHtml}${footnoteHtml}${snoozedHtml}`;
}
