# Unbound Heat Roadmap

This roadmap tracks shipped milestones and planned future enhancements. All features follow Unbound Heat's core principles: 100% local control, zero subscription fees, privacy by default, and zero external npm dependencies.

---

## Shipped in v3.3.0 (2R2C Thermal-Mass Calibration, Dual-Edition User Guide, Timed Modes & Contract Guardrails)

- **2R2C EKF Thermal-Mass Separation, Fisher Calibration & Recalibration Fix:** Wall-class envelope-to-air mass ratio (`cE >= k·cI`, `cE <= 18.0 kWh/K`), exact 2-node energy conservation (`Q_loss + (cI·ΔT_air + cE·ΔT_env)/Δt`) with span-scaled autocorrelation weighting (`nEffScale`), boundary-safe Laplace Fisher 95% CIs at the converged MAP optimum capped at `MAX_FISHER_INFO = 250`, gentle structural ratio anchors (leaving `HTC` unanchored), joint `(rIe, rEa)` scaling passes, null-safe `finiteOr()` guards, automatic self-healing of legacy locked/inverted states, and `force` passthrough in `POST /api/physics/calibrate` with immediate eMPC plan cache invalidation.
- **Dual-Edition User Manual & In-App Searchable Guide:** Single-source dual-edition manual (`public/js/user-guide.mjs`) with 8 chapters, 26 articles, Priority Ladder, Cheat Sheet, Glossary, and 100% `data-help` deep-link parity in both **Plain-English Everyday** and **Thermal Lab Deep-Dive** editions (`?` header button, Settings guide card, mode-aware `i` popups, and CI-verified byte-for-byte synced `docs/USER_GUIDE.md` & `docs/THERMAL_LAB_GUIDE.md`).
- **Timed Operating Modes, Mode-Aware 24h eMPC & API ↔ UI Contract Guardrails:** Persisted `mode.modeUntil` auto-resume (`1h`–`6h`, `Next block`, custom home-TZ expiry), `dryRun: true` cross-midnight forecasting fix, convex `maxU` pause & `noPreheat` strict-hold eMPC bounds with mode-aware timeline headlines, 6 API-to-UI field fixes, and 3-layer API ↔ UI contract guardrail (DOM ID, API route & ghost-key lint checks, `tests/api-ui-contract.test.mjs`, Check 13 in `scripts/audit-live.mjs`; `167` tests, `90.6%` lines / `73.8%` branches, `sw.js` `v43`).

## Shipped in v3.2.0 (Optimal Settings Advisor, Zero-Overshoot eMPC, EMS-ESP Curves & 4-Layer Guardrails)

- **Optimal Settings Advisor & Adaptive Quick Boost:** Unified **Optimal Settings Advisor** (`GET /api/advisor`, `POST /api/advisor/apply|snooze|reset-snooze`) combining `0 °C` design-day boiler flow sweep, comfort-gated eMPC promotion, VTT moisture floor, and Tariff Replay with stable 14-day SQLite snoozes; **Hybrid Physics-Adaptive Quick Boost** chips showing predicted °C rise and weather-adjusted ETAs.
- **Zero-Overshoot eMPC, Boiler Curves & EMS-ESP Hardening:** Barzilai-Borwein SPG with bounded `O(H)` causal-rewind 2R2C deadbeat warm-start and zero-allocation inner loop (eliminating morning overshoot while keeping Agile/Cosy heat-pump shifting), transition-envelope `tMax`, 15-min step-end alignment, load-dependent condensing & relay-TPI efficiency curves, shared BS EN 442 `deriveRadiatorRatedKwAtDt50()`, clean EMS-ESP `curburnpow` & CH-vs-DHW `heatingActive` telemetry fed into EKF/FDD, steady-state `60 s` keep-alive, and override-safe `empc_active` priority handoffs.
- **Smart-Meter Hardening, Chart Polish & 4-Layer Guardrails:** Strict per-fuel first-non-zero meter watermarking across summaries/calibration/EKF/FDD, auto-healing 3–7d Glowmarkt gap lookback & `missingMeterSlots`, thermostat-aligned FDD parity, immediate 3s startup SQLite `PRAGMA quick_check`, full Predictive Plan legend, inline Schedule Offset examples, exact integer Y-axis gridline snapping in both charts (`sw.js` `v39`), 5 static architectural lint rules, full-horizon 2R2C finite-difference adjoint + 12-scenario adversarial eMPC + Priority × Strategy × BoilerBus + sanitized EMS-ESP/Glowmarkt vendor fixture tests, read-only 12-check `npm run audit:live`, and tracked `.githooks/pre-commit` (`159` tests, `89.7%` lines / `72.2%` branches).

## Shipped in v3.1.0 (Audit Remediation, Closed-Loop Bridges & Everyday UX)

- **Security, `UHBK3` Backups & Ops:** `UHBK3` AES-256-GCM header AAD streaming backups with full `user_version = 3` + `tariff_rates` restore, HA Add-on direct-LAN lock-down (`homeassistant_api: true`), `ntfy.topicUrl` redaction, DNS-pinned local HTTP bridge client, MQTT packet/keepalive guards, `/healthz` `503` on DB corruption, `camera=(self)`, and `setpriv` non-root Docker hardening.
- **Physics & Calibration:** Upgraded 2R2C EKF to Bacher & Madsen `TiTeRia` ($G_{ia}(v_{\text{wind}})$), exact slow eigenvalue $\tau_{\text{env}}$, non-overlapping $2\times 2$ Hessian Fisher CIs, exact Ojanen (2010) Table 2 VTT with 6h dry delay, party-wall MRT (`exteriorViewFactor = 0.35`), coupled radiator $\Delta T_w$/LMTD, corner sunlit facade summation, and exact CIBSE TM59 adaptive comfort + `26 °C` bedroom cap.
- **Closed-Loop Bridges & Control Safety:** End-to-end EMS-ESP/OpenTherm `autoModulateFlow` + hardware fail-safe `selflowtemp` reset, Glow CAD 30-min SQLite accumulation, Solar PV surplus boost, Octopus GraphQL sync, Home Assistant `/api/websocket` 0s window events + `person.*` OR presence fusion, secondary-room `frost_guard` relay routing, and real EKF covariance CI ribbons.
- **Whole-App Everyday Mode, WCAG AA Contrast & QA Gates:** Calm Everyday Mode across Insights & Settings, WCAG AA terracotta contrast, always-visible Save bar, paired-room Follow-Me checkboxes, un-nested help triggers, roving keyboard navigation, `ETag`/`304` + offline snapshot hydration, two-way `sw.js`/`data-help`/secret lint checks, and `>= 80%` line + `>= 70%` branch coverage (`135` tests, `88.5%` lines / `70.3%` branches).

## Shipped in v3.0.0 (Pillars 1–8)

- **Pillar 1 — Continuous-Discrete 2R2C Grey-Box EKF-MLE (`src/ekf-2r2c.mjs`):** Exact closed-form $2\times 2$ matrix-exponential transitions tracking room air ($T_{\text{air}}$) and wall/fabric mass ($T_{\text{env}}$), Fisher 95% credible intervals on whole-home heat loss (`HTC ± CI95 W/K`), warm-start + historical SQLite replay, and Kulhavý directional forgetting preserving winter physics across summer.
- **Pillar 2 — Receding-Horizon Economic MPC (`src/empc.mjs`):** 12–24h convex optimal control solver with exact analytical adjoint backpropagation and Armijo backtracking (`< 16 ms` per 96-step solve), **Eco Saver / Balanced / Comfort First** presets, Shadow Mode counterfactual audit + 1-tap promotion, multi-zone `minChKw` TRV load batching, and automatic fail-safe reversion on EKF anomalies (`|z| >= 4.0`).
- **Pillar 3 — Direct Boiler Modulation & Telemetry Bridge (`src/boiler-bus.mjs`, `src/mqtt-client.mjs`):** Pure-JS MQTT 3.1.1 client + EMS-ESP (Worcester Bosch) & OpenTherm HTTP/MQTT adapters, Inverse-EN442 condensing flow-temp calculator, SQLite `boiler_telemetry` persistence, and automatic fail-safe reversion on disconnect.
- **Pillar 4 — Local Real-Time Meters, Solar PV & Home Assistant Bridge (`src/local-meter.mjs`, `src/ha-bridge.mjs`):** Hildebrand Glow CAD 10s local MQTT gas/electricity ingestion, Octopus Account GraphQL auto-tariff sync, Solar PV export thermal-mass dumping, Heat-Pump weekly Legionella scheduling, and Home Assistant bridge (`SUPERVISOR_TOKEN` or local LLAT) for 0-second binary window contact shutoff — all configurable in **Settings → Local Hardware & Ecosystem Bridges**.
- **Pillar 5 — Multi-Fuel Disaggregation & CUSUM Fault Diagnostics (`src/fdd.mjs`):** Splits 7-day metered gas into Space Heating, DHW, Gas Hob/Oven (via electricity co-occurrence), and Boiler Standby Trickle, plus 5 CUSUM detectors with tiered push alerts (immediate push only for acute `short_cycling` & `passing_trv`; slow `radiator_sludge`, `boiler_scale`, and `envelope_leak` in Weekly Digest).
- **Pillar 6 — Dynamic VTT Mould Growth Index & Operative Comfort (`src/hygrothermal.mjs`):** Two-stage Ojanen et al. (2010) VTT Mould Index $M(t) \in [0, 6]$ driven by latent wall temp (immune to shower spikes) + opt-in Operative Temperature $T_{\text{op}}$ cold-wall boost (`+0.5 °C` max).
- **Pillar 7 — Probabilistic Occupancy Pattern Learner (`src/occupancy-learner.mjs`):** Passive 96-slot weekday/weekend histograms with opt-in predictive arrival pre-heating (`>= 75%` confidence after `>= 14` days, 30m auto-cancel).
- **Pillar 8 — Flagship Everyday vs. Thermal Lab & Wall-Tablet Kiosk UX (`public/js/*.mjs`):** Calm **Everyday Mode** default + 1-tap **Thermal Lab** toggle, **Past 12h → Now → Next 24h Predictive Timeline**, **Whole-Home Room Grid**, **30-Day What-If Savings Coach**, **Wall-Tablet Kiosk Mode** (`?kiosk=1`, 2-column landscape `>= 900px`, overnight auto-dim), native `BarcodeDetector` **Matter QR Scanner**, and contextual `i` help guides (`111` tests, `87.8%` coverage).

## Shipped in v2.6.0

- **Control, Safety & Hardware Hardening:** Follow-Me 20m stale-sensor exclusion, overheat ceiling, and stall shedder; closed-form logarithmic RC pre-heat lead time; aggregated multi-room boiler relay; actuator dwell-time guard; UK DST 23h/25h transitions; Matter sentinel & IM Status guards; pure-JS mDNS with Overnight Sleep Lock & iOS 18 MAC rotation; 128-bit IPv6 / RFC 6890 DNS-pinned SSRF protection; cookie-only auth; streaming `UHBK2` AES-256-GCM NDJSON backups; and pinned multi-arch `node:22-slim` Docker image.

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

### 1. External Flow & Return Pipe Strap-On Probes (`DS18B20` / Shelly Plus Uni)
- For boilers without EMS/OpenTherm gateways, support external strap-on `DS18B20` flow/return pipe temperature probes (via Matter-over-Wi-Fi `0x0402` or local Shelly Plus Uni HTTP JSON-RPC) to unlock direct `ΔT = T_flow - T_return` condensing verification and radiator balancing diagnostics.

### 2. Thermal Fingerprint & Insulation / Draft Scatter Plot
- Visualise learned heat-loss rate (`°C/hr`) against indoor-outdoor temperature difference (`ΔT`) and directional wind speed as an interactive scatter plot in Thermal Lab alongside the EKF `HTC ± CI95` metric.

### 3. Private Calendar Automation (`.ics` Feed)
- Poll a private read-only iCalendar (`.ics`) URL (Google Calendar, iCloud, Fastmail, Nextcloud) to toggle **WFH Schedule** or schedule **Holiday Return** dates automatically from calendar events.

### 4. Independent Per-Room 24-Hour Schedules
- Extend multi-room support beyond global schedule + per-room `offsetC` + aggregated boiler relay / `minChKw` TRV load batching so each room can maintain a fully independent 24-hour timetable.

### 5. Outdoor-Dependent Air-Source Heat Pump (ASHP) COP Curves
- Extend `src/energy.mjs` and `src/empc.mjs` beyond constant SCOP with temperature-dependent Carnot/EN 14511 $\text{COP}(T_{\text{out}}, T_{\text{flow}})$ curves so eMPC can co-optimize afternoon warm-air COP gains alongside half-hourly Agile/Cosy electricity pricing.

### 6. Home Assistant MQTT Auto-Discovery Publisher & Matter 1.3+ DHW Cylinders
- Publish Unbound Heat's live 2R2C EKF, VTT Mould, eMPC, and FDD telemetry back to Home Assistant via MQTT Discovery, and support Matter 1.3+ Water Heater clusters for UK system/regular boiler hot-water cylinders.

---

Have an idea or want to contribute? Open an issue or pull request on [GitHub](https://github.com/rayan-azhari/Unbound-Heat/issues).
