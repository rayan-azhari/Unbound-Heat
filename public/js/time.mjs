/**
 * Home-timezone formatting, calendar arithmetic, and Ingress-safe relative URL helpers.
 */

export function normalizeApiUrl(pathStr, baseHref = "http://localhost/") {
  const cleanPath = String(pathStr || "").replace(/^\/+/, "");
  let base;
  try {
    const u = new URL(baseHref);
    // Ensure directory-style trailing slash for HA Ingress (/api/hassio_ingress/<token>)
    const lastSeg = u.pathname.split("/").pop() || "";
    if (!u.pathname.endsWith("/") && !lastSeg.includes(".")) {
      u.pathname += "/";
    }
    base = u.toString();
  } catch {
    base = baseHref;
  }
  return new URL(cleanPath, base).toString();
}

export function getHomeTodayDateStr(timezone = "Europe/London", nowMs = Date.now()) {
  const tz = timezone || "Europe/London";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(nowMs));
    const v = (t) => parts.find((p) => p.type === t)?.value || "01";
    return `${v("year")}-${v("month")}-${v("day")}`;
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

export function shiftDateStr(dateStr, deltaDays) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return getHomeTodayDateStr();
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
  return d.toISOString().slice(0, 10);
}

export function formatDayShort(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(dateStr || "");
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

export function formatDayNavLabel(dateStr, todayStr) {
  const today = todayStr || getHomeTodayDateStr();
  const yesterday = shiftDateStr(today, -1);
  const short = formatDayShort(dateStr);
  if (dateStr === today) return `Today · ${short}`;
  if (dateStr === yesterday) return `Yesterday · ${short}`;
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(dateStr || "");
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  const wd = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  return `${wd} · ${short}`;
}

export function formatDayCardLabel(dateStr, todayStr) {
  const today = todayStr || getHomeTodayDateStr();
  const yesterday = shiftDateStr(today, -1);
  if (dateStr === today) return "Today";
  if (dateStr === yesterday) return "Yesterday";
  return formatDayShort(dateStr);
}

export function formatHomeTime(ts, timezone = "Europe/London") {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "--:--";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(d);
  } catch {
    return d.toISOString().slice(11, 16);
  }
}

export function formatHomeDateTime(ts, timezone = "Europe/London") {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "--";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

export function getHomeMinutesOfDay(timezone = "Europe/London", nowMs = Date.now()) {
  const d = new Date(nowMs);
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone || "Europe/London",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const h = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
    const m = Number(parts.find((p) => p.type === "minute")?.value || 0);
    return h * 60 + m;
  } catch {
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

// Formats an ISO timestamp into YYYY-MM-DDTHH:MM in the HOME timezone (not browser timezone)
export function toHomeDateTimeInputValue(iso, timezone = "Europe/London") {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone || "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const v = (t) => parts.find((p) => p.type === t)?.value || "00";
    return `${v("year")}-${v("month")}-${v("day")}T${v("hour")}:${v("minute")}`;
  } catch {
    return d.toISOString().slice(0, 16);
  }
}

export function timeAgo(ts, nowMs = Date.now()) {
  if (!ts) return "never";
  const sec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m ago`;
  return `${Math.floor(hr / 24)}d ago`;
}
