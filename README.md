# Unbound Heat

[![CI](https://github.com/rayan-azhari/Unbound-Heat/actions/workflows/ci.yml/badge.svg)](https://github.com/rayan-azhari/Unbound-Heat/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/rayan-azhari/Unbound-Heat?color=ff6b35)](https://github.com/rayan-azhari/Unbound-Heat/releases)
[![Docker](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-2496ED?logo=docker&logoColor=white)](https://github.com/rayan-azhari/Unbound-Heat/pkgs/container/unbound-heat)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Drivers](https://img.shields.io/badge/Drivers-HA%20%7C%20Matter%20%7C%20MQTT%20%7C%20Hybrid-ff6b35)](docs/ARCHITECTURE.md)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-blue.svg)](LICENSE)
[![Support on Ko-fi](https://img.shields.io/badge/Support%20on-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/rayanazhari)

**Unbound Heat** is a local-first, zero-subscription universal smart heating controller, 2R2C adaptive thermal twin, receding-horizon eMPC optimizer, and mobile-first Progressive Web App (PWA) for **any thermostat brand** (**Home Assistant `climate.*`**, **Matter-over-Thread**, **MQTT / Zigbee2MQTT / ESPHome / Shelly**, **Hybrid** mixes, or opt-in **Demo Mode**), **any boiler or heat pump** (**EMS-ESP**, **OpenTherm**, **eBUSd**, **HA Heat Source**, **Generic JSON**), and **any country's meters, tariffs, currency, and `°C`/`°F` units**.

It replaces cloud-locked membership features (geofencing, open-window detection, energy insights, predictive optimisation) with **100% local control**, zero API rate limits, zero external npm dependencies, and physics-informed heating optimisation tailored to your home.

---

## Screenshots

| Control (Dark Mode) | Control (Light Mode) | Insights & Smart Meter | Adaptive Physics Engine | 24-Hour Schedule |
| :---: | :---: | :---: | :---: | :---: |
| ![Control Dark](docs/screenshots/control-dark.png) | ![Control Light](docs/screenshots/control-light.png) | ![Insights](docs/screenshots/insights-dark.png) | ![Adaptive Physics](docs/screenshots/adaptive-physics-dark.png) | ![Schedule](docs/screenshots/schedule-dark.png) |

---

## Highlights (`v4.0.0`)

- **Universal Hybrid `ThermostatHub` (Any Thermostat Brand, Zero Cloud):** Multiplexes **Home Assistant `climate.*`** (100+ brands, automatic `°F ↔ °C` boundary conversion, 1-click `GET /api/bridges/ha/entities` discovery), **Matter-over-Thread** (tado° X, Eve Thermo, Aqara, Nest 4, Bosch, etc. via optional loopback `matter-server`), **MQTT** (`zigbee2mqtt_trv`, `esphome_climate`, `shelly_trv`, `generic_json`), **Hybrid** multi-driver homes, and an opt-in **Demo Mode** 2R2C sandbox (`src/simulated-thermostat-driver.mjs` with 1-tap clean reset via `POST /api/setup/exit-demo`) behind stable integer `nodeId` bindings (`POST /api/thermostat/bindings`). Shared 15-second write-echo detection engages `manual_hold` by default with an optional per-device `enforce` mode for stubborn vendor schedules. Zero external npm dependencies.
- **2R2C Grey-Box Thermal Digital Twin (EKF-MLE), Hydronic Radiator Lag & Dynamic Internal Gains:** Continuous-discrete Extended Kalman Filter (`src/ekf-2r2c.mjs`) with exact closed-form $2\times 2$ / block-triangular $3\times 3$ matrix exponential transitions tracking fast indoor air ($T_{\text{air}}$), slow wall/fabric mass ($T_{\text{env}}$), and an online-only decaying internal-gain disturbance observer ($q_{\text{dist}}$, $\tau_d = 2.5\,\text{h}$) layered on a learned 24h diurnal electricity heat profile. When a direct boiler/heat-pump bus is connected, an energy-conserving 1st-order hydronic emitter lag buffer ($\tau_{\text{rad}} = 10\,\text{min}$) smooths burner bursts in live & offline EKF alongside wall-class mass ratios, telescoping 2-node energy conservation, Laplace Fisher 95% credible intervals (`HTC ± CI95 W/K`), and Kulhavý directional forgetting.
- **Capability-Aware Receding-Horizon Economic MPC (`src/empc.mjs`):** 12–24h convex optimal control solver with exact analytical adjoint backpropagation, Barzilai-Borwein SPG optimization with causal-rewind deadbeat warm-start, per-device `setpointStepC` (`0.1 / 0.5 / 1.0 °C`) quantization and `controlStyle` (`relay_tpi`, `relay_hysteresis` with configurable `deadbandC`, `modulating`) coast-down margins, dynamic internal gains, integrated Operative Cold-Wall Comfort Boost (`+0.5 °C`), load-dependent condensing & heat-pump COP curves, negative plunge pricing down to `-40` minor/kWh on non-gas homes (supporting UK Octopus Agile/Cosy and global **HA Dynamic Tariff Sensors** like Nord Pool, ENTSO-E, Tibber, and Amber Electric), Shadow Mode counterfactual scorecard, three presets (**Eco Saver**, **Balanced**, **Comfort First**), multi-zone `minChKw` batching, and automatic fail-safe reversion to priority rules on EKF anomalies (`|z| >= 4.0`).
- **Unified 5-Protocol Boiler & Heat-Pump Bus (`src/boiler-bus.mjs`) + Global Local Energy & Units (`src/units.mjs`, `src/local-meter.mjs`, `src/energy.mjs`, `src/grid.mjs`):** Connects locally to **EMS-ESP**, **OpenTherm**, **eBUSd** (Vaillant / Saunier Duval / Glow-worm), **Home Assistant Heat Source** (surfacing measured **`liveCop`** for heat pumps), and **Generic JSON** bridges — all sharing opt-in absolute flow control (`autoModulateFlow: false` by default), stale-telemetry fail-safe reversion, 15–30s startup grace, and 0h-lag CH/DHW consumption accounting. Pairs with local **HA Energy** and **Generic MQTT** smart meters (EU P1/DSMR, Shelly EM, Emporia, Tibber Pulse, CT clamps with configurable `gasM3ToKwh`), **HA Tariff** & **HA Carbon** sensors (Electricity Maps), UK Bright/Glow CAD/Octopus/NESO, and zero-dependency multi-currency (**`£`/`€`/`$`/`C$`/`A$`/`CHF`/`kr`** + custom) + UI-only **`°C`/`°F`** display formatting (strict SI `°C` retained internally).
- **Dynamic VTT Mould Index, CUSUM FDD, Occupancy Learning & Flagship Everyday/Lab/Kiosk UX:** Ojanen (2010) VTT Mould Growth Index $M(t) \in [0, 6]$ with Operative Temperature boost, 7-day multi-fuel gas disaggregation & 5 CUSUM fault detectors (`src/fdd.mjs`), 96-slot occupancy histograms (`src/occupancy-learner.mjs`), **4-Step Guided Setup Wizard** (with HA Add-on auto-discovery, worldwide Open-Meteo locale auto-suggestion, and 1-tap Demo Mode), calm **Everyday Mode** vs. **Thermal Lab**, **Multi-Day Analytics Suite**, **Optimal Settings Advisor**, **30-Day What-If Coach**, **Hybrid Quick Boost**, **Timed Operating Modes**, **Dual-Edition In-App User Guide (`?`)**, **Wall-Tablet Kiosk Mode** (`?kiosk=1`), native QR scanner, WCAG 2.1 AA accessibility, and offline-ready PWA (`sw.js`).
- **Battle-Tested Safety, Security & Matter-Optional Packaging:** Unconditional Priority 0 `frost_guard` floor, dwell-time guard, cookie-only `HttpOnly` HMAC auth, HA Add-on Ingress lock-down (`thermostat_driver: "auto"` & optional `matter_ws_url`), single-container Docker Compose (`docker compose up -d`) with optional `--profile matter` for Matter-over-Thread, DNS-pinned SSRF & RFC 1918 local-bridge protection, atomic `restore_stage` `UHBK3` AES-256-GCM NDJSON backups, `/healthz` (`thermostatConnected`), Prometheus `/metrics`, 13-check `npm run audit:live`, static architectural/contract/currency lint guardrails, and `>= 80%` line / `>= 70%` branch CI coverage gate.

---

## System Architecture

```mermaid
flowchart LR
  subgraph Hardware["Local Heating Hardware (Any Brand)"]
    Boiler["Boiler / Heat Pump / Electric\n(Gas · ASHP · Direct Electric)"]
    ThDev["Thermostats & TRVs\n(HA climate.* · Matter · MQTT · Demo)"]
    Bus["Direct Bus (Optional · 5 Protocols)\n(EMS-ESP · OpenTherm · eBUSd · HA · JSON)"]
    Boiler <-->|"Relay / Modulating"| ThDev
    Boiler <-->|"Digital Bus"| Bus
  end

  subgraph Host["Local Linux Host / Raspberry Pi / HA Add-on"]
    HUB["Hybrid ThermostatHub\n(Matter · HA · MQTT · Demo)"]
    MS["python-matter-server (Optional)\n--profile matter · 127.0.0.1:5580"]
    UH["Unbound Heat (Node.js 22)\nsrc/server.mjs · :8080"]
    CTL["SI Thermal Brain\n2R2C EKF · eMPC · VTT · FDD"]
    AN["Multi-Day Analytics Suite\n(GET /api/analytics & /api/history)"]
    DB[("SQLite WAL\ndata/thermostat.db")]
    LAN["Presence & Local Bridges\n(mDNS · ARP · MQTT · HA WS)"]
    HUB <-->|"Optional Matter WS"| MS
    UH <--> HUB
    UH <--> DB
    UH <--> CTL
    CTL <--> DB
    DB --> AN
    AN --> UH
    UH <--> LAN
  end

  subgraph External["Local Clients & Optional Feeds"]
    OM["Open-Meteo Weather\n(Worldwide Solar & Wind)"]
    MET["Global Meters & Tariffs\n(HA Energy · MQTT P1 · Nord Pool · Bright)"]
    PWA["Phone & Tablet PWA\n(4-Step Wizard · Everyday · Lab · Kiosk · £/€/$/°F)"]
  end

  HUB <-->|"HA / Matter / MQTT"| ThDev
  Bus <-->|"HTTP / MQTT / HA"| UH
  UH --> OM
  UH <--> MET
  PWA <-->|"HTTP + SSE"| UH
```

---

## Quick Start

### Prerequisites
- Linux host, Raspberry Pi, Docker host, or Home Assistant OS on your local network
- **Node.js 22+** (for native `node:sqlite` and `WebSocket`) — or **Docker** (pre-built multi-arch `amd64` / `arm64` image)
- Optional **Matter Server** (`--profile matter`) only if using direct Matter-over-Thread thermostats (not needed for Home Assistant `climate.*`, MQTT/Zigbee2MQTT/ESPHome, or Demo Mode!)

### 1. Choose Your Deployment Method

#### Option A: Docker Compose (Fastest, Pre-Built Multi-Arch `amd64` / `arm64`)
```bash
git clone https://github.com/rayan-azhari/Unbound-Heat.git
cd Unbound-Heat
# Single lightweight container (Home Assistant climate.*, MQTT / Zigbee2MQTT / ESPHome, or Demo Mode):
docker compose up -d

# Or include python-matter-server for direct Matter-over-Thread thermostats:
docker compose --profile matter up -d
```
Then open `http://<host-lan-ip>:8080` on your phone or laptop and follow the **4-Step Setup Wizard** (connect Home Assistant, Matter, MQTT, or start Demo Mode in one tap).

#### Option B: Home Assistant Add-on (2-Click Install, Matter-Optional)
1. In Home Assistant, go to **Settings → Add-ons → Add-on Store → ⋮ → Repositories**.
2. Add `https://github.com/rayan-azhari/Unbound-Heat`.
3. Install **Unbound Heat** (default `thermostat_driver: "auto"` discovers Home Assistant `climate.*` entities automatically via `SUPERVISOR_TOKEN` with zero Matter server required; set `matter_ws_url` only if also using Matter), start it, and click **Open Web UI**.

#### Option C: Direct Linux Host (`start.sh`)
```bash
git clone https://github.com/rayan-azhari/Unbound-Heat.git
cd Unbound-Heat
./start.sh
```
*(You can also commission Matter devices from the terminal anytime via `node matter_cli.mjs commission <11-DIGIT-MATTER-CODE>`.)*

### 2. Install the Standalone Mobile PWA
- **Recommended (Standalone App, Home & Away):** Enable **HTTPS Certificates** in Tailscale Admin, trust `tailscale0` on your firewall if needed, run `tailscale serve --bg 8080`, then open `https://<your-host>.<your-tailnet>.ts.net` on your phone and tap **Settings → Install Unbound Heat App** (or Chrome's **Install app**).
- **Local Wi-Fi fallback:** Open `http://<host-lan-ip>:8080` in any browser on your LAN (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for Chrome's local standalone flag).

### 3. Complete the 4-Step Setup Wizard
1. **Thermostat:** Discover Home Assistant `climate.*` entities, scan/enter a Matter QR/pairing code, connect an MQTT/Zigbee2MQTT/ESPHome device, or try **Demo Mode**.
2. **Heating System & Home:** Pick Gas Boiler, Heat Pump, or Direct Electric with a generic auto-learn or brand preset, floor area (`m²`), and wall type.
3. **Optional Live Bridges:** Connect a 5-protocol Boiler/Heat-Pump Bus or local Smart Meter (`HA Energy`, `Generic MQTT`, `UK Bright`), or skip in 1 tap.
4. **Location, Units & Tariff:** Search any city or postcode worldwide to auto-suggest timezone, currency (`£`/`€`/`$`/`CHF`/`kr`), `°C`/`°F`, and tariff type.

---

## Project Structure

```text
Unbound-Heat/
├── src/
│   ├── config.mjs                     # Default schema, strict validation, secret redaction & deepMerge
│   ├── units.mjs                      # Shared multi-currency (£/€/$/CHF/kr/custom), °C/°F formatting & country locale suggestions
│   ├── db.mjs                         # SQLite WAL store, demo reset & streaming AES-256-GCM UHBK3 backups
│   ├── thermostat-hub.mjs             # Composite hybrid ThermostatHub multiplexing Matter, HA, MQTT & Demo via integer nodeIds
│   ├── thermostat-utils.mjs           # Shared 15s write-echo tracker, °F<->°C conversion & capability quantization helpers
│   ├── ha-climate-driver.mjs          # Bidirectional Home Assistant climate.* & sensor.* driver (100+ brands)
│   ├── mqtt-climate-driver.mjs        # Zero-dep MQTT thermostat & sensor driver (Zigbee2MQTT, ESPHome, Shelly, generic JSON)
│   ├── simulated-thermostat-driver.mjs # Opt-in in-memory 2R2C room + boiler Demo Mode sandbox driver
│   ├── matter-client.mjs              # Resilient multi-room Matter WS client, QR/code pairing, heartbeat & override detection
│   ├── weather.mjs                    # Open-Meteo worldwide client, directional wind loss & tilted facade solar model
│   ├── presence.mjs                   # Multi-layer Wi-Fi phone presence tracker (pure-JS mDNS, TCP/62078, ARP, ping) & LAN scanner
│   ├── notifications.mjs              # SSRF-safe push dispatcher (ntfy.sh, Telegram, Discord / webhooks) with locale formatting
│   ├── energy.mjs                     # Dew-point physics, 3-regime boiler modulation, heat-pump COP, HA dynamic tariffs & ToU
│   ├── physics-learner.mjs            # 2-node cooldown Bayesian MAP wind regression & 7-stage recursive closed-loop calibration
│   ├── ekf-2r2c.mjs                   # Continuous-discrete 2R2C Grey-Box EKF-MLE, dynamic internal gains & 95% CI
│   ├── hygrothermal.mjs               # Dynamic cold-wall VTT Mould Growth Index (Ojanen 2010) & Operative Temp T_op boost
│   ├── empc.mjs                       # Capability-aware 12-24h Receding-Horizon eMPC (stepC/controlStyle, BB-SPG, presets & batching)
│   ├── fdd.mjs                        # Multi-fuel gas disaggregation (Space/DHW/Hob/Standby) & 5 CUSUM fault detectors
│   ├── occupancy-learner.mjs          # 96-slot weekday/weekend occupancy histograms & opt-in predictive arrival pre-heat
│   ├── mqtt-client.mjs                # Lean zero-dependency pure-JS MQTT 3.1.1 client over node:net/node:tls
│   ├── boiler-bus.mjs                 # Unified 5-protocol boiler/HP bus (EMS-ESP, OpenTherm, eBUSd, HA, Generic JSON) + live COP
│   ├── local-meter.mjs                # HA Energy, Generic MQTT (P1/DSMR/Shelly), Glow CAD 10s, Octopus GraphQL & Solar PV dump
│   ├── ha-bridge.mjs                  # Home Assistant bridge (SUPERVISOR_TOKEN/LLAT): callService, entity discovery, WS 0s contacts & presence
│   ├── smart-meter.mjs                # UK Bright / Glowmarkt DCC sync, gap lookback, hybrid watermarks & reconciliation
│   ├── grid.mjs                       # Dual-provider grid carbon intensity (UK NESO + global HA carbon sensor) & thermal shifting
│   ├── insights.mjs                   # Schedule suggestions, Optimal Settings Advisor, HDD, Tariff Replay, 30d What-If & analytics
│   ├── automation.mjs                 # Multi-room priority engine, frost guard, Follow-Me, eMPC orchestration & Demo reset
│   └── server.mjs                     # Zero-dependency HTTP/SSE server, cookie auth, HA Ingress, /healthz, /metrics & REST API
├── public/
│   ├── index.html                     # 4-Step Setup Wizard, Demo banner, Everyday / Thermal Lab PWA shell & universal Settings
│   ├── styles.css                     # Dynamic System/Light/Dark WCAG AA UI + Wall-Tablet Kiosk 2-column layout
│   ├── app.js                         # Accessible rotary SVG dial (°C/°F), resilient SSE, 4-Step Wizard & Settings
│   ├── js/*.mjs                       # Zero-build ES modules (units, analytics-charts, chart, dial, modal, predictive-timeline, room-grid, status-adapter, backup-io, roving-a11y, kiosk, qr-scanner, user-guide)
│   ├── manifest.json                  # Standalone WebAPK manifest (orientation: any for wall tablets) and Boost shortcut
│   ├── sw.js                          # Service worker precaching all static assets & ES modules (incl. units.mjs)
│   └── icon*.{svg,png}                # Vector and PNG app icons (192, 512, maskable, apple-touch-icon)
├── scripts/
│   ├── lint.mjs                       # Zero-dependency syntax, JSON, secret-hygiene, help/DOM/API/SW/currency parity & arch linter
│   └── audit-live.mjs                 # Read-only 13-check live runtime, physics, eMPC, FDD & API-UI contract auditor (all drivers)
├── tests/
│   ├── fixtures/                      # Sanitized real-world EMS-ESP & Glowmarkt DCC fixtures
│   └── *.test.mjs                     # Native node:test suite covering drivers, 5-protocol bus, global energy/units, physics, eMPC & UI
├── docs/
│   ├── USER_GUIDE.md                  # Plain-English everyday homeowner manual (synced with in-app Guide)
│   ├── THERMAL_LAB_GUIDE.md           # Thermal Lab feature-by-feature physics, equations & thresholds guide
│   ├── ARCHITECTURE.md                # System design, Hybrid ThermostatHub, priority stack, SQLite schema & REST API spec
│   ├── THERMAL_MODEL.md               # Physics equations, boiler condensing maths, heat-pump COP, 2R2C EKF & eMPC
│   ├── DEPLOYMENT.md                  # 4-step setup, HA add-on, Docker Compose (--profile matter), systemd & Pi migration
│   ├── ROADMAP.md                     # Shipped milestones plus future enhancements
│   └── screenshots/                   # Mobile PWA preview screenshots
├── .github/
│   ├── FUNDING.yml                    # Ko-fi sponsor integration
│   └── workflows/ci.yml               # GitHub Actions CI and multi-arch GHCR container publish
├── unbound-heat/                      # Home Assistant Add-on package (config.yaml, DOCS.md, CHANGELOG.md, icons)
├── repository.yaml                    # Home Assistant Add-on repository manifest
├── matter_cli.mjs                     # Standalone CLI for Matter commissioning and inspection
├── start.sh                           # Local launcher for optional Docker Matter server and Node engine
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
