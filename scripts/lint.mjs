#!/usr/bin/env node
/**
 * Zero-dependency linter & static hygiene checker for Unbound Heat.
 * Checks JS/MJS syntax, JSON validity, shell script syntax, service worker
 * assets, version parity, code hygiene, and prevents committing private
 * runtime databases or Matter fabric keys into tracked files.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IGNORE_DIRS = new Set(["node_modules", ".git", "matter-data", "data"]);
const errors = [];

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(ROOT);

for (const file of files) {
  const rel = path.relative(ROOT, file);
  const ext = path.extname(file);

  if (ext === ".mjs" || ext === ".js") {
    // 1. Native V8 syntax validation
    try {
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    } catch (err) {
      errors.push(`[syntax] ${rel}: ${err.stderr?.toString().trim() || err.message}`);
    }

    const src = fs.readFileSync(file, "utf8");
    const lines = src.split("\n");
    const isSelf = rel === "scripts/lint.mjs";
    const usesChildProcess = /\bnode:child_process\b|\bchild_process\b/.test(src);

    lines.forEach((line, idx) => {
      const ln = idx + 1;
      if (!isSelf && /\bdebugger\b/.test(line)) {
        errors.push(`[hygiene] ${rel}:${ln}: Unexpected debugger statement`);
      }
      if (!isSelf && /\beval\s*\(/.test(line)) {
        errors.push(`[security] ${rel}:${ln}: Avoid eval()`);
      }
      if (!isSelf && /\bnew\s+Function\s*\(/.test(line)) {
        errors.push(`[security] ${rel}:${ln}: Avoid new Function()`);
      }
      if (!isSelf && usesChildProcess && /(?:^|[^.\w])exec(?:Sync)?\s*\(/.test(line)) {
        errors.push(`[security] ${rel}:${ln}: Prefer execFile() over shell exec()`);
      }
      if (/[ \t]+$/.test(line)) {
        errors.push(`[style] ${rel}:${ln}: Trailing whitespace`);
      }
    });
  } else if (ext === ".json") {
    try {
      JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      errors.push(`[json] ${rel}: Invalid JSON: ${err.message}`);
    }
  }
}

// 2. Shell script syntax checks
const startSh = path.join(ROOT, "start.sh");
if (fs.existsSync(startSh)) {
  try {
    execFileSync("bash", ["-n", startSh], { stdio: "pipe" });
  } catch (err) {
    errors.push(`[shell] start.sh: ${err.stderr?.toString().trim() || err.message}`);
  }
}

const entrypointSh = path.join(ROOT, "docker-entrypoint.sh");
if (fs.existsSync(entrypointSh)) {
  try {
    execFileSync("sh", ["-n", entrypointSh], { stdio: "pipe" });
  } catch (err) {
    errors.push(`[shell] docker-entrypoint.sh: ${err.stderr?.toString().trim() || err.message}`);
  }
}

const preCommitHook = path.join(ROOT, ".githooks", "pre-commit");
if (fs.existsSync(preCommitHook)) {
  try {
    execFileSync("bash", ["-n", preCommitHook], { stdio: "pipe" });
  } catch (err) {
    errors.push(`[shell] .githooks/pre-commit: ${err.stderr?.toString().trim() || err.message}`);
  }
}

// 2b. Architectural Guardrails (prevent cross-module regressions statically)
// Rule A: Zero external npm dependencies
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  for (const depField of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const depObj = pkg[depField];
    if (depObj && typeof depObj === "object" && Object.keys(depObj).length > 0) {
      errors.push(`[arch] package.json: ${depField} must remain empty (zero external npm dependencies)`);
    }
  }
} catch {}

// Rule B: Single-source-of-truth meter reads + unsafe nullable .get?.() + EN442 radiator rating + non-volatile fingerprints
for (const file of files) {
  const rel = path.relative(ROOT, file);
  if (!rel.startsWith("src/") && !rel.startsWith("public/js/")) continue;
  if (!rel.endsWith(".mjs")) continue;
  const src = fs.readFileSync(file, "utf8");
  const lines = src.split("\n");

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    // Unsafe nullable `.get?.(` (crashes with TypeError when object is null/undefined; must use `?.get?.(`)
    if (/[A-Za-z0-9_]\.get\?\.\(/.test(line)) {
      errors.push(`[arch] ${rel}:${ln}: Unsafe nullable .get?.() — use ?.get?.() instead`);
    }
    // Single-source-of-truth meter reads outside db.mjs & smart-meter.mjs must route through filterPublishedMeterRows()
    if (
      rel.startsWith("src/") &&
      rel !== "src/db.mjs" &&
      rel !== "src/smart-meter.mjs" &&
      /\bgetMeterReadingsSince(?:\?\.)?\s*\(/.test(line)
    ) {
      const ctx = lines.slice(Math.max(0, idx - 2), Math.min(lines.length, idx + 3)).join("\n");
      if (!/filterPublishedMeterRows\s*\(/.test(ctx) && !/lint-allow-raw-meter:/.test(ctx)) {
        errors.push(`[arch] ${rel}:${ln}: Raw getMeterReadingsSince() outside smart-meter.mjs must wrap in filterPublishedMeterRows()`);
      }
    }
    // Non-volatile Advisor fingerprints in src/insights.mjs (must stay config/strategy-keyed so 14d snoozes persist)
    if (rel === "src/insights.mjs" && /\bfingerprint\s*:/.test(line)) {
      if (/\$\{[^}]*(?:Sav|Gbp|Rmse|Date\.now|Math\.round|dailySav|monthlySav)[^}]*\}/.test(line)) {
        errors.push(`[arch] ${rel}:${ln}: Volatile metric interpolated into Advisor snooze fingerprint`);
      }
    }
    // Explicit EN 442 radiatorRatedKwAtDt50 and live windMult on every computeOptimalFlowTempC() call in src/automation.mjs
    if (rel === "src/automation.mjs" && /computeOptimalFlowTempC\s*\(\s*\{/.test(line)) {
      const callBlock = lines.slice(idx, Math.min(lines.length, idx + 16)).join("\n");
      if (!/\bradiatorRatedKwAtDt50\b/.test(callBlock)) {
        errors.push(`[arch] ${rel}:${ln}: computeOptimalFlowTempC() must pass derived radiatorRatedKwAtDt50 (do not fall back to hardcoded 6.5 kW)`);
      }
      if (!/\bwindMult\b/.test(callBlock)) {
        errors.push(`[arch] ${rel}:${ln}: computeOptimalFlowTempC() must pass live windMult for wind-compensated flow modulation`);
      }
    }
    // Forbid EnergyCostService options-wrapper calls (must pass positional (getConfig, db))
    if (rel.startsWith("src/") && /new\s+EnergyCostService\s*\([^,]+,\s*\{/.test(line)) {
      errors.push(`[arch] ${rel}:${ln}: Pass positional (getConfig, db) to EnergyCostService instead of an options wrapper`);
    }
    // Forbid nonexistent this.setControlStrategy() calls (use this.setEmpcStrategy())
    if (rel.startsWith("src/") && /\bthis\.setControlStrategy\s*\(/.test(line)) {
      errors.push(`[arch] ${rel}:${ln}: Nonexistent this.setControlStrategy() — use this.setEmpcStrategy()`);
    }
    // Forbid hardcoded currency symbol '£' in public/js/*.mjs outside units.mjs & user-guide.mjs
    if (rel.startsWith("public/js/") && rel !== "public/js/units.mjs" && rel !== "public/js/user-guide.mjs") {
      const codeOnly = line.replace(/\/\/.*$/, "");
      if (codeOnly.includes("£")) {
        errors.push(`[arch] ${rel}:${ln}: Raw hardcoded '£' forbidden in public/js/*.mjs — use formatCurrency()/resolveLocale() from ./units.mjs`);
      }
    }
  });
}

// 3. Service worker precache ASSETS two-way parity & client version constant check
const swPath = path.join(ROOT, "public", "sw.js");
if (fs.existsSync(swPath)) {
  const swSrc = fs.readFileSync(swPath, "utf8");
  const swCacheMatch = swSrc.match(/const\s+CACHE_NAME\s*=\s*"([^"]+)"/);
  const appPathForSw = path.join(ROOT, "public", "app.js");
  if (swCacheMatch && fs.existsSync(appPathForSw)) {
    const appSrcForSw = fs.readFileSync(appPathForSw, "utf8");
    const clientCacheMatch = appSrcForSw.match(/const\s+CLIENT_PWA_CACHE\s*=\s*"([^"]+)"/);
    if (!clientCacheMatch || clientCacheMatch[1] !== swCacheMatch[1]) {
      errors.push(`[pwa] CACHE_NAME mismatch: public/sw.js=${swCacheMatch[1]}, public/app.js CLIENT_PWA_CACHE=${clientCacheMatch ? clientCacheMatch[1] : "missing"}`);
    }
  }
  const match = swSrc.match(/const\s+ASSETS\s*=\s*\[([\s\S]*?)\]/);
  if (match) {
    const assetPaths = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const assetSet = new Set(assetPaths);
    for (const a of assetPaths) {
      if (a === "/" || a === "./") continue;
      const diskPath = path.join(ROOT, "public", a.replace(/^\.?\//, ""));
      if (!fs.existsSync(diskPath)) {
        errors.push(`[pwa] public/sw.js: Precached asset missing: ${a}`);
      }
    }
    const jsDir = path.join(ROOT, "public", "js");
    if (fs.existsSync(jsDir)) {
      if (!assetSet.has("./js/units.mjs")) {
        errors.push("[arch] public/sw.js: Missing ./js/units.mjs in precache ASSETS (required for multi-currency/unit formatting offline)");
      }
      for (const entry of fs.readdirSync(jsDir)) {
        if (!entry.endsWith(".mjs")) continue;
        const expected = `./js/${entry}`;
        if (!assetSet.has(expected)) {
          errors.push(`[pwa] public/sw.js: Missing public/js module in ASSETS: ${expected}`);
        }
      }
    }
  }
}

// 3b. Contextual help topic parity (data-help in public/index.html <-> HELP_TOPICS in public/app.js)
const indexHtmlPath = path.join(ROOT, "public", "index.html");
const appJsPath = path.join(ROOT, "public", "app.js");
if (fs.existsSync(indexHtmlPath) && fs.existsSync(appJsPath)) {
  const htmlSrc = fs.readFileSync(indexHtmlPath, "utf8");
  const appSrc = fs.readFileSync(appJsPath, "utf8");
  const htmlTopics = new Set([...htmlSrc.matchAll(/data-help="([^"]+)"/g)].map((m) => m[1]));
  const topicsBlock = appSrc.match(/const\s+HELP_TOPICS\s*=\s*\{([\s\S]*?)\n\};/);
  if (!topicsBlock) {
    errors.push("[help] public/app.js: Could not locate HELP_TOPICS map");
  } else {
    const jsTopics = new Set([...topicsBlock[1].matchAll(/^\s{2}([A-Za-z0-9_]+)\s*:\s*\{/gm)].map((m) => m[1]));
    for (const topic of htmlTopics) {
      if (!jsTopics.has(topic)) {
        errors.push(`[help] public/index.html references unknown data-help="${topic}" missing from HELP_TOPICS`);
      }
    }
    for (const topic of jsTopics) {
      if (!htmlTopics.has(topic)) {
        errors.push(`[help] public/app.js defines unused HELP_TOPICS.${topic} not referenced in public/index.html`);
      }
    }
  }

  // 3c. Frontend DOM ID parity, API route parity & ghost-key regression guard
  const publicJsDir = path.join(ROOT, "public", "js");
  const frontendFiles = [
    { rel: "public/app.js", src: appSrc },
    ...(fs.existsSync(publicJsDir)
      ? fs.readdirSync(publicJsDir)
          .filter((f) => f.endsWith(".mjs"))
          .map((f) => ({ rel: `public/js/${f}`, src: fs.readFileSync(path.join(publicJsDir, f), "utf8") }))
      : []),
  ];

  const declaredDomIds = new Set([...htmlSrc.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const ff of frontendFiles) {
    for (const m of ff.src.matchAll(/\bid="([^"$]+)"/g)) declaredDomIds.add(m[1]);
  }
  for (const ff of frontendFiles) {
    const lines = ff.src.split("\n");
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(/(?:\$|getElementById)\(\s*"([^"]+)"\s*\)/g)) {
        if (!declaredDomIds.has(m[1])) {
          errors.push(`[dom] ${ff.rel}:${idx + 1}: Referenced DOM id="${m[1]}" not found in public/index.html or dynamic markup`);
        }
      }
    });
  }

  const serverPath = path.join(ROOT, "src", "server.mjs");
  if (fs.existsSync(serverPath)) {
    const serverSrc = fs.readFileSync(serverPath, "utf8");
    const serverApiPaths = new Set([...serverSrc.matchAll(/"(\/api\/[a-z0-9/_-]+)"/gi)].map((m) => m[1]));
    const appLines = appSrc.split("\n");
    appLines.forEach((line, idx) => {
      // Match static API endpoints passed to api(), fetch(apiUrl()), EventSource(apiUrl()), downloadFileFromApi()
      for (const m of line.matchAll(/(?:api\([^)]*,|apiUrl\(|downloadFileFromApi\()\s*["`](\/api\/[a-z0-9/_-]+)(?:\?[^"`]*)?["`]/gi)) {
        const route = m[1];
        if (!serverApiPaths.has(route)) {
          errors.push(`[api] public/app.js:${idx + 1}: Frontend calls "${route}" which is not registered in src/server.mjs`);
        }
      }
    });

    // Verify every /api/... endpoint cited in public/js/user-guide.mjs is registered in src/server.mjs
    const guidePath = path.join(ROOT, "public", "js", "user-guide.mjs");
    if (fs.existsSync(guidePath)) {
      const guideLines = fs.readFileSync(guidePath, "utf8").split("\n");
      const GUIDE_EXTERNAL_API_ALLOWLIST = new Set(["/api/websocket", "/api/hassio_ingress"]);
      guideLines.forEach((line, idx) => {
        for (const m of line.matchAll(/(\/api\/[a-z0-9/_-]+)/gi)) {
          const route = m[1];
          if (GUIDE_EXTERNAL_API_ALLOWLIST.has(route) || route.startsWith("/api/hassio_ingress/")) continue;
          if (!serverApiPaths.has(route)) {
            errors.push(`[guide] public/js/user-guide.mjs:${idx + 1}: Cited endpoint "${route}" is not registered in src/server.mjs`);
          }
        }
      });
    }
  }

  // Forbid raw browser-local .getHours() in frontend JS outside public/js/time.mjs so wall-clock uses getHomeTz()
  for (const ff of frontendFiles) {
    if (ff.rel === "public/js/time.mjs") continue;
    const lines = ff.src.split("\n");
    lines.forEach((line, idx) => {
      const code = line.replace(/\/\/.*$/, "");
      if (/\.getHours\s*\(/.test(code)) {
        errors.push(`[tz] ${ff.rel}:${idx + 1}: Avoid browser-local .getHours() — use getHomeMinutesOfDay(getHomeTz()) / formatHomeTime()`);
      }
    });
  }

  const GHOST_KEY_RULES = [
    { re: /\bhtcCi95WPerK\b/, fix: "htcCi95" },
    { re: /\bpiHeatingDemandPct\b/, fix: "piHeatingDemand" },
    { re: /\bhygro\.operative\b/, fix: "hygro.tOperativeC" },
    { re: /\bserviceDueSoon\b/, fix: "serviceDue / serviceOverdue" },
    { re: /\.bleedDue\b/, fix: "bleedCheckDue" },
    { re: /\bbridges\.legionellaAdvisory\b/, fix: "bridges.localMeter.legionellaAdvisory" },
    { re: /\.bestWindowStart\b/, fix: "recommendedSlot.fromMs" },
  ];
  for (const ff of frontendFiles) {
    const lines = ff.src.split("\n");
    lines.forEach((line, idx) => {
      for (const rule of GHOST_KEY_RULES) {
        if (rule.re.test(line)) {
          errors.push(`[contract] ${ff.rel}:${idx + 1}: Stale/wrong API field alias matched ${rule.re} — use ${rule.fix}`);
        }
      }
    });
  }
}

// 4. Version parity check (package.json vs Home Assistant add-on config.yaml)
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const yamlPath = path.join(ROOT, "unbound-heat", "config.yaml");
  if (fs.existsSync(yamlPath)) {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    const m = yaml.match(/^version:\s*"([^"]+)"/m);
    if (!m || m[1] !== pkg.version) {
      errors.push(`[version] Mismatch: package.json=${pkg.version}, unbound-heat/config.yaml=${m ? m[1] : "missing"}`);
    }
  }
} catch (err) {
  errors.push(`[version] Could not verify version parity: ${err.message}`);
}

// 5. Git tracked-files & secret-content guard against committing databases, keys, tokens, or env files
const SECRET_CONTENT_PATTERNS = [
  { name: "PEM private key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "Live API secret key", re: /\bsk_live_[A-Za-z0-9]{12,}\b/ },
  { name: "Slack bot token", re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  { name: "Telegram bot token", re: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/ },
  { name: "Discord webhook URL", re: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/ },
];

if (fs.existsSync(path.join(ROOT, ".git"))) {
  try {
    const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const t of tracked) {
      if (
        /^data\//.test(t) ||
        /^matter-data\//.test(t) ||
        /\.db($|-wal$|-shm$)/.test(t) ||
        /(^|\/)\.env(\.|$)/.test(t) ||
        /\.(pem|key|p12)$/i.test(t)
      ) {
        errors.push(`[privacy] Tracked sensitive/runtime file: ${t}`);
        continue;
      }
      if (t === "scripts/lint.mjs" || /^tests\//.test(t)) continue;
      if (!/\.(mjs|js|json|html|css|ya?ml|md|sh|txt)$/i.test(t)) continue;
      const fullPath = path.join(ROOT, t);
      if (!fs.existsSync(fullPath)) continue;
      const content = fs.readFileSync(fullPath, "utf8");
      for (const pat of SECRET_CONTENT_PATTERNS) {
        if (pat.re.test(content)) {
          errors.push(`[secret] Potential ${pat.name} detected in tracked file: ${t}`);
        }
      }
    }
  } catch (err) {
    errors.push(`[git] Could not inspect tracked files: ${err.message}`);
  }
}

if (errors.length > 0) {
  console.error(`Lint failed with ${errors.length} issue(s):\n` + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

console.log(`Lint passed (${files.length} files checked).`);
