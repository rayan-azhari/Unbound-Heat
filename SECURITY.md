# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `3.1.x` | Yes (active maintenance & security updates) |
| `3.0.x` | Security fixes only (upgrade to `3.1.x` recommended) |
| `< 3.0` | No |

## Security Architecture

Unbound Heat is designed as a **100% local-first** heating controller with **zero external npm dependencies** (built exclusively on Node.js 22 native modules):

- **Authentication, Ingress Lock-Down & CSRF:** Optional `UNBOUND_HEAT_TOKEN` / HA add-on `api_token` enforces `HttpOnly; SameSite=Strict` HMAC session cookies and constant-time Bearer token checks across `/api/*` and `/metrics` (query-string tokens are rejected; `GET /healthz` stays unauthenticated for container probes and returns HTTP `503` on SQLite integrity failure). In Home Assistant Add-on mode (`/data/options.json`), direct non-Ingress LAN requests to `:8080` are rejected unless authenticated via `api_token`, and Ingress proxy headers are trusted strictly from `172.30.32.2`. All mutating requests (`POST`, `PUT`, `DELETE`) enforce same-origin checks (`Sec-Fetch-Site`, `Origin` vs `Host`).
- **SSRF & Local-Only Bridges:** Outbound notification webhooks and local bridge HTTP clients use DNS-pinned 128-bit IPv6 / RFC 6890 SSRF blocking with `3xx` redirects disabled. Optional hardware & ecosystem bridges (MQTT, EMS-ESP/OpenTherm, Home Assistant) restrict targets to RFC 1918 private LAN / loopback / `.local` hosts by default (`SUPERVISOR_TOKEN` is scoped strictly to `http://supervisor/core`).
- **Secret Hygiene & Encrypted Backups (`UHBK3`):** All credentials (Bright smart meter, `ntfy.topicUrl` & tokens, Telegram/webhook secrets, MQTT/Boiler/Octopus/HA bridge secrets) stay in local SQLite, are redacted from API responses with origin-bound preservation, and are protected by AES-256-GCM (with GCM header AAD) + pinned async `scrypt` in `UHBK3` streaming NDJSON backups.
- **Heating Safety Guards:** Priority 0 `frost_guard` floor (including secondary rooms through aggregated boiler relays), actuator min-on/min-off dwell-time protection, Follow-Me stall shedder, automatic eMPC fail-safe reversion on EKF sensor anomalies or stale telemetry, and active EMS-ESP/OpenTherm hardware fail-safe flow reset on stale telemetry or shutdown.
- **Container Hardening:** Official Docker images keep `/app` root-owned read-only, harden `/app/data` and `/data` to `0700` via non-dereferencing `chown -h`, and drop root privileges and all Linux capabilities inside `docker-entrypoint.sh` via `setpriv --inh-caps=-all --bounding-set=-all` to UID `1000` (`node`).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

1. Use **GitHub Private Vulnerability Reporting** to disclose the issue privately:
   https://github.com/rayan-azhari/Unbound-Heat/security/advisories/new
2. Include a clear description, reproduction steps, affected version, and any relevant redacted logs (never include personal tokens or `matter-data/` keys).
3. You can expect an initial acknowledgement within **72 hours** and coordinated disclosure once a fix is verified and released.
