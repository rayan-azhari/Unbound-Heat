#!/bin/sh
set -e

# Determine persistent data directory (matches src/server.mjs logic)
if [ -n "${DATA_DIR:-}" ]; then
  TARGET_DIR="$DATA_DIR"
elif [ -f "${HA_OPTIONS_PATH:-/data/options.json}" ]; then
  TARGET_DIR="$(dirname "${HA_OPTIONS_PATH:-/data/options.json}")"
else
  TARGET_DIR="/app/data"
fi

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$TARGET_DIR"
  # Ensure mounted Docker Compose ./data or HA Supervisor /data is writable by non-root user node without dereferencing symlinks
  chown -h node:node "$TARGET_DIR" 2>/dev/null || true
  find "$TARGET_DIR" -maxdepth 2 -mindepth 1 ! -type l -exec chown -h node:node {} + 2>/dev/null || true
  chmod 700 "$TARGET_DIR" 2>/dev/null || true
  exec setpriv --reuid=node --regid=node --init-groups --inh-caps=-all --bounding-set=-all -- "$@"
fi

exec "$@"
