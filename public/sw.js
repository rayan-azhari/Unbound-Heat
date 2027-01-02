const CACHE_NAME = "unbound-heat-v67";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./theme-init.js",
  "./app.js",
  "./js/storage.mjs",
  "./js/time.mjs",
  "./js/units.mjs",
  "./js/timeline.mjs",
  "./js/dial.mjs",
  "./js/chart.mjs",
  "./js/modal.mjs",
  "./js/predictive-timeline.mjs",
  "./js/analytics-charts.mjs",
  "./js/room-grid.mjs",
  "./js/kiosk.mjs",
  "./js/qr-scanner.mjs",
  "./js/backup-io.mjs",
  "./js/status-adapter.mjs",
  "./js/roving-a11y.mjs",
  "./js/user-guide.mjs",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png",
  "./apple-touch-icon.png",
];

function fetchWithTimeout(req, ms = 1500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(req, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        ASSETS.map((asset) =>
          cache.add(new Request(asset, { cache: "reload" }))
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  // Never intercept cross-origin requests or API / probe / metrics endpoints
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.includes("/api/") ||
    url.pathname.endsWith("/healthz") ||
    url.pathname.endsWith("/metrics")
  ) {
    return;
  }

  // Stale-while-revalidate for static precached assets (zero 5s blank-screen stalls on blackholed Wi-Fi handoffs)
  event.respondWith(
    caches.match(req, { ignoreSearch: url.pathname.endsWith("/") }).then((cached) => {
      const networkPromise = fetchWithTimeout(req, 1500)
        .then((res) => {
          if (res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }
      return networkPromise.then((res) => {
        if (res) return res;
        if (req.mode === "navigate") {
          return caches.match("./index.html");
        }
        return new Response("Offline", { status: 503, statusText: "Offline" });
      });
    })
  );
});
