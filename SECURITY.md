# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `3.0.x` | Yes (active maintenance & security updates) |
| `2.6.x` | Security fixes only (upgrade to `3.0.x` recommended) |
| `< 2.6` | No |

## Security Architecture

Unbound Heat is designed as a **100% local-first** heating controller with **zero external npm dependencies** (built exclusively on Node.js 22 native modules):

- **Authentication & CSRF:** Optional `UNBOUND_HEAT_TOKEN` / HA add-on `api_token` enforces `HttpOnly; SameSite=Strict` HMAC session cookies and constant-time Bearer token checks across `/api/*` and `/metrics` (query-string tokens are rejected; `GET /healthz` stays unauthenticated for container probes). All mutating requests (`POST`, `PUT`, `DELETE`) enforce same-origin checks (`Sec-Fetch-Site`, `Origin` vs `Host`).
- **SSRF & Local-Only Bridges:** Outbound notification webhooks use DNS-pinned 128-bit IPv6 / RFC 6890 SSRF blocking. Optional hardware & ecosystem bridges (MQTT, EMS-ESP/OpenTherm, Home Assistant) restrict targets to RFC 1918 private LAN / loopback / `.local` hosts by default.
- **Secret Hygiene & Encrypted Backups:** All credentials (Bright smart meter, notification tokens, webhook secrets, MQTT/Boiler/Octopus/HA bridge secrets) stay in local SQLite, are redacted from API responses, and are protected by AES-256-GCM + async `scrypt` encryption in `UHBK2` streaming backups.
- **Heating Safety Guards:** Priority 0 `frost_guard` floor, actuator min-on/min-off dwell-time protection, Follow-Me stall shedder, automatic eMPC fail-safe reversion on EKF sensor anomalies, and boiler-bus fail-safe reversion on disconnect.
- **Container Hardening:** Official Docker images run non-root (`USER node`, UID 1000) with `0700` data directory permissions, dropped Linux capabilities, and `no-new-privileges`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

1. Use **GitHub Private Vulnerability Reporting** to disclose the issue privately:
   https://github.com/rayan-azhari/Unbound-Heat/security/advisories/new
2. Include a clear description, reproduction steps, affected version, and any relevant redacted logs (never include personal tokens or `matter-data/` keys).
3. You can expect an initial acknowledgement within **72 hours** and coordinated disclosure once a fix is verified and released.
