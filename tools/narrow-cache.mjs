#!/usr/bin/env node
// Moves a settings file's sandbox cache writes to session-only roots (W86). Some of ~/.cache, ~/.npm
// and ~/.local/share/pnpm holds code the owner runs outside the sandbox later (Playwright's and
// Puppeteer's browsers, which the excluded crawler starts; corepack's pnpm; npx and pnpm dlx
// installs; node-gyp's headers; the pnpm store that every project's node_modules links to; the
// owner's Go build cache). Sessions must not write those, and a deny list of subfolders fails on the
// ones a tool creates on demand. So sessions write only two roots of their own:
//   ~/.cache/claude-session (every tool's cache, through the settings `env` below) and
//   ~/.cache/claude-go (the sessions' own Go caches, docs/sandbox.md, "Per project").
// The `env` points the tools there (absolute paths: `env` expands no `~`). A tool that ignores its
// variable fails closed: it writes where the sandbox refuses, a visible error.
//   XDG_CACHE_HOME          claude-session/xdg (typescript, fontconfig, mesa, gh, corepack, node-gyp)
//   npm_config_cache        claude-session/npm (npm, npx)
//   pnpm_config_cache_dir   claude-session/pnpm-cache (pnpm metadata, pnpm dlx)
//   PLAYWRIGHT_BROWSERS_PATH ~/.cache/ms-playwright, the owner's browsers, read-only (never writable)
//   COREPACK_HOME           ~/.cache/node/corepack, the owner's pnpm, read-only (else XDG_CACHE_HOME would
//                           move it where sessions write, and excluded commands would run their copy)
// The env goes only into the user settings (~/.claude/settings.json), which every session merges: a
// committed project file gets the allowWrite change alone, so no account name lands in a repo.
// pnpm 11 and up read `pnpm_config_*`, not `npm_config_*` (pnpm 12.10.1 checked 2026-12-04: it
// ignores npm_config_store_dir), hence the pnpm name. The pnpm store is per project, never shared:
// each project's `.npmrc` sets `store-dir=.pnpm-store` (git-ignored; the template has both), since
// pnpm hardlinks the store into node_modules and one store shared by every project's sessions would
// let a session in one project rewrite files another project runs outside the sandbox.
//
// Run by the owner, outside the sandbox (sessions cannot write settings files):
//   node tools/narrow-cache.mjs [--dry-run] <settings.json> [...]
// Per file, one line: `narrowed` (a backup beside it, `<file>.before-W86`, kept), `nothing to change`,
// or `REFUSED <why>`, the file untouched. Refused: not JSON, no such file, a backup already there, an
// allowWrite entry that is the home folder or an ancestor of ~/.cache, ~/.npm or ~/.local/share/pnpm, a
// glob reaching one of them, a folder under one of them other than the two roots, an `env` key holding a
// different value (user settings only), or a root
// folder that is a link, not a folder, or not the user's. Entries are compared after expanding `~`,
// `$HOME` and `${HOME}`, normalising (`//`, `.`, `..`) and dropping a trailing `/` or `/**`. Creates the
// two roots (700; the sandbox binds only existing paths). A file git tracks adds `; tracked: commit it in
// that repo`, or in a linked worktree `; a worktree: remove it, or commit on the main branch`. Exit 0 when no file was refused, 1 otherwise, 2 on a usage error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CACHE_DIRS = ['~/.cache/claude-session', '~/.cache/claude-go'];
// Replaced by CACHE_DIRS: the wide entries, and the folders the first W86 round listed.
const REPLACED = ['.cache', '.npm', '.local/share/pnpm', '.cache/pnpm', '.cache/typescript', '.cache/node-gyp',
  '.cache/fontconfig', '.cache/mesa_shader_cache', '.cache/gh'];

export const sessionEnv = (home) => ({
  XDG_CACHE_HOME: `${home}/.cache/claude-session/xdg`,
  npm_config_cache: `${home}/.cache/claude-session/npm`,
  pnpm_config_cache_dir: `${home}/.cache/claude-session/pnpm-cache`,
  PLAYWRIGHT_BROWSERS_PATH: `${home}/.cache/ms-playwright`,
  COREPACK_HOME: `${home}/.cache/node/corepack`,
});

class Refusal extends Error {}

// x equals top or lies under it.
const under = (x, top) => x === top || x.startsWith(top === '/' ? '/' : `${top}/`);

export function normalise(entry, home) {
  let e = String(entry);
  if (e === '~' || e.startsWith('~/')) e = home + e.slice(1);
  else e = e.replace(/^\$\{HOME\}(?=\/|$)/, home).replace(/^\$HOME(?=\/|$)/, home);
  e = e.replace(/\/{2,}/g, '/');
  for (let n = ''; n !== e;) { n = e; e = e.replace(/\/\*\*$/, '').replace(/(.)\/$/, '$1'); }
  if (e.startsWith('/')) e = path.posix.normalize(e).replace(/(.)\/$/, '$1');
  return e;
}

// The new allowWrite list, or null when there is nothing to change; throws a Refusal. The roots take
// the place of the first replaced entry; nothing is repeated; every other entry keeps its place.
export function narrowed(list, home = os.homedir()) {
  if (!Array.isArray(list)) return null;
  const H = path.resolve(home), C = `${H}/.cache`;
  const TOPS = [C, `${H}/.npm`, `${H}/.local/share/pnpm`]; // hold code the owner runs outside
  const roots = CACHE_DIRS.map((d) => H + d.slice(1));
  const old = REPLACED.map((d) => `${H}/${d}`);
  const out = [];
  let changed = false;
  const add = (x) => { if (!out.includes(x)) out.push(x); };
  for (const e of list) {
    const n = normalise(e, H);
    // Relative entries resolve against each project; one with `..` can climb to ~/.cache. A variable
    // other than HOME is unknown here. Refuse both rather than guess.
    if (!n.startsWith('/') && (/(^|\/)\.\.(\/|$)/.test(n) || n.startsWith('~'))) throw new Refusal(`${e}: a relative path that climbs out of the project`);
    if (/\$/.test(n)) throw new Refusal(`${e}: a variable other than HOME`);
    const g = n.search(/[*?[\]{}]/);
    if (g >= 0) {
      const lit = n.slice(0, g), cut = lit.lastIndexOf('/');
      const dir = cut > 0 ? lit.slice(0, cut) : cut === 0 ? '/' : '';
      if (dir && !roots.some((r) => under(dir, r)) && TOPS.some((t) => under(t, dir) || under(dir, t))) {
        throw new Refusal(`${e}: a glob reaching ~/.cache, ~/.npm or ~/.local/share/pnpm`);
      }
      add(e);
    } else if (roots.includes(n)) {
      const r = CACHE_DIRS[roots.indexOf(n)];
      if (r !== e) changed = true;
      add(r);
    } else if (roots.some((r) => under(n, r))) add(e);
    else if (old.includes(n)) { changed = true; CACHE_DIRS.forEach(add); }
    else if (TOPS.some((t) => under(t, n))) throw new Refusal(`${e}: the home folder or an ancestor of ~/.cache, ~/.npm or ~/.local/share/pnpm`);
    else if (TOPS.some((t) => under(n, t))) throw new Refusal(`${e}: a folder under ~/.cache, ~/.npm or ~/.local/share/pnpm other than ${CACHE_DIRS.join(' and ')}`);
    else add(e);
  }
  return changed || out.length !== list.length ? out : null;
}

// Creates each root (700) and checks it is a real folder of this user: a link planted there would
// hand sessions its target. Returns the reason to refuse, or ''.
export function prepareDirs(home = os.homedir()) {
  const H = path.resolve(home);
  for (const d of CACHE_DIRS) {
    const p = H + d.slice(1);
    try { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); } catch { /* lstat below says why */ }
    let st = null;
    try { st = fs.lstatSync(p); } catch { /* missing */ }
    const why = !st ? 'missing' : st.isSymbolicLink() ? 'a link' : !st.isDirectory() ? 'not a folder'
      : st.uid !== process.getuid() ? 'not yours' : '';
    if (why) return `${p} is ${why}`;
    fs.chmodSync(p, 0o700);
  }
  return '';
}

const git = (file, ...a) => spawnSync('git', a, { cwd: path.dirname(path.resolve(file)), encoding: 'utf8' });
// The note for a file git tracks: commit it, or, in a linked worktree (its git folder is not the common
// one), remove the worktree or commit on the main branch; '' when untracked.
const trackedNote = (file) => {
  if (git(file, 'ls-files', '--error-unmatch', '--', path.basename(file)).status !== 0) return '';
  const r = git(file, 'rev-parse', '--absolute-git-dir', '--git-common-dir');
  const [gd, common] = (r.stdout || '').trim().split('\n');
  const linked = r.status === 0 && common && path.resolve(path.dirname(path.resolve(file)), common) !== gd;
  return linked ? '; a worktree: remove it, or commit on the main branch' : '; tracked: commit it in that repo';
};
const isUserSettings = (file, home) => {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(file) === real(path.join(home, '.claude', 'settings.json'));
};

export function narrowFile(file, { dryRun = false, home = os.homedir() } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return 'REFUSED no such file'; }
  let s;
  try { s = JSON.parse(text); } catch { return 'REFUSED not JSON'; }
  const list = s?.sandbox?.filesystem?.allowWrite;
  let next;
  try {
    // permissions.additionalDirectories are write roots too: they may hold no wide entry either.
    const extra = s?.permissions?.additionalDirectories;
    if (Array.isArray(extra) && narrowed(extra, home)) return `REFUSED permissions.additionalDirectories holds ${extra.join(', ')}: remove the cache folders there by hand`;
    next = narrowed(list, home);
  } catch (e) { if (e instanceof Refusal) return `REFUSED ${e.message}`; throw e; }
  if (!next) return 'nothing to change';
  const user = isUserSettings(file, home);
  const want = user ? sessionEnv(path.resolve(home)) : {};
  if (s.env !== undefined && (s.env === null || typeof s.env !== 'object' || Array.isArray(s.env))) return 'REFUSED env is not an object';
  const env = s.env ?? {};
  for (const [k, v] of Object.entries(want)) {
    if (k in env && env[k] !== v) return `REFUSED env ${k} is ${JSON.stringify(env[k])}, not ${v}`;
  }
  const backup = `${file}.before-W86`;
  if (fs.existsSync(backup)) return `REFUSED ${path.basename(backup)} already there (an earlier run: compare, then remove it)`;
  const tail = trackedNote(file);
  const envNote = user ? `; env ${Object.keys(want).filter((k) => !(k in env)).join(', ') || 'kept'}` : '; env: user settings only';
  if (dryRun) return `would narrow: ${list.join(', ')} -> ${next.join(', ')}${envNote}${tail}`;
  const bad = prepareDirs(home);
  if (bad) return `REFUSED ${bad}`;
  if (user) s.env = { ...env, ...want };
  s.sandbox.filesystem.allowWrite = next;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return `narrowed${tail}`;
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
