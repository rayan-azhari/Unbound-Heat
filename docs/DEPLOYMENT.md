# Deployment & Operations Guide

## 1. Pairing Matter-over-Thread Thermostats & TRVs (tado° X)

1. Ensure your host machine is on the same Wi-Fi/LAN subnet as your **tado° Wireless Receiver X** or **Bridge X** and has IPv6 enabled.
2. *(Optional check)* Verify IPv6 Thread routing is visible from your host:
   ```bash
   avahi-browse -r -t _matterc._udp
   ip -6 route
   ```
3. In the tado° app, open your thermostat's **Matter Connections** screen and tap **Activate Matter** (this opens Basic Commissioning Mode `CM=1`, even if the phone app spinner times out).
4. Start Unbound Heat (`docker compose up -d`, Home Assistant Add-on, or `./start.sh`) and pair using **either** method:
   - **In-App Setup Wizard (Recommended):** Open `http://<host-lan-ip>:8080` in your browser. On first run, the **Welcome to Unbound Heat** card appears automatically. Enter a room name, paste the 11-digit Matter code printed on the back of the sensor, and click **Pair Thermostat Over Local Thread**. To add extra rooms or radiator valves (TRVs) later, open **Settings → Rooms & Matter Thermostats**.
   - **Terminal CLI Alternative:**
     ```bash
     node matter_cli.mjs commission <11-DIGIT-CODE>
     node matter_cli.mjs status
     ```
5. In the tado° app, go to **Settings → Rooms & Devices → [Room] → Manual control on tado° device** and select **Until ended by user**.

---

## 2. Running as a Systemd User Service (Linux)

Create `~/.config/systemd/user/unbound-heat.service`:

```ini
[Unit]
Description=Unbound Heat Local Matter Thermostat Controller
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/path/to/Unbound-Heat
ExecStart=/path/to/Unbound-Heat/start.sh
Restart=always
RestartSec=5
Environment=PORT=8080

[Install]
WantedBy=default.target
```

Enable and start (including `loginctl enable-linger` so the user service starts on boot on headless hosts and Raspberry Pis without requiring an interactive login):
```bash
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now unbound-heat.service
journalctl --user -u unbound-heat.service -f
```

---

## 3. Running with Docker Compose or Home Assistant Add-on

### Docker Compose (Pre-Built `amd64` + `arm64` GHCR Image)
```bash
docker compose up -d
docker compose logs -f unbound-heat
```

> Both containers use `network_mode: host`, while `matter-server` binds its WebSocket API strictly to `127.0.0.1:5580` (`--listen-address 127.0.0.1`) so LAN/Tailnet peers cannot bypass Unbound Heat's auth. `unbound-heat` starts via `docker-entrypoint.sh` to ensure `./data` (or HA `/data`) permissions are writable before permanently dropping privileges to non-root `node` (`setpriv`), running with `cap_drop: [ALL]`, `cap_add: [CHOWN, SETUID, SETGID]`, and `no-new-privileges:true` — with zero host `avahi-daemon` or D-Bus socket mounts needed thanks to pure-JS multicast mDNS + TCP/62078 probes + kernel ARP/NDP. Set `UNBOUND_HEAT_TOKEN` in `docker-compose.yml` to enable session-cookie login and Bearer token auth on `/api/*` and `/metrics` (`GET /healthz` stays unauthenticated for container healthchecks). Use `ALLOWED_HOSTS` (comma-separated) if exposing behind a custom reverse-proxy hostname.

### Home Assistant Add-on Store
1. Open Home Assistant → **Settings → Add-ons → Add-on Store → ⋮ (top right) → Repositories**.
2. Paste `https://github.com/rayan-azhari/Unbound-Heat` and click **Add**.
3. Install **Unbound Heat** (ensure the official **Matter Server** add-on is running) and start it. Keep the default `port: 8080` when using Home Assistant Ingress (`ingress_port: 8080`).
4. Click **Open Web UI** and pair additional Matter thermostats or TRVs directly in the browser.

---

## 4. Installing as a True Standalone Phone App (No Browser Bar)

Android Chrome requires a **secure HTTPS origin** (plus PNG icons, which are included) to install a true standalone WebAPK that opens full-screen without a browser URL bar. Over plain `http://192.168.x.x`, Chrome falls back to creating a browser-tab shortcut.

### Option A: Tailscale HTTPS (Recommended, Works at Home & Away)
1. Enable **HTTPS Certificates** once in your Tailscale Admin Console (**DNS → Enable HTTPS**).
2. On your Unbound Heat host, allow HTTPS on `tailscale0` (needed on Fedora/firewalld hosts where port `443` is closed by default) and publish port `8080` over trusted Let's Encrypt HTTPS:
   ```bash
   # On Fedora / firewalld hosts:
   sudo firewall-cmd --permanent --zone=trusted --add-interface=tailscale0
   sudo firewall-cmd --reload

   # Authorise non-root tailscale serve and publish port 8080 over HTTPS:
   sudo tailscale set --operator=$USER
   tailscale serve --bg 8080
   ```
3. Open `https://<your-host>.<your-tailnet>.ts.net` on your phone in Chrome/Safari and tap **Install Unbound Heat App** (in **Settings → Install as Standalone App** or Chrome's menu → **Install app**). It installs as a real standalone app in your app drawer with no address bar, dynamic Light/Dark theme, and a long-press **Boost +1°C** shortcut!

#### Troubleshooting Tailscale HTTPS on Mobile (Wi-Fi & 5G)
If the installed app stays stuck on `Connecting to Matter...` (because the offline Service Worker serves the cached UI when the server cannot be reached), open `https://<your-host>.<your-tailnet>.ts.net/api/status` directly in Chrome to bypass the Service Worker and view the raw browser error:
- **`DNS_PROBE_FINISHED_NXDOMAIN` / `ERR_NAME_NOT_RESOLVED`:**
  1. In the **Tailscale mobile app** → profile icon → **DNS settings**, make sure **Use Tailscale DNS** is **On**.
  2. In **Chrome** → **Settings → Privacy and security → Use secure DNS**, set to **Off** or **With your current service provider** (a custom DoH provider bypasses Tailscale MagicDNS).
  3. On Android, check **Settings → Connections → More connection settings → Private DNS** is set to **Automatic** or **Off** (not a custom hostname).
- **Router VPN conflict:** If your home router runs a commercial VPN client, add your Unbound Heat host's LAN IP to the router's **VPN bypass / policy routing** list so Tailscale DERP tunnels and Open-Meteo weather calls are not interrupted or rate-limited by shared VPN exit IPs.

### Option B: Local Wi-Fi Only (Chrome Flag, Zero HTTPS Needed)
1. On your Android phone, open `chrome://flags/#unsafely-treat-insecure-origin-as-secure` in Chrome.
2. Enable the flag and add `http://<host-lan-ip>:8080`, then relaunch Chrome.
3. Open `http://<host-lan-ip>:8080` → **Install app** (now installs as a full-screen standalone app instead of a browser tab).

- **Router Tip for Rock-Solid Wi-Fi Presence:** Enable **DHCP IP Reservation** in your router for each household phone so their LAN IPs remain constant.

---

## 5. Push Notifications & UK Gas Tariff Setup

Open the **Settings** tab in the PWA:

1. **Boiler Specs, Modulation, Gas Tariff & Watchdog:**
   - Configure your **Flat Area (`m²`)**, **Storey / Floor**, **Top-Floor** toggle, and **Wall Construction** (`Insulated / Modern Cavity`, `Solid Brick / Uninsulated Cavity`, or `Uninsulated Solid Concrete`) in **Settings → Thermal Profile** so the adaptive physics engine uses accurate thermal-mass (`C_th`) / HTC / wind priors and Air Health uses the matching cold-corner `fRsi` condensation factor.
   - Select your **Boiler Model Preset** (e.g. **Worcester Bosch Greenstar 4000 25kW / 30kW**, Greenstar 8000+, Vaillant ecoTEC plus, Viessmann Vitodens 100-W, Ideal Logic Max, Baxi 800, or Custom), **Thermostat Wiring** (**Relay On/Off TPI** vs **Digital Modulating OpenTherm / EMS**), `Min / Max CH Output (kW)`, **Warm-Up Input (kW)**, and toggle **Gas Hob / Gas Oven Shares Smart Meter** if you cook with gas.
   - Choose **Fixed p/kWh**, **Octopus Tracker (UK Gas)**, **Octopus Agile**, **Octopus Cosy**, or **Static 3-Band ToU (Elec)**, and enter your gas unit rate (`p/kWh`) plus daily **Gas Standing (p/day)** so Insights models 3-regime space-heating gas (cold-start ramp, modulated warm-up, and steady-state TPI maintenance), standing charge, and boiler pump/fan auxiliary electricity.
   - Enable the **3-Band Time-of-Use Electricity Tariff (Green / Amber / Red)** section to display a live colour-coded electricity band banner in **Insights** (showing active rate and next band transition, useful for shifting high-draw appliances out of peak hours; for flat-rate gas boilers, keep **UK Grid Carbon / Tariff Shifting** disabled).
   - Set **Fault Watchdog (min)** (default `45`) and **Offline Alert (min)** (default `15`).
2. **UK Smart Meters (Hildebrand Bright / Glowmarkt DCC):**
   - Works with any UK SMETS2 or SMETS1 supplier (EDF, British Gas, E.ON, Octopus, etc.) with zero extra hardware.
   - Install the free **Bright** mobile app, link your smart meters via the GUID printed on your in-home display, and wait for DCC verification to show half-hourly gas/electricity readings in Bright.
   - In Unbound Heat **Settings → Smart Meters (UK Bright / DCC)**, enter your Bright email and password (stored strictly in local SQLite, redacted in API responses) and tap **Save & Sync Smart Meters Now**. Unbound Heat automatically polls every 30 minutes with an auto-healing 3–7 day lookback that fills DCC publishing lags and internal gaps in a single API chunk (plus direct **Sync Now** and **Recalibrate** buttons in Insights), discovers your gas and electricity resource IDs (skipping `.cost` resources), filters out stale pre-enrolment and trailing unpublished zero-padded DCC slots while preserving genuine idle/holiday zeros, disaggregates space heating vs domestic hot water (DHW) and gas hob/oven usage, displays a visual **Green / Amber / Red ToU electricity stacked bar** and strictly slot-aligned **Metered vs Estimated Gas** reconciliation bars, and automatically runs the **7-stage Closed-Loop Adaptive Physics Engine** (`POST /api/physics/calibrate`) to continuously learn your flat's calm HTC (`W/K`), warm-up boiler output (`kW`), cold-start loop ramp, TPI proportional band, 2-node Optimal Stop air coast rate, Bayesian MAP wind sensitivity, and weekday/weekend non-heating baseline.
3. **Push Notifications (Zero Dependencies):**
   - Enable **Push Notifications** and configure any combination of:
     - **ntfy.sh:** Install the free ntfy app on iOS/Android, pick a private topic name, and enter `https://ntfy.sh/<your-private-topic>` (plus optional Bearer token for self-hosted/protected servers).
     - **Telegram Bot:** Create a bot via `@BotFather`, enter the Bot Token and your numeric Chat ID.
     - **Discord / Generic Webhook:** Paste a Discord webhook URL (auto-formatted) or any JSON webhook endpoint.
   - Select your preferred alert categories (Boiler fault, Open window, Condensation risk, Offline / Battery, Home / Away, Sunday evening Weekly digest, Pre-arrival, Maintenance) and tap **Send Test Alert** to verify delivery immediately.
4. **Pre-Arrival & Geofence Webhooks (iOS Shortcuts / Android Tasker / OwnTracks):**
   - In **Settings → Wi-Fi Presence Phones**, enter an optional **Webhook Secret**, save settings, and tap **Copy** to grab your `/api/presence/arriving` or `/api/presence/geofence` endpoint URL (the secret is never printed in cleartext; always pass it via the `X-Webhook-Secret: <secret>` request header — query-string `?secret=` is disabled for security).
   - Configure external geofence automations in **iOS Shortcuts** (*Arrive / Leave radius*) or **Android Tasker / MacroDroid** to send a `POST` request to `/api/presence/arriving` (`{"minutesAway": 20, "person": "YourName"}`) when approaching home, or `/api/presence/geofence` (`{"action": "enter" | "exit", "person": "YourName"}`). Explicit `"exit"` overrides Overnight Sleep Lock immediately when leaving early in the morning. *(Note: the in-app **Heading Home** button uses `POST /api/presence/heading-home` authenticated by your normal dashboard / HA-Ingress session rather than the webhook secret.)*
5. **Timed Eco / Off Modes, Dated Holiday Return, Follow-Me Sensors & Boiler / TRV Care:**
   - Switch to **Eco** or **Off** on the Control tab to reveal inline duration controls (**Forever**, **1h**, **2h**, **3h**, **6h**, **Until `<next block>`**, or a custom home-timezone date/time picker) so Unbound Heat automatically resumes **Auto** when the timer expires.
   - Switch to **Holiday** mode on the Control tab to reveal the **Return Date & Time** picker for automatic adaptive return pre-heating.
   - Pair additional passive Matter temperature sensors (`0x0402`) in **Settings → Rooms & Matter Thermostats** and select **Time-of-day Follow-Me** to track e.g. the Bedroom at night and Living Room by day.
   - Enter your **Last Boiler Service** date in Settings to track annual Gas Safe reminders alongside cumulative heating-hour radiator checks, and optionally enable **Summer TRV Anti-Seize Valve Exercise** to run a 3-minute monthly pin stroke after 30 idle days.
6. **Everyday Mode, Thermal Lab, Multi-Day Analytics, Built-In Dual-Edition User Guide & Wall-Tablet Kiosk Mode (`v3.6.0`):**
   - By default, the app uses calm **Everyday Mode** across Home, Insights & Settings (thermostat dial with live `CALLING` / `HEATING` / `AT TARGET` state, warm-up ETA & Burner chip, **Hybrid Physics-Adaptive Quick Boost**, **Optimal Settings Advisor** with 1-tap apply & 14-day snooze, mode selector, Home At a Glance, Whole-Home Room Grid, and sticky Insights sub-tabs for **Plan & Climate**, **Energy & Savings**, **Boiler & System**, and **All** plus a live **Settings search filter** and Schedule **Occupancy Ribbon**). Tap **`?`** in the top header (or any card's `i` icon → **Read full guide →**) to browse the searchable **Plain-English Everyday** or **Thermal Lab Technical** User Guide offline. Tap **Everyday / Thermal Lab** in the top header (saved per device) to unlock deep **2R2C EKF Thermal Twin**, **Home Energy Signature**, **eMPC Savings & Comfort Scorecard**, **eMPC Shadow/Active** controls, interactive **Past 12h → Next 24h Predictive Plan**, **VTT Mould Index**, **Operative Cold-Wall Boost**, **Adaptive Physics Engine**, **Boiler Flow Temp Simulator**, and **Predictive Occupancy** panels.
   - For wall-mounted tablets or Nest Hub / Fully Kiosk Browser displays, tap the **`⊞`** Kiosk button in the header or bookmark `http://<host-lan-ip>:8080/?kiosk=1` (supports landscape orientation, 2-column grid on screens `>= 900px`, and automatic night dimming between `23:00` and `06:00` in your configured home timezone).
7. **Optional Local Hardware & Ecosystem Bridges (`Settings → Local Hardware & Ecosystem Bridges`):**
   - **Local MQTT 3.1.1 Broker:** Connect directly to Mosquitto or any local LAN broker (zero external npm dependencies; DNS-pinned to RFC 1918 / loopback hosts by default).
   - **Direct Boiler Bus (EMS-ESP / OpenTherm):** Point to your local BBQKees EMS-ESP or OpenTherm Gateway over HTTP or MQTT to unlock live **Home** (`Live Boiler`) and **Insights** (`Live Direct Boiler Bus`) telemetry cards (including live **Flue** exhaust temperature while condensing), **0-hour-lag live Space Heating (CH) & Hot Water (DHW) consumption and cost tracking** (revealing a dedicated Hot Water + Total Boiler row on Insights, `+£X.XX HW` on Home, Weekly Digest hot-water totals, and a live Boiler Bus fallback strip on the Smart Meter card whenever Bright/DCC is delayed), ground-truth dial/room heating sync, 30-second SQLite capture of flow/return/modulation/CH-vs-DHW/flue/pump/energy/`heat_starts` counters (automatically feeding a `τ_rad = 10 min` hydronic-lagged live 2R2C EKF, **0-hour-lag** boiler-backed offline EKF & physics calibration, burner-weighted FDD & Smart Meter disaggregation, and hardware `heat_starts` short-cycling detection), UI-configurable **Min Flow / Max Flow (°C)** bounds, startup grace suppressing false boot alerts, automatic physical EMS bus disconnect detection (`/api/system/info` `bus.busStatus`) with Home Watchdog alert banners & push disconnect/reconnect notifications, and optional closed-loop Inverse-EN442 condensing flow modulation with `60s` keep-alive and retryable automatic fail-safe reversion. *(Worcester Bosch Greenstar tip: the physical boiler front-panel CH dial acts as a hard hardware ceiling — keep `Max Flow` at or below your front-panel dial, or raise the front-panel dial to `65 °C` with `Max Flow = 65 °C` so EMS-ESP can modulate down to `38–46 °C` during steady hold and up to `65 °C` on freezing morning warm-ups; note that Greenstar 4000 uses `HT3` protocol and BBQKees V3.1 `H1` UART labels are straight-through `TX→TX` / `RX→RX` at `3.3V` only.)*
   - **Glow CAD 10s MQTT, Octopus Account GraphQL & Solar PV:** Enable 10-second local smart-meter readings (merged with Bright DCC watermarks), automatic Octopus gas & electricity tariff discovery, or surplus Solar PV thermal-mass dumping (heat pump / electric).
   - **Home Assistant Bridge:** Map `binary_sensor.*` window/door contacts for **0-second deterministic Open Window shutoff** and `person.*` entities for presence (with DNS-pinned WebSocket validation, `auth_ok` state resync, and 60-minute continuous-outage stale-state auto-expiry). Inside the Home Assistant Add-on, leave URL and Token blank to authenticate automatically via `SUPERVISOR_TOKEN`.

---

## 6. Migrating to a Raspberry Pi or Proxmox Server (Zero Lost Learning)

You have two clean ways to move Unbound Heat to a Raspberry Pi or Proxmox VM/LXC without losing your settings, telemetry history, or learned thermal curves:

### Option A: Zero Re-Pairing File Copy (Fastest)
Because all Matter fabric keys live in `matter-data/` and all settings, schedules, telemetry, and learned thermal samples live in `data/thermostat.db`:
1. Stop `unbound-heat` and `matter-server` on the original machine (only one controller should hold the Matter fabric session at a time).
2. Copy the repository along with `matter-data/` and `data/` to the new Raspberry Pi or Proxmox host.
3. Run `./start.sh` or `docker compose up -d`. It resumes controlling the thermostat immediately with zero re-pairing and all learned parameters preserved.

### Option B: In-App 1-Click Backup & Restore (AES-256-GCM Encrypted / Streaming NDJSON)
1. On the old machine, open **Settings → Data Backup & Migration → Export Full Backup** (passphrase-encrypted with async `scrypt` + **AES-256-GCM** is required whenever including secrets; streaming gzipped NDJSON supports multi-year unlimited databases without memory limits). This downloads a single backup file containing all settings, schedules, unlimited telemetry readings, smart-meter readings, tariff rates, events, and learned `thermal_samples`.
2. Start Unbound Heat on your new Raspberry Pi or Proxmox server (either copying `matter-data/` to skip re-pairing, or pairing once via the in-app Setup Wizard).
3. Open **Settings → Data Backup & Migration → Import Backup**, enter your passphrase if encrypted, and select the downloaded file. Everything restores atomically in one transaction so the thermal learner picks up exactly where it left off.
