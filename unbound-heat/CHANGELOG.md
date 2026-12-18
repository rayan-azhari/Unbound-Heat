# Changelog

## 2.1.0
- Added Boiler Fault Watchdog (alerts when calling for heat for 45+ minutes with negligible temperature rise), Thermostat Offline Watchdog, and Matter battery health monitoring (`0/47/14`).
- Added Dew-Point Condensation & Mould Risk Monitor using Magnus-Tetens saturation vapour pressure and UK cold-wall `fRsi` surface temperature physics.
- Added zero-dependency Push Notifications supporting `ntfy.sh`, Telegram Bot API, and Discord / generic JSON webhooks with per-event toggles, cooldown deduplication, Sunday evening weekly digests, and an in-app Send Test Alert button.
- Added UK Gas Cost & Savings Estimator supporting fixed `p/kWh` tariffs and live Octopus Energy UK Tracker gas unit rates, showing 24h and 7d estimated spend, `kWh` used, condensing efficiency savings, and Away / Open-Window automation savings.
- Added `docs/ROADMAP.md` capturing planned future enhancements.

## 2.0.1
- Fixed missing `PUT /api/config` endpoint for saving schedules and settings.
- Added same-origin CSRF protection, optional `api_token` Bearer auth, `X-Confirm-Unpair` guard, prototype pollution guard in `deepMerge`, strict IPv4 validation in presence probing, and strict static path containment.
- Added Home Assistant `ingress: true`, `dbus: true`, Docker `HEALTHCHECK`, and Avahi/D-Bus socket mounts for reliable mDNS inside containers.
- Fixed schedule midnight wrap-around when no `00:00` block is defined, Boost during Off mode, clearing Boost when leaving home, automatic midnight WFH reset, and boiler-flow-aware thermal learning.
- Improved PWA multi-device config sync, mobile background SSE power saving, per-room history graphs, and confirmed room unpairing.

## 2.0.0
- Initial public release of Unbound Heat as a Home Assistant Add-on.
- Multi-room Matter-over-Thread thermostat and TRV support with per-room temperature offsets and independent open-window detection.
- Built-in Matter pairing wizard directly in the web UI.
- Dynamic System / Light / Dark theme, standalone installable PWA, 24-hour visual schedule timeline, and interactive temperature/humidity charts.
- Physics-informed thermal model (EN 442 boiler condensing efficiency, directional wind chill, West-wall afternoon solar gain) with automatic thermal rate learning in SQLite.
