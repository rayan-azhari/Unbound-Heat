let state = null;
let lastServerConfig = null;
let editConfig = null;
const dirtySections = new Set();
let selectedNodeId = null;
let lastHistoryNodeId = null;
let activeSchedKey = "weekday";
let historyRange = "today";
let selectedDayDate = null;
let lastReadings = [];

function getLocalTodayDateStr() {
  const tz = state?.config?.location?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/London";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const v = (t) => parts.find((p) => p.type === t)?.value || "01";
    return `${v("year")}-${v("month")}-${v("day")}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function shiftDateStr(dateStr, deltaDays) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return getLocalTodayDateStr();
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return d.toISOString().slice(0, 10);
}

function formatDayShort(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function formatDayNavLabel(dateStr) {
  const today = getLocalTodayDateStr();
  const yesterday = shiftDateStr(today, -1);
  const short = formatDayShort(dateStr);
  if (dateStr === today) return `Today · ${short}`;
  if (dateStr === yesterday) return `Yesterday · ${short}`;
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  const wd = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  return `${wd} · ${short}`;
}

function formatDayCardLabel(dateStr) {
  const today = getLocalTodayDateStr();
  const yesterday = shiftDateStr(today, -1);
  if (dateStr === today) return "Today";
  if (dateStr === yesterday) return "Yesterday";
  return formatDayShort(dateStr);
}

function syncDayNavBar() {
  const bar = $("dayNavBar");
  if (!bar) return;
  const show = historyRange === "today";
  bar.classList.toggle("hidden", !show);
  if (!show) return;
  const today = getLocalTodayDateStr();
  if (!selectedDayDate || selectedDayDate > today) selectedDayDate = today;
  if ($("dayNavLabel")) $("dayNavLabel").textContent = formatDayNavLabel(selectedDayDate);
  if ($("btnNextDay")) $("btnNextDay").disabled = selectedDayDate >= today;
}
let pendingTarget = null;
let targetDebounce = null;
let draggingDial = false;
let dialPointerStart = null;
let serverReachable = true;
let sseRetryAttempt = 0;

function apiUrl(p) {
  return new URL(String(p || "").replace(/^\/+/, ""), window.location.href).toString();
}

function toLocalDateTimeInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function updateStickySaveBar() {
  const bar = $("stickySaveBar");
  if (!bar) return;
  const hasDirty = dirtySections.size > 0;
  bar.classList.toggle("hidden", !hasDirty);
  const lbl = $("stickySaveLabel");
  if (lbl && hasDirty) {
    lbl.textContent = `Unsaved changes (${[...dirtySections].join(", ")})`;
  }
}

function markSectionDirty(sec) {
  dirtySections.add(sec);
  updateStickySaveBar();
}

function clearDirtySections() {
  dirtySections.clear();
  updateStickySaveBar();
}

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.add("hidden"), 2600);
}

let authBlocked = false;

function openAuthModal(errMsg = "") {
  const modal = $("authModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  const errEl = $("authError");
  if (errEl) {
    errEl.textContent = errMsg;
    errEl.classList.toggle("hidden", !errMsg);
  }
  setTimeout(() => $("authTokenInput")?.focus(), 50);
}

function closeAuthModal() {
  $("authModal")?.classList.add("hidden");
  const errEl = $("authError");
  if (errEl) errEl.classList.add("hidden");
}

function handleAuthRequired() {
  authBlocked = true;
  if (typeof disconnectSSE === "function") disconnectSSE();
  openAuthModal();
}

async function api(method, url, body, extraHeaders = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(url), {
      method,
      cache: "no-store",
      credentials: "same-origin",
      signal: ctrl.signal,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    serverReachable = true;
    const text = await res.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text.slice(0, 160) };
      }
    }
    if (res.status === 401 && !url.startsWith("/api/auth/")) {
      handleAuthRequired();
      throw new Error(data.error || "Authentication required");
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("Request timed out");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadFileFromApi(url, fallbackName, { method = "GET", body = null, timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(url), {
      method,
      cache: "no-store",
      credentials: "same-origin",
      signal: ctrl.signal,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      handleAuthRequired();
      throw new Error("Authentication required");
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const disp = res.headers.get("content-disposition") || "";
    const match = disp.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : fallbackName;
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
    return filename;
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("Download timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function timeAgo(ts) {
  if (!ts) return "never";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

const SERIES_STORAGE_KEY = "unbound-heat-chart-series";
const DEFAULT_CHART_SERIES = { indoor: true, target: true, outdoor: true, humidity: true, heating: true };
let chartSeries = { ...DEFAULT_CHART_SERIES };
try {
  const savedSeries = JSON.parse(localStorage.getItem(SERIES_STORAGE_KEY) || "null");
  if (savedSeries && typeof savedSeries === "object") {
    chartSeries = { ...DEFAULT_CHART_SERIES, ...savedSeries };
  }
} catch {}

function syncSeriesToggleButtons() {
  document.querySelectorAll("#chartSeriesToggles .series-btn").forEach((btn) => {
    const key = btn.dataset.series;
    const on = Boolean(chartSeries[key]);
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}

function initChartSeriesToggles() {
  syncSeriesToggleButtons();
  document.querySelectorAll("#chartSeriesToggles .series-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.series;
      chartSeries[key] = !chartSeries[key];
      try { localStorage.setItem(SERIES_STORAGE_KEY, JSON.stringify(chartSeries)); } catch {}
      syncSeriesToggleButtons();
      drawTempChart(lastReadings);
    });
  });
}
let deferredInstallPrompt = null;
const THEME_STORAGE_KEY = "unbound-heat-theme";
const colorSchemeMedia = window.matchMedia("(prefers-color-scheme: light)");

function resolveTheme(pref) {
  if (pref === "light") return "light";
  if (pref === "dark") return "dark";
  return colorSchemeMedia.matches ? "light" : "dark";
}

function applyTheme(pref, { toast = false } = {}) {
  const valid = ["system", "light", "dark"].includes(pref) ? pref : "system";
  localStorage.setItem(THEME_STORAGE_KEY, valid);
  const resolved = resolveTheme(valid);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePref = valid;

  const meta = $("metaThemeColor");
  if (meta) meta.setAttribute("content", resolved === "light" ? "#f3f6fb" : "#090c12");

  const icons = { system: "◐", light: "☀", dark: "☾" };
  const labels = {
    system: `Follows device (${resolved})`,
    light: "Light mode",
    dark: "Dark mode",
  };
  if ($("themeQuickIcon")) $("themeQuickIcon").textContent = icons[valid];
  if ($("themeStatusLabel")) $("themeStatusLabel").textContent = labels[valid];
  document.querySelectorAll("#themeSegmented button").forEach((b) => {
    b.classList.toggle("active", b.dataset.themePref === valid);
  });

  if (lastReadings.length) {
    drawTempChart(lastReadings);
  }
  if (toast) showToast(`Theme: ${labels[valid]}`);
}

function initTheme() {
  applyTheme(localStorage.getItem(THEME_STORAGE_KEY) || "system");
  colorSchemeMedia.addEventListener("change", () => {
    if ((localStorage.getItem(THEME_STORAGE_KEY) || "system") === "system") {
      applyTheme("system");
    }
  });

  document.querySelectorAll("#themeSegmented button").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themePref, { toast: true }));
  });

  $("btnThemeQuick")?.addEventListener("click", () => {
    const order = ["system", "light", "dark"];
    const cur = localStorage.getItem(THEME_STORAGE_KEY) || "system";
    const next = order[(order.indexOf(cur) + 1) % order.length];
    applyTheme(next, { toast: true });
  });
}

function initPwaInstall() {
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  const isSecure = window.isSecureContext;
  const badge = $("pwaStateBadge");
  const hint = $("pwaInstallHint");
  const btn = $("btnInstallPwa");

  if (isStandalone) {
    if (badge) badge.textContent = "Installed";
    if (hint) hint.textContent = "Running in standalone app mode without browser chrome.";
    return;
  }

  if (!isSecure) {
    if (badge) badge.textContent = "HTTP (Tab mode)";
    if (hint) {
      hint.innerHTML =
        "Android Chrome requires <strong>HTTPS</strong> to install a standalone app (otherwise it creates a browser-tab shortcut). " +
        "Open via <strong>Tailscale HTTPS</strong> (<code>tailscale serve --bg 8080</code>) or whitelist this LAN URL in <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>, then tap Install.";
    }
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (badge) badge.textContent = "Ready to install";
    if (hint) hint.textContent = "Ready to install as a full-screen standalone app on your home screen.";
    btn?.classList.remove("hidden");
  });

  btn?.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    btn.classList.add("hidden");
    showToast(outcome === "accepted" ? "Installing Unbound Heat…" : "Install dismissed");
  });

  window.addEventListener("appinstalled", () => {
    if (badge) badge.textContent = "Installed";
    btn?.classList.add("hidden");
    showToast("Unbound Heat installed as app");
  });
}

// Build 37 subtle tick marks around the 270° thermostat dial bezel
function initDialTicks() {
  const g = $("dialTicks");
  const lines = [];
  for (let i = 0; i <= 36; i++) {
    const angle = 135 + (i / 36) * 270;
    const rad = (angle * Math.PI) / 180;
    const major = i % 6 === 0;
    const r1 = major ? 126 : 128;
    const r2 = 134;
    const x1 = (140 + r1 * Math.cos(rad)).toFixed(1);
    const y1 = (140 + r1 * Math.sin(rad)).toFixed(1);
    const x2 = (140 + r2 * Math.cos(rad)).toFixed(1);
    const y2 = (140 + r2 * Math.sin(rad)).toFixed(1);
    lines.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${major ? 'class="major"' : ""}/>`);
  }
  g.innerHTML = lines.join("");
}

function polarPoint(tempC, radius = 112) {
  const pct = Math.max(0, Math.min(1, (tempC - 5) / 25));
  const angleDeg = 135 + pct * 270;
  const rad = (angleDeg * Math.PI) / 180;
  return {
    pct,
    x: 140 + radius * Math.cos(rad),
    y: 140 + radius * Math.sin(rad),
  };
}

function getActiveRoom(s) {
  const rooms = s?.rooms || [];
  if (rooms.length === 0) {
    return {
      nodeId: s?.primaryNodeId || 1,
      name: s?.config?.flatProfile?.roomName || "Unbound Heat",
      offsetC: 0,
      thermostat: s?.thermostat || {},
      decision: s?.decision || {},
      boost: s?.boost || null,
      manualHold: s?.manualHold || null,
      openWindow: s?.openWindow || null,
    };
  }
  const match = rooms.find((r) => r.nodeId === selectedNodeId);
  if (match) return match;
  selectedNodeId = rooms[0].nodeId;
  return rooms[0];
}

function renderRoomTabs(s) {
  const rooms = s.rooms || [];
  const bar = $("roomTabs");
  if (!bar) return;
  if (rooms.length <= 1) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = rooms.map((r) => {
    const t = r.thermostat?.temperatureC != null ? `${r.thermostat.temperatureC.toFixed(1)}°` : "--°";
    return `<button class="room-pill ${r.nodeId === selectedNodeId ? "active" : ""}" data-room-id="${r.nodeId}">
      <span>${escapeHtml(r.name)}</span><small>${t}</small>
    </button>`;
  }).join("");

  bar.querySelectorAll("[data-room-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (targetDebounce) { clearTimeout(targetDebounce); targetDebounce = null; }
      selectedNodeId = Number(btn.dataset.roomId);
      pendingTarget = null;
      if (state) renderStatus(state);
      if (document.querySelector(".nav-btn[data-tab='history']")?.classList.contains("active")) {
        loadHistory();
      }
    });
  });
}

function renderRoomsEditor(s) {
  const rooms = s.rooms || [];
  const badge = $("roomsCountBadge");
  const container = $("roomsEditor");
  if (!container) return;
  if (badge) badge.textContent = `${rooms.length} paired`;

  if (rooms.length === 0) {
    container.innerHTML = `<div class="muted">No Matter thermostats paired yet. Use the form below to pair your first device.</div>`;
    return;
  }

  container.innerHTML = rooms.map((r) => {
    const t = r.thermostat?.temperatureC != null ? `${r.thermostat.temperatureC.toFixed(1)}°C` : "Offline";
    return `
      <div class="phone-edit-card" data-rnode="${r.nodeId}">
        <div class="phone-edit-top">
          <strong>Node ${r.nodeId} · ${escapeHtml(r.thermostat?.model || "Thermostat")} (${t})</strong>
          <div style="display:flex;gap:10px;align-items:center;">
            <button class="link-btn" data-save-room="${r.nodeId}">Save</button>
            <button class="link-btn" style="color:var(--red);" data-remove-room="${r.nodeId}" data-rname="${escapeHtml(r.name)}">Unpair</button>
          </div>
        </div>
        <div class="form-grid">
          <label>Room Name<input type="text" value="${escapeHtml(r.name)}" data-rfield="name" /></label>
          <label>Schedule Offset (°C)<input type="number" step="0.5" min="-5" max="5" value="${r.offsetC ?? 0}" data-rfield="offsetC" /></label>
        </div>
      </div>`;
  }).join("");

  container.querySelectorAll("[data-save-room]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nodeId = Number(btn.dataset.saveRoom);
      const card = btn.closest(".phone-edit-card");
      const name = card.querySelector('[data-rfield="name"]').value.trim();
      const offsetC = Number(card.querySelector('[data-rfield="offsetC"]').value);
      try {
        const res = await api("POST", `/api/rooms/${nodeId}`, { name, offsetC: Number.isFinite(offsetC) ? offsetC : 0 });
        renderStatus(res.status);
        showToast(`Saved ${res.room.name}`);
      } catch (e) { showToast(e.message); }
    });
  });

  container.querySelectorAll("[data-remove-room]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nodeId = Number(btn.dataset.removeRoom);
      const rname = btn.dataset.rname || `Node ${nodeId}`;
      if (!window.confirm(`Unpair "${rname}" (Node ${nodeId}) from Unbound Heat's local Matter fabric?`)) return;
      try {
        const res = await api("DELETE", `/api/matter/nodes/${nodeId}`, null, { "X-Confirm-Unpair": "true" }, 35000);
        if (selectedNodeId === nodeId) selectedNodeId = null;
        renderStatus(res.status);
        showToast(`Unpaired ${rname}`);
      } catch (e) { showToast(e.message); }
    });
  });
}

function renderWatchdogBanner(s) {
  const banner = $("watchdogBanner");
  const list = $("watchdogList");
  if (!banner || !list) return;
  const wd = s.watchdog;
  if (!wd?.hasActiveAlert) {
    banner.classList.add("hidden");
    return;
  }

  const items = [];
  for (const f of wd.boilerFaults || []) {
    items.push(
      `<div class="watchdog-item"><strong>Boiler Fault (${escapeHtml(f.roomName)}):</strong> Calling for heat for ${f.elapsedMinutes}m (${f.currentTempC?.toFixed(1) ?? "--"}°C toward ${f.targetC?.toFixed(1) ?? "--"}°C) with ${f.riseC >= 0 ? "+" : ""}${f.riseC.toFixed(2)}°C change. Check boiler pressure or pilot.</div>`
    );
  }
  for (const n of wd.offlineNodes || []) {
    items.push(
      `<div class="watchdog-item warn"><strong>Thermostat Offline (${escapeHtml(n.roomName)}):</strong> Unreachable over Matter/Thread for ${n.offlineMinutes}m.</div>`
    );
  }
  for (const b of wd.lowBatteryNodes || []) {
    items.push(
      `<div class="watchdog-item warn"><strong>Low Battery (${escapeHtml(b.roomName)}):</strong> Matter reports ${escapeHtml(b.batteryLevel)} battery level.</div>`
    );
  }

  list.innerHTML = items.join("");
  banner.classList.remove("hidden");
}

function renderAirHealth(air) {
  const badge = $("airRiskBadge");
  if (!badge) return;
  if (!air) {
    badge.textContent = "Waiting...";
    badge.className = "pill pill-away";
    return;
  }
  badge.textContent = air.riskLabel;
  badge.className = `pill ${air.riskLevel === "high" ? "pill-danger" : air.riskLevel === "moderate" ? "pill-warn" : "pill-home"}`;
  $("airDewPoint").textContent = `${air.dewPointC.toFixed(1)}°C`;
  $("airMargin").textContent = `Margin +${air.marginToDewC.toFixed(1)}°`;
  $("airWallTemp").textContent = `${air.estWallTempC.toFixed(1)}°C`;
  if ($("airWallSub")) {
    const lbl = air.wallLabel || "North / external";
    $("airWallSub").textContent = air.fRsi != null ? `${lbl} (fRsi ${air.fRsi})` : lbl;
  }
  $("airWallRh").textContent = `${air.wallRhPct}%`;
  $("airAdviceStrip").textContent = air.advice;
}

const UI_BOILER_PRESETS = {
  worcester_greenstar_4000_25: { minChKw: 3.0, maxChKw: 24.0, maxDhwKw: 25.0 },
  worcester_greenstar_4000_30: { minChKw: 3.0, maxChKw: 24.0, maxDhwKw: 30.0 },
  worcester_greenstar_8000_30: { minChKw: 3.0, maxChKw: 30.0, maxDhwKw: 30.0 },
  vaillant_ecotec_plus_26: { minChKw: 3.4, maxChKw: 20.0, maxDhwKw: 26.0 },
  viessmann_vitodens_100w_26: { minChKw: 3.2, maxChKw: 24.7, maxDhwKw: 26.0 },
  ideal_logic_max_c24: { minChKw: 4.8, maxChKw: 24.2, maxDhwKw: 24.2 },
  baxi_800_25: { minChKw: 4.8, maxChKw: 20.0, maxDhwKw: 25.0 },
};

function renderEnergyCard(energy, energy7d, rangeLabel = "24h", hddPerf = null) {
  if (!energy) return;
  const cur = energy.currency || "£";
  if ($("energyTariffBadge")) {
    $("energyTariffBadge").textContent = `${energy.unitRatePence}p/kWh · ${energy.tariffSource}`;
  }
  if ($("energyRangeLabel")) $("energyRangeLabel").textContent = `${rangeLabel} Space Heat`;
  if ($("kpiEstCost")) $("kpiEstCost").textContent = `${cur}${energy.estCost.toFixed(2)}`;
  const avgKwLabel = energy.regimes?.avgModulatedGasKw != null
    ? `~${energy.regimes.avgModulatedGasKw.toFixed(1)} kW mod`
    : `${energy.boilerOutputKw} kW`;
  if ($("kpiEstKwh")) $("kpiEstKwh").textContent = `${energy.estKwh.toFixed(1)} kWh (${avgKwLabel})`;
  if ($("kpiCondSaved")) $("kpiCondSaved").textContent = `${cur}${energy.condensingSavedGbp.toFixed(2)}`;
  if ($("kpiTotalSaved")) $("kpiTotalSaved").textContent = `${cur}${energy.totalSavedGbp.toFixed(2)}`;
  if ($("kpiAutoSaved")) {
    $("kpiAutoSaved").textContent = energy.automationSavedGbp > 0
      ? `incl. ${cur}${energy.automationSavedGbp.toFixed(2)} Auto`
      : "Condensing + Auto";
  }
  const regStrip = $("energyRegimeStrip");
  if (regStrip) {
    const reg = energy.regimes;
    const bs = energy.boilerSpecs;
    if (reg && bs) {
      const ctrlTag = bs.controlType === "modulating" ? "Modulating" : "Relay TPI";
      const nonHeatLbl = bs.hasGasHobOrOven ? "DHW/Hob" : "DHW";
      const totHouseStr = energy.estTotalHouseholdGasKwh != null
        ? ` · Est. incl. ${nonHeatLbl}: ${energy.estTotalHouseholdGasKwh.toFixed(1)} kWh (${cur}${(energy.estTotalHouseholdGasCostGbp || 0).toFixed(2)})`
        : "";
      regStrip.textContent =
        `${bs.label} (${bs.minChKw}–${bs.maxChKw} kW · ${ctrlTag}): Ramp ${reg.rampKwh.toFixed(1)} · Warm-up ${reg.heatupKwh.toFixed(1)} · Maint ${reg.maintenanceKwh.toFixed(1)} kWh (HTC ${reg.derivedHtcWPerK} W/K)${totHouseStr}`;
      regStrip.classList.remove("hidden");
    } else {
      regStrip.classList.add("hidden");
    }
  }
  if ($("energyWeekStrip") && energy7d) {
    const c7 = energy7d.currency || cur;
    const standStr = energy.standingChargeGbp != null
      ? ` · ${rangeLabel} standing ${cur}${energy.standingChargeGbp.toFixed(2)} (total ${cur}${energy.totalWithStandingGbp.toFixed(2)}, aux elec ~${cur}${(energy.auxElecCostGbp || 0).toFixed(2)})`
      : "";
    const hddStr = hddPerf?.available && hddPerf.kwhPerHdd != null
      ? ` · ${hddPerf.kwhPerHdd.toFixed(2)} kWh/HDD (${hddPerf.rating})`
      : "";
    $("energyWeekStrip").textContent =
      `7-day space heat est: ${c7}${energy7d.estCost.toFixed(2)} (${energy7d.estKwh.toFixed(1)} kWh) + ${c7}${(energy7d.standingChargeGbp || 0).toFixed(2)} standing · Saved ${c7}${energy7d.totalSavedGbp.toFixed(2)}${hddStr}${standStr}`;
  }
}

function renderSmartMeterCard(sm, rangeLabel = "24h") {
  const card = $("smartMeterCard");
  if (!card) return;
  const hasAnyPublished = Boolean(sm && sm.latestPublishedTs != null);
  const hasData = Boolean(sm && (sm.gas?.intervals > 0 || sm.electricity?.intervals > 0));
  if (!sm || (!sm.enabled && !hasData && !hasAnyPublished)) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");
  const cur = sm.currency || "£";
  const badge = $("smSyncBadge");
  if (badge) {
    if (sm.lastError) {
      badge.textContent = "SYNC ERROR";
      badge.className = "pill pill-danger";
    } else if (sm.awaitingDcc && hasAnyPublished) {
      badge.textContent = "AWAITING DCC";
      badge.className = "pill pill-warn";
    } else if (hasData) {
      badge.textContent = sm.lastSyncAt ? `SYNCED ${timeAgo(sm.lastSyncAt).toUpperCase()}` : "METERED";
      badge.className = "pill pill-home";
    } else {
      badge.textContent = sm.configured ? "WAITING DCC" : "SETUP";
      badge.className = "pill pill-away";
    }
  }

  if ($("smGasLabel")) $("smGasLabel").textContent = `${rangeLabel} Metered Gas`;
  if ($("smElecLabel")) $("smElecLabel").textContent = `${rangeLabel} Metered Elec`;

  if (sm.gas?.intervals > 0) {
    if ($("kpiSmGasCost")) $("kpiSmGasCost").textContent = `${cur}${sm.gas.unitCostGbp.toFixed(2)}`;
    const hrsTag = sm.gas.coveredHours != null ? `${sm.gas.coveredHours}h · ` : "";
    if ($("kpiSmGasKwh")) $("kpiSmGasKwh").textContent = `${hrsTag}${sm.gas.kwh.toFixed(1)} kWh (+${cur}${sm.gas.standingGbp.toFixed(2)} stand)`;
  } else {
    if ($("kpiSmGasCost")) $("kpiSmGasCost").textContent = sm.awaitingDcc && hasAnyPublished ? "Pending" : "--";
    if ($("kpiSmGasKwh")) $("kpiSmGasKwh").textContent = sm.awaitingDcc && hasAnyPublished ? "Awaiting DCC batch" : (sm.hasGasResource ? "0 intervals" : "No gas meter");
  }

  if (sm.electricity?.intervals > 0) {
    if ($("kpiSmElecCost")) $("kpiSmElecCost").textContent = `${cur}${sm.electricity.unitCostGbp.toFixed(2)}`;
    if ($("kpiSmElecKwh")) $("kpiSmElecKwh").textContent = `${sm.electricity.kwh.toFixed(1)} kWh (${sm.electricity.avgRatePence.toFixed(1)}p avg)`;
  } else {
    if ($("kpiSmElecCost")) $("kpiSmElecCost").textContent = sm.awaitingDcc && hasAnyPublished ? "Pending" : "--";
    if ($("kpiSmElecKwh")) $("kpiSmElecKwh").textContent = sm.awaitingDcc && hasAnyPublished ? "Awaiting DCC batch" : (sm.hasElecResource ? "0 intervals" : "No elec meter");
  }

  if ($("kpiSmHtc")) {
    $("kpiSmHtc").textContent = sm.htc?.htcWPerK != null ? `${sm.htc.htcWPerK} W/K` : "-- W/K";
  }
  if ($("kpiSmCalKw")) {
    $("kpiSmCalKw").textContent = sm.calibration?.calibratedKw != null
      ? `Boiler ~${sm.calibration.calibratedKw} kW (${sm.calibration.sampleIntervals} runs)`
      : `Need 3+ heating slots (${sm.calibration?.sampleIntervals || 0}/3)`;
  }

  const strip = $("smSummaryStrip");
  if (strip) {
    const wmText = sm.publishedEndMs
      ? `Data through ${new Date(sm.publishedEndMs).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}${sm.dccLagHours != null ? ` (DCC ~${Math.round(sm.dccLagHours)}h lag)` : ""}`
      : "";
    if (sm.lastError) {
      strip.textContent = `Sync notice: ${sm.lastError}`;
    } else if (sm.awaitingDcc && hasAnyPublished) {
      strip.textContent = `No published DCC readings in this window yet. ${wmText}.`;
    } else if (hasData) {
      const b = sm.electricity?.bands;
      const bandPart = b && (b.greenKwh > 0 || b.redKwh > 0)
        ? `Elec bands: Green ${b.greenKwh} · Amber ${b.amberKwh} · Red ${b.redKwh} kWh`
        : `${sm.gas.intervals} gas & ${sm.electricity.intervals} elec 30m slots`;
      const combined = (sm.gas.totalGbp + sm.electricity.totalGbp).toFixed(2);
      const disagg = sm.disaggregation;
      const nonHeatTag = disagg?.includesGasHob ? "DHW/Hob" : "DHW";
      const dhwPart = disagg && disagg.coveredSlots >= 4
        ? ` · Gas: ${disagg.spaceHeatingKwh.toFixed(1)} heat / ${disagg.dhwKwh.toFixed(1)} ${nonHeatTag} kWh (${disagg.dhwPct}%)`
        : "";
      strip.textContent = `${rangeLabel} inc. standing (${wmText}): ${cur}${combined} · ${bandPart}${dhwPart}`;
    } else {
      strip.textContent = "Waiting for half-hourly DCC readings from Hildebrand Bright.";
    }
  }

  // Visual Green / Amber / Red ToU Electricity Stacked Bar
  const touBox = $("touElecBox");
  const touBar = $("touStackBar");
  const touLegend = $("touStackLegend");
  const touMeta = $("touElecMeta");
  if (touBox && touBar && touLegend && touMeta) {
    const b = sm.electricity?.bands;
    const totalBand = b ? (Number(b.greenKwh || 0) + Number(b.amberKwh || 0) + Number(b.redKwh || 0)) : 0;
    if (b && totalBand > 0 && (b.greenKwh > 0 || b.redKwh > 0)) {
      touBox.classList.remove("hidden");
      const gPct = Math.round((b.greenKwh / totalBand) * 100);
      const rPct = Math.round((b.redKwh / totalBand) * 100);
      const aPct = Math.max(0, 100 - gPct - rPct);
      touMeta.textContent = `${totalBand.toFixed(1)} kWh (${sm.electricity.avgRatePence.toFixed(1)}p avg)`;
      const segs = [];
      if (b.greenKwh > 0) segs.push(`<div class="tou-seg green" style="width:${((b.greenKwh / totalBand) * 100).toFixed(1)}%" title="Off-Peak Green: ${b.greenKwh} kWh (${gPct}%)"></div>`);
      if (b.amberKwh > 0) segs.push(`<div class="tou-seg amber" style="width:${((b.amberKwh / totalBand) * 100).toFixed(1)}%" title="Standard Amber: ${b.amberKwh} kWh (${aPct}%)"></div>`);
      if (b.redKwh > 0) segs.push(`<div class="tou-seg red" style="width:${((b.redKwh / totalBand) * 100).toFixed(1)}%" title="Peak Red: ${b.redKwh} kWh (${rPct}%)"></div>`);
      touBar.innerHTML = segs.join("");
      touLegend.innerHTML = [
        `<span class="rec-leg-item"><i class="rec-swatch tou-green"></i>Green ${b.greenKwh} kWh (${gPct}%)</span>`,
        `<span class="rec-leg-item"><i class="rec-swatch tou-amber"></i>Amber ${b.amberKwh} kWh (${aPct}%)</span>`,
        `<span class="rec-leg-item"><i class="rec-swatch tou-red"></i>Red ${b.redKwh} kWh (${rPct}%)</span>`,
      ].join("");
    } else {
      touBox.classList.add("hidden");
    }
  }

  // Aligned Est vs Metered Reconciliation Bars
  const recBox = $("reconcileBox");
  const recBars = $("reconcileBars");
  const recMeta = $("reconcileMeta");
  const rec = sm.reconciliation;
  if (recBox && recBars && recMeta) {
    if (rec && Array.isArray(rec.buckets) && rec.buckets.length > 0) {
      recBox.classList.remove("hidden");
      if (rec.meteredSpaceGasKwh != null && rec.meteredDhwGasKwh != null) {
        const spSign = (rec.spaceDeltaKwh || 0) > 0 ? "+" : "";
        const spPct = rec.spaceDeltaPct != null ? ` (${spSign}${rec.spaceDeltaPct}%)` : "";
        const nonHeatTag = sm.disaggregation?.includesGasHob ? "DHW/Hob" : "DHW";
        recMeta.textContent =
          `${rec.alignedHours}h overlap · Space heat: ${rec.meteredSpaceGasKwh} act vs ${rec.estGasKwh} est kWh${spPct} · Total metered ${rec.meteredGasKwh} kWh (+${rec.meteredDhwGasKwh} ${nonHeatTag})`;
      } else {
        const sign = rec.deltaKwh > 0 ? "+" : "";
        const pct = rec.deltaPct != null ? ` (${sign}${rec.deltaPct}%)` : "";
        recMeta.textContent = `${rec.alignedHours}h overlap · Metered ${rec.meteredGasKwh} vs Est ${rec.estGasKwh} kWh${pct}`;
      }
      const maxVal = Math.max(0.5, ...rec.buckets.map((b) => Math.max(b.meteredKwh, b.estKwh)));
      recBars.innerHTML = rec.buckets.map((b) => `
        <div class="rec-row">
          <span>${escapeHtml(b.label)}</span>
          <div class="rec-track">
            <div class="rec-bar metered" style="width:${Math.max(2, (b.meteredKwh / maxVal) * 100).toFixed(1)}%" title="Metered ${b.meteredKwh} kWh"></div>
            <div class="rec-bar est" style="width:${Math.max(2, (b.estKwh / maxVal) * 100).toFixed(1)}%" title="Estimated ${b.estKwh} kWh"></div>
          </div>
          <span class="rec-vals"><span class="rec-val-act">${b.meteredKwh.toFixed(1)}</span> / ${b.estKwh.toFixed(1)}</span>
        </div>
      `).join("");
    } else {
      recBox.classList.add("hidden");
    }
  }

  const setStrip = $("smSettingsStatus");
  if (setStrip) {
    if (sm.lastError) {
      setStrip.textContent = `Last error: ${sm.lastError}`;
    } else if (sm.lastSyncAt) {
      setStrip.textContent = `Connected via Glowmarkt DCC · last synced ${timeAgo(sm.lastSyncAt)} (${sm.gas.intervals} gas / ${sm.electricity.intervals} elec published slots in view).`;
    } else if (sm.configured) {
      setStrip.textContent = "Credentials saved locally. Tap Save & Sync Smart Meters Now once Bright verification finishes.";
    }
  }
}

function renderAdaptivePhysics(thermal) {
  const badge = $("physicsConfBadge");
  const box = $("adaptivePhysicsBox");
  const meta = $("adaptivePhysicsMeta");
  const grid = $("adaptivePhysicsGrid");
  if (!thermal) return;
  const am = thermal.adaptiveModel || null;
  const conf = am?.confidence || "prior";

  if (badge) {
    const labelMap = { calibrated: "Calibrated", calibrating: "Calibrating", learning: "Learning", prior: "Prior" };
    badge.textContent = labelMap[conf] || "Prior";
    badge.className = `pill ${conf === "calibrated" ? "pill-home" : conf === "calibrating" ? "pill-warn" : "pill-away"}`;
  }
  if (!box || !grid) return;
  if (!am) {
    box.classList.add("hidden");
    return;
  }

  box.classList.remove("hidden");
  if (meta) {
    const parts = [];
    if (am.accuracyPct != null) parts.push(`${am.accuracyPct}% accuracy`);
    if (am.evaluatedSlots > 0) parts.push(`${am.evaluatedSlots} slots`);
    if (am.lastCalibratedAt) parts.push(`updated ${timeAgo(am.lastCalibratedAt)}`);
    else if (thermal.settledCooldownSamples > 0) parts.push(`${thermal.settledCooldownSamples} settled cooldowns`);
    meta.textContent = parts.length ? parts.join(" · ") : "Collecting telemetry";
  }

  const biasStr = am.biasPct != null ? `${am.biasPct > 0 ? "+" : ""}${am.biasPct}% bias` : "awaiting meter";
  const accVal = am.accuracyPct != null ? `${am.accuracyPct}%` : "Learning";
  const accSub = am.maeKwhPerSlot != null ? `MAE ${am.maeKwhPerSlot} kWh · ${biasStr}` : biasStr;

  const tauStr = thermal.tauEnvelopeHours != null ? `τ ${thermal.tauEnvelopeHours}h` : `C ${thermal.thermalCapKwhPerK} kWh/K`;
  const htcSrc = thermal.htcSource === "smart_meter_calibrated" ? "smart-meter calm" : thermal.htcSource === "rc_learned" ? "RC learned" : "prior";

  const coastVal = thermal.initialCoolRateCPerHr != null
    ? `-${thermal.initialCoolRateCPerHr}°/h`
    : `-${thermal.coolDownRateCPerHour}°/h`;
  const coastSub = thermal.envelopeCoolRateCPerHr != null
    ? `Air node · wall -${thermal.envelopeCoolRateCPerHr}°/h`
    : "Optimal Stop rate";

  const rampSub = `${am.rampLearned ? "Learned" : "Prior"} ramp · ${am.tpiLearned ? "learned" : "prior"} TPI`;
  const gainTag = Math.abs((am.residualGain ?? 1) - 1) >= 0.01 ? ` · gain ×${Number(am.residualGain).toFixed(2)}` : "";

  const windVal = Number(am.windSensitivity ?? 0.14).toFixed(3);
  const windSub = thermal.settledCooldownSamples > 0
    ? `${am.windLearned ? "MAP learned" : "Prior"} · ${Math.round((thermal.windConfidence || 0) * 100)}% conf (${thermal.cooldownEpisodes || 0} nights)`
    : "Prior wind sensitivity";

  const nonHeatSub = am.nonHeatingWeekdayKwhPerDay !== am.nonHeatingWeekendKwhPerDay
    ? `Wkdy ${am.nonHeatingWeekdayKwhPerDay} · Wknd ${am.nonHeatingWeekendKwhPerDay}`
    : `${am.nonHeatingLearned ? "Learned" : "Prior"} DHW / hob`;

  const chips = [
    { label: "Model Fidelity", val: accVal, sub: accSub, cls: am.accuracyPct >= 75 ? "accent-green" : "accent-amber" },
    { label: "Envelope Mass & HTC", val: `${thermal.derivedHtcWPerK} W/K`, sub: `${tauStr} · ${htcSrc}`, cls: "accent-blue" },
    { label: "2-Node Coast (Opt Stop)", val: coastVal, sub: coastSub, cls: "" },
    { label: "Cold Ramp & TPI Band", val: `${am.rampMultiplier}× · ${am.tpiBandwidthC}°C`, sub: `${rampSub}${gainTag}`, cls: "" },
    { label: "Wind Sensitivity", val: windVal, sub: windSub, cls: "" },
    { label: "Non-Heating Base", val: `${am.nonHeatingKwhPerDay} kWh/d`, sub: nonHeatSub, cls: "" },
  ];

  grid.innerHTML = chips.map((c) => `
    <div class="physics-chip">
      <div class="physics-chip-label">${escapeHtml(c.label)}</div>
      <div class="physics-chip-val ${escapeHtml(c.cls)}">${escapeHtml(c.val)}</div>
      <div class="physics-chip-sub">${escapeHtml(c.sub)}</div>
    </div>
  `).join("");
}

function updateFlowSimulator(thermal = state?.thermal) {
  const slider = $("flowSimSlider");
  if (!slider || !thermal) return;
  const simFlow = Number(slider.value || 58);
  const curFlow = Number(thermal.boilerFlowTempC || 58);
  if ($("flowSimVal")) $("flowSimVal").textContent = `${simFlow}°C`;
  if ($("flowSimCurrentBadge")) $("flowSimCurrentBadge").textContent = `Current: ${curFlow}°C`;

  const estRet = Math.round(simFlow - 14);
  const effFromRet = (r) => (r <= 35 ? 94 : r <= 42 ? 92 : r <= 45 ? 91 : r <= 50 ? 88 : r <= 54 ? 86 : 84);
  const simEff = effFromRet(estRet);
  const curEff = effFromRet(Math.round(curFlow - 14));
  const status = estRet <= 45 ? "Deep condensing" : estRet <= 53 ? "Condensing" : "Non-condensing";

  const en442 = (tf) => {
    const tr = Math.max(24, tf - 14);
    const df = Math.max(2, tf - 20);
    const dr = Math.max(1, tr - 20);
    return Math.abs(df - dr) < 0.2 ? (df + dr) / 2 : (df - dr) / Math.log(df / dr);
  };
  const ratio = Math.pow(Math.max(0.3, en442(simFlow) / en442(curFlow)), 1.3);
  const simRate = Number(((thermal.heatUpRateCPerHour || 1.8) * ratio).toFixed(2));
  const fuelDeltaPct = Number((((curEff / simEff) - 1) * 100).toFixed(1));
  const sign = fuelDeltaPct > 0 ? "+" : "";

  const wkCost = state?.energy7d?.estCost || 0;
  const monthlyDeltaGbp = wkCost > 0 ? Number((((wkCost * 4.33) * (curEff / simEff - 1))).toFixed(2)) : 0;
  const mSign = monthlyDeltaGbp > 0 ? "+" : "";
  const cur = state?.energy7d?.currency || "£";

  if ($("simReturnC")) $("simReturnC").textContent = `~${estRet}°C`;
  if ($("simCondenseStatus")) $("simCondenseStatus").textContent = status;
  if ($("simEffPct")) $("simEffPct").textContent = `${simEff}%`;
  if ($("simGasDelta")) $("simGasDelta").textContent = simFlow === curFlow ? "Current setting" : `${sign}${fuelDeltaPct}% gas`;
  if ($("simHeatRate")) $("simHeatRate").textContent = `+${simRate}°/h`;
  if ($("simMonthlyDelta")) $("simMonthlyDelta").textContent = wkCost > 0 ? `${mSign}${cur}${monthlyDeltaGbp.toFixed(2)}/mo` : "Est. / mo";
}

function renderGridAndMaintenance(s) {
  const g = s.grid;
  const badge = $("gridIndexBadge");
  if (badge) {
    if (g && g.currentGco2 != null) {
      const idx = String(g.index || "moderate");
      badge.textContent = idx.toUpperCase();
      badge.className = `pill ${idx.includes("low") ? "pill-home" : idx.includes("high") ? "pill-danger" : "pill-warn"}`;
      $("kpiGridGco2").textContent = `${g.currentGco2} g`;
      $("kpiGridRegion").textContent = `${g.regionName || "GB"} · gCO₂/kWh`;
    } else {
      badge.textContent = "LIVE";
      badge.className = "pill pill-away";
    }
  }
  const eb = s.electricityBand;
  const ebEl = $("elecBandStrip");
  if (ebEl) {
    if (eb?.enabled) {
      const bandCol = eb.band === "green" ? "var(--green)" : eb.band === "red" ? "var(--red)" : "var(--amber)";
      ebEl.style.borderLeft = `3px solid ${bandCol}`;
      ebEl.textContent = `${eb.tariffName}: ${eb.label} (${eb.ratePence.toFixed(2)}p/kWh) · Next: ${eb.nextLabel}`;
      ebEl.classList.remove("hidden");
    } else {
      ebEl.classList.add("hidden");
    }
  }
  const m = s.maintenance;
  if (m) {
    if ($("kpiMaintHours")) $("kpiMaintHours").textContent = `${m.totalHeatingHours.toFixed(1)}h`;
    if ($("kpiMaintBleed")) $("kpiMaintBleed").textContent = `Check @ ${m.bleedIntervalHours}h`;
    if ($("kpiServiceDays")) {
      $("kpiServiceDays").textContent = m.daysUntilService != null
        ? (m.daysUntilService < 0 ? `${Math.abs(m.daysUntilService)}d late` : `${m.daysUntilService}d`)
        : "--";
    }
    if ($("kpiServiceDate")) $("kpiServiceDate").textContent = m.nextServiceDate || "Not set";
    if ($("maintSummaryStrip")) $("maintSummaryStrip").textContent = m.summary;
    $("btnAckBleed")?.classList.toggle("hidden", !m.bleedCheckDue);
  }
}

function renderSuggestions(s) {
  const card = $("suggestionsCard");
  const list = $("suggestionsList");
  if (!card || !list) return;
  const items = s.suggestions || [];
  card.classList.toggle("hidden", items.length === 0);
  if (!items.length) return;

  list.innerHTML = items.map((sg) => `
    <div class="suggestion-item">
      <div>${escapeHtml(sg.reason)}</div>
      <div class="btn-row" style="margin-top:0;">
        <button class="btn-primary" data-apply-sug="${escapeHtml(sg.id)}">Apply (${sg.suggestedTargetC.toFixed(1)}°C)</button>
        <button class="btn-secondary" data-dismiss-sug="${escapeHtml(sg.id)}">Dismiss</button>
      </div>
    </div>
  `).join("");

  list.querySelectorAll("[data-apply-sug]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const res = await api("POST", "/api/suggestions/apply", { id: btn.dataset.applySug });
        editConfig = structuredClone(res.status.config);
        renderStatus(res.status);
        populateForms();
        showToast("Schedule updated from learned suggestion");
      } catch (e) { showToast(e.message); }
    });
  });

  list.querySelectorAll("[data-dismiss-sug]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const res = await api("POST", "/api/suggestions/dismiss", { id: btn.dataset.dismissSug });
        renderStatus(res.status);
        showToast("Suggestion dismissed");
      } catch (e) { showToast(e.message); }
    });
  });
}

// --- Render Live Status ---
function renderStatus(s) {
  state = s;
  const activeRoom = getActiveRoom(s);
  const th = activeRoom.thermostat || {};
  const dec = activeRoom.decision || {};
  const w = s.weather;
  const p = s.presence || {};
  const loc = s.config?.location || {};
  const fp = s.config?.flatProfile || {};

  // First-run pairing wizard & watchdog visibility
  $("setupWizardCard")?.classList.toggle("hidden", !s.needsSetup);
  renderWatchdogBanner(s);
  renderRoomTabs(s);

  // Header & Connection
  const isOnline = Boolean(serverReachable && th.connected && th.available);
  $("connDot").className = `status-dot ${isOnline ? "online" : "offline"}`;
  const offBanner = $("offlineBanner");
  if (offBanner) {
    if (!serverReachable) {
      offBanner.textContent = "Unbound Heat server unreachable. Retrying connection...";
      offBanner.classList.remove("hidden");
    } else if (!isOnline && !s.needsSetup) {
      offBanner.textContent = "Reconnecting to local Matter bridge...";
      offBanner.classList.remove("hidden");
    } else {
      offBanner.classList.add("hidden");
    }
  }

  // Summer Overheating / Night-Purge Advisor Banner
  const ohCard = $("overheatingBanner");
  if (ohCard) {
    const oh = s.overheatingAdvisor;
    if (oh?.active) {
      ohCard.classList.remove("hidden");
      if ($("overheatHeadline")) $("overheatHeadline").textContent = oh.headline || "Overheating Advisor";
      if ($("overheatAdvice")) $("overheatAdvice").textContent = oh.advice || "";
      if ($("overheatBadge")) {
        $("overheatBadge").textContent = oh.level === "night_purge" ? "VENTILATE" : oh.level === "pre_shade" ? "PRE-SHADE" : "PEAK HEAT";
        $("overheatBadge").className = `pill ${oh.level === "night_purge" ? "pill-away" : oh.level === "overheating" ? "pill-danger" : "pill-warn"}`;
      }
    } else {
      ohCard.classList.add("hidden");
    }
  }
  $("topbarTitle").textContent = activeRoom.name || fp.roomName || "Unbound Heat";
  const floorLabel = fp.floor ? `${fp.floor}F${fp.isTopFloor ? " Top" : ""} · ` : "";
  $("topbarSub").textContent = `${floorLabel}${loc.postcode || loc.city || "Local Matter"} · Unbound Heat`;

  const pBadge = $("presenceBadge");
  pBadge.textContent = p.isHome ? (p.forced ? "Home · Forced" : "Home") : (p.forced ? "Away · Forced" : "Away");
  pBadge.className = `pill ${p.isHome ? "pill-home" : "pill-away"}`;

  // Dial state & ambient theme
  const displayTarget = pendingTarget ?? th.targetC ?? 21.0;
  const indoor = th.temperatureC;
  const isOff = th.mode === "off";
  const isAway = dec.reasonCode === "away" || dec.reasonCode === "holiday";

  const dialCard = $("dialCard");
  dialCard.classList.remove("state-heating", "state-idle", "state-cool");
  if (isOff || isAway || activeRoom.openWindow) dialCard.classList.add("state-cool");
  else if (th.heatingInferred || activeRoom.boost) dialCard.classList.add("state-heating");
  else dialCard.classList.add("state-idle");

  $("modeBadge").textContent = (activeRoom.boost ? "BOOST" : activeRoom.openWindow ? "WINDOW PAUSE" : activeRoom.manualHold ? "MANUAL HOLD" : (s.config?.mode?.activeMode || "auto").toUpperCase());
  $("humidityChip").textContent = th.humidityPct != null ? `Humidity ${th.humidityPct.toFixed(0)}%` : "Humidity --%";

  $("dialState").textContent = isOff
    ? (activeRoom.openWindow ? "WINDOW PAUSE" : "HEATING OFF")
    : th.heatingInferred
      ? "HEATING"
      : "AT TARGET";
  $("indoorTemp").textContent = indoor != null ? indoor.toFixed(1) : "--.-";
  $("targetTemp").textContent = isOff ? "Off" : `${Number(displayTarget).toFixed(1)}°C`;

  const dialWrap = $("dialInteract");
  if (dialWrap) {
    dialWrap.setAttribute("aria-valuenow", String(Number(displayTarget).toFixed(1)));
    dialWrap.setAttribute("aria-valuetext", isOff ? "Off" : `${Number(displayTarget).toFixed(1)} degrees Celsius`);
  }

  // SVG Arc & Thumb
  const targetPt = polarPoint(displayTarget, 112);
  const arcLen = isOff ? 0 : targetPt.pct * 527.8;
  const prog = $("dialProgress");
  prog.setAttribute("stroke-dasharray", `${arcLen.toFixed(1)} 704`);
  prog.setAttribute("stroke", (isOff || isAway) ? "url(#arcCool)" : "url(#arcHeat)");

  const thumb = $("dialThumb");
  thumb.setAttribute("cx", targetPt.x.toFixed(1));
  thumb.setAttribute("cy", targetPt.y.toFixed(1));
  thumb.style.opacity = isOff ? "0.35" : "1";

  if (indoor != null) {
    const inPt = polarPoint(indoor, 112);
    $("dialCurrentDot").setAttribute("cx", inPt.x.toFixed(1));
    $("dialCurrentDot").setAttribute("cy", inPt.y.toFixed(1));
  }

  $("reasonText").textContent = dec.reasonText || "Active";
  const hasOverride = Boolean(activeRoom.boost || activeRoom.manualHold || activeRoom.openWindow);
  $("btnResume").classList.toggle("hidden", !hasOverride);

  // Efficiency & Comfort Hero Strip
  if (s.thermal) {
    $("heroEff").textContent = `${s.thermal.estimatedEfficiencyPct ?? "--"}%`;
    $("heroSavings").textContent = s.thermal.estimatedSavingsPct > 0
      ? `~${s.thermal.estimatedSavingsPct}% vs 70°C`
      : "Baseline 70°C";
    $("kpiHeatRate").textContent = `+${s.thermal.heatUpRateCPerHour}°/h`;
    $("kpiHeatN").textContent = `${s.thermal.heatupSamples} learned runs`;
    $("kpiCoolRate").textContent = `-${s.thermal.coolDownRateCPerHour}°/h`;
    $("kpiCoolN").textContent = `${s.thermal.cooldownSamples} learned runs`;
    const bs = s.thermal.boilerSpecs;
    const mod = th.modulation;
    const specPart = bs ? ` · ${bs.minChKw}–${bs.maxChKw} kW ${bs.controlType === "modulating" ? "Modulating" : "Relay TPI"}` : "";
    const modPart = mod && mod.regime !== "off"
      ? ` · Live: ${mod.regimeLabel} (~${mod.estimatedGasKw.toFixed(1)} kW gas)`
      : "";
    $("boilerStrip").textContent =
      `Boiler ${s.thermal.boilerFlowTempC}°C (return ~${s.thermal.estReturnC}°C · ${s.thermal.condensingStatus}${specPart})${modPart} · Suggested: ${s.thermal.recommendedFlowC}°C`;
    renderAdaptivePhysics(s.thermal);
  }
  if (s.summary24h) {
    $("heroComfort").textContent = s.summary24h.comfortScore != null ? `${s.summary24h.comfortScore}/100` : "--";
    const hm = s.energy24h?.effectiveBurnerMinutes ?? s.summary24h.heatingMinutes ?? 0;
    $("heroRuntime").textContent = hm >= 60 ? `${Math.floor(hm / 60)}h ${hm % 60}m` : `${hm}m`;
    if (s.summary24h.minIndoorC != null) {
      $("kpiRange").textContent = `${s.summary24h.minIndoorC.toFixed(1)}–${s.summary24h.maxIndoorC.toFixed(1)}°`;
      $("kpiAvg").textContent = `Avg ${s.summary24h.avgIndoorC.toFixed(1)}°`;
    }
    if (s.summary24h.avgHumidityPct != null && $("humToggleLabel")) {
      $("humToggleLabel").textContent = `Humidity ${Math.round(s.summary24h.avgHumidityPct)}%`;
    }
  }
  if (s.energy24h) {
    const cur = s.energy24h.currency || "£";
    if ($("heroCostSub")) {
      $("heroCostSub").textContent = `Est. ${cur}${s.energy24h.estCost.toFixed(2)} · ${s.energy24h.estKwh.toFixed(1)} kWh`;
    }
    if (historyRange === "24") {
      renderEnergyCard(s.energy24h, s.energy7d, "24h", s.hddPerformance);
      if (s.smartMeter24h) renderSmartMeterCard(s.smartMeter24h, "24h");
    }
  }
  if (s.smartMeter24h && historyRange === "24") {
    renderSmartMeterCard(s.smartMeter24h, "24h");
  }
  // Tariff Replay & Hydraulic Balance & Flow Simulator
  const trStrip = $("tariffReplayStrip");
  if (trStrip) {
    const tr = s.tariffReplay;
    const parts = [];
    if (tr?.electricity?.available) {
      parts.push(`Elec best: ${tr.electricity.bestOption}${tr.electricity.potentialAnnualSavingGbp > 0 ? ` (save ~£${tr.electricity.potentialAnnualSavingGbp}/yr)` : ""}`);
    }
    if (tr?.gas?.available) {
      const diff = tr.gas.diffGbp;
      parts.push(`Gas vs Price Cap: ${diff <= 0 ? `£${Math.abs(diff).toFixed(2)} below` : `£${diff.toFixed(2)} above`} (7d)`);
    }
    if (parts.length > 0) {
      trStrip.textContent = `Tariff replay: ${parts.join(" · ")}`;
      trStrip.classList.remove("hidden");
    } else {
      trStrip.classList.add("hidden");
    }
  }
  const hydStrip = $("hydraulicStrip");
  if (hydStrip) {
    const hb = s.hydraulicBalance;
    if (hb && hb.status !== "single_zone") {
      hydStrip.textContent = `Radiator balance: ${hb.summary}`;
      hydStrip.classList.remove("hidden");
    } else {
      hydStrip.classList.add("hidden");
    }
  }
  const simSlider = $("flowSimSlider");
  if (simSlider && document.activeElement !== simSlider && s.thermal?.boilerFlowTempC && !simSlider.dataset.touched) {
    simSlider.value = String(Math.round(s.thermal.boilerFlowTempC));
  }
  if (s.thermal) updateFlowSimulator(s.thermal);

  renderAirHealth(activeRoom.airHealth || s.airHealth);

  // Boost meta
  $("boostMeta").textContent = activeRoom.boost ? `Active: ${activeRoom.boost.label}` : "Timed warm-up";

  // Mode segmented + WFH + Holiday return box
  const activeMode = s.config?.mode?.activeMode || "auto";
  document.querySelectorAll("#modeSegmented button").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === activeMode);
  });
  $("wfhToggle").checked = Boolean(s.config?.mode?.wfhToday);
  const tomSel = $("tomorrowSelect");
  if (tomSel && document.activeElement !== tomSel) {
    tomSel.value = s.config?.mode?.tomorrowSchedule || "";
  }
  const holBox = $("holidayReturnBox");
  if (holBox) {
    holBox.classList.toggle("hidden", activeMode !== "holiday");
    const retIso = s.config?.mode?.holidayReturnAt;
    const inp = $("holidayReturnInput");
    if (inp && document.activeElement !== inp) {
      inp.value = toLocalDateTimeInputValue(retIso);
    }
  }

  // Pre-arrival warm-up status & quick button when Away
  const preStrip = $("preArrivalStrip");
  if (preStrip) {
    if (s.preArrival) {
      const rem = Math.max(1, Math.ceil((s.preArrival.expiresAt - Date.now()) / 60000));
      preStrip.textContent = `Pre-arrival warm-up active (${s.preArrival.person}) · expires in ${rem}m or when Wi-Fi joins`;
      preStrip.classList.remove("hidden");
    } else {
      preStrip.classList.add("hidden");
    }
  }
  $("btnHeadingHome")?.classList.toggle("hidden", Boolean(p.isHome || s.preArrival));

  renderGridAndMaintenance(s);
  renderSuggestions(s);

  // Discovered Matter sensors inventory for Follow-Me
  if ($("sensorsInventoryStrip")) {
    const sens = s.sensors || [];
    $("sensorsInventoryStrip").textContent = sens.length
      ? `Discovered sensors: ${sens.map((x) => `Node ${x.nodeId} ${x.name} (${x.temperatureC != null ? `${x.temperatureC.toFixed(1)}°C` : "offline"}${x.isPassiveSensor ? ", sensor" : ""})`).join(" · ")}`
      : "Discovered sensors: none paired yet";
  }

  // Weather & Forecast
  $("weatherCardTitle").textContent = `${loc.postcode || loc.city || "Local"} Weather · Thermal Model`;
  if (w?.current) {
    $("weatherCond").textContent = `${w.current.icon} ${w.current.condition}`;
    $("outTemp").textContent = `${w.current.tempC?.toFixed(1) ?? "--"}°C`;
    $("outFeels").textContent = `Feels ${w.current.apparentC?.toFixed(1) ?? "--"}°`;
    $("outWind").textContent = `${Math.round(w.current.windKmh || 0)} km/h ${w.current.windCompass}`;
    $("windLoss").textContent = `Loss ×${w.exposure?.windHeatLossMultiplier ?? 1}`;
    $("outSolar").textContent = `${Math.round(w.current.directWm2 || 0)} W/m²`;
    $("solarStatus").textContent = w.exposure?.solarGainActive ? "West gain active" : "No solar trim";

    if (Array.isArray(w.upcoming)) {
      $("forecastStrip").innerHTML = w.upcoming.slice(0, 12).map((u) => {
        const hh = (u.time || "").slice(11, 16);
        return `
          <div class="fc-item">
            <div class="fc-time">${escapeHtml(hh)}</div>
            <div class="fc-temp">${u.temp_c != null ? Math.round(u.temp_c) : "--"}°</div>
            <div class="fc-meta">${Math.round(u.wind_kmh || 0)} km/h</div>
            <div class="fc-meta">${Math.round(u.direct_radiation || 0)} W</div>
          </div>`;
      }).join("");
    }
  }

  const sched = dec.details?.sched;
  const preheat = dec.details?.preheatInfo;
  if (preheat) {
    const fcNote = preheat.weatherSource === "forecast" && preheat.forecastTempC != null
      ? ` · fcst ${preheat.forecastTempC.toFixed(1)}°C`
      : "";
    $("preheatStrip").textContent =
      `Next: ${preheat.nextLabel} (${preheat.nextTargetC}°C at ${preheat.nextStart}) · Adaptive pre-heat ~${preheat.requiredLeadMin}m early (${preheat.effectiveRateCPerHr}°C/h${fcNote})`;
  } else if (sched?.nextBlock) {
    $("preheatStrip").textContent =
      `Next: ${sched.nextBlock.label} (${sched.nextBlock.targetC}°C at ${sched.nextBlock.start}, in ${Math.floor(sched.minutesUntilNext / 60)}h ${sched.minutesUntilNext % 60}m)`;
  }

  // Presence list
  $("presenceList").innerHTML = (p.devices || []).map((d) => {
    const dotClass = (d.online || d.withinGrace) ? "online" : "offline";
    const statusLabel = d.online
      ? `Connected (${d.method || "Wi-Fi"})`
      : d.withinGrace
        ? `Grace period · seen ${timeAgo(d.lastSeenAt)}`
        : `Away · last seen ${timeAgo(d.lastSeenAt)}`;
    return `
      <div class="phone-row">
        <div class="phone-left">
          <span class="status-dot ${dotClass}"></span>
          <div>
            <div><strong>${escapeHtml(d.name)}</strong></div>
            <div class="phone-meta">${escapeHtml(statusLabel)}</div>
          </div>
        </div>
        <div class="phone-meta">${escapeHtml(d.lastIp || d.ip || d.mdnsMatch || "Unset")}</div>
      </div>`;
  }).join("");

  const forceVal = p.forced || "auto";
  document.querySelectorAll("#presenceSegmented button").forEach((b) => {
    b.classList.toggle("active", b.dataset.presence === forceVal);
  });

  // Non-clobbering config sync: never overwrite dirty Schedule or Settings sections
  const activeInput = document.activeElement;
  if (s.config) {
    lastServerConfig = structuredClone(s.config);
    const anyDirty = dirtySections.size > 0;
    const editingForm = Boolean(activeInput && activeInput.closest("#tab-schedule, #tab-settings"));
    if (!editConfig || (!anyDirty && !editingForm && JSON.stringify(editConfig) !== JSON.stringify(s.config))) {
      editConfig = structuredClone(s.config);
      populateForms();
    }
  }
  if (!activeInput?.closest("#roomsEditor")) {
    renderRoomsEditor(s);
  }
}

// --- Matter Pairing Wizard & Settings Pairing ---
async function handleMatterCommission(codeInputId, nameInputId, statusElId, btnElId) {
  const code = $(codeInputId)?.value.trim();
  const roomName = $(nameInputId)?.value.trim();
  const statusEl = $(statusElId);
  const btn = $(btnElId);
  if (!code) return showToast("Enter an 11/21-digit Matter pairing code or MT:... QR payload");

  btn.disabled = true;
  statusEl?.classList.remove("hidden");
  if (statusEl) statusEl.textContent = "Commissioning over local IPv6/Thread (takes ~20 to 40s)...";
  try {
    const res = await api("POST", "/api/matter/commission", { code, roomName }, {}, 100000);
    if ($(codeInputId)) $(codeInputId).value = "";
    if (res.node?.nodeId) selectedNodeId = res.node.nodeId;
    renderStatus(res.status);
    if (statusEl) statusEl.textContent = `Paired ${roomName || "thermostat"} successfully!`;
    showToast("Matter thermostat paired!");
  } catch (err) {
    if (statusEl) statusEl.textContent = `Pairing failed: ${err.message}`;
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

$("btnWizPair")?.addEventListener("click", () =>
  handleMatterCommission("wizMatterCode", "wizRoomName", "wizStatus", "btnWizPair")
);
$("btnPairDevice")?.addEventListener("click", () =>
  handleMatterCommission("addMatterCode", "addRoomName", "pairStatusMsg", "btnPairDevice")
);

// --- Interactive Rotary Dial & Step Buttons ---
function commitTargetDebounced(val) {
  const targetNodeId = selectedNodeId;
  pendingTarget = val;
  if (state) renderStatus(state);
  clearTimeout(targetDebounce);
  targetDebounce = setTimeout(async () => {
    const sendVal = pendingTarget;
    try {
      const updated = await api("POST", "/api/target", { targetC: sendVal, nodeId: targetNodeId });
      pendingTarget = null;
      renderStatus(updated);
      showToast(`Target set to ${sendVal.toFixed(1)}°C`);
    } catch (err) {
      pendingTarget = null;
      showToast(`Error: ${err.message}`);
    }
  }, 550);
}

function adjustTarget(delta) {
  if (!state) return;
  const activeRoom = getActiveRoom(state);
  const base = pendingTarget ?? activeRoom.thermostat?.targetC ?? 21.0;
  const next = Math.max(5, Math.min(30, Math.round((base + delta) * 2) / 2));
  commitTargetDebounced(next);
}

function updateDialFromPointer(evt) {
  const wrap = $("dialInteract");
  const rect = wrap.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = evt.clientX - cx;
  const dy = evt.clientY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist < 42) return; // Ignore center taps

  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  // Convert to offset from 135° start (clockwise 270° sweep)
  let rel = (deg - 135 + 360) % 360;
  if (rel > 270) {
    rel = rel > 315 ? 0 : 270;
  }
  const rawC = 5 + (rel / 270) * 25;
  const snapped = Math.max(5, Math.min(30, Math.round(rawC * 2) / 2));
  if (snapped !== pendingTarget) {
    pendingTarget = snapped;
    if (state) renderStatus(state);
  }
}

const dialEl = $("dialInteract");
dialEl.addEventListener("pointerdown", (e) => {
  dialPointerStart = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  draggingDial = false;
  dialEl.setPointerCapture(e.pointerId);
});
dialEl.addEventListener("pointermove", (e) => {
  if (!dialPointerStart) return;
  if (!draggingDial) {
    if (Math.hypot(e.clientX - dialPointerStart.x, e.clientY - dialPointerStart.y) < 6) return;
    draggingDial = true;
  }
  updateDialFromPointer(e);
});
dialEl.addEventListener("pointerup", () => {
  if (draggingDial && pendingTarget != null) {
    commitTargetDebounced(pendingTarget);
  }
  draggingDial = false;
  dialPointerStart = null;
});
dialEl.addEventListener("pointercancel", () => {
  draggingDial = false;
  dialPointerStart = null;
  pendingTarget = null;
  if (state) renderStatus(state);
});
dialEl.addEventListener("keydown", (e) => {
  if (e.key === "ArrowUp" || e.key === "ArrowRight") {
    e.preventDefault();
    adjustTarget(0.5);
  } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
    e.preventDefault();
    adjustTarget(-0.5);
  } else if (e.key === "PageUp") {
    e.preventDefault();
    adjustTarget(2.0);
  } else if (e.key === "PageDown") {
    e.preventDefault();
    adjustTarget(-2.0);
  } else if (e.key === "Home") {
    e.preventDefault();
    commitTargetDebounced(5.0);
  } else if (e.key === "End") {
    e.preventDefault();
    commitTargetDebounced(30.0);
  }
});

$("btnMinus").addEventListener("click", () => adjustTarget(-0.5));
$("btnPlus").addEventListener("click", () => adjustTarget(+0.5));
$("btnResume").addEventListener("click", async () => {
  try {
    renderStatus(await api("POST", "/api/resume", { nodeId: selectedNodeId }));
    showToast("Resumed automatic schedule");
  } catch (e) { showToast(e.message); }
});

document.querySelectorAll("[data-boost-min]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const payload = { minutes: Number(btn.dataset.boostMin), nodeId: selectedNodeId };
    if (btn.dataset.boostDelta) payload.deltaC = Number(btn.dataset.boostDelta);
    if (btn.dataset.boostTarget) payload.targetC = Number(btn.dataset.boostTarget);
    try {
      renderStatus(await api("POST", "/api/boost", payload));
      showToast(`Boost active for ${payload.minutes}m`);
    } catch (e) { showToast(e.message); }
  });
});

document.querySelectorAll("#modeSegmented button").forEach((btn) => {
  btn.addEventListener("click", async () => {
    try {
      renderStatus(await api("POST", "/api/mode", { mode: btn.dataset.mode }));
      showToast(`Mode: ${btn.dataset.mode.toUpperCase()}`);
    } catch (e) { showToast(e.message); }
  });
});

$("wfhToggle").addEventListener("change", async (e) => {
  try {
    renderStatus(await api("POST", "/api/wfh", { enabled: e.target.checked }));
    showToast(e.target.checked ? "WFH schedule active" : "Normal schedule active");
  } catch (err) { showToast(err.message); }
});

$("tomorrowSelect")?.addEventListener("change", async (e) => {
  const val = e.target.value || null;
  try {
    renderStatus(await api("POST", "/api/tomorrow", { schedule: val }));
    showToast(val ? `Tomorrow set to ${val.toUpperCase()} schedule` : "Tomorrow override cleared");
  } catch (err) { showToast(err.message); }
});

$("flowSimSlider")?.addEventListener("input", () => {
  $("flowSimSlider").dataset.touched = "1";
  updateFlowSimulator(state?.thermal);
});

document.querySelectorAll("#presenceSegmented button").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const val = btn.dataset.presence === "auto" ? null : btn.dataset.presence;
    try {
      renderStatus(await api("POST", "/api/presence/override", { forceState: val }));
      showToast(val ? `Presence forced: ${val}` : "Presence: Auto Wi-Fi");
    } catch (e) { showToast(e.message); }
  });
});

$("btnPollPresence").addEventListener("click", async () => {
  try {
    await api("POST", "/api/presence/poll");
    showToast("Wi-Fi presence scanned");
  } catch (e) { showToast(e.message); }
});

$("btnHeadingHome")?.addEventListener("click", async () => {
  try {
    const res = await api("POST", "/api/presence/arriving", { minutesAway: 20, person: "Dashboard" }, { "X-Dashboard-Request": "1" });
    renderStatus(res.status);
    showToast("Pre-arrival warm-up started");
  } catch (e) { showToast(e.message); }
});

$("btnSetHolidayReturn")?.addEventListener("click", async () => {
  const val = $("holidayReturnInput")?.value;
  if (!val) return showToast("Pick a return date and time first");
  try {
    const iso = new Date(val).toISOString();
    renderStatus(await api("POST", "/api/holiday", { returnAt: iso }));
    showToast("Holiday return pre-heating scheduled");
  } catch (e) { showToast(e.message); }
});

$("btnClearHolidayReturn")?.addEventListener("click", async () => {
  try {
    renderStatus(await api("POST", "/api/holiday", { returnAt: null }));
    showToast("Holiday return date cleared");
  } catch (e) { showToast(e.message); }
});

$("btnAckBleed")?.addEventListener("click", async () => {
  try {
    const res = await api("POST", "/api/maintenance/ack-bleed", {});
    renderStatus(res.status);
    showToast("Radiator & pressure check logged");
  } catch (e) { showToast(e.message); }
});

$("btnRecalibratePhysics")?.addEventListener("click", async () => {
  const btn = $("btnRecalibratePhysics");
  if (btn) btn.disabled = true;
  try {
    const res = await api("POST", "/api/physics/calibrate", {});
    if (res.status) renderStatus(res.status);
    if ($("tab-history")?.classList.contains("active")) loadHistory();
    const acc = res.diagnostics?.accuracyPct != null ? ` (${res.diagnostics.accuracyPct}% accuracy)` : "";
    showToast(res.changed ? `Physics model adapted${acc}` : `Physics model up to date${acc}`);
  } catch (e) {
    showToast(e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$("btnCopyWebhook")?.addEventListener("click", async () => {
  const url = $("arrivalWebhookUrl")?.value || "";
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    showToast("Webhook URL copied");
  } catch {
    $("arrivalWebhookUrl")?.select();
    showToast("Select and copy the URL");
  }
});

// --- Charts & Tooltips ---
async function loadHistory() {
  try {
    const qNode = selectedNodeId ? `&nodeId=${selectedNodeId}` : "";
    const today = getLocalTodayDateStr();
    let qRange;
    let lbl;
    if (historyRange === "today") {
      if (!selectedDayDate || selectedDayDate > today) selectedDayDate = today;
      syncDayNavBar();
      qRange = selectedDayDate === today ? "range=today" : `date=${encodeURIComponent(selectedDayDate)}`;
      lbl = formatDayCardLabel(selectedDayDate);
    } else {
      qRange = `hours=${Number(historyRange) || 24}`;
      lbl = historyRange === "168" ? "7d" : `${historyRange}h`;
    }
    lastHistoryNodeId = selectedNodeId;
    const data = await api("GET", `/api/history?${qRange}${qNode}`);
    lastReadings = data.readings || [];
    if (data.summary?.avgHumidityPct != null && $("humToggleLabel")) {
      $("humToggleLabel").textContent = `Humidity ${Math.round(data.summary.avgHumidityPct)}%`;
    } else if ($("humToggleLabel")) {
      $("humToggleLabel").textContent = "Humidity";
    }
    drawTempChart(lastReadings);
    if (data.energy) {
      renderEnergyCard(data.energy, state?.energy7d, lbl, state?.hddPerformance);
    }
    if (data.smartMeter) {
      renderSmartMeterCard(data.smartMeter, lbl);
    }
  } catch {}
}

async function loadActivity() {
  try {
    const { events } = await api("GET", "/api/activity?limit=40");
    $("activityFeed").innerHTML = (events || []).map((ev) => {
      const dt = new Date(ev.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return `
        <div class="act-item cat-${escapeHtml(ev.category)}">
          <div class="act-top"><span>${escapeHtml(ev.title)}</span><span class="act-time">${dt}</span></div>
          ${ev.detail ? `<div class="act-detail">${escapeHtml(ev.detail)}</div>` : ""}
        </div>`;
    }).join("") || `<div class="muted">No events logged yet.</div>`;
  } catch {}
}

function drawTempChart(readings, hoverIdx = -1) {
  const canvas = $("tempChart");
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(280, rect.width || 340);
  const h = 245;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const isLight = document.documentElement.dataset.theme === "light";
  const gridCol = isLight ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.06)";
  const labelCol = isLight ? "#5a677c" : "#8f9db5";
  const humAxisCol = isLight ? "#059669" : "#34d399";
  const targetCol = isLight ? "#334155" : "#e5e7eb";
  const crossCol = isLight ? "rgba(15,23,42,0.35)" : "rgba(255,255,255,0.35)";

  if (!readings || readings.length < 1) {
    ctx.fillStyle = labelCol;
    ctx.font = "13px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No telemetry recorded for this period", w / 2, h / 2);
    ctx.textAlign = "start";
    return;
  }

  const showIndoor = Boolean(chartSeries.indoor);
  const showTarget = Boolean(chartSeries.target);
  const showOutdoor = Boolean(chartSeries.outdoor);
  const showHumidity = Boolean(chartSeries.humidity);
  const showHeating = Boolean(chartSeries.heating);
  const hasAnyTemp = showIndoor || showTarget || showOutdoor;

  const pad = {
    top: 16,
    right: showHumidity ? 38 : 12,
    bottom: 26,
    left: hasAnyTemp ? 36 : 14,
  };
  const plotW = Math.max(100, w - pad.left - pad.right);
  const plotH = h - pad.top - pad.bottom;

  // Dynamic temperature Y-axis based only on currently visible temperature series
  const vals = [];
  for (const r of readings) {
    if (showIndoor && r.indoor_c != null) vals.push(r.indoor_c);
    if (showTarget && r.target_c != null) vals.push(r.target_c);
    if (showOutdoor && r.outdoor_c != null) vals.push(r.outdoor_c);
  }
  const minY = vals.length ? Math.floor(Math.min(...vals) - 1) : 10;
  const maxY = vals.length ? Math.ceil(Math.max(...vals) + 1) : 23;
  const spanY = Math.max(2, maxY - minY);

  // Right-hand Humidity Y-axis (auto-fitted cleanly around 20-80%, expanding if needed)
  const humVals = showHumidity ? readings.map((r) => r.humidity_pct).filter((v) => v != null) : [];
  const minHum = humVals.length ? Math.max(0, Math.min(20, Math.floor((Math.min(...humVals) - 5) / 10) * 10)) : 20;
  const maxHum = humVals.length ? Math.min(100, Math.max(80, Math.ceil((Math.max(...humVals) + 5) / 10) * 10)) : 80;
  const spanHum = Math.max(20, maxHum - minHum);

  const minT = readings[0].ts;
  const maxT = Math.max(readings[readings.length - 1].ts, minT + 60000);

  const xOf = (ts) => pad.left + ((ts - minT) / (maxT - minT)) * plotW;
  const yOf = (v) => pad.top + (1 - (v - minY) / spanY) * plotH;
  const yOfHum = (v) => pad.top + (1 - (v - minHum) / spanHum) * plotH;

  // Horizontal grid + Left (°C) and Right (%) axes
  ctx.strokeStyle = gridCol;
  ctx.font = "10.5px sans-serif";
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = pad.top + (1 - frac) * plotH;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    if (hasAnyTemp) {
      const tVal = minY + spanY * frac;
      ctx.fillStyle = labelCol;
      ctx.textAlign = "left";
      ctx.fillText(`${Math.round(tVal)}°`, 4, y + 3);
    }
    if (showHumidity) {
      const hVal = minHum + spanHum * frac;
      ctx.fillStyle = humAxisCol;
      ctx.textAlign = "right";
      ctx.fillText(`${Math.round(hVal)}%`, w - 4, y + 3);
    }
  }
  ctx.textAlign = "left";

  // Subtle ideal 40-60% humidity band when Humidity is shown without indoor fill
  if (showHumidity && !showIndoor) {
    const y60 = yOfHum(Math.min(maxHum, 60));
    const y40 = yOfHum(Math.max(minHum, 40));
    ctx.fillStyle = "rgba(52, 211, 153, 0.08)";
    ctx.fillRect(pad.left, y60, plotW, Math.max(0, y40 - y60));
  }

  // Heating active shading + bottom heat ribbon
  if (showHeating) {
    for (let i = 1; i < readings.length; i++) {
      if (readings[i].heating_inferred) {
        const x0 = xOf(readings[i - 1].ts);
        const x1 = xOf(readings[i].ts);
        const bw = Math.max(2, x1 - x0);
        ctx.fillStyle = "rgba(255, 107, 53, 0.12)";
        ctx.fillRect(x0, pad.top, bw, plotH);
        ctx.fillStyle = "rgba(255, 107, 53, 0.72)";
        ctx.fillRect(x0, pad.top + plotH - 3, bw, 3);
      }
    }
  }

  // Gradient area under indoor temp
  if (showIndoor) {
    const indoorPts = readings.filter((r) => r.indoor_c != null);
    if (indoorPts.length > 1) {
      const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
      grad.addColorStop(0, "rgba(255, 140, 66, 0.24)");
      grad.addColorStop(1, "rgba(255, 140, 66, 0.0)");
      ctx.beginPath();
      ctx.moveTo(xOf(indoorPts[0].ts), pad.top + plotH);
      for (const r of indoorPts) ctx.lineTo(xOf(r.ts), yOf(r.indoor_c));
      ctx.lineTo(xOf(indoorPts[indoorPts.length - 1].ts), pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }
  }

  const drawSeries = (key, yMapper, color, { dashed = false, lineWidth = 2.2 } = {}) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    if (dashed) ctx.setLineDash([4, 4]);
    ctx.beginPath();
    let started = false;
    for (const r of readings) {
      if (r[key] == null) continue;
      const x = xOf(r.ts);
      const y = yMapper(r[key]);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  };

  if (showOutdoor) drawSeries("outdoor_c", yOf, "#0ea5e9", { lineWidth: 2.1 });
  if (showHumidity) drawSeries("humidity_pct", yOfHum, humAxisCol, { lineWidth: 1.9 });
  if (showTarget) drawSeries("target_c", yOf, targetCol, { dashed: true, lineWidth: 1.5 });
  if (showIndoor) drawSeries("indoor_c", yOf, "#f97316", { lineWidth: 2.3 });

  // Crosshair on hover/touch
  if (hoverIdx >= 0 && readings[hoverIdx]) {
    const hr = readings[hoverIdx];
    const hx = xOf(hr.ts);
    ctx.strokeStyle = crossCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, pad.top);
    ctx.lineTo(hx, pad.top + plotH);
    ctx.stroke();

    const drawDot = (yVal, color) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(hx, yVal, 4, 0, Math.PI * 2);
      ctx.fill();
    };
    if (showIndoor && hr.indoor_c != null) drawDot(yOf(hr.indoor_c), "#f97316");
    if (showOutdoor && hr.outdoor_c != null) drawDot(yOf(hr.outdoor_c), "#0ea5e9");
    if (showHumidity && hr.humidity_pct != null) drawDot(yOfHum(hr.humidity_pct), humAxisCol);
  }

  const tLabels = [minT, (minT + maxT) / 2, maxT];
  ctx.fillStyle = labelCol;
  tLabels.forEach((ts, idx) => {
    const label = new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const x = idx === 0 ? pad.left : idx === 1 ? pad.left + plotW / 2 - 14 : w - pad.right - 30;
    ctx.fillText(label, x, h - 6);
  });
}

// Interactive tooltip on unified tempChart
const tempCanvas = $("tempChart");
function handleChartHover(clientX) {
  if (!lastReadings.length) return;
  const rect = tempCanvas.getBoundingClientRect();
  const leftPad = (chartSeries.indoor || chartSeries.target || chartSeries.outdoor) ? 36 : 14;
  const rightPad = chartSeries.humidity ? 38 : 12;
  const relX = Math.max(0, Math.min(1, (clientX - rect.left - leftPad) / Math.max(1, rect.width - leftPad - rightPad)));
  const idx = Math.min(lastReadings.length - 1, Math.round(relX * (lastReadings.length - 1)));
  const r = lastReadings[idx];
  drawTempChart(lastReadings, idx);
  const tip = $("chartTooltip");
  tip.classList.remove("hidden");
  const t = new Date(r.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const parts1 = [`<strong>${t}</strong>`];
  if (chartSeries.indoor) parts1.push(`In ${r.indoor_c?.toFixed(2) ?? "--"}°`);
  if (chartSeries.target) parts1.push(`Target ${r.target_c?.toFixed(1) ?? "--"}°`);
  const parts2 = [];
  if (chartSeries.outdoor) parts2.push(`Out ${r.outdoor_c?.toFixed(1) ?? "--"}°`);
  if (chartSeries.humidity) parts2.push(`Hum ${r.humidity_pct?.toFixed(0) ?? "--"}%`);
  if (chartSeries.heating && r.heating_inferred) parts2.push("Heating");
  tip.innerHTML = parts2.length ? `${parts1.join(" · ")}<br>${parts2.join(" · ")}` : parts1.join(" · ");
}
tempCanvas.addEventListener("pointermove", (e) => handleChartHover(e.clientX));
tempCanvas.addEventListener("pointerleave", () => {
  $("chartTooltip").classList.add("hidden");
  drawTempChart(lastReadings, -1);
});

document.querySelectorAll("#rangePills button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#rangePills button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    historyRange = btn.dataset.range || "today";
    if (historyRange === "today") {
      selectedDayDate = getLocalTodayDateStr();
    }
    syncDayNavBar();
    loadHistory();
  });
});
$("btnPrevDay")?.addEventListener("click", () => {
  selectedDayDate = shiftDateStr(selectedDayDate || getLocalTodayDateStr(), -1);
  syncDayNavBar();
  loadHistory();
});
$("btnNextDay")?.addEventListener("click", () => {
  const today = getLocalTodayDateStr();
  const next = shiftDateStr(selectedDayDate || today, 1);
  selectedDayDate = next > today ? today : next;
  syncDayNavBar();
  loadHistory();
});
$("dayNavLabel")?.addEventListener("click", () => {
  const today = getLocalTodayDateStr();
  if (selectedDayDate === today) return;
  selectedDayDate = today;
  syncDayNavBar();
  loadHistory();
});
$("btnRefreshActivity").addEventListener("click", loadActivity);
$("btnExportCsv")?.addEventListener("click", async () => {
  const qNode = selectedNodeId ? `?nodeId=${selectedNodeId}` : "";
  try {
    showToast("Preparing CSV telemetry...");
    const fname = await downloadFileFromApi(`/api/export/readings.csv${qNode}`, "unbound-heat-readings.csv");
    showToast(`Downloaded ${fname}`);
  } catch (err) {
    showToast(`CSV export failed: ${err.message}`);
  }
});

$("btnExportBackup")?.addEventListener("click", async () => {
  try {
    showToast("Preparing backup...");
    const fname = await downloadFileFromApi("/api/backup", "unbound-heat-backup.json");
    showToast(`Downloaded ${fname}`);
  } catch (err) {
    showToast(`Backup failed: ${err.message}`);
  }
});

$("btnExportEncryptedBackup")?.addEventListener("click", async () => {
  const passphrase = window.prompt("Enter a passphrase (minimum 8 characters) to encrypt this backup (includes secrets):");
  if (passphrase === null) return;
  if (passphrase.length < 8) return showToast("Passphrase must be at least 8 characters");
  try {
    showToast("Encrypting backup...");
    const fname = await downloadFileFromApi("/api/backup", "unbound-heat-backup-encrypted.json", {
      method: "POST",
      body: { includeSecrets: true, passphrase },
    });
    showToast(`Downloaded ${fname}`);
  } catch (err) {
    showToast(`Encrypted backup failed: ${err.message}`);
  }
});

$("btnExportDiagnostics")?.addEventListener("click", async () => {
  try {
    const fname = await downloadFileFromApi("/api/diagnostics", "unbound-heat-diagnostics.json");
    showToast(`Downloaded ${fname}`);
  } catch (err) {
    showToast(`Diagnostics failed: ${err.message}`);
  }
});

$("btnImportBackup")?.addEventListener("click", () => {
  $("importBackupFile")?.click();
});

$("importBackupFile")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  if (!window.confirm(`Restore backup "${file.name}"? This replaces current settings, readings, events, and learned thermal samples.`)) {
    return;
  }
  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    const headers = { "X-Confirm-Restore": "true" };
    if (payload?.format === "unbound-heat-encrypted-backup") {
      const passphrase = window.prompt("This backup is encrypted. Enter its passphrase:");
      if (!passphrase) return;
      headers["X-Backup-Passphrase"] = passphrase;
    }
    const res = await api("POST", "/api/backup/restore", payload, headers, 60000);
    editConfig = structuredClone(res.status.config);
    renderStatus(res.status);
    populateForms();
    showToast(`Restored ${res.restored.readings} readings & ${res.restored.thermalSamples} thermal runs`);
  } catch (err) {
    showToast(`Restore failed: ${err.message}`);
  }
});

// --- Schedule & 24h Timeline ---
function parseMin(hhmm) {
  const [h, m] = String(hhmm || "00:00").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function tempColor(c) {
  if (c >= 21) return "linear-gradient(135deg, #ff7a3d, #e8482e)";
  if (c >= 19) return "linear-gradient(135deg, #f59e0b, #d97706)";
  if (c >= 17) return "linear-gradient(135deg, #3b82f6, #2563eb)";
  return "linear-gradient(135deg, #1e3a5f, #172554)";
}

function renderScheduleTimeline() {
  const blocks = [...(editConfig?.schedules?.[activeSchedKey] || [])]
    .map((b) => ({ ...b, mins: parseMin(b.start) }))
    .sort((a, b) => a.mins - b.mins);
  if (!blocks.length) return;

  const segs = [];
  for (let i = 0; i < blocks.length; i++) {
    const start = blocks[i].mins;
    const end = i + 1 < blocks.length ? blocks[i + 1].mins : 1440;
    const widthPct = Math.max(0, ((end - start) / 1440) * 100);
    if (widthPct <= 0) continue;
    segs.push(`<div class="tl-seg" style="width:${widthPct.toFixed(2)}%;background:${tempColor(blocks[i].targetC)}" title="${escapeHtml(blocks[i].label)} ${blocks[i].targetC}°C">${widthPct > 11 ? `${blocks[i].targetC}°` : ""}</div>`);
  }
  const now = new Date();
  const nowPct = ((now.getHours() * 60 + now.getMinutes()) / 1440) * 100;
  $("timelineBar").innerHTML = segs.join("") + `<div class="tl-now" style="left:${nowPct.toFixed(2)}%"></div>`;
  $("schedActiveLabel").textContent = activeSchedKey.toUpperCase();
}

function populateForms() {
  if (!editConfig) return;
  $("cfgDayC").value = editConfig.temperatures.dayC;
  $("cfgAwayC").value = editConfig.temperatures.awayC;
  $("cfgEcoC").value = editConfig.temperatures.ecoC;
  $("cfgHolidayC").value = editConfig.temperatures.holidayC;

  $("cfgPresenceEnabled").checked = Boolean(editConfig.presence.enabled);
  $("cfgGraceMin").value = editConfig.presence.awayGraceMinutes;

  $("cfgCity").value = editConfig.location.city || "";
  $("cfgPostcode").value = editConfig.location.postcode || "";
  $("cfgLat").value = editConfig.location.latitude ?? "";
  $("cfgLon").value = editConfig.location.longitude ?? "";

  $("cfgWindowEnabled").checked = Boolean(editConfig.openWindow.enabled);
  $("cfgWinDrop").value = editConfig.openWindow.dropThresholdC;
  $("cfgWinLookback").value = editConfig.openWindow.windowMinutes;
  $("cfgWinPause").value = editConfig.openWindow.pauseMinutes;
  $("cfgManualHold").value = editConfig.mode.manualHoldMinutes;

  $("cfgWeatherComp").checked = Boolean(editConfig.flatProfile.weatherCompEnabled);
  $("cfgWestSolar").checked = Boolean(editConfig.flatProfile.westSolarGainEnabled);
  $("cfgAntiOvershoot").checked = editConfig.flatProfile.antiOvershootEnabled !== false;
  if ($("cfgOptimalStop")) $("cfgOptimalStop").checked = editConfig.flatProfile.optimalStopEnabled !== false;
  $("cfgGridOptEnabled").checked = Boolean(editConfig.gridOpt?.enabled);
  $("cfgAreaM2").value = editConfig.flatProfile.floorAreaM2 ?? 60;
  $("cfgBoilerFlow").value = editConfig.flatProfile.boilerFlowTempC ?? 58;
  if ($("cfgFloor")) $("cfgFloor").value = editConfig.flatProfile.floor ?? 1;
  if ($("cfgWallConstruction")) $("cfgWallConstruction").value = editConfig.flatProfile.wallConstruction || "insulated";
  if ($("cfgTopFloor")) $("cfgTopFloor").checked = Boolean(editConfig.flatProfile.isTopFloor);
  $("cfgMaxPreheat").value = editConfig.flatProfile.maxPreheatMinutes;
  $("cfgSolarTrim").value = editConfig.flatProfile.westSolarTrimC;

  const sc = editConfig.sensorControl || {};
  $("cfgSensorMode").value = sc.mode || "primary";
  $("cfgNightStart").value = sc.nightStart || "22:00";
  $("cfgNightEnd").value = sc.nightEnd || "07:00";
  $("cfgDaySensors").value = (sc.daySensorIds || []).join(", ");
  $("cfgNightSensors").value = (sc.nightSensorIds || []).join(", ");

  $("cfgArrivalSecret").value = "";
  $("cfgArrivalSecret").placeholder = editConfig.presence?.hasArrivalWebhookSecret
    ? "Saved locally (leave blank to keep)"
    : "shared-secret";
  $("cfgArrivalHold").value = editConfig.presence?.arrivalHoldMinutes ?? 45;
  if ($("arrivalWebhookUrl")) {
    $("arrivalWebhookUrl").value = apiUrl("/api/presence/arriving");
  }

  const wd = editConfig.watchdog || {};
  $("cfgWatchdogEnabled").checked = wd.enabled !== false;
  $("cfgWdHeatMin").value = wd.heatingCheckMinutes ?? 45;
  $("cfgWdOffMin").value = wd.offlineAlertMinutes ?? 15;

  const en = editConfig.energy || {};
  const bSpec = en.boiler || {};
  if ($("cfgBoilerPreset")) $("cfgBoilerPreset").value = bSpec.preset || "worcester_greenstar_4000_25";
  if ($("cfgBoilerControl")) $("cfgBoilerControl").value = bSpec.controlType || "relay_tpi";
  if ($("cfgBoilerMinKw")) $("cfgBoilerMinKw").value = bSpec.minChKw ?? 3.0;
  if ($("cfgBoilerMaxKw")) $("cfgBoilerMaxKw").value = bSpec.maxChKw ?? 24.0;
  if ($("cfgGasHob")) $("cfgGasHob").checked = Boolean(bSpec.hasGasHobOrOven);
  $("cfgTariffMode").value = en.tariffMode || "fixed";
  $("cfgUnitRate").value = en.unitRatePence ?? 6.24;
  $("cfgGasStanding").value = en.standingChargePence ?? 31.6;
  $("cfgBoilerKw").value = en.boilerOutputKw ?? 5.5;
  $("cfgOctopusRegion").value = en.octopusRegion || "C";

  const tou = en.tou || {};
  $("cfgTouEnabled").checked = Boolean(tou.enabled);
  $("cfgTouName").value = tou.name || "3-Band Time-of-Use";
  $("cfgTouStanding").value = tou.standingChargePence ?? 36.0;
  $("cfgTouGreenRate").value = tou.greenRatePence ?? 16.0;
  $("cfgTouAmberRate").value = tou.amberRatePence ?? 25.0;
  $("cfgTouRedRate").value = tou.redRatePence ?? 45.0;
  $("cfgTouGreenStart").value = tou.greenStart || "23:00";
  $("cfgTouGreenEnd").value = tou.greenEnd || "06:00";
  $("cfgTouRedStart").value = tou.redStart || "16:00";
  $("cfgTouRedEnd").value = tou.redEnd || "19:00";

  const mt = editConfig.maintenance || {};
  $("cfgLastServiceDate").value = mt.lastServiceDate || "";
  $("cfgBleedHours").value = mt.bleedCheckHours ?? 500;
  if ($("cfgValveExerciseEnabled")) $("cfgValveExerciseEnabled").checked = Boolean(mt.valveExerciseEnabled);

  const sm = editConfig.smartMeter || {};
  if ($("cfgSmEnabled")) $("cfgSmEnabled").checked = Boolean(sm.enabled);
  if ($("cfgSmUsername")) $("cfgSmUsername").value = sm.username || "";
  if ($("cfgSmPassword")) {
    $("cfgSmPassword").value = "";
    $("cfgSmPassword").placeholder = sm.hasPassword ? "Saved locally (leave blank to keep)" : "Enter Bright password";
  }
  if ($("cfgSmGasId")) $("cfgSmGasId").value = sm.gasResourceId || "";
  if ($("cfgSmElecId")) $("cfgSmElecId").value = sm.elecResourceId || "";
  if ($("cfgSmAutoCal")) $("cfgSmAutoCal").checked = sm.autoCalibrateBoilerKw !== false;

  const nf = editConfig.notifications || {};
  $("cfgNotifEnabled").checked = Boolean(nf.enabled);
  $("cfgNtfyEnabled").checked = Boolean(nf.ntfy?.enabled);
  $("cfgNtfyUrl").value = nf.ntfy?.topicUrl || "";
  $("cfgNtfyToken").value = "";
  $("cfgNtfyToken").placeholder = nf.ntfy?.hasToken ? "Saved locally (leave blank to keep)" : "tk_...";
  $("cfgTgEnabled").checked = Boolean(nf.telegram?.enabled);
  $("cfgTgToken").value = "";
  $("cfgTgToken").placeholder = nf.telegram?.hasBotToken ? "Saved locally (leave blank to keep)" : "123456:ABC...";
  $("cfgTgChat").value = nf.telegram?.chatId || "";
  $("cfgWhEnabled").checked = Boolean(nf.webhook?.enabled);
  $("cfgWhUrl").value = "";
  $("cfgWhUrl").placeholder = nf.webhook?.hasUrl ? "Saved locally (leave blank to keep)" : "https://discord.com/api/webhooks/...";
  $("cfgEvtBoiler").checked = nf.events?.boilerFault !== false;
  $("cfgEvtWindow").checked = nf.events?.openWindow !== false;
  $("cfgEvtMould").checked = nf.events?.condensationRisk !== false;
  $("cfgEvtOffline").checked = nf.events?.thermostatOffline !== false;
  $("cfgEvtPresence").checked = Boolean(nf.events?.awayHome);
  $("cfgEvtDigest").checked = nf.events?.weeklyDigest !== false;
  $("cfgEvtArrival").checked = nf.events?.arrival !== false;
  $("cfgEvtMaint").checked = nf.events?.maintenance !== false;

  renderScheduleEditor();
  renderPhonesEditor();
}

function renderScheduleEditor() {
  const blocks = editConfig.schedules[activeSchedKey] || [];
  renderScheduleTimeline();
  $("scheduleEditor").innerHTML = blocks.map((b, i) => `
    <div class="block-row" data-idx="${i}">
      <input type="time" value="${escapeHtml(b.start)}" data-field="start" />
      <input type="text" value="${escapeHtml(b.label)}" data-field="label" placeholder="Label" />
      <input type="number" step="0.5" min="8" max="26" value="${b.targetC}" data-field="targetC" />
      <button class="btn-icon" data-del-block="${i}" title="Remove">×</button>
    </div>
  `).join("");

  $("scheduleEditor").querySelectorAll("input").forEach((inp) => {
    inp.addEventListener("change", () => {
      const idx = Number(inp.closest(".block-row").dataset.idx);
      const field = inp.dataset.field;
      editConfig.schedules[activeSchedKey][idx][field] =
        field === "targetC" ? Number(inp.value) : inp.value;
      renderScheduleTimeline();
    });
  });

  $("scheduleEditor").querySelectorAll("[data-del-block]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.delBlock);
      if (editConfig.schedules[activeSchedKey].length <= 1) return;
      editConfig.schedules[activeSchedKey].splice(idx, 1);
      renderScheduleEditor();
    });
  });
}

document.querySelectorAll("#schedTypeTabs button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#schedTypeTabs button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeSchedKey = btn.dataset.sched;
    renderScheduleEditor();
  });
});

$("btnAddBlock").addEventListener("click", () => {
  editConfig.schedules[activeSchedKey].push({ start: "18:00", targetC: 21.0, label: "Evening" });
  renderScheduleEditor();
});

function numOr(id, fallback) {
  const raw = $(id)?.value;
  if (raw === "" || raw == null) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

$("btnSaveSchedule").addEventListener("click", async () => {
  editConfig.temperatures.dayC = numOr("cfgDayC", editConfig.temperatures.dayC);
  editConfig.temperatures.awayC = numOr("cfgAwayC", editConfig.temperatures.awayC);
  editConfig.temperatures.ecoC = numOr("cfgEcoC", editConfig.temperatures.ecoC);
  editConfig.temperatures.holidayC = numOr("cfgHolidayC", editConfig.temperatures.holidayC);
  try {
    const res = await api("PUT", "/api/config", {
      temperatures: editConfig.temperatures,
      schedules: editConfig.schedules,
    });
    editConfig = structuredClone(res.config);
    renderStatus(res.status);
    showToast("Schedules & presets saved");
  } catch (e) { showToast(e.message); }
});

function renderPhonesEditor() {
  const list = editConfig.presence.devices || [];
  $("phonesEditor").innerHTML = list.map((d, i) => `
    <div class="phone-edit-card" data-pidx="${i}">
      <div class="phone-edit-top">
        <input type="text" value="${escapeHtml(d.name)}" data-pfield="name" placeholder="Phone Name" />
        <label class="inline-switch"><input type="checkbox" ${d.enabled ? "checked" : ""} data-pfield="enabled" /><span>On</span></label>
        <button class="btn-icon" data-del-phone="${i}">×</button>
      </div>
      <div class="form-grid">
        <label>IP Address<input type="text" value="${escapeHtml(d.ip)}" data-pfield="ip" placeholder="192.168.x.x" /></label>
        <label>MAC Address<input type="text" value="${escapeHtml(d.mac)}" data-pfield="mac" placeholder="aa:bb:cc:dd:ee:ff" /></label>
      </div>
      <label>mDNS Name Match (optional)<input type="text" value="${escapeHtml(d.mdnsMatch)}" data-pfield="mdnsMatch" placeholder="e.g. Phone name" /></label>
    </div>
  `).join("");

  $("phonesEditor").querySelectorAll("input").forEach((inp) => {
    inp.addEventListener("change", () => {
      const idx = Number(inp.closest(".phone-edit-card").dataset.pidx);
      const f = inp.dataset.pfield;
      editConfig.presence.devices[idx][f] = inp.type === "checkbox" ? inp.checked : inp.value.trim();
    });
  });

  $("phonesEditor").querySelectorAll("[data-del-phone]").forEach((btn) => {
    btn.addEventListener("click", () => {
      editConfig.presence.devices.splice(Number(btn.dataset.delPhone), 1);
      renderPhonesEditor();
    });
  });
}

$("btnAddPhone").addEventListener("click", () => {
  editConfig.presence.devices.push({
    id: `phone-${Date.now()}`,
    name: "New Phone",
    ip: "",
    mac: "",
    mdnsMatch: "",
    enabled: true,
  });
  renderPhonesEditor();
});

$("btnLookupLoc").addEventListener("click", async () => {
  const q = $("cfgLocQuery").value.trim();
  if (!q) return showToast("Enter a postcode or city");
  try {
    const loc = await api("POST", "/api/location/lookup", { query: q });
    $("cfgCity").value = loc.city;
    $("cfgPostcode").value = loc.postcode;
    $("cfgLat").value = loc.latitude;
    $("cfgLon").value = loc.longitude;
    editConfig.location = { ...editConfig.location, ...loc };
    showToast(`Found ${loc.city} (${loc.postcode}). Tap Save All Settings`);
  } catch (e) {
    showToast(e.message);
  }
});

$("btnScanLan").addEventListener("click", async () => {
  const box = $("lanScanResults");
  box.classList.remove("hidden");
  box.innerHTML = `<div class="muted">Scanning Wi-Fi devices…</div>`;
  try {
    const { devices } = await api("POST", "/api/presence/scan");
    box.innerHTML = `<div class="muted">Tap a device to assign it to Phone 1 or Phone 2:</div>` +
      devices.map((d) => {
        const title = d.names?.length ? d.names.join(", ") : (d.ip || "Unknown");
        return `
          <div class="lan-item">
            <div>
              <div><strong>${escapeHtml(title)}</strong></div>
              <div class="phone-meta">${escapeHtml(d.ip || "-")} · ${escapeHtml(d.mac || d.state)}</div>
            </div>
            <div class="lan-btns">
              <button data-assign="0" data-ip="${escapeHtml(d.ip)}" data-mac="${escapeHtml(d.mac)}" data-name="${escapeHtml(d.names?.[0] || "")}">Phone 1</button>
              <button data-assign="1" data-ip="${escapeHtml(d.ip)}" data-mac="${escapeHtml(d.mac)}" data-name="${escapeHtml(d.names?.[0] || "")}">Phone 2</button>
            </div>
          </div>`;
      }).join("");

    box.querySelectorAll("[data-assign]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.assign);
        while (editConfig.presence.devices.length <= idx) {
          editConfig.presence.devices.push({ id: `phone-${idx + 1}`, name: `Phone ${idx + 1}`, ip: "", mac: "", mdnsMatch: "", enabled: true });
        }
        const dev = editConfig.presence.devices[idx];
        if (btn.dataset.ip) dev.ip = btn.dataset.ip;
        if (btn.dataset.mac) dev.mac = btn.dataset.mac;
        if (btn.dataset.name) dev.mdnsMatch = btn.dataset.name;
        renderPhonesEditor();
        showToast(`Assigned to ${dev.name}. Tap Save All Settings`);
      });
    });
  } catch (e) {
    box.innerHTML = `<div class="muted">Scan failed: ${escapeHtml(e.message)}</div>`;
  }
});

function parseIdList(str) {
  return String(str || "")
    .split(/[,\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function collectSettingsIntoEditConfig() {
  editConfig.presence.enabled = $("cfgPresenceEnabled").checked;
  editConfig.presence.awayGraceMinutes = numOr("cfgGraceMin", editConfig.presence.awayGraceMinutes);
  editConfig.presence.arrivalWebhookSecret = $("cfgArrivalSecret").value.trim();
  editConfig.presence.arrivalHoldMinutes = numOr("cfgArrivalHold", editConfig.presence.arrivalHoldMinutes ?? 45);
  editConfig.location.city = $("cfgCity").value.trim() || editConfig.location.city;
  editConfig.location.postcode = $("cfgPostcode").value.trim();
  editConfig.location.latitude = numOr("cfgLat", editConfig.location.latitude);
  editConfig.location.longitude = numOr("cfgLon", editConfig.location.longitude);
  editConfig.openWindow.enabled = $("cfgWindowEnabled").checked;
  editConfig.openWindow.dropThresholdC = numOr("cfgWinDrop", editConfig.openWindow.dropThresholdC);
  editConfig.openWindow.windowMinutes = numOr("cfgWinLookback", editConfig.openWindow.windowMinutes);
  editConfig.openWindow.pauseMinutes = numOr("cfgWinPause", editConfig.openWindow.pauseMinutes);
  editConfig.mode.manualHoldMinutes = numOr("cfgManualHold", editConfig.mode.manualHoldMinutes);
  editConfig.flatProfile.weatherCompEnabled = $("cfgWeatherComp").checked;
  editConfig.flatProfile.westSolarGainEnabled = $("cfgWestSolar").checked;
  editConfig.flatProfile.antiOvershootEnabled = $("cfgAntiOvershoot").checked;
  if ($("cfgOptimalStop")) editConfig.flatProfile.optimalStopEnabled = $("cfgOptimalStop").checked;
  editConfig.flatProfile.floorAreaM2 = numOr("cfgAreaM2", editConfig.flatProfile.floorAreaM2);
  editConfig.flatProfile.boilerFlowTempC = numOr("cfgBoilerFlow", editConfig.flatProfile.boilerFlowTempC);
  if ($("cfgFloor")) editConfig.flatProfile.floor = Math.round(numOr("cfgFloor", editConfig.flatProfile.floor ?? 1));
  if ($("cfgWallConstruction")) editConfig.flatProfile.wallConstruction = $("cfgWallConstruction").value || "insulated";
  if ($("cfgTopFloor")) editConfig.flatProfile.isTopFloor = Boolean($("cfgTopFloor").checked);
  editConfig.flatProfile.maxPreheatMinutes = numOr("cfgMaxPreheat", editConfig.flatProfile.maxPreheatMinutes);
  editConfig.flatProfile.westSolarTrimC = numOr("cfgSolarTrim", editConfig.flatProfile.westSolarTrimC);

  editConfig.sensorControl = {
    mode: $("cfgSensorMode").value || "primary",
    nightStart: $("cfgNightStart").value || "22:00",
    nightEnd: $("cfgNightEnd").value || "07:00",
    daySensorIds: parseIdList($("cfgDaySensors").value),
    nightSensorIds: parseIdList($("cfgNightSensors").value),
  };

  editConfig.gridOpt = {
    ...(editConfig.gridOpt || {}),
    enabled: $("cfgGridOptEnabled").checked,
  };

  editConfig.maintenance = {
    ...(editConfig.maintenance || {}),
    lastServiceDate: $("cfgLastServiceDate").value.trim(),
    bleedCheckHours: numOr("cfgBleedHours", editConfig.maintenance?.bleedCheckHours ?? 500),
    valveExerciseEnabled: Boolean($("cfgValveExerciseEnabled")?.checked),
  };

  editConfig.watchdog = {
    ...(editConfig.watchdog || {}),
    enabled: $("cfgWatchdogEnabled").checked,
    heatingCheckMinutes: numOr("cfgWdHeatMin", editConfig.watchdog?.heatingCheckMinutes ?? 45),
    offlineAlertMinutes: numOr("cfgWdOffMin", editConfig.watchdog?.offlineAlertMinutes ?? 15),
  };

  const validTariffs = ["fixed", "octopus", "octopus_agile", "octopus_cosy", "tou_static"];
  const selTariff = $("cfgTariffMode").value;
  const presetVal = $("cfgBoilerPreset")?.value || editConfig.energy?.boiler?.preset || "worcester_greenstar_4000_25";
  const presetDefaults = UI_BOILER_PRESETS[presetVal] || {};
  const minChKw = numOr("cfgBoilerMinKw", editConfig.energy?.boiler?.minChKw ?? presetDefaults.minChKw ?? 3.0);
  const maxChKw = Math.max(minChKw, numOr("cfgBoilerMaxKw", editConfig.energy?.boiler?.maxChKw ?? presetDefaults.maxChKw ?? 24.0));
  editConfig.energy = {
    ...(editConfig.energy || {}),
    tariffMode: validTariffs.includes(selTariff) ? selTariff : "fixed",
    unitRatePence: numOr("cfgUnitRate", editConfig.energy?.unitRatePence ?? 6.24),
    standingChargePence: numOr("cfgGasStanding", editConfig.energy?.standingChargePence ?? 31.6),
    boilerOutputKw: numOr("cfgBoilerKw", editConfig.energy?.boilerOutputKw ?? 5.5),
    octopusRegion: ($("cfgOctopusRegion").value.trim().toUpperCase() || "C"),
    boiler: {
      ...(editConfig.energy?.boiler || {}),
      preset: presetVal,
      controlType: $("cfgBoilerControl")?.value === "modulating" ? "modulating" : "relay_tpi",
      minChKw,
      maxChKw,
      maxDhwKw: presetDefaults.maxDhwKw ?? editConfig.energy?.boiler?.maxDhwKw ?? 25.0,
      hasGasHobOrOven: Boolean($("cfgGasHob")?.checked),
    },
    tou: {
      enabled: $("cfgTouEnabled").checked,
      name: $("cfgTouName").value.trim() || "3-Band Time-of-Use",
      standingChargePence: numOr("cfgTouStanding", editConfig.energy?.tou?.standingChargePence ?? 36.0),
      greenRatePence: numOr("cfgTouGreenRate", editConfig.energy?.tou?.greenRatePence ?? 16.0),
      amberRatePence: numOr("cfgTouAmberRate", editConfig.energy?.tou?.amberRatePence ?? 25.0),
      redRatePence: numOr("cfgTouRedRate", editConfig.energy?.tou?.redRatePence ?? 45.0),
      greenStart: $("cfgTouGreenStart").value || "23:00",
      greenEnd: $("cfgTouGreenEnd").value || "06:00",
      redStart: $("cfgTouRedStart").value || "16:00",
      redEnd: $("cfgTouRedEnd").value || "19:00",
    },
  };

  editConfig.smartMeter = {
    ...(editConfig.smartMeter || {}),
    enabled: Boolean($("cfgSmEnabled")?.checked),
    provider: "glowmarkt",
    username: $("cfgSmUsername")?.value.trim() || "",
    password: $("cfgSmPassword")?.value || "",
    gasResourceId: $("cfgSmGasId")?.value.trim() || "",
    elecResourceId: $("cfgSmElecId")?.value.trim() || "",
    autoCalibrateBoilerKw: Boolean($("cfgSmAutoCal")?.checked),
  };

  editConfig.notifications = {
    enabled: $("cfgNotifEnabled").checked,
    ntfy: {
      enabled: $("cfgNtfyEnabled").checked,
      topicUrl: $("cfgNtfyUrl").value.trim(),
      token: $("cfgNtfyToken").value.trim(),
    },
    telegram: {
      enabled: $("cfgTgEnabled").checked,
      botToken: $("cfgTgToken").value.trim(),
      chatId: $("cfgTgChat").value.trim(),
    },
    webhook: {
      enabled: $("cfgWhEnabled").checked,
      url: $("cfgWhUrl").value.trim(),
    },
    events: {
      boilerFault: $("cfgEvtBoiler").checked,
      openWindow: $("cfgEvtWindow").checked,
      condensationRisk: $("cfgEvtMould").checked,
      thermostatOffline: $("cfgEvtOffline").checked,
      awayHome: $("cfgEvtPresence").checked,
      weeklyDigest: $("cfgEvtDigest").checked,
      arrival: $("cfgEvtArrival").checked,
      maintenance: $("cfgEvtMaint").checked,
    },
  };
}

async function persistAllSettings({ silent = false } = {}) {
  collectSettingsIntoEditConfig();
  const res = await api("PUT", "/api/config", {
    location: editConfig.location,
    presence: editConfig.presence,
    openWindow: editConfig.openWindow,
    mode: editConfig.mode,
    flatProfile: editConfig.flatProfile,
    sensorControl: editConfig.sensorControl,
    gridOpt: editConfig.gridOpt,
    maintenance: editConfig.maintenance,
    watchdog: editConfig.watchdog,
    energy: editConfig.energy,
    smartMeter: editConfig.smartMeter,
    notifications: editConfig.notifications,
  });
  editConfig = structuredClone(res.config);
  lastServerConfig = structuredClone(res.config);
  clearDirtySections();
  renderStatus(res.status);
  if (!silent) showToast("All settings saved");
  return res;
}

$("btnSaveSettings").addEventListener("click", async () => {
  try {
    await persistAllSettings();
  } catch (e) { showToast(e.message); }
});

$("btnSaveSettingsSticky")?.addEventListener("click", async () => {
  try {
    await persistAllSettings();
  } catch (e) { showToast(e.message); }
});

$("btnDiscardSettings")?.addEventListener("click", () => {
  if (lastServerConfig) {
    editConfig = structuredClone(lastServerConfig);
    populateForms();
  }
  clearDirtySections();
  showToast("Discarded unsaved changes");
});

$("cfgBoilerPreset")?.addEventListener("change", (e) => {
  const p = UI_BOILER_PRESETS[e.target.value];
  if (p) {
    if ($("cfgBoilerMinKw")) $("cfgBoilerMinKw").value = p.minChKw;
    if ($("cfgBoilerMaxKw")) $("cfgBoilerMaxKw").value = p.maxChKw;
  }
  markSectionDirty("settings");
});

$("tab-settings")?.addEventListener("input", (e) => {
  if (e.target.closest?.("input, select, textarea")) markSectionDirty("settings");
});
$("tab-settings")?.addEventListener("change", (e) => {
  if (e.target.closest?.("input, select, textarea")) markSectionDirty("settings");
});
$("tab-schedule")?.addEventListener("input", (e) => {
  if (e.target.closest?.("input, select, textarea")) markSectionDirty("schedule");
});
$("tab-schedule")?.addEventListener("change", (e) => {
  if (e.target.closest?.("input, select, textarea")) markSectionDirty("schedule");
});

$("btnSyncSmCard")?.addEventListener("click", async () => {
  const btn = $("btnSyncSmCard");
  btn.disabled = true;
  btn.textContent = "Syncing...";
  try {
    const res = await api("POST", "/api/smart-meter/sync", {}, {}, 25000);
    if (res.status) renderStatus(res.status);
    await loadHistory();
    showToast(`Synced ${res.gasIntervals || 0} gas & ${res.elecIntervals || 0} elec intervals`);
  } catch (e) {
    showToast(e.message || "Smart meter sync failed");
  } finally {
    btn.disabled = false;
    btn.textContent = "Sync Now";
  }
});

$("btnSyncSmartMeter")?.addEventListener("click", async () => {
  const btn = $("btnSyncSmartMeter");
  btn.disabled = true;
  btn.textContent = "Syncing with Glowmarkt DCC...";
  try {
    if ($("cfgSmEnabled")) $("cfgSmEnabled").checked = true;
    await persistAllSettings({ silent: true });
    const res = await api("POST", "/api/smart-meter/sync", {}, {}, 25000);
    if (res.status) renderStatus(res.status);
    loadHistory();
    showToast(`Synced ${res.gasIntervals || 0} gas & ${res.elecIntervals || 0} elec intervals`);
  } catch (e) {
    showToast(e.message || "Smart meter sync failed");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save & Sync Smart Meters Now";
  }
});

$("btnTestNotif")?.addEventListener("click", async () => {
  const btn = $("btnTestNotif");
  btn.disabled = true;
  try {
    await persistAllSettings({ silent: true });
    const res = await api("POST", "/api/notifications/test", {});
    showToast(res.sent ? "Test alert delivered!" : "Alert failed: check channel credentials");
  } catch (e) {
    showToast(e.message);
  } finally {
    btn.disabled = false;
  }
});

// --- Tabs Navigation ---
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
    if (tab === "history") {
      if (lastHistoryNodeId !== selectedNodeId || lastReadings.length === 0) {
        loadHistory();
      }
      loadActivity();
    } else if (tab === "schedule") {
      renderScheduleTimeline();
    }
  });
});

// --- Live SSE Connection (battery-friendly background pause + mobile handoff recovery) ---
let activeEventSource = null;
let sseReconnectTimer = null;
let bgDisconnectTimer = null;
let lastServerMessageAt = 0;
let statusRefreshInFlight = false;

function disconnectSSE() {
  if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
  if (activeEventSource) { activeEventSource.close(); activeEventSource = null; }
}

function refreshStatusNow() {
  if (statusRefreshInFlight) return Promise.resolve(null);
  statusRefreshInFlight = true;
  return api("GET", "/api/status", undefined, {}, 8000)
    .then((s) => {
      serverReachable = true;
      sseRetryAttempt = 0;
      lastServerMessageAt = Date.now();
      renderStatus(s);
      return s;
    })
    .catch(() => {
      serverReachable = false;
      if (state) renderStatus(state);
      return null;
    })
    .finally(() => {
      statusRefreshInFlight = false;
    });
}

function connectSSE() {
  if (document.hidden || authBlocked) return;
  disconnectSSE();
  const es = new EventSource(apiUrl("/api/events"));
  activeEventSource = es;
  es.addEventListener("ping", () => {
    lastServerMessageAt = Date.now();
    serverReachable = true;
  });
  es.onmessage = (evt) => {
    try {
      serverReachable = true;
      sseRetryAttempt = 0;
      lastServerMessageAt = Date.now();
      renderStatus(JSON.parse(evt.data));
    } catch {}
  };
  es.onerror = () => {
    disconnectSSE();
    serverReachable = false;
    if (state) renderStatus(state);
    if (!document.hidden && !authBlocked) {
      const delay = Math.min(30000, 3000 * Math.pow(2, sseRetryAttempt));
      sseRetryAttempt = Math.min(sseRetryAttempt + 1, 5);
      sseReconnectTimer = setTimeout(() => {
        refreshStatusNow();
        connectSSE();
      }, delay);
    }
  };
}

function reconnectOnNetworkChange() {
  if (document.hidden) return;
  disconnectSSE();
  // Brief delay lets Tailscale / Android finish rebinding Wi-Fi <-> 5G sockets
  sseReconnectTimer = setTimeout(() => {
    refreshStatusNow();
    connectSSE();
  }, 800);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    bgDisconnectTimer = setTimeout(disconnectSSE, 15000);
  } else {
    if (bgDisconnectTimer) { clearTimeout(bgDisconnectTimer); bgDisconnectTimer = null; }
    refreshStatusNow();
    if (!activeEventSource || (Date.now() - lastServerMessageAt > 35000)) {
      connectSSE();
    }
  }
});

window.addEventListener("online", reconnectOnNetworkChange);
window.addEventListener("focus", () => {
  if (!document.hidden && (Date.now() - lastServerMessageAt > 15000)) {
    refreshStatusNow();
  }
});
if (navigator.connection?.addEventListener) {
  navigator.connection.addEventListener("change", reconnectOnNetworkChange);
}

// Watchdog: recovers half-open mobile TCP sockets after silent Wi-Fi -> 5G handoffs
setInterval(() => {
  if (document.hidden) return;
  const age = lastServerMessageAt ? Date.now() - lastServerMessageAt : Infinity;
  if (!state || age > 45000) {
    refreshStatusNow();
    if (!activeEventSource || age > 60000) {
      connectSSE();
    }
  }
}, 10000);

const HELP_TOPICS = {
  dial: {
    title: "Interactive Thermostat Dial",
    body: "Drag around the arc or tap - / + to set a temporary target temperature over local Matter-over-Thread. The small dot on the ring shows your current room temperature, while the glowing handle marks the active setpoint.",
    tip: "Manual changes (whether on this dial, the physical wall sensor, or the vendor app) hold for your configured Manual Hold duration instead of fighting your schedule. Tap Resume Auto anytime to return early.",
  },
  boilerEfficiency: {
    title: "Boiler Condensing Efficiency (Gross HHV)",
    body: "Modern condensing gas boilers only recover latent heat from flue water vapour when return water drops below roughly 54°C. Lowering your boiler central-heating flow dial from 70°C (non-condensing, ~84% gross efficiency) to 58°C (return ~44°C, ~91% gross efficiency) cuts space-heating gas use by roughly 6% to 9%.",
    tip: "Based on Nesta / University of Salford Energy House (2022) lab results and UK Gross Calorific Value (HHV) billing, matching your actual gas bill.",
  },
  comfortScore: {
    title: "24-Hour Comfort Score",
    body: "Scores how tightly your indoor temperature tracked your target (0 to 100) during occupied heating hours over the last 24 hours, with a gentle penalty only if average humidity drifts outside the healthy 35% to 65% band.",
    tip: "Energy-saving periods (Away, Holiday, Off, and deliberate evening setback cooldowns) are excluded so saving gas never penalises your score.",
  },
  heating24h: {
    title: "24h Boiler Runtime & Estimated Cost",
    body: "Estimates total boiler firing time over the past 24 hours from live Matter temperature and setpoint telemetry, then multiplies firing hours by your boiler's modulated output (kW) and unit tariff (p/kWh).",
    tip: "You can refine your boiler's modulated output (e.g. 4.5 to 6.5 kW for a flat) and switch between Fixed or live Octopus tariffs in Settings.",
  },
  quickBoost: {
    title: "Quick Boost",
    body: "Starts an immediate timed warm-up for the currently selected room without changing your underlying schedule. Boost timers are saved in SQLite so they survive service restarts.",
    tip: "Boost cancels automatically if everyone leaves home (Auto-Away) so you never heat an empty flat by mistake.",
  },
  operatingMode: {
    title: "Operating Modes & WFH Schedule",
    body: "Auto follows your 24-hour timetable with weather-aware pre-heating. Eco holds your reduced Eco temperature. Holiday holds frost-guard protection and can automatically pre-heat ahead of a chosen return date and time. Off pauses heating completely.",
    tip: "Toggling WFH Schedule switches to your Work-From-Home timetable for today only and automatically resets at midnight.",
  },
  weatherModel: {
    title: "Local Weather & Thermal Exposure Model",
    body: "Combines live Open-Meteo weather with your home's floor area, boiler flow temperature (BS EN 442 radiator physics), and exposed external walls to predict how early morning pre-heating should start.",
    tip: "Wind Loss accounts for windward infiltration on exposed upper floors; West Solar trims heating by 0.5°C on bright clear afternoons to avoid solar overshoot.",
  },
  airHealth: {
    title: "Air Health, Dew Point & Condensation Risk",
    body: "Calculates indoor dew point (Alduchov & Eskridge 1996) and estimates the interior temperature of your coldest external wall corner using BS EN ISO 13788 / BRE IP 1/06 surface temperature factors (fRsi) adapted to your Wall Construction (0.72/0.78 insulated, 0.66/0.71 solid brick, 0.62/0.66 uninsulated concrete).",
    tip: "Sustained relative humidity of 80% or more on a cold external wall encourages mould growth. Bare concrete corners run 2–3°C colder than insulated walls in winter — select Uninsulated Solid Concrete in Settings if your flat has bare concrete walls.",
  },
  presence: {
    title: "Local Wi-Fi Presence & Pre-Arrival",
    body: "Detects whether household phones are on your local Wi-Fi using three layers (UDP wake nudges, ICMP ping, ARP neighbour table, and mDNS) with zero GPS apps or cloud location sharing. When all phones leave for longer than the grace period, the home drops to Away temperature.",
    tip: "Use Heading Home (or the Pre-Arrival GPS Webhook in Settings) to start warming your home during your commute before your phone rejoins Wi-Fi.",
  },
  tempChart: {
    title: "Climate & Boiler Activity Chart",
    body: "A dual-axis chart plotting Indoor temperature (amber), Target setpoint (dashed), Outdoor temperature (blue), relative Humidity (green, right axis %), and inferred Boiler firing bands (shaded orange ribbon) across 6 hours, 24 hours, or 7 days.",
    tip: "Tap any pill above the chart (Indoor, Target, Outdoor, Humidity, Heating) to show or hide that series. Hiding Outdoor zooms the temperature axis right onto indoor stability; touch or hover the chart to inspect exact readings.",
  },
  energyCost: {
    title: "Estimated Gas Cost & Savings",
    body: "Calculates estimated energy used (kWh) and spend (£) for the chosen window, alongside estimated savings from condensing boiler operation (compared with an 84% HHV 70°C baseline) plus avoided fuel during Auto-Away and Open-Window pauses.",
    tip: "Supports Fixed p/kWh rates as well as live UK Octopus Tracker (Gas), Octopus Agile, and Octopus Cosy tariffs.",
  },
  learnedPhysics: {
    title: "Adaptive 2-Node Thermal Physics Engine",
    body: "Continuously learns your exact home and boiler physics from live Matter telemetry, Open-Meteo weather, and UK DCC gas smart-meter feedback. Overnight cooldowns are separated into a fast room-air node (used for Optimal Stop) and slow structural mass (τ in hours) with Huber-regularized Bayesian wind regression. Half-hourly gas readings recursively adapt your calm HTC, warm-up output, cold-start loop ramp, TPI proportional band, and weekday/weekend DHW + hob baseline using outlier-resistant damped updates.",
    tip: "Heat-up samples stay filtered within ±5°C of your boiler flow temp, and 1-hour energy-balance windows cancel TPI cycling and SMETS2 half-hour boundary jitter. Tap Recalibrate anytime to run a fresh pass immediately.",
  },
  gridCare: {
    title: "UK Grid Carbon Intensity & Boiler Care",
    body: "Displays live postcode-level electricity grid carbon intensity (gCO₂/kWh) from the UK National Grid ESO API, plus your annual Gas Safe boiler service countdown and cumulative heating hours toward your next pressure and radiator-bleed check.",
    tip: "If you use a heat pump or dynamic electricity tariff, enable Grid Carbon / Agile Thermal Shifting in Settings to pre-warm during clean or cheap windows.",
  },
  activityLog: {
    title: "Decision & Activity Log",
    body: "A chronological local audit trail of every automatic schedule change, Matter write, presence transition, open-window pause, boost, watchdog alert, and push notification.",
    tip: "Everything is stored locally in SQLite with unlimited retention.",
  },
  suggestions: {
    title: "Smart Schedule Suggestions",
    body: "Analyses the last 21 days of your manual adjustments and boosts in SQLite. When you repeatedly nudge heating to a different temperature around the same weekday or weekend time, Unbound Heat suggests updating that block.",
    tip: "Unlike cloud thermostats that silently rewrite your schedule, nothing changes unless you tap Apply.",
  },
  presets: {
    title: "Temperature Presets",
    body: "Defines your core mode targets: Day / Return (fallback and Holiday return target), Away (nobody on Wi-Fi), Eco (reduced comfort), and Holiday (frost-guard while travelling). Daytime and Night setback targets are configured directly in the 24-hour schedule blocks below.",
    tip: "Tap Save Schedules below after editing any preset.",
  },
  schedule24h: {
    title: "24-Hour Visual Schedule",
    body: "Configure separate timetables for Weekdays, Weekends, and Work-From-Home days. The colour bar visualises warmer and cooler blocks across 24 hours, with the white line showing the current time.",
    tip: "Blocks wrap cleanly past midnight automatically, and adaptive pre-heating warms ahead of warmer blocks so the room is ready on time.",
  },
  roomsMatter: {
    title: "Rooms, Matter Pairing & Follow-Me Sensors",
    body: "Pair additional Matter-over-Thread thermostats, smart radiator valves (TRVs), or passive Matter temperature sensors directly from your browser. Each room supports a custom name and schedule offset (-5°C to +5°C).",
    tip: "Follow-Me Sensor Steering lets passive room sensors (such as a Bedroom sensor at night) steer your single master boiler thermostat accurately within a ±3°C safety limit.",
  },
  presencePhones: {
    title: "Wi-Fi Presence & Pre-Arrival GPS Webhook",
    body: "Assign household phones using Scan Wi-Fi Devices (reserving their DHCP IPs in your router makes detection rock-solid). The Away Grace Period avoids false Away triggers if a phone briefly drops Wi-Fi.",
    tip: "Use the Pre-Arrival Webhook URL with iOS Shortcuts, Android Tasker, or OwnTracks to trigger commute warm-up before you reach Wi-Fi range. Protect it with an optional Webhook Secret.",
  },
  location: {
    title: "Location & Weather Station",
    body: "Sets your postcode or city for hourly Open-Meteo local forecasts (temperature, wind speed/direction, direct solar radiation) and UK National Grid ESO regional carbon intensity.",
    tip: "Enter any UK postcode or global city and tap Lookup to populate coordinates automatically.",
  },
  openWindow: {
    title: "Open Window Detection & Manual Hold",
    body: "Monitors high-resolution (0.01°C) temperature drops per room. If temperature falls sharply within the lookback window while it is colder outside, heating pauses automatically and resumes early once the room stabilises and warms back up.",
    tip: "Manual Hold sets how long a physical wall-sensor or dashboard adjustment stays active before returning to automatic schedule control.",
  },
  thermalBoiler: {
    title: "Thermal Profile, Wall Construction, Coast-In & Grid Shifting",
    body: "Configures your home's floor area, wall construction (Insulated / Modern Cavity, Solid Brick, or Uninsulated Solid Concrete — feeding thermal capacitance C_th, HTC/wind priors, and cold-corner fRsi condensation physics), boiler central-heating flow temperature, adaptive pre-heating cap, West-wall solar anti-overshoot, Thermal-Inertia Coast-In, and optional Grid Carbon / Agile thermal shifting.",
    tip: "Keep Boiler Flow Temp matched to the actual central-heating dial on your boiler for accurate condensing efficiency and pre-heat timing.",
  },
  tariffWatchdog: {
    title: "Boiler Specs, Modulation, Gas Tariff & Watchdog",
    body: "Select your condensing boiler preset (e.g. Worcester Bosch Greenstar 4000 3.0–24 kW), thermostat wiring (230V Relay TPI vs Digital Modulating OpenTherm/EMS), and whether a gas hob/oven shares your smart meter. Unbound Heat models 3 boiler regimes (cold-start ramp, modulated warm-up, and steady-state TPI maintenance) instead of a flat kW assumption.",
    tip: "The Boiler Fault Watchdog alerts you if a room calls for heat for 45+ minutes with less than 0.15°C rise, catching low boiler pressure or lockouts.",
  },
  notifications: {
    title: "Zero-Dependency Push Notifications",
    body: "Send instant alerts directly from your local host via ntfy.sh (free iOS/Android app), Telegram Bot, or Discord / generic JSON webhooks with built-in cooldown deduplication so you are never spammed.",
    tip: "Configure at least one channel, choose your alert categories (including Sunday evening Weekly Digests), and tap Send Test Alert to verify delivery immediately.",
  },
  backupMigration: {
    title: "Data Backup & Server Migration",
    body: "Exports a single JSON file containing all settings, schedules, learned heat-up/cool-down/overshoot samples, and your entire unlimited telemetry and event history. Importing it on a new Raspberry Pi or Proxmox server restores everything immediately so the thermal learner does not start from scratch.",
    tip: "To avoid re-pairing your Matter thermostat on a new host, stop the old server and copy the matter-data/ folder alongside your backup (or re-pair once via the setup wizard and import your JSON backup).",
  },
  smartMeter: {
    title: "UK Smart Meter Telemetry (DCC / Bright)",
    body: "Displays real half-hourly metered gas and electricity kWh pulled from the UK national DCC network via Hildebrand Bright. Electricity kWh are automatically priced by your 3-band Green / Amber / Red Time-of-Use tariff when enabled, while metered gas kWh are compared against boiler firing minutes to calibrate your true modulated boiler kW and empirical flat Heat Transfer Coefficient (HTC in W/K).",
    tip: "DCC half-hourly readings typically arrive with a 30 to 60 minute delay and are stored permanently in your local SQLite database.",
  },
  smartMeterSettings: {
    title: "Connecting Hildebrand Bright (UK Smart Meters)",
    body: "Works with any UK SMETS2 or SMETS1 smart meter supplier (EDF, British Gas, E.ON, Octopus, etc.) with zero extra hardware. Sign up in the free Bright mobile app, verify your meters via the GUID printed on your in-home display, then enter your Bright email and password here.",
    tip: "Your Bright password is stored strictly in your local SQLite database (never exposed in API status or Git) and Gas / Electricity resource IDs are discovered automatically on first sync.",
  },
  flowSim: {
    title: "Boiler Flow Temperature Simulator",
    body: "Drag the slider between 45°C and 75°C to compare estimated return temperature, condensing efficiency, heat-up speed (BS EN 442), and projected monthly gas difference versus your current boiler setting.",
    tip: "Most UK combi boilers achieve deep condensing below ~58°C flow (~44°C return). If you lower the flow temp on your boiler, update the setting here too so thermal learning tracks the new flow regime.",
  },
  tomorrowOverride: {
    title: "Tomorrow Schedule Override",
    body: "Queue a one-day schedule swap for tomorrow (for example, WFH on a Friday or Weekend on a bank holiday Monday). It applies automatically at midnight and clears after tomorrow ends.",
    tip: "Does not change today's active schedule or your permanent Weekday / Weekend / WFH templates.",
  },
};

let lastFocusedEl = null;

function trapModalFocus(modal, e) {
  if (e.key !== "Tab" || !modal || modal.classList.contains("hidden")) return;
  const focusables = [...modal.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')];
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function openHelpModal(topicKey) {
  const info = HELP_TOPICS[topicKey];
  const modal = $("helpModal");
  if (!info || !modal) return;
  lastFocusedEl = document.activeElement;
  $("helpModalTitle").textContent = info.title;
  $("helpModalBody").textContent = info.body;
  const tipEl = $("helpModalTip");
  if (info.tip) {
    tipEl.textContent = info.tip;
    tipEl.classList.remove("hidden");
  } else {
    tipEl.classList.add("hidden");
  }
  modal.classList.remove("hidden");
  setTimeout(() => $("btnCloseHelp")?.focus(), 20);
}

function closeHelpModal() {
  $("helpModal")?.classList.add("hidden");
  if (lastFocusedEl && typeof lastFocusedEl.focus === "function") {
    lastFocusedEl.focus();
    lastFocusedEl = null;
  }
}

function openWhyModal() {
  const modal = $("whyModal");
  const list = $("whyStepsList");
  if (!modal || !list || !state) return;
  lastFocusedEl = document.activeElement;
  const activeRoom = getActiveRoom(state);
  const steps = activeRoom.decision?.details?.explainSteps || [];
  if (steps.length === 0) {
    list.innerHTML = `<div class="muted">${escapeHtml(activeRoom.decision?.reasonText || "No decision breakdown available yet.")}</div>`;
  } else {
    list.innerHTML = steps.map((st) => `
      <div class="why-step ${st.active ? "active" : ""}">
        <div class="why-step-top">
          <span>${escapeHtml(st.step)}</span>
          <span class="muted">${escapeHtml(st.impact)}</span>
        </div>
        <div class="why-step-detail">${escapeHtml(st.detail)}</div>
      </div>
    `).join("");
  }
  modal.classList.remove("hidden");
  setTimeout(() => $("btnCloseWhy")?.focus(), 20);
}

function closeWhyModal() {
  $("whyModal")?.classList.add("hidden");
  if (lastFocusedEl && typeof lastFocusedEl.focus === "function") {
    lastFocusedEl.focus();
    lastFocusedEl = null;
  }
}

function initHelpSystem() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".help-btn[data-help]");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openHelpModal(btn.dataset.help);
  });
  $("helpBackdrop")?.addEventListener("click", closeHelpModal);
  $("btnCloseHelp")?.addEventListener("click", closeHelpModal);
  $("btnGotItHelp")?.addEventListener("click", closeHelpModal);
  $("btnWhyHeating")?.addEventListener("click", openWhyModal);
  $("whyBackdrop")?.addEventListener("click", closeWhyModal);
  $("btnCloseWhy")?.addEventListener("click", closeWhyModal);
  $("btnGotItWhy")?.addEventListener("click", closeWhyModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("helpModal")?.classList.contains("hidden")) closeHelpModal();
      if (!$("whyModal")?.classList.contains("hidden")) closeWhyModal();
    } else if (e.key === "Tab") {
      trapModalFocus($("helpModal"), e);
      trapModalFocus($("whyModal"), e);
      trapModalFocus($("authModal"), e);
    }
  });
}

function initAuthModal() {
  $("authForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = $("authTokenInput")?.value.trim() || "";
    const btn = $("authSubmitBtn");
    const errEl = $("authError");
    if (!token) return;
    if (btn) btn.disabled = true;
    try {
      await api("POST", "/api/auth/login", { token });
      authBlocked = false;
      if ($("authTokenInput")) $("authTokenInput").value = "";
      closeAuthModal();
      const s = await refreshStatusNow();
      if (s) connectSSE();
      showToast("Unlocked");
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message || "Invalid access token";
        errEl.classList.remove("hidden");
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

initTheme();
initChartSeriesToggles();
syncDayNavBar();
initHelpSystem();
initAuthModal();
initPwaInstall();
initDialTicks();
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
refreshStatusNow().then((s) => {
  if (!s) return;
  // Support Android PWA app-icon shortcut (?action=boost) with explicit confirmation
  const params = new URLSearchParams(window.location.search);
  if (params.get("action") === "boost") {
    history.replaceState({}, "", window.location.pathname || "./");
    if (window.confirm("Start a quick +1°C Boost for 30 minutes?")) {
      api("POST", "/api/boost", { deltaC: 1, minutes: 30 })
        .then((u) => { renderStatus(u); showToast("Boost +1°C (30m) started"); })
        .catch(() => {});
    }
  }
});
connectSSE();
