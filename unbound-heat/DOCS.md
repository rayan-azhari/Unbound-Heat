# Unbound Heat Home Assistant Add-on

Unbound Heat connects directly to your existing Home Assistant **Matter Server** add-on over local WebSockets to provide BS EN 442 adaptive pre-heating, 2-node Optimal Stop pre-setback coast-off, 3-regime condensing boiler modulation & RC steady-state maintenance modelling (with presets for Worcester Bosch Greenstar, Vaillant, Viessmann, Ideal, and Baxi on Relay TPI or OpenTherm/EMS), a **7-stage Closed-Loop Adaptive Physics Engine** (2-node cooldown Bayesian MAP wind regression, 1-hour anti-aliased calm HTC calibration, cold-start ramp & TPI band learning, and weekday/weekend DHW/hob baselines), high-rise boundary-layer wind and vertical tilted solar gain physics, Wi-Fi presence geofencing, a Pre-Arrival GPS webhook, dated Holiday return pre-heating, Tomorrow Override, Follow-Me passive Matter sensor steering, thermal-inertia coast-in, transparent schedule suggestions, UK smart meter integration (Hildebrand Bright / Glowmarkt DCC with DHW/hob split, HDD tracking, Tariff Replay, and ToU electricity stacked bars), UK National Grid carbon intensity and Octopus Tracker/Agile/Cosy support, indoor/outdoor dew-point condensation monitoring, Summer Overheating advice, boiler fault and TRV anti-seize maintenance care, AES-256-GCM encrypted backups, push notifications, and a mobile-first standalone PWA.

## Prerequisites

1. Install and start the official **Matter Server** add-on in Home Assistant.
2. Commission your Matter-over-Thread thermostat(s) either via Home Assistant or directly inside Unbound Heat's built-in pairing wizard (supports 11/21-digit codes and `MT:...` QR payloads).

## Configuration

| Option | Default | Description |
| :--- | :--- | :--- |
| `port` | `8080` | HTTP port for the Unbound Heat web UI and REST/SSE API (keep `8080` for Ingress) |
| `matter_ws_url` | `ws://127.0.0.1:5580/ws` | WebSocket URL of your Matter Server add-on |
| `api_token` | `""` (disabled) | Optional access token enabling `HttpOnly` session-cookie login and Bearer auth on `/api/*` and `/metrics` (`GET /healthz` stays unauthenticated) |

Home Assistant **Ingress** (`ingress: true`, `ingress_port: 8080`) and **D-Bus** (`dbus: true`) are enabled out of the box with relative asset and API paths so you can open Unbound Heat directly from the Home Assistant sidebar and use mDNS/ARP Wi-Fi presence detection.

## First-Time Setup

1. Start the add-on and click **Open Web UI** (port `8080`).
2. If no thermostats are paired yet, use the in-app **First-Time Setup** wizard to pair your Matter thermostat or radiator valve (TRV) with its 11-digit, 21-digit, or `MT:...` pairing code.
3. Open **Settings** to configure your location postcode/city, boiler flow temperature, home floor area, Wi-Fi presence phones, gas and 3-band ToU electricity tariffs (Fixed, Octopus Tracker/Agile/Cosy, or Static ToU), optional UK Smart Meter (Hildebrand Bright / DCC) sync, watchdog thresholds, and push notifications (`ntfy.sh`, Telegram, or Discord/JSON webhook).
4. For tado° X users, set *Manual control on tado° device* to **Until ended by user** in the tado° app so built-in schedules never override Unbound Heat.
