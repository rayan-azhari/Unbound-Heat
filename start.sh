#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Wait briefly for Docker daemon during early systemd boot
for _ in $(seq 1 15); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done

# Ensure matter-server Docker container is running
if ! docker ps --format '{{.Names}}' | grep -qx 'matter-server'; then
  if docker ps -a --format '{{.Names}}' | grep -qx 'matter-server'; then
    docker start matter-server
  else
    mkdir -p -m 700 matter-data
    chmod 700 matter-data 2>/dev/null || true
    docker run -d --name matter-server \
      --restart unless-stopped \
      --network host \
      --security-opt apparmor=unconfined \
      -v "$(pwd)/matter-data:/data" \
      -v /run/dbus:/run/dbus:ro \
      ghcr.io/home-assistant-libs/python-matter-server:stable \
      --storage-path /data \
      --paa-root-cert-dir /data/credentials \
      --listen-address 127.0.0.1
  fi
fi

exec node --no-warnings=ExperimentalWarning src/server.mjs
