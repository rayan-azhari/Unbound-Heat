# Contributing to Unbound Heat

Thank you for helping make **Unbound Heat** more accurate, safer, and easier to run locally!

## Core Principles

All contributions should preserve the project's core architecture:

1. **100% Local-First & Privacy-Preserving:** Never require a cloud subscription or send private telemetry to third-party servers.
2. **Zero External npm Dependencies:** `package.json` must remain free of runtime/dev npm dependencies — use Node.js 22 native modules (`node:http`, `node:sqlite`, `node:net`, `node:tls`, `node:crypto`, `node:test`, native `fetch` / `WebSocket`) and zero-build browser ES modules (`public/js/*.mjs`).
3. **Safety First:** Heating safety invariants (Priority 0 `frost_guard`, actuator dwell guards, fail-safe reversion on bridge/EKF anomalies) must never be bypassed by optimization features.
4. **Hardware & Test Rigour:** Every physics, control, security, or UI change should include deterministic tests in `tests/*.test.mjs`.

## Local Development Setup

**Prerequisites:** Node.js `>= 22.13.0` (no `npm install` needed!).

```bash
git clone https://github.com/rayan-azhari/Unbound-Heat.git
cd Unbound-Heat
git config core.hooksPath .githooks  # Optional: run fast (< 1s) npm run lint pre-commit hook
npm run lint                         # Syntax, JSON, SW precache, help/DOM/API/guide/tz parity, secret & 7 architectural lint checks
npm test                             # Fast native node:test suite (212 tests)
npm run test:coverage                # Full suite enforcing >= 80% line & >= 70% branch coverage across src/*.mjs + public/js/*.mjs
npm run audit:live                   # Optional: read-only 13-check live runtime audit against http://127.0.0.1:8080
```

## Submitting a Pull Request

1. Fork the repository and create a focused branch from `main` (e.g. `feat/my-improvement` or `fix/edge-case`).
2. Keep changes scoped and well-tested. If you add new `public/js/*.mjs` modules, register them in `public/sw.js` and bump `CACHE_NAME`. If you add `data-help` icons in `public/index.html`, add matching `HELP_TOPICS` entries in `public/app.js` (enforced by `npm run lint`).
3. Never commit personal data (`data/`, `matter-data/`), API keys, tokens, or real IP/MAC addresses.
4. Run `npm run lint && npm run test:coverage` and verify all tests pass with `>= 80%` line and `>= 70%` branch coverage.
5. Open a Pull Request describing **what** changed, **why**, and how you tested it (including any real-world thermostat/boiler hardware tested, if applicable).

## Reporting Bugs & Hardware Compatibility

When opening a bug report, please include:
- Unbound Heat version (`package.json` / GitHub Release) and deployment mode (Docker Compose, Home Assistant Add-on, or Linux systemd)
- Thermostat / TRV / boiler hardware model (e.g. tado° X, Worcester Bosch Greenstar)
- Redacted `GET /api/diagnostics` output (strip any personal location details if desired)

By participating in this project, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).
