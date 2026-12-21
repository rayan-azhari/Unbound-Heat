# Unbound Heat Home Assistant Add-on

Unbound Heat (`v3.0.0`) connects directly to your existing Home Assistant **Matter Server** add-on over local WebSockets to deliver 100% local, zero-dependency smart heating optimization: a **2R2C Grey-Box EKF-MLE Thermal Digital Twin**, **12–24h Receding-Horizon Economic MPC (eMPC)** with Shadow Mode and 3 plain-English presets (`Eco Saver`, `Balanced`, `Comfort First`), **VTT Mould Growth Index & Operative Cold-Wall Comfort**, **CUSUM Fault Diagnostics & 7-Day Multi-Fuel Gas Disaggregation**, **Probabilistic Occupancy Learning**, **3-Regime Condensing Boiler Modulation & UK Smart Meter (Bright / DCC)** reconciliation, **Everyday vs. Thermal Lab & Wall-Tablet Kiosk (`?kiosk=1`) PWA**, and optional **Local Hardware & Ecosystem Bridges** (pure-JS MQTT 3.1.1, EMS-ESP/OpenTherm boiler bus, Glow CAD 10s MQTT, Octopus GraphQL, Solar PV thermal dumping, and Home Assistant 0-second binary window contact sensors).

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

Home Assistant **Ingress** (`ingress: true`, `ingress_port: 8080`) and **D-Bus** (`dbus: true`) are enabled out of the box with relative asset and API paths so you can open Unbound Heat directly from the Home Assistant sidebar and use mDNS/ARP Wi-Fi presence detection.

## First-Time Setup

1. Start the add-on and click **Open Web UI** (port `8080`).
2. If no thermostats are paired yet, use the in-app **First-Time Setup** wizard to pair your Matter thermostat or radiator valve (TRV) with its 11-digit, 21-digit, or `MT:...` QR code.
3. Open **Settings** to configure your location postcode/city, boiler flow temperature, home floor area, Wi-Fi presence phones, gas and 3-band ToU electricity tariffs, optional UK Smart Meter (Hildebrand Bright / DCC) sync, push notifications (`ntfy.sh`, Telegram, or Discord/JSON webhook), and optional **Local Hardware & Ecosystem Bridges** — when enabling the **Home Assistant Bridge** inside the add-on, leave URL and Token blank to automatically authenticate via `SUPERVISOR_TOKEN` for 0-second binary window contact shutoff!
4. Toggle **Everyday / Thermal Lab** in the header to switch between the calm daily thermostat view and deep 2R2C EKF, eMPC Shadow/Active, VTT Mould, CUSUM FDD, and 30-Day What-If Coach panels, or open `?kiosk=1` for Wall-Tablet Kiosk Mode.
5. For tado° X users, set *Manual control on tado° device* to **Until ended by user** in the tado° app so built-in schedules never override Unbound Heat.
