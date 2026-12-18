# Changelog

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
