# Unbound Heat Roadmap

This roadmap tracks shipped milestones and planned future enhancements. All features follow Unbound Heat's core principles: 100% local control, zero subscription fees, privacy by default, and zero external npm dependencies.

---

## Shipped in v2.5.0

- **Security, Safety & Operations:** Recursive prototype-pollution-safe `deepMerge()` + strict `validateConfigPatch()`, full 5-secret redaction, SSRF protection + persisted cooldowns on outbound notifications, Priority 0 `frost_guard` floor, `O(1)` `heating_totals` table + `PRAGMA quick_check` integrity checks, AES-256-GCM encrypted backup/restore, `HttpOnly; SameSite=Strict` HMAC session cookie auth + unlock modal, `Host` allowlist + CSP security headers, `GET /healthz`, `GET /metrics` (Prometheus), `GET /api/diagnostics`, streamed CSV export with formula-injection neutralisation, `USER node` Docker + `.dockerignore`, loopback `--listen-address 127.0.0.1` on `matter-server` + dropped Compose caps + opt-in D-Bus, SHA-pinned CI actions, and version-parity checks.
- **Heating Intelligence, Matter Client & Smart-Meter Accuracy:** Pre-heat latch with de-double-counted learned winter baselines (`heatupRefDeltaT` / `heatupRefWindMult`), **Optimal Stop** pre-setback coast-off, open-window `mode === "off"` guard + `openWindowClearedAt` + negative-RH steam filter + secondary-room buffer seeding, 6 to 8 minute coast-in slope + hysteresis latch, overshoot learner transition fix, Follow-Me deadband/multi-mode/watchdog `controlTempC`, vertical facade **tilted solar irradiance** (`global_tilted_irradiance`), hardened Matter WS client (stale `close` guard, exponential backoff, handshake timeout, 45s `server_info` heartbeat, ghost pruning, `stale` flag, `MT:...` QR commissioning), parseable `avahi-browse -p` mDNS presence, split gas vs electricity tariffs + cached Octopus Agile/Cosy slots + Tracker validity window, outdoor dew-point psychrometric Air Health advice, Glowmarkt `.cost` rejection + 7-day chunking, DHW vs space-heating gas disaggregation, `distinctDays >= 3` schedule suggestions with Night-setback overwrite guard, HDD performance (`kWh/HDD`), Tariff Replay, Summer Overheating / Night-Purge Advisor, multi-room Hydraulic Balance, and opt-in **Summer TRV Anti-Seize Valve Exercise**.
- **3-Regime Condensing Boiler Modulation, Wall Construction & Closed-Loop Adaptive Physics Engine (`src/physics-learner.mjs`):** Added UK condensing boiler hardware presets (`BOILER_PRESETS`: Worcester Bosch Greenstar 4000/8000, Vaillant ecoTEC, Viessmann Vitodens, Ideal Logic, Baxi 800, Custom), Relay TPI vs OpenTherm/EMS part-load efficiency modelling, 3-regime simulation (`ramp`, `heatup`, `maintenance`), high-rise atmospheric boundary-layer wind scaling (`floor >= 4`), gas hob/oven DHW disaggregation, **Wall Construction** presets (`Insulated / Modern Cavity`, `Solid Brick / Uninsulated Cavity`, `Uninsulated Solid Concrete`) adapting `C_th`, HTC/wind priors, and cold-corner `fRsi`, **2-node (2R2C) cooldown decomposition + Huber-IRLS non-negative Bayesian MAP wind regression** (feeding Phase-1 room-air cooling into Optimal Stop and learned wind sensitivity into `WeatherService`), **7-stage orthogonal damped recursive calibration** with **1-hour anti-aliased energy-balance windows** (cancelling TPI/SMETS2 half-hour boundary sawtooths), leading + trailing unpublished DCC zero trimming, `POST /api/physics/calibrate`, and a live **Adaptive Physics Engine** convergence panel in Insights.
- **PWA Polish, Day-Stepper, HA Ingress & QA Gate:** Automatic UK DCC leading/trailing watermark trimming, aligned **Metered vs Estimated Gas** bars (orange actual vs neutral slate model with inline legend), visual **Green / Amber / Red ToU electricity stacked bar**, direct **Sync Now** and **Recalibrate** buttons in Insights, **`Today` default view with `‹ Today · Date ›` historical day-stepper navigation** (`GET /api/history?date=YYYY-MM-DD`), **Why Is It Heating?** step-by-step decision modal, **Tomorrow Override** one-day schedule swap, interactive **Boiler Flow Temp Simulator**, collapsible Settings accordions with non-clobbering dirty tracking and sticky Save/Discard bar, relative paths for Home Assistant Ingress, WCAG AA contrast & light-mode offline banner fixes, rotary dial `role="slider"` keyboard + 6px drag threshold, modal focus traps, SSE exponential backoff + `ping`, and mocked Presence/Matter/Grid/Physics tests (`72` tests, `86.2%` `src/` line coverage enforcing `>= 80%` in CI).

## Shipped in v2.4.0

- **UK Smart Meter Integration (Hildebrand Bright / Glowmarkt DCC):** Half-hourly (`PT30M`) metered gas and electricity `kWh` sync (`src/smart-meter.mjs`, `POST /api/smart-meter/sync`), 3-band ToU electricity costing, automatic `boilerOutputKw` calibration, empirical flat Heat Transfer Coefficient (`HTC`, `W/K`), SQLite persistence + backup support, and Insights + Settings UI with password redaction.
- **Temperature + Humidity Sensor Fusion Open Window Detection:** Triggers pause 2 to 3 minutes earlier on combined temperature drop (`>= 0.35 °C`) and rapid humidity shift (`|ΔRH| >= 2.5%`), plus SQLite startup buffer seeding across restarts.
- **Today Chart Range Toggle & Forecast-Window Adaptive Pre-Heating (v2.3.1):** Added local midnight **Today** chart/energy toggle (`GET /api/history?range=today`) and Open-Meteo forecast-window temperature and directional wind averaging for daily and Holiday Return pre-heating.

## Shipped in v2.3.0

- **Contextual In-App Help System:** 25 circular `i` help icons and an accessible bottom-sheet guide explaining every metric, physics model, and setting across all four tabs.
- **Unlimited Telemetry Retention, CSV Export & Migration Backup:** Replaced 90-day pruning with daily WAL checkpoints, added 1-click **Export All Telemetry (CSV)** (`GET /api/export/readings.csv`), and full atomic **JSON Backup & Restore** (`GET /api/backup`, `POST /api/backup/restore`) for Raspberry Pi and Proxmox migrations.
- **Unified Dual-Axis Climate & Boiler Activity Chart:** Combined indoor temperature, target setpoint, outdoor weather, relative humidity (`%`), and boiler firing overlays into one dual-axis chart with persistent series toggle pills.
- **Gas Standing Charges, Boiler Auxiliary Electricity & 3-Band ToU Tariffs:** Added pro-rata gas standing charges (`p/day`), estimated boiler pump/fan electricity, and configurable Green / Amber / Red static Time-of-Use electricity bands (`tou_static`) with a live tariff-band banner in Insights.
- **Mobile Wi-Fi to 5G Handoff Recovery:** Added `AbortController` request timeouts, `online` / `navigator.connection` listeners, and a stale-SSE watchdog for seamless Tailscale mobile network transitions.

## Shipped in v2.2.0

- **Dated Holiday Return Pre-Heating:** Adaptive BS EN 442 + weather-compensated warm-up ahead of your scheduled return date/time, automatically returning to Auto mode on arrival.
- **Pre-Arrival GPS Geofence Webhook (`POST /api/presence/arriving`):** Scoped webhook secret support for iOS Shortcuts, Android Tasker, MacroDroid, and OwnTracks, with seamless handoff to Wi-Fi presence and automatic fallback to Away.
- **Follow-Me Active Sensor Steering & Passive Matter Sensor Discovery (`0x0402`):** Use passive Matter room sensors or multi-room averages (including day/night schedules) to steer a single master boiler thermostat within a bounded safety margin (`±3.0 °C`).
- **Transparent Nest-Style Schedule Suggestions:** Analyses 21 days of manual overrides and boosts in SQLite to offer 1-tap schedule refinements without silent edits.
- **Thermal-Inertia Anti-Overshoot (Coast-In):** Learns post-heating coast drift in SQLite and trims setpoint early while rising briskly near target.
- **UK National Grid Carbon Intensity & Octopus Agile / Cosy Shifting:** Live postcode-level `gCO₂/kWh` telemetry and optional low-carbon / half-hourly electricity thermal-mass shifting.
- **Annual Boiler Service & Runtime Maintenance Reminders:** Tracks Gas Safe service due dates and cumulative heating hours between radiator bleed / boiler pressure checks.

## Shipped in v2.1.0

- **Boiler Fault Watchdog, Offline & Battery Monitor (`0/47/14`)**
- **Dew-Point Condensation & Mould Risk Monitor (Alduchov & Eskridge 1996 + BS EN ISO 13788 / BRE IP 1/06)**
- **Zero-Dependency Push Notifications (`ntfy.sh`, Telegram Bot, Discord / JSON webhooks) & Weekly Digest**
- **UK Gas Cost & Savings Estimator (Fixed `p/kWh` and live Octopus Energy UK Tracker)**

---

## Planned Features (Future Releases)

### 1. Additional UK Smart Meter Bridges (Octopus API & Local Glow CAD MQTT)
- **Shipped:** Hildebrand Bright / Glowmarkt DCC half-hourly gas & electricity sync (`src/smart-meter.mjs`), 3-band ToU electricity costing & visual stacked bar, DHW vs space-heating disaggregation, automatic `boilerOutputKw` calibration, and empirical Home Heat Transfer Coefficient (`HTC`, `W/K`).
- **Next:** Optional direct **Octopus Energy REST API** (for Octopus Home Mini / direct account sync) and **Hildebrand Glow Display & CAD (local MQTT)** for 100% local, zero-cloud real-time electricity (Watts every ~10s) and 30-minute gas updates.

### 2. Boiler Flow & Return Pipe Temperature Monitoring (Condensing & ΔT Diagnostics)
- Support external **flow and return pipe temperature probes** (`DS18B20` stainless probes strapped to 22 mm copper central heating pipes with thermal paste, aluminium foil tape, and foam pipe lagging):
  - **Option A (Native Matter-over-Wi-Fi):** `ESP32` dev board flashed with Tasmota (Matter enabled) + `2x DS18B20` probes paired straight into `matter-server` as `0x0402` temperature endpoints.
  - **Option B (Local HTTP JSON-RPC):** **Shelly Plus Uni** + `2x DS18B20` probes polled locally via `GET http://<ip>/rpc/Shelly.GetStatus` (zero cloud, no flashing).
- Unlock real-time **true condensing verification** (`%` of firing time with return temperature below the `~54 °C` flue dew point), live **`ΔT = T_flow - T_return`** radiator balancing diagnostics (target `10-20 °C`), short-cycling detection, and empirical flow-temperature coaching.

### 3. Direct Boiler Modulation Bridge (EMS-ESP & OpenTherm Gateway)
- Optional local HTTP/MQTT integration with **EMS-ESP** (e.g. BBQKees Gateway for Worcester Bosch / Buderus EMS boilers) and **OpenTherm Gateway (OTGW)** to read internal flow/return water temperatures, real burner modulation `%`, and exact boiler error codes, and dynamically modulate flow temperature automatically.

### 4. Thermal Fingerprint & Insulation / Draft Scatter Plot
- Visualise learned heat-loss rate (`°C/hr`) against indoor-outdoor temperature difference (`ΔT`) and directional wind speed as an interactive scatter plot in Insights alongside the existing empirical HTC metric.

### 5. Private Calendar Automation (`.ics` Feed)
- Poll a private read-only iCalendar (`.ics`) URL (Google Calendar, iCloud, Fastmail, Nextcloud) to toggle **WFH Schedule** or schedule **Holiday Return** dates automatically from calendar events.

### 6. Independent Per-Room 24-Hour Schedules & Heat-Demand Aggregation
- Extend multi-room support beyond global schedule + per-room `offsetC` so each room can maintain an independent 24-hour timetable, with optional boiler relay heat-demand aggregation.

### 7. Local MQTT Broker & Home Assistant Auto-Discovery
- Publish real-time room telemetry, dew point, estimated cost, grid carbon intensity, and watchdog alerts to a local MQTT broker with Home Assistant MQTT Discovery payloads.

### 8. Domestic Hot Water (DHW) Cylinder Control
- Support Matter Water Heater clusters (`Matter 1.3+`) for UK system and regular boilers with hot water cylinders, including boost and anti-legionella pasteurisation schedules.

---

Have an idea or want to contribute? Open an issue or pull request on [GitHub](https://github.com/rayan-azhari/Unbound-Heat/issues).
