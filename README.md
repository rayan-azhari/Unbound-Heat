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

| Control (Dark Mode) | Control (Light Mode) | Insights & Learned Physics | 24-Hour Schedule |
| :---: | :---: | :---: | :---: |
| ![Control Dark](docs/screenshots/control-dark.png) | ![Control Light](docs/screenshots/control-light.png) | ![Insights](docs/screenshots/insights-dark.png) | ![Schedule](docs/screenshots/schedule-dark.png) |

---

## Highlights

- **100% Local Matter-over-Thread Control:** Talks directly to your thermostat over IPv6 through your existing Thread Border Router (such as a tado° Wireless Receiver X or Bridge X). No cloud API quotas and no extra hub purchase required.
- **In-App Matter Pairing Wizard & Multi-Room / TRV Support:** Pair your first thermostat or add extra bedroom radiator valves (TRVs) directly from your phone browser with no terminal commands required. Supports per-room temperature offsets, independent boosts, manual holds, and per-room open-window detection.
- **Interactive Mobile-First Standalone PWA:** Accessible rotary touch thermostat dial (`role="slider"` + keyboard support + scroll-safe drag threshold) with ambient state lighting, **Why Is It Heating?** step-by-step decision drawer, **Tomorrow Override** selector, interactive **Boiler Flow Temp Simulator**, collapsible Settings with sticky Save/Discard bar, dynamic **System / Light / Dark** theme, Home Assistant Ingress relative paths, live SSE (`ping` + exponential backoff), unified dual-axis **Climate & Boiler Activity** chart, contextual `i` help guides, streamed CSV export (formula-injection safe), optional **AES-256-GCM encrypted backup/restore**, and an Android long-press Boost shortcut.
- **Security & Observability:** Priority 0 `frost_guard` safety floor, optional `HttpOnly` HMAC session-cookie auth (`UNBOUND_HEAT_TOKEN`), `Host` allowlist + CSP headers, SSRF-safe notifications with persisted cooldowns, `GET /healthz`, Prometheus `GET /metrics`, `GET /api/diagnostics`, non-root `USER node` Docker image with dropped capabilities, and a `>= 80%` `src/` line-coverage CI gate.
- **Home Assistant Add-on & Pre-Built Multi-Arch Docker Images:** Install in two clicks from the Home Assistant Add-on Store or pull `ghcr.io/rayan-azhari/unbound-heat:latest` on `amd64` and `arm64` (Raspberry Pi).
- **Wi-Fi Presence & Pre-Arrival GPS Webhook:** Three-layer household phone detection (UDP wake nudges, ICMP ping, kernel ARP, and mDNS) with a configurable away grace period, 1-click LAN scanner, and a scoped `POST /api/presence/arriving` webhook for iOS Shortcuts, Android Tasker, and OwnTracks.
- **Follow-Me Active Sensor Steering & Dated Holiday Return:** Discovers both Matter thermostats/TRVs and passive Matter temperature sensors (`0x0402`), letting day/night room sensors or multi-room averages steer a single master boiler zone, alongside dated Holiday return pre-heating.
- **Physics-Informed Thermal Model, Coast-In & Self-Learning:** Models flat floor area, BS EN 442 $\Delta T_{\ln}$ boiler flow-temperature scaling, Gross (HHV) condensing efficiency, directional wind-infiltration loss, West-wall solar anti-overshoot, thermal-inertia coast-in, and online heat-up/cool-down/overshoot learning in SQLite with unlimited data retention.
- **Transparent Schedule Suggestions & Maintenance Care:** Analyses recurring manual boosts and overrides to propose 1-tap schedule refinements (never silently rewriting your schedule), and tracks annual Gas Safe boiler service dates plus cumulative runtime radiator-bleed checks.
- **UK Smart Meter Integration (Hildebrand Bright / DCC), Gas Cost & 3-Band ToU:** Connects to any UK SMETS2/SMETS1 supplier (EDF, British Gas, E.ON, Octopus, etc.) via Hildebrand Bright's free Glowmarkt DCC API to pull half-hourly metered gas and electricity `kWh`, price electricity across 3-band Green / Amber / Red ToU tariffs, auto-calibrate `boilerOutputKw`, and compute your home's empirical Heat Transfer Coefficient (`W/K`), alongside Fixed, Octopus Tracker, Agile, and Cosy tariffs and UK National Grid ESO Carbon Intensity.
- **Open Window Detection (Temperature + Humidity Fusion):** Combines rapid temperature drops with simultaneous humidity shifts (`>= 0.35 °C` + `|ΔRH| >= 2.5%`, or `0.60 °C` pure drop) to pause the boiler in 2 to 3 minutes, seeded from SQLite across restarts, and resumes early once the room stabilises and warms back up.
- **Boiler Fault Watchdog & Air Health Monitor:** Detects stalled heating runs (calling for heat 45+ minutes with negligible rise), monitors Matter/Thread reachability and battery health (`0/47/14`), and calculates real-time indoor dew point (Alduchov & Eskridge 1996) and cold-wall condensation/mould risk (BS EN ISO 13788 / BRE IP 1/06).
- **Push Notifications & Weekly Digest:** Zero-dependency alerts via **ntfy.sh**, **Telegram Bot**, or **Discord / generic JSON webhooks** with per-event toggles, cooldown deduplication, Sunday evening weekly digests, and an in-app **Send Test Alert** button.
- **Manual Override Respect & Restart Resilience:** Detects when someone adjusts the wall thermostat or vendor app, holds cleanly without fighting back, and persists active Boost, Manual Hold, and Open Window timers in SQLite across restarts.
- **Zero External npm Dependencies:** Built entirely on Node.js 22 native modules (`node:http`, `node:sqlite`, native `WebSocket`, `fetch`, `node:test`).

---

## System Architecture

```mermaid
flowchart LR
  subgraph Hardware["Local Heating Hardware"]
    Boiler["Condensing Gas Boiler"]
    TBR["Thread Border Router\n(e.g. tado° Wireless Receiver X)"]
    Thermostat["Matter Thermostat\n(e.g. tado° Sensor X)"]
    Boiler <-->|"Relay / Control"| TBR
    TBR <-->|"Thread 1.3 Mesh"| Thermostat
  end

  subgraph Host["Local Linux Host / Raspberry Pi"]
    MS["python-matter-server\n(Docker --network=host)\nws://127.0.0.1:5580/ws"]
    UH["Unbound Heat (Node.js 22)\nsrc/server.mjs · :8080"]
    DB[("SQLite WAL\ndata/thermostat.db")]
    LAN["Wi-Fi Presence\n(ping · ARP · mDNS)"]
    UH <-->|"Matter WS"| MS
    UH <--> DB
    UH --> LAN
  end

  subgraph Clients["Clients & Weather"]
    OM["Open-Meteo API\n(Free Local Weather)"]
    PWA["Phone & Desktop PWA\n(LAN / Tailscale)"]
  end

  MS <-->|"Matter IPv6/UDP 5540"| Thermostat
  UH --> OM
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
│   ├── config.mjs            # Default schema and recursive deepMerge helper
│   ├── db.mjs                # SQLite WAL store (readings, events, thermal samples, runtime state)
│   ├── matter-client.mjs     # Multi-room Matter WebSocket client, pairing, external override detection
│   ├── weather.mjs           # Open-Meteo client and directional wind / West-wall solar exposure model
│   ├── presence.mjs          # Multi-layer Wi-Fi phone presence tracker and live LAN scanner
│   ├── notifications.mjs     # Push notification dispatcher (ntfy.sh, Telegram, Discord / JSON webhooks)
│   ├── energy.mjs            # Dew-point / mould-risk physics, gas/standing/aux cost, Octopus & 3-band ToU tariffs
│   ├── smart-meter.mjs       # UK Bright / Glowmarkt DCC smart meter client, boiler kW calibration & empirical HTC
│   ├── grid.mjs              # UK National Grid ESO Carbon Intensity client and thermal-mass shifting
│   ├── insights.mjs          # Transparent schedule suggestion learner and boiler maintenance tracker
│   ├── automation.mjs        # Multi-room priority engine, Follow-Me, coast-in, holiday return, watchdogs, learner
│   └── server.mjs            # Zero-dependency HTTP/SSE API server, CSV/backup endpoints, HA options loader, PWA host
├── public/
│   ├── index.html            # Mobile-first PWA shell (pairing wizard, room tabs, contextual help, 4 main views)
│   ├── styles.css            # Dynamic System/Light/Dark adaptive UI
│   ├── app.js                # Rotary SVG dial, dual-axis chart toggles, resilient SSE handoff, theme & PWA installer
│   ├── manifest.json         # Standalone WebAPK manifest and Boost shortcut
│   ├── sw.js                 # Service worker
│   └── icon*.{svg,png}       # Vector and PNG app icons (192, 512, maskable, apple-touch-icon)
├── scripts/
│   └── lint.mjs              # Zero-dependency syntax, JSON, and code hygiene linter
├── tests/
│   └── unbound-heat.test.mjs # Native node:test unit, security, and HTTP integration suite (44 tests)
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
npm run lint    # Syntax checks, JSON validation, and static hygiene checks
npm test        # Unit and integration tests (node:test)
npm run check   # Both lint and test
```

Every push and tag runs `.github/workflows/ci.yml`:
1. **`lint-and-test`** on Node.js 22 (`npm run lint` and `npm test`)
2. **`docker-publish`** building and publishing multi-architecture (`linux/amd64`, `linux/arm64`) images to `ghcr.io/rayan-azhari/unbound-heat`

---

## Detailed Documentation

- **[Architecture & API Reference](docs/ARCHITECTURE.md):** Component interactions, Matter attribute map, override echo filtering, priority stack, SQLite schema, and REST/SSE API.
- **[Thermal Physics & Learning Methodology](docs/THERMAL_MODEL.md):** EN 442 radiator output scaling, condensing efficiency curve, directional wind-chill model, solar gain anti-overshoot, adaptive pre-heating, dew-point condensation physics, gas cost estimation, and rolling thermal rate learning.
- **[Deployment & Operations Guide](docs/DEPLOYMENT.md):** In-app Matter pairing, Home Assistant Add-on setup, Docker Compose, systemd user service, Tailscale HTTPS standalone PWA install, push notifications setup, and zero-re-pairing migration to a Raspberry Pi.
- **[Product Roadmap](docs/ROADMAP.md):** Planned UK smart meters, outdoor dew-point ventilation, boiler pipe sensors / EMS-ESP, calendar automation, and MQTT enhancements.

---

## Support the Project

If Unbound Heat saves you money on heating subscriptions or gas bills, you can support ongoing development on Ko-fi:

[![Support on Ko-fi](https://img.shields.io/badge/Buy%20me%20a%20coffee%20on-Ko--fi-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/rayanazhari)

---

## Licence

[MIT](LICENSE)
