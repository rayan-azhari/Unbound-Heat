/**
 * Unbound Heat v3.0.0 (Pillar 8): Whole-Home Room Grid & Multi-Fuel FDD Renderers
 */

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

  return rooms.map((r) => {
    const t = r.thermostat || {};
    const d = r.decision || {};
    const bal = balById.get(Number(r.nodeId));
    const temp = Number.isFinite(t.temperatureC) ? t.temperatureC : null;
    const target = Number.isFinite(d.desiredTargetC)
      ? d.desiredTargetC
      : (Number.isFinite(t.targetC) ? t.targetC : null);
    const gap = temp != null && target != null ? target - temp : 0;
    const demandPct = Number.isFinite(t.piHeatingDemandPct)
      ? Math.round(t.piHeatingDemandPct)
      : (t.mode === "heat" && gap > 0.2 ? Math.min(100, Math.round(gap * 45)) : 0);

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
    } else if (demandPct >= 10 || gap >= 0.4) {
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
export function renderRoomGridHtml(cards, selectedNodeId = null) {
  if (!Array.isArray(cards) || cards.length === 0) {
    return `<div class="muted" style="font-size:12px;">No Matter rooms paired yet.</div>`;
  }
  return cards.map((c) => {
    const active = Number(selectedNodeId) === c.nodeId ? " active" : "";
    const tempStr = c.temperatureC != null ? `${c.temperatureC.toFixed(1)}°` : "--.-°";
    const tgtStr = c.targetC != null ? `${c.targetC.toFixed(1)}°` : "--°";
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
