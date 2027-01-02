import { safeGetStorage, safeSetStorage, safeGetJsonStorage } from "./js/storage.mjs";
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
} from "./js/time.mjs";
import { tempColor, buildTimelineSegments } from "./js/timeline.mjs";
import { polarPoint, pointerToDialTemp, stepDialTemp, createDialRequestGuard } from "./js/dial.mjs";
import { findNearestReadingIndex, renderTempChartCanvas, computeChartTooltipSide } from "./js/chart.mjs";
import {
  resolveLocale,
  formatCurrency,
  formatMinorRate,
  formatTemp,
  formatDeltaTemp,
  formatTempRange,
} from "./js/units.mjs";
import {
  trapFocusInModal,
  openModalElement,
  closeModalElement,
  getTopModal,
  openConfirmModal,
  openPassphraseModal,
} from "./js/modal.mjs";
import {
  renderPredictiveTimelineCanvas,
  summarizePredictiveTimeline,
  findPredictiveHoverPoint,
  formatPredictiveTooltip,
} from "./js/predictive-timeline.mjs";
import {
  buildRoomCardsModel,
  renderRoomGridHtml,
  renderFddDisaggHtml,
  renderOptimalAdvisorHtml,
} from "./js/room-grid.mjs";
import {
  resolveUiExperienceState,
  persistUiMode,
  persistKioskMode,
  isNightDimHour,
  applyExperienceClasses,
  resolveInsightsGroup,
  persistInsightsGroup,
} from "./js/kiosk.mjs";
import {
  isBarcodeDetectorSupported,
  startMatterQrScanner,
} from "./js/qr-scanner.mjs";
import {
  buildBackupExportRequest,
  classifyBackupUpload,
} from "./js/backup-io.mjs";
import {
  extractEverydaySummary,
  extractLabPanelsViewModel,
  buildAdaptiveBoostPresets,
  buildDialMicroSignals,
  buildAppVersionDisplay,
  saveCachedStatusSnapshot,
  loadCachedStatusSnapshot,
  formatDriverLabel,
  buildConnectionBannerState,
} from "./js/status-adapter.mjs";
import {
  BOILER_CHART_PAD,
  PRESSURE_CHART_PAD,
  DAILY_ENERGY_PAD,
  DIURNAL_PAD,
  SCORECARD_PAD,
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
} from "./js/analytics-charts.mjs";
import { bindRovingKeyNavigation, syncRovingTabindex } from "./js/roving-a11y.mjs";
import {
  GUIDE_CATEGORIES,
  GUIDE_CHAPTERS,
  PRIORITY_LADDER,
  QUICK_SCENARIOS,
  PLAIN_GLOSSARY,
  getGuideArticleById,
  getGuideArticleForHelpTopic,
  getAdjacentGuideArticles,
  searchGuideArticles,
} from "./js/user-guide.mjs";

const CLIENT_PWA_CACHE = "unbound-heat-v68";

function getAppLocale(cfgOrStatus = state) {
  return resolveLocale(cfgOrStatus?.config || cfgOrStatus);
}

function getRoomStepC(room) {
  const s = Number(room?.thermostat?.setpointStepC);
  return Number.isFinite(s) && s > 0 ? s : 0.5;
}

let lastBoilerTelemetry = [];
let lastBoilerPeriodStats = null;
let lastRoomSeries = [];
let showRoomCompare = false;
let lastAnalyticsData = null;
let lastAnalyticsKey = null;
let lastAnalyticsFetchedAt = 0;
let analyticsFetchSeq = 0;
let dailyEnergyMetric = "cost";
let dailyEnergyDays = 14;

let state = null;
let activeSwCacheName = null;
let swUpdateReady = false;
let swUpdateCheckRequested = false;
let lastVersionStatusMeta = { serverVersion: null, serverPwaCache: null, fromOfflineCache: false };
let lastServerConfig = null;
let editConfig = null;
const dirtySections = new Set();
let selectedNodeId = null;
let lastHistoryNodeId = null;
let lastHistoryFetchedAt = 0;
let historyFetchSeq = 0;
let activeSchedKey = "weekday";
let historyRange = "today";
let selectedDayDate = null;
let lastReadings = [];

let pendingTarget = null;
let targetDebounce = null;
let draggingDial = false;
let dialPointerStart = null;
const dialReqGuard = createDialRequestGuard();
let serverReachable = true;
let offlineSnapshotAgeLabel = null;
let sseRetryAttempt = 0;
let authBlocked = false;
let serverAuthRequired = null;
let flowSimDebounce = null;
let whatIfInitialized = false;
let activeModeDurationChoice = null;
let lastRenderedFddHtml = "";
let lastRenderedAdvisorHtml = "";
let lastRenderedSuggestionsHtml = "";

// Explicit clear-secret flags (so blank input keeps secret unless user clicks Clear)
const clearSecretFlags = {
  arrivalSecret: false,
  smPassword: false,
  ntfyTopicUrl: false,
  ntfyToken: false,
  tgToken: false,
  whUrl: false,
  mqttPassword: false,
  boilerToken: false,
  octopusApiKey: false,
  haToken: false,
};

const $ = (id) => document.getElementById(id);

function getHomeTz() {
  return state?.config?.location?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/London";
}

function getLocalTodayDateStr() {
  return getHomeTodayDateStr(getHomeTz());
}

function apiUrl(p) {
  return normalizeApiUrl(p, window.location.href);
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function syncDayNavBar() {
  const show = historyRange === "today";
  const today = getLocalTodayDateStr();
  if (!selectedDayDate || selectedDayDate > today) selectedDayDate = today;
  const label = formatDayNavLabel(selectedDayDate, today);
  const atToday = selectedDayDate >= today;

  $("dayNavBar")?.classList.toggle("hidden", !show);
  $("energyDayNavBar")?.classList.toggle("hidden", !show);
  $("boilerDayNavBar")?.classList.toggle("hidden", !show);

  document.querySelectorAll("#rangePills button, #energyRangePills button, #boilerRangePills button").forEach((b) => {
    const on = (b.dataset.range || "today") === historyRange;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });

  if (!show) return;
  if ($("dayNavLabel")) $("dayNavLabel").textContent = label;
  if ($("btnNextDay")) $("btnNextDay").disabled = atToday;
  if ($("energyDayNavLabel")) $("energyDayNavLabel").textContent = label;
  if ($("btnEnergyNextDay")) $("btnEnergyNextDay").disabled = atToday;
  if ($("boilerDayNavLabel")) $("boilerDayNavLabel").textContent = label;
  if ($("btnBoilerNextDay")) $("btnBoilerNextDay").disabled = atToday;
  for (const inpId of ["energyDateInput", "boilerDateInput"]) {
    const dateInp = $(inpId);
    if (dateInp) {
      dateInp.max = today;
      if (dateInp.value !== selectedDayDate) dateInp.value = selectedDayDate;
    }
  }
}

function updateStickySaveBar() {
  const bar = $("stickySaveBar");
  if (!bar) return;
  const hasDirty = dirtySections.size > 0;
  bar.classList.toggle("hidden", !hasDirty);
  document.body.classList.toggle("has-sticky-save", hasDirty);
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
  for (const k of Object.keys(clearSecretFlags)) clearSecretFlags[k] = false;
  updateStickySaveBar();
}

function showToast(msg) {
  const t = $("toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.add("hidden"), 2600);
}

function openAuthModal(errMsg = "") {
  const modal = $("authModal");
  if (!modal) return;
  const errEl = $("authError");
  if (errEl) {
    errEl.textContent = errMsg;
    errEl.classList.toggle("hidden", !errMsg);
  }
  if (modal.classList.contains("hidden")) {
    openModalElement(modal, $("authTokenInput"));
  } else {
    setTimeout(() => $("authTokenInput")?.focus(), 40);
  }
}

function closeAuthModal() {
  const modal = $("authModal");
  if (modal && !modal.classList.contains("hidden")) {
    closeModalElement(modal);
  }
  const errEl = $("authError");
  if (errEl) errEl.classList.add("hidden");
}

function handleAuthRequired() {
  authBlocked = true;
  disconnectSSE();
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
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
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
      if (serverAuthRequired !== false) {
        handleAuthRequired();
      }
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
      if (serverAuthRequired !== false) {
        handleAuthRequired();
      }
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

const SERIES_STORAGE_KEY = "unbound-heat-chart-series";
const DEFAULT_CHART_SERIES = { indoor: true, target: true, outdoor: true, humidity: true, heating: true };
let chartSeries = { ...DEFAULT_CHART_SERIES, ...(safeGetJsonStorage(SERIES_STORAGE_KEY, {}) || {}) };

function syncSeriesToggleButtons() {
  document.querySelectorAll("#chartSeriesToggles .series-btn").forEach((btn) => {
    const key = btn.dataset.series;
    const on = Boolean(chartSeries[key]);
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}

function updateTempChartSummary(readings, emptyMessage = "") {
  const el = $("tempChartSummary");
  if (!el) return;
  if (!Array.isArray(readings) || readings.length === 0) {
    el.textContent = emptyMessage || "No telemetry recorded for this period.";
    return;
  }
  let minIn = Infinity;
  let maxIn = -Infinity;
  let heatPts = 0;
  for (const r of readings) {
    if (r.indoor_c != null && Number.isFinite(Number(r.indoor_c))) {
      const v = Number(r.indoor_c);
      if (v < minIn) minIn = v;
      if (v > maxIn) maxIn = v;
    }
    if (r.heating_inferred) heatPts += 1;
  }
  const appLoc = getAppLocale();
  const latest = readings[readings.length - 1];
  const latestStr = latest?.indoor_c != null ? `latest ${formatTemp(latest.indoor_c, appLoc)}` : "";
  const rangeStr = Number.isFinite(minIn) ? `indoor ${formatTempRange(minIn, maxIn, appLoc)}` : "";
  const parts = [`${readings.length} telemetry points`, rangeStr, latestStr, `${heatPts} heating intervals`].filter(Boolean);
  el.textContent = parts.join(", ") + ".";
}

function drawTempChart(readings, hoverIdx = -1, { emptyMessage = "" } = {}) {
  renderTempChartCanvas($("tempChart"), readings, {
    chartSeries,
    hoverIdx,
    isLight: document.documentElement.dataset.theme === "light",
    timezone: getHomeTz(),
    emptyMessage,
    roomSeries: lastRoomSeries,
    showRoomCompare,
    tempUnit: getAppLocale().tempUnit,
  });
  updateTempChartSummary(readings, emptyMessage);
}

function initChartSeriesToggles() {
  syncSeriesToggleButtons();
  document.querySelectorAll("#chartSeriesToggles .series-btn[data-series]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.series;
      chartSeries[key] = !chartSeries[key];
      safeSetStorage(SERIES_STORAGE_KEY, JSON.stringify(chartSeries));
      syncSeriesToggleButtons();
      drawTempChart(lastReadings);
    });
  });
  $("btnCompareRooms")?.addEventListener("click", () => {
    showRoomCompare = !showRoomCompare;
    const btn = $("btnCompareRooms");
    if (btn) {
      btn.classList.toggle("active", showRoomCompare);
      btn.setAttribute("aria-pressed", String(showRoomCompare));
    }
    drawTempChart(lastReadings);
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

function isCanvasVisible(el) {
  if (!el || el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function applyTheme(pref, { toast = false } = {}) {
  const valid = ["system", "light", "dark"].includes(pref) ? pref : "system";
  safeSetStorage(THEME_STORAGE_KEY, valid);
  const resolved = resolveTheme(valid);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePref = valid;

  const meta = $("metaThemeColor");
  if (meta) meta.setAttribute("content", resolved === "light" ? "#f3f6fb" : "#090c12");

  const labels = {
    system: `Follows device (${resolved})`,
    light: "Light mode",
    dark: "Dark mode",
  };
  if ($("themeStatusLabel")) $("themeStatusLabel").textContent = labels[valid];
  const quickBtn = $("btnThemeQuick");
  if (quickBtn) {
    quickBtn.setAttribute("aria-label", `Switch theme (currently ${labels[valid]})`);
    quickBtn.title = `Switch theme (currently ${labels[valid]})`;
  }
  document.querySelectorAll("#themeSegmented button").forEach((b) => {
    const active = b.dataset.themePref === valid;
    b.classList.toggle("active", active);
    b.setAttribute("aria-checked", String(active));
  });
  syncRovingTabindex($("themeSegmented"));

  $("chartTooltip")?.classList.add("hidden");
  $("predictiveTooltip")?.classList.add("hidden");
  for (const tid of ["boilerTimelineTooltip", "pressureTooltip", "dailyEnergyTooltip", "diurnalElecTooltip", "energySignatureTooltip", "empcScorecardTooltip"]) {
    $(tid)?.classList.add("hidden");
  }
  if (isCanvasVisible($("tempChart"))) {
    drawTempChart(lastReadings, -1);
  }
  if (isCanvasVisible($("predictiveCanvas"))) {
    drawPredictiveTimeline(null);
  }
  redrawVisibleAnalyticsCanvases();
  if (toast) showToast(`Theme: ${labels[valid]}`);
}

function initTheme() {
  applyTheme(safeGetStorage(THEME_STORAGE_KEY, "system"));
  colorSchemeMedia.addEventListener("change", () => {
    if (safeGetStorage(THEME_STORAGE_KEY, "system") === "system") {
      applyTheme("system");
    }
  });

  document.querySelectorAll("#themeSegmented button").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themePref, { toast: true }));
  });

  $("btnThemeQuick")?.addEventListener("click", () => {
    const order = ["system", "light", "dark"];
    const cur = safeGetStorage(THEME_STORAGE_KEY, "system");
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

function initDialTicks() {
  const g = $("dialTicks");
  if (!g) return;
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

  if (!bar.dataset.boundClick) {
    bar.dataset.boundClick = "1";
    bar.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-room-id]");
      if (!btn) return;
      if (targetDebounce) { clearTimeout(targetDebounce); targetDebounce = null; }
      const nextNodeId = Number(btn.dataset.roomId);
      const roomChanged = nextNodeId !== selectedNodeId;
      selectedNodeId = nextNodeId;
      pendingTarget = null;
      if (roomChanged) {
        lastHistoryFetchedAt = 0;
        lastAnalyticsFetchedAt = 0;
        invalidateEmpcForecastCache({ clearHistory: true });
      }
      if (state) renderStatus(state);
      if (document.querySelector(".nav-btn[data-tab='history']")?.classList.contains("active")) {
        loadHistory();
        fetchAnalyticsIfNeeded(false);
      }
    });
  }

  const appLoc = getAppLocale(s);
  const nextIds = rooms.map((r) => String(Number(r.nodeId))).join(",");
  const existingBtns = [...bar.querySelectorAll("[data-room-id]")];
  const existingIds = existingBtns.map((b) => b.dataset.roomId).join(",");

  if (existingIds === nextIds && existingBtns.length === rooms.length) {
    rooms.forEach((r, idx) => {
      const btn = existingBtns[idx];
      const t = r.thermostat?.temperatureC != null ? formatTemp(r.thermostat.temperatureC, appLoc, { withUnit: false }) : "--°";
      const active = r.nodeId === selectedNodeId;
      btn.setAttribute("aria-selected", String(active));
      btn.classList.toggle("active", active);
      const nameSpan = btn.querySelector("span");
      const tempSmall = btn.querySelector("small");
      if (nameSpan && nameSpan.textContent !== String(r.name ?? "")) nameSpan.textContent = r.name ?? "";
      if (tempSmall && tempSmall.textContent !== t) tempSmall.textContent = t;
    });
    syncRovingTabindex(bar);
    return;
  }

  bar.innerHTML = rooms.map((r) => {
    const t = r.thermostat?.temperatureC != null ? formatTemp(r.thermostat.temperatureC, appLoc, { withUnit: false }) : "--°";
    const active = r.nodeId === selectedNodeId;
    return `<button type="button" role="tab" aria-selected="${active}" class="room-pill ${active ? "active" : ""}" data-room-id="${Number(r.nodeId)}">
      <span>${escapeHtml(r.name)}</span><small>${escapeHtml(t)}</small>
    </button>`;
  }).join("");
  syncRovingTabindex(bar);
}

function renderSensorChecklists(s) {
  const rooms = s?.rooms || state?.rooms || [];
  const pairs = [
    { listId: "daySensorsChecklist", inputId: "cfgDaySensors" },
    { listId: "nightSensorsChecklist", inputId: "cfgNightSensors" },
  ];
  for (const { listId, inputId } of pairs) {
    const container = $(listId);
    const input = $(inputId);
    if (!container || !input) continue;
    if (rooms.length === 0) {
      container.innerHTML = `<span class="muted" style="font-size:12px;">Pair rooms to select Follow-Me sensors.</span>`;
      continue;
    }
    const selectedSet = new Set(parseIdList(input.value));
    container.innerHTML = rooms.map((r) => {
      const nid = Number(r.nodeId);
      const checked = selectedSet.has(nid) ? "checked" : "";
      return `<label class="sensor-check-item"><input type="checkbox" value="${nid}" ${checked} /><span>${escapeHtml(r.name || `Node ${nid}`)}</span></label>`;
    }).join("");

    container.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener("change", () => {
        const ids = [...container.querySelectorAll('input[type="checkbox"]:checked')]
          .map((el) => Number(el.value))
          .filter((n) => Number.isFinite(n));
        input.value = ids.join(", ");
        markSectionDirty("settings");
      });
    });
  }
}

function renderRoomsEditor(s) {
  const rooms = s.rooms || [];
  const badge = $("roomsCountBadge");
  const container = $("roomsEditor");
  if (!container) return;
  if (badge) badge.textContent = `${rooms.length} connected`;

  if (rooms.length === 0) {
    container.innerHTML = `<div class="muted">No thermostats connected yet. Use the 4-Step Setup Wizard or add a binding/Matter device below.</div>`;
    return;
  }

  const describeRoomOffset = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || Math.abs(n) < 0.05) {
      return "Shifts this room's target vs your global schedule (+1 = 1°C warmer, -1 = 1°C cooler; does not calibrate the sensor). Keep 0 for 1 room.";
    }
    return n > 0
      ? `Targets +${n.toFixed(1)}°C warmer than your global schedule (e.g. 21° → ${(21 + n).toFixed(1)}°). Does not alter measured sensor temp.`
      : `Targets ${n.toFixed(1)}°C cooler than your global schedule (e.g. 21° → ${(21 + n).toFixed(1)}°). Does not alter measured sensor temp.`;
  };

  const appLoc = getAppLocale();
  container.innerHTML = rooms.map((r) => {
    const nid = Number(r.nodeId);
    const t = r.thermostat?.temperatureC != null ? formatTemp(r.thermostat.temperatureC, appLoc) : "Offline";
    const offVal = Number.isFinite(Number(r.offsetC)) ? Number(r.offsetC) : 0;
    const drv = r.thermostat?.driver || s.thermostatDriver || "matter";
    const drvLbl = formatDriverLabel(drv);
    const removeLbl = drv === "matter" ? "Unpair" : "Remove";
    return `
      <div class="phone-edit-card" data-rnode="${nid}" data-rdriver="${escapeHtml(drv)}">
        <div class="phone-edit-top">
          <strong>Node ${nid} · ${escapeHtml(drvLbl)} · ${escapeHtml(r.thermostat?.model || "Thermostat")} (${escapeHtml(t)})</strong>
          <div class="room-edit-actions">
            <button type="button" class="link-btn" data-save-room="${nid}">Save</button>
            <button type="button" class="link-btn" style="color:var(--red);" data-remove-room="${nid}" data-rname="${escapeHtml(r.name)}" data-rdriver="${escapeHtml(drv)}">${removeLbl}</button>
          </div>
        </div>
        <div class="form-grid">
          <label>Room Name<input type="text" value="${escapeHtml(r.name)}" data-rfield="name" /></label>
          <label>Schedule Offset (°C)<input type="number" step="0.5" min="-5" max="5" value="${offVal}" data-rfield="offsetC" /></label>
        </div>
        <div class="muted" data-rfield="offsetHint" style="font-size:11px;margin-top:6px;">${escapeHtml(describeRoomOffset(offVal))}</div>
      </div>`;
  }).join("");

  container.querySelectorAll("[data-rfield]").forEach((inp) => {
    if (inp.tagName !== "INPUT") return;
    inp.addEventListener("input", () => {
      const card = inp.closest(".phone-edit-card");
      if (card) card.dataset.roomDirty = "1";
      if (inp.dataset.rfield === "offsetC") {
        const hint = card?.querySelector('[data-rfield="offsetHint"]');
        if (hint) hint.textContent = describeRoomOffset(inp.value);
      }
    });
  });

  container.querySelectorAll("[data-save-room]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await withPendingButton(btn, async () => {
        const nodeId = Number(btn.dataset.saveRoom);
        const card = btn.closest(".phone-edit-card");
        const name = card.querySelector('[data-rfield="name"]').value.trim();
        const offsetC = Number(card.querySelector('[data-rfield="offsetC"]').value);
        try {
          const res = await api("POST", `/api/rooms/${nodeId}`, { name, offsetC: Number.isFinite(offsetC) ? offsetC : 0 });
          if (card) delete card.dataset.roomDirty;
          renderStatus(res.status);
          showToast(`Saved ${res.room.name}`);
        } catch (e) { showToast(e.message); }
      });
    });
  });

  container.querySelectorAll("[data-remove-room]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nodeId = Number(btn.dataset.removeRoom);
      const rname = btn.dataset.rname || `Node ${nodeId}`;
      const rdrv = btn.dataset.rdriver || "matter";
      const isMatter = rdrv === "matter";
      const confirmed = await openConfirmModal({
        title: isMatter ? "Unpair Matter Device" : "Remove Thermostat Binding",
        body: isMatter
          ? `Unpair "${rname}" (Node ${nodeId}) from Unbound Heat's local Matter fabric?`
          : `Remove "${rname}" (Node ${nodeId}) from Unbound Heat?`,
        confirmLabel: isMatter ? "Unpair" : "Remove",
        danger: true,
      });
      if (!confirmed) return;
      await withPendingButton(btn, async () => {
        try {
          const res = isMatter
            ? await api("DELETE", `/api/matter/nodes/${nodeId}`, null, { "X-Confirm-Unpair": "true" }, 35000)
            : await api("POST", "/api/thermostat/bindings", { removeNodeId: nodeId });
          if (selectedNodeId === nodeId) selectedNodeId = null;
          const card = btn.closest(".phone-edit-card");
          if (card) delete card.dataset.roomDirty;
          renderStatus(res.status);
          showToast(`${isMatter ? "Unpaired" : "Removed"} ${rname}`);
        } catch (e) { showToast(e.message); }
      });
    });
  });
}

function renderBindingsEditor(s) {
  const container = $("bindingsEditor");
  if (!container) return;
  const bindings = Array.isArray(s?.config?.thermostat?.bindings) ? s.config.thermostat.bindings : [];
  if (bindings.length === 0) {
    container.innerHTML = `<div class="muted" style="font-size:12px;">No external HA / MQTT bindings configured yet.</div>`;
    return;
  }
  container.innerHTML = bindings.map((bnd) => {
    const nid = Number(bnd.nodeId);
    const ov = bnd.externalOverrideMode === "enforce" ? "enforce" : "manual_hold";
    const stepVal = Number(bnd.setpointStepC) || 0.5;
    return `
      <div class="phone-edit-card" data-bnode="${nid}">
        <div class="phone-edit-top">
          <strong>Node ${nid} · ${escapeHtml(formatDriverLabel(bnd.driver))} (${escapeHtml(bnd.role || "thermostat")})</strong>
          <div class="room-edit-actions">
            <button type="button" class="link-btn" data-save-binding="${nid}">Save</button>
            <button type="button" class="link-btn" style="color:var(--red);" data-remove-binding="${nid}">Remove</button>
          </div>
        </div>
        <div class="muted" style="font-size:11.5px;margin-bottom:6px;">${escapeHtml(bnd.externalId || "")}</div>
        <div class="form-grid">
          <label>Name<input type="text" value="${escapeHtml(bnd.name || "")}" data-bfield="name" /></label>
          <label>Override Authority
            <select data-bfield="externalOverrideMode">
              <option value="manual_hold"${ov === "manual_hold" ? " selected" : ""}>Manual Hold</option>
              <option value="enforce"${ov === "enforce" ? " selected" : ""}>Enforce</option>
            </select>
          </label>
          <label>Setpoint Step
            <select data-bfield="setpointStepC">
              <option value="0.1"${stepVal === 0.1 ? " selected" : ""}>0.1 °C</option>
              <option value="0.5"${stepVal === 0.5 ? " selected" : ""}>0.5 °C</option>
              <option value="1"${stepVal === 1 ? " selected" : ""}>1.0 °C</option>
            </select>
          </label>
        </div>
      </div>`;
  }).join("");

  container.querySelectorAll(".phone-edit-card").forEach((card) => {
    const markDirty = () => { card.dataset.bindingDirty = "1"; };
    card.addEventListener("input", markDirty);
    card.addEventListener("change", markDirty);
  });

  container.querySelectorAll("[data-save-binding]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await withPendingButton(btn, async () => {
        const nid = Number(btn.dataset.saveBinding);
        const card = btn.closest(".phone-edit-card");
        const existing = bindings.find((b) => Number(b.nodeId) === nid);
        if (!existing || !card) return;
        const name = card.querySelector('[data-bfield="name"]')?.value.trim() || existing.name;
        const externalOverrideMode = card.querySelector('[data-bfield="externalOverrideMode"]')?.value || "manual_hold";
        const setpointStepC = Number(card.querySelector('[data-bfield="setpointStepC"]')?.value || 0.5);
        try {
          const res = await api("POST", "/api/thermostat/bindings", {
            binding: { ...existing, name, externalOverrideMode, setpointStepC },
          });
          delete card.dataset.bindingDirty;
          renderStatus(res.status);
          showToast(`Updated binding ${name}`);
        } catch (e) { showToast(e.message); }
      });
    });
  });

  container.querySelectorAll("[data-remove-binding]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nid = Number(btn.dataset.removeBinding);
      await withPendingButton(btn, async () => {
        try {
          const res = await api("POST", "/api/thermostat/bindings", { removeNodeId: nid });
          if (selectedNodeId === nid) selectedNodeId = null;
          const card = btn.closest(".phone-edit-card");
          if (card) delete card.dataset.bindingDirty;
          renderStatus(res.status);
          showToast(`Removed binding Node ${nid}`);
        } catch (e) { showToast(e.message); }
      });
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

  const appLoc = getAppLocale(s);
  const items = [];
  for (const f of wd.boilerFaults || []) {
    const riseStr = f.riseC != null && Number.isFinite(Number(f.riseC))
      ? formatDeltaTemp(f.riseC, appLoc, { decimals: 2 })
      : "--";
    const curStr = f.currentTempC != null ? formatTemp(f.currentTempC, appLoc) : "--";
    const tgtStr = f.targetC != null ? formatTemp(f.targetC, appLoc) : "--";
    items.push(
      `<div class="watchdog-item"><strong>Boiler Fault (${escapeHtml(f.roomName)}):</strong> Calling for heat for ${Number(f.elapsedMinutes) || 0}m (${escapeHtml(curStr)} toward ${escapeHtml(tgtStr)}) with ${escapeHtml(riseStr)} change. Check boiler pressure or pilot.</div>`
    );
  }
  const drvName = formatDriverLabel(s.thermostatDriver || "matter");
  for (const n of wd.offlineNodes || []) {
    items.push(
      `<div class="watchdog-item warn"><strong>Thermostat Offline (${escapeHtml(n.roomName)}):</strong> Unreachable over ${escapeHtml(drvName)} for ${Number(n.offlineMinutes) || 0}m.</div>`
    );
  }
  for (const st of wd.staleNodes || []) {
    items.push(
      `<div class="watchdog-item warn"><strong>Stale Sensor (${escapeHtml(st.roomName)}):</strong> No fresh temperature report in over 90 minutes.</div>`
    );
  }
  for (const b of wd.lowBatteryNodes || []) {
    const pct = b.batteryPct != null ? ` (${Number(b.batteryPct)}%)` : "";
    items.push(
      `<div class="watchdog-item warn"><strong>Low Battery (${escapeHtml(b.roomName)}):</strong> Matter reports ${escapeHtml(b.batteryLevel)} battery level${escapeHtml(pct)}.</div>`
    );
  }
  if (wd.boilerBusAlert) {
    const label = wd.boilerBusAlert.busDisconnected ? "Boiler EMS Bus Disconnected" : "Boiler Controller Offline";
    items.push(
      `<div class="watchdog-item warn"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(wd.boilerBusAlert.reason || "Check EMS-ESP power or wiring.")}</div>`
    );
  }
  if (wd.dbIntegrity && wd.dbIntegrity.ok === false) {
    items.push(
      `<div class="watchdog-item"><strong>Database Integrity Warning:</strong> ${escapeHtml(wd.dbIntegrity.detail || "quick_check failed")}. Export a backup immediately.</div>`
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
  const appLoc = getAppLocale();
  badge.textContent = air.riskLabel;
  badge.className = `pill ${air.riskLevel === "high" ? "pill-danger" : air.riskLevel === "moderate" ? "pill-warn" : "pill-home"}`;
  $("airDewPoint").textContent = formatTemp(air.dewPointC, appLoc);
  const m = Number(air.marginToDewC);
  $("airMargin").textContent = `Margin ${formatDeltaTemp(m, appLoc, { withUnit: false })}`;
  $("airWallTemp").textContent = formatTemp(air.estWallTempC, appLoc);
  if ($("airWallSub")) {
    const lbl = air.wallLabel || "North / external";
    const estTag = air.outdoorEstimated ? " · est. out" : "";
    $("airWallSub").textContent = air.fRsi != null ? `${lbl} (fRsi ${air.fRsi})${estTag}` : `${lbl}${estTag}`;
  }
  $("airWallRh").textContent = `${Math.round(air.wallRhPct)}%`;
  $("airAdviceStrip").textContent = air.advice;
}

const UI_BOILER_PRESETS = {
  generic_combi_24: { heatingSource: "gas_boiler", minChKw: 3.0, maxChKw: 24.0, maxDhwKw: 24.0 },
  generic_combi_30: { heatingSource: "gas_boiler", minChKw: 3.5, maxChKw: 28.0, maxDhwKw: 30.0 },
  generic_system_18: { heatingSource: "gas_boiler", minChKw: 3.0, maxChKw: 18.0, maxDhwKw: 18.0 },
  generic_ashp_7: { heatingSource: "heat_pump", minChKw: 1.8, maxChKw: 7.0, maxDhwKw: 7.0 },
  generic_ashp_12: { heatingSource: "heat_pump", minChKw: 3.0, maxChKw: 12.0, maxDhwKw: 12.0 },
  generic_electric_panel: { heatingSource: "electric_direct", minChKw: 1.5, maxChKw: 6.0, maxDhwKw: 0.0 },
  worcester_greenstar_4000_25: { heatingSource: "gas_boiler", minChKw: 3.0, maxChKw: 24.0, maxDhwKw: 25.0 },
  worcester_greenstar_4000_30: { heatingSource: "gas_boiler", minChKw: 3.0, maxChKw: 24.0, maxDhwKw: 30.0 },
  worcester_greenstar_8000_30: { heatingSource: "gas_boiler", minChKw: 3.0, maxChKw: 30.0, maxDhwKw: 30.0 },
  vaillant_ecotec_plus_26: { heatingSource: "gas_boiler", minChKw: 3.4, maxChKw: 20.0, maxDhwKw: 26.0 },
  viessmann_vitodens_100w_26: { heatingSource: "gas_boiler", minChKw: 3.2, maxChKw: 24.7, maxDhwKw: 26.0 },
  ideal_logic_max_c24: { heatingSource: "gas_boiler", minChKw: 4.8, maxChKw: 24.2, maxDhwKw: 24.2 },
  baxi_800_25: { heatingSource: "gas_boiler", minChKw: 4.8, maxChKw: 20.0, maxDhwKw: 25.0 },
};

function renderEnergyCard(energy, energy7d, rangeLabel = "24h", hddPerf = null) {
  if (!energy) return;
  const appLoc = state?.config ? getAppLocale() : resolveLocale(energy.currency);
  const consSrc = energy.consumptionSource || "estimated";
  const hasBoilerRow = energy.dhwKwh != null && consSrc !== "estimated";
  if ($("energyCardTitle")) {
    $("energyCardTitle").textContent = consSrc === "boiler_bus"
      ? "Heating & Hot Water Cost (Boiler Bus)"
      : (hasBoilerRow ? "Heating & Hot Water Cost" : "Estimated Heating Cost & Savings");
  }
  if ($("energyTariffBadge")) {
    const srcTag = consSrc === "boiler_bus"
      ? " · Live Boiler"
      : (hasBoilerRow ? ` · ${Number(energy.boilerCoveragePct || 0)}% Boiler` : "");
    $("energyTariffBadge").textContent = `${formatMinorRate(energy.unitRatePence, appLoc, { decimals: 2 })} · ${energy.tariffSource}${srcTag}`;
  }
  if ($("energyRangeLabel")) $("energyRangeLabel").textContent = `${rangeLabel} Space Heat`;
  if ($("kpiEstCost")) $("kpiEstCost").textContent = formatCurrency(Number(energy.estCost || 0), appLoc);
  const avgKwLabel = energy.regimes?.avgModulatedGasKw != null
    ? `~${Number(energy.regimes.avgModulatedGasKw).toFixed(1)} kW mod`
    : `${energy.boilerOutputKw} kW`;
  if ($("kpiEstKwh")) {
    if (consSrc === "boiler_bus") {
      const effTag = energy.boilerAvgEfficiencyPct != null ? `${energy.boilerAvgEfficiencyPct}% eff · ` : "";
      $("kpiEstKwh").textContent = `${Number(energy.estKwh || 0).toFixed(1)} kWh (${effTag}boiler)`;
    } else if (hasBoilerRow) {
      $("kpiEstKwh").textContent = `${Number(energy.estKwh || 0).toFixed(1)} kWh (${Number(energy.boilerCoveragePct || 0)}% boiler)`;
    } else {
      $("kpiEstKwh").textContent = `${Number(energy.estKwh || 0).toFixed(1)} kWh (${avgKwLabel})`;
    }
  }
  if ($("kpiCondSaved")) $("kpiCondSaved").textContent = formatCurrency(Number(energy.condensingSavedGbp || 0), appLoc);
  if ($("kpiTotalSaved")) $("kpiTotalSaved").textContent = formatCurrency(Number(energy.totalSavedGbp || 0), appLoc);
  if ($("kpiAutoSaved")) {
    $("kpiAutoSaved").textContent = energy.automationSavedGbp > 0
      ? `incl. ${formatCurrency(Number(energy.automationSavedGbp), appLoc)} Auto`
      : "Condensing + Auto";
  }

  const boilerRow = $("energyBoilerRow");
  if (boilerRow) {
    if (hasBoilerRow) {
      boilerRow.classList.remove("hidden");
      if ($("energyDhwLabel")) $("energyDhwLabel").textContent = `${rangeLabel} Hot Water`;
      if ($("kpiDhwCost")) $("kpiDhwCost").textContent = formatCurrency(Number(energy.dhwCost || 0), appLoc);
      if ($("kpiDhwKwh")) {
        const dm = Math.round(Number(energy.dhwMinutes || 0));
        const dmTag = dm > 0
          ? ` · ${dm >= 60 ? `${Math.floor(dm / 60)}h ${dm % 60}m` : `${dm}m`} burn`
          : "";
        $("kpiDhwKwh").textContent = `${Number(energy.dhwKwh || 0).toFixed(1)} kWh${dmTag}`;
      }
      if ($("energyBoilerTotLabel")) $("energyBoilerTotLabel").textContent = `${rangeLabel} Total Boiler`;
      if ($("kpiBoilerTotCost")) {
        const totCost = energy.boilerTotalCost ?? ((energy.estCost || 0) + (energy.dhwCost || 0));
        $("kpiBoilerTotCost").textContent = formatCurrency(Number(totCost), appLoc);
      }
      if ($("kpiBoilerTotKwh")) {
        const totKwh = energy.boilerTotalKwh ?? ((energy.estKwh || 0) + (energy.dhwKwh || 0));
        $("kpiBoilerTotKwh").textContent = `${Number(totKwh).toFixed(1)} kWh · Heat + HW`;
      }
    } else {
      boilerRow.classList.add("hidden");
    }
  }

  const regStrip = $("energyRegimeStrip");
  if (regStrip) {
    const reg = energy.regimes;
    const bs = energy.boilerSpecs;
    if (hasBoilerRow) {
      const effNote = energy.boilerAvgEfficiencyPct != null ? ` · ${energy.boilerAvgEfficiencyPct}% measured condensing eff` : "";
      const hobNote = bs?.hasGasHobOrOven && energy.estTotalHouseholdGasKwh != null
        ? ` · Incl. est. gas hob: ${Number(energy.estTotalHouseholdGasKwh).toFixed(1)} kWh (${formatCurrency(Number(energy.estTotalHouseholdGasCostGbp || 0), appLoc)})`
        : "";
      const htcPart = reg?.derivedHtcWPerK != null ? ` · HTC ${reg.derivedHtcWPerK} W/K` : "";
      const srcLead = consSrc === "boiler_bus"
        ? `Boiler Bus measured (${Number(energy.boilerMeasuredHours || 0).toFixed(1)}h)`
        : `Blended (${Number(energy.boilerMeasuredHours || 0).toFixed(1)}h / ${Number(energy.boilerCoveragePct || 0)}% Boiler Bus + model)`;
      regStrip.textContent = `${srcLead}: Space ${Number(energy.estKwh || 0).toFixed(1)} · Hot Water ${Number(energy.dhwKwh || 0).toFixed(1)} kWh${effNote}${htcPart}${hobNote}`;
      regStrip.classList.remove("hidden");
    } else if (reg && bs) {
      const ctrlTag = bs.controlType === "modulating" ? "Modulating" : "Relay TPI";
      const nonHeatLbl = bs.hasGasHobOrOven ? "DHW/Hob" : "DHW";
      const totHouseStr = energy.estTotalHouseholdGasKwh != null
        ? ` · Est. incl. ${nonHeatLbl}: ${Number(energy.estTotalHouseholdGasKwh).toFixed(1)} kWh (${formatCurrency(Number(energy.estTotalHouseholdGasCostGbp || 0), appLoc)})`
        : "";
      regStrip.textContent =
        `${bs.label} (${bs.minChKw}–${bs.maxChKw} kW · ${ctrlTag}): Ramp ${Number(reg.rampKwh).toFixed(1)} · Warm-up ${Number(reg.heatupKwh).toFixed(1)} · Maint ${Number(reg.maintenanceKwh).toFixed(1)} kWh (HTC ${reg.derivedHtcWPerK} W/K)${totHouseStr}`;
      regStrip.classList.remove("hidden");
    } else {
      regStrip.classList.add("hidden");
    }
  }
  if ($("energyRegimeSavingsBox")) {
    $("energyRegimeSavingsBox").innerHTML = renderRegimeAndSavingsHtml(energy, energy7d, appLoc);
  }
  if ($("energyWeekStrip") && energy7d) {
    const loc7 = state?.config ? appLoc : resolveLocale(energy7d.currency || appLoc);
    const standStr = energy.standingChargeGbp != null
      ? ` · ${rangeLabel} standing ${formatCurrency(Number(energy.standingChargeGbp), appLoc)} (total ${formatCurrency(Number(energy.totalWithStandingGbp), appLoc)}, aux elec ~${formatCurrency(Number(energy.auxElecCostGbp || 0), appLoc)})`
      : "";
    const hddStr = hddPerf?.available && hddPerf.kwhPerHdd != null
      ? ` · ${Number(hddPerf.kwhPerHdd).toFixed(2)} kWh/HDD (${hddPerf.rating})`
      : "";
    const hw7Str = energy7d.dhwKwh != null && Number(energy7d.dhwKwh) > 0
      ? ` + ${Number(energy7d.dhwKwh).toFixed(1)} kWh HW (${formatCurrency(Number(energy7d.dhwCost || 0), loc7)})`
      : "";
    const lbl7 = energy7d.consumptionSource === "boiler_bus" ? "7-day boiler heat" : "7-day space heat est";
    $("energyWeekStrip").textContent =
      `${lbl7}: ${formatCurrency(Number(energy7d.estCost || 0), loc7)} (${Number(energy7d.estKwh || 0).toFixed(1)} kWh)${hw7Str} + ${formatCurrency(Number(energy7d.standingChargeGbp || 0), loc7)} standing · Saved ${formatCurrency(Number(energy7d.totalSavedGbp || 0), loc7)}${hddStr}${standStr}`;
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
  const appLoc = state?.config ? getAppLocale() : resolveLocale(sm.currency);
  const tz = getHomeTz();
  const badge = $("smSyncBadge");
  if (badge) {
    if (sm.lastError && (sm.consecutiveFailures || 0) >= 2) {
      badge.textContent = "SYNC ERROR";
      badge.className = "pill pill-danger";
    } else if (sm.lastError) {
      badge.textContent = "RETRYING";
      badge.className = "pill pill-warn";
    } else if (sm.awaitingDcc && hasAnyPublished) {
      badge.textContent = sm.enabled ? "AWAITING DCC" : "AWAITING METER";
      badge.className = "pill pill-warn";
    } else if (sm.upstreamDelayed && hasData) {
      badge.textContent = "DCC DELAYED";
      badge.className = "pill pill-warn";
    } else if (hasData) {
      badge.textContent = sm.lastSyncAt
        ? `SYNCED ${timeAgo(sm.lastSyncAt).toUpperCase()}`
        : (sm.provider === "ha_energy" ? "HA ENERGY" : (sm.provider === "generic_mqtt_meter" ? "MQTT METER" : "METERED"));
      badge.className = "pill pill-home";
    } else {
      badge.textContent = sm.configured ? (sm.enabled ? "WAITING DCC" : "WAITING METER") : "SETUP";
      badge.className = "pill pill-away";
    }
  }

  if ($("smGasLabel")) $("smGasLabel").textContent = `${rangeLabel} Metered Gas`;
  if ($("smElecLabel")) $("smElecLabel").textContent = `${rangeLabel} Metered Elec`;

  if (sm.gas?.intervals > 0) {
    if ($("kpiSmGasCost")) $("kpiSmGasCost").textContent = formatCurrency(Number(sm.gas.unitCostGbp), appLoc);
    const hrsTag = sm.gas.coveredHours != null ? `${sm.gas.coveredHours}h · ` : "";
    if ($("kpiSmGasKwh")) $("kpiSmGasKwh").textContent = `${hrsTag}${Number(sm.gas.kwh).toFixed(1)} kWh (+${formatCurrency(Number(sm.gas.standingGbp), appLoc)} stand)`;
  } else {
    if ($("kpiSmGasCost")) $("kpiSmGasCost").textContent = sm.awaitingDcc && hasAnyPublished ? "Pending" : "--";
    if ($("kpiSmGasKwh")) $("kpiSmGasKwh").textContent = sm.awaitingDcc && hasAnyPublished ? "Awaiting DCC batch" : (sm.hasGasResource ? "0 intervals" : "No gas meter");
  }

  if (sm.electricity?.intervals > 0) {
    if ($("kpiSmElecCost")) $("kpiSmElecCost").textContent = formatCurrency(Number(sm.electricity.unitCostGbp), appLoc);
    if ($("kpiSmElecKwh")) $("kpiSmElecKwh").textContent = `${Number(sm.electricity.kwh).toFixed(1)} kWh (${formatMinorRate(sm.electricity.avgRatePence, appLoc, { decimals: 1, unit: " avg" })})`;
  } else {
    if ($("kpiSmElecCost")) $("kpiSmElecCost").textContent = sm.awaitingDcc && hasAnyPublished ? "Pending" : "--";
    if ($("kpiSmElecKwh")) $("kpiSmElecKwh").textContent = sm.awaitingDcc && hasAnyPublished ? "Awaiting DCC batch" : (sm.hasElecResource ? "0 intervals" : "No elec meter");
  }

  if ($("kpiSmHtc")) {
    $("kpiSmHtc").textContent = sm.htc?.htcWPerK != null ? `${sm.htc.htcWPerK} W/K` : "-- W/K";
    $("kpiSmHtc").title = sm.htc?.calmHtcWPerK != null
      ? `All-weather metered HTC (wind-adjusted calm ~${sm.htc.calmHtcWPerK} W/K)`
      : "Empirical all-weather metered heat loss per °C indoor-outdoor delta";
  }
  if ($("kpiSmCalKw")) {
    $("kpiSmCalKw").textContent = sm.calibration?.calibratedKw != null
      ? `All-weather · Boiler ~${sm.calibration.calibratedKw} kW (${sm.calibration.sampleIntervals} runs)`
      : `Need 3+ heating slots (${sm.calibration?.sampleIntervals || 0}/3)`;
  }

  const strip = $("smSummaryStrip");
  if (strip) {
    const wmText = sm.publishedEndMs
      ? `Data through ${formatHomeDateTime(sm.publishedEndMs, tz)}${sm.dccLagHours != null ? ` (DCC ~${Math.round(sm.dccLagHours)}h lag)` : ""}`
      : "";
    if (sm.lastError) {
      strip.textContent = `Sync issue (${sm.consecutiveFailures || 1} in a row): ${sm.lastError}. Retrying every 30 min; heating is unaffected.`;
    } else if (sm.awaitingDcc && hasAnyPublished) {
      const fb = sm.boilerLiveFallback;
      if (fb && Number(fb.coveredHours || 0) >= 0.25) {
        strip.textContent = `Awaiting DCC (${wmText || "pending"}). Live Boiler Bus (${rangeLabel}, ${fb.coveredHours}h): ${Number(fb.chKwh).toFixed(1)} kWh heat (${formatCurrency(Number(fb.chCostGbp), appLoc)}) + ${Number(fb.dhwKwh).toFixed(1)} kWh hot water (${formatCurrency(Number(fb.dhwCostGbp), appLoc)}).`;
      } else {
        strip.textContent = `No published DCC readings in this window yet. ${wmText}.`;
      }
    } else if (hasData) {
      const b = sm.electricity?.bands;
      const bandPart = b && (b.greenKwh > 0 || b.redKwh > 0 || (state?.config?.energy?.tou?.enabled && b.amberKwh > 0))
        ? `Elec bands: Off-Peak ${b.greenKwh} · Std ${b.amberKwh} · Peak ${b.redKwh} kWh`
        : `${sm.gas.intervals} gas & ${sm.electricity.intervals} elec 30m slots`;
      const combined = Number(sm.gas.totalGbp || 0) + Number(sm.electricity.totalGbp || 0);
      const disagg = sm.disaggregation;
      const nonHeatTag = disagg?.includesGasHob ? "DHW/Hob" : "DHW";
      const dhwPart = disagg && disagg.coveredSlots >= 4
        ? ` · Gas: ${Number(disagg.spaceHeatingKwh).toFixed(1)} heat / ${Number(disagg.dhwKwh).toFixed(1)} ${nonHeatTag} kWh (${disagg.dhwPct}%)`
        : "";
      const delayPrefix = sm.upstreamDelayed
        ? `Bright/DCC hasn't published new readings for ~${Math.round(sm.dccLagHours)}h (upstream delay, usually catches up within 1–3 days). `
        : "";
      strip.textContent = `${delayPrefix}${rangeLabel} inc. standing (${wmText}): ${formatCurrency(combined, appLoc)} · ${bandPart}${dhwPart}`;
    } else {
      strip.textContent = "Waiting for half-hourly meter readings.";
    }
  }

  // Visual Off-Peak / Standard / Peak ToU Electricity Stacked Bar (works even for 100%-Amber windows!)
  const touBox = $("touElecBox");
  const touBar = $("touStackBar");
  const touLegend = $("touStackLegend");
  const touMeta = $("touElecMeta");
  if (touBox && touBar && touLegend && touMeta) {
    const b = sm.electricity?.bands;
    const gKwh = Number(b?.greenKwh || 0);
    const aKwh = Number(b?.amberKwh || 0);
    const rKwh = Number(b?.redKwh || 0);
    const totalBand = gKwh + aKwh + rKwh;
    const touOn = Boolean(state?.config?.energy?.tou?.enabled || gKwh > 0 || rKwh > 0);
    if (b && totalBand > 0 && touOn) {
      touBox.classList.remove("hidden");
      const gPct = Math.round((gKwh / totalBand) * 100);
      const rPct = Math.round((rKwh / totalBand) * 100);
      const aPct = Math.max(0, 100 - gPct - rPct);
      touMeta.textContent = `${totalBand.toFixed(1)} kWh (${formatMinorRate(sm.electricity.avgRatePence || 0, appLoc, { decimals: 1, unit: " avg" })})`;
      const segs = [];
      if (gKwh > 0) segs.push(`<div class="tou-seg green" style="width:${((gKwh / totalBand) * 100).toFixed(1)}%" title="Off-Peak (Green): ${gKwh} kWh (${gPct}%)"></div>`);
      if (aKwh > 0) segs.push(`<div class="tou-seg amber" style="width:${((aKwh / totalBand) * 100).toFixed(1)}%" title="Standard (Amber): ${aKwh} kWh (${aPct}%)"></div>`);
      if (rKwh > 0) segs.push(`<div class="tou-seg red" style="width:${((rKwh / totalBand) * 100).toFixed(1)}%" title="Peak (Red): ${rKwh} kWh (${rPct}%)"></div>`);
      touBar.innerHTML = segs.join("");
      touLegend.innerHTML = [
        `<span class="rec-leg-item"><i class="rec-swatch tou-green"></i>Off-Peak ${gKwh} kWh (${gPct}%)</span>`,
        `<span class="rec-leg-item"><i class="rec-swatch tou-amber"></i>Standard ${aKwh} kWh (${aPct}%)</span>`,
        `<span class="rec-leg-item"><i class="rec-swatch tou-red"></i>Peak ${rKwh} kWh (${rPct}%)</span>`,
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
      const maxVal = Math.max(0.5, ...rec.buckets.map((b) => Math.max(Number(b.meteredKwh || 0), Number(b.estKwh || 0))));
      recBars.innerHTML = rec.buckets.map((b) => {
        const mk = Number(b.meteredKwh || 0);
        const ek = Number(b.estKwh || 0);
        return `
          <div class="rec-row">
            <span>${escapeHtml(b.label)}</span>
            <div class="rec-track">
              <div class="rec-bar metered" style="width:${Math.max(2, (mk / maxVal) * 100).toFixed(1)}%" title="Metered ${mk.toFixed(2)} kWh"></div>
              <div class="rec-bar est" style="width:${Math.max(2, (ek / maxVal) * 100).toFixed(1)}%" title="Estimated ${ek.toFixed(2)} kWh"></div>
            </div>
            <span class="rec-vals"><span class="rec-val-act">${mk.toFixed(1)}</span> / ${ek.toFixed(1)}</span>
          </div>`;
      }).join("");
    } else {
      recBox.classList.add("hidden");
    }
  }

  updateSmartMeterSettingsBadge(sm);
}

function updateSmartMeterSettingsBadge(sm) {
  const setStrip = $("smSettingsStatus");
  if (!setStrip || !sm) return;
  if (sm.lastError) {
    setStrip.textContent = `Last error: ${sm.lastError}`;
  } else if (sm.lastSyncAt) {
    const gasSlots = sm.gas?.intervals ?? 0;
    const elecSlots = sm.electricity?.intervals ?? 0;
    setStrip.textContent = `Connected via Glowmarkt DCC · last synced ${timeAgo(sm.lastSyncAt)} (${gasSlots} gas / ${elecSlots} elec published slots in view).`;
  } else if (sm.configured) {
    setStrip.textContent = "Credentials saved locally. Tap Save Smart Meter & Sync Now once Bright verification finishes.";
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
    if (am.accuracyPct != null) parts.push(`${am.accuracyPct}% OOS accuracy`);
    if (am.evaluatedSlots > 0) parts.push(`${am.evaluatedSlots} slots`);
    if (am.lastCalibratedAt) parts.push(`updated ${timeAgo(am.lastCalibratedAt)}`);
    else if (thermal.settledCooldownSamples > 0) parts.push(`${thermal.settledCooldownSamples} settled cooldowns`);
    meta.textContent = parts.length ? parts.join(" · ") : "Collecting telemetry";
  }

  const biasStr = am.biasPct != null ? `${am.biasPct > 0 ? "+" : ""}${am.biasPct}% bias` : "awaiting meter";
  const accVal = am.accuracyPct != null ? `${am.accuracyPct}%` : "Learning";
  const accSub = am.maeKwhPerSlot != null
    ? `30m MAE ${am.maeKwhPerSlot} kWh · ${biasStr}`
    : biasStr;

  const tauStr = thermal.tauEnvelopeHours != null ? `τ ${thermal.tauEnvelopeHours}h` : `C ${thermal.thermalCapKwhPerK} kWh/K`;
  const htcSrc = thermal.htcSource === "smart_meter_calibrated" ? "smart-meter calm" : thermal.htcSource === "rc_learned" ? "RC learned" : "prior";

  const appLoc = getAppLocale();
  const coastRateC = thermal.initialCoolRateCPerHr ?? thermal.coolDownRateCPerHour;
  const coastVal = `${formatDeltaTemp(-Math.abs(Number(coastRateC || 0)), appLoc, { withUnit: false })}/h`;
  const coastSub = thermal.envelopeCoolRateCPerHr != null
    ? `Air node · wall ${formatDeltaTemp(-Math.abs(Number(thermal.envelopeCoolRateCPerHr)), appLoc, { withUnit: false })}/h`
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
    { label: "Out-of-Sample Fidelity", val: accVal, sub: accSub, cls: am.accuracyPct >= 75 ? "accent-green" : "accent-amber" },
    { label: "Envelope Mass & HTC", val: `${thermal.derivedHtcWPerK} W/K`, sub: `${tauStr} · ${htcSrc}`, cls: "accent-blue" },
    { label: "2-Node Coast (Opt Stop)", val: coastVal, sub: coastSub, cls: "" },
    { label: "Cold Ramp & TPI Band", val: `${am.rampMultiplier}× · ${formatDeltaTemp(am.tpiBandwidthC, appLoc, { signed: false })}`, sub: `${rampSub}${gainTag}`, cls: "" },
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

// Authoritative Backend Flow Temperature Simulator (zero duplicated client physics!)
async function requestFlowSimulation(simFlow) {
  const appLoc = getAppLocale();
  const curFlow = Number(state?.thermal?.boilerFlowTempC || 58);
  if ($("flowSimVal")) $("flowSimVal").textContent = formatTemp(simFlow, appLoc, { decimals: 0 });
  if ($("flowSimCurrentBadge")) $("flowSimCurrentBadge").textContent = `Current: ${formatTemp(curFlow, appLoc, { decimals: 0 })}`;
  try {
    const sim = await api("POST", "/api/simulate/flow", { flowTempC: simFlow }, {}, 8000);
    if ($("simReturnC")) $("simReturnC").textContent = `~${formatTemp(sim.estReturnC, appLoc, { decimals: 0 })}`;
    if ($("simCondenseStatus")) $("simCondenseStatus").textContent = sim.condensingStatus || "Condensing";
    if ($("simEffPct")) $("simEffPct").textContent = `${sim.efficiencyPct}%`;
    const sign = sim.pctGasDelta > 0 ? "+" : "";
    if ($("simGasDelta")) {
      $("simGasDelta").textContent = sim.simFlowC === sim.currentFlowC
        ? "Current setting"
        : `${sign}${sim.pctGasDelta}% gas`;
    }
    if ($("simHeatRate")) {
      const hr = Number(sim.heatUpRateCPerHr);
      $("simHeatRate").textContent = `${formatDeltaTemp(hr, appLoc, { withUnit: false, signed: hr > 0 })}/h`;
    }
    const simLoc = state?.config ? appLoc : resolveLocale(state?.energy7d?.currency);
    if ($("simMonthlyDelta")) {
      if (Number.isFinite(sim.monthlySavingsGbp) && sim.simFlowC !== sim.currentFlowC) {
        const monthlyDelta = Number((-sim.monthlySavingsGbp).toFixed(2));
        $("simMonthlyDelta").textContent = `${formatCurrency(monthlyDelta, simLoc, { signed: monthlyDelta !== 0 })}/mo`;
      } else {
        $("simMonthlyDelta").textContent = sim.simFlowC === sim.currentFlowC ? "Current setting" : "Est. / mo";
      }
    }
    const warnStrip = $("simUnderpoweredStrip");
    if (warnStrip) {
      if (sim.underpowered) {
        warnStrip.textContent = sim.warning || "At this flow temperature, radiator output may fall below winter heat loss.";
        warnStrip.classList.remove("hidden");
      } else {
        warnStrip.classList.add("hidden");
      }
    }
  } catch (err) {
    if ($("simGasDelta")) $("simGasDelta").textContent = "Unavailable";
    const warnStrip = $("simUnderpoweredStrip");
    if (warnStrip) {
      warnStrip.textContent = `Could not simulate flow temperature (${err?.message || "offline"}).`;
      warnStrip.classList.remove("hidden");
    }
  }
}

function scheduleFlowSimulation(immediate = false) {
  const slider = $("flowSimSlider");
  if (!slider || !state?.thermal) return;
  const simFlow = Number(slider.value || state.thermal.boilerFlowTempC || 58);
  if ($("flowSimVal")) $("flowSimVal").textContent = formatTemp(simFlow, getAppLocale(), { decimals: 0 });
  clearTimeout(flowSimDebounce);
  if (immediate) {
    requestFlowSimulation(simFlow);
  } else {
    flowSimDebounce = setTimeout(() => requestFlowSimulation(simFlow), 140);
  }
}

function renderGridAndMaintenance(s) {
  const appLoc = getAppLocale(s);
  const g = s.grid;
  const badge = $("gridIndexBadge");
  if (badge) {
    if (g && g.supported === false) {
      badge.textContent = "NO FEED";
      badge.className = "pill pill-away";
      $("kpiGridGco2").textContent = "--";
      $("kpiGridRegion").textContent = g.regionName || "Outside GB";
    } else if (g && g.currentGco2 != null) {
      const idx = String(g.index || "moderate");
      badge.textContent = idx.toUpperCase();
      badge.className = `pill ${idx.includes("low") ? "pill-home" : idx.includes("high") ? "pill-danger" : "pill-warn"}`;
      $("kpiGridGco2").textContent = `${g.currentGco2} g`;
      $("kpiGridRegion").textContent = `${g.regionName || "Grid"} · gCO₂/kWh`;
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
      ebEl.textContent = `${eb.tariffName}: ${eb.label} (${formatMinorRate(eb.ratePence, appLoc, { decimals: 2 })}) · Next: ${eb.nextLabel}`;
      ebEl.classList.remove("hidden");
    } else {
      ebEl.classList.add("hidden");
    }
  }
  const m = s.maintenance;
  if (m) {
    if ($("kpiMaintHours")) $("kpiMaintHours").textContent = `${Number(m.totalHeatingHours || 0).toFixed(1)}h`;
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
  const appLoc = getAppLocale(s);
  const card = $("suggestionsCard");
  const list = $("suggestionsList");
  if (!card || !list) return;
  const items = s.suggestions || [];
  card.classList.toggle("hidden", items.length === 0);
  if (!items.length) {
    if (lastRenderedSuggestionsHtml) {
      list.innerHTML = "";
      lastRenderedSuggestionsHtml = "";
    }
    return;
  }

  const nextHtml = items.map((sg) => `
    <div class="suggestion-item">
      <div>${escapeHtml(sg.reason)}</div>
      <div class="btn-row" style="margin-top:0;">
        <button type="button" class="btn-primary" data-apply-sug="${escapeHtml(sg.id)}">Apply (${escapeHtml(formatTemp(sg.suggestedTargetC, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 1 }))})</button>
        <button type="button" class="btn-secondary" data-dismiss-sug="${escapeHtml(sg.id)}">Dismiss</button>
      </div>
    </div>
  `).join("");

  if (nextHtml === lastRenderedSuggestionsHtml || list.querySelector(".is-pending")) return;
  const focusedEl = list.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focusedEl?.dataset?.applySug
    ? `[data-apply-sug="${CSS.escape(focusedEl.dataset.applySug)}"]`
    : (focusedEl?.dataset?.dismissSug ? `[data-dismiss-sug="${CSS.escape(focusedEl.dataset.dismissSug)}"]` : null);

  list.innerHTML = nextHtml;
  lastRenderedSuggestionsHtml = nextHtml;

  if (!list.dataset.boundClick) {
    list.dataset.boundClick = "1";
    list.addEventListener("click", async (e) => {
      const applyBtn = e.target.closest?.("[data-apply-sug]");
      if (applyBtn) {
        let res = null;
        let err = null;
        await withPendingButton(applyBtn, async () => {
          try {
            res = await api("POST", "/api/suggestions/apply", { id: applyBtn.dataset.applySug });
          } catch (ex) { err = ex; }
        });
        if (err) {
          showToast(err.message);
        } else if (res) {
          editConfig = structuredClone(res.status.config);
          lastRenderedSuggestionsHtml = "";
          renderStatus(res.status);
          populateForms();
          showToast("Schedule updated from learned suggestion");
        }
        return;
      }
      const dismissBtn = e.target.closest?.("[data-dismiss-sug]");
      if (dismissBtn) {
        let res = null;
        let err = null;
        await withPendingButton(dismissBtn, async () => {
          try {
            res = await api("POST", "/api/suggestions/dismiss", { id: dismissBtn.dataset.dismissSug });
          } catch (ex) { err = ex; }
        });
        if (err) {
          showToast(err.message);
        } else if (res) {
          lastRenderedSuggestionsHtml = "";
          renderStatus(res.status);
          showToast("Suggestion dismissed");
        }
      }
    });
  }

  if (focusKey) {
    list.querySelector(focusKey)?.focus();
  }
}

function renderWeatherConditionHtml(condition) {
  const text = String(condition || "").trim();
  const low = text.toLowerCase();
  let paths = '<circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 2.5v2M12 19.5v2M4.8 4.8l1.5 1.5M17.7 17.7l1.5 1.5M2.5 12h2M19.5 12h2M4.8 19.2l1.5-1.5M17.7 6.3l1.5-1.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
  if (/thunder|storm|hail/.test(low)) {
    paths = '<path d="M6.5 15h10.5a3.5 3.5 0 0 0 .5-6.95A5.5 5.5 0 0 0 6.8 6.5 4 4 0 0 0 6.5 15z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 15l-2 4h3l-1.5 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
  } else if (/snow/.test(low)) {
    paths = '<path d="M6.5 14h10.5a3.5 3.5 0 0 0 .5-6.95A5.5 5.5 0 0 0 6.8 5.5 4 4 0 0 0 6.5 14z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8.5 18h.01M12 19h.01M15.5 18h.01" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>';
  } else if (/rain|drizzle|shower/.test(low)) {
    paths = '<path d="M6.5 14h10.5a3.5 3.5 0 0 0 .5-6.95A5.5 5.5 0 0 0 6.8 5.5 4 4 0 0 0 6.5 14z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8.5 17l-1 3M12.5 17l-1 3M16.5 17l-1 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
  } else if (/fog|mist/.test(low)) {
    paths = '<path d="M4 9h16M3 13h18M5 17h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
  } else if (/cloud|overcast/.test(low)) {
    paths = '<path d="M6.5 17h10.5a3.5 3.5 0 0 0 .5-6.95A5.5 5.5 0 0 0 6.8 8.5 4 4 0 0 0 6.5 17z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>';
  }
  return `<svg viewBox="0 0 24 24" class="weather-ico" aria-hidden="true">${paths}</svg><span>${escapeHtml(text || "-")}</span>`;
}

// --- Render Live Status ---
let lastFlowSimKey = "";

let wizardManualOpen = false;
let wizardCurrentStep = 1;
let wizardSelectedDriver = "matter";
let wizardHaAutoSelected = false;
let wizardPrefilledOnce = false;
let wizardResolvedLocation = null;

function updateConnectionBanner(th = null, needsSetup = false) {
  const vm = buildConnectionBannerState({
    serverReachable,
    th,
    needsSetup,
    driver: state?.thermostatDriver || th?.driver || "matter",
    offlineSnapshotAgeLabel,
  });
  if ($("connDot")) $("connDot").className = `status-dot ${vm.isOnline ? "online" : "offline"}`;
  const offBanner = $("offlineBanner");
  if (!offBanner) return;
  if (vm.visible) {
    offBanner.textContent = vm.text;
    offBanner.classList.remove("hidden");
  } else {
    offBanner.classList.add("hidden");
  }
}

function renderStatus(s, { fromOfflineCache = false } = {}) {
  state = s;
  if (!fromOfflineCache && serverReachable) {
    offlineSnapshotAgeLabel = null;
    try { saveCachedStatusSnapshot(window.localStorage, s); } catch {}
  }
  const activeRoom = getActiveRoom(s);
  const th = activeRoom.thermostat || {};
  const dec = activeRoom.decision || {};
  const w = s.weather;
  const p = s.presence || {};
  const loc = s.config?.location || {};
  const fp = s.config?.flatProfile || {};
  const tz = getHomeTz();
  const appLoc = getAppLocale(s);
  const dailyCostBtn = document.querySelector('#dailyEnergyMetricSeg button[data-daily-metric="cost"]');
  if (dailyCostBtn && dailyCostBtn.textContent !== appLoc.symbol) {
    dailyCostBtn.textContent = appLoc.symbol;
  }

  const showWizard = Boolean(s.needsSetup || wizardManualOpen);
  $("setupWizardCard")?.classList.toggle("hidden", !showWizard);
  $("btnWizClose")?.classList.toggle("hidden", Boolean(s.needsSetup));
  $("demoModeBanner")?.classList.toggle("hidden", !s.demoMode);
  if (showWizard && !wizardPrefilledOnce && s.config) {
    wizardPrefilledOnce = true;
    prefillWizardFromConfig(s.config);
  }
  if (s.haAddonMode) {
    $("wizHaAddonNote")?.classList.remove("hidden");
    $("wizHaManualAuth")?.classList.add("hidden");
    if (s.needsSetup && !wizardHaAutoSelected) {
      wizardHaAutoSelected = true;
      setWizardDriver("ha_climate");
    }
  } else {
    $("wizHaAddonNote")?.classList.add("hidden");
    $("wizHaManualAuth")?.classList.remove("hidden");
  }
  lastVersionStatusMeta = {
    serverVersion: s.appVersion || lastVersionStatusMeta.serverVersion,
    serverPwaCache: s.pwaCache || lastVersionStatusMeta.serverPwaCache,
    fromOfflineCache: Boolean(fromOfflineCache),
  };
  updateSettingsVersionLine();
  renderWatchdogBanner(s);
  renderRoomTabs(s);
  updateConnectionBanner(th, Boolean(s.needsSetup));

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
  const floorLabel = fp.floor != null
    ? `${fp.floor === 0 ? "GF" : `${fp.floor}F`}${fp.isTopFloor ? " Top" : ""} · `
    : "";
  $("topbarSub").textContent = `${floorLabel}${loc.postcode || loc.city || formatDriverLabel(s.thermostatDriver)} · Unbound Heat`;

  const pBadge = $("presenceBadge");
  pBadge.textContent = p.isHome
    ? (p.forced ? "Home · Forced" : p.sleepLocked ? "Home · Sleep Lock" : "Home")
    : (p.forced ? "Away · Forced" : "Away");
  pBadge.className = `pill ${p.isHome ? "pill-home" : "pill-away"}`;
  if ($("presenceSummaryBadge")) {
    $("presenceSummaryBadge").textContent = s.config?.presence?.enabled ? (p.sleepLocked ? "Sleep Lock" : "Enabled") : "Disabled";
  }

  const displayTarget = pendingTarget ?? th.targetC ?? 21.0;
  const indoor = th.temperatureC;
  const isOff = th.mode === "off";
  const isAway = dec.reasonCode === "away" || dec.reasonCode === "holiday";

  const dialCard = $("dialCard");
  dialCard.classList.remove("state-heating", "state-idle", "state-cool");
  if (isOff || isAway || activeRoom.openWindow) dialCard.classList.add("state-cool");
  else if (th.heatingInferred || activeRoom.boost) dialCard.classList.add("state-heating");
  else dialCard.classList.add("state-idle");

  const activeModeNow = s.config?.mode?.activeMode || "auto";
  const modeUntilRaw = s.config?.mode?.modeUntil || null;
  const modeUntilMs = modeUntilRaw ? Date.parse(String(modeUntilRaw)) : NaN;
  const modeTimerActive = activeModeNow !== "auto" && Number.isFinite(modeUntilMs) && modeUntilMs > (s.now || Date.now());
  const modeRemMin = modeTimerActive ? Math.max(1, Math.ceil((modeUntilMs - (s.now || Date.now())) / 60000)) : null;
  const modeRemShort = modeRemMin != null
    ? (modeRemMin < 60 ? `${modeRemMin}m` : `${Math.floor(modeRemMin / 60)}h${modeRemMin % 60 ? ` ${modeRemMin % 60}m` : ""}`)
    : "";

  $("modeBadge").textContent = activeRoom.boost
    ? "BOOST"
    : activeRoom.openWindow
      ? "WINDOW PAUSE"
      : activeRoom.manualHold
        ? "MANUAL HOLD"
        : modeTimerActive
          ? `${activeModeNow.toUpperCase()} · ${modeRemShort}`
          : activeModeNow.toUpperCase();
  $("humidityChip").textContent = th.humidityPct != null ? `Humidity ${Number(th.humidityPct).toFixed(0)}%` : "Humidity --%";

  const dialSignals = buildDialMicroSignals(s, activeRoom);
  const dialBoilerChip = $("dialBoilerChip");
  if (dialBoilerChip) {
    if (dialSignals.burnerChipText) {
      dialBoilerChip.textContent = dialSignals.burnerChipText;
      dialBoilerChip.className = `badge-chip dial-boiler-chip${dialSignals.burnerChipTone === "dhw" ? " dhw" : ""}`;
    } else {
      dialBoilerChip.classList.add("hidden");
    }
  }
  const dialEtaLine = $("dialEtaLine");
  if (dialEtaLine) {
    if (dialSignals.etaText) {
      dialEtaLine.textContent = dialSignals.etaText;
      dialEtaLine.classList.remove("hidden");
    } else {
      dialEtaLine.textContent = "";
      dialEtaLine.classList.add("hidden");
    }
  }

  const dialGap = (indoor != null && displayTarget != null) ? (Number(displayTarget) - Number(indoor)) : 0;
  $("dialState").textContent = isOff
    ? (activeRoom.openWindow ? "WINDOW PAUSE" : "HEATING OFF")
    : th.heatingInferred
      ? "HEATING"
      : dialGap >= 0.25
        ? "CALLING"
        : "AT TARGET";
  const tgtDecimals = appLoc.tempUnit === "F" ? 0 : 1;
  $("indoorTemp").textContent = indoor != null ? formatTemp(indoor, appLoc, { withUnit: false, withSymbol: false }) : "--.-";
  $("targetTemp").textContent = isOff ? "Off" : formatTemp(displayTarget, appLoc, { decimals: tgtDecimals });

  const dialMinC = Number(th.minC) || 5;
  const dialMaxC = Number(th.maxC) || 30;
  const dialStepC = getRoomStepC(activeRoom);
  const dialWrap = $("dialInteract");
  if (dialWrap) {
    const dispVal = formatTemp(displayTarget, appLoc, { decimals: tgtDecimals, withUnit: false, withSymbol: false });
    const dispMin = formatTemp(dialMinC, appLoc, { decimals: tgtDecimals, withUnit: false, withSymbol: false });
    const dispMax = formatTemp(dialMaxC, appLoc, { decimals: tgtDecimals, withUnit: false, withSymbol: false });
    dialWrap.setAttribute("aria-valuemin", dispMin);
    dialWrap.setAttribute("aria-valuemax", dispMax);
    dialWrap.setAttribute("aria-valuenow", dispVal);
    dialWrap.setAttribute("aria-valuetext", isOff ? "Off" : `${dispVal} degrees ${appLoc.tempUnit === "F" ? "Fahrenheit" : "Celsius"}`);
  }
  const stepAriaDesc = appLoc.tempUnit === "F" ? "1 degree Fahrenheit" : `${dialStepC} degrees Celsius`;
  if ($("btnMinus")) $("btnMinus").setAttribute("aria-label", `Decrease target by ${stepAriaDesc}`);
  if ($("btnPlus")) $("btnPlus").setAttribute("aria-label", `Increase target by ${stepAriaDesc}`);

  const targetPt = polarPoint(displayTarget, 112, dialMinC, dialMaxC);
  const arcLen = isOff ? 0 : targetPt.pct * 527.8;
  const prog = $("dialProgress");
  prog.setAttribute("stroke-dasharray", `${arcLen.toFixed(1)} 704`);
  prog.setAttribute("stroke", (isOff || isAway) ? "url(#arcCool)" : "url(#arcHeat)");

  const thumb = $("dialThumb");
  thumb.setAttribute("cx", targetPt.x.toFixed(1));
  thumb.setAttribute("cy", targetPt.y.toFixed(1));
  thumb.style.opacity = isOff ? "0.35" : "1";

  if (indoor != null) {
    const inPt = polarPoint(indoor, 112, dialMinC, dialMaxC);
    $("dialCurrentDot").setAttribute("cx", inPt.x.toFixed(1));
    $("dialCurrentDot").setAttribute("cy", inPt.y.toFixed(1));
  }

  $("reasonText").textContent = dec.reasonText || "Active";
  const hasOverride = Boolean(activeRoom.boost || activeRoom.manualHold || activeRoom.openWindow || modeTimerActive);
  $("btnResume").classList.toggle("hidden", !hasOverride);

  if (s.thermal) {
    const ref70 = formatTemp(70, appLoc, { decimals: 0 });
    $("heroEff").textContent = `${s.thermal.estimatedEfficiencyPct ?? "--"}%`;
    $("heroSavings").textContent = s.thermal.estimatedSavingsPct > 0
      ? `~${s.thermal.estimatedSavingsPct}% vs ${ref70}`
      : `Baseline ${ref70}`;
    $("kpiHeatRate").textContent = `${formatDeltaTemp(s.thermal.heatUpRateCPerHour, appLoc, { withUnit: false })}/h`;
    $("kpiHeatN").textContent = `${s.thermal.heatupSamples} learned runs`;
    $("kpiCoolRate").textContent = `${formatDeltaTemp(-Math.abs(Number(s.thermal.coolDownRateCPerHour || 0)), appLoc, { withUnit: false })}/h`;
    $("kpiCoolN").textContent = `${s.thermal.cooldownSamples} learned runs`;
    const bs = s.thermal.boilerSpecs;
    const mod = th.modulation;
    const specPart = bs ? ` · ${bs.minChKw}–${bs.maxChKw} kW ${bs.controlType === "modulating" ? "Modulating" : "Relay TPI"}` : "";
    const modPart = mod && mod.regime !== "off"
      ? ` · Live: ${mod.regimeLabel} (~${Number(mod.estimatedGasKw).toFixed(1)} kW gas)`
      : "";
    $("boilerStrip").textContent =
      `Boiler ${formatTemp(s.thermal.boilerFlowTempC, appLoc, { decimals: 0 })} (return ~${formatTemp(s.thermal.estReturnC, appLoc, { decimals: 0 })} · ${s.thermal.condensingStatus}${specPart})${modPart} · Suggested: ${formatTemp(s.thermal.recommendedFlowC, appLoc, { decimals: 0 })}`;
    renderAdaptivePhysics(s.thermal);
  }
  if (s.summary24h) {
    $("heroComfort").textContent = s.summary24h.comfortScore != null ? `${s.summary24h.comfortScore}/100` : "--";
    const hm = Math.round(s.energy24h?.effectiveBurnerMinutes ?? s.summary24h.heatingMinutes ?? 0);
    $("heroRuntime").textContent = hm >= 60 ? `${Math.floor(hm / 60)}h ${hm % 60}m` : `${hm}m`;
    if (s.summary24h.minIndoorC != null) {
      $("kpiRange").textContent = formatTempRange(s.summary24h.minIndoorC, s.summary24h.maxIndoorC, appLoc, { withUnit: false });
      $("kpiAvg").textContent = `Avg ${formatTemp(s.summary24h.avgIndoorC, appLoc, { withUnit: false })}`;
    }
    if (s.summary24h.avgHumidityPct != null && $("humToggleLabel")) {
      $("humToggleLabel").textContent = `Humidity ${Math.round(s.summary24h.avgHumidityPct)}%`;
    }
  }
  if (s.energy24h) {
    if ($("heroCostSub")) {
      const e24 = s.energy24h;
      const srcPrefix = e24.consumptionSource === "boiler_bus"
        ? "Boiler "
        : (e24.consumptionSource === "hybrid" ? "Mix " : "Est. ");
      const dhwSuffix = e24.dhwKwh != null && Number(e24.dhwKwh) > 0
        ? ` · +${Number(e24.dhwKwh).toFixed(1)} HW`
        : "";
      $("heroCostSub").textContent = `${srcPrefix}${formatCurrency(Number(e24.estCost), appLoc)} · ${Number(e24.estKwh).toFixed(1)} kWh${dhwSuffix}`;
    }
    if (historyRange === "24") {
      renderEnergyCard(s.energy24h, s.energy7d, "24h", s.hddPerformance);
      if (s.smartMeter24h) renderSmartMeterCard(s.smartMeter24h, "24h");
    }
  } else if (s.smartMeter24h && historyRange === "24") {
    renderSmartMeterCard(s.smartMeter24h, "24h");
  }
  if (s.smartMeter24h) {
    updateSmartMeterSettingsBadge(s.smartMeter24h);
  }
  syncExperienceUi();

  const trStrip = $("tariffReplayStrip");
  if (trStrip) {
    const tr = s.tariffReplay;
    const parts = [];
    if (tr?.electricity?.available) {
      parts.push(`Elec best: ${tr.electricity.bestOption}${tr.electricity.potentialAnnualSavingGbp > 0 ? ` (save ~${formatCurrency(tr.electricity.potentialAnnualSavingGbp, appLoc, { decimals: 0 })}/yr)` : ""}`);
    }
    if (tr?.gas?.available && tr.gas.diffGbp != null) {
      const diff = Number(tr.gas.diffGbp || 0);
      parts.push(`Gas vs Price Cap: ${diff <= 0 ? `${formatCurrency(Math.abs(diff), appLoc)} below` : `${formatCurrency(diff, appLoc)} above`} (7d)`);
    } else if (tr?.gas?.available && tr.gas.currentGbp != null) {
      parts.push(`Gas 7d: ${formatCurrency(tr.gas.currentGbp, appLoc)}`);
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
  if (simSlider && s.thermal) {
    if (document.activeElement !== simSlider && s.thermal.boilerFlowTempC && !simSlider.dataset.touched) {
      simSlider.value = String(Math.round(s.thermal.boilerFlowTempC));
    }
    const simKey = `${simSlider.value}:${s.thermal.boilerFlowTempC}:${s.thermal.derivedHtcWPerK}`;
    if (simKey !== lastFlowSimKey && $("tab-history")?.classList.contains("active")) {
      lastFlowSimKey = simKey;
      scheduleFlowSimulation(true);
    }
  }

  renderAirHealth(activeRoom.airHealth || s.airHealth);
  const boostModel = buildAdaptiveBoostPresets(s, activeRoom);
  $("boostMeta").textContent = activeRoom.boost
    ? `Active: ${activeRoom.boost.label}`
    : boostModel.metaLabel;
  const boostRow = $("boostChipRow");
  if (boostRow) {
    const btns = [...boostRow.querySelectorAll(".chip-btn")];
    boostModel.presets.forEach((preset, idx) => {
      const btn = btns[idx];
      if (!btn) return;
      btn.dataset.boostMin = String(preset.minutes);
      if (preset.targetC != null) {
        btn.dataset.boostTarget = String(preset.targetC);
        delete btn.dataset.boostDelta;
      } else {
        btn.dataset.boostDelta = String(preset.deltaC ?? 1.0);
        delete btn.dataset.boostTarget;
      }
      btn.dataset.boostToast = preset.toastText;
      btn.title = preset.title;
      const strongEl = btn.querySelector("strong");
      const spanEl = btn.querySelector("span");
      if (strongEl && strongEl.textContent !== preset.primaryLabel) strongEl.textContent = preset.primaryLabel;
      if (spanEl && spanEl.textContent !== preset.subLabel) spanEl.textContent = preset.subLabel;
    });
  }

  const activeMode = s.config?.mode?.activeMode || "auto";
  document.querySelectorAll("#modeSegmented button").forEach((b) => {
    const active = b.dataset.mode === activeMode;
    b.classList.toggle("active", active);
    b.setAttribute("aria-checked", String(active));
  });
  syncRovingTabindex($("modeSegmented"));
  const timerBox = $("modeTimerBox");
  if (timerBox) {
    const showTimer = activeMode === "eco" || activeMode === "off";
    timerBox.classList.toggle("hidden", !showTimer);
    if (showTimer) {
      const modeTitle = activeMode === "eco" ? "Eco" : "Off";
      if ($("modeTimerLabel")) $("modeTimerLabel").textContent = `Keep ${modeTitle} active for:`;
      if ($("modeTimerStatus")) {
        $("modeTimerStatus").textContent = modeTimerActive
          ? `Resumes Auto at ${formatHomeTime(modeUntilMs, tz)} · ${modeRemShort} left`
          : "Until changed";
      }
      const nextBlkStart = dec.details?.sched?.nextBlock?.start;
      if ($("modeDurNextBtn")) {
        $("modeDurNextBtn").textContent = nextBlkStart ? `Until ${nextBlkStart}` : "Next block";
      }
      if (!modeTimerActive) {
        activeModeDurationChoice = null;
      } else if (activeModeDurationChoice && activeModeDurationChoice.untilRaw && activeModeDurationChoice.untilRaw !== modeUntilRaw) {
        activeModeDurationChoice = null;
      }
      let matchedDurKey = !modeTimerActive ? "0" : (activeModeDurationChoice?.key || null);
      if (modeTimerActive && !matchedDurKey) {
        if (nextBlkStart && formatHomeTime(modeUntilMs, tz) === nextBlkStart) {
          matchedDurKey = "next";
        } else if (modeRemMin != null) {
          const presetMins = [60, 120, 180, 360];
          const hit = presetMins.find((m) => Math.abs(modeRemMin - m) <= 2);
          if (hit) matchedDurKey = String(hit);
        }
      }
      document.querySelectorAll("#modeDurationRow .mode-dur-btn").forEach((b) => {
        const isActive = matchedDurKey != null && b.dataset.modeDur === matchedDurKey;
        b.classList.toggle("active", isActive);
        b.setAttribute("aria-pressed", String(isActive));
      });
      const untilInp = $("modeUntilInput");
      if (untilInp && document.activeElement !== untilInp) {
        untilInp.value = modeTimerActive ? toHomeDateTimeInputValue(modeUntilRaw, tz) : "";
      }
      $("btnClearModeUntil")?.classList.toggle("hidden", !modeTimerActive);
    }
  }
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
      inp.value = toHomeDateTimeInputValue(retIso, tz);
    }
  }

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

  if ($("sensorsInventoryStrip")) {
    const sens = s.sensors || [];
    $("sensorsInventoryStrip").textContent = sens.length
      ? `Discovered sensors: ${sens.map((x) => `Node ${x.nodeId} ${x.name} (${x.temperatureC != null ? formatTemp(x.temperatureC, appLoc) : "offline"}${x.stale ? ", stale" : ""}${x.isPassiveSensor ? ", sensor" : ""})`).join(" · ")}`
      : "Discovered sensors: none paired yet";
  }

  $("weatherCardTitle").textContent = `${loc.postcode || loc.city || "Local"} Weather · Thermal Model`;
  if (w?.current) {
    $("weatherCond").innerHTML = renderWeatherConditionHtml(w.current.condition);
    $("outTemp").textContent = w.current.tempC != null ? formatTemp(w.current.tempC, appLoc) : `--°${appLoc.tempUnit}`;
    $("outFeels").textContent = `Feels ${w.current.apparentC != null ? formatTemp(w.current.apparentC, appLoc, { withUnit: false }) : "--°"}`;
    $("outWind").textContent = `${Math.round(w.current.windKmh || 0)} km/h ${w.current.windCompass || ""}`;
    $("windLoss").textContent = `Loss ×${w.exposure?.windHeatLossMultiplier ?? 1}`;
    const solVal = w.exposure?.currentTiltedWm2 ?? w.current.directWm2 ?? 0;
    $("outSolar").textContent = `${Math.round(solVal)} W/m²`;
    $("solarStatus").textContent = w.exposure?.solarGainActive ? "Facade solar active" : "No solar trim";

    if (Array.isArray(w.upcoming) && w.upcoming.length > 0) {
      $("forecastStrip").innerHTML = w.upcoming.slice(0, 12).map((u) => {
        const hh = u.ts ? formatHomeTime(u.ts, tz) : (u.time || "").slice(11, 16);
        const tOut = u.temp_c != null ? formatTemp(u.temp_c, appLoc, { decimals: 0, withUnit: false }) : "--°";
        return `
          <div class="fc-item">
            <div class="fc-time">${escapeHtml(hh)}</div>
            <div class="fc-temp">${escapeHtml(tOut)}</div>
            <div class="fc-meta">${Math.round(u.wind_kmh || 0)} km/h</div>
            <div class="fc-meta">${Math.round(u.direct_radiation || 0)} W</div>
          </div>`;
      }).join("");
    } else if ($("forecastStrip")) {
      $("forecastStrip").innerHTML = `<div class="muted" style="font-size:12px;">Waiting for 12-hour forecast… Check Location in Settings if this persists.</div>`;
    }
  } else if ($("forecastStrip")) {
    $("forecastStrip").innerHTML = `<div class="muted" style="font-size:12px;">Waiting for local weather forecast… Set your postcode or city in Settings → Location.</div>`;
  }

  const sched = dec.details?.sched;
  const preheat = dec.details?.preheatInfo;
  if (preheat) {
    const fcNote = preheat.weatherSource === "forecast" && preheat.forecastTempC != null
      ? ` · fcst ${formatTemp(preheat.forecastTempC, appLoc)}`
      : "";
    $("preheatStrip").textContent =
      `Next: ${preheat.nextLabel} (${formatTemp(preheat.nextTargetC, appLoc, { decimals: tgtDecimals })} at ${preheat.nextStart}) · Adaptive pre-heat ~${preheat.requiredLeadMin}m early (${formatDeltaTemp(preheat.effectiveRateCPerHr, appLoc, { signed: false })}/h${fcNote})`;
  } else if (sched?.nextBlock) {
    $("preheatStrip").textContent =
      `Next: ${sched.nextBlock.label} (${formatTemp(sched.nextBlock.targetC, appLoc, { decimals: tgtDecimals })} at ${sched.nextBlock.start}, in ${Math.floor(sched.minutesUntilNext / 60)}h ${sched.minutesUntilNext % 60}m)`;
  }

  const presenceDevices = p.devices || [];
  $("presenceList").innerHTML = presenceDevices.length > 0
    ? presenceDevices.map((d) => {
      const dotClass = (d.online || d.withinGrace) ? "online" : "offline";
      const statusLabel = d.online
        ? `Connected (${d.method || "Wi-Fi"})`
        : d.withinGrace
          ? `Grace period · seen ${timeAgo(d.lastSeenAt)}`
          : `Away · last seen ${timeAgo(d.lastSeenAt)}`;
      return `
        <div class="phone-row">
          <div class="phone-left">
            <span class="status-dot ${dotClass}" aria-hidden="true"></span>
            <div>
              <div><strong>${escapeHtml(d.name)}</strong></div>
              <div class="phone-meta">${escapeHtml(statusLabel)}</div>
            </div>
          </div>
          <div class="phone-meta">${escapeHtml(d.lastIp || d.ip || d.mdnsMatch || "Unset")}</div>
        </div>`;
    }).join("")
    : `<div class="muted" style="font-size:12px;">No Wi-Fi phones configured yet. Add a phone in Settings → Wi-Fi Presence Phones.</div>`;

  const forceVal = p.forced || "auto";
  document.querySelectorAll("#presenceSegmented button").forEach((b) => {
    const active = b.dataset.presence === forceVal;
    b.classList.toggle("active", active);
    b.setAttribute("aria-checked", String(active));
  });
  syncRovingTabindex($("presenceSegmented"));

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
  const hasDirtyRoomCard = Boolean($("roomsEditor")?.querySelector('[data-room-dirty="1"]'));
  if (!activeInput?.closest("#roomsEditor") && !hasDirtyRoomCard) {
    renderRoomsEditor(s);
  }
  const hasDirtyBindingCard = Boolean($("bindingsEditor")?.querySelector('[data-binding-dirty="1"]'));
  if (!activeInput?.closest("#bindingsEditor") && !hasDirtyBindingCard) {
    renderBindingsEditor(s);
  }
  if (!dirtySections.has("settings") && !activeInput?.closest("#daySensorsChecklist, #nightSensorsChecklist")) {
    renderSensorChecklists(s);
  }
  renderV3Panels(s);
}

// --- 4-Step Universal Setup Wizard, HA Discovery & Demo Mode Exit ---
const WIZ_STEP_SUBTITLES = {
  1: "Step 1 of 4 · Connect your thermostat(s)",
  2: "Step 2 of 4 · Heating system & home envelope",
  3: "Step 3 of 4 · Optional live bridges (1-tap skip)",
  4: "Step 4 of 4 · Location, units & tariff",
};

function setWizardStep(stepNum) {
  const n = Math.max(1, Math.min(4, Number(stepNum) || 1));
  wizardCurrentStep = n;
  for (let i = 1; i <= 4; i++) {
    $(`wizStep${i}`)?.classList.toggle("hidden", i !== n);
  }
  if ($("wizStepBadge")) $("wizStepBadge").textContent = `Step ${n} / 4`;
  if ($("wizStepSubtitle")) $("wizStepSubtitle").textContent = WIZ_STEP_SUBTITLES[n] || "";
  document.querySelectorAll("#wizStepper [data-wiz-step]").forEach((btn) => {
    const idx = Number(btn.dataset.wizStep);
    btn.classList.toggle("active", idx === n);
    btn.classList.toggle("done", idx < n);
    btn.setAttribute("aria-selected", String(idx === n));
  });
}

function setWizardDriver(driverName) {
  const drv = ["ha_climate", "matter", "mqtt_climate", "simulated"].includes(driverName) ? driverName : "matter";
  wizardSelectedDriver = drv;
  document.querySelectorAll("#wizDriverGroup [data-wiz-driver]").forEach((btn) => {
    const match = btn.dataset.wizDriver === drv;
    btn.classList.toggle("active", match);
    btn.setAttribute("aria-checked", String(match));
  });
  $("wizPanelHa")?.classList.toggle("hidden", drv !== "ha_climate");
  $("wizPanelMatter")?.classList.toggle("hidden", drv !== "matter");
  $("wizPanelMqtt")?.classList.toggle("hidden", drv !== "mqtt_climate");
  $("wizPanelDemo")?.classList.toggle("hidden", drv !== "simulated");
}

function syncWizBoilerBusFields() {
  const proto = $("wizBoilerBusProto")?.value || "ems_esp";
  const lbl = $("wizBoilerEndpointLabelText");
  const inp = $("wizBoilerBusEndpoint");
  if (proto === "ha_heat_source") {
    if (lbl) lbl.textContent = "Flow Temp Entity (HA)";
    if (inp) inp.placeholder = "sensor.hp_flow_temp";
  } else if (proto === "ebusd") {
    if (lbl) lbl.textContent = "eBUSd HTTP URL or MQTT Prefix";
    if (inp) inp.placeholder = "http://192.168.1.50:8889 or ebusd";
  } else if (proto === "generic_json") {
    if (lbl) lbl.textContent = "Local Bridge Base URL";
    if (inp) inp.placeholder = "http://192.168.1.50";
  } else if (proto === "opentherm") {
    if (lbl) lbl.textContent = "OpenTherm Gateway Base URL";
    if (inp) inp.placeholder = "http://192.168.1.51";
  } else {
    if (lbl) lbl.textContent = "EMS-ESP Base URL";
    if (inp) inp.placeholder = "http://192.168.1.50";
  }
}

function syncWizMeterFields() {
  const mt = $("wizMeterType")?.value || "none";
  const showFields = mt === "ha_energy" || mt === "generic_mqtt_meter";
  $("wizMeterFields")?.classList.toggle("hidden", !showFields);
  const hintEl = $("wizMeterHint");
  if (mt === "ha_energy") {
    if ($("wizMeterGasLabelText")) $("wizMeterGasLabelText").textContent = "Gas Sensor Entity";
    if ($("wizMeterElecLabelText")) $("wizMeterElecLabelText").textContent = "Electricity Sensor Entity";
    if ($("wizMeterGasInput")) $("wizMeterGasInput").placeholder = "sensor.gas_meter_m3";
    if ($("wizMeterElecInput")) $("wizMeterElecInput").placeholder = "sensor.grid_import_kwh";
    hintEl?.classList.add("hidden");
  } else if (mt === "generic_mqtt_meter") {
    if ($("wizMeterGasLabelText")) $("wizMeterGasLabelText").textContent = "Gas MQTT Topic";
    if ($("wizMeterElecLabelText")) $("wizMeterElecLabelText").textContent = "Electricity MQTT Topic";
    if ($("wizMeterGasInput")) $("wizMeterGasInput").placeholder = "dsmr/reading/gas_delivered";
    if ($("wizMeterElecInput")) $("wizMeterElecInput").placeholder = "shellies/em/0/total";
    hintEl?.classList.add("hidden");
  } else if (mt === "glowmarkt") {
    if (hintEl) {
      hintEl.textContent = "UK Hildebrand Bright / Glowmarkt credentials can be entered in Settings → UK Smart Meters (Bright / DCC) right after setup.";
      hintEl.classList.remove("hidden");
    }
  } else {
    hintEl?.classList.add("hidden");
  }
}

async function ensureExitDemoBeforeRealHardware(nextDriver) {
  if (!state?.demoMode) return true;
  const confirmed = await openConfirmModal({
    title: "Exit Demo Mode & Reset Demo Data",
    body: "Connecting real hardware will exit Demo Mode and cleanly clear simulated readings, EKF state, boiler telemetry, and thermal samples while preserving your schedules and location. Continue?",
    confirmLabel: "Reset Demo & Continue",
    danger: true,
  });
  if (!confirmed) return false;
  const exitRes = await api("POST", "/api/setup/exit-demo", { nextDriver });
  selectedNodeId = null;
  renderStatus(exitRes.status);
  return true;
}

function prefillWizardFromConfig(cfg) {
  if (!cfg) return;
  const fp = cfg.flatProfile || {};
  const en = cfg.energy || {};
  const loc = cfg.locale || {};
  const geo = cfg.location || {};
  const haCfg = cfg.bridges?.ha || {};
  const mqCfg = cfg.bridges?.mqtt || {};
  const bbCfg = cfg.bridges?.boilerBus || {};
  const haEnCfg = cfg.bridges?.haEnergy || {};
  const mqMetCfg = cfg.bridges?.genericMqttMeter || {};
  if ($("wizHaUrl") && haCfg.baseUrl) $("wizHaUrl").value = haCfg.baseUrl;
  if ($("wizMqttHost") && mqCfg.host) $("wizMqttHost").value = mqCfg.host;
  if ($("wizMqttPort") && mqCfg.port) $("wizMqttPort").value = mqCfg.port;
  if ($("wizMqttUser") && mqCfg.username) $("wizMqttUser").value = mqCfg.username;
  if ($("wizHeatingSource")) $("wizHeatingSource").value = en.heatingSource || "gas_boiler";
  if ($("wizBoilerPreset")) {
    const savedPreset = en.boiler?.preset;
    const isFreshDefault = Boolean(state?.needsSetup && (!savedPreset || savedPreset === "worcester_greenstar_4000_25"));
    $("wizBoilerPreset").value = isFreshDefault ? "generic_combi_24" : (savedPreset || "generic_combi_24");
  }
  if ($("wizAreaM2") && fp.floorAreaM2) $("wizAreaM2").value = fp.floorAreaM2;
  if ($("wizWallConstruction") && fp.wallConstruction) $("wizWallConstruction").value = fp.wallConstruction;
  if ($("wizFlowTempC") && fp.boilerFlowTempC) $("wizFlowTempC").value = fp.boilerFlowTempC;
  if ($("wizBoilerBusEnable")) $("wizBoilerBusEnable").checked = Boolean(bbCfg.enabled);
  if ($("wizBoilerBusProto") && bbCfg.protocol) $("wizBoilerBusProto").value = bbCfg.protocol;
  if ($("wizBoilerBusEndpoint")) {
    if (bbCfg.protocol === "ha_heat_source") {
      $("wizBoilerBusEndpoint").value = bbCfg.haEntities?.flowTempEntity || "";
    } else if (bbCfg.protocol === "ebusd" && bbCfg.transport === "mqtt") {
      $("wizBoilerBusEndpoint").value = bbCfg.ebusdTopicPrefix || "ebusd";
    } else if (bbCfg.baseUrl) {
      $("wizBoilerBusEndpoint").value = bbCfg.baseUrl;
    }
  }
  syncWizBoilerBusFields();
  if ($("wizMeterType")) {
    if (haEnCfg.enabled) {
      $("wizMeterType").value = "ha_energy";
      if ($("wizMeterGasInput")) $("wizMeterGasInput").value = haEnCfg.gasEntityId || "";
      if ($("wizMeterElecInput")) $("wizMeterElecInput").value = haEnCfg.elecEntityId || "";
    } else if (mqMetCfg.enabled) {
      $("wizMeterType").value = "generic_mqtt_meter";
      if ($("wizMeterGasInput")) $("wizMeterGasInput").value = mqMetCfg.gasTopic || "";
      if ($("wizMeterElecInput")) $("wizMeterElecInput").value = mqMetCfg.elecTopic || "";
    } else if (cfg.smartMeter?.enabled) {
      $("wizMeterType").value = "glowmarkt";
    }
  }
  syncWizMeterFields();
  if ($("wizCurrency")) $("wizCurrency").value = loc.currency || "GBP";
  if ($("wizTempUnit")) $("wizTempUnit").value = loc.tempUnit || "C";
  if ($("wizTariffMode")) $("wizTariffMode").value = en.tariffMode || "fixed";
  if ($("wizUnitRate") && en.unitRatePence != null) $("wizUnitRate").value = en.unitRatePence;
  if ($("wizLocQuery") && (geo.postcode || geo.city)) $("wizLocQuery").value = geo.postcode || geo.city;
}

async function discoverHaEntitiesInto(listElId, { onPick, saveUrlId = null, saveTokenId = null } = {}) {
  const listEl = $(listElId);
  if (!listEl) return;
  listEl.classList.remove("hidden");
  listEl.innerHTML = `<div class="muted" style="font-size:12px;">Discovering Home Assistant entities…</div>`;
  try {
    if (saveUrlId || saveTokenId) {
      const haUrl = saveUrlId ? $(saveUrlId)?.value.trim() : "";
      const haTok = saveTokenId ? $(saveTokenId)?.value.trim() : "";
      if (haUrl || haTok) {
        const cfgRes = await api("PUT", "/api/config", {
          bridges: {
            ha: {
              enabled: true,
              ...(haUrl ? { baseUrl: haUrl } : {}),
              ...(haTok ? { token: haTok } : {}),
            },
          },
        });
        if (cfgRes?.status) renderStatus(cfgRes.status);
      }
    }
    const resp = await api("GET", "/api/bridges/ha/entities?domains=climate,sensor");
    const entities = Array.isArray(resp?.entities) ? resp.entities : [];
    const climateAndSensors = entities.filter((ent) => ent.domain === "climate" || ent.domain === "sensor");
    if (climateAndSensors.length === 0) {
      listEl.innerHTML = `<div class="muted" style="font-size:12px;">No climate.* or sensor.* entities returned. Verify Home Assistant URL/token and try again.</div>`;
      return;
    }
    const isRoomClimateSensor = (ent) => {
      const dc = String(ent.attributes?.device_class || "").toLowerCase();
      const unit = String(ent.unit || ent.attributes?.unit_of_measurement || "").trim();
      return dc === "temperature" || dc === "humidity" || /°\s*[cf]\b/i.test(unit);
    };
    const climates = climateAndSensors.filter((ent) => ent.domain === "climate");
    const allSensors = climateAndSensors.filter((ent) => ent.domain === "sensor");
    const prioritizedSensors = [
      ...allSensors.filter(isRoomClimateSensor),
      ...allSensors.filter((ent) => !isRoomClimateSensor(ent)),
    ].slice(0, 40);
    const sorted = [...climates, ...prioritizedSensors];
    listEl.innerHTML = sorted.map((ent) => {
      const fname = ent.name || ent.entityId;
      const meta = ent.domain === "climate"
        ? `${ent.state || "unknown"}${ent.attributes?.current_temperature != null ? ` · ${ent.attributes.current_temperature}°` : ""}`
        : `${ent.state || ""}${ent.unit ? ` ${ent.unit}` : ""}`;
      return `<button type="button" class="wiz-entity-chip" data-pick-entity="${escapeHtml(ent.entityId)}" data-pick-name="${escapeHtml(fname)}" data-pick-domain="${escapeHtml(ent.domain)}">
        <span><strong>${escapeHtml(fname)}</strong><br/><small>${escapeHtml(ent.entityId)}</small></span>
        <small>${escapeHtml(meta)}</small>
      </button>`;
    }).join("");
    listEl.querySelectorAll("[data-pick-entity]").forEach((btn) => {
      btn.addEventListener("click", () => {
        onPick?.({
          entityId: btn.dataset.pickEntity,
          name: btn.dataset.pickName,
          domain: btn.dataset.pickDomain,
        });
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="muted" style="font-size:12px;color:var(--red);">Discovery failed: ${escapeHtml(err.message)}</div>`;
  }
}

document.querySelectorAll("#wizStepper [data-wiz-step]").forEach((btn) => {
  btn.addEventListener("click", () => setWizardStep(Number(btn.dataset.wizStep)));
});
document.querySelectorAll("#wizDriverGroup [data-wiz-driver]").forEach((btn) => {
  btn.addEventListener("click", () => setWizardDriver(btn.dataset.wizDriver));
});
$("btnWizClose")?.addEventListener("click", () => {
  wizardManualOpen = false;
  $("setupWizardCard")?.classList.add("hidden");
});
$("btnOpenSetupWizard")?.addEventListener("click", () => {
  wizardManualOpen = true;
  wizardPrefilledOnce = true;
  prefillWizardFromConfig(state?.config || editConfig);
  setWizardStep(1);
  if (state?.haAddonMode) setWizardDriver("ha_climate");
  else if (state?.thermostatDriver && state.thermostatDriver !== "hybrid") setWizardDriver(state.thermostatDriver);
  switchTab("home");
  $("setupWizardCard")?.classList.remove("hidden");
});

$("btnWizHaDiscover")?.addEventListener("click", async () => {
  await withPendingButton($("btnWizHaDiscover"), async () => {
    await discoverHaEntitiesInto("wizHaEntitiesList", {
      saveUrlId: "wizHaUrl",
      saveTokenId: "wizHaToken",
      onPick: ({ entityId, name }) => {
        if ($("wizHaEntityId")) $("wizHaEntityId").value = entityId;
        if ($("wizHaRoomName") && name) $("wizHaRoomName").value = name;
        showToast(`Selected ${entityId}`);
      },
    });
  });
});

$("btnWizHaConnect")?.addEventListener("click", async () => {
  const entityId = $("wizHaEntityId")?.value.trim().toLowerCase() || "";
  const roomName = $("wizHaRoomName")?.value.trim() || "Living Room";
  const overrideMode = $("wizHaOverrideMode")?.value || "manual_hold";
  const stEl = $("wizHaStatus");
  if (!entityId || !entityId.includes(".")) return showToast("Enter a valid HA entity ID (e.g. climate.living_room)");
  await withPendingButton($("btnWizHaConnect"), async () => {
    try {
      if (!(await ensureExitDemoBeforeRealHardware("ha_climate"))) return;
      const haUrl = $("wizHaUrl")?.value.trim() || "";
      const haTok = $("wizHaToken")?.value.trim() || "";
      await api("PUT", "/api/config", {
        bridges: {
          ha: {
            enabled: true,
            ...(haUrl ? { baseUrl: haUrl } : {}),
            ...(haTok ? { token: haTok } : {}),
          },
        },
      });
      const res = await api("POST", "/api/thermostat/bindings", {
        driver: "ha_climate",
        binding: {
          driver: "ha_climate",
          externalId: entityId,
          name: roomName,
          role: entityId.startsWith("sensor.") ? "sensor" : "thermostat",
          externalOverrideMode: overrideMode,
        },
      });
      if (stEl) {
        stEl.classList.remove("hidden");
        stEl.textContent = `Connected ${roomName} (${entityId})!`;
      }
      // Keep the 4-step wizard open as needsSetup transitions true -> false so user completes Steps 2-4
      wizardManualOpen = true;
      renderStatus(res.status);
      prefillWizardFromConfig(res.status?.config || state?.config);
      showToast(`Connected ${roomName}`);
      setWizardStep(2);
    } catch (err) {
      if (stEl) {
        stEl.classList.remove("hidden");
        stEl.textContent = `Connection failed: ${err.message}`;
      }
      showToast(err.message);
    }
  });
});

$("btnWizMqttConnect")?.addEventListener("click", async () => {
  const topic = $("wizMqttTopic")?.value.trim() || "";
  const roomName = $("wizMqttRoomName")?.value.trim() || "Living Room";
  const preset = $("wizMqttPreset")?.value || "zigbee2mqtt_trv";
  const overrideMode = $("wizMqttOverrideMode")?.value || "manual_hold";
  const host = $("wizMqttHost")?.value.trim() || "127.0.0.1";
  const port = Number($("wizMqttPort")?.value || 1883);
  const username = $("wizMqttUser")?.value.trim() || "";
  const password = $("wizMqttPass")?.value || "";
  const stEl = $("wizMqttStatus");
  if (!topic) return showToast("Enter your MQTT device topic (e.g. zigbee2mqtt/living_room_trv)");
  await withPendingButton($("btnWizMqttConnect"), async () => {
    try {
      if (!(await ensureExitDemoBeforeRealHardware("mqtt_climate"))) return;
      await api("PUT", "/api/config", {
        bridges: {
          mqtt: {
            enabled: true,
            host,
            port: Number.isFinite(port) ? port : 1883,
            username,
            ...(password ? { password } : {}),
          },
        },
      });
      const res = await api("POST", "/api/thermostat/bindings", {
        driver: "mqtt_climate",
        binding: {
          driver: "mqtt_climate",
          preset,
          externalId: topic,
          baseTopic: topic,
          name: roomName,
          role: "thermostat",
          externalOverrideMode: overrideMode,
        },
      });
      if (stEl) {
        stEl.classList.remove("hidden");
        stEl.textContent = `Connected ${roomName} via MQTT (${topic})!`;
      }
      wizardManualOpen = true;
      renderStatus(res.status);
      prefillWizardFromConfig(res.status?.config || state?.config);
      showToast(`Connected ${roomName} (MQTT)`);
      setWizardStep(2);
    } catch (err) {
      if (stEl) {
        stEl.classList.remove("hidden");
        stEl.textContent = `Connection failed: ${err.message}`;
      }
      showToast(err.message);
    }
  });
});

$("btnWizStartDemo")?.addEventListener("click", async () => {
  const stEl = $("wizDemoStatus");
  if (!state?.demoMode && (state?.rooms?.length || 0) > 0) {
    const confirmed = await openConfirmModal({
      title: "Switch Live Home to Demo Mode?",
      body: "You already have physical thermostat(s) configured. Exiting Demo Mode later clears telemetry tables (readings, EKF state, boiler telemetry, thermal samples). Continue?",
      confirmLabel: "Start Demo Mode",
      danger: true,
    });
    if (!confirmed) return;
  }
  await withPendingButton($("btnWizStartDemo"), async () => {
    try {
      const res = await api("POST", "/api/thermostat/bindings", {
        driver: "simulated",
        binding: {
          driver: "simulated",
          externalId: "sim:living_room",
          name: "Living Room (Demo)",
          role: "thermostat",
        },
      });
      if (stEl) {
        stEl.classList.remove("hidden");
        stEl.textContent = "Demo Mode started! You can exit & wipe simulated telemetry anytime from the top banner.";
      }
      wizardManualOpen = false;
      renderStatus(res.status);
      showToast("Demo Mode active");
    } catch (err) {
      if (stEl) {
        stEl.classList.remove("hidden");
        stEl.textContent = `Demo start failed: ${err.message}`;
      }
      showToast(err.message);
    }
  });
});

$("btnExitDemoMode")?.addEventListener("click", async () => {
  const confirmed = await openConfirmModal({
    title: "Switch to Real Hardware & Reset Demo Data",
    body: "Exit Demo Mode and cleanly clear all simulated readings, EKF state, boiler telemetry, and thermal samples? Your schedules, location, and preferences will be preserved.",
    confirmLabel: "Reset Demo & Configure Real Hardware",
    danger: true,
  });
  if (!confirmed) return;
  await withPendingButton($("btnExitDemoMode"), async () => {
    try {
      const nextDriver = state?.haAddonMode ? "ha_climate" : "matter";
      const res = await api("POST", "/api/setup/exit-demo", { nextDriver });
      selectedNodeId = null;
      wizardManualOpen = true;
      setWizardStep(1);
      setWizardDriver(nextDriver);
      renderStatus(res.status);
      prefillWizardFromConfig(res.status?.config || state?.config);
      showToast("Demo data cleared — ready for real hardware");
    } catch (err) {
      showToast(err.message);
    }
  });
});

$("btnWizNext1")?.addEventListener("click", () => {
  prefillWizardFromConfig(state?.config || editConfig);
  setWizardStep(2);
});
$("btnWizBack2")?.addEventListener("click", () => setWizardStep(1));
$("wizHeatingSource")?.addEventListener("change", (e) => {
  const hs = e.target.value;
  if ($("wizBoilerPreset")) {
    if (hs === "heat_pump") {
      $("wizBoilerPreset").value = "generic_ashp_7";
      if ($("wizFlowTempC")) $("wizFlowTempC").value = 42;
    } else if (hs === "electric_direct") {
      $("wizBoilerPreset").value = "generic_electric_panel";
    } else {
      $("wizBoilerPreset").value = "generic_combi_24";
      if ($("wizFlowTempC")) $("wizFlowTempC").value = 55;
    }
  }
});
$("wizBoilerPreset")?.addEventListener("change", (e) => {
  const p = UI_BOILER_PRESETS[e.target.value];
  if (p?.heatingSource && $("wizHeatingSource")) {
    $("wizHeatingSource").value = p.heatingSource;
    if (p.heatingSource === "heat_pump" && $("wizFlowTempC")) $("wizFlowTempC").value = 42;
    else if (p.heatingSource === "gas_boiler" && $("wizFlowTempC") && Number($("wizFlowTempC").value) < 48) {
      $("wizFlowTempC").value = 55;
    }
  }
});
$("btnWizNext2")?.addEventListener("click", async () => {
  await withPendingButton($("btnWizNext2"), async () => {
    try {
      const hs = $("wizHeatingSource")?.value || "gas_boiler";
      const preset = $("wizBoilerPreset")?.value || "generic_combi_24";
      const pDef = UI_BOILER_PRESETS[preset] || {};
      const area = Number($("wizAreaM2")?.value || 65);
      const wall = $("wizWallConstruction")?.value || "insulated";
      const flowC = Number($("wizFlowTempC")?.value || 55);
      const res = await api("PUT", "/api/config", {
        flatProfile: {
          floorAreaM2: Number.isFinite(area) ? area : 65,
          wallConstruction: wall,
          boilerFlowTempC: Number.isFinite(flowC) ? flowC : 55,
        },
        energy: {
          heatingSource: hs,
          boiler: {
            preset,
            ...(pDef.minChKw != null ? { minChKw: pDef.minChKw } : {}),
            ...(pDef.maxChKw != null ? { maxChKw: pDef.maxChKw } : {}),
            ...(pDef.maxDhwKw != null ? { maxDhwKw: pDef.maxDhwKw } : {}),
          },
        },
      });
      renderStatus(res.status);
      setWizardStep(3);
    } catch (err) {
      showToast(err.message);
    }
  });
});

$("wizBoilerBusProto")?.addEventListener("change", syncWizBoilerBusFields);
$("wizMeterType")?.addEventListener("change", syncWizMeterFields);

$("btnWizBack3")?.addEventListener("click", () => setWizardStep(2));
$("btnWizSkip3")?.addEventListener("click", () => setWizardStep(4));
$("btnWizNext3")?.addEventListener("click", async () => {
  await withPendingButton($("btnWizNext3"), async () => {
    try {
      const bridgesPatch = {};
      let needsHaAddonEnable = false;
      if ($("wizBoilerBusEnable")?.checked) {
        const proto = $("wizBoilerBusProto")?.value || "ems_esp";
        const endpoint = $("wizBoilerBusEndpoint")?.value.trim() || "";
        const isHttpUrl = /^https?:\/\//i.test(endpoint);
        const transport = proto === "ha_heat_source"
          ? "ha"
          : (proto === "ebusd" ? (isHttpUrl ? "http" : "mqtt") : "http");
        bridgesPatch.boilerBus = {
          enabled: true,
          protocol: proto,
          transport,
          autoModulateFlow: false,
          ...(transport === "http" && endpoint ? { baseUrl: endpoint } : {}),
          ...(proto === "ebusd" && transport === "mqtt" && endpoint ? { ebusdTopicPrefix: endpoint } : {}),
          ...(proto === "ha_heat_source" && endpoint ? { haEntities: { flowTempEntity: endpoint.toLowerCase() } } : {}),
        };
        if (proto === "ha_heat_source") needsHaAddonEnable = true;
      }
      const mt = $("wizMeterType")?.value || "none";
      const gasVal = $("wizMeterGasInput")?.value.trim() || "";
      const elecVal = $("wizMeterElecInput")?.value.trim() || "";
      if (mt === "ha_energy" && (gasVal || elecVal)) {
        bridgesPatch.haEnergy = {
          enabled: true,
          ...(gasVal ? { gasEntityId: gasVal.toLowerCase() } : {}),
          ...(elecVal ? { elecEntityId: elecVal.toLowerCase() } : {}),
        };
        needsHaAddonEnable = true;
      } else if (mt === "generic_mqtt_meter" && (gasVal || elecVal)) {
        bridgesPatch.genericMqttMeter = {
          enabled: true,
          ...(gasVal ? { gasTopic: gasVal } : {}),
          ...(elecVal ? { elecTopic: elecVal } : {}),
        };
      }
      if (needsHaAddonEnable && state?.haAddonMode && !state?.config?.bridges?.ha?.enabled) {
        bridgesPatch.ha = { enabled: true };
      }
      if (Object.keys(bridgesPatch).length > 0) {
        const res = await api("PUT", "/api/config", { bridges: bridgesPatch });
        renderStatus(res.status);
      }
      setWizardStep(4);
    } catch (err) {
      showToast(err.message);
    }
  });
});

$("btnWizBack4")?.addEventListener("click", () => setWizardStep(3));
$("btnWizLookupLoc")?.addEventListener("click", async () => {
  const q = $("wizLocQuery")?.value.trim() || "";
  if (!q) return showToast("Enter a city or postcode");
  await withPendingButton($("btnWizLookupLoc"), async () => {
    try {
      const geo = await api("POST", "/api/location/lookup", { query: q });
      wizardResolvedLocation = {
        city: geo.city,
        postcode: geo.postcode,
        latitude: geo.latitude,
        longitude: geo.longitude,
        timezone: geo.timezone,
      };
      if (geo.suggestedCurrency && $("wizCurrency")) $("wizCurrency").value = geo.suggestedCurrency;
      if (geo.suggestedTempUnit && $("wizTempUnit")) $("wizTempUnit").value = geo.suggestedTempUnit;
      if (geo.suggestedTariffMode && $("wizTariffMode")) $("wizTariffMode").value = geo.suggestedTariffMode;
      const box = $("wizLocResolved");
      if (box) {
        box.classList.remove("hidden");
        box.textContent = `${geo.city} (${geo.timezone}) · Suggested ${geo.suggestedCurrency || "EUR"} & °${geo.suggestedTempUnit || "C"}`;
      }
    } catch (err) {
      showToast(err.message);
    }
  });
});

$("btnWizFinish")?.addEventListener("click", async () => {
  await withPendingButton($("btnWizFinish"), async () => {
    try {
      const currency = $("wizCurrency")?.value || "GBP";
      const tempUnit = $("wizTempUnit")?.value || "C";
      const tariffMode = $("wizTariffMode")?.value || "fixed";
      const rawRate = $("wizUnitRate")?.value?.trim() ?? "";
      const unitRate = rawRate !== "" ? Number(rawRate) : NaN;
      const patch = {
        locale: { currency, tempUnit },
        energy: {
          tariffMode,
          ...(Number.isFinite(unitRate) ? { unitRatePence: unitRate } : {}),
        },
        ...(wizardResolvedLocation ? { location: wizardResolvedLocation } : {}),
      };
      const res = await api("PUT", "/api/config", patch);
      wizardManualOpen = false;
      wizardResolvedLocation = null;
      editConfig = structuredClone(res.config);
      lastServerConfig = structuredClone(res.config);
      renderStatus(res.status);
      populateForms();
      if (res.status?.needsSetup) {
        setWizardStep(1);
        showToast("Settings saved! Connect a thermostat in Step 1 (or try Demo Mode) to finish.");
      } else {
        showToast("Setup saved!");
      }
    } catch (err) {
      showToast(err.message);
    }
  });
});

// --- Matter Pairing Wizard & Settings Pairing ---
async function handleMatterCommission(codeInputId, nameInputId, statusElId, btnElId, { fromWizard = false } = {}) {
  const code = $(codeInputId)?.value.trim();
  const roomName = $(nameInputId)?.value.trim();
  const statusEl = $(statusElId);
  const btn = $(btnElId);
  if (!code) return showToast("Enter an 11/21-digit Matter pairing code or MT:... QR payload");

  if (!(await ensureExitDemoBeforeRealHardware("matter"))) return;

  btn.disabled = true;
  statusEl?.classList.remove("hidden");
  if (statusEl) statusEl.textContent = "Commissioning over local IPv6/Thread (takes ~20 to 40s)...";
  try {
    // Ensure hub driver enables Matter before commissioning (critical on HA Add-on auto-boot or MQTT->Hybrid switches)
    const curDriver = state?.config?.thermostat?.driver || state?.thermostatDriver || "matter";
    if (curDriver !== "matter" && curDriver !== "hybrid") {
      const existingNonMatter = (state?.config?.thermostat?.bindings || []).some(
        (b) => b && b.driver !== "matter" && b.driver !== "simulated"
      );
      const targetDriver = existingNonMatter ? "hybrid" : "matter";
      const swRes = await api("POST", "/api/thermostat/bindings", { driver: targetDriver });
      if (swRes?.status) renderStatus(swRes.status);
    }
    const res = await api("POST", "/api/matter/commission", { code, roomName }, {}, 100000);
    if ($(codeInputId)) $(codeInputId).value = "";
    if (res.node?.nodeId) selectedNodeId = res.node.nodeId;
    if (fromWizard) wizardManualOpen = true;
    renderStatus(res.status);
    if (statusEl) statusEl.textContent = `Paired ${roomName || "thermostat"} successfully!`;
    showToast("Matter thermostat paired!");
    if (fromWizard) {
      prefillWizardFromConfig(res.status?.config || state?.config);
      setWizardStep(2);
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Pairing failed: ${err.message}`;
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

$("btnWizPair")?.addEventListener("click", () =>
  handleMatterCommission("wizMatterCode", "wizRoomName", "wizStatus", "btnWizPair", { fromWizard: true })
);
$("btnPairDevice")?.addEventListener("click", () =>
  handleMatterCommission("addMatterCode", "addRoomName", "pairStatusMsg", "btnPairDevice")
);

// --- Interactive Rotary Dial & Step Buttons (Monotonic Seq + PointerId + Ring Tap-to-Set) ---
function commitTargetDebounced(val) {
  const targetNodeId = selectedNodeId;
  const sendVal = Number(val);
  pendingTarget = sendVal;
  if (state) renderStatus(state);
  clearTimeout(targetDebounce);
  const reqToken = dialReqGuard.next();
  targetDebounce = setTimeout(async () => {
    try {
      const updated = await api("POST", "/api/target", { targetC: sendVal, nodeId: targetNodeId });
      if (!dialReqGuard.isLatest(reqToken)) return;
      pendingTarget = null;
      renderStatus(updated);
      invalidateEmpcForecastCache();
      const appLoc = getAppLocale(updated);
      showToast(`Target set to ${formatTemp(sendVal, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 1 })}`);
    } catch (err) {
      if (!dialReqGuard.isLatest(reqToken)) return;
      pendingTarget = null;
      if (state) renderStatus(state);
      showToast(`Error: ${err.message}`);
    }
  }, 500);
}

function adjustTarget(direction, { largeStep = false } = {}) {
  if (!state) return;
  const activeRoom = getActiveRoom(state);
  const base = pendingTarget ?? activeRoom.thermostat?.targetC ?? 21.0;
  const next = stepDialTemp(base, direction, {
    minC: Number(activeRoom.thermostat?.minC) || 5,
    maxC: Number(activeRoom.thermostat?.maxC) || 30,
    stepC: getRoomStepC(activeRoom),
    tempUnit: getAppLocale().tempUnit,
    largeStep,
  });
  commitTargetDebounced(next);
}

function updateDialFromPointer(evt) {
  const wrap = $("dialInteract");
  if (!wrap) return null;
  const activeRoom = state ? getActiveRoom(state) : null;
  const snapped = pointerToDialTemp({
    clientX: evt.clientX,
    clientY: evt.clientY,
    rect: wrap.getBoundingClientRect(),
    minC: Number(activeRoom?.thermostat?.minC) || 5,
    maxC: Number(activeRoom?.thermostat?.maxC) || 30,
    stepC: getRoomStepC(activeRoom),
    tempUnit: getAppLocale().tempUnit,
    innerDeadRadius: 42,
  });
  if (snapped != null && snapped !== pendingTarget) {
    pendingTarget = snapped;
    if (state) renderStatus(state);
  }
  return snapped;
}

const dialEl = $("dialInteract");
if (dialEl) {
  dialEl.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button !== 0) return;
    if (dialPointerStart) return;
    dialPointerStart = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    draggingDial = false;
    try { dialEl.setPointerCapture(e.pointerId); } catch {}
  });
  dialEl.addEventListener("pointermove", (e) => {
    if (!dialPointerStart || e.pointerId !== dialPointerStart.pointerId) return;
    if (!draggingDial) {
      if (Math.hypot(e.clientX - dialPointerStart.x, e.clientY - dialPointerStart.y) < 6) return;
      draggingDial = true;
    }
    updateDialFromPointer(e);
  });
  dialEl.addEventListener("pointerup", (e) => {
    if (!dialPointerStart || e.pointerId !== dialPointerStart.pointerId) return;
    // Support BOTH ring drag AND direct ring tap-to-set (ignoring central readout < 42px)
    if (!draggingDial) {
      const tapped = updateDialFromPointer(e);
      if (tapped != null) commitTargetDebounced(tapped);
    } else if (pendingTarget != null) {
      commitTargetDebounced(pendingTarget);
    }
    draggingDial = false;
    dialPointerStart = null;
  });
  dialEl.addEventListener("pointercancel", (e) => {
    if (dialPointerStart && e.pointerId !== dialPointerStart.pointerId) return;
    draggingDial = false;
    dialPointerStart = null;
    pendingTarget = null;
    if (state) renderStatus(state);
  });
  dialEl.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" || e.key === "ArrowRight") {
      e.preventDefault();
      adjustTarget(1);
    } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
      e.preventDefault();
      adjustTarget(-1);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      adjustTarget(1, { largeStep: true });
    } else if (e.key === "PageDown") {
      e.preventDefault();
      adjustTarget(-1, { largeStep: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      const activeRoom = state ? getActiveRoom(state) : null;
      commitTargetDebounced(Number(activeRoom?.thermostat?.minC) || 5.0);
    } else if (e.key === "End") {
      e.preventDefault();
      const activeRoom = state ? getActiveRoom(state) : null;
      commitTargetDebounced(Number(activeRoom?.thermostat?.maxC) || 30.0);
    }
  });
}

function invalidateEmpcForecastCache({ clearHistory = false } = {}) {
  lastEmpcPlanData = null;
  lastEmpcPlanNodeId = null;
  if (clearHistory) {
    last12hReadings = [];
    last12hNodeId = null;
    last12hFetchedAt = 0;
  }
  if ($("tab-history")?.classList.contains("active") || uiExperience.kiosk) {
    fetchEmpcPlanIfNeeded(true);
  }
}

async function withPendingButton(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.classList.add("is-pending");
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.classList.remove("is-pending");
  }
}

$("btnMinus")?.addEventListener("click", () => adjustTarget(-1));
$("btnPlus")?.addEventListener("click", () => adjustTarget(+1));
$("btnResume")?.addEventListener("click", async () => {
  const btn = $("btnResume");
  await withPendingButton(btn, async () => {
    try {
      const curRoom = state ? getActiveRoom(state) : null;
      const hasRoomOv = Boolean(curRoom?.boost || curRoom?.manualHold || curRoom?.openWindow);
      const activeMode = state?.config?.mode?.activeMode || "auto";
      const modeUntil = state?.config?.mode?.modeUntil || null;
      const hasTimedMode = activeMode !== "auto" && modeUntil && Date.parse(modeUntil) > Date.now();
      let latest = null;
      if (hasRoomOv) {
        latest = await api("POST", "/api/resume", { nodeId: selectedNodeId });
      }
      if (hasTimedMode || !hasRoomOv) {
        latest = await api("POST", "/api/mode", { mode: "auto" });
      }
      if (latest) renderStatus(latest);
      invalidateEmpcForecastCache();
      showToast("Resumed automatic schedule");
    } catch (e) { showToast(e.message); }
  });
});

$("boostChipRow")?.addEventListener("click", async (e) => {
  const btn = e.target.closest?.(".chip-btn[data-boost-min]");
  if (!btn) return;
  const payload = { minutes: Number(btn.dataset.boostMin), nodeId: selectedNodeId };
  if (btn.dataset.boostTarget) payload.targetC = Number(btn.dataset.boostTarget);
  else if (btn.dataset.boostDelta) payload.deltaC = Number(btn.dataset.boostDelta);
  await withPendingButton(btn, async () => {
    try {
      renderStatus(await api("POST", "/api/boost", payload));
      invalidateEmpcForecastCache();
      showToast(btn.dataset.boostToast || `Boost active for ${payload.minutes}m`);
    } catch (err) { showToast(err.message); }
  });
});

document.querySelectorAll("#modeSegmented button").forEach((btn) => {
  btn.addEventListener("click", async () => {
    await withPendingButton(btn, async () => {
      try {
        renderStatus(await api("POST", "/api/mode", { mode: btn.dataset.mode }));
        invalidateEmpcForecastCache();
        showToast(`Mode: ${btn.dataset.mode.toUpperCase()}`);
      } catch (e) { showToast(e.message); }
    });
  });
});

$("modeDurationRow")?.addEventListener("click", async (e) => {
  const btn = e.target.closest?.(".mode-dur-btn[data-mode-dur]");
  if (!btn) return;
  const mode = state?.config?.mode?.activeMode || "auto";
  if (mode !== "eco" && mode !== "off") return;
  const dur = btn.dataset.modeDur;
  const payload = { mode };
  let toast = `${mode.toUpperCase()} set indefinitely`;
  if (dur === "next") {
    payload.until = "next_block";
    toast = `${mode.toUpperCase()} until next schedule block`;
  } else if (Number(dur) > 0) {
    payload.durationMinutes = Number(dur);
    const hrs = Number(dur) / 60;
    toast = `${mode.toUpperCase()} for ${hrs >= 1 ? `${hrs}h` : `${dur}m`}, then Auto`;
  }
  await withPendingButton(btn, async () => {
    try {
      const updated = await api("POST", "/api/mode", payload);
      activeModeDurationChoice = dur === "0" ? null : { key: dur, untilRaw: updated?.config?.mode?.modeUntil || null };
      renderStatus(updated);
      invalidateEmpcForecastCache();
      showToast(toast);
    } catch (err) { showToast(err.message); }
  });
});

$("btnSetModeUntil")?.addEventListener("click", async () => {
  const mode = state?.config?.mode?.activeMode || "auto";
  const val = $("modeUntilInput")?.value;
  if (mode !== "eco" && mode !== "off") return;
  if (!val) return showToast("Pick a resume date and time first");
  try {
    renderStatus(await api("POST", "/api/mode", { mode, until: val }));
    invalidateEmpcForecastCache();
    showToast(`${mode.toUpperCase()} timed until ${val.replace("T", " ")}`);
  } catch (err) { showToast(err.message); }
});

$("btnClearModeUntil")?.addEventListener("click", async () => {
  const mode = state?.config?.mode?.activeMode || "auto";
  if (mode !== "eco" && mode !== "off") return;
  try {
    renderStatus(await api("POST", "/api/mode", { mode }));
    invalidateEmpcForecastCache();
    showToast(`${mode.toUpperCase()} timer cleared (indefinite)`);
  } catch (err) { showToast(err.message); }
});

$("wfhToggle")?.addEventListener("change", async (e) => {
  try {
    renderStatus(await api("POST", "/api/wfh", { enabled: e.target.checked }));
    invalidateEmpcForecastCache();
    showToast(e.target.checked ? "WFH schedule active" : "Normal schedule active");
  } catch (err) { showToast(err.message); }
});

$("tomorrowSelect")?.addEventListener("change", async (e) => {
  const val = e.target.value || null;
  try {
    renderStatus(await api("POST", "/api/tomorrow", { schedule: val }));
    invalidateEmpcForecastCache();
    showToast(val ? `Tomorrow set to ${val.toUpperCase()} schedule` : "Tomorrow override cleared");
  } catch (err) { showToast(err.message); }
});

$("flowSimSlider")?.addEventListener("input", () => {
  $("flowSimSlider").dataset.touched = "1";
  scheduleFlowSimulation(false);
});

document.querySelectorAll("#presenceSegmented button").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const val = btn.dataset.presence === "auto" ? null : btn.dataset.presence;
    try {
      renderStatus(await api("POST", "/api/presence/override", { forceState: val }));
      invalidateEmpcForecastCache();
      showToast(val ? `Presence forced: ${val}` : "Presence: Auto Wi-Fi");
    } catch (e) { showToast(e.message); }
  });
});

$("btnPollPresence")?.addEventListener("click", async () => {
  try {
    await api("POST", "/api/presence/poll");
    showToast("Wi-Fi presence scanned");
  } catch (e) { showToast(e.message); }
});

$("btnHeadingHome")?.addEventListener("click", async () => {
  try {
    const res = await api("POST", "/api/presence/heading-home", { minutesAway: 20, person: "Dashboard" });
    if (res.status) renderStatus(res.status);
    showToast("Pre-arrival warm-up started");
  } catch (e) { showToast(e.message); }
});

$("btnSetHolidayReturn")?.addEventListener("click", async () => {
  const val = $("holidayReturnInput")?.value;
  if (!val) return showToast("Pick a return date and time first");
  try {
    // Send home-TZ wall clock YYYY-MM-DDTHH:MM directly; backend interprets in configured home timezone!
    renderStatus(await api("POST", "/api/holiday", { returnAt: val }));
    invalidateEmpcForecastCache();
    showToast("Holiday return pre-heating scheduled");
  } catch (e) { showToast(e.message); }
});

$("btnClearHolidayReturn")?.addEventListener("click", async () => {
  try {
    renderStatus(await api("POST", "/api/holiday", { returnAt: null }));
    invalidateEmpcForecastCache();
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
    const res = await api("POST", "/api/physics/calibrate", { force: true });
    if (res.status) renderStatus(res.status);
    if ($("tab-history")?.classList.contains("active")) loadHistory();
    const acc = res.diagnostics?.accuracyPct != null ? ` (${res.diagnostics.accuracyPct}% OOS accuracy)` : "";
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

// --- Charts, History & Tooltips ---
async function loadHistory() {
  if (authBlocked) return;
  const reqNodeId = getEffectiveNodeId();
  const seq = ++historyFetchSeq;
  try {
    const qNode = reqNodeId != null ? `&nodeId=${reqNodeId}` : "";
    const today = getLocalTodayDateStr();
    let qRange;
    let lbl;
    if (historyRange === "today") {
      if (!selectedDayDate || selectedDayDate > today) selectedDayDate = today;
      syncDayNavBar();
      qRange = selectedDayDate === today ? "range=today" : `date=${encodeURIComponent(selectedDayDate)}`;
      lbl = formatDayCardLabel(selectedDayDate, today);
    } else {
      qRange = `hours=${Number(historyRange) || 24}`;
      lbl = historyRange === "168" ? "7d" : `${historyRange}h`;
    }
    const data = await api("GET", `/api/history?${qRange}${qNode}`);
    if (seq !== historyFetchSeq || reqNodeId !== getEffectiveNodeId()) return;
    lastHistoryNodeId = reqNodeId;
    lastReadings = data.readings || [];
    lastBoilerTelemetry = Array.isArray(data.boilerTelemetry) ? data.boilerTelemetry : [];
    lastBoilerPeriodStats = data.boilerPeriodStats || null;
    lastRoomSeries = Array.isArray(data.roomSeries) ? data.roomSeries : [];
    lastHistoryFetchedAt = Date.now();
    if ($("btnCompareRooms")) {
      $("btnCompareRooms").classList.toggle("hidden", lastRoomSeries.length === 0);
      if (lastRoomSeries.length === 0) showRoomCompare = false;
    }
    if (data.summary?.avgHumidityPct != null && $("humToggleLabel")) {
      $("humToggleLabel").textContent = `Humidity ${Math.round(data.summary.avgHumidityPct)}%`;
    } else if ($("humToggleLabel")) {
      $("humToggleLabel").textContent = "Humidity";
    }
    drawTempChart(lastReadings);
    drawPredictiveTimeline();
    drawBoilerTimeline();
    if (data.energy) {
      renderEnergyCard(data.energy, state?.energy7d, lbl, state?.hddPerformance);
    }
    if (data.smartMeter) {
      renderSmartMeterCard(data.smartMeter, lbl);
    }
  } catch (err) {
    if (seq !== historyFetchSeq) return;
    const msg = `Could not load history (${err?.message || "offline"})`;
    if (lastReadings.length === 0) {
      drawTempChart([], -1, { emptyMessage: msg });
    } else {
      updateTempChartSummary(lastReadings, msg);
      showToast(msg);
    }
  }
}

async function loadActivity() {
  if (authBlocked) return;
  try {
    const { events } = await api("GET", "/api/activity?limit=40");
    const tz = getHomeTz();
    $("activityFeed").innerHTML = (events || []).map((ev) => {
      const dt = formatHomeTime(ev.ts, tz);
      return `
        <div class="act-item cat-${escapeHtml(ev.category)}">
          <div class="act-top"><span>${escapeHtml(ev.title)}</span><span class="act-time">${escapeHtml(dt)}</span></div>
          ${ev.detail ? `<div class="act-detail">${escapeHtml(ev.detail)}</div>` : ""}
        </div>`;
    }).join("") || `<div class="muted">No events logged yet.</div>`;
  } catch (err) {
    if ($("activityFeed")) {
      $("activityFeed").innerHTML = `<div class="muted">Could not load activity log (${escapeHtml(err?.message || "offline")}). Tap Refresh to retry.</div>`;
    }
  }
}

const tempCanvas = $("tempChart");
if (tempCanvas) {
  function handleChartHover(clientX) {
    if (!lastReadings.length) return;
    const rect = tempCanvas.getBoundingClientRect();
    const leftPad = (chartSeries.indoor || chartSeries.target || chartSeries.outdoor) ? 36 : 14;
    const rightPad = chartSeries.humidity ? 38 : 12;
    const relX = Math.max(0, Math.min(1, (clientX - rect.left - leftPad) / Math.max(1, rect.width - leftPad - rightPad)));
    const minT = lastReadings[0].ts;
    const maxT = Math.max(lastReadings[lastReadings.length - 1].ts, minT + 60000);
    const targetTs = minT + relX * (maxT - minT);
    const idx = findNearestReadingIndex(lastReadings, targetTs);
    const r = lastReadings[idx];
    if (!r) return;
    drawTempChart(lastReadings, idx);
    const tip = $("chartTooltip");
    tip.classList.remove("hidden");
    tip.classList.toggle("align-right", computeChartTooltipSide(relX) === "right");
    const tz = getHomeTz();
    const spanT = maxT - minT;
    const t = spanT > 30 * 3600 * 1000 ? formatHomeDateTime(r.ts, tz) : formatHomeTime(r.ts, tz);
    const appLoc = getAppLocale();
    const parts1 = [`<strong>${escapeHtml(t)}</strong>`];
    if (chartSeries.indoor) parts1.push(`In ${r.indoor_c != null ? formatTemp(r.indoor_c, appLoc, { decimals: appLoc.tempUnit === "F" ? 1 : 2, withUnit: false }) : "--°"}`);
    if (chartSeries.target) parts1.push(`Target ${r.target_c != null ? formatTemp(r.target_c, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 1, withUnit: false }) : "--°"}`);
    const parts2 = [];
    if (chartSeries.outdoor) parts2.push(`Out ${r.outdoor_c != null ? formatTemp(r.outdoor_c, appLoc, { withUnit: false }) : "--°"}`);
    if (chartSeries.humidity) parts2.push(`Hum ${r.humidity_pct != null ? Number(r.humidity_pct).toFixed(0) : "--"}%`);
    if (chartSeries.heating && r.heating_inferred) parts2.push("Heating");
    tip.innerHTML = parts2.length ? `${parts1.join(" · ")}<br>${parts2.join(" · ")}` : parts1.join(" · ");
  }
  function clearChartHover() {
    $("chartTooltip")?.classList.add("hidden");
    drawTempChart(lastReadings, -1);
  }
  tempCanvas.addEventListener("pointerdown", (e) => handleChartHover(e.clientX));
  tempCanvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" || e.buttons > 0 || e.pressure > 0) {
      handleChartHover(e.clientX);
    }
  });
  tempCanvas.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") clearChartHover();
  });
  tempCanvas.addEventListener("pointercancel", () => clearChartHover());
  document.addEventListener("pointerdown", (e) => {
    if (e.target !== tempCanvas && !$("chartTooltip")?.classList.contains("hidden")) {
      clearChartHover();
    }
  });
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      if (lastReadings.length && $("tab-history")?.classList.contains("active")) {
        drawTempChart(lastReadings, -1);
      }
    });
    ro.observe(tempCanvas);
  }
}

function selectHistoryRange(nextRange) {
  historyRange = nextRange || "today";
  if (historyRange === "today") {
    selectedDayDate = getLocalTodayDateStr();
  }
  syncDayNavBar();
  loadHistory();
}

function stepHistoryDay(deltaDays) {
  const today = getLocalTodayDateStr();
  const shifted = shiftDateStr(selectedDayDate || today, deltaDays);
  selectedDayDate = shifted > today ? today : shifted;
  historyRange = "today";
  syncDayNavBar();
  loadHistory();
}

function selectHistoryDate(dateStr) {
  const clean = String(dateStr || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return;
  const today = getLocalTodayDateStr();
  selectedDayDate = clean > today ? today : clean;
  historyRange = "today";
  syncDayNavBar();
  loadHistory();
}

document.querySelectorAll("#rangePills button, #energyRangePills button, #boilerRangePills button").forEach((btn) => {
  btn.addEventListener("click", () => selectHistoryRange(btn.dataset.range || "today"));
});
$("btnPrevDay")?.addEventListener("click", () => stepHistoryDay(-1));
$("btnEnergyPrevDay")?.addEventListener("click", () => stepHistoryDay(-1));
$("btnBoilerPrevDay")?.addEventListener("click", () => stepHistoryDay(-1));
$("btnNextDay")?.addEventListener("click", () => stepHistoryDay(1));
$("btnEnergyNextDay")?.addEventListener("click", () => stepHistoryDay(1));
$("btnBoilerNextDay")?.addEventListener("click", () => stepHistoryDay(1));
$("dayNavLabel")?.addEventListener("click", () => {
  const today = getLocalTodayDateStr();
  if (selectedDayDate === today) return;
  selectHistoryDate(today);
});
$("energyDayNavLabel")?.addEventListener("click", () => {
  const today = getLocalTodayDateStr();
  if (selectedDayDate === today) return;
  selectHistoryDate(today);
});
$("boilerDayNavLabel")?.addEventListener("click", () => {
  const today = getLocalTodayDateStr();
  if (selectedDayDate === today) return;
  selectHistoryDate(today);
});
$("energyDateInput")?.addEventListener("change", (e) => {
  selectHistoryDate(e.target.value);
});
$("boilerDateInput")?.addEventListener("change", (e) => {
  selectHistoryDate(e.target.value);
});
$("btnRefreshActivity")?.addEventListener("click", loadActivity);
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
    showToast("Preparing redacted streaming backup...");
    const reqSpec = buildBackupExportRequest({ encrypted: false });
    const fname = await downloadFileFromApi(reqSpec.url, reqSpec.fallbackFilename, reqSpec.options);
    showToast(`Downloaded ${fname}`);
  } catch (err) {
    showToast(`Backup failed: ${err.message}`);
  }
});

$("btnExportEncryptedBackup")?.addEventListener("click", async () => {
  const passphrase = await openPassphraseModal({
    title: "Encrypt Backup (Includes Secrets)",
    body: "Enter a passphrase (minimum 8 characters) to encrypt this archive with AES-256-GCM.",
    placeholder: "Minimum 8 characters",
    minLength: 8,
    confirmLabel: "Encrypt & Download",
  });
  if (passphrase === null) return;
  try {
    showToast("Encrypting streaming backup...");
    const reqSpec = buildBackupExportRequest({ encrypted: true, passphrase });
    const fname = await downloadFileFromApi(reqSpec.url, reqSpec.fallbackFilename, reqSpec.options);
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
  const confirmed = await openConfirmModal({
    title: "Restore Full Backup",
    body: `Restore "${file.name}"? This replaces current settings, readings, events, smart-meter history, and learned thermal samples.`,
    confirmLabel: "Restore",
    danger: true,
  });
  if (!confirmed) return;

  try {
    const buf = await file.arrayBuffer();
    const classified = classifyBackupUpload(new Uint8Array(buf));
    const headers = { "X-Confirm-Restore": "true" };
    if (classified.needsPassphrase) {
      const passphrase = await openPassphraseModal({
        title: "Encrypted Backup Passphrase",
        body: classified.kind === "uhbk_binary"
          ? "This streaming backup archive is encrypted. Enter its passphrase to restore."
          : "This backup is encrypted. Enter its passphrase to restore.",
        minLength: 1,
        confirmLabel: "Restore",
      });
      if (!passphrase) return;
      headers["X-Backup-Passphrase"] = passphrase;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    let resData;
    try {
      const res = await fetch(apiUrl("/api/backup/restore"), {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        signal: ctrl.signal,
        headers: { "Content-Type": classified.contentType, ...headers },
        body: classified.body,
      });
      if (res.status === 401) {
        if (serverAuthRequired !== false) {
          handleAuthRequired();
        }
        throw new Error("Authentication required");
      }
      resData = await res.json();
      if (!res.ok) throw new Error(resData.error || `HTTP ${res.status}`);
    } finally {
      clearTimeout(timer);
    }

    editConfig = structuredClone(resData.status.config);
    clearDirtySections();
    renderStatus(resData.status);
    populateForms();
    showToast(`Restored ${resData.restored.readings} readings & ${resData.restored.thermalSamples} thermal runs`);
  } catch (err) {
    showToast(`Restore failed: ${err.message}`);
  }
});

// --- Schedule & 24h Timeline (with midnight wrap segment + home TZ now marker) ---
function renderScheduleTimeline() {
  const bar = $("timelineBar");
  const lbl = $("schedActiveLabel");
  if (lbl) lbl.textContent = activeSchedKey.toUpperCase();
  const segments = buildTimelineSegments(editConfig?.schedules?.[activeSchedKey] || []);
  if (!segments.length) {
    if (bar) bar.innerHTML = "";
    return;
  }

  const appLoc = getAppLocale();
  const segDec = appLoc.tempUnit === "F" ? 0 : 1;
  const segsHtml = segments.map((seg) =>
    `<div class="tl-seg" style="width:${seg.widthPct.toFixed(2)}%;background:${tempColor(seg.targetC)}" title="${escapeHtml(seg.label)} ${escapeHtml(formatTemp(seg.targetC, appLoc, { decimals: segDec }))}">${seg.widthPct > 11 ? escapeHtml(formatTemp(seg.targetC, appLoc, { decimals: segDec, withUnit: false })) : ""}</div>`
  );
  const nowMin = getHomeMinutesOfDay(getHomeTz());
  const nowPct = (nowMin / 1440) * 100;
  if (bar) bar.innerHTML = segsHtml.join("") + `<div class="tl-now" style="left:${nowPct.toFixed(2)}%"></div>`;
  renderOccupancyRibbon();
}

function toggleClearButton(btnId, hasSaved) {
  const btn = $(btnId);
  if (btn) btn.classList.toggle("hidden", !hasSaved);
}

function syncBoilerBusProtoFields() {
  const proto = $("cfgBoilerBusProto")?.value || "ems_esp";
  $("boilerEbusdFields")?.classList.toggle("hidden", proto !== "ebusd");
  $("boilerHaFields")?.classList.toggle("hidden", proto !== "ha_heat_source");
  $("boilerGenericFields")?.classList.toggle("hidden", proto !== "generic_json");
}

function populateForms() {
  if (!editConfig) return;
  const thCfg = editConfig.thermostat || {};
  if ($("cfgThermostatDriver")) $("cfgThermostatDriver").value = thCfg.driver || "matter";
  if ($("cfgDefaultControlStyle")) $("cfgDefaultControlStyle").value = thCfg.defaultControlStyle || "relay_tpi";
  if ($("cfgDefaultDeadbandC")) $("cfgDefaultDeadbandC").value = thCfg.defaultDeadbandC ?? 0.3;

  $("cfgDayC").value = editConfig.temperatures.dayC;
  $("cfgAwayC").value = editConfig.temperatures.awayC;
  $("cfgEcoC").value = editConfig.temperatures.ecoC;
  $("cfgHolidayC").value = editConfig.temperatures.holidayC;

  $("cfgPresenceEnabled").checked = Boolean(editConfig.presence.enabled);
  $("cfgGraceMin").value = editConfig.presence.awayGraceMinutes;
  if ($("cfgSleepLockEnabled")) $("cfgSleepLockEnabled").checked = editConfig.presence.sleepLockEnabled !== false;
  if ($("cfgSleepLockStart")) $("cfgSleepLockStart").value = editConfig.presence.sleepLockStart || "23:00";
  if ($("cfgSleepLockEnd")) $("cfgSleepLockEnd").value = editConfig.presence.sleepLockEnd || "07:00";
  if ($("cfgStrictMacBinding")) $("cfgStrictMacBinding").checked = Boolean(editConfig.presence.strictMacBinding);

  $("cfgCity").value = editConfig.location.city || "";
  $("cfgPostcode").value = editConfig.location.postcode || "";
  $("cfgLat").value = editConfig.location.latitude ?? "";
  $("cfgLon").value = editConfig.location.longitude ?? "";
  if ($("cfgTimezone")) $("cfgTimezone").value = editConfig.location.timezone || "Europe/London";

  const locCfg = editConfig.locale || {};
  if ($("cfgLocaleCurrency")) $("cfgLocaleCurrency").value = locCfg.currency || "GBP";
  if ($("cfgLocaleTempUnit")) $("cfgLocaleTempUnit").value = locCfg.tempUnit || "C";
  if ($("cfgLocaleMinorSymbol")) $("cfgLocaleMinorSymbol").value = locCfg.minorSymbol || "";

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
  if ($("cfgHomeType")) $("cfgHomeType").value = editConfig.flatProfile.homeType || "flat";
  $("cfgAreaM2").value = editConfig.flatProfile.floorAreaM2 ?? 60;
  $("cfgBoilerFlow").value = editConfig.flatProfile.boilerFlowTempC ?? 58;
  if ($("cfgFloor")) $("cfgFloor").value = editConfig.flatProfile.floor ?? 1;
  if ($("cfgWallConstruction")) $("cfgWallConstruction").value = editConfig.flatProfile.wallConstruction || "insulated";
  if ($("cfgTopFloor")) $("cfgTopFloor").checked = Boolean(editConfig.flatProfile.isTopFloor);
  $("cfgMaxPreheat").value = editConfig.flatProfile.maxPreheatMinutes;
  $("cfgSolarTrim").value = editConfig.flatProfile.westSolarTrimC;

  if ($("cfgMasterRelayMode")) {
    $("cfgMasterRelayMode").value = editConfig.multiRoom?.masterBoilerRelayMode || "independent";
  }

  const sc = editConfig.sensorControl || {};
  $("cfgSensorMode").value = sc.mode || "primary";
  $("cfgNightStart").value = sc.nightStart || "22:00";
  $("cfgNightEnd").value = sc.nightEnd || "07:00";
  $("cfgDaySensors").value = (sc.daySensorIds || []).join(", ");
  $("cfgNightSensors").value = (sc.nightSensorIds || []).join(", ");
  renderSensorChecklists(state);

  $("cfgArrivalSecret").value = "";
  $("cfgArrivalSecret").placeholder = editConfig.presence?.hasArrivalWebhookSecret
    ? "Saved locally (leave blank to keep)"
    : "shared-secret";
  toggleClearButton("btnClearArrivalSecret", Boolean(editConfig.presence?.hasArrivalWebhookSecret));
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
  if ($("cfgHeatingSource")) $("cfgHeatingSource").value = en.heatingSource || "gas_boiler";
  if ($("cfgCurrencySymbol")) $("cfgCurrencySymbol").value = editConfig.locale?.currencySymbol || "";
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
  const haTar = en.haTariff || {};
  if ($("cfgHaTariffEntity")) $("cfgHaTariffEntity").value = haTar.entityId || "";
  if ($("cfgHaTariffGasEntity")) $("cfgHaTariffGasEntity").value = haTar.gasEntityId || "";
  if ($("cfgHaTariffScale")) $("cfgHaTariffScale").value = haTar.unitScale || "auto";
  if ($("cfgGridCarbonProvider")) $("cfgGridCarbonProvider").value = editConfig.gridOpt?.provider || "auto";
  if ($("cfgHaCarbonEntity")) $("cfgHaCarbonEntity").value = editConfig.gridOpt?.haCarbonEntity || "";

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
  toggleClearButton("btnClearSmPassword", Boolean(sm.hasPassword));
  if ($("cfgSmGasId")) $("cfgSmGasId").value = sm.gasResourceId || "";
  if ($("cfgSmElecId")) $("cfgSmElecId").value = sm.elecResourceId || "";
  if ($("cfgSmAutoCal")) $("cfgSmAutoCal").checked = sm.autoCalibrateBoilerKw !== false;

  const nf = editConfig.notifications || {};
  $("cfgNotifEnabled").checked = Boolean(nf.enabled);
  $("cfgNtfyEnabled").checked = Boolean(nf.ntfy?.enabled);
  $("cfgNtfyUrl").value = "";
  $("cfgNtfyUrl").placeholder = nf.ntfy?.hasTopicUrl
    ? "Saved locally (leave blank to keep)"
    : "https://ntfy.sh/your-secret-topic";
  toggleClearButton("btnClearNtfyUrl", Boolean(nf.ntfy?.hasTopicUrl));
  $("cfgNtfyToken").value = "";
  $("cfgNtfyToken").placeholder = nf.ntfy?.hasToken ? "Saved locally (leave blank to keep)" : "tk_...";
  toggleClearButton("btnClearNtfyToken", Boolean(nf.ntfy?.hasToken));
  $("cfgTgEnabled").checked = Boolean(nf.telegram?.enabled);
  $("cfgTgToken").value = "";
  $("cfgTgToken").placeholder = nf.telegram?.hasBotToken ? "Saved locally (leave blank to keep)" : "123456:ABC...";
  toggleClearButton("btnClearTgToken", Boolean(nf.telegram?.hasBotToken));
  $("cfgTgChat").value = nf.telegram?.chatId || "";
  $("cfgWhEnabled").checked = Boolean(nf.webhook?.enabled);
  $("cfgWhUrl").value = "";
  $("cfgWhUrl").placeholder = nf.webhook?.hasUrl ? "Saved locally (leave blank to keep)" : "https://discord.com/api/webhooks/...";
  toggleClearButton("btnClearWhUrl", Boolean(nf.webhook?.hasUrl));
  $("cfgEvtBoiler").checked = nf.events?.boilerFault !== false;
  if ($("cfgEvtFrost")) $("cfgEvtFrost").checked = nf.events?.frostGuard !== false;
  $("cfgEvtWindow").checked = nf.events?.openWindow !== false;
  $("cfgEvtMould").checked = nf.events?.condensationRisk !== false;
  $("cfgEvtOffline").checked = nf.events?.thermostatOffline !== false;
  $("cfgEvtPresence").checked = Boolean(nf.events?.awayHome);
  $("cfgEvtDigest").checked = nf.events?.weeklyDigest !== false;
  $("cfgEvtArrival").checked = nf.events?.arrival !== false;
  $("cfgEvtMaint").checked = nf.events?.maintenance !== false;

  // v3.0.0 Local Hardware & Ecosystem Bridges
  const br = editConfig.bridges || {};
  if ($("cfgMqttEnabled")) {
    $("cfgMqttEnabled").checked = Boolean(br.mqtt?.enabled);
    $("cfgMqttHost").value = br.mqtt?.host || "127.0.0.1";
    $("cfgMqttPort").value = br.mqtt?.port ?? 1883;
    $("cfgMqttUser").value = br.mqtt?.username || "";
    $("cfgMqttPass").value = "";
    $("cfgMqttPass").placeholder = br.mqtt?.hasPassword ? "Saved locally (leave blank to keep)" : "optional";
    toggleClearButton("btnClearMqttPass", Boolean(br.mqtt?.hasPassword));

    $("cfgBoilerBusEnabled").checked = Boolean(br.boilerBus?.enabled);
    $("cfgBoilerBusProto").value = br.boilerBus?.protocol || "ems_esp";
    $("cfgBoilerBusTransport").value = br.boilerBus?.transport || "http";
    $("cfgBoilerBusUrl").value = br.boilerBus?.baseUrl || "";
    $("cfgBoilerBusToken").value = "";
    $("cfgBoilerBusToken").placeholder = br.boilerBus?.hasApiToken ? "Saved locally (leave blank to keep)" : "optional";
    toggleClearButton("btnClearBoilerToken", Boolean(br.boilerBus?.hasApiToken));
    $("cfgBoilerMinFlow").value = br.boilerBus?.minFlowC ?? 38;
    $("cfgBoilerMaxFlow").value = br.boilerBus?.maxFlowC ?? 68;
    $("cfgBoilerAutoMod").checked = Boolean(br.boilerBus?.autoModulateFlow);
    if ($("cfgBoilerEbusdCircuit")) $("cfgBoilerEbusdCircuit").value = br.boilerBus?.ebusdCircuit || "bai";
    if ($("cfgBoilerEbusdPrefix")) $("cfgBoilerEbusdPrefix").value = br.boilerBus?.ebusdTopicPrefix || "ebusd";
    const bbHa = br.boilerBus?.haEntities || {};
    if ($("cfgBoilerHaFlow")) $("cfgBoilerHaFlow").value = bbHa.flowTempEntity || "";
    if ($("cfgBoilerHaReturn")) $("cfgBoilerHaReturn").value = bbHa.returnTempEntity || "";
    if ($("cfgBoilerHaMod")) $("cfgBoilerHaMod").value = bbHa.modulationEntity || "";
    if ($("cfgBoilerHaPowerKw")) $("cfgBoilerHaPowerKw").value = bbHa.powerKwEntity || "";
    if ($("cfgBoilerHaThermalKw")) $("cfgBoilerHaThermalKw").value = bbHa.thermalKwEntity || "";
    if ($("cfgBoilerHaHeating")) $("cfgBoilerHaHeating").value = bbHa.heatingActiveEntity || "";
    if ($("cfgBoilerHaDhw")) $("cfgBoilerHaDhw").value = bbHa.dhwActiveEntity || "";
    if ($("cfgBoilerHaTargetFlow")) $("cfgBoilerHaTargetFlow").value = bbHa.targetFlowEntity || "";
    const bbFm = br.boilerBus?.fieldMap || {};
    if ($("cfgBoilerGenericTelPath")) $("cfgBoilerGenericTelPath").value = bbFm.telemetryPath || "";
    if ($("cfgBoilerGenericCmdPath")) $("cfgBoilerGenericCmdPath").value = bbFm.commandPath || "";
    if ($("cfgBoilerGenericFlowPath")) $("cfgBoilerGenericFlowPath").value = bbFm.flowTempPath || "";
    if ($("cfgBoilerGenericReturnPath")) $("cfgBoilerGenericReturnPath").value = bbFm.returnTempPath || "";
    if ($("cfgBoilerGenericModPath")) $("cfgBoilerGenericModPath").value = bbFm.modulationPath || "";
    if ($("cfgBoilerGenericHeatPath")) $("cfgBoilerGenericHeatPath").value = bbFm.heatingActivePath || "";
    syncBoilerBusProtoFields();

    const haEn = br.haEnergy || {};
    if ($("cfgHaEnergyEnabled")) $("cfgHaEnergyEnabled").checked = Boolean(haEn.enabled);
    if ($("cfgHaEnergyGas")) $("cfgHaEnergyGas").value = haEn.gasEntityId || "";
    if ($("cfgHaEnergyElec")) $("cfgHaEnergyElec").value = haEn.elecEntityId || "";
    if ($("cfgHaEnergyPower")) $("cfgHaEnergyPower").value = haEn.elecPowerEntityId || "";
    if ($("cfgHaEnergySolar")) $("cfgHaEnergySolar").value = haEn.solarExportEntityId || "";
    if ($("cfgHaEnergyGasUnit")) $("cfgHaEnergyGasUnit").value = haEn.gasUnit || "auto";
    if ($("cfgHaEnergyM3Factor")) $("cfgHaEnergyM3Factor").value = haEn.gasM3ToKwh ?? 11.1868;

    const mqMet = br.genericMqttMeter || {};
    if ($("cfgMqttMeterEnabled")) $("cfgMqttMeterEnabled").checked = Boolean(mqMet.enabled);
    if ($("cfgMqttMeterGasTopic")) $("cfgMqttMeterGasTopic").value = mqMet.gasTopic || "";
    if ($("cfgMqttMeterGasPath")) $("cfgMqttMeterGasPath").value = mqMet.gasValuePath || "";
    if ($("cfgMqttMeterGasUnit")) $("cfgMqttMeterGasUnit").value = mqMet.gasUnit || "kwh";
    if ($("cfgMqttMeterM3Factor")) $("cfgMqttMeterM3Factor").value = mqMet.gasM3ToKwh ?? 11.1868;
    if ($("cfgMqttMeterElecTopic")) $("cfgMqttMeterElecTopic").value = mqMet.elecTopic || "";
    if ($("cfgMqttMeterElecPath")) $("cfgMqttMeterElecPath").value = mqMet.elecValuePath || "";
    if ($("cfgMqttMeterElecUnit")) $("cfgMqttMeterElecUnit").value = mqMet.elecUnit || "kwh";

    $("cfgGlowCadEnabled").checked = Boolean(br.glowCad?.enabled);
    $("cfgGlowCadPrefix").value = br.glowCad?.topicPrefix || "glow/CAD/SENSOR";

    $("cfgOctopusEnabled").checked = Boolean(br.octopus?.enabled);
    $("cfgOctopusAcct").value = br.octopus?.accountNumber || "";
    $("cfgOctopusKey").value = "";
    $("cfgOctopusKey").placeholder = br.octopus?.hasApiKey ? "Saved locally (leave blank to keep)" : "sk_live_...";
    toggleClearButton("btnClearOctopusKey", Boolean(br.octopus?.hasApiKey));

    $("cfgSolarPvEnabled").checked = Boolean(br.solarPv?.enabled);
    $("cfgSolarPvTopic").value = br.solarPv?.exportTopic || "";
    $("cfgSolarPvMinW").value = br.solarPv?.minExportWatts ?? 1200;

    $("cfgHaEnabled").checked = Boolean(br.ha?.enabled);
    $("cfgHaUrl").value = br.ha?.baseUrl || "";
    $("cfgHaToken").value = "";
    $("cfgHaToken").placeholder = br.ha?.hasToken ? "Saved locally (leave blank to keep)" : "Auto in HA Add-on";
    toggleClearButton("btnClearHaToken", Boolean(br.ha?.hasToken));
    $("cfgHaWindows").value = (br.ha?.windowContactEntities || []).join(", ");
    $("cfgHaPersons").value = (br.ha?.personEntities || []).join(", ");
  }

  renderScheduleEditor();
  renderPhonesEditor();
}

function bindClearSecretButton(btnId, inputId, flagKey, label) {
  $(btnId)?.addEventListener("click", () => {
    clearSecretFlags[flagKey] = true;
    if ($(inputId)) {
      $(inputId).value = "";
      $(inputId).placeholder = "Will be cleared on Save";
    }
    $(btnId)?.classList.add("hidden");
    markSectionDirty("settings");
    showToast(`${label} marked for clearing. Tap Save to apply.`);
  });
}

bindClearSecretButton("btnClearArrivalSecret", "cfgArrivalSecret", "arrivalSecret", "Webhook secret");
bindClearSecretButton("btnClearSmPassword", "cfgSmPassword", "smPassword", "Bright password");
bindClearSecretButton("btnClearNtfyUrl", "cfgNtfyUrl", "ntfyTopicUrl", "ntfy topic URL");
bindClearSecretButton("btnClearNtfyToken", "cfgNtfyToken", "ntfyToken", "ntfy token");
bindClearSecretButton("btnClearTgToken", "cfgTgToken", "tgToken", "Telegram token");
bindClearSecretButton("btnClearWhUrl", "cfgWhUrl", "whUrl", "Webhook URL");
bindClearSecretButton("btnClearMqttPass", "cfgMqttPass", "mqttPassword", "MQTT password");
bindClearSecretButton("btnClearBoilerToken", "cfgBoilerBusToken", "boilerToken", "Boiler API token");
bindClearSecretButton("btnClearOctopusKey", "cfgOctopusKey", "octopusApiKey", "Octopus API key");
bindClearSecretButton("btnClearHaToken", "cfgHaToken", "haToken", "Home Assistant token");

function renderScheduleEditor() {
  const blocks = editConfig.schedules[activeSchedKey] || [];
  const onlyOne = blocks.length <= 1;
  renderScheduleTimeline();
  $("scheduleEditor").innerHTML = blocks.map((b, i) => `
    <div class="block-row" data-idx="${i}">
      <input type="time" value="${escapeHtml(b.start)}" data-field="start" aria-label="Block start time" />
      <input type="text" value="${escapeHtml(b.label)}" data-field="label" placeholder="Label" aria-label="Block label" />
      <input type="number" step="0.5" min="8" max="26" value="${Number(b.targetC)}" data-field="targetC" aria-label="Target temperature" />
      <button type="button" class="btn-icon" data-del-block="${i}" ${onlyOne ? "disabled" : ""} title="${onlyOne ? "At least one schedule block is required" : "Remove block"}" aria-label="Remove block">×</button>
    </div>
  `).join("");

  $("scheduleEditor").querySelectorAll("input").forEach((inp) => {
    inp.addEventListener("change", () => {
      const idx = Number(inp.closest(".block-row").dataset.idx);
      const field = inp.dataset.field;
      editConfig.schedules[activeSchedKey][idx][field] =
        field === "targetC" ? Number(inp.value) : inp.value;
      markSectionDirty("schedule");
      renderScheduleTimeline();
    });
  });

  $("scheduleEditor").querySelectorAll("[data-del-block]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.delBlock);
      if (editConfig.schedules[activeSchedKey].length <= 1) return;
      editConfig.schedules[activeSchedKey].splice(idx, 1);
      markSectionDirty("schedule");
      renderScheduleEditor();
    });
  });
}

document.querySelectorAll("#schedTypeTabs button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#schedTypeTabs button").forEach((b) => {
      const active = b === btn;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    syncRovingTabindex($("schedTypeTabs"));
    activeSchedKey = btn.dataset.sched;
    renderScheduleEditor();
  });
});

$("btnAddBlock")?.addEventListener("click", () => {
  editConfig.schedules[activeSchedKey].push({ start: "18:00", targetC: 21.0, label: "Evening" });
  markSectionDirty("schedule");
  renderScheduleEditor();
});

function numOr(id, fallback) {
  const raw = $(id)?.value;
  if (raw === "" || raw == null) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function collectScheduleIntoEditConfig() {
  editConfig.temperatures.dayC = numOr("cfgDayC", editConfig.temperatures.dayC);
  editConfig.temperatures.awayC = numOr("cfgAwayC", editConfig.temperatures.awayC);
  editConfig.temperatures.ecoC = numOr("cfgEcoC", editConfig.temperatures.ecoC);
  editConfig.temperatures.holidayC = numOr("cfgHolidayC", editConfig.temperatures.holidayC);
}

async function saveScheduleChanges() {
  collectScheduleIntoEditConfig();
  const res = await api("PUT", "/api/config", {
    temperatures: editConfig.temperatures,
    schedules: editConfig.schedules,
  });
  editConfig = structuredClone(res.config);
  lastServerConfig = structuredClone(res.config);
  dirtySections.delete("schedule");
  updateStickySaveBar();
  renderStatus(res.status);
  showToast("Schedules & presets saved");
  return res;
}

$("btnSaveSchedule")?.addEventListener("click", async () => {
  await withPendingButton($("btnSaveSchedule"), async () => {
    try {
      await saveScheduleChanges();
    } catch (e) { showToast(e.message); }
  });
});

function renderPhonesEditor() {
  const list = editConfig.presence.devices || [];
  $("phonesEditor").innerHTML = list.map((d, i) => `
    <div class="phone-edit-card" data-pidx="${i}">
      <div class="phone-edit-top">
        <input type="text" value="${escapeHtml(d.name)}" data-pfield="name" placeholder="Phone Name" aria-label="Phone name" />
        <label class="inline-switch"><input type="checkbox" ${d.enabled ? "checked" : ""} data-pfield="enabled" /><span>On</span></label>
        <button type="button" class="btn-icon" data-del-phone="${i}" aria-label="Remove phone">×</button>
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
      markSectionDirty("settings");
    });
  });

  $("phonesEditor").querySelectorAll("[data-del-phone]").forEach((btn) => {
    btn.addEventListener("click", () => {
      editConfig.presence.devices.splice(Number(btn.dataset.delPhone), 1);
      markSectionDirty("settings");
      renderPhonesEditor();
    });
  });
}

$("btnAddPhone")?.addEventListener("click", () => {
  const n = (editConfig.presence.devices?.length || 0) + 1;
  editConfig.presence.devices.push({
    id: `phone-${Date.now()}`,
    name: `Phone ${n}`,
    ip: "",
    mac: "",
    mdnsMatch: "",
    enabled: true,
  });
  markSectionDirty("settings");
  renderPhonesEditor();
});

$("btnLookupLoc")?.addEventListener("click", async () => {
  const q = $("cfgLocQuery").value.trim();
  if (!q) return showToast("Enter a postcode or city");
  await withPendingButton($("btnLookupLoc"), async () => {
    try {
      const geo = await api("POST", "/api/location/lookup", { query: q });
      $("cfgCity").value = geo.city;
      $("cfgPostcode").value = geo.postcode;
      $("cfgLat").value = geo.latitude;
      $("cfgLon").value = geo.longitude;
      if ($("cfgTimezone") && geo.timezone) $("cfgTimezone").value = geo.timezone;
      if (geo.suggestedCurrency && $("cfgLocaleCurrency")) {
        $("cfgLocaleCurrency").value = geo.suggestedCurrency;
        if (geo.suggestedCurrency !== "CUSTOM") {
          if ($("cfgCurrencySymbol")) $("cfgCurrencySymbol").value = "";
          if ($("cfgLocaleMinorSymbol")) $("cfgLocaleMinorSymbol").value = "";
        }
      }
      if (geo.suggestedTempUnit && $("cfgLocaleTempUnit")) $("cfgLocaleTempUnit").value = geo.suggestedTempUnit;
      editConfig.location = {
        ...editConfig.location,
        city: geo.city,
        postcode: geo.postcode,
        latitude: geo.latitude,
        longitude: geo.longitude,
        timezone: geo.timezone || editConfig.location?.timezone || "UTC",
      };
      markSectionDirty("settings");
      showToast(`Found ${geo.city} (${geo.timezone || geo.postcode}). Tap Save`);
    } catch (e) {
      showToast(e.message);
    }
  });
});

// Dynamic Phone N+ LAN scanner assignment
$("btnScanLan")?.addEventListener("click", async () => {
  await withPendingButton($("btnScanLan"), async () => {
    const box = $("lanScanResults");
    box.classList.remove("hidden");
    box.innerHTML = `<div class="muted">Scanning Wi-Fi devices…</div>`;
    try {
      const { devices } = await api("POST", "/api/presence/scan");
      const phoneSlots = (editConfig?.presence?.devices || []).length
        ? editConfig.presence.devices
        : [{ name: "Phone 1" }, { name: "Phone 2" }];
      const slotOpts = phoneSlots.map((p, idx) => `<option value="${idx}">${escapeHtml(p.name || `Phone ${idx + 1}`)}</option>`).join("")
        + `<option value="new">+ New Phone</option>`;

      box.innerHTML = `<div class="muted">Choose a phone slot and tap Assign:</div>` +
        devices.map((d) => {
          const title = d.names?.length ? d.names.join(", ") : (d.ip || "Unknown");
          return `
            <div class="lan-item">
              <div>
                <div><strong>${escapeHtml(title)}</strong></div>
                <div class="phone-meta">${escapeHtml(d.ip || "-")} · ${escapeHtml(d.mac || d.state)}</div>
              </div>
              <div class="lan-btns">
                <select class="lan-slot-sel" aria-label="Target phone slot">${slotOpts}</select>
                <button type="button" data-assign-lan data-ip="${escapeHtml(d.ip)}" data-mac="${escapeHtml(d.mac)}" data-name="${escapeHtml(d.names?.[0] || "")}">Assign</button>
              </div>
            </div>`;
        }).join("");

      box.querySelectorAll("[data-assign-lan]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const sel = btn.closest(".lan-btns")?.querySelector(".lan-slot-sel");
          const choice = sel?.value || "0";
          let dev;
          if (choice === "new") {
            const n = editConfig.presence.devices.length + 1;
            dev = { id: `phone-${Date.now()}`, name: btn.dataset.name || `Phone ${n}`, ip: "", mac: "", mdnsMatch: "", enabled: true };
            editConfig.presence.devices.push(dev);
          } else {
            const idx = Number(choice);
            while (editConfig.presence.devices.length <= idx) {
              editConfig.presence.devices.push({ id: `phone-${idx + 1}`, name: `Phone ${idx + 1}`, ip: "", mac: "", mdnsMatch: "", enabled: true });
            }
            dev = editConfig.presence.devices[idx];
          }
          if (btn.dataset.ip) dev.ip = btn.dataset.ip;
          if (btn.dataset.mac) dev.mac = btn.dataset.mac;
          if (btn.dataset.name) dev.mdnsMatch = btn.dataset.name;
          markSectionDirty("settings");
          renderPhonesEditor();
          showToast(`Assigned to ${dev.name}. Tap Save`);
        });
      });
    } catch (e) {
      box.innerHTML = `<div class="muted">Scan failed: ${escapeHtml(e.message)}</div>`;
    }
  });
});

function parseIdList(str) {
  return String(str || "")
    .split(/[,\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function collectSmartMeterPatch() {
  return {
    ...(editConfig.smartMeter || {}),
    enabled: Boolean($("cfgSmEnabled")?.checked),
    provider: "glowmarkt",
    username: $("cfgSmUsername")?.value.trim() || "",
    password: $("cfgSmPassword")?.value || "",
    ...(clearSecretFlags.smPassword ? { clearPassword: true } : {}),
    gasResourceId: $("cfgSmGasId")?.value.trim() || "",
    elecResourceId: $("cfgSmElecId")?.value.trim() || "",
    autoCalibrateBoilerKw: Boolean($("cfgSmAutoCal")?.checked),
  };
}

function collectNotificationsPatch() {
  return {
    enabled: $("cfgNotifEnabled").checked,
    ntfy: {
      enabled: $("cfgNtfyEnabled").checked,
      topicUrl: $("cfgNtfyUrl").value.trim(),
      ...(clearSecretFlags.ntfyTopicUrl ? { clearTopicUrl: true } : {}),
      token: $("cfgNtfyToken").value.trim(),
      ...(clearSecretFlags.ntfyToken ? { clearToken: true } : {}),
    },
    telegram: {
      enabled: $("cfgTgEnabled").checked,
      botToken: $("cfgTgToken").value.trim(),
      ...(clearSecretFlags.tgToken ? { clearBotToken: true } : {}),
      chatId: $("cfgTgChat").value.trim(),
    },
    webhook: {
      enabled: $("cfgWhEnabled").checked,
      url: $("cfgWhUrl").value.trim(),
      ...(clearSecretFlags.whUrl ? { clearUrl: true } : {}),
    },
    events: {
      boilerFault: $("cfgEvtBoiler").checked,
      frostGuard: $("cfgEvtFrost") ? $("cfgEvtFrost").checked : true,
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

function collectSettingsIntoEditConfig() {
  editConfig.presence = {
    ...(editConfig.presence || {}),
    enabled: $("cfgPresenceEnabled").checked,
    awayGraceMinutes: numOr("cfgGraceMin", editConfig.presence.awayGraceMinutes),
    sleepLockEnabled: $("cfgSleepLockEnabled") ? $("cfgSleepLockEnabled").checked : true,
    sleepLockStart: $("cfgSleepLockStart")?.value || "23:00",
    sleepLockEnd: $("cfgSleepLockEnd")?.value || "07:00",
    strictMacBinding: Boolean($("cfgStrictMacBinding")?.checked),
    arrivalWebhookSecret: $("cfgArrivalSecret").value.trim(),
    ...(clearSecretFlags.arrivalSecret ? { clearArrivalWebhookSecret: true } : {}),
    arrivalHoldMinutes: numOr("cfgArrivalHold", editConfig.presence.arrivalHoldMinutes ?? 45),
    devices: editConfig.presence.devices,
  };
  editConfig.thermostat = {
    ...(editConfig.thermostat || {}),
    driver: $("cfgThermostatDriver")?.value || editConfig.thermostat?.driver || "matter",
    defaultControlStyle: $("cfgDefaultControlStyle")?.value || editConfig.thermostat?.defaultControlStyle || "relay_tpi",
    defaultDeadbandC: numOr("cfgDefaultDeadbandC", editConfig.thermostat?.defaultDeadbandC ?? 0.3),
  };
  editConfig.locale = {
    ...(editConfig.locale || {}),
    currency: $("cfgLocaleCurrency")?.value || editConfig.locale?.currency || "GBP",
    tempUnit: $("cfgLocaleTempUnit")?.value || editConfig.locale?.tempUnit || "C",
    currencySymbol: $("cfgCurrencySymbol")?.value.trim() || "",
    minorSymbol: $("cfgLocaleMinorSymbol")?.value.trim() || "",
  };
  editConfig.location.city = $("cfgCity").value.trim() || editConfig.location.city;
  editConfig.location.postcode = $("cfgPostcode").value.trim();
  editConfig.location.latitude = numOr("cfgLat", editConfig.location.latitude);
  editConfig.location.longitude = numOr("cfgLon", editConfig.location.longitude);
  const tzVal = $("cfgTimezone")?.value.trim();
  if (tzVal) editConfig.location.timezone = tzVal;
  editConfig.openWindow.enabled = $("cfgWindowEnabled").checked;
  editConfig.openWindow.dropThresholdC = numOr("cfgWinDrop", editConfig.openWindow.dropThresholdC);
  editConfig.openWindow.windowMinutes = numOr("cfgWinLookback", editConfig.openWindow.windowMinutes);
  editConfig.openWindow.pauseMinutes = numOr("cfgWinPause", editConfig.openWindow.pauseMinutes);
  editConfig.flatProfile.weatherCompEnabled = $("cfgWeatherComp").checked;
  editConfig.flatProfile.westSolarGainEnabled = $("cfgWestSolar").checked;
  editConfig.flatProfile.antiOvershootEnabled = $("cfgAntiOvershoot").checked;
  if ($("cfgOptimalStop")) editConfig.flatProfile.optimalStopEnabled = $("cfgOptimalStop").checked;
  if ($("cfgHomeType")) editConfig.flatProfile.homeType = $("cfgHomeType").value || "flat";
  editConfig.flatProfile.floorAreaM2 = numOr("cfgAreaM2", editConfig.flatProfile.floorAreaM2);
  editConfig.flatProfile.boilerFlowTempC = numOr("cfgBoilerFlow", editConfig.flatProfile.boilerFlowTempC);
  if ($("cfgFloor")) editConfig.flatProfile.floor = Math.round(numOr("cfgFloor", editConfig.flatProfile.floor ?? 1));
  if ($("cfgWallConstruction")) editConfig.flatProfile.wallConstruction = $("cfgWallConstruction").value || "insulated";
  if ($("cfgTopFloor")) editConfig.flatProfile.isTopFloor = Boolean($("cfgTopFloor").checked);
  editConfig.flatProfile.maxPreheatMinutes = numOr("cfgMaxPreheat", editConfig.flatProfile.maxPreheatMinutes);
  editConfig.flatProfile.westSolarTrimC = numOr("cfgSolarTrim", editConfig.flatProfile.westSolarTrimC);

  editConfig.multiRoom = {
    masterBoilerRelayMode: $("cfgMasterRelayMode")?.value === "aggregated" ? "aggregated" : "independent",
  };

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
    provider: $("cfgGridCarbonProvider")?.value || editConfig.gridOpt?.provider || "auto",
    haCarbonEntity: $("cfgHaCarbonEntity")?.value.trim() || "",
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

  const validTariffs = ["fixed", "octopus", "octopus_agile", "octopus_cosy", "tou_static", "ha_tariff_sensor"];
  const selTariff = $("cfgTariffMode")?.value || "";
  const presetVal = $("cfgBoilerPreset")?.value || editConfig.energy?.boiler?.preset || "worcester_greenstar_4000_25";
  const presetDefaults = UI_BOILER_PRESETS[presetVal] || {};
  const minChKw = numOr("cfgBoilerMinKw", editConfig.energy?.boiler?.minChKw ?? presetDefaults.minChKw ?? 3.0);
  const maxChKw = Math.max(minChKw, numOr("cfgBoilerMaxKw", editConfig.energy?.boiler?.maxChKw ?? presetDefaults.maxChKw ?? 24.0));
  const resolvedLocSym = resolveLocale({ locale: editConfig.locale }).symbol;
  editConfig.energy = {
    ...(editConfig.energy || {}),
    heatingSource: $("cfgHeatingSource")?.value || editConfig.energy?.heatingSource || "gas_boiler",
    currencySymbol: editConfig.locale?.currencySymbol || resolvedLocSym,
    tariffMode: validTariffs.includes(selTariff)
      ? selTariff
      : (validTariffs.includes(editConfig.energy?.tariffMode) ? editConfig.energy.tariffMode : "fixed"),
    unitRatePence: numOr("cfgUnitRate", editConfig.energy?.unitRatePence ?? 6.24),
    standingChargePence: numOr("cfgGasStanding", editConfig.energy?.standingChargePence ?? 31.6),
    boilerOutputKw: numOr("cfgBoilerKw", editConfig.energy?.boilerOutputKw ?? 5.5),
    octopusRegion: ($("cfgOctopusRegion").value.trim().toUpperCase() || "C"),
    haTariff: {
      ...(editConfig.energy?.haTariff || {}),
      entityId: $("cfgHaTariffEntity")?.value.trim().toLowerCase() || "",
      gasEntityId: $("cfgHaTariffGasEntity")?.value.trim().toLowerCase() || "",
      unitScale: $("cfgHaTariffScale")?.value || "auto",
    },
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

  editConfig.smartMeter = collectSmartMeterPatch();
  editConfig.notifications = collectNotificationsPatch();
  if ($("cfgMqttEnabled")) {
    const parseCsv = (id) => String($(id)?.value || "").split(",").map((s) => s.trim()).filter(Boolean);
    const mqttPw = $("cfgMqttPass")?.value || "";
    const boilerTok = $("cfgBoilerBusToken")?.value || "";
    const octKey = $("cfgOctopusKey")?.value.trim() || "";
    const haTok = $("cfgHaToken")?.value.trim() || "";
    editConfig.bridges = {
      mqtt: {
        enabled: Boolean($("cfgMqttEnabled").checked),
        host: $("cfgMqttHost").value.trim() || "127.0.0.1",
        port: numOr("cfgMqttPort", 1883),
        username: $("cfgMqttUser").value.trim(),
        ...(mqttPw ? { password: mqttPw } : {}),
        ...(clearSecretFlags.mqttPassword ? { clearPassword: true } : {}),
      },
      boilerBus: {
        enabled: Boolean($("cfgBoilerBusEnabled").checked),
        protocol: $("cfgBoilerBusProto").value || "ems_esp",
        transport: $("cfgBoilerBusTransport").value || "http",
        baseUrl: $("cfgBoilerBusUrl").value.trim(),
        minFlowC: Math.round(numOr("cfgBoilerMinFlow", 38)),
        maxFlowC: Math.round(numOr("cfgBoilerMaxFlow", 68)),
        autoModulateFlow: Boolean($("cfgBoilerAutoMod").checked),
        ebusdCircuit: $("cfgBoilerEbusdCircuit")?.value.trim() || "bai",
        ebusdTopicPrefix: $("cfgBoilerEbusdPrefix")?.value.trim() || "ebusd",
        haEntities: {
          ...(editConfig.bridges?.boilerBus?.haEntities || {}),
          flowTempEntity: $("cfgBoilerHaFlow")?.value.trim().toLowerCase() || "",
          returnTempEntity: $("cfgBoilerHaReturn")?.value.trim().toLowerCase() || "",
          modulationEntity: $("cfgBoilerHaMod")?.value.trim().toLowerCase() || "",
          powerKwEntity: $("cfgBoilerHaPowerKw")?.value.trim().toLowerCase() || "",
          thermalKwEntity: $("cfgBoilerHaThermalKw")?.value.trim().toLowerCase() || "",
          heatingActiveEntity: $("cfgBoilerHaHeating")?.value.trim().toLowerCase() || "",
          dhwActiveEntity: $("cfgBoilerHaDhw")?.value.trim().toLowerCase() || "",
          targetFlowEntity: $("cfgBoilerHaTargetFlow")?.value.trim().toLowerCase() || "",
        },
        fieldMap: {
          ...(editConfig.bridges?.boilerBus?.fieldMap || {}),
          telemetryPath: $("cfgBoilerGenericTelPath")?.value.trim() || "",
          commandPath: $("cfgBoilerGenericCmdPath")?.value.trim() || "",
          flowTempPath: $("cfgBoilerGenericFlowPath")?.value.trim() || "",
          returnTempPath: $("cfgBoilerGenericReturnPath")?.value.trim() || "",
          modulationPath: $("cfgBoilerGenericModPath")?.value.trim() || "",
          heatingActivePath: $("cfgBoilerGenericHeatPath")?.value.trim() || "",
        },
        ...(boilerTok ? { apiToken: boilerTok } : {}),
        ...(clearSecretFlags.boilerToken ? { clearApiToken: true } : {}),
      },
      haEnergy: {
        ...(editConfig.bridges?.haEnergy || {}),
        enabled: Boolean($("cfgHaEnergyEnabled")?.checked),
        gasEntityId: $("cfgHaEnergyGas")?.value.trim().toLowerCase() || "",
        elecEntityId: $("cfgHaEnergyElec")?.value.trim().toLowerCase() || "",
        elecPowerEntityId: $("cfgHaEnergyPower")?.value.trim().toLowerCase() || "",
        solarExportEntityId: $("cfgHaEnergySolar")?.value.trim().toLowerCase() || "",
        gasUnit: $("cfgHaEnergyGasUnit")?.value || "auto",
        gasM3ToKwh: numOr("cfgHaEnergyM3Factor", 11.1868),
      },
      genericMqttMeter: {
        ...(editConfig.bridges?.genericMqttMeter || {}),
        enabled: Boolean($("cfgMqttMeterEnabled")?.checked),
        gasTopic: $("cfgMqttMeterGasTopic")?.value.trim() || "",
        gasValuePath: $("cfgMqttMeterGasPath")?.value.trim() || "",
        gasUnit: $("cfgMqttMeterGasUnit")?.value || "kwh",
        gasM3ToKwh: numOr("cfgMqttMeterM3Factor", 11.1868),
        elecTopic: $("cfgMqttMeterElecTopic")?.value.trim() || "",
        elecValuePath: $("cfgMqttMeterElecPath")?.value.trim() || "",
        elecUnit: $("cfgMqttMeterElecUnit")?.value || "kwh",
      },
      glowCad: {
        enabled: Boolean($("cfgGlowCadEnabled").checked),
        topicPrefix: $("cfgGlowCadPrefix").value.trim() || "glow/CAD/SENSOR",
      },
      octopus: {
        enabled: Boolean($("cfgOctopusEnabled").checked),
        accountNumber: $("cfgOctopusAcct").value.trim(),
        ...(octKey ? { apiKey: octKey } : {}),
        ...(clearSecretFlags.octopusApiKey ? { clearApiKey: true } : {}),
      },
      solarPv: {
        enabled: Boolean($("cfgSolarPvEnabled").checked),
        exportTopic: $("cfgSolarPvTopic").value.trim(),
        minExportWatts: numOr("cfgSolarPvMinW", 1200),
      },
      ha: {
        enabled: Boolean($("cfgHaEnabled").checked),
        baseUrl: $("cfgHaUrl").value.trim(),
        windowContactEntities: parseCsv("cfgHaWindows"),
        personEntities: parseCsv("cfgHaPersons"),
        ...(haTok ? { token: haTok } : {}),
        ...(clearSecretFlags.haToken ? { clearToken: true } : {}),
      },
    };
  }
}

// Never sends stale mode.activeMode / wfhToday / holidayReturnAt / tomorrowSchedule — ONLY manualHoldMinutes!
async function persistAllSettings({ silent = false, includeScheduleIfDirty = true } = {}) {
  collectSettingsIntoEditConfig();
  const nextDriver = editConfig.thermostat?.driver || "matter";
  const exitingDemo = Boolean(state?.demoMode && nextDriver !== "simulated");
  const energyPatch = editConfig.energy ? structuredClone(editConfig.energy) : undefined;
  if (exitingDemo && energyPatch) {
    delete energyPatch.learned;
    if (energyPatch.boiler) delete energyPatch.boiler.calibratedHtcWPerK;
  }
  const patch = {
    locale: structuredClone(editConfig.locale),
    location: structuredClone(editConfig.location),
    thermostat: {
      driver: nextDriver,
      defaultControlStyle: editConfig.thermostat?.defaultControlStyle || "relay_tpi",
      defaultDeadbandC: editConfig.thermostat?.defaultDeadbandC ?? 0.3,
    },
    presence: structuredClone(editConfig.presence),
    openWindow: structuredClone(editConfig.openWindow),
    mode: { manualHoldMinutes: numOr("cfgManualHold", editConfig.mode?.manualHoldMinutes ?? 120) },
    flatProfile: structuredClone(editConfig.flatProfile),
    multiRoom: structuredClone(editConfig.multiRoom),
    sensorControl: structuredClone(editConfig.sensorControl),
    gridOpt: structuredClone(editConfig.gridOpt),
    maintenance: structuredClone(editConfig.maintenance),
    watchdog: structuredClone(editConfig.watchdog),
    energy: energyPatch,
    smartMeter: structuredClone(editConfig.smartMeter),
    notifications: structuredClone(editConfig.notifications),
    ...(editConfig.bridges ? { bridges: structuredClone(editConfig.bridges) } : {}),
  };
  if (includeScheduleIfDirty && dirtySections.has("schedule")) {
    collectScheduleIntoEditConfig();
    patch.temperatures = structuredClone(editConfig.temperatures);
    patch.schedules = structuredClone(editConfig.schedules);
  }
  if (exitingDemo) {
    if (!(await ensureExitDemoBeforeRealHardware(nextDriver))) return null;
  } else if (!state?.demoMode && (state?.rooms?.length || 0) > 0 && nextDriver === "simulated") {
    const confirmed = await openConfirmModal({
      title: "Switch Live Home to Demo Mode?",
      body: "You already have physical thermostat(s) configured. Exiting Demo Mode later clears telemetry tables (readings, EKF state, boiler telemetry, thermal samples). Continue?",
      confirmLabel: "Switch to Demo Mode",
      danger: true,
    });
    if (!confirmed) return null;
  }
  const res = await api("PUT", "/api/config", patch);
  editConfig = structuredClone(res.config);
  lastServerConfig = structuredClone(res.config);
  clearDirtySections();
  renderStatus(res.status);
  populateForms();
  if (!silent) showToast("All settings saved");
  return res;
}

$("btnSaveSettings")?.addEventListener("click", async () => {
  await withPendingButton($("btnSaveSettings"), async () => {
    try {
      await persistAllSettings();
    } catch (e) { showToast(e.message); }
  });
});

$("btnSaveSettingsSticky")?.addEventListener("click", async () => {
  const btn = $("btnSaveSettingsSticky");
  await withPendingButton(btn, async () => {
    try {
      if (dirtySections.has("settings")) {
        await persistAllSettings({ includeScheduleIfDirty: true });
      } else if (dirtySections.has("schedule")) {
        await saveScheduleChanges();
      }
    } catch (e) { showToast(e.message); }
  });
});

window.addEventListener("beforeunload", (e) => {
  if (dirtySections.size > 0) {
    e.preventDefault();
    e.returnValue = "";
  }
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
    if (p.heatingSource && $("cfgHeatingSource")) $("cfgHeatingSource").value = p.heatingSource;
    if ($("cfgBoilerMinKw")) $("cfgBoilerMinKw").value = p.minChKw;
    if ($("cfgBoilerMaxKw")) $("cfgBoilerMaxKw").value = p.maxChKw;
  }
  markSectionDirty("settings");
});

$("cfgLocaleCurrency")?.addEventListener("change", (e) => {
  if (e.target.value !== "CUSTOM") {
    if ($("cfgCurrencySymbol")) $("cfgCurrencySymbol").value = "";
    if ($("cfgLocaleMinorSymbol")) $("cfgLocaleMinorSymbol").value = "";
  }
  markSectionDirty("settings");
});

$("cfgBoilerBusProto")?.addEventListener("change", () => {
  syncBoilerBusProtoFields();
  const proto = $("cfgBoilerBusProto")?.value;
  const trEl = $("cfgBoilerBusTransport");
  if (trEl) {
    if (proto === "ha_heat_source") trEl.value = "ha";
    else if (proto === "ebusd") trEl.value = trEl.value === "ha" ? "mqtt" : trEl.value;
    else if (trEl.value === "ha") trEl.value = "http";
  }
  markSectionDirty("settings");
});

$("addBindingDriver")?.addEventListener("change", () => {
  const isMqtt = $("addBindingDriver")?.value === "mqtt_climate";
  $("addBindingMqttPresetWrap")?.classList.toggle("hidden", !isMqtt);
});

$("btnSettingsHaDiscover")?.addEventListener("click", async () => {
  await withPendingButton($("btnSettingsHaDiscover"), async () => {
    await discoverHaEntitiesInto("settingsHaDiscoverList", {
      saveUrlId: "cfgHaUrl",
      saveTokenId: "cfgHaToken",
      onPick: ({ entityId, name, domain }) => {
        if ($("addBindingDriver")) $("addBindingDriver").value = "ha_climate";
        $("addBindingMqttPresetWrap")?.classList.add("hidden");
        if ($("addBindingRole")) $("addBindingRole").value = domain === "sensor" ? "sensor" : "thermostat";
        if ($("addBindingExternalId")) $("addBindingExternalId").value = entityId;
        if ($("addBindingName") && name) $("addBindingName").value = name;
        showToast(`Filled ${entityId} — tap + Add Binding`);
      },
    });
  });
});

$("btnAddBinding")?.addEventListener("click", async () => {
  const bDrv = $("addBindingDriver")?.value || "ha_climate";
  const role = $("addBindingRole")?.value || "thermostat";
  const externalId = $("addBindingExternalId")?.value.trim() || "";
  const name = $("addBindingName")?.value.trim() || externalId;
  const externalOverrideMode = $("addBindingOverrideMode")?.value || "manual_hold";
  const setpointStepC = Number($("addBindingStepC")?.value || 0.5);
  const preset = $("addBindingMqttPreset")?.value || "zigbee2mqtt_trv";
  if (!externalId) return showToast("Enter an HA entity_id or MQTT device topic");
  await withPendingButton($("btnAddBinding"), async () => {
    try {
      if (!(await ensureExitDemoBeforeRealHardware(bDrv))) return;
      const curDriver = state?.config?.thermostat?.driver || "matter";
      const realRooms = (state?.rooms || []).filter((r) => (r.thermostat?.driver || curDriver) !== "simulated");
      const nextHubDriver = curDriver === bDrv || curDriver === "hybrid"
        ? curDriver
        : (realRooms.length > 0 ? "hybrid" : bDrv);
      const bindingObj = {
        driver: bDrv,
        role,
        externalId,
        name,
        externalOverrideMode,
        setpointStepC,
        ...(bDrv === "mqtt_climate" ? { preset, baseTopic: externalId } : {}),
      };
      const res = await api("POST", "/api/thermostat/bindings", {
        driver: nextHubDriver,
        binding: bindingObj,
      });
      if ($("addBindingExternalId")) $("addBindingExternalId").value = "";
      if ($("addBindingName")) $("addBindingName").value = "";
      renderStatus(res.status);
      showToast(`Added ${name} (${formatDriverLabel(bDrv)})`);
    } catch (err) {
      showToast(err.message);
    }
  });
});

const NON_CONFIG_SETTINGS_SELECTOR =
  "#settingsSearchInput, #cfgLocQuery, #addRoomName, #addMatterCode, #importBackupFile, #cfgKioskModeToggle, #arrivalWebhookUrl, .lan-slot-sel, #addBindingDriver, #addBindingRole, #addBindingExternalId, #addBindingName, #addBindingOverrideMode, #addBindingStepC, #addBindingMqttPreset";

function isSettingsConfigControl(target) {
  const ctrl = target?.closest?.("input, select, textarea");
  if (!ctrl) return false;
  if (ctrl.readOnly || ctrl.matches(NON_CONFIG_SETTINGS_SELECTOR)) return false;
  if (ctrl.closest("#roomsEditor, #bindingsEditor")) return false;
  return true;
}

$("tab-settings")?.addEventListener("input", (e) => {
  if (isSettingsConfigControl(e.target)) markSectionDirty("settings");
});
$("tab-settings")?.addEventListener("change", (e) => {
  if (isSettingsConfigControl(e.target)) markSectionDirty("settings");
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

// Scoped save: only saves smartMeter section before syncing (never commits unrelated dirty edits)
$("btnSyncSmartMeter")?.addEventListener("click", async () => {
  const btn = $("btnSyncSmartMeter");
  btn.disabled = true;
  btn.textContent = "Syncing with Glowmarkt DCC...";
  try {
    if ($("cfgSmEnabled")) $("cfgSmEnabled").checked = true;
    const smPatch = collectSmartMeterPatch();
    const saveRes = await api("PUT", "/api/config", { smartMeter: smPatch });
    clearSecretFlags.smPassword = false;
    editConfig.smartMeter = structuredClone(saveRes.config.smartMeter);
    const res = await api("POST", "/api/smart-meter/sync", {}, {}, 25000);
    if (res.status) renderStatus(res.status);
    loadHistory();
    showToast(`Synced ${res.gasIntervals || 0} gas & ${res.elecIntervals || 0} elec intervals`);
  } catch (e) {
    showToast(e.message || "Smart meter sync failed");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Smart Meter & Sync Now";
  }
});

// Scoped save: only saves notifications section before sending test alert
$("btnTestNotif")?.addEventListener("click", async () => {
  const btn = $("btnTestNotif");
  btn.disabled = true;
  try {
    const notifPatch = collectNotificationsPatch();
    const saveRes = await api("PUT", "/api/config", { notifications: notifPatch });
    clearSecretFlags.ntfyTopicUrl = false;
    clearSecretFlags.ntfyToken = false;
    clearSecretFlags.tgToken = false;
    clearSecretFlags.whUrl = false;
    editConfig.notifications = structuredClone(saveRes.config.notifications);
    const res = await api("POST", "/api/notifications/test", {});
    const list = Array.isArray(res?.results) ? res.results : [];
    const failed = list.filter((r) => !r.ok);
    const passed = list.filter((r) => r.ok);
    if (failed.length === 0 && res.sent) {
      const names = passed.map((r) => r.channel).join(", ");
      showToast(names ? `Test alert delivered (${names})!` : "Test alert delivered!");
    } else if (passed.length > 0 && failed.length > 0) {
      const failDesc = failed.map((r) => `${r.channel}: ${r.error || "failed"}`).join("; ");
      showToast(`Partial delivery (${passed.map((r) => r.channel).join(", ")} ok) — failed: ${failDesc}`);
    } else if (failed.length > 0) {
      const failDesc = failed.map((r) => `${r.channel}: ${r.error || "failed"}`).join("; ");
      showToast(`Alert failed — ${failDesc}`);
    } else {
      showToast("Alert failed: check channel credentials");
    }
  } catch (e) {
    showToast(e.message);
  } finally {
    btn.disabled = false;
  }
});

// --- Tabs Navigation (with ARIA selected states, scroll reset & automatic flow-sim refresh) ---
function switchTab(tab, { scrollTop = true } = {}) {
  const btn = document.querySelector(`.nav-btn[data-tab="${tab}"]`);
  if (!btn) return;
  document.querySelectorAll(".nav-btn").forEach((b) => {
    const active = b === btn;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  syncRovingTabindex(document.querySelector(".bottom-nav"));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
  if (scrollTop) {
    try { window.scrollTo({ top: 0, behavior: "instant" }); } catch { window.scrollTo(0, 0); }
  }
  if (tab === "history") {
    const historyStale = !lastHistoryFetchedAt || (Date.now() - lastHistoryFetchedAt >= 60000);
    if (lastHistoryNodeId !== getEffectiveNodeId() || lastReadings.length === 0 || historyStale) {
      loadHistory();
    } else {
      drawTempChart(lastReadings);
    }
    loadActivity();
    scheduleFlowSimulation(true);
    fetchEmpcPlanIfNeeded(false);
    fetchAnalyticsIfNeeded(false);
    runWhatIfReplay();
    requestAnimationFrame(() => redrawVisibleAnalyticsCanvases());
  } else if (tab === "schedule") {
    renderScheduleTimeline();
    fetchAnalyticsIfNeeded(false);
  }
}

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// --- Live SSE Connection (battery-friendly background pause + bfcache + mobile handoff recovery) ---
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
  if (statusRefreshInFlight || authBlocked) return Promise.resolve(null);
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
      if (!authBlocked) {
        serverReachable = false;
        if (state) renderStatus(state, { fromOfflineCache: true });
        else updateConnectionBanner(null, false);
      }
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
    if (authBlocked) return;
    serverReachable = false;
    if (state) renderStatus(state, { fromOfflineCache: true });
    else updateConnectionBanner(null, false);
    if (!document.hidden) {
      const delay = Math.min(30000, 3000 * Math.pow(2, sseRetryAttempt));
      sseRetryAttempt = Math.min(sseRetryAttempt + 1, 5);
      sseReconnectTimer = setTimeout(() => {
        sseReconnectTimer = null;
        if (authBlocked || document.hidden) return;
        refreshStatusNow();
        connectSSE();
      }, delay);
    }
  };
}

function reconnectOnNetworkChange() {
  if (document.hidden || authBlocked) return;
  disconnectSSE();
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    if (authBlocked || document.hidden) return;
    refreshStatusNow();
    connectSSE();
  }, 800);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    bgDisconnectTimer = setTimeout(disconnectSSE, 15000);
  } else {
    if (bgDisconnectTimer) { clearTimeout(bgDisconnectTimer); bgDisconnectTimer = null; }
    if (authBlocked) return;
    refreshStatusNow();
    if (!activeEventSource || (Date.now() - lastServerMessageAt > 35000)) {
      connectSSE();
    }
  }
});

window.addEventListener("pageshow", (e) => {
  if (e.persisted && !authBlocked) {
    refreshStatusNow();
    connectSSE();
  }
});

window.addEventListener("online", reconnectOnNetworkChange);
window.addEventListener("focus", () => {
  if (!document.hidden && !authBlocked && (Date.now() - lastServerMessageAt > 15000)) {
    refreshStatusNow();
  }
});
if (navigator.connection?.addEventListener) {
  navigator.connection.addEventListener("change", reconnectOnNetworkChange);
}

// Watchdog: never storms when auth-blocked or backoff timer is already armed
setInterval(() => {
  if (document.hidden || authBlocked || sseReconnectTimer) return;
  const age = lastServerMessageAt ? Date.now() - lastServerMessageAt : Infinity;
  if (!state || age > 45000) {
    refreshStatusNow();
    if (!activeEventSource || age > 60000) {
      connectSSE();
    }
  }
}, 10000);

// Auto-refresh Insights chart & 36h Predictive Timeline every 60s while viewing Insights or Kiosk
setInterval(() => {
  if (document.hidden || authBlocked) return;
  if ($("tab-history")?.classList.contains("active")) {
    loadHistory();
    fetchEmpcPlanIfNeeded(false);
  } else if (uiExperience.kiosk) {
    fetchEmpcPlanIfNeeded(false);
  }
}, 60000);

const HELP_TOPICS = {
  dial: {
    title: "Thermostat Dial",
    body: "Drag or tap around the ring, or press − / +, to set a temporary room temperature. The small dot shows how warm the room is right now, and the glowing handle shows your target.",
    tip: "Any manual change stays in place for your Manual Hold time so your schedule won't overwrite it right away. Tap 'Resume Auto' anytime to return to your normal timetable early.",
    labTitle: "Interactive Thermostat Dial (Universal ThermostatHub)",
    labBody: "Sets a capability-quantized temporary setpoint (0.1/0.5/1.0°C or 1°F UI step) over Matter, Home Assistant climate.*, MQTT, Hybrid, or Demo Mode with 15s write-echo filtering for clean Manual Hold / Enforce handling.",
    labTip: "Persisted across restarts for manualHoldMinutes; guarded by createDialRequestGuard() against out-of-order drags.",
  },
  boilerEfficiency: {
    title: "Boiler Efficiency",
    body: "Modern gas boilers capture extra heat from exhaust steam—cutting gas bills by roughly 6% to 9%—when the radiator water temperature dial on your boiler is turned down slightly (usually around 50°C to 58°C instead of 70°C).",
    tip: "Check 'Optimal Settings Advisor' on the Insights tab before turning your boiler dial down to see the safest money-saving setting for your flat.",
    labTitle: "Boiler Condensing Efficiency (Gross HHV)",
    labBody: "Models latent flue-vapour recovery once radiator return water drops below ~54°C. Lowering flow from 70°C (~84% gross HHV) to 58°C (return ~44°C, ~91% HHV) saves ~6–9% space-heating gas.",
    labTip: "Calibrated to Nesta / University of Salford Energy House (2022) lab curves using UK Gross Calorific Value (HHV).",
  },
  comfortScore: {
    title: "24-Hour Comfort Score",
    body: "Rates from 0 to 100 how steadily your home stayed at your chosen target temperature while you were home over the last 24 hours, with a small note if indoor air was unusually dry or humid.",
    tip: "Saving energy never lowers your score: Away periods, Holiday mode, Off mode, and night-time cooldowns are automatically excluded.",
    labTitle: "24-Hour Comfort Stability Score",
    labBody: "Scores |T_air − T_target| tracking (0–100) strictly across occupied heating intervals over the last 24h, applying a gentle penalty only outside the 35%–65% RH comfort band.",
    labTip: "Away, Holiday, Off, and deliberate downward setback cooldowns are excluded from the denominator.",
  },
  heating24h: {
    title: "Past 24h Heating & Cost (Already Used)",
    body: "Looks backward over the last 24 hours: shows how long your heating ran and estimates what that cost using actual recorded temperatures, weather, and your tariff. Because it measures the past 24 hours, it will naturally differ from the forward-looking Next 24h Forecast on Insights whenever tomorrow is colder or milder than yesterday.",
    tip: "Connect your UK Smart Meter in Settings to sharpen these past cost estimates with real half-hourly gas readings.",
    labTitle: "Past 24h Boiler Runtime & 3-Regime Cost (Backward-Looking)",
    labBody: "Integrates backward 24h 3-regime boiler modulation (cold-start loop ramp, active warm-up, steady-state TPI maintenance) from recorded Matter telemetry, historical outdoor weather, and your fuel tariff. Compare against the forward-looking Next 24h Forecast in Insights only after accounting for outdoor ΔT changes.",
    labTip: "UK Bright / DCC smart-meter sync auto-calibrates calm HTC and warm-up boiler output (kW) from half-hourly gas intervals.",
  },
  quickBoost: {
    title: "Quick Boost (Timed Warm-Up)",
    body: "One tap to warm up quickly. The left two buttons heat for a fixed time (30 min or 1 hour) and show roughly how many degrees warmer the room will get. The right two aim for a specific temperature and calculate how long your heating really needs.",
    tip: "Quick Boost cancels automatically if everyone leaves home, or you can tap 'Resume Auto' below the dial to stop it early.",
    labTitle: "Hybrid Physics-Adaptive Quick Boost",
    labBody: "Uses learned heat-up rate, outdoor ΔT derating, wind chill, and cold-loop lag to predict realistic ΔT gain on fixed-time chips and realistic ETA + hold duration on target chips.",
    labTip: "Persisted in SQLite across restarts and cleared automatically on Auto-Away.",
  },
  operatingMode: {
    title: "Operating Modes & WFH",
    body: "Auto follows your daily schedule. Eco holds a gentler money-saving temperature, Off pauses heating (while keeping Frost Protection armed), and Holiday protects your home while you travel and can pre-warm before you get back. Both Eco and Off can be timed to switch back to Auto automatically.",
    tip: "Flipping 'WFH Schedule' uses your Work-From-Home timetable for today only and resets automatically at midnight.",
    labTitle: "Operating Modes, Timed Auto-Resume & WFH Profile",
    labBody: "Auto executes active timetable; Eco/Off support timed modeUntil expiry (1h–6h, next block, or home-timezone datetime) and convex maxU/noPreheat forecast constraints; Holiday schedules weather-adapted return pre-heat ahead of holidayReturnAt.",
    labTip: "Priority 0 frost_guard unconditionally wraps Off and Holiday; WFH resets at local midnight.",
  },
  weatherModel: {
    title: "Local Weather & Home Warmth",
    body: "Uses live local weather to see how chilly, windy, or sunny it is outside. On windy freezing mornings, heating starts slightly earlier; on bright sunny afternoons, heating gently backs off so free sunshine warms your home.",
    tip: "Enter your postcode or city in Settings → Location so local forecasts stay accurate.",
    labTitle: "Local Weather, Directional Wind & Tilted-Facade Solar Model",
    labBody: "Combines Open-Meteo hourly weather with floor area, BS EN 442 radiator flow scaling, windward infiltration multiplier, and hemisphere-agnostic tilted-facade direct solar irradiance.",
    labTip: "Feeds Adaptive Pre-Heat lead time, Facade Solar Anti-Overshoot trim, and 2R2C EKF wind-coupled G_ia(v_wind).",
  },
  airHealth: {
    title: "Air Health & Damp Risk",
    body: "Checks your indoor humidity alongside how cold your outside walls get, warning you if moisture is high enough to cause condensation or mould on cold corners.",
    tip: "It also compares indoor vs. outdoor moisture so it only recommends opening windows when outside air is actually drier.",
    labTitle: "Air Health, Dew Point & ISO 13788 Cold-Wall Condensation",
    labBody: "Computes Alduchov-Eskridge (1996) dew point and cold-corner surface temperature via thermally lagged ISO 13788 / BRE IP 1/06 f_Rsi factors adapted to wallConstruction and top-floor exposure.",
    labTip: "Sustained wall surface RH >= 80% promotes mould germination; outdoor dew point gates ventilation advice.",
  },
  presence: {
    title: "Home / Away Wi-Fi Detection",
    body: "Automatically turns heating down when everyone's phone leaves your home Wi-Fi—with zero GPS tracking—and warms back up as soon as anyone returns. Tap 'Heading Home' while commuting to start warming early.",
    tip: "Use 'Force Home' temporarily if guests or pets are home while your own phones are away.",
    labTitle: "Local Wi-Fi Presence, Sleep Lock & Geofencing",
    labBody: "Detects household phones locally via pure-JS multicast mDNS, TCP/62078 wake probes, ICMP ping, and kernel ARP/NDP tables (OR-fused with HA person.* when enabled), guarded by Overnight Sleep Lock.",
    labTip: "POST /api/presence/arriving or /api/presence/geofence with X-Webhook-Secret triggers instant commute pre-warm or early departure Away.",
  },
  tempChart: {
    title: "Climate & Boiler Activity Chart",
    body: "Shows your indoor temperature (amber), target (dashed line), outdoor temperature (blue), humidity (green), and shaded bars whenever heating was active across Today, 6h, 24h, or 7 days.",
    tip: "Tap any coloured pill above the chart to show or hide that line, or tap anywhere on the graph to see exact values.",
    labTitle: "Dual-Axis Telemetry & Boiler Activity Chart",
    labBody: "Plots indoor/target/outdoor temperature (left axis), relative humidity (right axis %), and inferred/metered boiler firing bands with outage-gap splitting (splitContiguousSegments).",
    labTip: "All readings persist locally in SQLite with unlimited retention and 1-tap CSV export.",
  },
  energyCost: {
    title: "Heating & Hot Water Cost & Savings",
    body: "Shows how much energy and money your heating used for the selected time window (and measured Hot Water & Total Boiler Gas whenever a Direct Boiler Bus bridge is connected), plus savings from condensing operation and Auto-Away / Open Window pauses.",
    tip: "Works with fixed tariffs as well as UK Octopus Tracker, Agile, Cosy, and 3-band Time-of-Use tariffs. Gas hobs are separate from the boiler bus.",
    labTitle: "Heating & Hot Water Cost (Boiler Bus / 3-Regime Blend)",
    labBody: "Blends per-slot EMS-ESP/OpenTherm measured CH & DHW Gross (HHV) kWh on covered 30-min slots with 3-regime simulated CH on uncovered slots, priced per-slot against your active tariff; compares CH against an 84% HHV 70°C baseline (Condensing Saved) plus physics-grounded Away/Window avoided fuel.",
    labTip: "Supports Fixed p/kWh, Octopus Tracker, Agile, Cosy, and Static 3-Band ToU tariffs.",
  },
  learnedPhysics: {
    title: "Learned Home Heating Speed",
    body: "Unbound Heat automatically measures how quickly your flat warms up and how slowly it cools down overnight, using your home's real behaviour to time pre-heating and Quick Boost accurately.",
    tip: "You don't need to touch 'Recalibrate' day-to-day—it updates on its own, though tapping it runs a fresh calculation anytime.",
    labTitle: "Adaptive 2-Node Thermal Physics Engine",
    labBody: "Learns calm HTC and thermal mass from overnight cooldowns (8-iteration MAD-Huber IRLS MAP wind regression) and UK DCC half-hourly smart-meter feedback via a 7-stage watermark-gated calibrator with prequential scoring.",
    labTip: "Tap Recalibrate anytime to trigger a force-refreshed 7-stage + 2R2C EKF calibration pass and regenerate the 24h eMPC plan.",
  },
  gridCare: {
    title: "Grid Carbon & Heating Care",
    body: "Shows how green electricity is right now (via UK National Grid ESO or a Home Assistant Electricity Maps entity), counts down days until your annual service, and tracks heating hours toward your next pressure and radiator-bleed check.",
    tip: "Enter your last service date in Settings so you get a helpful annual reminder.",
    labTitle: "Grid Carbon (UK NESO / HA Carbon Sensor) & Boiler Maintenance",
    labBody: "Fetches GB NESO regional carbon intensity or subscribes to a local HA gCO₂/kWh entity (e.g. Electricity Maps), tracks annual service countdown, and integrates heating_totals runtime toward bleedCheckHours.",
    labTip: "Grid carbon shifting applies strictly to heat pumps / electric tariffs (never wasting gas on a flat-rate gas boiler).",
  },
  activityLog: {
    title: "Decision & Activity Log",
    body: "A simple chronological diary showing every time heating switched schedule blocks, boosted, paused for an open window, went Away, or sent an alert.",
    tip: "Everything stays private in your own local database.",
    labTitle: "SQLite Decision & Event Audit Log",
    labBody: "Chronological local audit trail of schedule transitions, Matter setpoint writes, presence state changes, open-window pauses, boosts, watchdogs, and push alerts.",
    labTip: "Stored permanently in SQLite events table with unlimited retention.",
  },
  suggestions: {
    title: "Smart Schedule Suggestions",
    body: "If you keep nudging the temperature up or down around the same time of day over several days, Unbound Heat notices and suggests updating your timetable for you.",
    tip: "Nothing ever changes behind your back—your schedule only updates if you tap Apply.",
    labTitle: "21-Day Manual Adjustment Pattern Miner",
    labBody: "Clusters manual overrides and boosts over the past 21 days in SQLite; emits a schedule block suggestion once >= 3 distinct weekday or weekend days share a directional nudge.",
    labTip: "Explicit opt-in: never mutates schedules without user confirmation.",
  },
  presets: {
    title: "Temperature Presets",
    body: "Your four go-to temperatures used automatically when returning from Holiday (Day / Return), when everyone leaves (Away), when you tap Eco, and while travelling (Holiday).",
    tip: "Remember to tap 'Save Schedules' below after changing any preset.",
    labTitle: "Core Mode Setpoint Presets",
    labBody: "Defines config.temperatures: dayC (fallback & Holiday return), awayC, ecoC, and holidayC (subject to Priority 0 frost_guard floor).",
    labTip: "Optimal Settings Advisor checks away/night setbacks against the VTT cold-wall moisture floor.",
  },
  schedule24h: {
    title: "24-Hour Schedule",
    body: "Set different daily timetables for Weekdays, Weekends, and Work-From-Home days. Set each block to the time you want the room to BE warm—not when the boiler should turn on.",
    tip: "Overnight temperatures carry smoothly past midnight and adjust automatically when the clocks change.",
    labTitle: "24-Hour Multi-Profile Visual Schedule",
    labBody: "Maintains separate weekday, weekend, and WFH block arrays with cross-midnight next-day lookahead and DST-safe home-timezone arithmetic.",
    labTip: "Adaptive Pre-Heat and eMPC look across 00:00 using tomorrow's resolved profile (including Tomorrow Override).",
  },
  roomsMatter: {
    title: "Rooms, Thermostat Drivers & Follow-Me Steering",
    body: "Connect thermostats and room sensors via Home Assistant (any climate.* brand), Matter-over-Thread, MQTT (Zigbee2MQTT, ESPHome, Shelly), Hybrid mode, or try Demo Mode. 'Schedule Offset' shifts a room warmer/cooler vs your schedule; 'Follow-Me' steers heating by day/night sensors.",
    tip: "Set Override Authority to 'Manual Hold' to respect wall-dial adjustments, or 'Enforce' for thermostats with stubborn vendor app schedules.",
    labTitle: "ThermostatHub Drivers, Bindings, Override Authority & Follow-Me",
    labBody: "Multiplexes Matter, HA climate.*, MQTT, Hybrid, and Simulated drivers via persisted integer nodeIds (POST /api/thermostat/bindings). Supports per-device controlStyle, setpointStepC (0.1/0.5/1.0°C), manual_hold vs enforce override authority, scheduleOffsetC, Aggregated relay, and ±3.0°C Follow-Me.",
    labTip: "Follow-Me excludes stale/open-window sensors and protects the primary room via overheat guard and stall shedder.",
  },
  presencePhones: {
    title: "Phones for Auto-Away & Sleep Lock",
    body: "Tap 'Scan Wi-Fi Devices' to pick household phones. Keep 'Overnight Sleep Lock' ON so sleeping phones at 3 AM never falsely turn heating down, and leave 'Strict MAC Binding' OFF for modern iPhones and Androids.",
    tip: "You can optionally use the Webhook link with Apple Shortcuts to warm your home automatically while commuting.",
    labTitle: "Wi-Fi Presence, Overnight Sleep Lock & Geofence Webhooks",
    labBody: "Assigns LAN phones for local ARP/mDNS/TCP-62078 polling. Sleep Lock blocks overnight Wi-Fi deep-sleep false Auto-Away; non-strict MAC tolerates iOS 18 rotating Private MACs.",
    labTip: "Pass optional arrivalSecret via X-Webhook-Secret header on POST /api/presence/arriving or /api/presence/geofence.",
  },
  location: {
    title: "Location, Currency & Temperature Units",
    body: "Search any city or postcode worldwide to configure local weather, solar irradiance, timezone, currency (£/€/$/CHF/kr or custom), and °C/°F display.",
    tip: "Your location is only used for local weather—never tracked. Internal thermal math always stays in precise °C even when displaying °F.",
    labTitle: "Worldwide Geocoding, Locale Currency & °C/°F Display Boundary",
    labBody: "Resolves coordinates & IANA timezone via Open-Meteo (or postcodes.io for GB), auto-suggesting currency and °C/°F. All SQLite storage, EKF, and eMPC physics remain strictly SI °C; formatting happens only at the UI/prose boundary via units.mjs.",
    labTip: "Supports worldwide cities and postcodes plus custom currency symbols.",
  },
  openWindow: {
    title: "Open Window Pause & Manual Hold",
    body: "Automatically pauses heating for a short spell when a sudden cold draught shows a window is open—while ignoring hot shower steam—and resumes early once the room warms back up. Manual Hold sets how long dial changes last before returning to Auto.",
    tip: "Most homes work well with default Open Window settings and a 60–180 minute Manual Hold.",
    labTitle: "Open Window Detection (ΔT + Dew Point) & Manual Hold",
    labBody: "Combines high-resolution per-room ΔT drop over lookback window with indoor dew-point drop verification (rejecting hot shower steam) and auto-releases early on sustained indoor temperature rise.",
    labTip: "Connect Home Assistant binary_sensor contacts in Bridges for instant 0s shutoff.",
  },
  thermalBoiler: {
    title: "Your Home Profile & Smart Savings",
    body: "Enter basic details about your home (size, wall type, boiler radiator dial temp) and turn on automatic helpers: Adaptive Pre-Heat (warms earlier on frosty mornings), Solar Trim (backs off in bright sun), Coast-In (avoids overshooting), and Optimal Stop (coasts gently into bedtime).",
    tip: "Keep 'Boiler Flow Temp' matched to the radiator temperature shown on your boiler's front display.",
    labTitle: "Building Fabric Priors, EN 442 Flow & Control Modifiers",
    labBody: "Configures homeType, areaM2, storey, wallConstruction (feeding HTC/C_th priors and ISO 13788 f_Rsi), boilerFlowC, Adaptive Pre-Heat, Optimal Stop, Facade Solar Trim, Coast-In (OLS slope + 12m latch / 15m cooldown), and Grid Shifting.",
    labTip: "Keep boilerFlowC synced with your physical boiler dial for accurate EN 442 simulation and Advisor checks.",
  },
  tariffWatchdog: {
    title: "Heating System, Energy Tariffs & Safety Alerts",
    body: "Pick your heating source (gas boiler, heat pump, or direct electric), a generic or brand preset, and your tariff (Fixed, 3-Band ToU, Home Assistant Nord Pool/Tibber/ENTSO-E/Amber price sensor, or UK Octopus). Keep Boiler Fault Watchdog ON for heating failure alerts.",
    tip: "Tick 'Gas Hob Shares Smart Meter' if you cook with gas, and pick a Generic preset to let Unbound Heat auto-learn your system.",
    labTitle: "Boiler/Heat-Pump Specs, Global Tariff Engine & Fault Watchdogs",
    labBody: "Configures heatingSource, neutral/brand presets (minChKw/maxChKw/maxDhwKw), controlType (relay_tpi vs modulating), tariff engine (Fixed, ha_tariff_sensor, Static 3-Band ToU, UK Octopus Tracker/Agile/Cosy), grid carbon provider (uk_neso / ha_carbon_sensor), and fault/offline watchdogs.",
    labTip: "Fault Watchdog alerts if calling rooms fail to warm within faultWatchdogMin.",
  },
  notifications: {
    title: "Phone Push Alerts",
    body: "Send instant alerts to your phone via ntfy.sh (easiest free app), Telegram, or Discord—and tick only the events you want to hear about (such as Boiler fault, Frost guard, and Weekly digest).",
    tip: "Tap 'Save & Test Alert' to make sure alerts arrive on your phone right away.",
    labTitle: "Zero-Dependency Push Dispatcher & SSRF Guard",
    labBody: "Dispatches alerts via ntfy.sh, Telegram Bot, or Discord/JSON webhooks with 128-bit IPv6 / RFC 6890 DNS-pinned SSRF protection, failure backoff, and SQLite-persisted cooldown deduplication.",
    labTip: "Save & Test Alert persists settings and verifies outbound delivery immediately.",
  },
  backupMigration: {
    title: "Backups & Moving Devices",
    body: "Save a full copy of your schedules, settings, and heating history. Choose 'Redacted Backup' to leave out passwords, or 'Encrypted (Secrets)' locked with your own passphrase when moving to a new Raspberry Pi or computer.",
    tip: "Store your backup passphrase safely—Unbound Heat cannot unlock an encrypted backup without it.",
    labTitle: "Streaming UHBK3 AES-256-GCM Backups & Diagnostics",
    labBody: "Exports redacted JSON or passphrase-encrypted UHBK3 AES-256-GCM (header AAD) gzipped NDJSON archives covering all SQLite tables (readings, thermal_samples, meter_readings, ekf_state, mpc_shadow_runs, fdd_incidents, occupancy_histograms).",
    labTip: "Import handles legacy JSON, encrypted JSON, and streaming UHBK3 NDJSON seamlessly.",
  },
  smartMeter: {
    title: "UK Smart Meter Readings",
    body: "Displays your real half-hourly gas and electricity usage from your UK smart meter (via Hildebrand Bright), compares actual gas against the app's estimates, and breaks down electricity by Time-of-Use tariff bands. When DCC is delayed and a Direct Boiler Bus bridge is connected, shows live Boiler Bus heating and hot-water usage in the meantime.",
    tip: "UK smart-meter readings normally arrive 30 to 60 minutes behind live time—or longer during upstream DCC delays.",
    labTitle: "UK Smart Meter Telemetry (Glowmarkt DCC / Bright)",
    labBody: "Syncs half-hourly SMETS2/SMETS1 gas & electricity kWh via filterPublishedMeterRows(), uses direct boiler_telemetry CH/DHW ratios in disaggregateGasUsage() when overlapping, displays a 0h-lag boilerLiveFallback strip while awaiting DCC, reconciles slot-aligned gas against the simulator, and feeds 7-stage calibration.",
    labTip: "30–60 min typical DCC publish lag; auto-heals 3–7d gaps permanently in local SQLite.",
  },
  smartMeterSettings: {
    title: "Connecting Your UK Smart Meter",
    body: "Works free with almost any UK energy supplier using the Hildebrand Bright phone app. Verify your meters in the Bright app first, then enter your Bright email and password here and leave the Resource ID boxes blank.",
    tip: "Your login stays strictly on your own device and is hidden once saved.",
    labTitle: "Connecting Hildebrand Bright (Glowmarkt DCC)",
    labBody: "Authenticates locally to Glowmarkt DCC API with automatic gas/elec resource ID discovery; credentials stay in local SQLite and are redacted via redactConfigSecrets().",
    labTip: "Save Smart Meter & Sync Now updates meter settings without touching unrelated config sections.",
  },
  flowSim: {
    title: "Boiler Radiator Dial Simulator",
    body: "Slide between 45°C and 75°C to preview how lowering your boiler's central-heating dial improves efficiency, cuts monthly gas bills, and affects warm-up speed—without changing your actual boiler.",
    tip: "If you slide too low for freezing winter weather, a warning appears automatically.",
    labTitle: "Boiler Flow Temp Simulator (BS EN 442 & Condensing Curve)",
    labBody: "Runs backend simulateFlowTemperature() with BS EN 442 ΔT_w/LMTD radiator scaling and smooth HHV condensing efficiency curve to preview T_ret, η_HHV, warm-up rate, monthly gas delta, and underpowered-radiator risk.",
    labTip: "Pure read-only simulation; uses derived radiatorRatedKwAtDt50 rather than a hardcoded constant.",
  },
  tomorrowOverride: {
    title: "Tomorrow Schedule Override",
    body: "Working from home tomorrow, or having a day off? Pick a one-day schedule swap here for tomorrow only—it kicks in automatically at midnight without changing today or your permanent timetables.",
    tip: "Resets back to normal automatically the day after tomorrow.",
    labTitle: "Tomorrow One-Day Calendar Override",
    labBody: "Queues a single-day profile override (wfh/weekend/weekday) applied at local midnight using DST-safe home-timezone calendar arithmetic and respected by cross-midnight pre-heat/eMPC lookahead.",
    labTip: "Leaves today's active schedule and permanent templates untouched.",
  },
  empcPlan: {
    title: "Next 24h Smart Heating Forecast (Upcoming Weather)",
    body: "The left side shows your past 12 hours; the right side forecasts the next 24 hours ahead using upcoming outdoor temperatures, wind, sunlight, internal household heat gains, and your schedule (including Cold-Wall Boost when enabled). Because tomorrow's weather can be colder or milder than yesterday, the Next 24h Forecast cost is separate from Past 24h Cost on the Control tab—and any saving shown compares against standard rules in the same upcoming weather.",
    tip: "Test risk-free in Shadow Mode first. Frost Protection, Open Window pauses, Auto-Away, and Manual dial turns always stay in charge even when Active Smart Planning is on.",
    labTitle: "Past 12h → Next 24h Predictive Forecast (Receding-Horizon eMPC)",
    labBody: "Forward-looking 24h convex optimal control trajectory over the 2R2C twin [T_air, T_env] using Open-Meteo's upcoming 24h weather/wind/solar forecast, dynamic scheduled + decaying live internal gains (qInt_k = Q_sched + qDist·e^(-t/τ_d)), integrated Operative Cold-Wall Boost on daytime blocks, exact adjoint backprop + Barzilai-Borwein SPG, strict relay-TPI coast-down shutoff margin, and mode-aware maxU/noPreheat constraints.",
    labTip: "Shadow Mode logs counterfactual savings without touching setpoints; Active eMPC automatically reverts to priority_rules if EKF innovation |z| >= 4.0 or solver fails.",
  },
  empcPresets: {
    title: "Smart Plan Presets & Carbon Weight",
    body: "Pick how strictly the Smart Planner hugs your normal schedule: Eco Saver still follows your regular timetable (not Operating Mode Eco) while allowing up to 0.6°C gentle coasting to trim bills; Balanced stays within 0.2°C while smoothing heating; Comfort First hits targets right on time (0.0°C dip).",
    tip: "Carbon Weight shifts electric / heat-pump heating into greener electricity windows—it is safely ignored for gas boilers.",
    labTitle: "eMPC Comfort Presets & Grid Carbon Weight",
    labBody: "Sets asymmetric hinge dip tolerance around your active schedule (Eco Saver is a schedule preset, distinct from Operating Mode Eco): Eco Saver (0.6°C), Balanced (0.2°C), Comfort First (0.0°C) alongside smoothness regularization to eliminate burner sawtoothing.",
    labTip: "Gas boilers enforce gco2 = 0 in the eMPC solver so carbonWeight never wastes gas chasing electricity grid intensity.",
  },
  ekfLab: {
    title: "Cold-Wall Comfort, Damp Risk & Occupancy",
    body: "Estimates how warm your outside walls are (not just room air), adapts dynamically to household warmth from people, cooking, and appliances, and tracks real mould risk without false alarms from brief showers. Turn on 'Operative Cold-Wall Comfort Boost' to gently add +0.5°C while walls are chilly, or 'Predictive Occupancy' to pre-warm before you usually get home.",
    tip: "Cold-Wall Comfort Boost integrates directly into Smart Planning and turns off automatically once your walls warm up—never adding more than +0.5°C.",
    labTitle: "2R2C Thermal Twin (EKF-MLE), Dynamic Gains, VTT Mould & Occupancy",
    labBody: "Continuous-discrete 2R2C TiTeRia EKF-MLE with two-layer dynamic internal gains: learned SMETS2 electricity/occupancy diurnal schedule Q_sched(t) (gas homes only, preventing HP/electric double-counting) plus an online-only exact 3-state augmented EKF disturbance observer [T_air, T_env, qDistKw] (τ_d = 2.5h, disabled during offline 14d MAP identification to protect HTC/cE/kWind/aSol identifiability). Drives Ojanen (2010) VTT Mould Index M(t) ∈ [0, 6] and Operative T_op boost (+0.5°C cap, integrated directly into eMPC).",
    labTip: "Predictive Occupancy builds 96-slot weekday/weekend histograms and only engages pre-heat after >= 14 days at >= 75% confidence (30m auto-cancel).",
  },
  boilerTelemetry: {
    title: "Live Boiler / Heat-Pump Telemetry",
    body: "Reads live flow temperature, modulation, live heat-pump COP (when power entities are mapped), water pressure, and heating/hot-water status straight from your local EMS-ESP, OpenTherm, eBUSd, Home Assistant, or generic JSON bridge.",
    tip: "Flow-temperature modulation stays strictly read-only until you opt in under Settings, and automatically reverts safely if telemetry goes stale.",
    labTitle: "5-Protocol Direct Boiler & Heat-Pump Bus (EMS-ESP / OpenTherm / eBUSd / HA / Generic JSON)",
    labBody: "Normalizes flowTempC, returnTempC (or EN 442 ΔT estimate), modulation %, liveCop (thermalKw/elecKw), net kW output, CH vs. DHW flags, and pressure across all 5 protocols. Feeds τ_rad = 10m hydronic-lagged net kW into the 2R2C EKF and deterministic CH/DHW separation into FDD.",
    labTip: "Verify clean read-only telemetry before enabling opt-in Inverse-EN442 flow control (autoModulateFlow); stale telemetry triggers automatic fail-safe reversion.",
  },
  fddCard: {
    title: "Boiler Health & Weekly Gas Split",
    body: "Watches quietly for signs of boiler or radiator trouble (like rapid stop-starting, stuck radiator valves, or trapped air) and—with a smart meter—splits your weekly gas into Heating, Hot Water, Cooking, and Standby.",
    tip: "Only urgent issues send immediate phone alerts; slow gradual changes appear calmly in your Weekly Digest.",
    labTitle: "Multi-Fuel Gas Disaggregation & 5 CUSUM Fault Detectors",
    labBody: "Splits 7-day metered gas into Space Heating, DHW, Gas Hob/Oven (via electricity co-occurrence), and Standby Trickle (upgraded by live boilerBus flags when present), while running 5 CUSUM detectors (short-cycling, passing TRV, sludge/airlock, efficiency drift, draught leak).",
    labTip: "Acute faults (short-cycling, passing valve) push immediately; gradual drift aggregates into the Weekly Digest.",
  },
  whatIfCoach: {
    title: "30-Day What-If Savings Coach",
    body: "Test cheaper settings safely before changing anything real: slide schedule temperature, boiler dial temperature, and Away temperature to see what you would have saved over the last 30 days.",
    tip: "Moving these sliders never alters your live heating or schedule.",
    labTitle: "30-Day Counterfactual Telemetry Replay Coach",
    labBody: "Replays up to 30 days of actual SQLite indoor/outdoor telemetry through learned HTC and condensing efficiency curves to quantify realistic monthly £ deltas before modifying config.",
    labTip: "Combine 50–55°C Flow Temp with a −0.5°C schedule trim to inspect stacked condensing + fabric-loss savings.",
  },
  optimalAdvisor: {
    title: "Optimal Settings Advisor",
    body: "Looks at your home's real data and lists the easiest, highest-impact tweaks to lower your bills without making your rooms feel colder. Software tweaks apply in one tap; boiler dial tips walk you through adjusting your boiler safely.",
    tip: "Every boiler dial suggestion is checked against a freezing 0°C winter morning first, and you can snooze any tip for 14 days.",
    labTitle: "Unified Optimal Settings Advisor",
    labBody: "Unifies 2R2C flat physics, BS EN 442 0°C design-morning radiator adequacy, eMPC shadow savings, VTT cold-wall moisture floor (>= 17.5°C setback), and Tariff Replay into ranked zero-comfort-loss recommendations.",
    labTip: "Snooze fingerprints are config/strategy-keyed in SQLite for 14 days (auto-invalidating if underlying settings change).",
  },
  localBridges: {
    title: "Optional Hardware & Smart Home Bridges",
    body: "Completely optional local add-ons: 5-protocol Boiler/Heat-Pump Bus (EMS-ESP, OpenTherm, eBUSd, HA Heat Source, Generic JSON), Home Assistant Energy or Generic MQTT Smart Meters (P1/DSMR, Shelly EM, Emporia), Glow CAD, Solar PV surplus heating, and Home Assistant 0s window contacts.",
    tip: "All bridges stay strictly on your local home network, and boiler modulation falls back safely to your local boiler curve if telemetry disconnects.",
    labTitle: "Local Hardware & Ecosystem Bridges (Zero-Dependency)",
    labBody: "Opt-in pure-JS MQTT 3.1.1, 5-protocol Boiler/HP Bus (ems_esp, opentherm, ebusd, ha_heat_source, generic_json) with opt-in Inverse-EN442 flow modulation & stale fail-safe revert, ha_energy & generic_mqtt_meter 30m SQLite meters, Glow CAD 10s MQTT, Octopus GraphQL, Solar PV dump, and HA WebSocket bridge.",
    labTip: "Enforces RFC 1918 / loopback / .local / supervisor allowlist (allowRemote: false) with DNS-pinned HTTP and destination-bound secret redaction.",
  },
  dailyEnergy: {
    title: "Daily Energy & Outdoor Temp",
    body: "Shows day-by-day Space Heating, Hot Water, and Cooking gas use (in £ or kWh) alongside daily outdoor temperature. Days awaiting UK smart-meter publication seamlessly show live boiler telemetry with a dashed border.",
    tip: "Tap or drag across any bar to inspect the exact split and outdoor temperature for that date.",
    labTitle: "14d / 30d Hybrid Disaggregated Daily Energy",
    labBody: "Combines filterPublishedMeterRows() DCC gas totals with aggregateBoilerTelemetrySlots() CH/DHW splits; unsettled days fall back cleanly to live EMS-ESP boiler_telemetry or thermal runtime estimate.",
    labTip: "Toggle £ vs kWh and 14d vs 30d to spot weather-driven spikes versus DHW/hob variance.",
  },
  tariffVisual: {
    title: "Tariff Benchmarks & 24h Electricity",
    body: "Compares what you actually paid for electricity and gas against UK benchmark tariffs (including the Ofgem Price Cap), and charts your home's typical 24-hour electricity use by Time-of-Use band.",
    tip: "Appliance electricity also warms your home — the controller accounts for those free internal gains when planning heating.",
    labTitle: "Tariff Replay Benchmarks & Diurnal Internal Gains",
    labBody: "Renders computeTariffReplay() electricity benchmarks & gas vs Price Cap deltas alongside the learned 24h SMETS2 diurnal electricity profile Q_sched(t) tagged by active Green/Amber/Red ToU bands.",
    labTip: "On gas_boiler homes, Q_sched(t) feeds the 2R2C EKF without double-counting heat-pump electricity.",
  },
  energySignature: {
    title: "Home Energy Signature",
    body: "Plots daily heating energy against outdoor temperature. Cooler days naturally sit higher on the left; the fitted line shows your home's real heat-loss rate and the outdoor temperature where heating drops to zero.",
    tip: "Red outlier dots highlight unusually windy days, open windows, or extra guests.",
    labTitle: "Building Energy Signature (Daily kWh vs Outdoor °C)",
    labBody: "Ordinary least-squares fit of daily space heating kWh against mean outdoor temperature, reporting slope (W/K), R² fit quality, balance-point temperature, and >2σ residual outliers.",
    labTip: "Compare the empirical slope W/K directly against the 2R2C EKF calm HTC.",
  },
  empcScorecard: {
    title: "eMPC Savings & Comfort Scorecard",
    body: "Tracks how much the predictive controller has saved over time compared to standard on/off rules, alongside how closely indoor temperature stayed on target.",
    tip: "Run in Shadow Mode first to verify counterfactual savings before promoting Active eMPC.",
    labTitle: "Counterfactual eMPC Scorecard (mpc_shadow_runs)",
    labBody: "Chronological cumulative savings (baseline minus eMPC cost) and comfort RMSE (°C) logged in SQLite across receding-horizon shadow and active runs.",
    labTip: "Promotion readiness requires >= 48 logged runs with average comfort RMSE <= 0.35°C.",
  },
};

let activeHelpTopicKey = null;
const guideState = {
  level: "everyday",
  category: "all",
  query: "",
  articleId: null,
};

function badgeClassForGuide(badge) {
  const b = String(badge || "").toLowerCase();
  if (b.includes("safety")) return "safety";
  if (b.includes("lab")) return "lab";
  if (b.includes("hardware")) return "hardware";
  if (b.includes("optional")) return "optional";
  return "everyday";
}

function renderGuideCategoryPills() {
  const host = $("guideCategoryPills");
  if (!host) return;
  host.innerHTML = GUIDE_CATEGORIES.map((cat) => `
    <button type="button" role="tab" aria-selected="${guideState.category === cat.id ? "true" : "false"}"
      class="guide-pill ${guideState.category === cat.id ? "active" : ""}"
      data-guide-cat="${escapeHtml(cat.id)}">${escapeHtml(cat.label)}</button>
  `).join("");
  syncRovingTabindex(host);
}

function syncGuideLevelUi() {
  const seg = $("guideLevelSeg");
  if (!seg) return;
  seg.querySelectorAll("[data-guide-level]").forEach((btn) => {
    const active = btn.dataset.guideLevel === guideState.level;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
  });
  syncRovingTabindex(seg);
}

function renderGuideArticleView(article) {
  const isLab = guideState.level === "lab";
  const title = isLab && article.labTitle ? article.labTitle : article.title;
  const summary = isLab && article.lab?.summary ? article.lab.summary : article.summary;
  const { prev, next } = getAdjacentGuideArticles(article.id);

  let extraHtml = "";
  if (article.id === "priority-order") {
    extraHtml = `
      <div class="guide-section">
        <h4>${isLab ? "Deterministic Priority Stack (Highest → Lowest)" : "Priority Order (Highest → Lowest)"}</h4>
        <div class="guide-ladder">
          ${PRIORITY_LADDER.map((row) => `
            <div class="guide-ladder-item">
              <div class="guide-ladder-num">${row.rank}</div>
              <div class="guide-ladder-body">
                <strong>${escapeHtml(isLab ? row.labName : row.name)}</strong>
                <span>${escapeHtml(isLab ? row.lab : row.everyday)}</span>
              </div>
            </div>
          `).join("")}
        </div>
      </div>`;
  } else if (article.id === "common-scenarios") {
    extraHtml = `
      <div class="guide-section">
        <h4>Quick Tap Recipes</h4>
        <div class="guide-card-list">
          ${QUICK_SCENARIOS.map((sc) => `
            <button type="button" class="guide-article-card" data-guide-open="${escapeHtml(sc.articleId)}">
              <div class="guide-card-title">${escapeHtml(sc.situation)}</div>
              <div class="guide-card-summary">${escapeHtml(sc.action)}</div>
            </button>
          `).join("")}
        </div>
      </div>`;
  } else if (article.id === "plain-english-glossary") {
    extraHtml = `
      <div class="guide-section">
        <h4>${isLab ? "Terms, Equations & Standards" : "Plain-English Translations"}</h4>
        <div class="guide-glossary-list">
          ${PLAIN_GLOSSARY.map((g) => `
            <div class="guide-glossary-item">
              <strong>${escapeHtml(g.term)}</strong>
              <div>${escapeHtml(isLab ? g.lab : g.plain)}</div>
              ${isLab ? `<div class="guide-glossary-lab">Everyday: ${escapeHtml(g.plain)}</div>` : ""}
            </div>
          `).join("")}
        </div>
      </div>`;
  }

  let labHtml = "";
  if (isLab && article.lab) {
    const mech = article.lab.mechanism?.length
      ? `<div class="guide-section"><h4>Model, Control &amp; Architecture</h4><ul>${article.lab.mechanism.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul></div>`
      : "";
    const eqs = article.lab.equations?.length
      ? `<div class="guide-section"><h4>Key Equations</h4><pre class="guide-eq-block">${escapeHtml(article.lab.equations.join("\n"))}</pre></div>`
      : "";
    const thresh = article.lab.thresholds?.length
      ? `<div class="guide-section"><h4>Exact Thresholds &amp; Guardrails</h4><ul>${article.lab.thresholds.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul></div>`
      : "";
    const srcs = article.lab.sourceFiles?.length
      ? `<div class="guide-src-row">${article.lab.sourceFiles.map((s) => `<span class="guide-src-pill">${escapeHtml(s)}</span>`).join("")}</div>`
      : "";
    const verLabel = lastVersionStatusMeta.serverVersion ? `v${lastVersionStatusMeta.serverVersion}` : "v3.6.0";
    labHtml = `
      <div class="guide-lab-box">
        <div class="guide-lab-head"><span>Thermal Lab Technical Deep-Dive</span><span>${escapeHtml(verLabel)}</span></div>
        ${mech}${eqs}${thresh}${srcs}
      </div>`;
  }

  const plainBodyHtml = `
    ${article.whatItDoes?.length ? `<div class="guide-section"><h4>What it does</h4>${article.whatItDoes.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}</div>` : ""}
    ${article.whenToUse?.length ? `<div class="guide-section"><h4>When to use it</h4><ul>${article.whenToUse.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul></div>` : ""}
    ${article.howItBehaves?.length ? `<div class="guide-section"><h4>How it works day-to-day</h4><ul>${article.howItBehaves.map((h) => `<li>${escapeHtml(h)}</li>`).join("")}</ul></div>` : ""}
    ${article.tip ? `<div class="guide-tip-box"><strong>Good to know:</strong> ${escapeHtml(article.tip)}</div>` : ""}
  `;

  const relatedArticles = (article.related || []).map((id) => getGuideArticleById(id)).filter(Boolean);
  const relatedHtml = relatedArticles.length
    ? `
      <div class="guide-section">
        <h4>Related Guides</h4>
        <div class="guide-related-row">
          ${relatedArticles.map((r) => `
            <button type="button" class="guide-quick-chip" data-guide-open="${escapeHtml(r.id)}">${escapeHtml(isLab && r.labTitle ? r.labTitle : r.title)}</button>
          `).join("")}
        </div>
      </div>`
    : "";

  const navHtml = `
    <div class="guide-nav-row">
      ${prev ? `<button type="button" class="btn-secondary" data-guide-open="${escapeHtml(prev.id)}">← ${escapeHtml(prev.title)}</button>` : "<span></span>"}
      ${next ? `<button type="button" class="btn-secondary" data-guide-open="${escapeHtml(next.id)}">${escapeHtml(next.title)} →</button>` : "<span></span>"}
    </div>`;

  return `
    <article class="guide-reader">
      <div class="guide-reader-meta">
        <span class="guide-badge ${badgeClassForGuide(article.badge)}">${escapeHtml(article.badge)}</span>
        <span>${escapeHtml(article.chapterTitle)}</span>
      </div>
      <h3 class="guide-reader-title">${escapeHtml(title)}</h3>
      <p class="guide-reader-summary">${escapeHtml(summary)}</p>
      ${isLab ? labHtml + extraHtml + plainBodyHtml : plainBodyHtml + extraHtml}
      ${relatedHtml}
      ${navHtml}
    </article>`;
}

function renderGuideIndexView() {
  const isLab = guideState.level === "lab";
  const matches = searchGuideArticles(guideState.query, {
    category: guideState.category,
    level: guideState.level,
  });
  const hasQuery = guideState.query.trim().length > 0;
  const metaEl = $("guideSearchMeta");
  if (metaEl) {
    if (hasQuery) {
      metaEl.textContent = `${matches.length} matching topic${matches.length === 1 ? "" : "s"} for "${guideState.query.trim()}"`;
      metaEl.classList.remove("hidden");
    } else {
      metaEl.classList.add("hidden");
    }
  }

  if (matches.length === 0) {
    return `<div class="guide-empty">No topics matched "${escapeHtml(guideState.query.trim())}". Try everyday words like <strong>cold walls</strong>, <strong>holiday</strong>, <strong>mould</strong>, <strong>away</strong>, or <strong>boiler dial</strong>.</div>`;
  }

  let introHtml = "";
  if (!hasQuery && guideState.category === "all") {
    introHtml = isLab
      ? `<div class="guide-intro-banner lab">
          <strong>Thermal Lab Edition:</strong> Every topic below includes the underlying thermal model, control equations, exact thresholds, and backend module references. Flip to <strong>Plain English</strong> anytime for the jargon-free homeowner version.
          <div class="guide-intro-actions">
            <button type="button" class="guide-quick-chip" data-guide-open="priority-order">Priority Stack (P0–P9)</button>
            <button type="button" class="guide-quick-chip" data-guide-open="predictive-plan-empc">eMPC Solver</button>
            <button type="button" class="guide-quick-chip" data-guide-open="thermal-twin-and-cold-wall">2R2C EKF &amp; VTT</button>
            <button type="button" class="guide-quick-chip" data-guide-open="plain-english-glossary">Technical Glossary</button>
          </div>
        </div>`
      : `<div class="guide-intro-banner">
          <strong>Everyday User Manual:</strong> Plain-English explanations of every feature—what it does, when to use it, and how it behaves—with zero coding or physics jargon. Curious about the science? Tap <strong>Thermal Lab</strong> above anytime.
          <div class="guide-intro-actions">
            <button type="button" class="guide-quick-chip" data-guide-open="common-scenarios">What Should I Tap?</button>
            <button type="button" class="guide-quick-chip" data-guide-open="priority-order">Which Rule Wins?</button>
            <button type="button" class="guide-quick-chip" data-guide-open="troubleshooting">Troubleshooting FAQ</button>
            <button type="button" class="guide-quick-chip" data-guide-open="plain-english-glossary">Plain-English Glossary</button>
          </div>
        </div>`;
  }

  if (hasQuery) {
    return `
      <div class="guide-card-list">
        ${matches.map((art) => `
          <button type="button" class="guide-article-card" data-guide-open="${escapeHtml(art.id)}">
            <div class="guide-card-top">
              <span class="guide-card-title">${escapeHtml(isLab && art.labTitle ? art.labTitle : art.title)}</span>
              <span class="guide-badge ${badgeClassForGuide(art.badge)}">${escapeHtml(art.badge)}</span>
            </div>
            <div class="guide-card-summary">${escapeHtml(isLab && art.lab?.summary ? art.lab.summary : art.summary)}</div>
          </button>
        `).join("")}
      </div>`;
  }

  const matchedIds = new Set(matches.map((a) => a.id));
  const chaptersHtml = GUIDE_CHAPTERS.map((ch) => {
    const arts = ch.articles.filter((a) => matchedIds.has(a.id));
    if (arts.length === 0) return "";
    return `
      <section class="guide-chapter">
        <h3 class="guide-chapter-title">${escapeHtml(ch.title)}</h3>
        <p class="guide-chapter-sub">${escapeHtml(ch.subtitle)}</p>
        <div class="guide-card-list">
          ${arts.map((art) => `
            <button type="button" class="guide-article-card" data-guide-open="${escapeHtml(art.id)}">
              <div class="guide-card-top">
                <span class="guide-card-title">${escapeHtml(isLab && art.labTitle ? art.labTitle : art.title)}</span>
                <span class="guide-badge ${badgeClassForGuide(art.badge)}">${escapeHtml(art.badge)}</span>
              </div>
              <div class="guide-card-summary">${escapeHtml(isLab && art.lab?.summary ? art.lab.summary : art.summary)}</div>
            </button>
          `).join("")}
        </div>
      </section>`;
  }).join("");

  return introHtml + chaptersHtml;
}

function renderUserGuide() {
  const body = $("guideBody");
  const toolbar = $("guideToolbar");
  const backBtn = $("btnGuideBack");
  const titleEl = $("guideModalTitle");
  const clearBtn = $("btnGuideSearchClear");
  if (!body) return;

  syncGuideLevelUi();
  renderGuideCategoryPills();
  if (clearBtn) clearBtn.classList.toggle("hidden", !guideState.query.trim());

  const article = guideState.articleId ? getGuideArticleById(guideState.articleId) : null;
  if (article) {
    toolbar?.classList.add("hidden");
    backBtn?.classList.remove("hidden");
    if (titleEl) titleEl.textContent = guideState.level === "lab" ? "Thermal Lab Guide" : "User Guide";
    body.innerHTML = renderGuideArticleView(article);
  } else {
    toolbar?.classList.remove("hidden");
    backBtn?.classList.add("hidden");
    if (titleEl) titleEl.textContent = guideState.level === "lab" ? "Thermal Lab Guide" : "User Guide";
    body.innerHTML = renderGuideIndexView();
  }
  body.scrollTop = 0;
}

function openUserGuide({ articleId = null, category = "all", query = "", level = null } = {}) {
  const modal = $("guideModal");
  if (!modal) return;
  guideState.level = level === "lab" || level === "everyday"
    ? level
    : (uiExperience?.mode === "lab" ? "lab" : "everyday");
  guideState.category = category || "all";
  guideState.query = query || "";
  guideState.articleId = articleId || null;
  const searchInput = $("guideSearchInput");
  if (searchInput) searchInput.value = guideState.query;
  renderUserGuide();
  openModalElement(modal, articleId ? $("btnGuideBack") : ($("guideSearchInput") || $("btnCloseGuide")));
}

function openHelpModal(topicKey) {
  const info = HELP_TOPICS[topicKey];
  const modal = $("helpModal");
  if (!info || !modal) return;
  activeHelpTopicKey = topicKey;
  const isLab = uiExperience?.mode === "lab";
  $("helpModalTitle").textContent = (isLab && info.labTitle) ? info.labTitle : info.title;
  $("helpModalBody").textContent = (isLab && info.labBody) ? info.labBody : info.body;
  const tipText = (isLab && info.labTip) ? info.labTip : info.tip;
  const tipEl = $("helpModalTip");
  if (tipText) {
    tipEl.textContent = tipText;
    tipEl.classList.remove("hidden");
  } else {
    tipEl.classList.add("hidden");
  }
  const readBtn = $("btnHelpReadGuide");
  if (readBtn) {
    const linked = getGuideArticleForHelpTopic(topicKey);
    readBtn.classList.toggle("hidden", !linked);
  }
  openModalElement(modal, $("btnCloseHelp"));
}

function openWhyModal() {
  const modal = $("whyModal");
  const list = $("whyStepsList");
  if (!modal || !list || !state) return;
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
  openModalElement(modal, $("btnCloseWhy"));
}

function initUserGuide() {
  $("btnUserGuide")?.addEventListener("click", () => openUserGuide());
  $("btnOpenGuidePlain")?.addEventListener("click", () => openUserGuide({ level: "everyday" }));
  $("btnOpenGuideLab")?.addEventListener("click", () => openUserGuide({ level: "lab" }));
  $("btnHelpReadGuide")?.addEventListener("click", () => {
    const article = getGuideArticleForHelpTopic(activeHelpTopicKey);
    closeModalElement($("helpModal"));
    openUserGuide({ articleId: article?.id || null });
  });
  $("guideBackdrop")?.addEventListener("click", () => closeModalElement($("guideModal")));
  $("btnCloseGuide")?.addEventListener("click", () => closeModalElement($("guideModal")));
  $("btnGuideBack")?.addEventListener("click", () => {
    guideState.articleId = null;
    renderUserGuide();
    $("guideSearchInput")?.focus();
  });
  $("guideLevelSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-guide-level]");
    if (!btn) return;
    guideState.level = btn.dataset.guideLevel === "lab" ? "lab" : "everyday";
    renderUserGuide();
  });
  $("guideCategoryPills")?.addEventListener("click", (e) => {
    const pill = e.target.closest?.("[data-guide-cat]");
    if (!pill) return;
    guideState.category = pill.dataset.guideCat || "all";
    renderUserGuide();
  });
  $("guideSearchInput")?.addEventListener("input", (e) => {
    guideState.query = e.target.value || "";
    renderUserGuide();
  });
  $("btnGuideSearchClear")?.addEventListener("click", () => {
    guideState.query = "";
    if ($("guideSearchInput")) $("guideSearchInput").value = "";
    renderUserGuide();
    $("guideSearchInput")?.focus();
  });
  $("guideBody")?.addEventListener("click", (e) => {
    const target = e.target.closest?.("[data-guide-open]");
    if (!target) return;
    const id = target.dataset.guideOpen;
    if (!getGuideArticleById(id)) return;
    guideState.articleId = id;
    renderUserGuide();
    $("btnGuideBack")?.focus();
  });
}

function initHelpSystem() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".help-btn[data-help]");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openHelpModal(btn.dataset.help);
  });
  $("helpBackdrop")?.addEventListener("click", () => closeModalElement($("helpModal")));
  $("btnCloseHelp")?.addEventListener("click", () => closeModalElement($("helpModal")));
  $("btnGotItHelp")?.addEventListener("click", () => closeModalElement($("helpModal")));
  $("btnWhyHeating")?.addEventListener("click", openWhyModal);
  $("whyBackdrop")?.addEventListener("click", () => closeModalElement($("whyModal")));
  $("btnCloseWhy")?.addEventListener("click", () => closeModalElement($("whyModal")));
  $("btnGotItWhy")?.addEventListener("click", () => closeModalElement($("whyModal")));
  initUserGuide();
  document.addEventListener("keydown", (e) => {
    const top = getTopModal();
    if (!top) return;
    if (e.key === "Escape") {
      if (top.id === "guideModal") {
        const searchInp = $("guideSearchInput");
        if (searchInp && document.activeElement === searchInp && (searchInp.value || "").length > 0) {
          e.preventDefault();
          searchInp.value = "";
          guideState.query = "";
          renderUserGuide();
          searchInp.focus();
          return;
        }
        closeModalElement(top);
      } else if (top.id === "helpModal" || top.id === "whyModal") {
        closeModalElement(top);
      } else if (top.id === "qrScanModal") {
        closeQrScanModal();
      }
    } else if (e.key === "Tab") {
      trapFocusInModal(top, e);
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

$("btnSwReload")?.addEventListener("click", () => window.location.reload());
$("btnDismissLanNotice")?.addEventListener("click", () => {
  safeSetStorage("unbound-heat-lan-notice-dismissed", "1");
  $("lanNoticeBanner")?.classList.add("hidden");
});

// --- v3.0.0 Pillar 8: Everyday vs Thermal Lab, Kiosk, Predictive Timeline, Room Grid, FDD, What-If & QR ---
let uiExperience = resolveUiExperienceState({ search: window.location.search });
let lastEmpcPlanData = null;
let lastEmpcPlanNodeId = null;
let last12hReadings = [];
let last12hNodeId = null;
let last12hFetchedAt = 0;
let empcFetchSeq = 0;
let whatIfDebounce = null;
let activeQrScanner = null;
let activeQrTargetId = null;

function getEffectiveNodeId() {
  return selectedNodeId ?? state?.primaryNodeId ?? null;
}

const EMPC_PRESET_HINTS = {
  eco: "Eco Saver: follows your schedule while allowing up to 0.6°C dip/coast to cut fuel use (distinct from Eco operating mode).",
  balanced: "Balanced: keeps within 0.2°C of schedule while smoothing burner cycles and trimming overshoot.",
  comfort: "Comfort First: strict 0.0°C dip floor — pre-heats earlier and holds tightly at target.",
};

function syncExperienceUi() {
  const hr = Math.floor(getHomeMinutesOfDay(getHomeTz()) / 60);
  applyExperienceClasses(document.body, {
    mode: uiExperience.mode,
    kiosk: uiExperience.kiosk,
    nightDim: isNightDimHour(hr),
  });
  if ($("uiModeLabel")) {
    $("uiModeLabel").textContent = uiExperience.mode === "lab" ? "Thermal Lab" : "Everyday";
  }
  if ($("btnUiMode")) {
    $("btnUiMode").setAttribute("aria-pressed", uiExperience.mode === "lab" ? "true" : "false");
  }
  if ($("btnKioskToggle")) {
    $("btnKioskToggle").setAttribute("aria-pressed", uiExperience.kiosk ? "true" : "false");
  }
  if ($("cfgKioskModeToggle")) {
    $("cfgKioskModeToggle").checked = Boolean(uiExperience.kiosk);
  }
}

async function fetchEmpcPlanIfNeeded(force = false) {
  if (authBlocked) return;
  const reqNodeId = getEffectiveNodeId();
  const qNode = reqNodeId != null ? `&nodeId=${reqNodeId}` : "";
  const now = Date.now();
  const planStale = !lastEmpcPlanData || lastEmpcPlanNodeId !== reqNodeId || (now - (lastEmpcPlanData._fetchedAt || 0) >= 60000);
  const histStale = last12hReadings.length === 0 || last12hNodeId !== reqNodeId || (now - last12hFetchedAt >= 60000);
  const needPlan = force || planStale;
  const needHist = force || histStale;
  if (!needPlan && !needHist) {
    drawPredictiveTimeline();
    return;
  }
  const seq = ++empcFetchSeq;
  try {
    const [plan, hist] = await Promise.all([
      needPlan ? api("GET", `/api/empc/plan?hours=24${qNode}`) : Promise.resolve(null),
      needHist ? api("GET", `/api/history?hours=12${qNode}`) : Promise.resolve(null),
    ]);
    if (seq !== empcFetchSeq || reqNodeId !== getEffectiveNodeId()) return;
    const fetchedAt = Date.now();
    if (plan) {
      lastEmpcPlanData = { ...plan, _fetchedAt: fetchedAt };
      lastEmpcPlanNodeId = reqNodeId;
    }
    if (hist?.readings) {
      last12hReadings = hist.readings;
      last12hNodeId = reqNodeId;
      last12hFetchedAt = fetchedAt;
    }
    drawPredictiveTimeline();
  } catch (err) {
    if (seq !== empcFetchSeq) return;
    const msg = `Could not load 24h predictive plan (${err?.message || "offline"}).`;
    if (!lastEmpcPlanData && $("predSummaryStrip")) {
      $("predSummaryStrip").textContent = msg;
    } else if (force) {
      showToast(msg);
    }
  }
}

function applyEmpcStrategyResponse(res) {
  const activeNodeId = getEffectiveNodeId();
  const primaryId = res?.status?.primaryNodeId ?? state?.primaryNodeId ?? null;
  const viewingPrimary = activeNodeId == null || primaryId == null || Number(activeNodeId) === Number(primaryId);
  if (res?.status) renderStatus(res.status);
  if (viewingPrimary) {
    if (res?.plan) {
      lastEmpcPlanData = { ...res.plan, _fetchedAt: Date.now() };
      lastEmpcPlanNodeId = activeNodeId;
    }
    drawPredictiveTimeline();
  } else {
    invalidateEmpcForecastCache();
  }
}

function getPredictiveRenderContext() {
  const reqNodeId = getEffectiveNodeId();
  const isPrimary = reqNodeId == null || state?.primaryNodeId == null || Number(reqNodeId) === Number(state.primaryNodeId);
  const cachedPlan = lastEmpcPlanData && lastEmpcPlanNodeId === reqNodeId ? lastEmpcPlanData : null;
  const plan = cachedPlan || (isPrimary ? state?.empc?.latestPlan : null);
  const isDark = document.documentElement.dataset.theme !== "light";
  const cached12h = last12hNodeId === reqNodeId && last12hReadings.length >= 2 ? last12hReadings : null;
  const fallbackHist = lastHistoryNodeId === reqNodeId ? lastReadings : [];
  const histSource = cached12h || fallbackHist;
  const nowMs = state?.now || Date.now();
  return { plan, isDark, histSource, nowMs };
}

function drawPredictiveTimeline(hoverTs = null) {
  const canvas = $("predictiveCanvas");
  if (!canvas) return;
  const appLoc = getAppLocale();
  const { plan, isDark, histSource, nowMs } = getPredictiveRenderContext();
  renderPredictiveTimelineCanvas(canvas, {
    historyReadings: histSource,
    trajectory: plan?.trajectory || [],
    nowMs,
    isDark,
    tz: getHomeTz(),
    hoverTs,
    tempUnit: appLoc.tempUnit,
  });
  const sum = summarizePredictiveTimeline(plan, appLoc.symbol, getHomeTz(), appLoc);
  if ($("predSummaryStrip")) {
    $("predSummaryStrip").textContent = sum.ready
      ? `${sum.headline} · ${sum.savingsText}`
      : sum.headline;
  }
}

function renderV3Panels(s) {
  if (!s) return;
  const appLoc = getAppLocale(s);
  const activeRoom = getActiveRoom(s);
  const summary = extractEverydaySummary(s, activeRoom);
  const empc = s.empc;
  const fdd = s.fdd;

  // 1. Everyday Summary Card (adapter reads real energy24h.regimes & room decision paths)
  if ($("evOutTemp")) $("evOutTemp").textContent = summary.outdoorTempText;
  if ($("evOutCond")) $("evOutCond").textContent = summary.outdoorCondText;
  if ($("evCost24h")) $("evCost24h").textContent = summary.cost24hText;
  if ($("evEffSub")) $("evEffSub").textContent = summary.effSubText;
  if ($("evNextTarget")) $("evNextTarget").textContent = summary.nextTargetText;
  if ($("evNextTime")) $("evNextTime").textContent = summary.nextTimeText;
  if ($("evMouldBadge")) {
    $("evMouldBadge").textContent = summary.mouldBadgeText;
    $("evMouldBadge").className = summary.mouldBadgeClass;
  }
  if ($("evSummaryLine")) {
    $("evSummaryLine").textContent = summary.summaryLine;
  }

  // Sync What-If Replay sliders once on first status load from actual home config
  if (!whatIfInitialized && s.config) {
    whatIfInitialized = true;
    const flow = Number(s.config.flatProfile?.boilerFlowTempC);
    const away = Number(s.config.temperatures?.awayC);
    if ($("whatIfFlowSlider") && Number.isFinite(flow)) {
      const flowSlider = $("whatIfFlowSlider");
      const clampedFlow = Math.max(40, Math.min(75, Math.round(flow)));
      flowSlider.value = String(clampedFlow);
      const effectiveFlow = Number(flowSlider.value);
      if ($("whatIfFlowVal")) $("whatIfFlowVal").textContent = `${effectiveFlow}°C`;
      if (appLoc.tempUnit === "F" && $("whatIfFlowVal")) {
        $("whatIfFlowVal").textContent = formatTemp(effectiveFlow, appLoc, { decimals: 0 });
      }
    }
    if ($("whatIfAwaySlider") && Number.isFinite(away)) {
      const awaySlider = $("whatIfAwaySlider");
      const clampedAway = Math.max(12, Math.min(19, Math.round(away * 2) / 2));
      awaySlider.value = String(clampedAway);
      const effectiveAway = Number(awaySlider.value);
      if ($("whatIfAwayVal")) $("whatIfAwayVal").textContent = formatTemp(effectiveAway, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 1 });
    }
  }

  // Hide irrelevant UK electricity grid intensity on gas boilers in Everyday Mode
  const tz = s.config?.location?.timezone || "Europe/London";
  const labVm = extractLabPanelsViewModel(s, tz);
  const isGasBoiler = (s.config?.energy?.heatingSource || "gas_boiler") === "gas_boiler";
  const hasTouElec = Boolean(s.config?.energy?.tou?.enabled);
  const maintAlerts = labVm.maintAlerts;
  const hideGridMetric = isGasBoiler && !hasTouElec && uiExperience.mode !== "lab";
  if ($("gridIntensityMetric")) {
    $("gridIntensityMetric").classList.toggle("hidden", hideGridMetric);
  }
  if ($("gridCareCard")) {
    $("gridCareCard").classList.toggle("hidden", hideGridMetric && !maintAlerts);
  }

  // 2. Whole-Home Room Grid (delegated click + in-place patch to preserve focus & taps across SSE ticks)
  const cards = buildRoomCardsModel(s);
  const gridCard = $("homeRoomGridCard");
  const gridEl = $("homeRoomGrid");
  if (gridCard && gridEl) {
    if (!gridEl.dataset.boundClick) {
      gridEl.dataset.boundClick = "1";
      gridEl.addEventListener("click", (e) => {
        const btn = e.target.closest?.("[data-room-select]");
        if (!btn) return;
        const nid = Number(btn.dataset.roomSelect);
        if (Number.isFinite(nid)) {
          if (targetDebounce) { clearTimeout(targetDebounce); targetDebounce = null; }
          const roomChanged = nid !== selectedNodeId;
          selectedNodeId = nid;
          pendingTarget = null;
          if (roomChanged) {
            lastHistoryFetchedAt = 0;
            lastAnalyticsFetchedAt = 0;
            invalidateEmpcForecastCache({ clearHistory: true });
          }
          if (state) renderStatus(state);
          if ($("tab-history")?.classList.contains("active")) {
            loadHistory();
            fetchAnalyticsIfNeeded(false);
          }
        }
      });
    }
    gridCard.classList.toggle("hidden", cards.length === 0);
    if (cards.length > 0) {
      const activeId = selectedNodeId ?? s.primaryNodeId;
      const nextIds = cards.map((c) => String(c.nodeId)).join(",");
      const existingBtns = [...gridEl.querySelectorAll("[data-room-select]")];
      const existingIds = existingBtns.map((b) => b.dataset.roomSelect).join(",");
      if (existingIds === nextIds && existingBtns.length === cards.length) {
        cards.forEach((c, idx) => {
          const btn = existingBtns[idx];
          const isActive = Number(activeId) === c.nodeId;
          const nextCls = `room-grid-card tone-${c.stateTone}${isActive ? " active" : ""}`;
          if (btn.className !== nextCls) btn.className = nextCls;
          btn.setAttribute("aria-pressed", isActive ? "true" : "false");
          const nameEl = btn.querySelector(".rg-name");
          if (nameEl && nameEl.textContent !== c.name) nameEl.textContent = c.name;
          const tempStr = c.temperatureC != null ? formatTemp(c.temperatureC, appLoc, { withUnit: false }) : "--.-°";
          const tempEl = btn.querySelector(".rg-temp");
          if (tempEl && tempEl.textContent !== tempStr) tempEl.textContent = tempStr;
          const tgtStr = c.targetC != null ? formatTemp(c.targetC, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 1, withUnit: false }) : "--°";
          const subText = `Target ${tgtStr} · ${c.stateLabel}`;
          const subEl = btn.querySelector(".rg-sub");
          if (subEl && subEl.textContent !== subText) subEl.textContent = subText;
          const barI = btn.querySelector(".rg-bar i");
          if (barI) barI.style.width = `${Math.max(0, Math.min(100, c.demandPct))}%`;
        });
      } else {
        gridEl.innerHTML = renderRoomGridHtml(cards, activeId, appLoc);
      }
    }
  }

  // 3. eMPC Strategy Badge, Presets & Carbon Weight
  if (empc) {
    const strat = empc.strategy || "priority_rules";
    if ($("empcStrategyBadge")) {
      $("empcStrategyBadge").textContent = strat === "empc_active" ? "eMPC Active" : (strat === "empc_shadow" ? "eMPC Shadow" : "Rules");
      $("empcStrategyBadge").className = `pill ${strat === "empc_active" ? "pill-home" : "pill-away"}`;
    }
    const presetKey = empc.preset || "balanced";
    document.querySelectorAll("#empcPresetSeg button").forEach((b) => {
      const on = b.dataset.empcPreset === presetKey;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
    syncRovingTabindex($("empcPresetSeg"));
    if ($("empcPresetHint")) {
      $("empcPresetHint").textContent = EMPC_PRESET_HINTS[presetKey] || EMPC_PRESET_HINTS.balanced;
    }
    const cwPct = Math.round(Number(empc.carbonWeight ?? 0.15) * 100);
    const isGasBoiler = (s.config?.energy?.heatingSource || "gas_boiler") === "gas_boiler";
    if ($("empcCarbonSlider") && document.activeElement !== $("empcCarbonSlider")) {
      $("empcCarbonSlider").value = String(cwPct);
    }
    if ($("empcCarbonSlider")) $("empcCarbonSlider").disabled = isGasBoiler;
    if ($("empcCarbonRow")) $("empcCarbonRow").style.opacity = isGasBoiler ? "0.55" : "1";
    if ($("empcCarbonVal")) {
      $("empcCarbonVal").textContent = isGasBoiler ? "Gas — N/A" : `${cwPct}%`;
    }
    if ($("btnEmpcPromote")) {
      $("btnEmpcPromote").textContent = strat === "empc_active" ? "Revert to Rules" : "Promote Active eMPC";
    }
    const activeNodeId = getEffectiveNodeId();
    const viewingPrimary = activeNodeId == null || s.primaryNodeId == null || Number(activeNodeId) === Number(s.primaryNodeId);
    if (empc.latestPlan && viewingPrimary) {
      const prevComputed = Number(lastEmpcPlanData?.computedAt || 0);
      const nextComputed = Number(empc.latestPlan.computedAt || 0);
      if (!lastEmpcPlanData || lastEmpcPlanNodeId !== activeNodeId || nextComputed > prevComputed) {
        lastEmpcPlanData = { ...empc.latestPlan, _fetchedAt: Date.now() };
        lastEmpcPlanNodeId = activeNodeId;
      }
    }
  }

  // 4. 2R2C EKF Twin, VTT Mould Index & Occupancy Lab Card
  if (labVm.hasEkf && $("ekfTwinTemps")) {
    $("ekfTwinTemps").textContent = labVm.ekfTwinTempsText;
    if ($("ekfHtcVal")) $("ekfHtcVal").textContent = labVm.ekfHtcValText;
    if ($("ekfHtcCi")) $("ekfHtcCi").textContent = labVm.ekfHtcCiText;
    if ($("ekfIntGainSub")) $("ekfIntGainSub").textContent = labVm.ekfIntGainText;
    const hm = labVm.ekfHealthMeter;
    if ($("ekfHealthBarWrap")) {
      $("ekfHealthBarWrap").classList.toggle("hidden", !hm?.available);
      if (hm?.available) {
        if ($("ekfHealthLabel")) $("ekfHealthLabel").textContent = `EKF Innovation |z| ${hm.zAbs.toFixed(2)} / 4.00`;
        if ($("ekfHealthRmse")) $("ekfHealthRmse").textContent = hm.rmseText || "Healthy";
        if ($("ekfHealthFill")) {
          $("ekfHealthFill").style.width = `${hm.zPctOfLimit}%`;
          $("ekfHealthFill").className = `ekf-safety-fill ${hm.statusTone}`;
        }
      }
    }
  }
  if (labVm.hasHygro && $("vttIndexVal")) {
    $("vttIndexVal").textContent = labVm.vttIndexText;
    if ($("vttRiskBadge")) {
      $("vttRiskBadge").textContent = labVm.vttRiskBadgeText;
      $("vttRiskBadge").className = labVm.vttRiskBadgeClass;
    }
    if ($("vttWallSub")) {
      $("vttWallSub").textContent = labVm.vttWallSubText;
    }
    if ($("ekfOpTempSub")) {
      $("ekfOpTempSub").textContent = labVm.operativeTempText;
    }
  }
  if ($("cfgOperativeBoost") && document.activeElement !== $("cfgOperativeBoost")) {
    $("cfgOperativeBoost").checked = Boolean(s.config?.comfort?.operativeBoostEnabled);
  }
  if ($("cfgPredictiveOcc") && document.activeElement !== $("cfgPredictiveOcc")) {
    $("cfgPredictiveOcc").checked = Boolean(s.config?.occupancy?.predictivePreheatEnabled);
  }
  if ($("occToggleLabel") && labVm.occToggleText) {
    $("occToggleLabel").textContent = labVm.occToggleText;
  }

  // 5. FDD & Multi-Fuel Disaggregation Card (diff-guarded so SSE ticks don't drop focus)
  if (fdd && $("fddContent")) {
    const fddEl = $("fddContent");
    const nextFddHtml = renderFddDisaggHtml(fdd);
    if (nextFddHtml !== lastRenderedFddHtml) {
      fddEl.innerHTML = nextFddHtml;
      lastRenderedFddHtml = nextFddHtml;
    }
    if ($("fddHealthBadge")) {
      $("fddHealthBadge").textContent = fdd.healthy ? "Healthy" : `${fdd.incidentCount} Notice${fdd.incidentCount === 1 ? "" : "s"}`;
      $("fddHealthBadge").className = `pill ${fdd.healthy ? "pill-home" : "pill-warn"}`;
    }
  }

  // 5b. Unified Optimal Settings Advisor Card (diff-guarded + preserves focus & in-flight pending buttons)
  const adv = s.optimalAdvisor;
  if (adv && $("optimalAdvisorContent")) {
    const advEl = $("optimalAdvisorContent");
    const nextAdvHtml = renderOptimalAdvisorHtml(adv, appLoc);
    if (nextAdvHtml !== lastRenderedAdvisorHtml && !advEl.querySelector(".is-pending")) {
      const focused = advEl.contains(document.activeElement) ? document.activeElement : null;
      let focusSelector = null;
      if (focused?.dataset?.advisorApply) focusSelector = `[data-advisor-apply="${CSS.escape(focused.dataset.advisorApply)}"]`;
      else if (focused?.dataset?.advisorJump) focusSelector = `[data-advisor-jump="${CSS.escape(focused.dataset.advisorJump)}"]`;
      else if (focused?.dataset?.advisorSnooze) focusSelector = `[data-advisor-snooze="${CSS.escape(focused.dataset.advisorSnooze)}"]`;
      else if (focused?.dataset?.advisorResetSnooze) focusSelector = "[data-advisor-reset-snooze]";
      advEl.innerHTML = nextAdvHtml;
      lastRenderedAdvisorHtml = nextAdvHtml;
      if (focusSelector) advEl.querySelector(focusSelector)?.focus();
    }
    if ($("advisorSavingsBadge")) {
      const sav = Number(adv.combinedMonthlySavingsGbp || 0);
      const recs = adv.recommendations || [];
      if (recs.length > 0 && sav > 0) {
        $("advisorSavingsBadge").textContent = `Save ~${formatCurrency(sav, appLoc)}/mo`;
        $("advisorSavingsBadge").className = "pill pill-warn";
      } else if (recs.length > 0) {
        $("advisorSavingsBadge").textContent = `${recs.length} Action${recs.length === 1 ? "" : "s"}`;
        $("advisorSavingsBadge").className = "pill pill-warn";
      } else {
        $("advisorSavingsBadge").textContent = "Optimised";
        $("advisorSavingsBadge").className = "pill pill-home";
      }
    }
  }

  // 6. Local Bridges live status strip in Settings + Live Boiler Telemetry cards (Home + Insights)
  if (labVm.hasBridges && $("bridgesSettingsStatus")) {
    $("bridgesSettingsStatus").textContent = labVm.bridgesStatusText;
    if ($("bridgesSummaryBadge")) $("bridgesSummaryBadge").textContent = labVm.bridgesSummaryBadgeText;
  }
  const bbVm = labVm.boilerBus;
  const bbRaw = s.bridges?.boilerBus;
  const showBoilerCards = Boolean(bbVm?.visible);
  $("homeBoilerCard")?.classList.toggle("hidden", !showBoilerCards);
  $("labBoilerCard")?.classList.toggle("hidden", !showBoilerCards);
  if (showBoilerCards) {
    if ($("homeBoilerBadge")) {
      $("homeBoilerBadge").textContent = bbVm.badgeText;
      $("homeBoilerBadge").className = bbVm.badgeClass;
    }
    if ($("homeBoilerFlow")) $("homeBoilerFlow").textContent = bbVm.flowValText;
    if ($("homeBoilerReturn")) $("homeBoilerReturn").textContent = bbVm.returnSubText;
    if ($("homeBoilerMod")) $("homeBoilerMod").textContent = bbVm.modValText;
    if ($("homeBoilerPower")) $("homeBoilerPower").textContent = bbVm.powerSubText;
    if ($("homeBoilerEff")) {
      $("homeBoilerEff").textContent = bbVm.effValText;
      $("homeBoilerEff").className = bbVm.effClass;
    }
    if ($("homeBoilerCond")) $("homeBoilerCond").textContent = bbVm.condensingSubText;
    if ($("homeBoilerSummary")) $("homeBoilerSummary").textContent = bbVm.summaryLine;

    if ($("labBoilerBadge")) {
      $("labBoilerBadge").textContent = bbVm.badgeText;
      $("labBoilerBadge").className = bbVm.badgeClass;
    }
    if ($("labBoilerFlow")) $("labBoilerFlow").textContent = bbVm.flowValText;
    if ($("labBoilerReturn")) $("labBoilerReturn").textContent = bbVm.returnSubText;
    if ($("labBoilerMod")) $("labBoilerMod").textContent = bbVm.modValText;
    if ($("labBoilerPower")) $("labBoilerPower").textContent = bbVm.powerSubText;
    if ($("labBoilerEff")) {
      $("labBoilerEff").textContent = bbVm.effValText;
      $("labBoilerEff").className = bbVm.effClass;
    }
    if ($("labBoilerCond")) $("labBoilerCond").textContent = bbVm.condensingSubText;
    if ($("labBoilerPressure")) $("labBoilerPressure").textContent = bbVm.pressureValText;
    if ($("labBoilerPressureSub")) $("labBoilerPressureSub").textContent = bbVm.pressureSubText;
    if ($("labBoilerTargetFlow")) $("labBoilerTargetFlow").textContent = bbVm.targetFlowValText;
    if ($("labBoilerTargetSub")) $("labBoilerTargetSub").textContent = bbVm.targetFlowSubText;
    if ($("labBoilerModeVal")) {
      $("labBoilerModeVal").textContent = bbRaw?.failSafeReverted
        ? "Fail-Safe"
        : (bbRaw?.autoModulateFlow ? "Auto-Mod" : "Read-Only");
    }
    if ($("labBoilerModeSub")) {
      $("labBoilerModeSub").textContent = bbVm.protocolLabel || "EMS-ESP";
    }
    if ($("labBoilerPumpMod")) $("labBoilerPumpMod").textContent = bbVm.pumpModText;
    if ($("labBoilerPumpSub")) $("labBoilerPumpSub").textContent = bbVm.pumpSubText;
    if ($("labBoilerStarts")) $("labBoilerStarts").textContent = bbVm.startsRateText;
    if ($("labBoilerStartsSub")) $("labBoilerStartsSub").textContent = bbVm.startsSubText;
    if ($("labBoilerCond24h")) $("labBoilerCond24h").textContent = bbVm.condensing24hText;
    if ($("labBoilerCond24hSub")) $("labBoilerCond24hSub").textContent = bbVm.condensing24hSubText;
    if ($("labBoilerSummary")) $("labBoilerSummary").textContent = bbVm.summaryLine;
  }

  if ($("tariffBenchmarksBox")) {
    $("tariffBenchmarksBox").innerHTML = renderTariffBenchmarksHtml(s.tariffReplay, appLoc);
  }

  // Redraw predictive canvas if Insights tab is visible
  if ($("tab-history")?.classList.contains("active")) {
    drawPredictiveTimeline();
  }
}

function showTooltipFormatted(tipEl, fmt, relX) {
  if (!tipEl || !fmt) return;
  tipEl.classList.remove("hidden");
  tipEl.classList.toggle("align-right", computeChartTooltipSide(relX) === "right");
  const lines = [`<strong>${escapeHtml(fmt.title)}</strong>`];
  if (fmt.line1) lines.push(escapeHtml(fmt.line1));
  if (fmt.line2) lines.push(escapeHtml(fmt.line2));
  tipEl.innerHTML = lines.join("<br>");
}

function drawBoilerTimeline(hoverIdx = -1) {
  const cv = $("boilerTimelineCanvas");
  if (!cv) return;
  const appLoc = getAppLocale();
  const isLight = document.documentElement.dataset.theme === "light";
  renderBoilerTimelineCanvas(cv, lastBoilerTelemetry, { isLight, tz: getHomeTz(), hoverIdx, tempUnit: appLoc.tempUnit });
  const sumEl = $("boilerTimelineSummary");
  if (sumEl) {
    const st = lastBoilerPeriodStats;
    if (st && st.sampleCount > 0) {
      const parts = [];
      if (st.condensingPct != null) parts.push(`Condensing ${st.condensingPct}%`);
      if (st.avgFlowC != null) parts.push(`Avg flow ${formatTemp(st.avgFlowC, appLoc)}`);
      if (st.avgModPct != null) parts.push(`Avg mod ${st.avgModPct}%`);
      parts.push(`${st.heatStartsDelta} starts${st.startsPerHour != null ? ` (${st.startsPerHour}/hr)` : ""}`);
      if (st.dhwMinutes > 0) parts.push(`HW ${st.dhwMinutes}m`);
      sumEl.textContent = parts.join(" · ");
    } else {
      sumEl.textContent = "No direct boiler firing telemetry recorded in this window.";
    }
  }
}

function drawPressureSparkline(hoverIdx = -1) {
  const cv = $("pressureSparklineCanvas");
  if (!cv) return;
  const ph = lastAnalyticsData?.pressureHistory || null;
  const pts = Array.isArray(ph?.points) ? ph.points : [];
  renderPressureSparklineCanvas(cv, pts, {
    isLight: document.documentElement.dataset.theme === "light",
    hoverIdx,
  });
  const badge = $("pressureTrendBadge");
  if (badge && ph) {
    if (ph.latestBar != null) {
      const trend = ph.barPer30d != null ? ` (${ph.barPer30d >= 0 ? "+" : ""}${ph.barPer30d.toFixed(2)}/30d)` : "";
      badge.textContent = `${ph.latestBar.toFixed(2)} bar${trend}`;
      badge.className = `pill ${ph.status === "low" || ph.status === "high" ? "pill-danger" : (ph.status === "falling" ? "pill-warn" : "pill-home")}`;
    } else {
      badge.textContent = "--";
      badge.className = "pill pill-away";
    }
  }
  if ($("pressureSummary") && ph) {
    $("pressureSummary").textContent = ph.status === "falling"
      ? `Pressure trending down (${ph.barPer30d} bar/30d) — check radiator bleed valves and filling loop.`
      : (ph.status === "low"
        ? "Pressure below 0.8 bar — top up filling loop to ~1.2–1.5 bar."
        : `30-day pressure ${ph.status === "stable" ? "stable" : "monitoring"} · Safe band 1.0–2.0 bar (${pts.length} days logged).`);
  }
}

function getVisibleDailyEnergySlice() {
  const all = Array.isArray(lastAnalyticsData?.dailyEnergy) ? lastAnalyticsData.dailyEnergy : [];
  return dailyEnergyDays < all.length ? all.slice(-dailyEnergyDays) : all;
}

function drawDailyEnergyChart(hoverIdx = -1) {
  const cv = $("dailyEnergyCanvas");
  if (!cv) return;
  const slice = getVisibleDailyEnergySlice();
  const appLoc = state?.config ? getAppLocale() : resolveLocale(lastAnalyticsData?.currency);
  renderDailyEnergyChartCanvas(cv, slice, {
    metric: dailyEnergyMetric,
    locale: appLoc,
    isLight: document.documentElement.dataset.theme === "light",
    hoverIdx,
  });
  const sumEl = $("dailyEnergySummary");
  if (sumEl) {
    const active = slice.filter((d) => d.source !== "empty");
    if (active.length === 0) {
      sumEl.textContent = "No daily energy history available yet.";
    } else {
      const completed = active.filter((d) => !d.isPartialDay);
      const avgDays = completed.length > 0 ? completed : active;
      const totCost = active.reduce((a, d) => a + Number(d.totalCostGbp || 0), 0);
      const totKwh = active.reduce((a, d) => a + Number(d.totalGasKwh || 0), 0);
      const avgCost = avgDays.reduce((a, d) => a + Number(d.totalCostGbp || 0), 0) / avgDays.length;
      const liveCount = active.filter((d) => d.source === "boiler_live" || d.source === "estimated").length;
      const liveTag = liveCount > 0 ? ` · ${liveCount}d live/est awaiting meter` : "";
      sumEl.textContent = `${active.length}d total: ${formatCurrency(totCost, appLoc)} (${totKwh.toFixed(1)} kWh) · Avg ${formatCurrency(avgCost, appLoc)}/day${liveTag}`;
    }
  }
}

function drawDiurnalElecChart(hoverIdx = -1) {
  const cv = $("diurnalElecCanvas");
  if (!cv) return;
  const di = lastAnalyticsData?.diurnalElec || null;
  renderDiurnalElecCanvas(cv, di, {
    isLight: document.documentElement.dataset.theme === "light",
    hoverIdx,
  });
  if ($("diurnalElecBadge")) {
    $("diurnalElecBadge").textContent = di?.available ? `${di.totalDailyKwh.toFixed(1)} kWh/d` : "-- kWh/d";
  }
  if ($("diurnalElecSource")) {
    $("diurnalElecSource").textContent = di?.source === "metered"
      ? "14d median smart meter"
      : (di?.source === "learned" ? "Learned SMETS2 profile" : "Awaiting smart meter");
  }
  if ($("diurnalElecSummary") && di?.available) {
    const peak = di.slots.reduce((best, slot) => (slot.kw > best.kw ? slot : best), di.slots[0]);
    const heatDay = di.totalDailyHeatGainKwh != null
      ? Number(di.totalDailyHeatGainKwh)
      : Number(di.totalDailyKwh) * 0.85;
    $("diurnalElecSummary").textContent = `Typical ${di.totalDailyKwh.toFixed(1)} kWh/day elec (~${heatDay.toFixed(1)} kWh/d internal heat gain) · Peak ${String(peak.hour).padStart(2, "0")}:00 (${peak.kw.toFixed(2)} kW).`;
  }
}

function drawEnergySignatureChart(hoverIdx = -1) {
  const cv = $("energySignatureCanvas");
  if (!cv) return;
  const appLoc = getAppLocale();
  const sig = lastAnalyticsData?.energySignature || null;
  renderEnergySignatureCanvas(cv, sig, {
    isLight: document.documentElement.dataset.theme === "light",
    hoverIdx,
    tempUnit: appLoc.tempUnit,
  });
  if ($("energySignatureBadge")) {
    $("energySignatureBadge").textContent = sig?.available ? `${sig.slopeWPerK} W/K` : "--";
    $("energySignatureBadge").className = `pill ${sig?.available ? "pill-home" : "pill-away"}`;
  }
  if ($("energySignatureSummary")) {
    if (sig?.available) {
      const ekfNote = sig.ekfHtcWPerK != null ? ` · EKF calm HTC ${Math.round(sig.ekfHtcWPerK)} W/K` : "";
      $("energySignatureSummary").textContent = `Empirical slope ${sig.slopeWPerK} W/K (R²=${sig.r2}) · Balance point ${formatTemp(sig.balancePointC, appLoc)}${ekfNote}.`;
    } else {
      $("energySignatureSummary").textContent = `Collected ${sig?.points?.length || 0} heating day(s) — need >= 3 days across varied outdoor temperatures.`;
    }
  }
}

function drawEmpcScorecardChart(hoverIdx = -1) {
  const cv = $("empcScorecardCanvas");
  if (!cv) return;
  const sc = lastAnalyticsData?.empcScorecard || null;
  const appLoc = state?.config ? getAppLocale() : resolveLocale(lastAnalyticsData?.currency);
  renderEmpcScorecardCanvas(cv, sc, {
    locale: appLoc,
    isLight: document.documentElement.dataset.theme === "light",
    hoverIdx,
  });
  if ($("empcScorecardBadge")) {
    if (sc && sc.runsCount >= 2) {
      $("empcScorecardBadge").textContent = formatCurrency(sc.totalSavingsP / 100, appLoc, { signed: true });
      $("empcScorecardBadge").className = `pill ${sc.totalSavingsP >= 0 ? "pill-home" : "pill-warn"}`;
    } else {
      $("empcScorecardBadge").textContent = "--";
      $("empcScorecardBadge").className = "pill pill-away";
    }
  }
  if ($("empcScorecardSummary")) {
    if (sc && sc.runsCount >= 2) {
      const rmseTxt = sc.avgShadowRmseC != null ? ` · Avg RMSE ${formatDeltaTemp(sc.avgShadowRmseC, appLoc, { decimals: 2, signed: false })}` : "";
      $("empcScorecardSummary").textContent = `${sc.runsCount} logged runs · Avg ${sc.avgSavingsPct}% vs rules${rmseTxt}.`;
    } else {
      $("empcScorecardSummary").textContent = "Enable eMPC Shadow or Active mode to track cumulative counterfactual savings.";
    }
  }
}

function renderOccupancyRibbon() {
  const wrap = $("occupancyRibbonWrap");
  if (!wrap) return;
  const occHist = lastAnalyticsData?.occupancy || null;
  if (!occHist || (!occHist.weekdayProb && !occHist.weekendProb && !occHist.distinctDays)) {
    wrap.classList.add("hidden");
    return;
  }
  const blocks = editConfig?.schedules?.[activeSchedKey] || state?.config?.schedules?.[activeSchedKey] || [];
  wrap.innerHTML = renderOccupancyRibbonHtml(occHist, activeSchedKey, blocks, getAppLocale());
  wrap.classList.remove("hidden");
}

function redrawVisibleAnalyticsCanvases() {
  if (isCanvasVisible($("boilerTimelineCanvas"))) drawBoilerTimeline(-1);
  if (isCanvasVisible($("pressureSparklineCanvas"))) drawPressureSparkline(-1);
  if (isCanvasVisible($("dailyEnergyCanvas"))) drawDailyEnergyChart(-1);
  if (isCanvasVisible($("diurnalElecCanvas"))) drawDiurnalElecChart(-1);
  if (isCanvasVisible($("energySignatureCanvas"))) drawEnergySignatureChart(-1);
  if (isCanvasVisible($("empcScorecardCanvas"))) drawEmpcScorecardChart(-1);
}

async function fetchAnalyticsIfNeeded(force = false) {
  if (authBlocked) return;
  const reqNodeId = getEffectiveNodeId();
  const key = `30:${reqNodeId ?? "primary"}`;
  const fresh = lastAnalyticsData && lastAnalyticsKey === key && (Date.now() - lastAnalyticsFetchedAt < 300_000);
  if (!force && fresh) {
    redrawVisibleAnalyticsCanvases();
    renderOccupancyRibbon();
    return;
  }
  const seq = ++analyticsFetchSeq;
  try {
    const qNode = reqNodeId != null ? `&nodeId=${reqNodeId}` : "";
    const data = await api("GET", `/api/analytics?days=30${qNode}`);
    if (seq !== analyticsFetchSeq || reqNodeId !== getEffectiveNodeId()) return;
    lastAnalyticsData = data;
    lastAnalyticsKey = key;
    lastAnalyticsFetchedAt = Date.now();
    redrawVisibleAnalyticsCanvases();
    renderOccupancyRibbon();
  } catch (err) {
    if (seq !== analyticsFetchSeq) return;
    if (!lastAnalyticsData && $("dailyEnergySummary")) {
      $("dailyEnergySummary").textContent = `Could not load multi-day analytics (${err?.message || "offline"}).`;
    }
  }
}

function bindInteractiveCanvas(canvasId, tooltipId, { onPointer, onClear, onResize }) {
  const cv = $(canvasId);
  const tip = $(tooltipId);
  if (!cv) return;
  const clear = () => {
    tip?.classList.add("hidden");
    onClear();
  };
  cv.addEventListener("pointerdown", (e) => onPointer(e, cv, tip));
  cv.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" || e.buttons > 0 || e.pressure > 0) {
      onPointer(e, cv, tip);
    }
  });
  cv.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") clear();
  });
  cv.addEventListener("pointercancel", clear);
  document.addEventListener("pointerdown", (e) => {
    if (e.target !== cv && tip && !tip.classList.contains("hidden")) {
      clear();
    }
  });
  if (typeof ResizeObserver === "function") {
    let lastObservedW = 0;
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries?.[0]?.contentRect?.width || cv.clientWidth || 0);
      if (w > 10 && w !== lastObservedW && isCanvasVisible(cv)) {
        lastObservedW = w;
        onResize();
      }
    });
    ro.observe(cv);
  }
}

async function runWhatIfReplay() {
  if (authBlocked) return;
  const appLoc = getAppLocale();
  const deltaTargetC = Number($("whatIfTempSlider")?.value ?? 0);
  const flowTempC = Number($("whatIfFlowSlider")?.value ?? 58);
  const awaySetbackC = Number($("whatIfAwaySlider")?.value ?? 16);
  if ($("whatIfTempVal")) $("whatIfTempVal").textContent = formatDeltaTemp(deltaTargetC, appLoc);
  if ($("whatIfFlowVal")) $("whatIfFlowVal").textContent = formatTemp(flowTempC, appLoc, { decimals: 0 });
  if ($("whatIfAwayVal")) $("whatIfAwayVal").textContent = formatTemp(awaySetbackC, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 1 });
  try {
    const res = await api("POST", "/api/simulate/what-if", { deltaTargetC, flowTempC, awaySetbackC });
    if ($("whatIfSummaryStrip")) $("whatIfSummaryStrip").textContent = res.summary || "No replay data";
    if ($("whatIfDeltaBadge")) {
      const m = Number(res.deltaMonthlyGbp || 0);
      const resLoc = state?.config ? appLoc : resolveLocale(res.currency);
      $("whatIfDeltaBadge").textContent = res.available
        ? `${formatCurrency(m, resLoc, { signed: true })}/mo`
        : "--";
      $("whatIfDeltaBadge").className = `pill ${m < -0.2 ? "pill-home" : (m > 0.2 ? "pill-warn" : "pill-away")}`;
    }
  } catch (err) {
    if ($("whatIfSummaryStrip")) {
      $("whatIfSummaryStrip").textContent = `Could not run 30-day replay (${err?.message || "offline"}). Adjust any slider to retry.`;
    }
    if ($("whatIfDeltaBadge")) {
      $("whatIfDeltaBadge").textContent = "--";
      $("whatIfDeltaBadge").className = "pill pill-away";
    }
  }
}

function scheduleWhatIfReplay() {
  clearTimeout(whatIfDebounce);
  whatIfDebounce = setTimeout(runWhatIfReplay, 200);
}

function closeQrScanModal() {
  if (activeQrScanner) {
    activeQrScanner.stop();
    activeQrScanner = null;
  }
  activeQrTargetId = null;
  const modal = $("qrScanModal");
  if (modal) closeModalElement(modal);
}

async function openQrScanModal(targetInputId) {
  const modal = $("qrScanModal");
  if (!modal) return;
  activeQrTargetId = targetInputId;
  openModalElement(modal, $("btnCloseQrScan"));
  if ($("qrScanStatus")) $("qrScanStatus").textContent = "Starting camera… point at Matter QR code.";
  activeQrScanner = await startMatterQrScanner({
    videoEl: $("qrVideo"),
    onDetected: (payload) => {
      if (activeQrTargetId && $(activeQrTargetId)) {
        $(activeQrTargetId).value = payload;
      }
      closeQrScanModal();
      showToast("Matter QR code scanned!");
    },
    onError: (msg) => {
      if ($("qrScanStatus")) $("qrScanStatus").textContent = msg;
    },
  });
}

function initV3Experience() {
  syncExperienceUi();
  setInterval(syncExperienceUi, 5 * 60 * 1000);

  $("btnUiMode")?.addEventListener("click", () => {
    uiExperience.mode = persistUiMode(uiExperience.mode === "lab" ? "everyday" : "lab");
    syncExperienceUi();
    if (state) renderV3Panels(state);
    if ($("settingsSearchInput")?.value) applySettingsFilter($("settingsSearchInput").value);
    if (isCanvasVisible($("predictiveCanvas"))) drawPredictiveTimeline(null);
    requestAnimationFrame(() => redrawVisibleAnalyticsCanvases());
    if (uiExperience.mode === "lab") fetchAnalyticsIfNeeded(false);
    showToast(uiExperience.mode === "lab" ? "Thermal Lab enabled" : "Calm Everyday Mode enabled");
  });

  let activeInsightsGroup = resolveInsightsGroup();
  function applyInsightsGroup(group, { persist = false, scrollTop = false } = {}) {
    activeInsightsGroup = persist ? persistInsightsGroup(group) : group;
    const panel = $("tab-history");
    if (panel) panel.dataset.insightsActive = activeInsightsGroup;
    document.querySelectorAll("#insightsSubNav .insights-sub-btn").forEach((b) => {
      const on = b.dataset.insightsTab === activeInsightsGroup;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    syncRovingTabindex($("insightsSubNav"));
    if (scrollTop && window.scrollY > 20) {
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      try {
        window.scrollTo({ top: 0, behavior: reduced ? "instant" : "smooth" });
      } catch {
        window.scrollTo(0, 0);
      }
    }
    if (activeInsightsGroup === "plan" || activeInsightsGroup === "all") {
      requestAnimationFrame(() => {
        if (isCanvasVisible($("predictiveCanvas"))) drawPredictiveTimeline(null);
        if (isCanvasVisible($("tempChart"))) drawTempChart(lastReadings, -1);
      });
    }
    requestAnimationFrame(() => redrawVisibleAnalyticsCanvases());
  }
  applyInsightsGroup(activeInsightsGroup);
  $("insightsSubNav")?.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".insights-sub-btn[data-insights-tab]");
    if (!btn) return;
    applyInsightsGroup(btn.dataset.insightsTab, { persist: true, scrollTop: true });
  });

  // Daily Energy £/kWh and 14d/30d controls
  $("dailyEnergyMetricSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest?.("button[data-daily-metric]");
    if (!btn) return;
    dailyEnergyMetric = btn.dataset.dailyMetric === "kwh" ? "kwh" : "cost";
    document.querySelectorAll("#dailyEnergyMetricSeg button").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    drawDailyEnergyChart(-1);
  });
  $("dailyEnergyDaysSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest?.("button[data-daily-days]");
    if (!btn) return;
    dailyEnergyDays = Number(btn.dataset.dailyDays) === 30 ? 30 : 14;
    document.querySelectorAll("#dailyEnergyDaysSeg button").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    drawDailyEnergyChart(-1);
  });

  // Occupancy Ribbon tap/click tooltip readout on Schedule tab
  $("occupancyRibbonWrap")?.addEventListener("click", (e) => {
    const cell = e.target.closest?.(".occ-cell[data-occ-tip]");
    if (!cell || !$("occupancyTipStrip")) return;
    $("occupancyTipStrip").textContent = cell.dataset.occTip;
    $("occupancyTipStrip").classList.remove("hidden");
  });

  // Interactive scrubbing + ResizeObserver across all 6 new analytics canvases
  bindInteractiveCanvas("boilerTimelineCanvas", "boilerTimelineTooltip", {
    onPointer(e, cv, tip) {
      if (!lastBoilerTelemetry.length) return;
      const rect = cv.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - BOILER_CHART_PAD.left - BOILER_CHART_PAD.right);
      const relX = Math.max(0, Math.min(1, (e.clientX - rect.left - BOILER_CHART_PAD.left) / plotW));
      const ts0 = lastBoilerTelemetry[0].ts;
      const ts1 = Math.max(lastBoilerTelemetry[lastBoilerTelemetry.length - 1].ts, ts0 + 60000);
      const idx = findNearestBoilerIndex(lastBoilerTelemetry, ts0 + relX * (ts1 - ts0));
      if (idx < 0) return;
      drawBoilerTimeline(idx);
      showTooltipFormatted(tip, formatBoilerTooltip(lastBoilerTelemetry[idx], getHomeTz(), getAppLocale()), relX);
    },
    onClear() { drawBoilerTimeline(-1); },
    onResize() { drawBoilerTimeline(-1); },
  });

  bindInteractiveCanvas("pressureSparklineCanvas", "pressureTooltip", {
    onPointer(e, cv, tip) {
      const pts = lastAnalyticsData?.pressureHistory?.points || [];
      if (!pts.length) return;
      const rect = cv.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - PRESSURE_CHART_PAD.left - PRESSURE_CHART_PAD.right);
      const relX = Math.max(0, Math.min(1, (e.clientX - rect.left - PRESSURE_CHART_PAD.left) / plotW));
      const idx = Math.max(0, Math.min(pts.length - 1, Math.round(relX * (pts.length - 1))));
      drawPressureSparkline(idx);
      showTooltipFormatted(tip, formatPressureTooltip(pts[idx]), relX);
    },
    onClear() { drawPressureSparkline(-1); },
    onResize() { drawPressureSparkline(-1); },
  });

  bindInteractiveCanvas("dailyEnergyCanvas", "dailyEnergyTooltip", {
    onPointer(e, cv, tip) {
      const slice = getVisibleDailyEnergySlice();
      if (!slice.length) return;
      const rect = cv.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - DAILY_ENERGY_PAD.left - DAILY_ENERGY_PAD.right);
      const relX = Math.max(0, Math.min(0.999, (e.clientX - rect.left - DAILY_ENERGY_PAD.left) / plotW));
      const idx = findDailyBarIndex(slice, relX);
      if (idx < 0) return;
      const appLoc = state?.config ? getAppLocale() : resolveLocale(lastAnalyticsData?.currency);
      drawDailyEnergyChart(idx);
      showTooltipFormatted(tip, formatDailyEnergyTooltip(slice[idx], { metric: dailyEnergyMetric, locale: appLoc }), relX);
    },
    onClear() { drawDailyEnergyChart(-1); },
    onResize() { drawDailyEnergyChart(-1); },
  });

  bindInteractiveCanvas("diurnalElecCanvas", "diurnalElecTooltip", {
    onPointer(e, cv, tip) {
      const slots = lastAnalyticsData?.diurnalElec?.slots || [];
      if (slots.length !== 24) return;
      const rect = cv.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - DIURNAL_PAD.left - DIURNAL_PAD.right);
      const relX = Math.max(0, Math.min(0.999, (e.clientX - rect.left - DIURNAL_PAD.left) / plotW));
      const idx = Math.max(0, Math.min(23, Math.floor(relX * 24)));
      drawDiurnalElecChart(idx);
      showTooltipFormatted(tip, formatDiurnalElecTooltip(slots[idx]), relX);
    },
    onClear() { drawDiurnalElecChart(-1); },
    onResize() { drawDiurnalElecChart(-1); },
  });

  bindInteractiveCanvas("energySignatureCanvas", "energySignatureTooltip", {
    onPointer(e, cv, tip) {
      const sig = lastAnalyticsData?.energySignature;
      const pts = sig?.points || [];
      if (pts.length < 3) return;
      const appLoc = getAppLocale();
      const rect = cv.getBoundingClientRect();
      const idx = findNearestSignatureIndex(pts, e.clientX, e.clientY, rect, { balancePointC: sig?.balancePointC, tempUnit: appLoc.tempUnit });
      if (idx < 0) return;
      const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      drawEnergySignatureChart(idx);
      showTooltipFormatted(tip, formatEnergySignatureTooltip(pts[idx], appLoc), relX);
    },
    onClear() { drawEnergySignatureChart(-1); },
    onResize() { drawEnergySignatureChart(-1); },
  });

  bindInteractiveCanvas("empcScorecardCanvas", "empcScorecardTooltip", {
    onPointer(e, cv, tip) {
      const runs = lastAnalyticsData?.empcScorecard?.runs || [];
      if (runs.length < 2) return;
      const rect = cv.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - SCORECARD_PAD.left - SCORECARD_PAD.right);
      const relX = Math.max(0, Math.min(1, (e.clientX - rect.left - SCORECARD_PAD.left) / plotW));
      const idx = Math.max(0, Math.min(runs.length - 1, Math.round(relX * (runs.length - 1))));
      const appLoc = state?.config ? getAppLocale() : resolveLocale(lastAnalyticsData?.currency);
      drawEmpcScorecardChart(idx);
      showTooltipFormatted(tip, formatEmpcScorecardTooltip(runs[idx], appLoc.symbol, getHomeTz(), appLoc), relX);
    },
    onClear() { drawEmpcScorecardChart(-1); },
    onResize() { drawEmpcScorecardChart(-1); },
  });

  // Interactive Predictive Timeline scrub tooltip + ResizeObserver
  const predCanvas = $("predictiveCanvas");
  if (predCanvas) {
    function handlePredictiveHover(clientX) {
      const { plan, histSource, nowMs } = getPredictiveRenderContext();
      const hit = findPredictiveHoverPoint({
        clientX,
        rect: predCanvas.getBoundingClientRect(),
        historyReadings: histSource,
        trajectory: plan?.trajectory || [],
        nowMs,
      });
      const tip = $("predictiveTooltip");
      if (!hit || !tip) return;
      const appLoc = getAppLocale();
      const fmt = formatPredictiveTooltip(hit, { tz: getHomeTz(), locale: appLoc });
      if (!fmt) return;
      drawPredictiveTimeline(hit.ts);
      tip.classList.remove("hidden");
      tip.classList.toggle("align-right", computeChartTooltipSide(hit.relX) === "right");
      const lines = [`<strong>${escapeHtml(fmt.title)}</strong>`];
      if (fmt.line1) lines.push(escapeHtml(fmt.line1));
      if (fmt.line2) lines.push(escapeHtml(fmt.line2));
      tip.innerHTML = lines.join("<br>");
    }
    function clearPredictiveHover() {
      $("predictiveTooltip")?.classList.add("hidden");
      drawPredictiveTimeline(null);
    }
    predCanvas.addEventListener("pointerdown", (e) => handlePredictiveHover(e.clientX));
    predCanvas.addEventListener("pointermove", (e) => {
      if (e.pointerType === "mouse" || e.buttons > 0 || e.pressure > 0) {
        handlePredictiveHover(e.clientX);
      }
    });
    predCanvas.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse") clearPredictiveHover();
    });
    predCanvas.addEventListener("pointercancel", () => clearPredictiveHover());
    document.addEventListener("pointerdown", (e) => {
      if (e.target !== predCanvas && !$("predictiveTooltip")?.classList.contains("hidden")) {
        clearPredictiveHover();
      }
    });
    if (typeof ResizeObserver === "function") {
      const predRo = new ResizeObserver(() => {
        if ($("tab-history")?.classList.contains("active") || uiExperience.kiosk) {
          drawPredictiveTimeline(null);
        }
      });
      predRo.observe(predCanvas);
    }
  }

  // Settings live accordion filter (matches visible content only, skips hidden buttons & hidden mode elements)
  const settingsSavedOpen = new WeakMap();
  let settingsFilterActive = false;
  function getVisibleSearchText(root) {
    const isEveryday = document.body.classList.contains("ui-everyday");
    const isLab = document.body.classList.contains("ui-lab");
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue?.trim();
        if (t) parts.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      const cl = node.classList;
      if (cl?.contains("hidden") || (node !== root && cl?.contains("filter-hidden"))) return;
      if (isEveryday && cl?.contains("lab-only")) return;
      if (isLab && cl?.contains("everyday-only")) return;
      if (node.style?.display === "none") return;
      if (node.tagName === "INPUT" && node.placeholder) parts.push(node.placeholder);
      for (const child of node.childNodes) walk(child);
    };
    walk(root);
    return parts.join(" ").toLowerCase();
  }
  function applySettingsFilter(rawQuery = "") {
    const q = String(rawQuery || "").trim().toLowerCase();
    const sections = [...document.querySelectorAll("#tab-settings details.settings-section")];
    const clearBtn = $("btnSettingsSearchClear");
    const meta = $("settingsFilterMeta");
    const saveBar = $("settingsSaveBar");
    if (clearBtn) clearBtn.classList.toggle("hidden", !q);
    if (!q) {
      if (settingsFilterActive) {
        sections.forEach((sec) => {
          sec.classList.remove("filter-hidden");
          if (settingsSavedOpen.has(sec)) sec.open = settingsSavedOpen.get(sec);
        });
        settingsFilterActive = false;
      }
      saveBar?.classList.remove("hidden");
      if (meta) {
        meta.textContent = "";
        meta.classList.add("hidden");
      }
      return;
    }
    if (!settingsFilterActive) {
      sections.forEach((sec) => settingsSavedOpen.set(sec, sec.open));
      settingsFilterActive = true;
    }
    let matched = 0;
    let matchedEditable = 0;
    sections.forEach((sec) => {
      const hay = getVisibleSearchText(sec);
      const ok = hay.includes(q);
      sec.classList.toggle("filter-hidden", !ok);
      if (ok) {
        sec.open = true;
        matched += 1;
        if (sec.dataset.settingsEditable === "1") matchedEditable += 1;
      }
    });
    saveBar?.classList.toggle("hidden", matchedEditable === 0);
    if (meta) {
      meta.textContent = matched > 0
        ? `Showing ${matched} of ${sections.length} settings sections`
        : "No matching settings sections";
      meta.classList.remove("hidden");
    }
  }
  function clearSettingsFilter() {
    const inp = $("settingsSearchInput");
    if (inp) inp.value = "";
    applySettingsFilter("");
  }
  $("settingsSearchInput")?.addEventListener("input", (e) => applySettingsFilter(e.target.value));
  $("settingsSearchInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (e.target.value || "").length > 0) {
      e.preventDefault();
      clearSettingsFilter();
    }
  });
  $("btnSettingsSearchClear")?.addEventListener("click", () => {
    clearSettingsFilter();
    $("settingsSearchInput")?.focus();
  });

  function setKioskEnabled(enabled) {
    uiExperience.kiosk = persistKioskMode(Boolean(enabled));
    syncExperienceUi();
    if ($("tab-history")?.classList.contains("active")) {
      requestAnimationFrame(() => {
        if (isCanvasVisible($("predictiveCanvas"))) drawPredictiveTimeline(null);
        if (isCanvasVisible($("tempChart"))) drawTempChart(lastReadings, -1);
        redrawVisibleAnalyticsCanvases();
      });
    }
    showToast(uiExperience.kiosk ? "Wall-Tablet Kiosk Mode on" : "Kiosk Mode off");
  }
  $("btnKioskToggle")?.addEventListener("click", () => setKioskEnabled(!uiExperience.kiosk));
  $("cfgKioskModeToggle")?.addEventListener("change", (e) => setKioskEnabled(e.target.checked));

  // eMPC strategy & preset controls
  document.querySelectorAll("#empcPresetSeg button").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await withPendingButton(btn, async () => {
        try {
          const res = await api("POST", "/api/empc/strategy", { empcPreset: btn.dataset.empcPreset });
          applyEmpcStrategyResponse(res);
          showToast(`eMPC preset: ${btn.textContent}`);
        } catch (e) { showToast(e.message); }
      });
    });
  });

  $("empcCarbonSlider")?.addEventListener("input", () => {
    if ($("empcCarbonVal")) $("empcCarbonVal").textContent = `${$("empcCarbonSlider").value}%`;
  });
  $("empcCarbonSlider")?.addEventListener("change", async () => {
    try {
      const w = Number($("empcCarbonSlider").value) / 100;
      const res = await api("POST", "/api/empc/strategy", { empcCarbonWeight: w });
      applyEmpcStrategyResponse(res);
    } catch (e) { showToast(e.message); }
  });

  $("btnEmpcShadow")?.addEventListener("click", async () => {
    await withPendingButton($("btnEmpcShadow"), async () => {
      try {
        const res = await api("POST", "/api/empc/strategy", { strategy: "empc_shadow" });
        applyEmpcStrategyResponse(res);
        showToast("eMPC running in Shadow Mode");
      } catch (e) { showToast(e.message); }
    });
  });

  $("btnEmpcPromote")?.addEventListener("click", async () => {
    const cur = state?.empc?.strategy || "priority_rules";
    const next = cur === "empc_active" ? "priority_rules" : "empc_active";
    await withPendingButton($("btnEmpcPromote"), async () => {
      try {
        const res = await api("POST", "/api/empc/strategy", { strategy: next });
        applyEmpcStrategyResponse(res);
        showToast(next === "empc_active" ? "eMPC Active optimization enabled" : "Reverted to Priority Rules");
      } catch (e) { showToast(e.message); }
    });
  });

  // Lab toggles: Operative Cold-Wall Boost & Predictive Occupancy Pre-Heat
  $("cfgOperativeBoost")?.addEventListener("change", async (e) => {
    try {
      const res = await api("PUT", "/api/config", { comfort: { operativeBoostEnabled: e.target.checked } });
      if (res.status) renderStatus(res.status);
      showToast(e.target.checked ? `Operative cold-wall boost enabled (max ${formatDeltaTemp(0.5, getAppLocale())})` : "Operative boost disabled");
    } catch (err) { showToast(err.message); }
  });

  $("cfgPredictiveOcc")?.addEventListener("change", async (e) => {
    try {
      const res = await api("PUT", "/api/config", { occupancy: { predictivePreheatEnabled: e.target.checked } });
      if (res.status) renderStatus(res.status);
      showToast(e.target.checked ? "Predictive arrival pre-heat enabled" : "Predictive arrival pre-heat disabled");
    } catch (err) { showToast(err.message); }
  });

  // 30-Day What-If Replay sliders
  ["whatIfTempSlider", "whatIfFlowSlider", "whatIfAwaySlider"].forEach((id) => {
    $(id)?.addEventListener("input", scheduleWhatIfReplay);
  });

  // Unified Optimal Settings Advisor delegated actions (Apply / Dial Sync / Jump to Tariff / Snooze / Reset)
  $("optimalAdvisorContent")?.addEventListener("click", async (e) => {
    const applyBtn = e.target.closest?.("[data-advisor-apply]");
    if (applyBtn) {
      const id = applyBtn.dataset.advisorApply;
      const kind = applyBtn.dataset.advisorKind;
      if (kind === "dial_sync") {
        const ok = await openConfirmModal({
          title: applyBtn.dataset.confirmTitle || "Confirm Boiler Dial Update",
          body: applyBtn.dataset.confirmBody || "Confirm you have adjusted your physical boiler dial so Unbound Heat can sync its physics model.",
          confirmLabel: "Sync Setting",
        });
        if (!ok) return;
      }
      let res = null;
      let err = null;
      await withPendingButton(applyBtn, async () => {
        try {
          res = await api("POST", "/api/advisor/apply", { id });
        } catch (ex) {
          err = ex;
        }
      });
      if (err) {
        showToast(err.message || "Could not apply setting");
      } else if (res) {
        if (res.status) {
          lastRenderedAdvisorHtml = "";
          renderStatus(res.status);
          editConfig = structuredClone(res.status.config);
          lastServerConfig = structuredClone(res.status.config);
          populateForms();
          invalidateEmpcForecastCache();
        }
        showToast(`Applied: ${res.applied?.title || id}`);
      }
      return;
    }

    const jumpBtn = e.target.closest?.("[data-advisor-jump]");
    if (jumpBtn) {
      clearSettingsFilter();
      switchTab("settings", { scrollTop: false });
      const targetSec = $("tariffSettingsSection");
      if (targetSec) {
        targetSec.open = true;
        targetSec.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      return;
    }

    const snoozeBtn = e.target.closest?.("[data-advisor-snooze]");
    if (snoozeBtn) {
      let res = null;
      let err = null;
      await withPendingButton(snoozeBtn, async () => {
        try {
          res = await api("POST", "/api/advisor/snooze", { id: snoozeBtn.dataset.advisorSnooze, days: 14 });
        } catch (ex) {
          err = ex;
        }
      });
      if (err) {
        showToast(err.message || "Could not snooze");
      } else if (res) {
        if (res.status) {
          lastRenderedAdvisorHtml = "";
          renderStatus(res.status);
        }
        showToast("Snoozed for 14 days");
      }
      return;
    }

    const resetBtn = e.target.closest?.("[data-advisor-reset-snooze]");
    if (resetBtn) {
      let res = null;
      let err = null;
      await withPendingButton(resetBtn, async () => {
        try {
          res = await api("POST", "/api/advisor/reset-snooze", {});
        } catch (ex) {
          err = ex;
        }
      });
      if (err) {
        showToast(err.message || "Could not restore snoozed suggestions");
      } else if (res) {
        if (res.status) {
          lastRenderedAdvisorHtml = "";
          renderStatus(res.status);
        }
        showToast("Snoozed suggestions restored");
      }
    }
  });

  // Native BarcodeDetector QR Scan buttons (shown only when supported!)
  if (isBarcodeDetectorSupported()) {
    document.querySelectorAll(".qr-scan-btn").forEach((btn) => {
      btn.classList.remove("hidden");
      btn.addEventListener("click", () => openQrScanModal(btn.dataset.qrTarget));
    });
  }
  $("btnCloseQrScan")?.addEventListener("click", closeQrScanModal);
  $("btnCancelQrScan")?.addEventListener("click", closeQrScanModal);
  $("qrScanBackdrop")?.addEventListener("click", closeQrScanModal);
}

// --- App Bootstrap ---
initTheme();
initChartSeriesToggles();
syncDayNavBar();
initHelpSystem();
bindRovingKeyNavigation(document);
initAuthModal();
initPwaInstall();
initDialTicks();
initV3Experience();

// Register Service Worker ONLY outside Home Assistant Supervisor Ingress paths
const isHaIngressPath = window.location.pathname.includes("/api/hassio_ingress/");

function updateSettingsVersionLine() {
  const textEl = $("appVersionText");
  const reloadBtn = $("btnReloadPwaVersion");
  if (!textEl) return;
  const isStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone === true;
  const vm = buildAppVersionDisplay({
    serverVersion: lastVersionStatusMeta.serverVersion,
    serverPwaCache: lastVersionStatusMeta.serverPwaCache,
    clientPwaCache: CLIENT_PWA_CACHE,
    activeCacheName: activeSwCacheName,
    isStandalone,
    isHaIngress: isHaIngressPath,
    isSecureContext: Boolean(window.isSecureContext),
    swControlled: Boolean("serviceWorker" in navigator && navigator.serviceWorker.controller),
    updateReady: swUpdateReady,
    fromOfflineCache: lastVersionStatusMeta.fromOfflineCache,
  });
  textEl.textContent = vm.text;
  reloadBtn?.classList.toggle("hidden", !vm.showReload);
  if (vm.showReload && !swUpdateCheckRequested && "serviceWorker" in navigator && !isHaIngressPath) {
    swUpdateCheckRequested = true;
    navigator.serviceWorker.getRegistration?.().then((reg) => reg?.update?.()).catch(() => {});
  }
}

async function refreshActiveSwCacheName() {
  if (isHaIngressPath || typeof window.caches?.keys !== "function") {
    updateSettingsVersionLine();
    return;
  }
  try {
    const keys = await window.caches.keys();
    const matched = keys.filter((k) => /^unbound-heat-v\d+/i.test(k));
    matched.sort((a, b) => {
      const na = Number(a.match(/v(\d+)/i)?.[1] || 0);
      const nb = Number(b.match(/v(\d+)/i)?.[1] || 0);
      return nb - na;
    });
    activeSwCacheName = matched[0] || null;
  } catch {
    activeSwCacheName = null;
  }
  updateSettingsVersionLine();
}

$("btnReloadPwaVersion")?.addEventListener("click", () => {
  window.location.reload();
});

if ("serviceWorker" in navigator && !isHaIngressPath) {
  let swHadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (swHadController) {
      swUpdateReady = true;
      $("swUpdateBanner")?.classList.remove("hidden");
    }
    swHadController = true;
    refreshActiveSwCacheName();
  });
  navigator.serviceWorker.register("./sw.js").then(() => refreshActiveSwCacheName()).catch(() => updateSettingsVersionLine());
} else {
  updateSettingsVersionLine();
}

// Check auth status BEFORE opening SSE or polling /api/status (eliminates 401 storms!)
async function bootstrapApp() {
  try {
    const authStatus = await api("GET", "/api/auth/status", undefined, {}, 8000);
    serverAuthRequired = Boolean(authStatus.authRequired);
    if (authStatus.lanUnprotected && !safeGetStorage("unbound-heat-lan-notice-dismissed")) {
      $("lanNoticeBanner")?.classList.remove("hidden");
    }
    if (authStatus.authRequired && !authStatus.authenticated) {
      handleAuthRequired();
      return;
    }
  } catch {}

  const s = await refreshStatusNow();
  if (!s) {
    if (!authBlocked) {
      let cached = null;
      try { cached = loadCachedStatusSnapshot(window.localStorage); } catch {}
      if (cached?.status) {
        serverReachable = false;
        offlineSnapshotAgeLabel = cached.ageLabel;
        renderStatus(cached.status, { fromOfflineCache: true });
      } else {
        serverReachable = false;
        updateConnectionBanner(null, false);
      }
      connectSSE();
    }
    return;
  }
  connectSSE();

  const params = new URLSearchParams(window.location.search);
  if (params.get("action") === "boost") {
    history.replaceState({}, "", window.location.pathname || "./");
    const appLoc = getAppLocale();
    const boostStepLbl = formatDeltaTemp(1, appLoc, { decimals: appLoc.tempUnit === "F" ? 0 : 0 });
    const ok = await openConfirmModal({
      title: `Quick Boost ${boostStepLbl}`,
      body: `Start a quick ${boostStepLbl} Boost for 30 minutes?`,
      confirmLabel: "Start Boost",
    });
    if (ok) {
      api("POST", "/api/boost", { deltaC: 1, minutes: 30 })
        .then((u) => { renderStatus(u); showToast(`Boost ${boostStepLbl} (30m) started`); })
        .catch(() => {});
    }
  }
}

bootstrapApp();
