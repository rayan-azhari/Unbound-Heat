# Unbound Heat Home Assistant Add-on

Unbound Heat (`v4.0.0`) runs locally inside Home Assistant with **zero external npm dependencies** and works with **any thermostat brand, any boiler or heat pump, and any country's meters, tariffs, currency, and temperature units**:
- **Universal Hybrid `ThermostatHub`:** Connects natively to **Home Assistant `climate.*`** entities (auto-discovered via `SUPERVISOR_TOKEN` with zero Matter server required!), **Matter-over-Thread** thermostats/TRVs, **MQTT** (Zigbee2MQTT, ESPHome, Shelly, generic JSON), **Hybrid** multi-driver setups, or opt-in **Demo Mode** (2R2C simulator with 1-tap clean data reset), with shared write-echo detection (`manual_hold` vs. per-device `enforce` override authority) and automatic `°F ↔ °C` boundary conversion.
- **2R2C Grey-Box EKF-MLE Thermal Twin & Receding-Horizon eMPC:** Tracks fast room air, slow wall fabric, and dynamic internal gains, driving 12–24h receding-horizon Economic MPC (capability-aware `0.1/0.5/1.0°C` step quantization & `relay_tpi`/`relay_hysteresis`/`modulating` coast-down margins, Shadow Mode, 3 plain-English presets, integrated Operative Cold-Wall Comfort Boost), Ojanen (2010) VTT Mould Index, CUSUM Fault Diagnostics, Multi-Day Analytics Suite, Optimal Settings Advisor, and 30-Day What-If Coach.
- **5-Protocol Boiler & Heat-Pump Bus + Global Local Energy:** Supports **EMS-ESP**, **OpenTherm**, **eBUSd**, **Home Assistant Heat Source** (with live heat-pump COP), and **Generic JSON** bridges (read-only telemetry by default; opt-in Inverse-EN442 flow modulation with stale-telemetry fail-safe revert), plus local **HA Energy** & **Generic MQTT** smart meters (EU P1/DSMR, Shelly EM, Emporia, CT clamps), **HA Dynamic Tariff Sensors** (Nord Pool, ENTSO-E, Tibber, Amber Electric), **HA Carbon Sensors** (Electricity Maps), UK Bright/Octopus/NESO, and multi-currency (`£`/`€`/`$`/`CHF`/`kr`/custom) + UI `°C`/`°F` formatting.

## Prerequisites

1. **Home Assistant `climate.*` mode (Default when `matter_ws_url` is blank):** No extra add-ons required! Unbound Heat authenticates automatically via `SUPERVISOR_TOKEN` and lets you pick your `climate.*` entities in the 4-Step Setup Wizard.
2. **Matter-over-Thread / Hybrid mode (Optional):** Install and start the official **Matter Server** add-on, set `matter_ws_url: "ws://127.0.0.1:5580/ws"`, and pair devices in-app (supports 11/21-digit codes, `MT:...` QR payloads, and native camera QR scanning).

## Configuration

| Option | Default | Description |
| :--- | :--- | :--- |
| `port` | `8080` | HTTP port for the Unbound Heat web UI and REST/SSE API (keep `8080` for Ingress) |
| `thermostat_driver` | `"auto"` | First-boot driver (`auto`, `ha_climate`, `matter`, `mqtt_climate`, `hybrid`, `simulated`). `auto` uses Home Assistant Supervisor discovery whenever `matter_ws_url` is blank |
| `matter_ws_url` | `""` (optional) | Optional WebSocket URL of your Matter Server add-on (e.g. `ws://127.0.0.1:5580/ws`) when using Matter or Hybrid mode |
| `api_token` | `""` (disabled) | Optional access token enabling `HttpOnly` session-cookie login and Bearer auth on `/api/*` and `/metrics` (`GET /healthz` stays unauthenticated) |
| `allowed_hosts` | `""` | Optional comma-separated Host header allowlist for reverse proxies / custom LAN hostnames |

Home Assistant **Ingress** (`ingress: true`, `ingress_port: 8080`) and **Core API access** (`homeassistant_api: true`) are enabled out of the box with relative asset and API paths, supporting both local LAN and Nabu Casa Ingress `Host` / `X-Forwarded-Host` routing seamlessly. In add-on mode, direct non-Ingress LAN connections to port `8080` are locked down unless `api_token` authentication succeeds (only the Home Assistant Supervisor Ingress proxy `172.30.32.2` is trusted), and Wi-Fi presence detection uses Unbound Heat's built-in pure-JS mDNS + ARP/TCP probes without requiring D-Bus.

## First-Time Setup

1. Start the add-on and click **Open Web UI** (port `8080`).
2. Follow the **4-Step Guided Setup Wizard**:
   - **Step 1:** Home Assistant `climate.*` is pre-selected — click **Discover HA Entities** to link your thermostat(s) in one click (or switch to Matter-over-Thread, MQTT, or **Try Demo Mode**).
   - **Step 2:** Select Gas Boiler, Heat Pump, or Direct Electric, a generic auto-learn or brand preset, floor area, and wall type.
   - **Step 3:** Optionally connect a 5-protocol Boiler/Heat-Pump Bus or Smart Meter (or skip in 1 tap).
   - **Step 4:** Search any city or postcode worldwide to auto-suggest timezone, currency (`£`/`€`/`$`/`CHF`/`kr`), `°C`/`°F`, and tariff type.
3. Open **Settings** anytime to fine-tune schedules, presence, HA window/person/energy/tariff/carbon entities, push notifications (`ntfy.sh`, Telegram, or Discord/JSON webhook), or re-launch the Setup Wizard.
4. Toggle **Everyday / Thermal Lab** in the header to switch between the calm daily thermostat view and deep 2R2C EKF, eMPC Shadow/Active, VTT Mould, CUSUM FDD, and 30-Day What-If Coach panels, or open `?kiosk=1` for Wall-Tablet Kiosk Mode.
5. If your thermostat has a built-in vendor app schedule (e.g. tado° X, Ecobee, Nest), either disable it in the vendor app (on tado°, set *Manual control on device* to **Until ended by user**) or toggle that room's binding Override Authority to **Enforce**.
