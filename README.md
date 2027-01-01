# Unbound Heat

[![CI](https://github.com/rayan-azhari/Unbound-Heat/actions/workflows/ci.yml/badge.svg)](https://github.com/rayan-azhari/Unbound-Heat/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/rayan-azhari/Unbound-Heat?color=ff6b35)](https://github.com/rayan-azhari/Unbound-Heat/releases)
[![Docker](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-2496ED?logo=docker&logoColor=white)](https://github.com/rayan-azhari/Unbound-Heat/pkgs/container/unbound-heat)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Matter](https://img.shields.io/badge/Protocol-Matter%20over%20Thread-ff6b35)](https://csa-iot.org/all-solutions/matter/)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-blue.svg)](LICENSE)
[![Support on Ko-fi](https://img.shields.io/badge/Support%20on-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/rayanazhari)

**Unbound Heat** is a local-first, zero-subscription smart heating controller, adaptive thermal learning engine, and mobile-first Progressive Web App (PWA) for **Matter-over-Thread thermostats** (built and tested on **tado° X** with gas condensing boilers).

It replaces cloud-locked membership features (geofencing, open-window detection, energy insights) with **100% local control**, zero API rate limits, zero external npm dependencies, and physics-informed heating optimisation tailored to your home.

---

## Screenshots

| Control (Dark Mode) | Control (Light Mode) | Insights & Smart Meter | Adaptive Physics Engine | 24-Hour Schedule |
| :---: | :---: | :---: | :---: | :---: |
| ![Control Dark](docs/screenshots/control-dark.png) | ![Control Light](docs/screenshots/control-light.png) | ![Insights](docs/screenshots/insights-dark.png) | ![Adaptive Physics](docs/screenshots/adaptive-physics-dark.png) | ![Schedule](docs/screenshots/schedule-dark.png) |

---

## Highlights (`v3.6.0`)

- **100% Local Matter-over-Thread Control:** Talks directly to your thermostat over IPv6 through your existing Thread Border Router (such as a tado° Wireless Receiver X or Bridge X), with `matter-server` bound strictly to loopback (`127.0.0.1:5580`), Matter `0x8000` sensor fault clearing, 60s steady-temperature heartbeats (`lastTempReportAt`), and controller write-echo freshness isolation. Zero cloud API quotas and zero external npm dependencies.
- **2R2C Grey-Box Thermal Digital Twin (EKF-MLE), Hydronic Radiator Lag & Dynamic Internal Gains:** Continuous-discrete Extended Kalman Filter (`src/ekf-2r2c.mjs`) with exact closed-form $2\times 2$ / block-triangular $3\times 3$ matrix exponential transitions tracking fast indoor air ($T_{\text{air}}$), slow wall/fabric mass ($T_{\text{env}}$), and an online-only decaying internal-gain disturbance observer ($q_{\text{dist}}$, $\tau_d = 2.5\,\text{h}$, `0.25×` damping on unmetered relay-TPI heat / `0.50×` on relay-TPI boiler bus, frozen during `open_window`) layered on top of a learned 24-hour median SMETS2 electricity heat profile (`0.85×` on gas homes + presence/sleep metabolic gains, keeping offline 14-day identification strictly 2-state so `HTC`/`cE`/`aSol`/`kWind` stay cleanly identifiable). When a direct boiler bus is connected, an energy-conserving 1st-order hydronic emitter lag buffer ($\tau_{\text{rad}} = 10\,\text{min}$, `stepHydronicEmitterKw`) smooths 230V Relay-TPI burner bursts in both live EKF and offline 14-day identification/72h replay, while zero-lag post-DCC pure-CH `boiler_telemetry` slots and exact DHW/hob subtraction feed `identifyEkf2R2C()` and `runRecursiveCalibration()` alongside wall-class envelope mass-ratio physics (`cE >= k·cI`, widened large-home `PARAM_BOUNDS` up to `500 m²` / `2000 W/K` with `cE <= 30.0 kWh/K`), slot-level telescoping 2-node energy conservation, unconstrained box-only Laplace Fisher 95% credible intervals (`HTC ± CI95 W/K`, non-locking cap `<= 250`), live post-restart prior-innovation `zPrior` fail-safe, dual-fuel gas-meter gating for non-gas homes, and Kulhavý directional forgetting.
- **Receding-Horizon Economic MPC (`src/empc.mjs`):** 12–24h convex optimal control solver with exact analytical adjoint backpropagation, Barzilai-Borwein Spectral Projected Gradient (SPG) optimization with causal-rewind deadbeat warm-start, per-step dynamic internal gains (`Q_sched + decaying q_dist`) and eMPC-integrated Operative Cold-Wall Comfort Boost (`schedule >= 18.0 °C`), strict sensor-aligned relay-TPI coast-down shutoff (`floorHalf(curAir - 0.55 °C)` enter / `0.45 °C` hold; `0.45 / 0.35 °C` modulating) with `u0` hysteresis (`<= 0.04` / `>= 0.08`), steady-hold `plannedCeilingC` cap & `±0.10 °C` quantization hysteresis with persistent `lastEmpcAction` history across soft weather/EKF refreshes, heating-only transition-envelope bounds (anchored to anti-ratchet `xFreeAir`), mode- & override-aware 24h forecasting (convex `maxU` pause & `noPreheat` strict-hold constraints for Eco, Off, Holiday return, Boost, Manual Hold, and Open Window with dry-run cross-midnight schedule evaluation), load-dependent condensing & relay-TPI short-cycling efficiency curves (automatically adapting to `maxFlowC` when EMS-ESP modulation is active, plus outdoor-dependent heat-pump COP and negative Octopus Agile plunge pricing down to `-40p/kWh` on non-gas homes), Follow-Me + `empc_active` + `boilerBus` demand coupling, three plain-English presets (**Eco Saver** `0.6 °C`, **Balanced** `0.2 °C`, **Comfort First** `0.0 °C`), Shadow Mode counterfactual savings audit with comfort-gated 1-tap promotion, multi-zone `minChKw` TRV load batching, and automatic fail-safe reversion to deterministic priority rules on sensor anomalies.
- **Dynamic VTT Mould Growth Index & Operative Comfort (`src/hygrothermal.mjs`):** Two-stage Ojanen et al. (2010) VTT Mould Index $M(t) \in [0, 6]$ driven by latent wall temperature with persisted `vtt_dry_hours` across restarts (immune to brief shower spikes), plus opt-in Operative Temperature ($T_{\text{op}} = 0.5\,T_{\text{air}} + 0.5\,\text{MRT}$) cold-wall comfort boost capped at `+0.5°C` (integrated directly into eMPC daytime horizon targets rather than stacked post-solve).
- **Cross-Fuel Gas Disaggregation & CUSUM Fault Diagnostics (`src/fdd.mjs`):** Splits 7-day thermostat-aligned metered gas into **Space Heating**, **Hot Water (DHW)**, **Gas Hob/Oven** (via electricity co-occurrence), and **Boiler Standby Trickle** (using single-source `aggregateBoilerTelemetrySlots()` with `0.01 kWh` `nrg_heat_kwh` cross-check and modulation integration when connected), alongside 5 CUSUM hardware diagnostics (immediate push alerts only for acute short-cycling — powered directly by hardware `heat_starts` / 30s boiler telemetry when connected — or boiler-bus-aware post-setback-guarded passing/stuck-open TRV valves; gradual radiator sludge, boiler scale, and 2-node settled `>= 120m` directional-wind-normalized nightly `envelope_leak` drift summarized in your Weekly Digest).
- **Probabilistic Occupancy Learner (`src/occupancy-learner.mjs`):** Passively builds exponentially weighted 96-slot weekday/weekend occupancy histograms with DST- and cross-midnight-safe opt-in predictive arrival pre-heating (`>= 75%` confidence after `>= 14` days, 30m auto-cancel).
- **Flagship Everyday vs. Thermal Lab, Multi-Day Analytics Suite, Dual-Edition User Guide & Wall-Tablet Kiosk UX:** Calm **Everyday Mode** default across Home, Insights & Settings with a 1-tap header toggle to **Thermal Lab**, sticky Insights sub-tabs (**Plan & Climate**, **Energy & Savings**, **Boiler & System**, **All**), live **Settings search filter**, searchable **Dual-Edition User Manual** (`?` button & mode-aware `i` popups switching between Plain-English Everyday and Thermal Lab deep-dives), **Multi-Day Analytics Suite** (`GET /api/analytics` & `public/js/analytics-charts.mjs`: **14d/30d Daily Stacked Energy & Outdoor Temp**, **Boiler Operation Timeline**, **30-Day Boiler Pressure Trend**, **Visual Tariff Benchmarks & 24h Electricity/Internal Heat Gain Profile**, **Home Energy Signature** net-thermal OLS scatter, multi-day **eMPC Savings & Comfort Scorecard**, **Compare Rooms** multi-room chart overlay, and **Schedule Occupancy Ribbon**), **Timed Operating Modes** (keep **Eco** or **Off** active for `1h`, `2h`, `3h`, `6h`, until the next schedule block, or a custom home-timezone date/time before auto-resuming **Auto**), **Hybrid Physics-Adaptive Quick Boost**, **Optimal Settings Advisor** (ranked zero-comfort-loss cost plan with 1-tap apply & 14-day SQLite snooze), per-room mode-aware interactive **Past 12h → Now → Next 24h Predictive Timeline**, **Whole-Home Room Grid** & boiler-synced Control Dial micro-signals (`CALLING` / `HEATING` / `AT TARGET`, ETA, live Burner chip), interactive **30-Day What-If Savings Coach**, automatic 2-column responsive layout + **Wall-Tablet Kiosk Mode** (`?kiosk=1`, `>= 900px` + home-timezone overnight auto-dim), native `BarcodeDetector` **Matter QR Scanner**, WCAG 2.1 AA roving-tabindex / nested-modal accessibility, and offline-ready PWA (`sw.js`).
- **Zero-Dependency Local Hardware & Ecosystem Bridges:** Opt-in pure-JS **MQTT 3.1.1** client (`src/mqtt-client.mjs`), **EMS-ESP / OpenTherm** direct boiler bridge (`src/boiler-bus.mjs`) with **Live Boiler Telemetry** cards on Home & Insights (flow, measured or EN 442 return, modulation %, firing condensing efficiency + live flue temperature, pressure), **0-hour-lag live Space Heating (CH) & Hot Water (DHW) consumption and cost accounting** (blended per-slot in `EnergyCostService`, surfaced in Home Glance/Hero, Insights Heating & Hot Water Cost card, `/api/history`, Weekly Digest, and Smart Meter `Awaiting DCC` fallback + CH/DHW disaggregation), ground-truth dial/Rooms burner sync, UI-configurable **Min/Max Flow (°C)** bounds, physical EMS bus disconnect detection (`/api/system/info`) with Watchdog alert banners & push disconnect/reconnect notifications, startup grace window, jitter-tolerant 30s SQLite logging of rich boiler counters (`sel_flow_c`, sanitized `exhaust_c`, `pump_mod_pct`, `gas_heat_kwh`, `gas_dhw_kwh`, `nrg_heat_kwh`, `nrg_dhw_kwh`, `heat_starts`, preserved in `UHBK3` backups), monotone inverse-EN442 condensing control & retryable fail-safe reversion, **Glow CAD 10s Local MQTT** (hybrid watermark union with Bright DCC), **Octopus Account GraphQL** gas & electricity tariff sync, **Solar PV** thermal-mass dumping (`src/local-meter.mjs`), and **Home Assistant Bridge** (`src/ha-bridge.mjs`) for 0-second binary window contact shutoff with 60-minute continuous-outage stale-state expiry — all DNS-pinned local-LAN guarded and destination-bound secret-redacted.
- **Battle-Tested Safety, Security & Observability:** Unconditional Priority 0 `frost_guard` floor (bypassing dwell guards & multi-room open-window relay suppression), Follow-Me stall shedder, dwell-time anti-short-cycling guard, cookie-only `HttpOnly` HMAC auth, HA Add-on Ingress `X-Forwarded-Host` & strict `Sec-Fetch-Site`/`Origin`/`Referer` CSRF with non-Ingress LAN lock-down, dedicated dashboard `POST /api/presence/heading-home`, 128-bit IPv6/RFC 6890 DNS-pinned SSRF protection, atomic `restore_stage` streaming AES-256-GCM NDJSON backups (`UHBK3` with GCM header AAD), immediate startup SQLite `PRAGMA quick_check` (`GET /healthz`), Prometheus `GET /metrics`, read-only 13-check live host audit (`npm run audit:live`), architectural + DOM/API/guide/timezone/ghost-key lint & pre-commit guardrails, non-root multi-arch Docker (`amd64` / `arm64`), Home Assistant Add-on, and `>= 80%` line / `>= 70%` branch coverage CI gate (`234` native `node:test` tests).

---

## System Architecture

```mermaid
flowchart LR
  subgraph Hardware["Local Heating Hardware"]
    Boiler["Condensing Boiler / HP\n(e.g. Worcester Bosch Greenstar)"]
    TBR["Thread Border Router\n(e.g. tado° Wireless Receiver X)"]
    Thermostat["Matter Thermostat / TRVs\n(e.g. tado° Sensor X)"]
    EMS["Direct Boiler Bus (Optional)\n(EMS-ESP / OpenTherm LAN)"]
    Boiler <-->|"Relay TPI / Modulating"| TBR
    Boiler <-->|"EMS / OpenTherm"| EMS
    TBR <-->|"Thread 1.3 Mesh"| Thermostat
  end

  subgraph Host["Local Linux Host / Raspberry Pi / HA Add-on"]
    MS["python-matter-server\n(Docker --network=host)\nws://127.0.0.1:5580/ws"]
    UH["Unbound Heat (Node.js 22)\nsrc/server.mjs · :8080"]
    CTL["2R2C EKF · eMPC · FDD\n& 7-Stage Physics Learner"]
    AN["Multi-Day Analytics Suite\n(GET /api/analytics & /api/history)"]
    DB[("SQLite WAL\ndata/thermostat.db")]
    LAN["Wi-Fi Presence & Bridges\n(mDNS · ARP · MQTT · HA WS)"]
    UH <-->|"Matter WS"| MS
    UH <--> DB
    UH <--> CTL
    CTL <--> DB
    DB --> AN
    AN --> UH
    UH <--> LAN
  end

  subgraph External["Local Clients & Optional APIs"]
    OM["Open-Meteo Weather\n(Tilted Solar & Wind)"]
    DCC["UK Smart Meters & Grid\n(Bright DCC · Glow CAD · Octopus)"]
    PWA["Phone & Tablet PWA\n(Everyday · Lab · Kiosk)"]
  end

  MS <-->|"Matter IPv6/UDP 5540"| Thermostat
  EMS <-->|"HTTP / MQTT (LAN)"| UH
  UH --> OM
  UH --> DCC
  PWA <-->|"HTTP + SSE"| UH
```

---

## Quick Start

### Prerequisites
- Linux host on the same Wi-Fi/LAN as your Thread Border Router (with IPv6 routing to the Thread mesh)
- **Node.js 22+** (for native `node:sqlite` and `WebSocket`)
- **Docker** (for `ghcr.io/home-assistant-libs/python-matter-server:stable`)
- Standard Linux network tools: `ip` (`iproute2`), `ping` (mDNS uses Unbound Heat's built-in pure-JS multicast listener; `avahi-browse` is optional fallback only)

### 1. Choose Your Deployment Method

#### Option A: Docker Compose (Fastest, Pre-Built Multi-Arch `amd64` / `arm64`)
```bash
git clone https://github.com/rayan-azhari/Unbound-Heat.git
cd Unbound-Heat
docker compose up -d
```
Then open `http://<host-lan-ip>:8080` on your phone or laptop and use the built-in **First-Time Setup** wizard to paste your 11-digit or 21-digit Matter pairing code.

#### Option B: Home Assistant Add-on (2-Click Install)
1. In Home Assistant, go to **Settings → Add-ons → Add-on Store → ⋮ → Repositories**.
2. Add `https://github.com/rayan-azhari/Unbound-Heat`.
3. Install **Unbound Heat**, ensure the official **Matter Server** add-on is running, and click **Open Web UI**.

#### Option C: Direct Linux Host (`start.sh`)
```bash
git clone https://github.com/rayan-azhari/Unbound-Heat.git
cd Unbound-Heat
./start.sh
```
*(You can also commission from the terminal anytime via `node matter_cli.mjs commission <11-DIGIT-MATTER-CODE>`.)*

### 2. Install the Standalone Mobile PWA
- **Recommended (Standalone App, Home & Away):** Enable **HTTPS Certificates** in Tailscale Admin, trust `tailscale0` on your firewall if needed, run `tailscale serve --bg 8080`, then open `https://<your-host>.<your-tailnet>.ts.net` on your phone and tap **Settings → Install Unbound Heat App** (or Chrome's **Install app**).
- **Local Wi-Fi fallback:** Open `http://<host-lan-ip>:8080` in any browser on your LAN (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for Chrome's local standalone flag).

### 3. Configure in Settings
1. **Location:** Enter your postcode or city and tap **Lookup**.
2. **Wi-Fi Presence:** Tap **Scan Wi-Fi Devices** to assign household phones (and optionally reserve their DHCP IPs in your router).
3. **Thermal Profile:** Enter your home's floor area (`m²`) and boiler central-heating flow temperature (`°C`).
4. **tado° App Integration:** In the tado° app (*Settings → Rooms & Devices → [Room] → Manual control on tado° device*), select **Until ended by user** so schedules never conflict.

---

## Project Structure

```text
Unbound-Heat/
├── src/
│   ├── config.mjs            # Default schema, strict validation, secret redaction & deepMerge
│   ├── db.mjs                # SQLite WAL store (readings, heating_totals, meter_readings, AES-256-GCM backups)
│   ├── matter-client.mjs     # Resilient multi-room Matter WS client, QR/code pairing, heartbeat & override detection
│   ├── weather.mjs           # Open-Meteo client, directional wind loss & tilted facade solar irradiance model
│   ├── presence.mjs          # Multi-layer Wi-Fi phone presence tracker (pure-JS mDNS, TCP/62078, ARP, ping) & LAN scanner
│   ├── notifications.mjs     # SSRF-safe push dispatcher (ntfy.sh, Telegram, Discord / webhooks) with persisted cooldowns
│   ├── energy.mjs            # Indoor/outdoor dew-point physics, 3-regime boiler modulation, split tariffs & 3-band ToU
│   ├── physics-learner.mjs   # 2-node cooldown Bayesian MAP wind regression & 7-stage recursive closed-loop calibration
│   ├── ekf-2r2c.mjs          # Continuous-discrete 2R2C Grey-Box EKF-MLE, dynamic internal gains (3-state online observer), directional forgetting & 95% CI
│   ├── hygrothermal.mjs      # Dynamic cold-wall VTT Mould Growth Index (Ojanen 2010) & Operative Temp T_op boost
│   ├── empc.mjs              # 12-24h Receding-Horizon eMPC (adjoint backprop + BB-SPG, dynamic gains, coast-down shutoff, boiler curves, presets & TRV batching)
│   ├── fdd.mjs               # Multi-fuel gas disaggregation (Space/DHW/Hob/Standby) & 5 CUSUM fault detectors
│   ├── occupancy-learner.mjs # 96-slot weekday/weekend occupancy histograms & opt-in predictive arrival pre-heat
│   ├── mqtt-client.mjs       # Lean zero-dependency pure-JS MQTT 3.1.1 client over node:net/node:tls
│   ├── boiler-bus.mjs        # EMS-ESP / OpenTherm bridge, hydronic lag buffer, single-source 30m slot aggregator, wind-compensated Inverse-EN442 flow control & bus disconnect alerts
│   ├── local-meter.mjs       # Glow CAD 10s MQTT, Octopus Account GraphQL sync, Solar PV dump & HP Legionella
│   ├── ha-bridge.mjs         # Home Assistant bridge (SUPERVISOR_TOKEN/LLAT) for 0s binary window shutoff & presence
│   ├── smart-meter.mjs       # UK Bright / Glowmarkt DCC sync, auto-healing 3-7d gap lookback, watermark bounds, DHW split & slot-aligned reconciliation
│   ├── grid.mjs              # UK National Grid ESO Carbon Intensity client and thermal-mass shifting
│   ├── insights.mjs          # Schedule suggestions, Optimal Settings Advisor, HDD, tariff replay, 30-day What-If coach, overheating & hydraulic care
│   ├── automation.mjs        # Multi-room priority engine, frost guard, pre-heat latch, Optimal Stop, coast-in & Follow-Me
│   └── server.mjs            # Zero-dependency HTTP/SSE server, session auth, /healthz, /metrics, diagnostics & CSV/backups
├── public/
│   ├── index.html            # Everyday / Thermal Lab PWA shell (pairing wizard, predictive plan, What-If, bridges)
│   ├── styles.css            # Dynamic System/Light/Dark WCAG AA UI + Wall-Tablet Kiosk 2-column layout
│   ├── app.js                # Accessible rotary SVG dial, resilient SSE, Thermal Lab controls & PWA installer
│   ├── js/*.mjs              # Zero-build ES modules (analytics-charts, chart, dial, modal, predictive-timeline, room-grid, status-adapter, backup-io, roving-a11y, kiosk, qr-scanner, user-guide)
│   ├── manifest.json         # Standalone WebAPK manifest (orientation: any for wall tablets) and Boost shortcut
│   ├── sw.js                 # Service worker precaching all static assets & ES modules
│   └── icon*.{svg,png}       # Vector and PNG app icons (192, 512, maskable, apple-touch-icon)
├── scripts/
│   ├── lint.mjs              # Zero-dependency syntax, JSON, secret-hygiene, help/DOM/API-route/SW parity & architectural linter
│   └── audit-live.mjs        # Read-only 13-check live runtime, physics, eMPC, FDD, smart-meter & API-UI contract auditor
├── tests/
│   ├── fixtures/             # Sanitized real-world EMS-ESP Greenstar 4000 & Glowmarkt DCC edge-case fixtures
│   └── *.test.mjs            # Native node:test unit, physics, adjoint, eMPC, FDD, bridges, API-UI contract, UX & security suite (235 tests)
├── docs/
│   ├── USER_GUIDE.md         # Plain-English everyday homeowner manual (synced with in-app Guide)
│   ├── THERMAL_LAB_GUIDE.md  # Thermal Lab feature-by-feature physics, equations & thresholds guide
│   ├── ARCHITECTURE.md       # System design, multi-room Matter clusters, priority stack, API spec
│   ├── THERMAL_MODEL.md      # Physics equations, boiler condensing maths, dew-point & cost estimator
│   ├── DEPLOYMENT.md         # In-app pairing, HA add-on, Docker Compose, systemd, Raspberry Pi migration
│   ├── ROADMAP.md            # Planned smart features and future enhancements
│   └── screenshots/          # Mobile PWA preview screenshots
├── .github/
│   ├── FUNDING.yml           # Ko-fi sponsor integration
│   └── workflows/ci.yml      # GitHub Actions CI and multi-arch GHCR container publish
├── unbound-heat/             # Home Assistant Add-on package (config.yaml, DOCS.md, icons)
├── repository.yaml           # Home Assistant Add-on repository manifest
├── matter_cli.mjs            # Standalone CLI for Matter commissioning and inspection
├── start.sh                  # Local launcher for Docker Matter server and Node engine
├── Dockerfile
└── docker-compose.yml
```

---

## Quality, Linting & CI/CD

Run all checks locally:
```bash
npm run lint          # Syntax checks, JSON/SW/help/DOM/API/guide/tz parity, bash -n, secret-hygiene & 7 architectural lint rules
npm test              # Unit, physics-invariant, adjoint, API-UI contract & integration tests (node:test, 235 tests)
npm run test:coverage # Full test suite enforcing >= 80% line & >= 70% branch coverage across src/*.mjs + public/js/*.mjs
npm run audit:live    # Read-only 13-check live host runtime, physics & API-UI contract audit against http://127.0.0.1:8080
npm run check         # Both lint and test
```

Every push and tag runs `.github/workflows/ci.yml` (with SHA-pinned GitHub Actions):
1. **`lint-and-test`** on Node.js 22 (`npm run lint`, `package.json` vs Home Assistant add-on version parity check, and `npm run test:coverage` with `80%` line + `70%` branch coverage gates)
2. **`docker-smoke`** building the container and verifying root-owned Compose bind mounts, non-root UID `1000` privilege drop, and Home Assistant `/data/options.json` custom-port boot
3. **`docker-publish`** building and publishing multi-architecture (`linux/amd64`, `linux/arm64`) images to `ghcr.io/rayan-azhari/unbound-heat`

### Development, Verification & Transparency
Unbound Heat is built and maintained as an open-source MIT project with AI-assisted engineering, human architecture design, adversarial code review, and continuous live hardware validation (running 24/7 on a physical tado° X Matter-over-Thread thermostat, Worcester Bosch Greenstar 4000 condensing boiler via local EMS-ESP, and UK SMETS2 Bright/DCC smart meters). Every release is gated by **234 automated unit, physics-invariant, adjoint-gradient, API-UI contract, security, and integration tests** (`~93.4%` line / `~79.1%` branch coverage), static architectural & DOM/API/guide/timezone/ghost-key lint rules, a 13-check read-only live host auditor (`npm run audit:live`), and real container smoke tests. See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for project standards.

---

## Detailed Documentation

- **[Everyday User Manual (Plain-English Guide)](docs/USER_GUIDE.md):** Friendly, zero-jargon homeowner guide explaining every tab, mode, boost, schedule, smart-meter insight, and setting—what it does, when to use it, and how it behaves day-to-day (also built directly into the app via the `?` header button and every `i` popup).
- **[Thermal Lab Technical Guide (Physics & Control Deep-Dive)](docs/THERMAL_LAB_GUIDE.md):** Feature-by-feature engineering edition covering underlying thermal models, equations, exact trigger thresholds, fail-safes, and source-module references (also selectable via the **Thermal Lab** toggle inside the in-app User Guide).
- **[Architecture & API Reference](docs/ARCHITECTURE.md):** Component interactions, closed-loop learning dataflow, Matter attribute map, override echo filtering, priority stack, SQLite `user_version = 3` schema, and REST/SSE API.
- **[Thermal Physics & Learning Methodology](docs/THERMAL_MODEL.md):** EN 442 radiator scaling, condensing efficiency curve, 3-regime boiler modulation, 2R2C `TiTeRia` Grey-Box EKF-MLE with Kulhavý directional forgetting, Ojanen VTT Mould Index & Operative Comfort, Receding-Horizon eMPC, CUSUM FDD, and Inverse-EN442 flow control.
- **[Deployment & Operations Guide](docs/DEPLOYMENT.md):** In-app Matter pairing, Home Assistant Add-on setup, Docker Compose, systemd user service, Tailscale HTTPS standalone PWA install, Everyday/Thermal Lab & Kiosk Mode (`?kiosk=1`), UK Bright smart-meter sync, Local Hardware & Ecosystem Bridges, and zero-re-pairing migration to a Raspberry Pi.
- **[Product Roadmap](docs/ROADMAP.md):** Shipped milestones through `v3.6.0` plus planned future enhancements (strap-on pipe probes, wind-directional cooldown fingerprints, `.ics` calendar sync, independent per-room schedules, custom manufacturer ASHP COP & defrost curves, and Matter 1.3+ DHW cylinders).

---

## Support the Project

If Unbound Heat saves you money on heating subscriptions or gas bills, you can support ongoing development on Ko-fi:

[![Support on Ko-fi](https://img.shields.io/badge/Buy%20me%20a%20coffee%20on-Ko--fi-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/rayanazhari)

---

## Licence

[MIT](LICENSE)
