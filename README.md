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

## Highlights

- **100% Local Matter-over-Thread Control:** Talks directly to your thermostat over IPv6 through your existing Thread Border Router (such as a tado° Wireless Receiver X or Bridge X), with `matter-server` bound strictly to loopback (`127.0.0.1:5580`). No cloud API quotas and no extra hub purchase required.
- **In-App Matter Pairing Wizard & Multi-Room / TRV Support:** Pair your first thermostat or add extra bedroom radiator valves (TRVs) directly from your phone browser (11/21-digit codes or `MT:...` QR payloads) with no terminal commands required. Supports per-room temperature offsets, independent boosts, manual holds, hydraulic balance diagnostics, and per-room open-window detection.
- **Interactive Mobile-First Standalone PWA:** Accessible rotary touch thermostat dial (`role="slider"` + keyboard support + scroll-safe drag threshold) with ambient state lighting, **Why Is It Heating?** step-by-step decision drawer, **Tomorrow Override** selector, interactive **Boiler Flow Temp Simulator**, collapsible Settings with sticky Save/Discard bar, dynamic **System / Light / Dark** theme, Home Assistant Ingress relative paths, live SSE (`ping` + exponential backoff), unified dual-axis **Climate & Boiler Activity** chart with **`‹ Today · Date ›` day-stepper navigation**, contextual `i` help guides, streamed CSV export (formula-injection safe), optional **AES-256-GCM encrypted backup/restore**, and an Android long-press Boost shortcut.
- **Security & Observability:** Priority 0 `frost_guard` safety floor, optional `HttpOnly` HMAC session-cookie auth (`UNBOUND_HEAT_TOKEN`), `Host` allowlist + CSP headers, SSRF-safe notifications with persisted cooldowns, `GET /healthz`, Prometheus `GET /metrics`, `GET /api/diagnostics`, non-root `USER node` Docker image with dropped capabilities, SHA-pinned CI actions, and a `>= 80%` `src/` line-coverage CI gate.
- **Home Assistant Add-on & Pre-Built Multi-Arch Docker Images:** Install in two clicks from the Home Assistant Add-on Store or pull `ghcr.io/rayan-azhari/unbound-heat:latest` on `amd64` and `arm64` (Raspberry Pi).
- **Wi-Fi Presence & Pre-Arrival GPS Webhook:** Three-layer household phone detection (UDP wake nudges, ICMP ping, kernel ARP, and parseable `avahi-browse -p` mDNS) with a configurable away grace period, 1-click LAN scanner, and a scoped `POST /api/presence/arriving` webhook for iOS Shortcuts, Android Tasker, and OwnTracks.
- **Follow-Me Active Sensor Steering & Dated Holiday Return:** Discovers both Matter thermostats/TRVs and passive Matter temperature sensors (`0x0402`), letting day/night room sensors or multi-room averages steer a single master boiler zone, alongside dated Holiday return pre-heating.
- **Physics-Informed Thermal Model, Optimal Stop, Coast-In & Self-Learning:** Models flat floor area, BS EN 442 $\Delta T_{\ln}$ boiler flow-temperature scaling, Gross (HHV) condensing efficiency, directional wind-infiltration loss, vertical facade tilted solar irradiance (`global_tilted_irradiance`), latched adaptive pre-heating (using learned winter baselines without double-counting cold/wind penalties), **Optimal Stop** pre-setback coast-off, **Summer Overheating & Night-Purge Cooling Advisor (CIBSE TM59)**, hysteresis-latched thermal-inertia coast-in, and online heat-up/cool-down/overshoot learning in SQLite with unlimited data retention.
- **Transparent Schedule Suggestions & Maintenance Care:** Analyses recurring manual boosts and overrides (`>= 3` distinct days) to propose 1-tap schedule refinements (protecting cooler Night setback blocks and never silently rewriting your schedule), tracks annual Gas Safe boiler service dates and cumulative runtime radiator checks, and offers an opt-in monthly **Summer TRV Anti-Seize Valve Exercise**.
- **UK Smart Meter Integration (Hildebrand Bright / DCC), 3-Regime Boiler Modulation & Closed-Loop Adaptive Physics:** Connects to any UK SMETS2/SMETS1 supplier (EDF, British Gas, E.ON, Octopus, etc.) via Hildebrand Bright's free Glowmarkt DCC API (30-minute auto-sync plus direct **Sync Now** and **Recalibrate** buttons in Insights) to pull half-hourly metered gas and electricity `kWh`, model **3-regime condensing boiler modulation** (datasheet presets for Worcester Bosch Greenstar 4000/8000, Vaillant ecoTEC, Viessmann Vitodens, Ideal Logic, Baxi 800; Relay TPI vs OpenTherm/EMS; cold-start ramp, TPI warm-up, and RC steady-state maintenance), display **Green / Amber / Red ToU electricity stacked bars** and aligned **Metered vs Estimated Gas** reconciliation bars, disaggregate space heating vs DHW & gas hob/oven, and run a **7-stage recursive physics learner (`src/physics-learner.mjs`)** with 2-node cooldown Bayesian MAP wind regression, 1-hour anti-aliased calm HTC calibration, cold-start ramp & TPI band adaptation, weekday/weekend non-heating baselines, and live model convergence telemetry.
- **Open Window Detection (Temperature + Humidity Fusion):** Combines rapid temperature drops with simultaneous negative humidity shifts (`>= 0.35 °C` + `ΔRH <= -2.5%`, filtering out rising bathroom/kettle steam, or `0.60 °C` pure drop) to pause the boiler in 2 to 3 minutes, seeded from SQLite across restarts and newly discovered rooms, and resumes early once the room stabilises and warms back up.
- **Boiler Fault Watchdog & Psychrometric Air Health Monitor:** Detects stalled heating runs (calling for heat 45+ minutes with negligible rise), monitors Matter/Thread reachability and battery health (`0/47/14`), calculates real-time indoor and outdoor dew points (Alduchov & Eskridge 1996) plus cold-wall condensation/mould risk (BS EN ISO 13788 / BRE IP 1/06) adapted to your **Wall Construction** (`Insulated`, `Solid Brick`, or `Uninsulated Solid Concrete`), and only recommends opening windows when outdoor air is genuinely drier in absolute terms (`T_dew,out < T_dew,in - 1.5 °C`).
- **Push Notifications & Weekly Digest:** Zero-dependency alerts via **ntfy.sh**, **Telegram Bot**, or **Discord / generic JSON webhooks** with per-event toggles, cooldown deduplication, Sunday evening weekly digests, and an in-app **Send Test Alert** button.
- **Manual Override Respect & Restart Resilience:** Detects when someone adjusts the wall thermostat or vendor app, holds cleanly without fighting back, and persists active Boost, Manual Hold, and Open Window timers in SQLite across restarts.
- **Zero External npm Dependencies:** Built entirely on Node.js 22 native modules (`node:http`, `node:sqlite`, native `WebSocket`, `fetch`, `node:test`).

---

## System Architecture

```mermaid
flowchart LR
  subgraph Hardware["Local Heating Hardware"]
    Boiler["Condensing Gas Boiler\n(e.g. Worcester Bosch Greenstar)"]
    TBR["Thread Border Router\n(e.g. tado° Wireless Receiver X)"]
    Thermostat["Matter Thermostat / TRVs\n(e.g. tado° Sensor X)"]
    Boiler <-->|"Relay TPI / Modulating"| TBR
    TBR <-->|"Thread 1.3 Mesh"| Thermostat
  end

  subgraph Host["Local Linux Host / Raspberry Pi"]
    MS["python-matter-server\n(Docker --network=host)\nws://127.0.0.1:5580/ws (loopback)"]
    UH["Unbound Heat (Node.js 22)\nsrc/server.mjs · :8080"]
    PL["Closed-Loop Adaptive Physics\nsrc/physics-learner.mjs\n(2-Node MAP + 7-Stage Calibrator)"]
    DB[("SQLite WAL\ndata/thermostat.db")]
    LAN["Wi-Fi Presence\n(ping · ARP · mDNS)"]
    UH <-->|"Matter WS"| MS
    UH <--> DB
    UH <--> PL
    PL <--> DB
    UH --> LAN
  end

  subgraph External["Local Clients & Optional APIs"]
    OM["Open-Meteo Weather\n(Tilted Solar & Wind)"]
    DCC["UK Smart Meters & Grid\n(Bright DCC · ESO · Octopus)"]
    PWA["Phone & Desktop PWA\n(LAN / Tailscale HTTPS)"]
  end

  MS <-->|"Matter IPv6/UDP 5540"| Thermostat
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
- Standard Linux network tools: `ip` (`iproute2`), `ping`, `avahi-browse` (`avahi-utils`)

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
│   ├── presence.mjs          # Multi-layer Wi-Fi phone presence tracker (ARP, ping, avahi-browse -p) & LAN scanner
│   ├── notifications.mjs     # SSRF-safe push dispatcher (ntfy.sh, Telegram, Discord / webhooks) with persisted cooldowns
│   ├── energy.mjs            # Indoor/outdoor dew-point physics, 3-regime boiler modulation, split tariffs & 3-band ToU
│   ├── physics-learner.mjs   # 2-node cooldown Bayesian MAP wind regression & 7-stage recursive closed-loop calibration
│   ├── smart-meter.mjs       # UK Bright / Glowmarkt DCC sync, watermark trim, DHW split, kW calibration & HTC
│   ├── grid.mjs              # UK National Grid ESO Carbon Intensity client and thermal-mass shifting
│   ├── insights.mjs          # Schedule suggestions, HDD performance, tariff replay, overheating, hydraulic & valve care
│   ├── automation.mjs        # Multi-room priority engine, frost guard, pre-heat latch, Optimal Stop, coast-in & Follow-Me
│   └── server.mjs            # Zero-dependency HTTP/SSE server, session auth, /healthz, /metrics, diagnostics & CSV/backups
├── public/
│   ├── index.html            # Mobile-first PWA shell (pairing wizard, day-stepper, Why modal, flow sim, collapsible settings)
│   ├── styles.css            # Dynamic System/Light/Dark WCAG AA adaptive UI
│   ├── app.js                # Accessible rotary SVG dial, dual-axis chart, ToU bar, resilient SSE & PWA installer
│   ├── manifest.json         # Standalone WebAPK manifest and Boost shortcut
│   ├── sw.js                 # Service worker
│   └── icon*.{svg,png}       # Vector and PNG app icons (192, 512, maskable, apple-touch-icon)
├── scripts/
│   └── lint.mjs              # Zero-dependency syntax, JSON, secret-hygiene, help-parity, and SW asset linter
├── tests/
│   └── unbound-heat.test.mjs # Native node:test unit, security, mocked I/O, and HTTP integration suite (72 tests)
├── docs/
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
npm run lint          # Syntax checks, JSON/SW/help parity, bash -n, and secret-hygiene checks
npm test              # Unit and integration tests (node:test, 72 tests)
npm run test:coverage # Full test suite enforcing >= 80% line coverage across src/*.mjs
npm run check         # Both lint and test
```

Every push and tag runs `.github/workflows/ci.yml` (with SHA-pinned GitHub Actions):
1. **`lint-and-test`** on Node.js 22 (`npm run lint`, `package.json` vs Home Assistant add-on version parity check, and `npm run test:coverage` with an `80%` line-coverage gate)
2. **`docker-publish`** building and publishing multi-architecture (`linux/amd64`, `linux/arm64`) images to `ghcr.io/rayan-azhari/unbound-heat`

---

## Detailed Documentation

- **[Architecture & API Reference](docs/ARCHITECTURE.md):** Component interactions, closed-loop learning dataflow, Matter attribute map, override echo filtering, priority stack, SQLite schema, and REST/SSE API.
- **[Thermal Physics & Learning Methodology](docs/THERMAL_MODEL.md):** EN 442 radiator scaling, condensing efficiency curve, 3-regime boiler modulation, 2-node (2R2C) cooldown Bayesian MAP wind regression, 7-stage orthogonal recursive calibration, 1-hour SMETS2/TPI anti-aliasing, solar anti-overshoot, and dew-point condensation physics.
- **[Deployment & Operations Guide](docs/DEPLOYMENT.md):** In-app Matter pairing, Home Assistant Add-on setup, Docker Compose, systemd user service, Tailscale HTTPS standalone PWA install, UK Bright smart-meter & adaptive physics setup, push notifications, and zero-re-pairing migration to a Raspberry Pi.
- **[Product Roadmap](docs/ROADMAP.md):** Shipped release milestones plus planned Octopus Home Mini / Glow local MQTT bridges, flow/return pipe temperature probes, EMS-ESP / OpenTherm gateways, thermal scatter plots, `.ics` calendar sync, and DHW cylinder support.

---

## Support the Project

If Unbound Heat saves you money on heating subscriptions or gas bills, you can support ongoing development on Ko-fi:

[![Support on Ko-fi](https://img.shields.io/badge/Buy%20me%20a%20coffee%20on-Ko--fi-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/rayanazhari)

---

## Licence

[MIT](LICENSE)
