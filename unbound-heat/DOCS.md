# Unbound Heat Home Assistant Add-on

Unbound Heat (`v3.5.1`) connects directly to your existing Home Assistant **Matter Server** add-on over local WebSockets to deliver 100% local, zero-dependency smart heating optimization: a **2R2C `TiTeRia` Grey-Box EKF-MLE Thermal Digital Twin** (with two-layer dynamic internal gains from a learned 24h SMETS2 electricity profile + online-only 3-state disturbance observer `q_dist_kw`, `τ_rad = 10 min` hydronic radiator-lag smoothing for direct boiler buses, 0h-lag boiler-backed offline learning, wall-class envelope mass separation, telescoping 2-node storage balance, and unconstrained Laplace Fisher 95% credible intervals), **Mode- & Override-Aware 12–24h Receding-Horizon Economic MPC (eMPC)** with integrated Operative Cold-Wall Comfort Boost, hysteresis-stabilized relay-TPI coast-down shutoff & steady-hold anti-chatter cap, Shadow Mode, and 3 plain-English presets (`Eco Saver`, `Balanced`, `Comfort First`), **Timed Operating Modes** (keep Eco or Off active for `1h`–`6h`, until the next schedule block, or a custom date/time before auto-resuming Auto), **Ojanen (2010) VTT Mould Growth Index & Party-Wall Operative Comfort**, **CUSUM Fault Diagnostics & 7-Day Multi-Fuel Gas Disaggregation** (with hardware `heat_starts` short-cycling & boiler-bus `passing_trv` awareness), **Probabilistic Occupancy Learning**, **3-Regime Condensing Boiler Modulation, Live Boiler-Bus CH/DHW Consumption & UK Smart Meter (Bright / DCC)** auto-healing reconciliation (with 0h-lag live Boiler Bus fallback while DCC lags), **Hybrid Physics-Adaptive Quick Boost**, **Optimal Settings Advisor** (ranked zero-comfort-loss cost plan with 1-tap apply & 14-day snooze), **Everyday vs. Thermal Lab, Built-In Dual-Edition User Guide (`?`) & Wall-Tablet Kiosk (`?kiosk=1`) PWA**, and end-to-end **Local Hardware & Ecosystem Bridges** (pure-JS MQTT 3.1.1, closed-loop EMS-ESP/OpenTherm boiler bridge with Live Boiler Telemetry cards incl. condensing flue temperature, live Space Heating & Hot Water cost tracking, physical EMS bus disconnect alerts, 30s rich counter persistence, UI Min/Max Flow bounds, and retryable hardware fail-safe reset, Glow CAD 10s MQTT persistence, Octopus GraphQL gas & electricity sync, Solar PV thermal dumping, and Home Assistant `/api/websocket` 0-second binary window contact shutoff & presence fusion with 60-minute outage auto-expiry).

## Prerequisites

1. Install and start the official **Matter Server** add-on in Home Assistant.
2. Commission your Matter-over-Thread thermostat(s) either via Home Assistant or directly inside Unbound Heat's built-in pairing wizard (supports 11/21-digit codes, `MT:...` QR payloads, and native camera QR scanning).

## Configuration

| Option | Default | Description |
| :--- | :--- | :--- |
| `port` | `8080` | HTTP port for the Unbound Heat web UI and REST/SSE API (keep `8080` for Ingress) |
| `matter_ws_url` | `ws://127.0.0.1:5580/ws` | WebSocket URL of your Matter Server add-on |
| `api_token` | `""` (disabled) | Optional access token enabling `HttpOnly` session-cookie login and Bearer auth on `/api/*` and `/metrics` (`GET /healthz` stays unauthenticated) |
| `allowed_hosts` | `""` | Optional comma-separated Host header allowlist for reverse proxies / custom LAN hostnames |

Home Assistant **Ingress** (`ingress: true`, `ingress_port: 8080`) and **Core API access** (`homeassistant_api: true`) are enabled out of the box with relative asset and API paths, supporting both local LAN and Nabu Casa Ingress `Host` / `X-Forwarded-Host` routing seamlessly. In add-on mode, direct non-Ingress LAN connections to port `8080` are locked down unless `api_token` authentication succeeds (only the Home Assistant Supervisor Ingress proxy `172.30.32.2` is trusted), and Wi-Fi presence detection uses Unbound Heat's built-in pure-JS mDNS + ARP/TCP probes without requiring D-Bus.

## First-Time Setup

1. Start the add-on and click **Open Web UI** (port `8080`).
2. If no thermostats are paired yet, use the in-app **First-Time Setup** wizard to pair your Matter thermostat or radiator valve (TRV) with its 11-digit, 21-digit, or `MT:...` QR code.
3. Open **Settings** to configure your location postcode/city, boiler flow temperature, home floor area, Wi-Fi presence phones, gas and 3-band ToU electricity tariffs, optional UK Smart Meter (Hildebrand Bright / DCC) sync, push notifications (`ntfy.sh`, Telegram, or Discord/JSON webhook), and optional **Local Hardware & Ecosystem Bridges** — when enabling the **Home Assistant Bridge** inside the add-on, leave URL and Token blank to automatically authenticate via `SUPERVISOR_TOKEN` for 0-second binary window contact shutoff!
4. Toggle **Everyday / Thermal Lab** in the header to switch between the calm daily thermostat view and deep 2R2C EKF, eMPC Shadow/Active, VTT Mould, CUSUM FDD, and 30-Day What-If Coach panels, or open `?kiosk=1` for Wall-Tablet Kiosk Mode.
5. For tado° X users, set *Manual control on tado° device* to **Until ended by user** in the tado° app so built-in schedules never override Unbound Heat.
