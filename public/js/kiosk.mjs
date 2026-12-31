/**
 * Unbound Heat v3.0.0 (Pillar 8): Everyday vs. Thermal Lab & Wall-Tablet Kiosk Mode Controller
 */

import { safeGetStorage, safeSetStorage } from "./storage.mjs";

export const UI_MODE_KEY = "unbound_ui_mode";
export const KIOSK_MODE_KEY = "unbound_kiosk_mode";
export const INSIGHTS_GROUP_KEY = "unbound_insights_group";
export const VALID_INSIGHTS_GROUPS = ["plan", "energy", "system", "all"];

export function resolveInsightsGroup({ storage = null } = {}) {
  const raw = storage ? storage.getItem(INSIGHTS_GROUP_KEY) : safeGetStorage(INSIGHTS_GROUP_KEY);
  return VALID_INSIGHTS_GROUPS.includes(raw) ? raw : "plan";
}

export function persistInsightsGroup(group, storage = null) {
  const clean = VALID_INSIGHTS_GROUPS.includes(group) ? group : "plan";
  if (storage) storage.setItem(INSIGHTS_GROUP_KEY, clean);
  else safeSetStorage(INSIGHTS_GROUP_KEY, clean);
  return clean;
}

/**
 * Resolve persisted UI mode ("everyday" default vs "lab") and Kiosk flag (?kiosk=1 or saved).
 */
export function resolveUiExperienceState({ search = "", storage = null } = {}) {
  const params = new URLSearchParams(String(search || ""));
  const urlMode = params.get("mode");
  const urlKiosk = params.get("kiosk");

  const storedMode = storage ? storage.getItem(UI_MODE_KEY) : safeGetStorage(UI_MODE_KEY);
  const storedKiosk = storage ? storage.getItem(KIOSK_MODE_KEY) : safeGetStorage(KIOSK_MODE_KEY);

  const mode = (urlMode === "lab" || urlMode === "everyday")
    ? urlMode
    : (storedMode === "lab" ? "lab" : "everyday");

  let kiosk = storedKiosk === "1";
  if (urlKiosk === "1" || urlKiosk === "true") kiosk = true;
  if (urlKiosk === "0" || urlKiosk === "false") kiosk = false;

  return { mode, kiosk };
}

export function persistUiMode(mode, storage = null) {
  const clean = mode === "lab" ? "lab" : "everyday";
  if (storage) storage.setItem(UI_MODE_KEY, clean);
  else safeSetStorage(UI_MODE_KEY, clean);
  return clean;
}

export function persistKioskMode(enabled, storage = null) {
  const val = enabled ? "1" : "0";
  if (storage) storage.setItem(KIOSK_MODE_KEY, val);
  else safeSetStorage(KIOSK_MODE_KEY, val);
  return Boolean(enabled);
}

/**
 * Auto-dim wall tablets between nightStartHour (23:00) and nightEndHour (06:00).
 */
export function isNightDimHour(hour, nightStartHour = 23, nightEndHour = 6) {
  const h = Number(hour);
  if (!Number.isFinite(h)) return false;
  if (nightStartHour > nightEndHour) {
    return h >= nightStartHour || h < nightEndHour;
  }
  return h >= nightStartHour && h < nightEndHour;
}

/**
 * Apply experience classes onto document.body cleanly.
 */
export function applyExperienceClasses(bodyEl, { mode = "everyday", kiosk = false, nightDim = false } = {}) {
  if (!bodyEl?.classList) return;
  bodyEl.classList.toggle("ui-everyday", mode !== "lab");
  bodyEl.classList.toggle("ui-lab", mode === "lab");
  bodyEl.classList.toggle("kiosk-mode", Boolean(kiosk));
  bodyEl.classList.toggle("kiosk-night-dim", Boolean(kiosk && nightDim));
}
