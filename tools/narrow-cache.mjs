#!/usr/bin/env node
// Narrows a settings file's sandbox write access to ~/.cache (W86). Some of ~/.cache holds code the
// owner runs outside the sandbox later (Playwright's and Puppeteer's browsers, which the excluded
// crawler starts; Selenium's drivers; pipx's and Heroku's installs; Hugging Face models, which can
// carry pickled code; the owner's Go build cache). Sessions must not write those. So `~/.cache` in
// `sandbox.filesystem.allowWrite` becomes the folders sandboxed commands write, all data or caches
// nothing outside a session runs:
//   pnpm (package metadata), typescript (type caches), node-gyp (headers for native builds; the
//   compiled module itself lands in the project), fontconfig and mesa_shader_cache (headless
//   Chromium for screenshots), claude-go (the sessions' own Go caches, docs/sandbox.md), gh (API
//   responses of the gh CLI).
// A folder a command still needs shows as a write error in the sandbox: add it here only if
// nothing outside a session runs what it holds.
//
// Run by the owner, outside the sandbox (sessions cannot write settings files):
//   node tools/narrow-cache.mjs [--dry-run] <settings.json> [...]
// Per file: `narrow-cache: <file>: narrowed` (a backup beside it, `<file>.before-W86`, kept),
// `nothing to change` (no `~/.cache` entry), or `REFUSED <why>` (not JSON, no such file, a backup
// already there). Creates the listed folders that do not exist (the sandbox binds only existing
// paths). Exit 0 when no file was refused, 1 otherwise, 2 on a usage error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_DIRS = ['~/.cache/pnpm', '~/.cache/typescript', '~/.cache/node-gyp', '~/.cache/fontconfig',
  '~/.cache/mesa_shader_cache', '~/.cache/claude-go', '~/.cache/gh'];
const WIDE = new Set(['~/.cache', '~/.cache/', '$HOME/.cache', `${os.homedir()}/.cache`, `${os.homedir()}/.cache/`]);

// The new allowWrite list, or null when there is nothing to change. Keeps the order: the folders take
// the place of the wide entry; an entry already there is not repeated.
export function narrowed(list) {
  if (!Array.isArray(list) || !list.some((e) => WIDE.has(e))) return null;
  const out = [];
  for (const e of list) {
    for (const x of WIDE.has(e) ? CACHE_DIRS : [e]) if (!out.includes(x)) out.push(x);
  }
  return out;
}

export function narrowFile(file, { dryRun = false, home = os.homedir() } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return 'REFUSED no such file'; }
  let s;
  try { s = JSON.parse(text); } catch { return 'REFUSED not JSON'; }
  const list = s?.sandbox?.filesystem?.allowWrite;
  const next = narrowed(list);
  if (!next) return 'nothing to change';
  const backup = `${file}.before-W86`;
  if (fs.existsSync(backup)) return `REFUSED ${path.basename(backup)} already there (an earlier run: compare, then remove it)`;
  if (dryRun) return `would narrow: ${list.filter((e) => WIDE.has(e)).join(', ')} -> ${CACHE_DIRS.join(', ')}`;
  for (const d of CACHE_DIRS) fs.mkdirSync(d.replace(/^~/, home), { recursive: true, mode: 0o700 });
  s.sandbox.filesystem.allowWrite = next;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return 'narrowed';
}

function main(argv) {
  const dryRun = argv[0] === '--dry-run';
  const files = dryRun ? argv.slice(1) : argv;
  if (!files.length || files.some((f) => f.startsWith('--'))) {
    console.error('usage: node tools/narrow-cache.mjs [--dry-run] <settings.json> [...]');
    return 2;
  }
  let bad = 0;
  for (const f of files) {
    const r = narrowFile(f, { dryRun });
    if (r.startsWith('REFUSED')) bad++;
    console.log(`narrow-cache: ${f}: ${r}`);
  }
  return bad ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
