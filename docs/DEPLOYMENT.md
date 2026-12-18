# Deployment & Operations Guide

## 1. Pairing a tado° X Thermostat over Matter

1. Ensure your host machine is on the same Wi-Fi/LAN subnet as your **tado° Wireless Receiver X** or **Bridge X** and has IPv6 enabled.
2. Verify IPv6 Thread routing is visible from your host:
   ```bash
   avahi-browse -r -t _matterc._udp
   ip -6 route
   ```
3. In the tado° app, open your thermostat's **Matter Connections** screen and tap **Activate Matter** (this opens Basic Commissioning Mode `CM=1`, even if the phone app spinner times out).
4. Start the Matter server and commission directly over IPv6/Thread using the 11-digit Matter code printed on the back of the sensor:
   ```bash
   ./start.sh &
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

Enable and start:
```bash
systemctl --user daemon-reload
systemctl --user enable --now unbound-heat.service
journalctl --user -u unbound-heat.service -f
```

---

## 3. Running with Docker Compose

```bash
docker compose up -d --build
docker compose logs -f unbound-heat
```

> Both containers use `network_mode: host` so mDNS, IPv6 Thread routing, and LAN ARP/ping presence work natively.

---

## 4. Remote Access & Mobile PWA Installation

- **Local Wi-Fi:** Open `http://<host-ip>:8080` in Chrome (Android) or Safari (iOS), then select **Add to Home Screen**.
- **Away from Home (Recommended):** Install [Tailscale](https://tailscale.com/) on your host and phones, then bookmark `http://<tailscale-ip>:8080`. No router port forwarding or public exposure needed.
- **Router Tip for Rock-Solid Wi-Fi Presence:** Enable **DHCP IP Reservation** in your router for each household phone so their LAN IPs remain constant.

---

## 5. Migrating to a Raspberry Pi / Always-On Box (Zero Re-Pairing)

Because all Matter fabric keys live in `matter-data/` and all settings, schedules, telemetry, and learned thermal samples live in `data/thermostat.db`:

1. Stop `unbound-heat` and `matter-server` on the original machine (only one controller should hold the Matter fabric session at a time).
2. Copy the repository along with `matter-data/` and `data/` to the new Linux host.
3. Run `./start.sh` or `docker compose up -d`. It will resume controlling the thermostat immediately with all history and learned parameters preserved.
