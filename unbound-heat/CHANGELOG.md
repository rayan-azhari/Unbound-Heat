# Changelog

## 2.5.0
- **Closed-Loop Adaptive Physics Engine (`src/physics-learner.mjs`):** Added a 2-node (2R2C) cooldown episode learner with 2-iteration Huber-IRLS non-negative Bayesian Ridge MAP wind regression (feeding fast Phase-1 air-node cooling into Optimal Stop and learned wind sensitivity into `WeatherService`), plus an orthogonal 7-stage damped recursive calibrator with 1-hour anti-aliased energy-balance windows (cancelling 230V Relay TPI / SMETS2 boundary sawtooths), `POST /api/physics/calibrate`, and a live **Adaptive Physics Engine** convergence panel with **Recalibrate** in Insights.
- **3-Regime Condensing Boiler Modulation & Wall Construction Physics:** Added UK condensing boiler hardware presets (`BOILER_PRESETS`: Worcester Bosch Greenstar 4000/8000, Vaillant ecoTEC, Viessmann Vitodens, Ideal Logic, Baxi 800, Custom), Relay TPI vs OpenTherm/EMS part-load efficiency curves, 3-regime simulation (`ramp`, `heatup`, `maintenance`), high-rise boundary-layer wind scaling (`floor >= 4`), gas hob/oven DHW disaggregation, and **Wall Construction** presets (`Insulated / Modern Cavity`, `Solid Brick / Uninsulated Cavity`, `Uninsulated Solid Concrete`) adapting thermal capacitance `C_th`, HTC/wind priors, and cold-corner `fRsi` condensation alerts.
- **Heating Intelligence, Matter Hardening & Smart-Meter Analytics:** Added latched pre-heat with de-double-counted winter baselines, **Optimal Stop** pre-setback coast-off, vertical facade tilted solar irradiance (`global_tilted_irradiance`), outdoor dew-point ventilation advice, Follow-Me deadband & multi-mode steering, hardened Matter WS client (`MT:...` QR commissioning, 45s heartbeat, ghost pruning, stale tracking), split gas/electricity tariffs with cached Octopus Agile/Cosy slots, leading + trailing unpublished DCC zero trimming, **kWh/HDD** performance, **Tariff Replay**, **Summer Overheating & Night-Purge Advisor**, multi-room **Hydraulic Balance**, and opt-in **Summer TRV Anti-Seize Valve Exercise**.
- **Security, Safety & Operations:** Added Priority 0 `frost_guard` floor, AES-256-GCM encrypted backup/restore, optional `HttpOnly; SameSite=Strict` HMAC session-cookie auth (`UNBOUND_HEAT_TOKEN`), `Host` allowlist + CSP headers, SSRF-safe notifications with persisted cooldowns, `O(1)` `heating_totals` + SQLite `quick_check`, `GET /healthz`, Prometheus `GET /metrics`, `GET /api/diagnostics`, streamed CSV formula-injection neutralisation, loopback `matter-server` bind, non-root `USER node` Docker hardening, and an `80%` `src/` line-coverage CI gate (`72` tests, `86.2%` coverage).
- **PWA Polish & Day-Stepper:** Set **`Today`** with **`‹ Today · Date ›`** historical day-stepper as the default Insights view, added aligned **Metered vs Estimated Gas** bars, visual **Green / Amber / Red ToU electricity stacked bar**, direct **Sync Now** button, **Why Is It Heating?** decision modal, **Tomorrow Override**, interactive **Boiler Flow Temp Simulator**, collapsible Settings with sticky Save/Discard bar, Home Assistant Ingress relative paths, and WCAG AA accessibility polish.

## 2.4.0
- Added **UK Smart Meter Integration (Hildebrand Bright / Glowmarkt DCC)** (`src/smart-meter.mjs`, `POST /api/smart-meter/sync`): pulls half-hourly (`PT30M`) metered gas and electricity `kWh` across any UK SMETS2/SMETS1 supplier (EDF, British Gas, E.ON, Octopus, etc.) with zero extra hardware, persists readings in SQLite (`meter_readings`, included in JSON backups), prices electricity against 3-band Green / Amber / Red ToU tariffs, auto-calibrates `boilerOutputKw` from clean heating runs, and computes empirical Home Heat Transfer Coefficient (`HTC` in `W/K`).
- Upgraded **Open Window Detection** with **Temperature + Humidity Sensor Fusion** (triggers early on `>= 0.35 °C` drop paired with `|ΔRH| >= 2.5%` in `6 min`, alongside the `0.60 °C` pure-temperature fallback) and added SQLite startup buffer seeding so service restarts never create a detection blind spot.

## 2.3.1
- Added a **`Today`** (local midnight `00:00` to now, DST-safe) toggle alongside `6h`, `24h`, and `7d` on the **Climate & Boiler Activity** chart (`GET /api/history?range=today`), syncing the **Estimated Gas Cost & Savings** card with today's spend, `kWh`, and pro-rata standing charge.
- Upgraded **Adaptive Pre-Heating** (daily schedule and dated Holiday return) to average Open-Meteo's upcoming hourly **forecast temperature** and **directional wind heat-loss multiplier** across the warm-up window instead of relying only on the current hour, and displayed the forecast temperature in the Control tab pre-heat strip.

## 2.3.0
- Added **Contextual Help Icons & Bottom-Sheet Info Modal** across all 25 cards and controls in the mobile PWA so every metric, physics calculation, and setting is explained in plain English.
- Switched SQLite telemetry storage to **unlimited retention** (daily passive WAL checkpoints with no automatic pruning) and added **1-click CSV Telemetry Export** (`GET /api/export/readings.csv`) plus full atomic **JSON Backup & Restore Migration** (`GET /api/backup`, `POST /api/backup/restore` with `X-Confirm-Restore: true`) for zero-data-loss Raspberry Pi or Proxmox moves.
- Combined indoor temperature, target setpoint, outdoor temperature, humidity, and boiler activity into a **Unified Dual-Axis Climate & Boiler Activity Chart** with 5 persistent tappable series toggle pills and dynamic Y-axis auto-scaling.
- Added **Gas Standing Charge (`p/day`)**, **Boiler Auxiliary Electricity** estimation (`~40 W` heating pump/fan + `2 W` standby), and **3-Band Static Time-of-Use Electricity Tariffs (Green / Amber / Red)** (`tou_static`) with a live colour-coded electricity band banner in Insights.
- Hardened mobile PWA reconnection across **Wi-Fi to 5G/4G handoffs** (`AbortController` fetch timeouts, `online` and `navigator.connection` listeners, and a stale-SSE watchdog) and expanded deployment documentation with Tailscale mobile DNS troubleshooting.

## 2.2.0
- Added **Dated Holiday Return Pre-Heating** (`POST /api/holiday`): schedules automatic BS EN 442 + weather-compensated warm-up ahead of your return date/time and switches back to Auto mode upon arrival.
- Added **Pre-Arrival GPS Geofence Webhook** (`POST /api/presence/arriving`) with scoped `X-Webhook-Secret` / `?secret=` authentication for iOS Shortcuts, Android Tasker, MacroDroid, and OwnTracks, plus a 1-tap **Heading Home** button in the UI.
- Added **Follow-Me Active Sensor Steering** and passive **Matter Temperature Sensor** discovery (`0x0402` / cluster `1026`), letting day/night room sensors or multi-room averages steer a single master boiler thermostat (bounded ±3.0 °C).
- Added **Transparent Nest-Style Schedule Suggestions** (`POST /api/suggestions/apply`, `POST /api/suggestions/dismiss`) that analyse 21 days of manual boosts/overrides in SQLite and propose 1-tap schedule refinements without silent edits.
- Added **Thermal-Inertia Anti-Overshoot (Coast-In)** with automatic post-heating overshoot learning in SQLite.
- Added **UK National Grid Carbon Intensity** (`src/grid.mjs`) and **Octopus Energy Agile / Cosy** half-hourly tariff support with optional low-carbon / off-peak thermal-mass shifting.
- Added **Annual Boiler Service & Runtime Radiator-Bleed / Pressure Check Reminders** (`POST /api/maintenance/ack-bleed`).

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
