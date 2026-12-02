#!/usr/bin/env node
// E2E launcher: runs a whole e2e run (Playwright's runner, global setup, workers and `webServer`) in
// an environment built from scratch, one run at a time, inside the sandbox. Copied from the
// blueprint's templates/e2e/ to <repo root>/e2e/launch.mjs, with verdict.mjs beside it; the rules
// are the project's docs/acceptance.md (template: the blueprint's templates/docs/acceptance.md).
//
//   node e2e/launch.mjs [--expect <files...> --] <command...>   run <command> (exit: its code, or
//                                                              with --expect the verdict's: 0 = ok;
//                                                              --expect takes whole files, so a
//                                                              command that may filter tests is
//                                                              not run)
//   node e2e/launch.mjs --check                                file checks only (exit 0 or 1)
//
// Refused (stderr `refused: <why>`, exit 3; with --check exit 1), before anything is written:
// - `.e2e` or `.e2e/home` is a symlink, or `.e2e` is not a folder;
// - e2e/e2e.env or env.example is missing; an e2e.env line is not NAME=value, or a name repeats;
// - env.example names a variable e2e.env lacks (`NAME=` and commented `# NAME=` lines both count);
// - e2e.env sets no `<APP>_E2E=1`, a `*_E2E` name to anything but 1 or one env.example does not
//   name (a stale flag must not leave e2e mode off), sets NODE_ENV=production, or sets a name the
//   launcher sets (HOME, PATH, E2E_BLANKED, E2E_SET, PLAYWRIGHT_JSON_OUTPUT_*);
// - a URL value's host is not localhost, 127.0.0.1, ::1 or a name under .invalid or .test; a URL
//   holds a credential that is not empty or `e2e-...`: its user or password under a name like the
//   pattern below, or a query parameter named like it (e2e.env is committed);
// - a `file:` value, or a value of a name ending _DIR, _PATH, _DB or _HOME, is empty or resolves
//   outside .e2e/ (also through a symlink already there);
// - any other value of a name like KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|DSN|WEBHOOK (any case) is
//   not empty, `e2e-...`, true, false or digits (it may be a real secret);
// - run only: not the sandbox. All three must hold, else refused: SANDBOX_RUNTIME is 1 (the sandbox
//   sets it); every network interface address is internal (the sandbox's network has loopback
//   only); no public address accepts a direct TCP connect (no proxy applies to it) within 2 s. No
//   variable or switch skips this; tests pass their own check through run()'s `sandbox` option.
// Not run (stderr `not run: <why>`, exit 4): another run holds .e2e/run.lock (flock), or flock is
// missing; with --expect (the verdict needs whole files), the command holds an argument starting
// `-` other than -c, --config, --reporter, -j, --workers, --trace, --output and the `--name=value`
// forms of those (an allow list: -g, --grep, --project, --test-list, --last-failed, --shard and any
// flag a later Playwright adds may drop tests from the report), or an argument ending :<line> or
// :<line>:<column> (it picks tests inside a file). The lock is on the open lock file, held by the
// launcher and passed to its child, so the kernel frees it when both have exited, by any route; no
// stale lock.
//
// The child's environment, nothing else from the caller (no exported, direnv or tunnel variables,
// no proxy variables, no NODE_OPTIONS): PATH USER LOGNAME SHELL TERM LANG LC_ALL TMPDIR CI as given;
// HOME=<root>/.e2e/home, made fresh each run under the lock (removed, links never followed, so no
// credential file or link survives), with XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME and
// XDG_CACHE_HOME under it; tool locations from the real home unless given (PLAYWRIGHT_BROWSERS_PATH,
// COREPACK_HOME, PNPM_HOME: pnpm is a corepack shim that would otherwise fetch itself);
// PLAYWRIGHT_JSON_OUTPUT_FILE=<root>/.e2e/report.json (absolute: wins over the NAME variable and a
// config's outputFile); then every e2e.env entry (empty ones as '', so no loader fills them); then
// E2E_BLANKED (the empty names) and E2E_SET (the others), comma-separated. The old report is removed
// before the child starts, and with --expect the verdict is judged while the lock is still held.
import { spawn, spawnSync } from 'node:child_process';
import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import net from 'node:net';
import { homedir, networkInterfaces, constants as osConstants } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verdict } from './verdict.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PASSED = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'TMPDIR', 'CI'];
const TOOLS = {
  PLAYWRIGHT_BROWSERS_PATH: '.cache/ms-playwright',
  COREPACK_HOME: '.cache/node/corepack',
  PNPM_HOME: '.local/share/pnpm',
};
const XDG = {
  XDG_CONFIG_HOME: '.config',
  XDG_DATA_HOME: '.local/share',
  XDG_STATE_HOME: '.local/state',
  XDG_CACHE_HOME: '.cache',
};
// Public addresses only a machine with a route out can reach (Cloudflare and Google DNS, port 443).
export const PROBE_TARGETS = [
  ['1.1.1.1', 443],
  ['8.8.8.8', 443],
];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const PATH_NAME = /(_DIR|_PATH|_DB|_HOME)$/;
const RESERVED = /^(HOME|PATH|E2E_BLANKED|E2E_SET|PLAYWRIGHT_JSON_OUTPUT_.*)$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A name that may hold a secret, and the values such a name may hold in e2e.env besides empty,
// `file:` and URLs (those are path- or host-checked): test values only.
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|DSN|WEBHOOK/i;
const TEST_VALUE = /^(e2e-.*|true|false|\d+)$/;
// With --expect, the only flags the command may hold (the runner's included): any other may drop
// tests from the report the verdict reads, as may an argument ending :<line> or :<line>:<column>.
const ALLOWED_FLAGS = new Set(['-c', '--config', '--reporter', '-j', '--workers', '--trace', '--output']);
const ALLOWED_VALUE = /^--(config|reporter|workers|trace|output)=/;
const LINE_ARG = /:\d+(:\d+)?$/;
const mayFilter = (arg) =>
  arg.startsWith('-') ? !ALLOWED_FLAGS.has(arg) && !ALLOWED_VALUE.test(arg) : LINE_ARG.test(arg);

class Refusal extends Error {}
const refuse = (why) => {
  throw new Refusal(why);
};

/** True when any target accepts a TCP connection within `ms`; any error or timeout counts as no. */
export function networkReachable(targets = PROBE_TARGETS, ms = 2000) {
  const one = ([host, port]) =>
    new Promise((done) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => finish(false), ms);
      const finish = (ok) => {
        clearTimeout(timer);
        socket.destroy();
        done(ok);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  return Promise.all(targets.map(one)).then((all) => all.some(Boolean));
}

/**
 * Why this is not the sandbox, or null (see the header). An interface address not known to be
 * internal counts as outside.
 */
export async function outsideSandbox({ env = process.env, interfaces = networkInterfaces(), probe = networkReachable } = {}) {
  if (env.SANDBOX_RUNTIME !== '1') return 'not in the sandbox (SANDBOX_RUNTIME is not 1)';
  for (const [name, addresses] of Object.entries(interfaces ?? {})) {
    if ((addresses ?? []).some((a) => a?.internal !== true)) return `network interface ${name} (run inside the sandbox)`;
  }
  if (await probe()) return 'network reachable (run inside the sandbox)';
  return null;
}

/** NAME=value lines; `#` comments and blank lines skipped; one pair of surrounding quotes removed. */
export function parseEnvFile(text, label) {
  const entries = new Map();
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const m = /^([^=\s]+)=(.*)$/.exec(line);
    if (!m || !NAME.test(m[1])) refuse(`${label} line ${i + 1} is not NAME=value`);
    if (entries.has(m[1])) refuse(`${label} sets ${m[1]} twice`);
    const q = /^(["'])(.*)\1$/.exec(m[2]);
    entries.set(m[1], q ? q[2] : m[2]);
  });
  return entries;
}

/** Names env.example lists: `NAME=` lines and commented `# NAME=` lines; other comments are prose. */
export function exampleNames(text) {
  const names = new Set();
  for (const line of text.split('\n')) {
    const m = /^\s*(?:#\s*)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (m) names.add(m[1]);
  }
  return names;
}

const within = (base, p) => {
  const rel = relative(base, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

// A path value must resolve under <root>/.e2e, and no part of it already there may be a link leading
// out of .e2e or nowhere (a dangling link would let a later mkdir create its target).
function checkPath(root, name, path) {
  if (path === '') refuse(`${name} is empty (a path under .e2e/ is needed)`);
  const e2e = join(root, '.e2e');
  const abs = resolve(root, path);
  if (!within(e2e, abs)) refuse(`${name} resolves outside .e2e/: ${abs}`);
  if (!existsSync(e2e)) return;
  const realE2e = realpathSync(e2e);
  let at = e2e;
  for (const part of relative(e2e, abs).split('/').filter(Boolean)) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isSymbolicLink()) continue;
    let target = null;
    try {
      target = realpathSync(at);
    } catch {
      target = null;
    }
    if (target === null || !within(realE2e, target)) {
      refuse(`${name} resolves outside .e2e/ through a link: ${at}`);
    }
  }
}

function filePath(name, value) {
  let p = value.slice('file:'.length);
  if (p.startsWith('//')) {
    let url;
    try {
      url = new URL(value);
    } catch {
      refuse(`${name} is not a readable file: URL`);
    }
    if (url.host !== '' && url.host !== 'localhost') refuse(`${name} names a file on ${url.host}`);
    p = decodeURIComponent(url.pathname);
  } else {
    p = p.split('?')[0];
  }
  return p;
}

const localHost = (host) =>
  LOCAL_HOSTS.has(host) || host.endsWith('.invalid') || host.endsWith('.test');

// A credential inside a URL may hold only nothing or an `e2e-` test value: its user and password
// under a secret-like name, and any query parameter named like a secret (`?authToken=`) under any
// name. Returns the part that may hold a real secret, or null.
const credentialOk = (v) => v === '' || v.startsWith('e2e-');
function urlCredential(name, url) {
  if (SECRET_NAME.test(name)) {
    for (const raw of [url.username, url.password]) {
      let v = null;
      try {
        v = decodeURIComponent(raw);
      } catch {
        v = null;
      }
      if (v === null || !credentialOk(v)) return 'user or password';
    }
  }
  for (const [key, value] of url.searchParams) {
    if (SECRET_NAME.test(key) && !credentialOk(value)) return `${key} parameter`;
  }
  return null;
}

/** The file checks (also `--check`). Returns the e2e.env entries; throws a Refusal. */
export function checkFiles(root = ROOT) {
  for (const p of ['.e2e', '.e2e/home']) {
    const st = lstatSync(join(root, p), { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) refuse(`${p} is a symlink`);
    if (st && !st.isDirectory()) refuse(`${p} is not a folder`);
  }
  const envFile = join(root, 'e2e', 'e2e.env');
  const exampleFile = join(root, 'env.example');
  if (!existsSync(envFile)) refuse('e2e/e2e.env missing');
  if (!existsSync(exampleFile)) refuse('env.example missing');
  const env = parseEnvFile(readFileSync(envFile, 'utf8'), 'e2e/e2e.env');
  const names = exampleNames(readFileSync(exampleFile, 'utf8'));
  for (const name of names) {
    if (!env.has(name)) refuse(`e2e/e2e.env lacks ${name} (named in env.example)`);
  }
  const flags = [...env].filter(([n]) => /_E2E$/.test(n));
  if (flags.length === 0) refuse('e2e/e2e.env sets no <APP>_E2E=1');
  for (const [n, v] of flags) {
    if (v !== '1') refuse(`e2e/e2e.env sets ${n}=${v} (every *_E2E name is 1)`);
    if (!names.has(n)) refuse(`${n} is not named in env.example`);
  }
  for (const [name, value] of env) {
    if (RESERVED.test(name)) refuse(`e2e/e2e.env sets ${name}, which the launcher sets`);
    if (name === 'NODE_ENV' && value.trim() === 'production') refuse('e2e/e2e.env sets NODE_ENV=production');
    if (/^file:/i.test(value)) {
      checkPath(root, name, filePath(name, value));
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      let url;
      try {
        url = new URL(value);
      } catch {
        refuse(`${name} is not a readable URL`);
      }
      const host = url.hostname.toLowerCase();
      if (!localHost(host)) refuse(`${name} names a host that is not local: ${host}`);
      const part = urlCredential(name, url);
      if (part) refuse(`${name} is a URL whose ${part} may be a real secret (use an e2e- test value)`);
      if (PATH_NAME.test(name)) refuse(`${name} is a URL (a path under .e2e/ is needed)`);
    } else if (PATH_NAME.test(name)) {
      checkPath(root, name, value);
    } else if (SECRET_NAME.test(name) && value !== '' && !TEST_VALUE.test(value)) {
      refuse(`${name} holds a value that may be a real secret (use an e2e- test value)`);
    }
  }
  return env;
}

/** The child's environment (see the header). */
export function buildEnv(root, entries, parent = process.env) {
  const realHome = parent.HOME || homedir();
  const home = join(root, '.e2e', 'home');
  const env = {};
  for (const name of PASSED) if (parent[name] !== undefined) env[name] = parent[name];
  env.HOME = home;
  for (const [name, sub] of Object.entries(XDG)) env[name] = join(home, sub);
  for (const [name, sub] of Object.entries(TOOLS)) env[name] = parent[name] || join(realHome, sub);
  env.PLAYWRIGHT_JSON_OUTPUT_FILE = join(root, '.e2e', 'report.json');
  for (const [name, value] of entries) env[name] = value;
  env.E2E_BLANKED = [...entries].filter(([, v]) => v === '').map(([n]) => n).join(',');
  env.E2E_SET = [...entries].filter(([, v]) => v !== '').map(([n]) => n).join(',');
  return env;
}

function takeLock(root) {
  const file = join(root, '.e2e', 'run.lock');
  let fd;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW);
  } catch (e) {
    if (e.code === 'ELOOP') refuse('.e2e/run.lock is a symlink');
    throw e;
  }
  const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (r.error?.code === 'ENOENT') return { notRun: 'flock not found' };
  if (r.status === 1) return { notRun: 'e2e run in progress' };
  if (r.status !== 0) return { notRun: `flock failed: ${String(r.stderr).trim() || r.status}` };
  return { fd };
}

const usage = () => {
  process.stderr.write('usage: node e2e/launch.mjs [--expect <files...> --] <command...> | --check\n');
  return 2;
};

/**
 * Runs the launcher; returns the exit code. `sandbox`: why this is not the sandbox, or null (tests
 * pass their own); `judge`: the verdict (tests wrap it); `parent`: the caller's environment.
 */
export async function run(argv, { root = ROOT, sandbox = (env) => outsideSandbox({ env }), judge = verdict, parent = process.env } = {}) {
  if (argv[0] === '--check') {
    try {
      const env = checkFiles(root);
      process.stdout.write(`e2e env: ${env.size} names, all local\n`);
      return 0;
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      process.stderr.write(`refused: ${e.message}\n`);
      return 1;
    }
  }
  let expect = null;
  let command = argv;
  if (argv[0] === '--expect') {
    const end = argv.indexOf('--');
    if (end < 0) return usage();
    expect = argv.slice(1, end);
    command = argv.slice(end + 1);
  } else if (argv[0] === '--') {
    command = argv.slice(1);
  }
  if (command.length === 0) return usage();
  const filter = expect === null ? undefined : command.find(mayFilter);
  if (filter !== undefined) {
    process.stderr.write(
      `not run: ${filter} may filter tests (with --expect only -c, --config, --reporter, -j, --workers, --trace, --output and whole files)\n`,
    );
    return 4;
  }
  const e2e = join(root, '.e2e');
  const home = join(e2e, 'home');
  const report = join(e2e, 'report.json');
  let lock;
  let env;
  try {
    const entries = checkFiles(root);
    const why = await sandbox(parent);
    if (why) refuse(why);
    mkdirSync(e2e, { recursive: true });
    lock = takeLock(root);
    if (lock.notRun) {
      process.stderr.write(`not run: ${lock.notRun}\n`);
      return 4;
    }
    // Under the lock: a fresh home (rmSync removes links, never their targets) and no old report.
    if (lstatSync(home, { throwIfNoEntry: false })?.isSymbolicLink()) refuse('.e2e/home is a symlink');
    rmSync(home, { recursive: true, force: true });
    for (const sub of ['', ...Object.values(XDG)]) mkdirSync(join(home, sub), { recursive: true });
    rmSync(report, { force: true });
    env = buildEnv(root, entries, parent);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    process.stderr.write(`refused: ${e.message}\n`);
    return 3;
  }
  const child = spawn(command[0], command.slice(1), {
    env,
    stdio: ['inherit', 'inherit', 'inherit', lock.fd],
  });
  const code = await new Promise((done) => {
    child.once('error', (e) => {
      process.stderr.write(`not run: ${command[0]}: ${e.code ?? e.message}\n`);
      done(4);
    });
    child.once('exit', (c, signal) => done(signal ? 128 + (osConstants.signals[signal] ?? 1) : c));
  });
  if (expect === null) return code;
  let text = null;
  try {
    text = readFileSync(report, 'utf8');
  } catch {
    text = null;
  }
  const result = judge(text, expect, { reportPath: report, runnerExit: code });
  process.stdout.write(`${result.line}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
