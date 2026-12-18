# Unbound Heat Roadmap

This roadmap tracks planned smart heating, analytics, and smart-home integration features saved for upcoming releases. All features follow Unbound Heat's core principles: 100% local control, zero subscription fees, privacy by default, and zero external npm dependencies.

---

## Shipped in v2.1.0

- **Boiler Fault Watchdog, Offline & Battery Monitor:** Raises an in-app alert banner and push alert if the system calls for heat for 45+ minutes with negligible temperature rise, if a Matter/Thread thermostat goes offline, or if battery health (`0/47/14`) reports warning/critical.
- **Dew-Point Condensation & Mould Risk Monitor:** Computes real-time indoor dew point, estimated cold external wall surface temperature (`fRsi`), and wall surface relative humidity with actionable ventilation advice.
- **Zero-Dependency Push Notifications:** Native support for `ntfy.sh`, Telegram Bot API, and Discord / generic JSON webhooks with per-event toggles, cooldown deduplication, Sunday evening weekly digests, and an in-app **Send Test Alert** button.
- **UK Gas Cost & Savings Estimator:** Supports fixed `p/kWh` tariffs and live **Octopus Energy UK Tracker** gas unit rates, displaying 24-hour and 7-day estimated `£` spend, `kWh` used, condensing boiler savings vs a 70 °C baseline, and Away / Open-Window automation savings.

---

## Planned Features (Future Releases)

### 1. Pre-Arrival GPS Geofence Webhook (Commute Pre-Heat)
- Add a token-authenticated `POST /api/presence/arriving` webhook compatible with **iOS Shortcuts**, **Android Tasker**, **MacroDroid**, and **OwnTracks**.
- Trigger automatically when a household member enters a wider radius (e.g. 2 to 5 km from home) or disconnects from work Wi-Fi so the flat warms up using the learned heat-up rate *before* anyone walks through the front door.
- Automatically fall back to Away if no phone joins home Wi-Fi within a configurable timeout (e.g. 45 minutes).

### 2. Morning Wake-Up Predictor & Gentle Evening Sleep Ramp
- **Adaptive Morning Learning:** Detect recurring manual boosts or early arrivals in SQLite and suggest (or automatically apply) refined weekday/weekend warm-up times.
- **Gentle Evening Step-Down:** Ramp down gradually (e.g. `-0.5 °C` every 30 minutes starting 1 hour before bedtime) so the boiler stops firing earlier while thermal inertia keeps the flat cosy until sleep.

### 3. Thermal Fingerprint & Insulation / Draft Analytics
- Plot learned heat-loss rate (`°C/hr`) against indoor-outdoor temperature difference (`ΔT`) and directional wind speed in the Insights tab.
- Surface an estimated **Home Thermal Loss Coefficient** (W/K) and highlight which wind direction or outdoor condition causes the steepest heat loss, helping quantify the real impact of draft-proofing or glazing upgrades.

### 4. Private Calendar Automation (`.ics` Feed)
- Poll a private read-only iCalendar (`.ics`) URL (Google Calendar, iCloud, Fastmail, Nextcloud) on a configurable interval.
- Automatically toggle **WFH Schedule** when an event matches configurable keywords (e.g. `WFH`, `Working from home`) or switch to **Holiday Mode** during multi-day trip events, returning automatically to normal schedule on return.

### 5. Independent Per-Room Schedules & Priority Zones
- Extend multi-room support beyond global schedule + per-room `offsetC` so bedrooms, home offices, and living areas can each follow independent 24-hour schedules.
- Add an optional **Heat-Demand Aggregator** for setups where smart TRVs can call a central boiler relay only when at least one enabled room is calling for heat.

### 6. Local MQTT Broker & Home Assistant Auto-Discovery
- Publish real-time room temperatures, humidity, dew point, estimated gas cost, watchdog alerts, and `climate` control topics to a local MQTT broker with Home Assistant MQTT Discovery payloads.
- Allow external dashboards, wall tablets, or Home Assistant automations to react to Unbound Heat without polling REST endpoints.

---

Have an idea or want to contribute? Open an issue or pull request on [GitHub](https://github.com/rayan-azhari/Unbound-Heat/issues).
