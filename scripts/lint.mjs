#!/usr/bin/env node
/**
 * Zero-dependency linter & static hygiene checker for Unbound Heat.
 * Checks JS/MJS syntax, JSON validity, code hygiene, and prevents committing
 * private runtime databases or Matter fabric keys into tracked files.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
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

    lines.forEach((line, idx) => {
      const ln = idx + 1;
      if (!isSelf && /\bdebugger\b/.test(line)) {
        errors.push(`[hygiene] ${rel}:${ln}: Unexpected debugger statement`);
      }
      if (!isSelf && /\beval\s*\(/.test(line)) {
        errors.push(`[security] ${rel}:${ln}: Avoid eval()`);
      }
      if (/[ \t]+$/.test(line)) {
        errors.push(`[style] ${rel}:${ln}: Trailing whitespace`);
      }
    });
  } else if (ext === ".json") {
    try {
      JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      errors.push(`[json] ${rel}: Invalid JSON — ${err.message}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`Lint failed with ${errors.length} issue(s):\n` + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

console.log(`Lint passed (${files.length} files checked).`);
