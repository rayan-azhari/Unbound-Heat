# Architecture & API Reference

## 1. Universal Hybrid `ThermostatHub` & Local Connectivity (`v4.0.0`)

Unbound Heat decouples its hardware-agnostic SI thermal engine (`°C`, `kW`, `kWh`) from physical thermostats via **`ThermostatHub`** (`src/thermostat-hub.mjs`), multiplexing **5 driver modes** behind stable persisted integer `nodeId` bindings (requiring zero SQLite schema migrations):

1. **Home Assistant `climate.*` (`src/ha-climate-driver.mjs`):** Connects over local WebSocket + REST (`src/ha-bridge.mjs`, auto-authenticating via `SUPERVISOR_TOKEN` scoped strictly to `http://supervisor/core` in Add-on mode or a local LLAT) to any Home Assistant thermostat brand, with automatic `°F ↔ °C` boundary conversion, dual-setpoint support, paired room sensors, and 1-click discovery (`GET /api/bridges/ha/entities`).
2. **Matter-over-Thread (`src/matter-client.mjs`):** Connects over loopback `ws://127.0.0.1:5580/ws` to an optional `python-matter-server` container (`docker compose --profile matter`) talking directly over IPv6/UDP `5540` via your Thread Border Router.
3. **MQTT Climate (`src/mqtt-climate-driver.mjs`):** Zero-dependency pure-JS MQTT 3.1.1 (`src/mqtt-client.mjs`) supporting `zigbee2mqtt_trv`, `esphome_climate`, `shelly_trv`, and prototype-pollution-safe `generic_json` thermostats and standalone sensors.
4. **Hybrid Mode (`driver: "hybrid"`):** Mixes Matter, Home Assistant, and MQTT thermostats/sensors simultaneously in the same home (allocating non-Matter bindings at `nodeId >= 101`).
5. **Opt-In Demo Mode (`src/simulated-thermostat-driver.mjs`):** Runs a lightweight in-memory 2R2C room + boiler simulator flagged `demoMode: true`, paired with safe atomic reset (`POST /api/setup/exit-demo`) that clears simulated telemetry tables while preserving user schedules and location.

### Shared Override Authority & Capability Awareness
- **15s Write-Echo Tracker (`createWriteEchoTracker`):** Tracks `{ targetC, mode, ts }` per `nodeId` on every controller write across all drivers. External divergences trigger **`manual_hold`** by default, or rate-limited target re-assertion (`30s` cooldown) when a binding enables **`externalOverrideMode: "enforce"`**.
- **Capability-Aware eMPC (`src/empc.mjs`):** Adapts setpoint quantization (`0.1 / 0.5 / 1.0 °C`) and coast-down shutoff margins (`relay_tpi`, `relay_hysteresis` with configurable `deadbandC`, and `modulating`) per device.

### Multi-Room Discovery & Matter Attributes (When Matter / Hybrid Active)

On `start_listening` (and dynamically on `node_added`, `node_updated`, and `node_removed`), `MatterThermostatClient` inspects every commissioned Matter node via `detectEndpoints()` to automatically discover all thermostats and radiator valves (TRVs), regardless of endpoint numbering:

| Attribute Pattern | Cluster | Name | Notes |
| :--- | :--- | :--- | :--- |
| `<ep>/513/0` | Thermostat (`0x0201`) | `LocalTemperature` | Value in `0.01 °C` (e.g. `2105` → `21.05 °C`) |
| `<ep>/513/18` | Thermostat (`0x0201`) | `OccupiedHeatingSetpoint` | Writable in `0.01 °C` (`500`–`3000`) |
| `<ep>/513/28` | Thermostat (`0x0201`) | `SystemMode` | Writable (`0` = Off, `4` = Heat) |
| `<ep>/513/3`, `<ep>/513/4` | Thermostat (`0x0201`) | Min / Max Setpoint Limits | Read-only hardware limits |
| `<ep>/1026/0` | Temperature Measurement (`0x0402`) | `MeasuredValue` | Passive Matter room sensors for Follow-Me steering (`0.01 °C`) |
| `<ep>/1029/0` | Relative Humidity (`0x0405`) | `MeasuredValue` | Value in `0.01%` (e.g. `4965` → `49.65%`) |
| `0/40/*` | Basic Information (`0x0028`) | Device Metadata | Vendor, model, serial, software version |
| `0/47/14` | Power Source (`0x002F`) | `BatChargeLevel` | `0` = OK, `1` = Warning, `2` = Critical (battery watchdog) |

### Commissioning, Write Queue & External Override Detection
- **In-App Commissioning:** `commissionWithCode(code, { networkOnly: true })` invokes `commission_with_code` on `python-matter-server` directly over IPv6/Thread (supporting 11/21-digit pairing codes and `MT:...` QR payloads) and immediately registers the new room. `removeNode(nodeId)` cleanly unpairs a node from the local fabric and clears room overrides.
- **Connection Resilience:** Guarded socket listeners (`this.ws !== ws`), exponential reconnect backoff (`5s` to `30s`), 15s handshake/`start_listening` wedge timeout, 45s `server_info` heartbeat, Matter `0x8000` (`-32768`) sensor fault clearing, 60s steady-temperature heartbeat stepping (`lastTempReportAt`), controller write-echo freshness isolation, ghost node pruning on `start_listening`, and `lastReportAt` / `stale` (`> 60m`) tracking.
- **Serialised Write Queue:** All Matter attribute writes pass through `enqueueWrite()` and are skipped if the target is already within `0.05 °C` (or mode matches), protecting battery-powered Thread thermostats from redundant radio traffic.
- **Per-Node Override Detection:** Every controller write is recorded in a 35-second per-node echo buffer (`recentControllerWrites`). When an `attribute_updated` event arrives outside that buffer with a different value, `MatterThermostatClient` emits `external_override` for that specific `nodeId`. The automation engine activates a timed **Manual Hold** for that room so physical button presses or vendor-app changes are respected rather than overwritten.

---

## 2. Multi-Room Automation Priority Stack

`HeatingAutomationEngine.computeDecision(nodeId)` evaluates a strict, deterministic precedence order independently for **each room** every 30 seconds and on every state-change event. Non-Auto operating modes (`eco`, `off`, `holiday`) support optional persisted expiry timers (`config.mode.modeUntil`) that automatically revert `activeMode` back to `"auto"` once elapsed. Per-room temperature offsets (`offsetC`, `-5 °C` to `+5 °C`) apply to Auto Schedule and Eco targets while Home/Away, Holiday, and System Off keep the whole home synchronised:

```mermaid
flowchart TD
  A["Trigger: tick / Matter / presence / weather / UI"] --> B0{"0. Frost Guard?"}
  B0 -- Yes --> R0["Mode: HEAT · frostMinC Floor"]
  B0 -- No --> B{"1. Mode == OFF?"}
  B -- Yes --> R1["Mode: OFF"]
  B -- No --> C{"2. Open Window Active?"}
  C -- Yes --> R2["Mode: OFF (20m pause or early rebound)"]
  C -- No --> D{"3. Boost Active?"}
  D -- Yes --> R3["Mode: HEAT · Boost Target"]
  D -- No --> E{"4. Manual Hold Active?"}
  E -- Yes --> R4["Mode: Held · Held Target"]
  E -- No --> E2{"4b. Valve Anti-Seize Exercise?"}
  E2 -- Yes --> R4B["Mode: HEAT · 3m TRV Stroke (opt-in)"]
  E2 -- No --> F{"5. Mode == HOLIDAY?"}
  F -- Yes --> R5["Mode: HEAT · Holiday Temp"]
  F -- No --> G{"6. Presence == AWAY?"}
  G -- Yes --> R6["Mode: HEAT · Away Temp"]
  G -- No --> H{"7. Mode == ECO?"}
  H -- Yes --> R7["Mode: HEAT · Eco Temp"]
  H -- No --> R8["8. Schedule / Tomorrow Override\n+ Active eMPC (integrated Operative Boost &\nrelay-TPI coast-down) OR Priority Rules\n(Pre-Heat / Optimal Stop / Solar / Coast-In)\n+ Follow-Me"]
```

All evaluations execute sequentially through `evalChain` so concurrent events (e.g., startup + weather update + presence scan) never race or issue duplicate Matter writes.

### Closed-Loop Adaptive Physics Dataflow

```mermaid
flowchart LR
  MC["MatterThermostatClient\n(src/matter-client.mjs)"] -->|"readings & thermal_samples"| DB[("ThermostatDB\n(src/db.mjs)")]
  SM["SmartMeterService\n(src/smart-meter.mjs)"] -->|"PT30M gas & elec kWh"| DB
  BB["BoilerBusService\n(src/boiler-bus.mjs)"] -->|"30s boiler_telemetry &\nτ_rad=10m hydronic buffer"| DB
  DB -->|"14d readings/gas/boiler + 60d samples"| PL["Physics Learner & 2R2C EKF\n(physics-learner.mjs · ekf-2r2c.mjs)"]
  PL -->|"energy.learned + HTC + kW + 2R2C"| DB
  PL -->|"learned windSensitivity"| WX["WeatherService\n(src/weather.mjs)"]
  PL -->|"Phase-1 air coast & 3-state EKF"| AE["HeatingAutomationEngine\n(automation.mjs · empc.mjs · fdd.mjs)"]
  PL -->|"HTC, ramp, TPI, gain, DHW"| EN["EnergyCostService\n(src/energy.mjs)"]
  DB -->|"30d telemetry, meters, shadow & occ"| INS["Multi-Day Analytics & Insights\n(src/insights.mjs)"]
  WX -->|"windMult & tilted solar"| AE
  WX -->|"windMult"| EN
  EN -->|"blended CH/DHW cost & sim slots"| INS
  AE -->|"Matter writes, EMS flow & SSE"| SRV["HTTP / SSE Server\n(src/server.mjs)"]
  INS -->|"GET /api/analytics & /api/history"| SRV
```

---

## 3. SQLite Schema (`src/db.mjs`)

Stored locally at `data/thermostat.db` in **WAL mode** (`journal_mode = WAL`, `synchronous = NORMAL`) with **unlimited telemetry retention** for `readings`, `meter_readings`, and `thermal_samples` (daily passive WAL checkpoints), alongside bounded daily retention pruning for operational/cache tables (`tariff_rates > 400d`, `events > 365d`, resolved `fdd_incidents > 365d`, `boiler_telemetry > 60d`, and `mpc_shadow_runs > 30d`):

- **`config`**: Key-value JSON persistence:
  - `key = 'main'`: Full user configuration including `mode` (`activeMode`, `modeUntil`, `holidayReturnAt`, `wfhToday`/`wfhDate`, `tomorrowSchedule`/`tomorrowDate`, `manualHoldMinutes`), `rooms` names/offsets, `watchdog`, `energy` tariff & `energy.boiler` specs, `energy.learned` adaptive physics parameters & convergence diagnostics (`rampMultiplier`, `tpiBandwidthC`, `windSensitivity`, `nonHeating*KwhPerDay`, `residualGain`, `diurnalElecKw`, `accuracyPct`, `maeKwhPerSlot`, `biasPct`, `confidence`), and `notifications` channels/event toggles (merged safely on partial `PUT /api/config`).
  - `key = 'runtime'`: Active per-room timed overrides (`rooms[nodeId].boost`, `manualHold`, `openWindow`, `openWindowClearedAt`), `preArrival`, `valveExercise`, `boilerBusLastCommandedFlowC`, `snoozedAdvice` (14-day Optimal Settings Advisor snoozes with config-keyed fingerprints), and `lastDigestWeek` restored automatically across restarts or reboots.
- **`readings`**: Logged every 2 minutes per paired room: `ts`, `node_id`, `indoor_c`, `target_c`, `humidity_pct`, `mode`, `heating_inferred`, `outdoor_c`, `apparent_c`, `wind_kmh`, `wind_dir`, `solar_wm2`, `presence_home`, `reason`.
- **`events`**: Timestamped decision and system audit trail (`category`, `title`, `detail`; pruned after 365 days).
- **`thermal_samples`**: Measured clean heating/cooling/overshoot episodes (`kind`, `rate_c_per_hr`, `delta_t_c`, `wind_kmh`, `solar_wm2`, `boiler_flow_c`), queried in chronological order via `getThermalSamplesSince()` for 2-node cooldown episode grouping.
- **`heating_totals`**: Running `O(1)` per-node heating runtime totals maintained on insert and rebuilt during migrations/restores.
- **`meter_readings`**: Half-hourly UK smart meter readings (`fuel` `'gas'|'electricity'`, `ts`, `kwh`, `source`) synced from Hildebrand Bright / Glowmarkt DCC (with auto-healing 3–7 day gap/lag routine lookback) or Glow CAD local MQTT, bounded per-fuel by `resolveFuelWatermarkBounds()` (which unions persisted Bright watermarks with live `glow_cad_mqtt` timestamps and clamps stale `/first-time` dates up to `getFirstNonZeroMeterTs()`) so pre-enrolment and trailing unpublished zero slots are excluded while genuine post-enrolment idle/holiday zeros are preserved, and included in streaming NDJSON backups (`UHBK3`).
- **`ekf_state`** *(v3.0.0+, `user_version = 3`)*: Persisted per-node 2R2C EKF-MLE state (`t_air`, `t_env`, covariance `p_json` — upgraded seamlessly from `2×2` to `3×3` for online disturbance tracking, parameters `params_json`, Fisher information matrix `info_matrix_json`, `vtt_mould_index`, `vtt_updated_ts`, plus additive columns `vtt_dry_hours`, `last_innovation_c`, `last_innovation_z`, `last_obs_ts`, and `q_dist_kw` for the online internal-gain disturbance observer).
- **`mpc_shadow_runs`** *(v3.0.0+, extended query in v3.6.0)*: Counterfactual eMPC vs. Priority Rules audit trail (`ts`, `horizon_json`, `shadow_cost_p`, `actual_cost_p`, `shadow_comfort_err`, `actual_comfort_err`), queried chronologically across multi-day windows via lightweight `getMpcShadowRunsSince()` (omitting `horizon_json`) for the eMPC Savings & Comfort Scorecard.
- **`boiler_telemetry`** *(v3.0.0+, extended in v3.5.0–v3.6.0)*: Real-time EMS-ESP / OpenTherm boiler telemetry (`ts`, `flow_c`, `return_c`, `mod_pct` from `curburnpow`, `pressure_bar`, separate `dhw_active` and `heating_active`, `fault_code`, plus 8 additive columns: `sel_flow_c`, sanitized `exhaust_c`, `pump_mod_pct`, `gas_heat_kwh`, `gas_dhw_kwh`, `nrg_heat_kwh`, `nrg_dhw_kwh`, `heat_starts`; queried newest-first `ORDER BY ts DESC LIMIT ?` then reversed to chronological order with optional `untilTs` upper bound up to `60,000` rows for 14–30d coverage and preserved across JSON/`UHBK3` backups). Feeds the online `τ_rad = 10 min` hydronic emitter lag buffer into the live 3-state EKF, single-source `aggregateBoilerTelemetrySlots()` into per-slot blended Heating (CH) & Hot Water (DHW) consumption/cost accounting (`EnergyCostService`, `/api/status`, `/api/history`, `/api/analytics`, Weekly Digest), Boiler Operation Timeline & 30-Day Pressure Trend charts, Smart Meter CH/DHW disaggregation & 0h-lag `boilerLiveFallback`, 0h-lag post-DCC offline EKF/physics learning & FDD disaggregation, and hardware `heat_starts` short-cycling detection into CUSUM FDD.
- **`fdd_incidents`** *(v3.0.0)*: CUSUM fault diagnostic incident log (`id`, `kind`, `node_id`, `severity`, `score`, `first_seen_ts`, `last_seen_ts`, `resolved_ts`, `detail`).
- **`occupancy_histograms`** *(v3.0.0)*: Exponentially weighted 96-slot weekday/weekend occupancy histograms (`key`, `json`, `updated_at`).
- **`tariff_rates`** *(v3.1.0)*: Cached half-hourly dynamic tariff slots (`product`, `fuel`, `valid_from`, `valid_to`, `rate_pence`) synced from Octopus Account GraphQL / Agile / Cosy APIs and preserved in `UHBK3` backups.

> **Home Assistant Add-on Storage:** When running inside Home Assistant Supervisor, `src/server.mjs` automatically detects `/data/options.json`, loads `port`, `thermostat_driver` (`"auto"` defaults to Home Assistant `climate.*` discovery whenever `matter_ws_url` is blank), and optional `matter_ws_url` from add-on options, and stores `thermostat.db` under `/data` (overridable via `DATA_DIR`).

---

## 4. REST, SSE & Static PWA Server (`src/server.mjs`)

- Static PWA assets support both `GET` and `HEAD` requests with `Content-Length` headers and strict `path.relative` traversal containment.
- Live SSE streams (`/api/events`) send 25-second keep-alive comments, paired with client-side `AbortController` fetch timeouts, `online` / `navigator.connection` listeners, and a stale-socket watchdog in `public/app.js` so mobile PWAs recover automatically across Wi-Fi to 5G/4G handoffs.
- All mutating endpoints (`POST`, `PUT`, `DELETE`) enforce strict same-origin CSRF checks (`Sec-Fetch-Site` strictly `same-origin` or `none`, `Origin`, and `http:`/`https:` `Referer` fallback verified against `Host` and trusted proxy / Home Assistant Ingress `X-Forwarded-Host`), and malformed `Host` headers are rejected with HTTP `400`.
- Setting `UNBOUND_HEAT_TOKEN` (or Home Assistant add-on option `api_token`) enables `HttpOnly; SameSite=Strict` HMAC session-cookie login (`POST /api/auth/login`) and constant-time Bearer token auth across `/api/*` and `/metrics` (`GET /healthz` stays unauthenticated).
- Destructive node unpairing (`DELETE /api/matter/nodes/:id`) requires `X-Confirm-Unpair: true`; backups support optional AES-256-GCM passphrase encryption (`POST /api/backup`, `POST /api/backup/restore`).
- Relative asset and API paths (`./...`) support Home Assistant Ingress sub-paths natively.

| Method | Endpoint | Body / Query | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/healthz` | None | Unauthenticated liveness probe (`ok`, `uptimeSec`, `thermostatDriver`, `thermostatConnected`, `matterConnected`, `dbIntegrity` verified via `PRAGMA quick_check` 3s after boot + weekly; returns HTTP `503` on DB failure) |
| `GET` | `/metrics` | None | Prometheus text exposition metrics incl. `unbound_heat_thermostat_connected` & `unbound_heat_matter_connected` (auth-gated when `api_token` set) |
| `GET` | `/api/diagnostics` | None | Redacted support bundle (versions, `thermostatDriver`, DB stats, integrity, recent events) |
| `GET` | `/api/auth/status` | None | Returns `{ authRequired, authenticated, haIngress, lanUnprotected }` session status |
| `POST` | `/api/auth/login` | `{ token }` | Exchanges access token for an `HttpOnly` session cookie (rate-limited) |
| `POST` | `/api/auth/logout` | None | Clears the session cookie |
| `POST` | `/api/tomorrow` | `{ schedule }` | Sets or clears Tomorrow Override (`weekday`, `weekend`, `wfh`, or `null`) |
| `GET` | `/api/status` | None | Complete live state snapshot (`appVersion`, `pwaCache`, `thermostatDriver`, `thermostatConnected`, `matterConnected`, `demoMode`, `haAddonMode`, `rooms`, `thermal`, `ekf`, `hygrothermal`, `empc`, `fdd`, `optimalAdvisor`, `airHealth`, `overheatingAdvisor`, `hydraulicBalance`, `watchdog`, `energy24h`, `energy7d`, `hddPerformance`, `tariffReplay`, `smartMeter24h`, `smartMeter7d`, `electricityBand`) |
| `GET` | `/api/events` | None | Server-Sent Events stream (`text/event-stream`) |
| `GET` | `/api/bridges/ha/entities` | `?domains=climate,sensor` | Discover sanitized Home Assistant entities (`climate`, `sensor`, `number`, `binary_sensor`, `person`) for 1-click UI setup |
| `POST` | `/api/thermostat/bindings` | `{ driver?, binding?, bindings?, removeNodeId? }` | Persist thermostat driver & stable integer `nodeId` bindings (HA `climate.*`, MQTT, Hybrid, Demo) with `manual_hold` vs `enforce` override authority |
| `POST` | `/api/setup/exit-demo` | `{ nextDriver?, bindings? }` | Atomically clears simulated telemetry tables (`readings`, `thermal_samples`, `boiler_telemetry`, `ekf_state`, `mpc_shadow_runs`, `fdd_incidents`, `heating_totals`) & learned priors while preserving user schedules/location (refuses unless `thermostat.driver === "simulated"`) |
| `GET` | `/api/matter/nodes` | None | List all active thermostat nodes |
| `POST` | `/api/matter/commission` | `{ code, roomName? }` | Commission a new Matter thermostat/TRV over IPv6/Thread |
| `DELETE` | `/api/matter/nodes/:id` | None | Remove a Matter node from the local fabric (`X-Confirm-Unpair: true`) |
| `POST` | `/api/rooms/:id` | `{ name?, offsetC? }` | Rename a room or set its schedule temperature offset (`-5` to `+5 °C`) |
| `GET` | `/api/history` | `?date=YYYY-MM-DD\|range=today\|hours=6\|24\|168&nodeId=1` | Per-room telemetry points (specific calendar day, today since midnight, or rolling hours), summary, period `energy`, aligned `smartMeter` breakdown, plus downsampled `boilerTelemetry`, protocol-aware `boilerPeriodStats`, and multi-room `roomSeries` |
| `GET` | `/api/analytics` | `?days=7..30&nodeId=1` | Cached (60s, `configRevision`-aware) multi-day analytics suite: `dailyEnergy` (FDD-aligned Space/DHW/Hob + blended `boiler_live` + outdoor °C), `pressureHistory`, net-thermal `energySignature`, multi-day `empcScorecard`, 24h `diurnalElec` (electrical kW + 85% heat gain), and `occupancy` histogram |
| `POST` | `/api/smart-meter/sync` | `{ days? }` | Authenticate with Hildebrand Bright / Glowmarkt DCC, discover resources, sync half-hourly readings (auto-healing 3–7d routine lookback or explicit `days` in 7-day chunks), trim unpublished zeros, and run closed-loop recursive physics calibration |
| `POST` | `/api/physics/calibrate` | `{ force? }` | Trigger on-demand 2-node Bayesian MAP, 7-stage recursive physics calibration, and 2R2C EKF-MLE identification from stored SQLite telemetry and smart-meter history (`force: true` resets legacy Fisher lock-in and invalidates cached eMPC plans) |
| `GET` | `/api/activity` | `?limit=40` | Recent activity log entries |
| `GET` | `/api/export/readings.csv` | `?nodeId=1` (optional) | Stream complete telemetry history as RFC 4180 CSV (formula-injection neutralised) |
| `GET` / `POST` | `/api/backup` | `{ passphrase? }` (POST) | Download full JSON backup (optionally AES-256-GCM encrypted with `scryptSync` when passphrase supplied via POST) |
| `POST` | `/api/backup/restore` | Streaming `UHBK3`, gzipped/plain NDJSON, or JSON | Atomically restores full database via SQLite `ATTACH DATABASE '' AS restore_stage` staged cutover (`X-Confirm-Restore: true`) |
| `POST` | `/api/notifications/test` | `{}` | Dispatch a test alert to all enabled notification channels |
| `POST` | `/api/target` | `{ targetC, holdMinutes?, nodeId? }` | Manual target adjustment for the selected room |
| `POST` | `/api/boost` | `{ deltaC?, targetC?, minutes, nodeId? }` | Timed heating boost for the selected room |
| `POST` | `/api/resume` | `{ nodeId? }` | Clear Boost, Manual Hold, and Open Window pause |
| `POST` | `/api/mode` | `{ mode, durationMinutes?, until? }` | Switch operating mode (`auto`, `eco`, `holiday`, `off`) with optional timed auto-resume back to `auto` (`durationMinutes` `5`–`10080`, `until: "next_block"`, or ISO / home-TZ `YYYY-MM-DDTHH:MM` datetime) |
| `POST` | `/api/wfh` | `{ enabled }` | Toggle Work-From-Home schedule |
| `POST` | `/api/presence/override` | `{ forceState }` | `home`, `away`, or `null` (Auto Wi-Fi) |
| `POST` | `/api/presence/poll` | None | Trigger immediate Wi-Fi presence poll |
| `POST` | `/api/presence/scan` | None | Scan LAN (ARP and mDNS) for device assignment |
| `POST` | `/api/presence/heading-home` | `{ minutesAway?, holdMinutes?, person? }` | In-app dashboard / HA-Ingress **Heading Home** trigger (standard session/Ingress auth + same-origin CSRF; no webhook secret required) |
| `POST` | `/api/presence/arriving` | `{ minutesAway?, holdMinutes?, person? }` | External Pre-Arrival GPS geofence webhook (`X-Webhook-Secret` header or master auth) |
| `POST` | `/api/presence/geofence` | `{ action: "enter"\|"exit", person?, minutesAway? }` | Explicit arrival/departure geofence webhook (`"exit"` bypasses Overnight Sleep Lock) |
| `GET` / `POST` | `/api/simulate/flow` | `{ flowTempC, outdoorC? }` | Authoritative EN 442 radiator gross-output & condensing efficiency flow-temp simulator |
| `GET` / `POST` | `/api/simulate/what-if` | `{ deltaTargetC, flowTempC?, awaySetbackC? }` | 30-day historical What-If Replay Coach returning projected monthly £/kWh delta |
| `GET` | `/api/advisor` | None | Unified Optimal Settings Advisor (0°C design-day flow sweep, eMPC readiness, VTT moisture floor, features & tariff checks) |
| `POST` | `/api/advisor/apply` | `{ id }` | Apply an allowlisted Optimal Settings Advisor software change or boiler-dial sync |
| `POST` | `/api/advisor/snooze` | `{ id, days? }` | Persist a 14-day (auto-invalidating on config/strategy change) snooze for an advisor item |
| `POST` | `/api/advisor/reset-snooze` | `{}` | Clear all snoozed Optimal Settings Advisor items |
| `GET` | `/api/empc/plan` | `?hours=4..24&nodeId=1` | Computes mode- and override-aware 4–24h (default `24h`) 2R2C Receding-Horizon eMPC plan, `forecastMode`/`forecastModeUntil`, trajectory, and counterfactual savings |
| `POST` | `/api/empc/strategy` | `{ strategy?, empcPreset?, empcCarbonWeight? }` | Switches between `priority_rules`, `empc_shadow`, and `empc_active`, or updates preset/carbon weight |
| `GET` | `/api/fdd` | None | Runs 5 CUSUM hardware fault detectors + thermostat-aligned 7-day Space/DHW/Hob/Standby multi-fuel gas breakdown |
| `GET` | `/api/bridges/status` | None | Live status of optional MQTT, 5-protocol Boiler/Heat-Pump Bus (`ems_esp`, `opentherm`, `ebusd`, `ha_heat_source`, `generic_json` incl. wind-compensated Inverse-EN442 flow rec & live heat-pump `liveCop`), HA Energy, Generic MQTT Meter, Glow CAD, Solar PV, and HA Bridge |
| `POST` | `/api/bridges/boiler/flow` | `{ flowTempC }` | Commands modulated flow temperature setpoint over the configured boiler/heat-pump bus (30–80 °C) |
| `POST` | `/api/holiday` | `{ returnAt }` | Schedule or clear dated Holiday return pre-heating (`ISO-8601` or `null`) |
| `POST` | `/api/suggestions/apply` | `{ id }` | Apply a learned behavioural schedule suggestion |
| `POST` | `/api/suggestions/dismiss` | `{ id }` | Dismiss a learned schedule suggestion |
| `POST` | `/api/maintenance/ack-bleed` | `{}` | Reset cumulative heating-hour counter after boiler pressure / radiator check |
| `POST` | `/api/location/lookup` | `{ query }` | Resolve UK postcode (`postcodes.io`) or global city (`open-meteo`), returning coordinates, IANA timezone, and auto-suggested currency / `°C`–`°F` locale |
| `PUT` | `/api/config` | Partial config JSON | Deep-merge and persist config updates |
