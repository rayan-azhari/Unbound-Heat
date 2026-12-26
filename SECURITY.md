# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `3.3.x` | Yes (active maintenance & security updates) |
| `3.2.x` | Security fixes only (upgrade to `3.3.x` recommended) |
| `< 3.2` | No |

## Security Architecture

Unbound Heat is designed as a **100% local-first** heating controller with **zero external npm dependencies** (built exclusively on Node.js 22 native modules):

- **Authentication, Ingress Lock-Down & CSRF:** Optional `UNBOUND_HEAT_TOKEN` / HA add-on `api_token` enforces `HttpOnly; SameSite=Strict` HMAC session cookies and constant-time Bearer token checks across `/api/*` and `/metrics` (query-string tokens are rejected; `GET /healthz` stays unauthenticated for container probes and returns HTTP `503` on SQLite integrity failure). In Home Assistant Add-on mode (`/data/options.json`), direct non-Ingress LAN requests to `:8080` are rejected unless authenticated via `api_token`, and Ingress proxy headers (`X-Ingress-Path`, `X-Forwarded-Host`) are trusted strictly from `172.30.32.2`. All mutating requests (`POST`, `PUT`, `DELETE`) enforce strict same-origin CSRF checks (`Sec-Fetch-Site` strictly `same-origin` or `none`, `Origin`, and `http:`/`https:` `Referer` fallback verified against `Host` / trusted `X-Forwarded-Host`), and malformed `Host` headers return HTTP `400`. In-app Heading Home uses dashboard-authenticated `POST /api/presence/heading-home`, while external geofence webhooks (`POST /api/presence/arriving`, `/api/presence/geofence`) remain locked behind `X-Webhook-Secret`.
- **SSRF & Local-Only Bridges:** Outbound notification webhooks, local bridge HTTP clients, `MqttClient` TCP/TLS sockets, and `HomeAssistantBridge` WebSockets enforce DNS-pinned 128-bit IPv6 / RFC 6890 IP verification (`resolvePinnedLocalHost()` / `isLocalLanIp()`) with `3xx` redirects disabled. Optional hardware & ecosystem bridges (MQTT, EMS-ESP/OpenTherm, Home Assistant) restrict targets to RFC 1918 private LAN / loopback / `.local` hosts by default (`SUPERVISOR_TOKEN` is scoped strictly to `http://supervisor/core`).
- **Secret Hygiene & Atomic Encrypted Backups (`UHBK3`):** All credentials (Bright smart meter, `ntfy.topicUrl` & tokens, Telegram/webhook secrets, MQTT/Boiler/Octopus/HA bridge secrets) stay in local SQLite, are redacted from API responses with strict destination-bound preservation and clearing across all 6 credential groups (including redacted backup restores), and are protected by AES-256-GCM (with GCM header AAD) + pinned async `scrypt` in `UHBK3` streaming NDJSON backups restored atomically via SQLite `ATTACH DATABASE '' AS restore_stage`.
- **Heating Safety Guards:** Unconditional Priority 0 `frost_guard` floor (bypassing dwell-time guards and multi-room `open_window` master relay suppression), actuator min-on/min-off dwell-time protection, Follow-Me stall shedder, automatic eMPC fail-safe reversion on EKF sensor anomalies (`|z| >= 4.0` including post-restart `zPrior`) or stale telemetry, and retryable active EMS-ESP/OpenTherm hardware fail-safe flow reset on stale telemetry or shutdown.
- **Container Hardening:** Official Docker images keep `/app` root-owned read-only, harden `/app/data` and `/data` to `0700` via non-dereferencing `chown -h`, and drop root privileges and all Linux capabilities inside `docker-entrypoint.sh` via `setpriv --inh-caps=-all --bounding-set=-all` to UID `1000` (`node`).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

1. Use **GitHub Private Vulnerability Reporting** to disclose the issue privately:
   https://github.com/rayan-azhari/Unbound-Heat/security/advisories/new
2. Include a clear description, reproduction steps, affected version, and any relevant redacted logs (never include personal tokens or `matter-data/` keys).
3. You can expect an initial acknowledgement within **72 hours** and coordinated disclosure once a fix is verified and released.
