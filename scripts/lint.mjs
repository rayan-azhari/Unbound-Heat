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

// 3. Service worker precache ASSETS existence check
const swPath = path.join(ROOT, "public", "sw.js");
if (fs.existsSync(swPath)) {
  const swSrc = fs.readFileSync(swPath, "utf8");
  const match = swSrc.match(/const\s+ASSETS\s*=\s*\[([\s\S]*?)\]/);
  if (match) {
    const assetPaths = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    for (const a of assetPaths) {
      if (a === "/" || a === "./") continue;
      const diskPath = path.join(ROOT, "public", a.replace(/^\.?\//, ""));
      if (!fs.existsSync(diskPath)) {
        errors.push(`[pwa] public/sw.js: Precached asset missing: ${a}`);
      }
    }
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

// 5. Git tracked-files guard against committing databases, keys, or env files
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
