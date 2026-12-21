/**
 * Safe Web Storage helpers (never throws in Safari Private Mode or restricted WebViews).
 */

export function safeGetStorage(key, fallback = null, storage = globalThis.localStorage) {
  try {
    if (!storage) return fallback;
    const val = storage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

export function safeSetStorage(key, value, storage = globalThis.localStorage) {
  try {
    if (!storage) return false;
    storage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

export function safeGetJsonStorage(key, fallback = null, storage = globalThis.localStorage) {
  const raw = safeGetStorage(key, null, storage);
  if (raw == null) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}
