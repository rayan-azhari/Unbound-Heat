# Unbound Heat Home Assistant Add-on

Unbound Heat connects directly to your existing Home Assistant **Matter Server** add-on over local WebSockets to provide BS EN 442 adaptive pre-heating, Gross (HHV) boiler condensing efficiency modelling, Wi-Fi presence geofencing, a Pre-Arrival GPS webhook, dated Holiday return pre-heating, Follow-Me passive Matter sensor steering, thermal-inertia coast-in, transparent schedule suggestions, UK National Grid carbon intensity and Octopus Tracker/Agile/Cosy support, dew-point condensation monitoring, boiler fault and maintenance watchdogs, push notifications, and a mobile-first standalone PWA.

## Prerequisites

1. Install and start the official **Matter Server** add-on in Home Assistant.
2. Commission your Matter-over-Thread thermostat(s) either via Home Assistant or directly inside Unbound Heat's built-in pairing wizard.

## Configuration

| Option | Default | Description |
| :--- | :--- | :--- |
| `port` | `8080` | HTTP port for the Unbound Heat web UI and REST/SSE API |
| `matter_ws_url` | `ws://127.0.0.1:5580/ws` | WebSocket URL of your Matter Server add-on |
| `api_token` | `""` (disabled) | Optional Bearer token to require authentication on `/api/*` endpoints |

Home Assistant **Ingress** (`ingress: true`) and **D-Bus** (`dbus: true`) are enabled out of the box so you can open Unbound Heat directly from the Home Assistant sidebar and use mDNS/ARP Wi-Fi presence detection.

## First-Time Setup

1. Start the add-on and click **Open Web UI** (port `8080`).
2. If no thermostats are paired yet, use the in-app **First-Time Setup** wizard to pair your Matter thermostat or radiator valve (TRV) with its 11-digit or 21-digit pairing code.
3. Open **Settings** to configure your location postcode/city, boiler flow temperature, home floor area, Wi-Fi presence phones, gas tariff (Fixed `p/kWh` or Octopus Tracker), watchdog thresholds, and optional push notifications (`ntfy.sh`, Telegram, or Discord/JSON webhook).
4. For tado° X users, set *Manual control on tado° device* to **Until ended by user** in the tado° app so built-in schedules never override Unbound Heat.
