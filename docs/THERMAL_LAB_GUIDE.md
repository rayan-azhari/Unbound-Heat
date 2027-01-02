# Unbound Heat — Thermal Lab Technical Guide

> Feature-by-feature physics, control-theory, estimator equations, exact trigger thresholds, and code references for engineers and enthusiasts.
> Looking for the friendly, jargon-free homeowner version? Read **[docs/USER_GUIDE.md](USER_GUIDE.md)** instead. For full mathematical derivations and REST/SQLite specs, see **[docs/THERMAL_MODEL.md](THERMAL_MODEL.md)** and **[docs/ARCHITECTURE.md](ARCHITECTURE.md)**.

## Table of Contents

- [Which Rule Wins? (Priority Order)](#which-rule-wins-priority-order)
- [1. Getting Started & The Basics](#1-getting-started-the-basics)
- [2. Everyday Control (Control Tab)](#2-everyday-control-control-tab)
- [3. Schedules & Presets (Schedule Tab)](#3-schedules-presets-schedule-tab)
- [4. Smart Planning, Comfort & Savings (Insights Tab)](#4-smart-planning-comfort-savings-insights-tab)
- [5. Smart Meters, Boiler Health & Care (Insights Tab)](#5-smart-meters-boiler-health-care-insights-tab)
- [6. Fine-Tuning Comfort & Automation (Settings Tab)](#6-fine-tuning-comfort-automation-settings-tab)
- [7. Smart Meters, Alerts & Optional Hardware (Settings Tab)](#7-smart-meters-alerts-optional-hardware-settings-tab)
- [8. Common Scenarios, Troubleshooting & Glossary](#8-common-scenarios-troubleshooting-glossary)
- [Technical Glossary & Standards](#technical-glossary-standards)

---

## Which Rule Wins? (Priority Order)

Every evaluation pass in `HeatingAutomationEngine.computeDecision()` resolves competing inputs in this strict deterministic order:

| Priority | Rule | How It Works |
| :---: | :--- | :--- |
| 1 | **Priority 0 · frost_guard Floor** | Unconditional safety wrapper (finalizeWithFrostFloor) applied after every decision branch including system_off, open_window, and empc_active. |
| 2 | **Priority 1–2 · system_off & holiday_away** | Sets desiredMode='off' (with frost guard) or holds holidayC; auto-switches to return pre-heat ahead of holidayReturnAt using learned heat-up rate. |
| 3 | **Priority 3 · open_window** | Triggered by 0s HA binary contact sensor or dual dT/dt + dew-point drop filter (ignoring hot shower steam); auto-releases early on sustained indoor rise. |
| 4 | **Priority 4 · presence_away** | Local ARP/NDP + mDNS + TCP/62078 phone tracker (OR-fused with HA person.* when bridged), guarded by Overnight Sleep Lock and pre-arrival webhook override. |
| 5 | **Priority 5–6 · manual_override & quick_boost** | Persisted in SQLite across restarts; wall-dial changes are echo-filtered from local Matter writes; Quick Boost auto-cancels on Auto-Away. |
| 6 | **Priority 7 · eco_mode** | Holds ecoC; supports timed duration (1h–6h, next block, or custom home-timezone datetime) and convex maxU/noPreheat constraints in 24h forecast. |
| 7 | **Priority 8–9 · schedule / empc_active + Modifiers** | Evaluates active timetable + Adaptive Pre-Heat, Optimal Stop, Facade Solar Trim, Grid Shift, Operative Cold-Wall Boost (+0.5°C), Coast-In, Solar PV Dump, eMPC (if promoted), and bounded Follow-Me (±3.0°C). |

---

## 1. Getting Started & The Basics

*How to find your way around, pair your thermostat, and understand which rule wins.*

### UI Architecture: Everyday vs. Thermal Lab, Kiosk Mode & Offline PWA

**Level:** `Everyday` — Zero-build vanilla ES-module PWA with body.ui-everyday / body.ui-lab class gating, landscape Kiosk mode (?kiosk=1), and stale-while-revalidate offline Service Worker.

#### Model, Control & Architecture
- UI experience state is resolved from URL query parameters (?mode=lab|everyday, ?kiosk=1|0) falling back to localStorage via public/js/kiosk.mjs.
- Kiosk mode activates a 2-column grid at viewport width >= 900px and applies .kiosk-night-dim between 23:00 and 06:00 in your configured home timezone (getHomeTz()).
- Static assets and all public/js/*.mjs modules are precached in public/sw.js with a 1500ms network timeout to avoid blank screens on Wi-Fi handoffs.

#### Exact Thresholds & Guardrails
- Kiosk 2-column breakpoint: >= 900px viewport width; overnight auto-dim window: 23:00–06:00.
- SSE live state stream caps at 32 global clients (6 per IP) with 256 KB backpressure guard.

#### Operational Guidance
- Stay in Everyday Mode for normal day-to-day living—everything you need to stay warm and save money is right there.
- Tap 'Everyday' to switch to Thermal Lab whenever you are curious about boiler efficiency, cold-wall comfort, or smart planning details.
- Use Wall-Tablet Kiosk Mode (⊞) if you mount an iPad or Android tablet on the wall—it shows a clean two-column layout and dims automatically overnight (11 PM to 6 AM).

**Source Modules:** `public/js/kiosk.mjs` · `public/sw.js` · `src/server.mjs`

### Universal ThermostatHub Onboarding, HA Auto-Discovery & Opt-In Demo Simulator

**Level:** `Everyday` — Composite ThermostatHub multiplexing Matter, Home Assistant climate.*, MQTT (Zigbee2MQTT/ESPHome/Shelly/generic JSON), Hybrid, and SimulatedThermostatDriver behind stable integer nodeIds.

#### Model, Control & Architecture
- GET /api/bridges/ha/entities discovers sanitized climate.* and sensor.* entities via SUPERVISOR_TOKEN (in HA Add-on mode) or local LLAT; POST /api/thermostat/bindings persists stable integer nodeId bindings with per-device controlStyle, setpointStepC (0.1/0.5/1.0°C), and manual_hold vs enforce override authority.
- Matter-over-Thread commissioning runs over loopback ws://127.0.0.1:5580/ws (optional via Docker --profile matter and HA Add-on thermostat_driver: 'auto') supporting 11/21-digit and MT:... QR payloads.
- Opt-in Demo Mode runs an in-memory 2R2C room simulator (src/simulated-thermostat-driver.mjs, flagged demoMode: true). POST /api/setup/exit-demo atomically wipes simulated telemetry tables (readings, thermal_samples, boiler_telemetry, ekf_state, mpc_shadow_runs, fdd_incidents, heating_totals) and resets learned priors while preserving user schedules and location.

#### Exact Thresholds & Guardrails
- Shared 15s write-echo window separates Unbound Heat writes from physical/external changes; enforce mode rate-limits re-assertions (30s cooldown) to prevent write loops.

#### Operational Guidance
- Use the 4-Step Setup Wizard right after installing Unbound Heat, or reopen it anytime from Settings → Rooms & Thermostats.
- Want to explore the app before wiring hardware? Pick 'Try Demo Mode' in Step 1—a persistent top banner lets you wipe all simulated telemetry and switch to real hardware in one tap.

**Source Modules:** `src/thermostat-hub.mjs` · `src/ha-climate-driver.mjs` · `src/mqtt-climate-driver.mjs` · `src/simulated-thermostat-driver.mjs` · `src/matter-client.mjs` · `public/js/qr-scanner.mjs`

### Deterministic Priority Stack (P0–P9) & Decision Audit Trail

**Level:** `Safety` — Deterministic priority evaluator in HeatingAutomationEngine.computeDecision() wrapped unconditionally by Priority 0 frost_guard and actuator min-on/min-off dwell guards.

#### Model, Control & Architecture
- Evaluates in strict order: P0 frost_guard floor (final wrapper) ← P1 system_off ← P2 holiday_away / return pre-heat ← P3 open_window ← P4 presence_away (unless pre-arrival active) ← P5 manual_override ← P6 quick_boost ← P7 eco_mode ← P8/P9 schedule + modifiers (Adaptive Pre-Heat, Optimal Stop, Facade Solar Trim, Grid Shift, Operative Boost, Coast-In, Solar PV Dump, eMPC active, Follow-Me).
- Each step appends a structured explainSteps record surfaced directly in the 'Why?' modal.
- Boiler protection dwell guard prevents rapid relay chatter; empc_active automatically reverts to priority_rules if EKF innovation |z| >= 4.0 or solver fails.

#### Exact Thresholds & Guardrails
- Priority 0 frost_guard floor clamps final desiredTargetC >= frostGuardC across all branches.
- Follow-Me compensation bounded to ±3.0°C with primary-room overheat guard and stall shedder.

#### Operational Guidance
- Tap 'Why?' anytime the target temperature surprises you—for example, if pre-heating started early before a cold morning, or if Auto-Away lowered the target.
- Check the priority order whenever you want to know whether a Boost or Eco mode will override your normal schedule.

**Source Modules:** `src/automation.mjs`

## 2. Everyday Control (Control Tab)

*Adjusting temperature right now, quick warm-up boosts, operating modes, and Home/Away status.*

### Rotary Dial Control, Echo Filtering & Manual Hold State Machine

**Level:** `Everyday` — 270° SVG rotary slider with 0.5°C quantization, inner dead-radius tap filter, monotonic request guard, and Matter write-echo discrimination.

#### Model, Control & Architecture
- Dial angle maps [135°, 405°] linearly to [5.0°C, 30.0°C] snapped to 0.5°C increments; taps inside the inner readout radius are ignored to prevent accidental setpoint jumps.
- createDialRequestGuard() discards stale out-of-order HTTP responses during rapid drags.
- External setpoint changes on the physical wall sensor trigger manualOverride persisted in SQLite for manualHoldMinutes without fighting the schedule.

#### Exact Thresholds & Guardrails
- Setpoint quantization: 0.5°C; valid range: 5.0°C–30.0°C; configurable manualHoldMinutes: 15–480 min.

#### Operational Guidance
- Use the dial whenever you want a slightly warmer or cooler room right now without editing your permanent timetable.
- Tap 'Resume Auto' below the dial whenever you want to cancel your manual change early and go right back to your normal schedule.

**Source Modules:** `public/js/dial.mjs` · `src/automation.mjs` · `src/matter-client.mjs`

### Hybrid Physics-Adaptive Quick Boost Presets

**Level:** `Everyday` — Physics-adaptive boost generator combining learned heatUpRateCPerHr, outdoor ΔT derating, wind infiltration factor, and cold-loop ramp lag.

#### Model, Control & Architecture
- buildAdaptiveBoostPresets() computes realistic ΔT gain for fixed-duration chips (30m, 60m) and realistic ETA + brief hold duration for target chips (+1.0°C and cozy setpoint always strictly above indoorC).
- Active boost state (targetC, expiresAt) is persisted in SQLite state table and cleared automatically on Auto-Away transition.

#### Exact Thresholds & Guardrails
- Cold-loop dead-time & outdoor-temperature scaling adjust effective rise rate; target boost ensures targetC >= roundHalf(indoorC + 0.5).

#### Operational Guidance
- Use '30 min' or '1 hour' when you just want to take the chill off the room for a short while.
- Use '+1.0°' or the target button when you want the room to definitely reach a comfortable temperature—even on a freezing windy evening when warm-up takes longer.

**Source Modules:** `public/js/status-adapter.mjs` · `src/automation.mjs`

### Operating Mode Controller, Timed Auto-Resume & Calendar Overrides

**Level:** `Everyday` — Mode state machine with home-timezone DST-safe calendar arithmetic, timed mode expiry (modeUntil), Holiday return pre-heat lead calculation, and convex forecast awareness.

#### Model, Control & Architecture
- Timed Eco/Off stores modeUntil (ISO UTC timestamp resolved from home timezone); automation reverts mode to 'auto' once now >= modeUntil.
- Holiday return computes required lead time from (dayTargetC − indoorC) / effectiveHeatRate(outdoorC, windKmh) before holidayReturnAt.
- In the 24h Predictive Plan (eMPC), active Eco/Off/Holiday windows impose convex maxU=0 pause or noPreheat strict-hold constraints so the forecast matches mode behavior accurately.

#### Exact Thresholds & Guardrails
- Quick mode durations: 0 (Forever), 60m, 120m, 180m, 360m, next schedule block, or custom datetime-local.

#### Operational Guidance
- Use Timed Eco or Timed Off (1h, 2h, 3h, 6h, 'Next block', or a custom date/time) when you are cooking, cleaning, or heading out for the afternoon and do not want to forget to turn heating back on.
- Use Holiday + Return Date whenever you travel overnight or for a week so you save maximum fuel and come home to a warm flat.
- Use Tomorrow Override the night before a bank holiday or surprise WFH day.

**Source Modules:** `src/automation.mjs` · `src/empc.mjs` · `public/js/time.mjs`

### Multi-Zone Room Selector, Telemetry Grid & Battery/Demand Badges

**Level:** `Everyday` — Pure view-model renderer (public/js/room-grid.mjs) displaying per-node Matter temperature, setpoint, piHeatingDemand bar, battery level, and active fault/window flags.

#### Model, Control & Architecture
- Each Matter node maintains independent Matter state, open-window detector history, manual override, and optional scheduleOffsetC.
- When eMPC runs in multi-zone homes with TRVs, minChKw load batching aligns small TRV calls to avoid sub-minimum boiler short-cycling.

#### Exact Thresholds & Guardrails
- Low-battery warning flagged via Matter PowerSource cluster (0x002F); stale room sensor excluded automatically from Follow-Me averaging.

#### Operational Guidance
- Use the Room Grid as a quick whole-home dashboard to spot if one room is cooler, warmer, or has a window left open.
- Tap a specific room before adjusting the dial or running a Quick Boost just for that room.

**Source Modules:** `public/js/room-grid.mjs` · `src/automation.mjs` · `src/empc.mjs`

### Everyday Summary vs. Condensing Efficiency, Comfort Score & Past 24h Cost

**Level:** `Everyday` — Everyday view-model (extractEverydaySummary) vs. Lab tiles: Nesta/Salford HHV condensing efficiency, backward 24h occupied-hour comfort stability score, and backward 24h 3-regime modulated runtime cost.

#### Model, Control & Architecture
- Boiler Efficiency uses BS EN 442 ΔT_w return-temp estimation mapped onto the gross HHV condensing curve (~84% at 70°C flow → ~91% at 58°C flow).
- Comfort Score penalises |T_air − T_target| strictly during occupied heating windows over the past 24h plus gentle penalty outside 35–65% RH; setback/away/off/holiday hours are excluded.
- Past 24h Heating integrates backward 3-regime boiler modulation (cold-start loop ramp, active warm-up, steady-state TPI maintenance) weighted by your configured gas/elec/ToU tariff (independent of Insights' forward Next 24h Forecast).

#### Exact Thresholds & Guardrails
- Condensing threshold: return water T_ret < ~54°C; healthy humidity band for comfort score: 35%–65% RH.

#### Operational Guidance
- Glance at this card once a day to check what the past 24 hours cost and confirm everything is healthy.
- Check Comfort Score if you are tweaking settings—a high score (85+) means your home stays steady and comfortable without wild swings.

**Source Modules:** `public/js/status-adapter.mjs` · `src/energy.mjs` · `src/insights.mjs`

### Open-Meteo Wind/Solar Exposure, ISO 13788 Cold-Wall Dew Point & TM59 Overheating

**Level:** `Thermal Lab` — Directional wind-infiltration multiplier, tilted-facade solar irradiance trim, Alduchov-Eskridge dew point, ISO 13788 / BRE IP 1/06 f_Rsi cold-wall estimate, and CIBSE TM59 overheating advisor.

#### Model, Control & Architecture
- Open-Meteo supplies hourly temperature, wind speed/direction, and direct/diffuse solar radiation projected onto exposed building facades.
- Dew point uses Alduchov & Eskridge (1996); cold-corner wall surface temperature blends ISO 13788 T_out + f_Rsi·(T_air − T_out) with 2R2C latent fabric lag (0.65·envAnomalyC) adapted to wallConstruction & isTopFloor.
- Ventilation advice compares indoor vs. outdoor absolute vapour pressure / dew point so it never advises opening windows when outside air is wetter.

#### Exact Thresholds & Guardrails
- Mould-favourable wall surface RH >= 80% (medium_resistant / sensitive) or >= 85% (resistant); dew margin <= 0.3°C with elevated VTT flags high condensation risk.

#### Operational Guidance
- Check Air Health on cold, damp winter mornings or after drying laundry indoors—it tells you whether opening a window will actually remove moisture (based on outside humidity too).
- Follow the Summer Overheating banner during heatwaves to cool your flat efficiently once outside air drops below indoor temperature.

**Source Modules:** `src/weather.mjs` · `src/energy.mjs` · `src/hygrothermal.mjs` · `src/insights.mjs`

### Multi-Layer Local LAN Presence, Sleep Lock & Pre-Arrival Override

**Level:** `Everyday` — Zero-cloud local presence combining pure-JS multicast mDNS, TCP/62078 iOS wake probes, ICMP ping, and kernel ARP/NDP neighbour table inspection.

#### Model, Control & Architecture
- Evaluates per-phone lastSeen timestamp against awayGraceMin; optional Home Assistant person.* entities OR-fuse with local Wi-Fi detection.
- Overnight Sleep Lock suppresses home→away transitions during the configured night window (default 23:00–07:00) unless an explicit geofence exit webhook arrives.
- Non-strict MAC binding tolerates iOS 18 rotating Private Wi-Fi addresses via IP/hostname/mDNS continuity.

#### Exact Thresholds & Guardrails
- Configurable awayGraceMin: 2–60 min; pre-arrival warm-up hold: 10–180 min.

#### Operational Guidance
- Leave Presence on 'Auto Wi-Fi' once you have added your household phones in Settings.
- Tap 'Heading Home' (visible when Away) 30–60 minutes before you get back on a cold day so the flat is already cosy when you unlock the door.
- Switch temporarily to 'Force Home' if a guest, cleaner, or pet-sitter is home while your own phones are away.

**Source Modules:** `src/presence.mjs` · `src/automation.mjs` · `src/ha-bridge.mjs`

## 3. Schedules & Presets (Schedule Tab)

*Setting your comfort temperatures, building daily timetables, and reviewing smart suggestions.*

### Core Mode Setpoint Presets & Setback Selection

**Level:** `Everyday` — Stored in config.temperatures (dayC, awayC, ecoC, holidayC); awayC and setback temperatures are evaluated against VTT cold-wall moisture safety by the Optimal Settings Advisor.

#### Model, Control & Architecture
- Advisor enforces a >= 17.5°C night setback floor when VTT Mould Index is elevated to keep cold-corner surface RH below RH_crit.
- Holiday return uses dayC (or active schedule target at arrival) as its warm-up destination.

#### Exact Thresholds & Guardrails
- Allowed ranges: Day 10–26°C, Away 8–22°C, Eco 10–24°C, Holiday 8–20°C (0.5°C increments).

#### Operational Guidance
- Set these four numbers once during initial setup, and adjust them anytime the seasons change.
- Typical comfortable UK values: Day 20–21°C, Eco 18.5–19°C, Away 15.5–16.5°C, Holiday 12–14°C.

**Source Modules:** `src/config.mjs` · `src/insights.mjs`

### Multi-Profile 24-Hour Timetables, Cross-Midnight Wrap & DST Handling

**Level:** `Everyday` — Three profile arrays (weekday, weekend, wfh) rendered via buildTimelineSegments() with automatic midnight wrap-around and DST-safe next-day lookahead.

#### Model, Control & Architecture
- Cross-midnight lookahead queries tomorrow's resolved profile (respecting tomorrowOverride and weekend/weekday rollover) so pre-heat and 24h eMPC trajectories transition smoothly across 00:00.
- All clock evaluations use Intl home-timezone arithmetic rather than naive UTC offsets.

#### Exact Thresholds & Guardrails
- Minimum 1 block per profile; 0.5°C setpoint granularity.

#### Operational Guidance
- Set Weekday for your normal work/commute routine, Weekend for relaxed mornings and daytime warmth, and WFH for days you stay in on a weekday.
- Remember: you do not need to set your morning block 45 minutes early to compensate for cold mornings—if Adaptive Pre-Heating is on, Unbound Heat automatically starts warming earlier on frosty mornings so the room hits your target right at the time you set.

**Source Modules:** `public/js/timeline.mjs` · `src/automation.mjs` · `public/js/time.mjs`

### 21-Day Manual Override Pattern Miner

**Level:** `Optional` — SQLite event-log analyser clustering manual overrides and quick boosts over a 21-day rolling window by weekday/weekend bucket and time-of-day.

#### Model, Control & Architecture
- Requires >= 3 distinct calendar days matching a consistent time window and directional temperature delta before emitting a suggestion.
- Applies strictly on explicit user confirmation via API.

#### Exact Thresholds & Guardrails
- Rolling lookback: 21 days; minimum distinct-day cluster support: >= 3 days.

#### Operational Guidance
- Tap Apply if the suggestion matches your real routine so you stop having to adjust the dial manually.
- Ignore or dismiss it if the pattern was just a one-off week (like having visitors or being ill).

**Source Modules:** `src/insights.mjs`

## 4. Smart Planning, Comfort & Savings (Insights Tab)

*Looking 24 hours ahead, cold-wall comfort, personalised savings advice, and testing cheaper settings safely.*

### Receding-Horizon Economic MPC (eMPC), Shadow Mode & Carbon Weight

**Level:** `Optional` — 12–24h convex Receding-Horizon Economic MPC solved via exact analytical adjoint backpropagation + Barzilai-Borwein Spectral Projected Gradient (SPG) with causal-rewind deadbeat warm-start.

#### Model, Control & Architecture
- Optimises burner modulation sequence u[0..N-1] over the learned 2R2C discrete state-space model [T_air, T_env] against forecasted outdoor T_out, solar gain, schedule targets, and dynamic tariffs.
- Includes load-dependent condensing & relay-TPI short-cycling efficiency curves (automatically adapting to maxFlowC when direct EMS-ESP modulation is active, plus outdoor-dependent computeHeatPumpCop(T_out, T_flow) and negative Octopus Agile plunge pricing down to −40p/kWh on non-gas homes), anti-ratchet xFreeAir transition-envelope tMax, Follow-Me + boilerBus demand coupling, and convex maxU=0 pause / noPreheat strict-hold mode constraints.
- Propagates EKF state covariance forward to render the 95% forecast confidence ribbon; Shadow Mode logs counterfactual savings to mpc_shadow_runs.

#### Key Equations
```text
min_u  Σ_k [ fuelCost(u_k, T_out, tariff_k) + w_comfort · hinge(T_target,k − T_air,k − tol)² + w_smooth · (u_k − u_{k-1})² ]
Preset comfort dip tolerances: Eco Saver = 0.6°C · Balanced = 0.2°C · Comfort First = 0.0°C
```

#### Exact Thresholds & Guardrails
- Automatic fail-safe reversion to priority_rules if EKF innovation |z| >= 4.0 (including post-restart live zPrior checks) or solver fails.
- Gas boilers force gco2 = 0 so electricity grid carbonWeight never causes pointless gas pre-heating.
- Multi-zone TRV mode batches small zone loads toward boiler minChKw to prevent short-cycling.

#### Operational Guidance
- Start in Shadow Mode for a few days so you can watch the predicted curve and see if the savings look worthwhile.
- Promote to Active Smart Plan (Balanced is ideal for most homes) once you are happy with its forecasts.
- Carbon Weight only matters if you have a heat pump or electric heating—it shifts heating into greener UK electricity periods. If you have a gas boiler, Carbon Weight is safely ignored so you never waste gas.

**Source Modules:** `src/empc.mjs` · `src/ekf-2r2c.mjs` · `src/automation.mjs` · `public/js/predictive-timeline.mjs`

### 2R2C Thermal Twin (EKF-MLE), Operative T_op Comfort Boost & VTT Mould Index

**Level:** `Thermal Lab` — Continuous-discrete 2R2C TiTeRia EKF-MLE with two-layer dynamic internal gains (learned SMETS2 electricity/occupancy diurnal schedule + online-only 3-state augmented disturbance observer [T_air, T_env, qDistKw], τ_d = 2.5h), wall-class cE >= k·cI mass ratio & rIe/rTotal resistance-split bounds, telescoping 2-node storage balance, unconstrained Laplace Fisher 95% CI capped at 250, and Kulhavý directional forgetting — driving dynamic cold-corner Ojanen (2010) VTT Mould Index and eMPC-integrated Operative Temperature T_op compensation.

#### Model, Control & Architecture
- Online EKF tracks augmented state [T_air, T_env, qDistKw] with exact block-triangular 3×3 matrix exponential (discretize3State2R2C, Ornstein-Uhlenbeck decay τ_d = 2.5h, 0.25× process-noise damping during unmetered relay-TPI heating / 0.50× on relay-TPI boiler bus, frozen Kalman gain during open_window) layered on top of scheduled internal gain Q_sched(t) (learned 24h median SMETS2 electricity × 0.85 on gas_boiler homes only + presence/sleep metabolic gains, or diurnal occupancy fallback on heat-pump/electric homes). When a direct boiler bus is connected, live & offline burner power passes through an exact energy-conserving 1st-order hydronic radiator-lag buffer (stepHydronicEmitterKw, τ_rad = 10 min) so 230V TPI firing bursts never spike innovations. Offline 14-day identifyEkf2R2C() strictly uses 2-state NLL (enableDisturbance: false) with Q_sched(t) plus 0h-lag post-DCC pure-CH / DHW-cleaned boiler_telemetry slots so qDistKw never masks HTC, cE, aSol, or kWind.
- Enforces physical envelope-to-air mass separation (cE >= k·cI with k = 2.2 uninsulated concrete, 2.0 solid brick, 1.8 insulated; widened large-home PARAM_BOUNDS up to 500 m² / 2000 W/K with cE ∈ [0.6, 30.0] kWh/K) and wall-class resistance-split bounds rIe/(rIe+rEa) (preserving rTotal so HTC stays 100% unconstrained), plus overlap-weighted Bayesian updates (dataWeight = freshFraction, skipping < 1.5% static reruns for 0.00% drift) and fixed physical anchors on ln(rIe/rEa), ln(cE/cI), ln(aSol), and ln(kWind). Evaluates unconstrained box-only Laplace Fisher / cross-Hessian 95% CIs at the converged MAP optimum (capped at MAX_FISHER_INFO = 250), persists innovation telemetry and q_dist_kw, and auto-heals legacy locked/inverted/drifted states on Recalibrate (force: true).
- Operative Temperature blends room air with room MRT assuming 65% adiabatic interior surfaces at T_air and 35% exposed exterior interior wall/ceiling surface T_wall,planar (anchored to planar ISO 6946 f_Rsi,planar plus 0.75 × dynamic EKF wall-lag anomaly, with steady-state anomaly identically 0°C at rEa/(rIe+rEa)). Under eMPC, Operative Cold-Wall Boost is integrated directly into daytime schedule horizon targets (>= 18.0°C) instead of post-solve addition, while u0 <= 0.04 floors idle coast targets to curAir − 0.6°C on relay_tpi (0.5°C modulating) so TPI boilers stop cleanly.
- VTT Mould Index M(t) ∈ [0, 6] integrates Ojanen et al. (2010) / ASHRAE 160 Table 6-2 two-stage growth ODE at full IEEE-754 precision on the conservative 3D cold-corner surface T_surf (f_Rsi = 0.62–0.78) with a 6.0-hour persisted dry-period delay (vtt_dry_hours) before decay.

#### Key Equations
```text
Q_int(t) = Q_sched(t) + q_dist(t),   dq_dist/dt = −q_dist / τ_d + w_d   (τ_d = 2.5 h; eMPC horizon uses q_dist(0)·e^(−t_k/τ_d))
MRT = 0.65 · T_air + 0.35 · T_wall,planar   (T_wall,planar = T_out + f_Rsi,planar·(T_air − T_out) + 0.75·(T_env − T_env,steady))
T_op = 0.5 · T_air + 0.5 · MRT   ⇒   radiantChillC = max(0, T_air − T_op) = 0.175 · (T_air − T_wall,planar)
T_surf,corner = clamp(T_out + f_Rsi·(T_air − T_out) + 0.65·(T_env − T_env,steady), min, max)   where T_env,steady uses rEa/(rIe+rEa)
```

#### Exact Thresholds & Guardrails
- Physical bounds: cE >= 2.2·cI & rIe/rTotal ∈ [0.16, 0.33] (uninsulated_concrete), 2.0·cI & [0.16, 0.36] (solid_brick), 1.8·cI & [0.15, 0.40] (insulated); MAX_FISHER_INFO = 250; static batch skip < 1.5% fresh span; summer directional forgetting freezes resistances & wind when active heating slots < 4.
- Operative boost triggers at radiantChillC >= 0.45°C (T_air − T_wall,planar >= 2.57°C), quantized via roundHalf() and capped at operativeBoostMaxC (default +0.5°C); active on schedule >= 18.0°C and integrated directly into eMPC daytime horizon targets.
- VTT risk levels: safe (< 0.20), watch (>= 0.20), elevated (>= 0.80), high (>= 2.00 or dewMargin <= 0.3°C with M >= 0.50); dry delay = 6.0 hours.

#### Operational Guidance
- Turn ON 'Operative Cold-Wall Comfort Boost' if your home has solid brick/uninsulated walls, north-facing rooms, or ever feels chilly during cold snaps even when the thermostat hits its target.
- Leave it OFF if you are already completely comfortable and want every possible penny of gas savings.
- Check the Mould Index periodically in winter: 0.00–0.19 is Safe, 0.20–0.79 is Watch, 0.80+ means it is time to air out the flat or keep night setback slightly warmer.

**Source Modules:** `src/ekf-2r2c.mjs` · `src/hygrothermal.mjs` · `src/automation.mjs`

### 96-Slot Exponentially Weighted Occupancy Histograms & Arrival Pre-Heat

**Level:** `Optional` — Passive 96-slot (15-minute) exponentially weighted weekday/weekend occupancy histograms persisted in occupancy_histograms table.

#### Model, Control & Architecture
- Updates slot occupancy probability via exponential moving average separating weekday vs. weekend routines.
- When enabled and currently Away, triggers arrival pre-heat ahead of upcoming slots crossing probability threshold.

#### Exact Thresholds & Guardrails
- Activation gate: >= 14 observed days AND slot occupancy probability >= 0.75 (75%); auto-cancels if no arrival within 30 minutes of predicted slot.

#### Operational Guidance
- Turn this ON if you have a fairly regular commute or daily routine and want to walk into a warm home without setting up phone GPS shortcuts.
- Leave it OFF if your schedule is completely unpredictable from day to day (or if you prefer using the 'Heading Home' button or a Geofence shortcut).

**Source Modules:** `src/occupancy-learner.mjs` · `src/automation.mjs`

### Unified Multi-Factor Cost & Comfort Optimisation Ranker

**Level:** `Everyday` — Unified decision advisor combining 2R2C HTC, BS EN 442 0°C design-morning radiator adequacy check, eMPC shadow savings, VTT moisture floor, and Tariff Replay.

#### Model, Control & Architecture
- Checks condensing flow temp feasibility against peak 0°C outdoor heat loss before recommending a lower boiler dial.
- Computes non-volatile config/strategy-keyed snooze fingerprints persisted in SQLite for 14 days so fluctuating daily £ estimates never re-spam dismissed cards.

#### Exact Thresholds & Guardrails
- Design-day adequacy check: 0°C outdoor; VTT setback floor: >= 17.5°C when mould risk elevated; snooze TTL: 14 days.

#### Operational Guidance
- Check this card every couple of weeks during heating season, or after your first 1–2 weeks of running Unbound Heat once it has learned your home.
- Software suggestions (like turning on Optimal Stop or promoting Balanced Smart Planning) can be applied in 1 tap.
- Physical suggestions (like lowering your boiler's radiator dial from 65°C to 55°C) tell you to turn the physical dial on your boiler first and then tap to keep Unbound Heat in sync.

**Source Modules:** `src/insights.mjs` · `src/energy.mjs`

### 30-Day Historical Telemetry Counterfactual Replay Simulator

**Level:** `Everyday` — Counterfactual replay engine (computeWhatIfReplay) integrating up to 30 days of stored SQLite indoor/outdoor telemetry with learned HTC and condensing efficiency curves.

#### Model, Control & Architecture
- Re-evaluates hourly heat loss Q = HTC · max(0, T_sim − T_out) across recorded weather and scales energy input by condensing gross efficiency η(T_flow,sim) vs. η(T_flow,cur) for gas boilers or outdoor-dependent computeHeatPumpCop(T_out, T_flow) for heat pumps (properly preserving off-mode intervals).
- Strictly side-effect-free POST /api/simulate/what-if endpoint.

#### Exact Thresholds & Guardrails
- Slider bounds: Schedule offset −2.0 to +1.0°C (0.5°C step), Flow Temp 40–75°C (1°C step), Away Setback 12–19°C (0.5°C step).

#### Operational Guidance
- Play with the sliders whenever you wonder 'Is turning the schedule down by 0.5°C actually worth it?' or 'How much does lowering my boiler dial to 55°C save per month?'.

**Source Modules:** `src/insights.mjs` · `src/server.mjs`

### Dual-Axis Telemetry Chart, Outage Gap Splitting & 3-Regime Cost Breakdown

**Level:** `Everyday` — Canvas dual-axis renderer (public/js/chart.mjs) with 100k-point safe bounds, outage-gap splitting, binary hover search, and per-slot Boiler-Bus / 3-Regime HHV heating & hot-water cost accounting.

#### Model, Control & Architecture
- splitContiguousSegments() breaks polylines across telemetry outages rather than interpolating across missing intervals.
- EnergyCostService.computeEnergySummary() blends measured boiler_telemetry CH & DHW Gross (HHV) kWh on covered 30-min slots (20m threshold on past slots, 60% elapsed on the in-progress slot) with 3-regime simulated CH on uncovered slots, priced per-slot against the active tariff.
- Compares Space Heating against an 84% HHV 70°C baseline (Condensing Saved, using live measured boiler condensing efficiency when available) plus physics-grounded Away/Window avoided kWh (Total Saved).

#### Exact Thresholds & Guardrails
- Supports Fixed p/kWh, Octopus Tracker (Gas), Octopus Agile (Elec), Octopus Cosy (Heat Pump), and Static 3-Band ToU tariffs; consumptionSource transitions smoothly from 'estimated' -> 'hybrid' -> 'boiler_bus' (>= 90% coverage).

#### Operational Guidance
- Check the chart to see how quickly your flat warmed up this morning, how slowly it cooled overnight, or whether a sunny afternoon boosted indoor temperature for free.
- Tap 'Export All Telemetry (CSV)' anytime if you want to open your raw history in Excel or Google Sheets.

**Source Modules:** `public/js/chart.mjs` · `src/energy.mjs` · `src/boiler-bus.mjs`

## 5. Smart Meters, Boiler Health & Care (Insights Tab)

*Seeing real UK smart-meter usage, separating heating from hot water & cooking, and keeping your boiler healthy.*

### Half-Hourly SMETS2/SMETS1 DCC Sync, Slot Reconciliation & ToU Electricity

**Level:** `Optional` — Glowmarkt Bright DCC API integration with single-source filterPublishedMeterRows(), boiler-bus CH/DHW disaggregation & 0h-lag fallback, 3–7d gap auto-healing, slot-aligned reconciliation, and ToU/Agile/Cosy pricing.

#### Model, Control & Architecture
- Every backend consumer of meter_readings routes through filterPublishedMeterRows() to exclude unpublished/zero-lag trailing DCC slots.
- disaggregateGasUsage() uses direct boiler_telemetry CH/DHW ratios on covered slots (matching the FDD disaggregator), while getMeteredSummary() attaches a 0h-lag boilerLiveFallback summary whenever DCC is delayed; Metered vs Estimated reconciliation stays anchored to the thermal simulator so model drift remains visible.
- Metered Heat Loss (W/K) computes raw all-weather delivered space-heating energy divided by degree-hours; Adaptive Physics strips wind infiltration and DHW/hob bursts to estimate calm HTC.
- Tariff Replay compares your actual half-hourly consumption across alternative tariffs.

#### Exact Thresholds & Guardrails
- Typical UK DCC publish lag: 30–60 minutes; automatic gap-healing lookback: 3–7 days.

#### Operational Guidance
- Connect your smart meter if you live in the UK with a SMETS2 (or compatible SMETS1) meter—it unlocks exact real-world cost tracking, boiler gas breakdown, and automatic accuracy calibration.
- Tap 'Sync Now' anytime you want to pull the freshest half-hourly readings immediately.

**Source Modules:** `src/smart-meter.mjs` · `src/insights.mjs`

### 7-Day Gas Disaggregation (Space/DHW/Hob/Standby) & 5 CUSUM Fault Detectors

**Level:** `Everyday` — 7-day thermostat-aligned gas disaggregator + 5 statistical CUSUM fault detectors (short-cycling, passing/stuck-open TRV, radiator sludge/airlock, efficiency scale drift, envelope draught leak).

#### Model, Control & Architecture
- Disaggregation aligns half-hourly metered gas intervals with multi-room thermostat heating duty, electricity co-occurrence (detecting hob/oven + extractor/kettle cooking spikes), and baseline standby consumption; overrides cleanly with single-source aggregateBoilerTelemetrySlots() (flow-dependent modulation integration cross-checked against 0.01 kWh nrg_heat_kwh/nrg_dhw_kwh counters) when a boiler bus is connected.
- Acute hardware faults (short-cycling — directly counted via hardware heat_starts / 30s boiler_telemetry when connected — and boiler-bus-gated passing valve with 5-minute post-setback thermal-inertia grace) emit immediate push alerts with cooldown deduplication; slow drift detectors (including 2-node settled >= 120m post-shutoff directional-wind-normalized nightly envelope_leak CUSUM over 60-day history) log to fdd_incidents and roll into the Weekly Digest.

#### Exact Thresholds & Guardrails
- Disaggregation window: rolling 7 days; envelope_leak lookback: 60 days (>= 120m post-shutoff settled nighttime episodes); resolved fdd_incidents pruned after 365 days.

#### Operational Guidance
- Glance at the green 'Healthy' badge for peace of mind—you only need to take action if a warning appears.
- Use the 7-day Gas Breakdown to understand how much of your gas bill is actually keeping your home warm versus taking hot showers or cooking.

**Source Modules:** `src/fdd.mjs` · `src/boiler-bus.mjs`

### Adaptive 2-Node Thermal Physics Engine & BS EN 442 Flow Temp Simulator

**Level:** `Thermal Lab` — 2-node cooldown 8-iteration MAD-Huber IRLS MAP wind regression + 7-stage orthogonal recursive calibrator (watermark-gated, prequential out-of-sample scoring) + BS EN 442 LMTD/ΔT_w radiator simulator.

#### Model, Control & Architecture
- Cooldown regression strips directional wind infiltration and internal gains to isolate calm HTC and thermal capacitance without drifting on static data (event-driven watermark gate); when a direct boiler bus is connected, aggregateBoilerTelemetrySlots() bridges lagged DCC hours with 0h-lag pure-CH slots and cleans overlapping DCC DHW/hob bursts while keeping Stage 6 non-heating baselines strictly on whole-flat SMETS2 DCC.
- simulateFlowTemperature() derives radiatorRatedKwAtDt50 via deriveRadiatorRatedKwAtDt50(), solves coupled radiator ΔT_w / LMTD output Φ = Φ_50 · (ΔT_w / 50)^1.3 via 24-step monotone bisection with Second-Law T_ret <= T_flow guard, evaluates the smooth Nesta/Salford HHV condensing curve, and flags underpowered radiators at cold design conditions.

#### Key Equations
```text
Φ(T_flow) = Φ_50 · (ΔT_w / 50)^1.3   (BS EN 442 standard radiator exponent n = 1.3)
Condensing zone: T_ret < 54°C  (η_HHV rises from ~84% at 70°C flow to ~91% at 58°C flow)
```

#### Exact Thresholds & Guardrails
- Simulator range: 40°C–75°C; hydraulic balance advisor also monitors radiator return performance.
- POST /api/physics/calibrate with { force: true } refreshes both the 7-stage recursive calibrator and the 2R2C EKF-MLE twin (resetting legacy Fisher lock-in) and immediately invalidates the cached 24h eMPC plan.

#### Operational Guidance
- You do not need to touch 'Recalibrate' normally—Unbound Heat updates automatically whenever new cooldowns or smart-meter readings arrive. Tap Recalibrate if you just connected a smart meter or changed your boiler dial and want a fresh pass immediately.
- Use the Boiler Flow Temp Simulator before physically adjusting the radiator temperature dial on your boiler so you can pick the lowest efficient setting that still warms your flat comfortably.

**Source Modules:** `src/physics-learner.mjs` · `src/energy.mjs` · `src/insights.mjs`

### Grid Carbon (UK NESO / HA Carbon Sensor), Maintenance Trackers & SQLite Audit Log

**Level:** `Everyday` — Dual-provider Grid Carbon service (GB NESO API + local HA gCO₂/kWh entity via HomeAssistantBridge), cumulative heating-hour maintenance tracker, and SQLite events audit trail.

#### Model, Control & Architecture
- Grid shifting in src/grid.mjs enforces heatingSource !== 'gas_boiler' guard so carbon shifting never burns extra flat-rate gas, and routes gridOpt.provider ('auto' | 'uk_neso' | 'ha_carbon_sensor') cleanly.
- Maintenance tracker integrates active heating runtime from heating_totals against maintenance.bleedCheckHours and compares today against maintenance.lastServiceDate + 365d.

#### Exact Thresholds & Guardrails
- Default radiator/pressure check interval: 500 heating hours (configurable 100–2000h); annual service reminder: 365 days.

#### Operational Guidance
- Enter your last service date in Settings → Boiler Specs, Tariff & Watchdog so you get a gentle reminder when your yearly service is coming up.
- When your runtime reaches your radiator-check milestone (default 500 hours), check system pressure (~1–1.5 bar cold) and bleed any cold radiator tops, then tap 'Mark Boiler Pressure & Radiators Checked'.
- Scroll the Decision & Activity Log whenever you want to review what happened earlier today or last night.

**Source Modules:** `src/grid.mjs` · `src/db.mjs` · `src/automation.mjs`

## 6. Fine-Tuning Comfort & Automation (Settings Tab)

*Configuring rooms, phones, location, open-window detection, home insulation, and tariffs.*

### ThermostatHub Drivers, Integer Bindings, Override Authority, Master Relay & Follow-Me

**Level:** `Everyday` — Composite ThermostatHub binding registry (POST /api/thermostat/bindings) with stable integer nodeIds, per-device controlStyle/deadbandC/setpointStepC (0.1/0.5/1.0°C), manual_hold vs enforce echo handling, aggregated relay orchestration, and bounded Follow-Me steering.

#### Model, Control & Architecture
- Persists external HA/MQTT bindings in config.thermostat.bindings[] with auto-allocated integer nodeIds (101+ for non-Matter bindings in hybrid mode) so SQLite tables and /api/*?nodeId=N require zero schema migrations.
- Aggregated relay mode fires the primary boiler node when any secondary TRV reports active heating demand; eMPC adapts quantization stepC and coast-down margins to each device's reported controlStyle.
- Follow-Me (_applyFollowMeBounded) shifts the primary setpoint by bounded ±3.0°C to satisfy active day/night sensors while excluding stale/open-window sensors, applying a primary overheat ceiling, and engaging a stall shedder if the followed room stops rising.

#### Exact Thresholds & Guardrails
- Follow-Me compensation cap: ±3.0°C; write-echo window: 15s; enforce cooldown: 30s; frost floor unconditionally preserved.

#### Operational Guidance
- Single-room home with one thermostat? Leave Schedule Offset at 0, Master Boiler Relay on 'Independent', and Sensor Steering on 'Primary thermostat only'.
- Mixing e.g. a Matter main thermostat with Zigbee2MQTT or Home Assistant bedroom sensors? Set Active Driver to 'Hybrid' and add your external bindings.

**Source Modules:** `src/thermostat-hub.mjs` · `src/ha-climate-driver.mjs` · `src/mqtt-climate-driver.mjs` · `src/automation.mjs` · `src/matter-client.mjs`

### LAN Phone Discovery, Overnight Sleep Lock, iOS 18 MAC Handling & Webhook Auth

**Level:** `Everyday` — Multi-layer LAN presence configuration with sleep-lock guard window, rotating-MAC tolerance, dashboard POST /api/presence/heading-home, and external POST /api/presence/arriving & /api/presence/geofence webhooks.

#### Model, Control & Architecture
- Discovery scans ARP/NDP neighbour tables and mDNS; runtime polling layers multicast mDNS, TCP/62078 wake probes, ping, and neighbour tables.
- In-app 'Heading Home' triggers POST /api/presence/heading-home using normal dashboard/HA-Ingress session auth and strict same-origin CSRF checks, while external Shortcuts/geofence calls to POST /api/presence/arriving and /api/presence/geofence require X-Webhook-Secret header (never query-string ?secret=) verified with constant-time comparison.

#### Exact Thresholds & Guardrails
- awayGraceMin: 2–60 min; arrivalHoldMin: 10–180 min.

#### Operational Guidance
- Turn ON Auto-Away and Overnight Sleep Lock, add everyone's primary phone, and leave Strict MAC Binding OFF.
- Only set up Geofence Webhooks if you want automatic commute warm-up when leaving work (otherwise the 'Heading Home' button in the app works with zero setup).

**Source Modules:** `src/presence.mjs` · `src/server.mjs`

### Worldwide Geocoding, Locale/Units Boundary, Dual dT + Dew-Point Draught Filter & Manual Hold

**Level:** `Everyday` — Open-Meteo worldwide geocoding (POST /api/location/lookup with locale auto-suggestion), UI/prose-only currency & °C/°F formatting (src/units.mjs & public/js/units.mjs), plus per-room open-window detector.

#### Model, Control & Architecture
- All SQLite tables, 2R2C EKF, eMPC, FDD, and energy accounting remain strictly SI (°C, kW, kWh, minor currency units); currency and °C/°F conversions occur exclusively at the I/O and UI boundaries.
- Open Window rejects brief hot-shower humidity/temperature transients by requiring cold-air signature rather than steam dissipation, and auto-releases early on sustained indoor temperature recovery.

#### Exact Thresholds & Guardrails
- Drop threshold: 0.2–3.0°C; lookback: 2–30 min; pause duration: 5–120 min; manual hold: 15–480 min.

#### Operational Guidance
- Always set your Location & Units during initial setup—weather, sunrise/sunset solar models, and cost labels depend on them.
- Keep Open Window Detection ON; adjust Drop Threshold slightly higher (e.g., 0.8°C) only if you ever get false pauses, or lower (e.g., 0.5°C) for faster reaction.
- Set Manual Hold to whatever feels natural—most people like 60 to 180 minutes (1 to 3 hours).

**Source Modules:** `src/units.mjs` · `public/js/units.mjs` · `src/weather.mjs` · `src/automation.mjs` · `src/energy.mjs`

### Building Fabric Priors (HTC, C_th, f_Rsi) & Control Optimisations

**Level:** `Everyday` — Sets Bayesian thermal priors (HTC, thermal capacitance C_th, wall f_Rsi for ISO 13788) and gates deterministic schedule modifiers in HeatingAutomationEngine.

#### Model, Control & Architecture
- Wall construction ('insulated' | 'solid_brick' | 'uninsulated_concrete') + isTopFloor select f_RsiMidFloor vs. f_RsiTopFloor for dynamic cold-corner surface temperature.
- Coast-In monitors OLS rise slope (rateCPerHr >= 0.8°C/h, netRise >= 0.15°C) within learned overshoot margin, stepping target down 0.5°C with a 12-min latch and 15-min release cooldown.
- Optimal Stop computes coast lead time before downward schedule transitions using learned coolDownRateCPerHr.

#### Exact Thresholds & Guardrails
- Floor area: 15–500 m²; Boiler flow: 30–80°C; Max pre-heat: 15–240 min; Solar trim: 0.0–3.0°C.

#### Operational Guidance
- Fill in your home details accurately once—especially Floor Area, Wall Construction, Top Floor, and Boiler Flow Temp (match the central-heating number shown on your boiler's front display).
- Most homes do best with Adaptive Pre-Heat, Facade Solar, Anti-Overshoot Coast-In, and Optimal Stop all turned ON.
- Leave Grid Shifting OFF if you have a gas boiler (the app safely ignores it for gas anyway).

**Source Modules:** `src/config.mjs` · `src/automation.mjs` · `src/energy.mjs` · `src/hygrothermal.mjs`

### Heating Source Presets, Global Dynamic Tariff Engine (HA/ToU/Octopus), Carbon & Watchdogs

**Level:** `Everyday` — Configures heatingSource ('gas_boiler'|'heat_pump'|'electric_direct'), neutral/brand BOILER_PRESETS, controlType, global tariff engine (fixed, ha_tariff_sensor, tou_static, octopus_*), gridOpt.provider ('auto'|'uk_neso'|'ha_carbon_sensor'), and watchdogs.

#### Model, Control & Architecture
- ha_tariff_sensor mode parses live state and forecast arrays (raw_today, raw_tomorrow, prices, data) from Nord Pool, ENTSO-E, Tibber, and Amber Electric HA integrations directly into SQLite tariff_rates and eMPC's 24h price vector.
- Boiler Fault Watchdog tracks sustained heating demand without positive indoor dT over faultWatchdogMin; Offline Watchdog alerts after offlineAlertMin without thermostat telemetry.
- Valve Exercise commands a 3-minute full stroke on idle TRVs after 30 days of zero summer firing.

#### Exact Thresholds & Guardrails
- Fault watchdog: 10–240 min; Offline alert: 5–240 min; Radiator check: 100–2000h; Valve exercise trigger: 30d idle → 3m stroke.

#### Operational Guidance
- Enter your current gas/electricity tariff from your energy bill (or map your HA price sensor) so every cost and savings figure reflects your real local prices.
- Keep Boiler Fault & Offline Watchdog ON—it is one of the best peace-of-mind features in winter.
- Turn ON Summer TRV Valve Exercise if you have smart radiator valves (TRVs).

**Source Modules:** `src/config.mjs` · `src/energy.mjs` · `src/grid.mjs` · `src/automation.mjs`

## 7. Smart Meters, Alerts & Optional Hardware (Settings Tab)

*Connecting UK smart meters, phone alerts, optional enthusiast bridges, and encrypted backups.*

### Glowmarkt DCC Smart Meter Setup & Boiler Output Auto-Calibration

**Level:** `Optional` — Glowmarkt DCC REST integration with automatic virtual-entity resource discovery, redacted secret storage, and closed-loop 7-stage kW calibration.

#### Model, Control & Architecture
- Authenticates directly from your local host to Glowmarkt DCC API, stores token/credentials locally with redactConfigSecrets() masking in GET /api/status, and preserves existing secrets on blank UI saves.
- Auto-calibration feeds slot-aligned metered gas intervals into src/physics-learner.mjs.

#### Exact Thresholds & Guardrails
- Half-hourly interval granularity; credentials never logged or exposed in redacted backups.

#### Operational Guidance
- Great for any UK home with a working SMETS2 (or DCC-enrolled SMETS1) smart meter.
- First download the free 'Bright' app by Hildebrand on your phone, verify your meters there, and then enter the same Bright email and password here.

**Source Modules:** `src/smart-meter.mjs` · `src/config.mjs` · `src/physics-learner.mjs`

### Zero-Dependency Push Dispatcher (ntfy / Telegram / Discord) & SSRF Protection

**Level:** `Optional` — Zero-dependency outbound push dispatcher with 128-bit IPv6 / RFC 6890 DNS-pinned SSRF protection, exponential failure backoff, and SQLite-persisted cooldown deduplication.

#### Model, Control & Architecture
- Resolves target hostnames before connection and blocks loopback, RFC 1918, link-local, CGNAT, and IPv6 ULA/mapped-IPv4 private ranges to prevent SSRF.
- All URLs and tokens are redacted in API responses and clearable via explicit clear flags.

#### Exact Thresholds & Guardrails
- Persisted per-event-type cooldowns prevent alert storms across restarts.

#### Operational Guidance
- Recommended for everyone: enable at least Boiler fault, Frost guard, Offline/Battery, Maintenance, and Weekly digest so you only hear from the app when it genuinely matters.
- Leave Home/Away and Open window unchecked if you prefer fewer everyday pings.

**Source Modules:** `src/notifications.mjs` · `src/config.mjs`

### Local Bridges: MQTT 3.1.1, 5-Protocol Boiler/HP Bus, HA Energy, Generic MQTT Meter, Glow CAD, Octopus, Solar PV & HA

**Level:** `Advanced Hardware` — Zero-dependency local bridge suite: pure-JS MQTT 3.1.1, unified 5-protocol Boiler/HP Bus (ems_esp, opentherm, ebusd, ha_heat_source, generic_json), ha_energy & generic_mqtt_meter 30m SQLite meters, Glow CAD 10s parser, Octopus GraphQL sync, Solar PV mass-dump, and HA WebSocket bridge.

#### Model, Control & Architecture
- Boiler Bus (src/boiler-bus.mjs) normalizes flowTempC, returnTempC (or EN 442 ΔT estimate), modulation %, liveCop (thermalKw / elecKw for heat pumps), heatingActive vs dhwActive, pressure, flue temp, and energy/heat_starts counters across all 5 protocols into the τ_rad=10m hydronic-lagged live EKF, 0h-lag offline EKF & physics calibration, FDD disaggregation & hardware short-cycling detection, and Live Telemetry cards. Supports opt-in absolute flow-temp control (autoModulateFlow: false by default) via EMS-ESP, OpenTherm, eBUSd FlowTempDesired, HA number.set_value/climate.set_temperature, or Generic JSON template, with shared stale fail-safe reversion and 15–30s startup grace.
- Local Meter adapters (src/local-meter.mjs) ingest Glow CAD 10s MQTT, ha_energy HA sensors, and generic_mqtt_meter topics (prototype-pollution-safe dot-paths, kWh/Wh/m³ scaling with configurable gasM3ToKwh) into 30-minute SQLite meter_readings.
- Home Assistant Bridge (src/ha-bridge.mjs) authenticates via SUPERVISOR_TOKEN (strictly scoped to http://supervisor/core) or LLAT over /api/websocket for 0s binary_sensor window shutoff, person.* OR-fused presence, climate.* control, and GET /api/bridges/ha/entities discovery.
- All local bridges enforce RFC 1918 / loopback / .local / supervisor allowlist via DNS-pinned resolvePinnedLocalHost() and pinnedLocalHttpRequest (allowRemote: false by default).

#### Exact Thresholds & Guardrails
- Boiler bus DB persist: jitter-tolerant 80% of HTTP poll (10–25s) / 30s MQTT; startup grace: 15–30s; steady-state flow keep-alive: 60s; hydronic lag τ_rad: 10 min; Solar PV dump skipped strictly when heatingSource === 'gas_boiler'.

#### Operational Guidance
- Skip completely if you only want thermostat control—Unbound Heat already works great without any bridges.
- Enable only the specific bridge(s) matching hardware you run on your local network.

**Source Modules:** `src/mqtt-client.mjs` · `src/boiler-bus.mjs` · `src/local-meter.mjs` · `src/ha-bridge.mjs`

### UHBK3 AES-256-GCM Streaming Backups, Diagnostics & Standalone PWA

**Level:** `Everyday` — Streaming gzipped NDJSON backup/restore with UHBK3 AES-256-GCM authenticated encryption (scrypt key derivation + GCM header AAD) and full SQLite table coverage.

#### Model, Control & Architecture
- Preserves settings, schedules, readings, events, thermal_samples, heating_totals, meter_readings, ekf_state, mpc_shadow_runs, boiler_telemetry, fdd_incidents, occupancy_histograms, and tariff_rates.
- Import supports legacy JSON, encrypted JSON, and streaming gzipped UHBK3 NDJSON seamlessly with atomic SQLite ATTACH DATABASE '' AS restore_stage cutover and destination-bound secret clearing on redacted restores.

#### Exact Thresholds & Guardrails
- SQLite WAL mode (user_version = 3) with startup PRAGMA quick_check surfaced at GET /healthz (503 on DB failure); unlimited retention for readings/meter_readings/thermal_samples with bounded daily pruning for tariff_rates (> 400d), events & resolved fdd_incidents (> 365d), boiler_telemetry (> 60d), and mpc_shadow_runs (> 30d).

#### Operational Guidance
- Take an Encrypted Backup before moving Unbound Heat to a new computer or Raspberry Pi, or once every few months for peace of mind.
- Use 'Install Unbound Heat App' on your phone for the cleanest everyday experience.

**Source Modules:** `src/db.mjs` · `public/js/backup-io.mjs` · `src/server.mjs`

## 8. Common Scenarios, Troubleshooting & Glossary

*Quick answers to everyday questions and plain-English translations of technical labels.*

### Operational Recipes & Recommended Feature Combinations

**Level:** `Everyday` — Recommended baseline configuration for UK condensing gas boiler flats vs. heat pumps.

#### Model, Control & Architecture
- Condensing Gas Boiler baseline: Flow Temp 52–58°C (verified via 0°C design-day check), Adaptive Pre-Heat + Coast-In + Optimal Stop + Facade Solar ON, Grid Shifting OFF, eMPC Shadow → Balanced once validated.
- Heat Pump / Dynamic Electric baseline: Low flow temp, Grid Shifting ON (Agile/Cosy), eMPC Balanced/Eco with non-zero Carbon Weight, Solar PV Dump ON if inverter export MQTT is available.

#### Exact Thresholds & Guardrails
- Optimal Advisor verifies every recommendation against your learned HTC and VTT safety floor.

#### Operational Guidance
- Bookmark this page mentally whenever you want the quickest way to handle an unusual day without rewriting your permanent schedule.

**Source Modules:** `src/insights.mjs` · `src/empc.mjs`

### Diagnostic Playbook, Fail-Safes & Offline Resilience

**Level:** `Safety` — Health verification endpoints (/healthz, /metrics), fail-safe reversions (EKF |z|>=4.0, boilerBus stale reset), and offline local execution.

#### Model, Control & Architecture
- GET /healthz checks Matter WebSocket liveness + SQLite PRAGMA quick_check (returns HTTP 503 on DB failure).
- scripts/audit-live.mjs executes 13 read-only runtime invariant checks against http://127.0.0.1:8080.
- Every automated bridge and optimizer degrades gracefully: eMPC reverts to priority_rules on |z|>=4.0; boilerBus reverts to local relay/curve on stale telemetry.

#### Exact Thresholds & Guardrails
- EKF innovation guard: |z| >= 4.0; DCC publish lag: 30–60 min; Matter heartbeat reconnects automatically.

#### Operational Guidance
- Check these quick fixes whenever something behaves unexpectedly before digging into advanced settings.

**Source Modules:** `src/server.mjs` · `src/automation.mjs` · `scripts/audit-live.mjs`

### Technical Glossary: Physical Quantities, Standards & Control Terms

**Level:** `Everyday` — Full physical definitions and standards referenced throughout Unbound Heat (BS EN 442, ISO 13788, Ojanen 2010 / ASHRAE 160, Nesta/Salford 2022 HHV, CIBSE TM59).

#### Model, Control & Architecture
- See docs/THERMAL_MODEL.md for full mathematical derivations and docs/ARCHITECTURE.md for SQLite schema & REST/SSE API contracts.

#### Operational Guidance
- Use this glossary anytime a label in Thermal Lab or on your boiler catches your eye.

**Source Modules:** `docs/THERMAL_MODEL.md` · `docs/ARCHITECTURE.md`

---

## Technical Glossary & Standards

| Term | Meaning |
| :--- | :--- |
| **Boiler Flow Temperature** | Central heating supply temperature T_flow (°C). Governs radiator mean water temperature ΔT_w via BS EN 442 (Φ ∝ ΔT_w^1.3) and return temperature T_ret = T_flow − ΔT_drop. *(Everyday: How hot the water leaving your boiler is when it travels to your radiators. Turning this dial slightly down (often to 50–58°C) helps modern boilers capture extra heat from exhaust steam and cut gas bills.)* |
| **Condensing Efficiency** | Gross Calorific Value (HHV) condensing curve calibrated to Nesta / Salford Energy House (2022): ~84% non-condensing at 70°C flow vs. ~91% at 58°C flow (T_ret ≈ 44°C < 54°C flue dew point). *(Everyday: Modern gas boilers squeeze bonus heat out of hot exhaust vapour—but only when the water coming back from your radiators is cool enough (below about 54°C). Lower radiator water temperatures keep your boiler in this money-saving sweet spot.)* |
| **Operative Temperature** | T_op = 0.5·T_air + 0.5·MRT, where MRT = (1 − vf)·T_air + vf·T_wall,planar with exterior view factor vf = 0.35. *(Everyday: What a room actually feels like to your skin, combining both the air temperature and how warm or cold the surrounding walls feel.)* |
| **Smart Heating Planner (eMPC)** | Receding-horizon Economic Model Predictive Control (12–24h): analytical adjoint backpropagation + Barzilai-Borwein Spectral Projected Gradient (SPG) over the learned 2R2C discrete state-space model. *(Everyday: An optional automatic planner that looks 24 hours ahead at the weather, your schedule, and energy prices to warm your home smoothly and cheaply—instead of reacting only at the last minute.)* |
| **Mould Risk Score (VTT Index)** | Ojanen et al. (2010) / ASHRAE 160 two-stage VTT Mould Growth Index M(t) ∈ [0, 6] driven by dynamic cold-corner surface temperature T_surf(t), RH_crit(T_surf), and a 6.0h dry-period decay delay. *(Everyday: A 0-to-6 safety score estimating whether moisture has stayed high on your coldest outside wall corner long enough for mould to start growing. Brief steam from a shower will not trigger false alarms.)* |
| **Heat Loss Rate (HTC / W/K)** | Whole-home Heat Transfer Coefficient H_loss (Watts per Kelvin of indoor–outdoor ΔT). Estimated independently via 2R2C EKF-MLE (calm HTC ± 95% CI), 7-stage gas calibration, and raw all-weather metered degree-hours. *(Everyday: How quickly warmth escapes from your home on a chilly day. A lower number means better insulation and slower cooling when the heating switches off.)* |
| **Modulating vs. On/Off Boiler Control** | relay_tpi (230V switched-live TPI duty cycling) vs. modulating digital bus (EMS-ESP / OpenTherm Inverse-EN442 flow setpoint control with active stale-telemetry fail-safe). *(Everyday: An On/Off thermostat switches the boiler full-on or full-off like a light switch. A Modulating bridge (like EMS-ESP or OpenTherm) acts like a dimmer switch, gently dialling radiator water temperature up or down to match the weather.)* |
| **TRV (Smart Radiator Valve)** | Matter-over-Thread Thermostatic Radiator Valve reporting local temperature, heating setpoint, and piHeatingDemand; supports independent or aggregated master boiler relay firing. *(Everyday: A smart control knob fitted to an individual radiator so each room can hold its own temperature without overheating the rest of the home.)* |
| **Matter over Thread** | Matter 1.3 IPv6/UDP (port 5540) mesh bridged locally via python-matter-server on loopback ws://127.0.0.1:5580/ws through your Thread Border Router. *(Everyday: A modern, local wireless smart-home language. It lets Unbound Heat talk directly to your thermostat over your own home network—no cloud servers, no subscriptions, and it keeps working even if your internet drops.)* |
