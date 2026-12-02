// Tests of the e2e launcher: node --test templates/e2e/launch.test.mjs. Each test copies launch.mjs
// and verdict.mjs into a temp tree and runs them through a small harness that passes its own
// sandbox check (so the result does not depend on where the tests run: a CI runner is no sandbox);
// L11c tests that check with injected inputs, L11d through the real entry point, L11e as run()'s
// default. No network, no browser.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const HERE = import.meta.dirname;
const NODE = process.execPath;
const EXAMPLE = [
  '# Settings. Use KEY=value lines; e.g. http://localhost:3000 for a local server.',
  'DATABASE_URL=file:./data/local.db',
  '# SMTP_URL=smtp://mail.example.com',
  'APP_STATE_DIR=',
  'APP_BASE_URL=http://localhost:3000',
  'APP_E2E=',
  '',
].join('\n');
const ENV = [
  '# e2e settings (committed, no secrets)',
  'APP_E2E=1',
  'DATABASE_URL=file:./.e2e/seed.db',
  'SMTP_URL=',
  'APP_STATE_DIR=.e2e/state',
  'APP_BASE_URL="http://localhost:3100"',
  '',
].join('\n');
// The harness: the launcher's run() with a sandbox check the test sets (HARNESS_NET=1: the network
// answers), and with HARNESS_SECOND set, a second launcher started while the verdict is judged.
const HARNESS = `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { run } from './e2e/launch.mjs';
import { verdict } from './e2e/verdict.mjs';
const second = process.env.HARNESS_SECOND;
const judge = (...args) => {
  if (second) {
    const r = spawnSync(process.execPath, [new URL('./harness.mjs', import.meta.url).pathname, '--', 'true'],
      { env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: 'utf8' });
    writeFileSync(second, JSON.stringify({ status: r.status, stderr: r.stderr }));
  }
  return verdict(...args);
};
process.exitCode = await run(process.argv.slice(2), {
  sandbox: async () => (process.env.HARNESS_NET === '1' ? 'network reachable (run inside the sandbox)' : null),
  judge,
});
`;

function tree(t, { env = ENV, example = EXAMPLE } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'e2e-launch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'e2e'));
  copyFileSync(join(HERE, 'launch.mjs'), join(root, 'e2e', 'launch.mjs'));
  copyFileSync(join(HERE, 'verdict.mjs'), join(root, 'e2e', 'verdict.mjs'));
  writeFileSync(join(root, 'harness.mjs'), HARNESS);
  if (env !== null) writeFileSync(join(root, 'e2e', 'e2e.env'), env);
  if (example !== null) writeFileSync(join(root, 'env.example'), example);
  return root;
}

const outside = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-outside-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const baseEnv = (extra = {}) => ({ PATH: process.env.PATH, HOME: '/home/someone', TMPDIR: tmpdir(), ...extra });

function launch(root, args, extra = {}) {
  const r = spawnSync(NODE, [join(root, 'harness.mjs'), ...args], {
    cwd: root,
    env: baseEnv(extra),
    encoding: 'utf8',
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

// A command under --expect may hold no flag such as node's -e: its code goes in a script file.
let scripts = 0;
const js = (root, body) => {
  const file = join(root, `script-${++scripts}.cjs`);
  writeFileSync(file, body);
  return [NODE, file];
};

const DUMP = [NODE, '-e', 'process.stdout.write(JSON.stringify(process.env))'];
const childEnv = (root, extra) => {
  const r = launch(root, ['--', ...DUMP], extra);
  assert.equal(r.status, 0, r.err);
  return JSON.parse(r.out);
};

test('L1: the child gets e2e.env values, never the caller\'s exported variables', (t) => {
  const root = tree(t);
  const env = childEnv(root, {
    DATABASE_URL: 'file:/elsewhere/real.db',
    FOO_TOKEN: 'abc',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NODE_OPTIONS: '--max-old-space-size=200',
  });
  assert.equal(env.DATABASE_URL, 'file:./.e2e/seed.db');
  assert.equal(env.APP_BASE_URL, 'http://localhost:3100', 'one pair of quotes removed');
  for (const name of ['FOO_TOKEN', 'HTTP_PROXY', 'NODE_OPTIONS']) assert.ok(!(name in env), name);
});

test('L2: a missing e2e.env is refused (run: exit 3, --check: exit 1), nothing written', (t) => {
  const root = tree(t, { env: null });
  const r = launch(root, ['--', 'true']);
  assert.equal(r.status, 3);
  assert.equal(r.err, 'refused: e2e/e2e.env missing\n');
  assert.ok(!existsSync(join(root, '.e2e')));
  const c = launch(root, ['--check']);
  assert.equal(c.status, 1);
  assert.equal(c.err, 'refused: e2e/e2e.env missing\n');
  const noExample = tree(t, { example: null });
  assert.equal(launch(noExample, ['--check']).err, 'refused: env.example missing\n');
});

test('L3: an env.example name e2e.env lacks is refused, as NAME= and as # NAME=; prose is no name', (t) => {
  for (const line of ['NEW_KEY=x', '# NEW_KEY=x', '  #NEW_KEY=']) {
    const root = tree(t, { example: `${EXAMPLE}${line}\n` });
    const r = launch(root, ['--', 'true']);
    assert.equal(r.status, 3, line);
    assert.equal(r.err, 'refused: e2e/e2e.env lacks NEW_KEY (named in env.example)\n', line);
  }
  const prose = tree(t, { example: `${EXAMPLE}# Set the KEY= line only when needed\n` });
  assert.equal(launch(prose, ['--check']).status, 0);
});

test('L4: non-local URLs, file: values and path names outside .e2e/ are refused', (t) => {
  const out = outside(t);
  const cases = [
    ['APP_HOOK=https://hooks.example.com/x', 'refused: APP_HOOK names a host that is not local: hooks.example.com'],
    ['APP_DB_URL=libsql://real.turso.io', 'refused: APP_DB_URL names a host that is not local: real.turso.io'],
    [`APP_FILE=file:${out}/real.db`, `refused: APP_FILE resolves outside .e2e/: ${out}/real.db`],
    ['APP_FILE=file:./data/local.db', null],
    ['APP_FILE=file://server.example.com/x.db', 'refused: APP_FILE names a file on server.example.com'],
    [`APP_CACHE_DIR=${out}`, `refused: APP_CACHE_DIR resolves outside .e2e/: ${out}`],
    ['APP_CACHE_DIR=', 'refused: APP_CACHE_DIR is empty (a path under .e2e/ is needed)'],
    ['APP_KEY_PATH=../.e2e-other/x', null],
    ['APP_HOME=http://localhost:1/x', 'refused: APP_HOME is a URL (a path under .e2e/ is needed)'],
    ['XDG_DATA_HOME=/home/someone/.local/share', 'refused: XDG_DATA_HOME resolves outside .e2e/: /home/someone/.local/share'],
  ];
  for (const [line, want] of cases) {
    const root = tree(t, { env: `${ENV}${line}\n` });
    const r = launch(root, ['--', 'true']);
    if (want === null) {
      assert.equal(r.status, 3, line);
      assert.match(r.err, /^refused: APP_(FILE|KEY_PATH) resolves outside \.e2e\//, line);
    } else {
      assert.equal(r.err, `${want}\n`, line);
      assert.equal(r.status, 3, line);
    }
  }
  for (const ok of ['APP_A=http://127.0.0.1:9/x', 'APP_B=http://[::1]:9/', 'APP_C=https://mail.invalid', 'APP_D=smtp://x.test:25', 'APP_E_DB=file:.e2e/other.db']) {
    const root = tree(t, { env: `${ENV}${ok}\n` });
    assert.equal(launch(root, ['--check']).status, 0, ok);
  }
});

test('L4c: a secret-like name holds only a test value (empty, e2e-..., true, false, digits) or a checked path or URL; a URL no real credential', (t) => {
  for (const [line, name] of [['APP_API_KEY=sk_live_abc', 'APP_API_KEY'], ['stripe_webhook_secret=whsec_x', 'stripe_webhook_secret'], ['APP_PASSWORD="hunter2"', 'APP_PASSWORD']]) {
    const r = launch(tree(t, { env: `${ENV}${line}\n` }), ['--', 'true']);
    assert.equal(r.err, `refused: ${name} holds a value that may be a real secret (use an e2e- test value)\n`, line);
    assert.equal(r.status, 3, line);
  }
  for (const ok of ['APP_API_KEY=e2e-key', 'AUTH_TRUST_HOST=true', 'APP_AUTH_OFF=false', 'APP_TOKEN_TTL=3600', 'NEXTAUTH_URL=http://localhost:3100', 'APP_KEY_PATH=.e2e/k', 'APP_SECRET_DB=file:.e2e/s.db', 'APP_TOKEN=']) {
    const c = launch(tree(t, { env: `${ENV}${ok}\n` }), ['--check']);
    assert.equal(c.status, 0, `${ok}: ${c.err}`);
  }
  // A local URL may still carry a credential: its user or password under a secret-like name, or a
  // query parameter named like a secret under any name. Only nothing or an e2e- value passes.
  for (const [line, name, part] of [
    ['APP_WEBHOOK_URL=http://u:sk@localhost', 'APP_WEBHOOK_URL', 'user or password'],
    ['APP_WEBHOOK_URL=http://e2e-u:sk_live_1@localhost:3100/hook', 'APP_WEBHOOK_URL', 'user or password'],
    ['APP_AUTH_URL=https://ghp_abc@localhost', 'APP_AUTH_URL', 'user or password'],
    ['APP_DB_AUTH=libsql://localhost:8080?authToken=x', 'APP_DB_AUTH', 'authToken parameter'],
    ['REPLICA_URL=libsql://localhost:8080?authToken=x', 'REPLICA_URL', 'authToken parameter'],
    ['APP_BASE_URL2=http://localhost:3100/?a=1&api_key=k', 'APP_BASE_URL2', 'api_key parameter'],
  ]) {
    const r = launch(tree(t, { env: `${ENV}${line}\n` }), ['--', 'true']);
    assert.equal(r.err, `refused: ${name} is a URL whose ${part} may be a real secret (use an e2e- test value)\n`, line);
    assert.equal(r.status, 3, line);
  }
  for (const ok of ['APP_WEBHOOK_URL=http://e2e-u:e2e-pw@localhost', 'APP_WEBHOOK_URL=http://localhost:3100/hook', 'APP_DB_AUTH=libsql://localhost:8080?authToken=e2e-x', 'REPLICA_URL=libsql://localhost:8080?authToken=', 'REPLICA_URL=postgres://user:pw@localhost/db']) {
    const c = launch(tree(t, { env: `${ENV}${ok}\n` }), ['--check']);
    assert.equal(c.status, 0, `${ok}: ${c.err}`);
  }
});

test('L4b: a path under .e2e/ through a link out of it, or a dangling link, is refused', (t) => {
  const out = outside(t);
  const root = tree(t);
  mkdirSync(join(root, '.e2e'));
  symlinkSync(out, join(root, '.e2e', 'state'));
  const r = launch(root, ['--', 'true']);
  assert.equal(r.status, 3);
  assert.equal(r.err, `refused: APP_STATE_DIR resolves outside .e2e/ through a link: ${join(root, '.e2e', 'state')}\n`);
  rmSync(join(root, '.e2e', 'state'));
  symlinkSync(join(out, 'not-yet'), join(root, '.e2e', 'state'));
  assert.equal(launch(root, ['--check']).status, 1);
  assert.ok(!existsSync(join(out, 'not-yet')));
});

test('L5: NODE_ENV=production, names the launcher sets, no <APP>_E2E=1, bad lines: refused', (t) => {
  const cases = [
    [`${ENV}NODE_ENV=production\n`, 'refused: e2e/e2e.env sets NODE_ENV=production'],
    [`${ENV}HOME=/home/someone\n`, 'refused: e2e/e2e.env sets HOME, which the launcher sets'],
    [`${ENV}PATH=/x\n`, 'refused: e2e/e2e.env sets PATH, which the launcher sets'],
    [`${ENV}E2E_BLANKED=\n`, 'refused: e2e/e2e.env sets E2E_BLANKED, which the launcher sets'],
    [`${ENV}PLAYWRIGHT_JSON_OUTPUT_NAME=r.json\n`, 'refused: e2e/e2e.env sets PLAYWRIGHT_JSON_OUTPUT_NAME, which the launcher sets'],
    [ENV.replace('APP_E2E=1', 'APP_E2E=0'), 'refused: e2e/e2e.env sets APP_E2E=0 (every *_E2E name is 1)'],
    [ENV.replace('APP_E2E=1\n', ''), 'refused: e2e/e2e.env lacks APP_E2E (named in env.example)'],
    [`${ENV}not a line\n`, 'refused: e2e/e2e.env line 7 is not NAME=value'],
    [`${ENV}SMTP_URL=\n`, 'refused: e2e/e2e.env sets SMTP_URL twice'],
  ];
  for (const [env, want] of cases) {
    const root = tree(t, { env });
    const r = launch(root, ['--', 'true']);
    assert.equal(r.err, `${want}\n`, want);
    assert.equal(r.status, 3, want);
  }
  assert.equal(launch(tree(t, { env: `${ENV}NODE_ENV=test\n` }), ['--check']).status, 0);
  // Every *_E2E name is 1 and named in env.example: a stale or empty second flag is refused.
  const stale = tree(t, { env: `${ENV}WEB_E2E=\n`, example: `${EXAMPLE}WEB_E2E=\n` });
  assert.equal(launch(stale, ['--check']).err, 'refused: e2e/e2e.env sets WEB_E2E= (every *_E2E name is 1)\n');
  const unnamed = tree(t, { example: EXAMPLE.replace('APP_E2E=\n', '') });
  const u = launch(unnamed, ['--', 'true']);
  assert.equal(u.err, 'refused: APP_E2E is not named in env.example\n');
  assert.equal(u.status, 3);
  const none = tree(t, { env: ENV.replace('APP_E2E=1\n', ''), example: EXAMPLE.replace('APP_E2E=\n', '') });
  assert.equal(launch(none, ['--check']).err, 'refused: e2e/e2e.env sets no <APP>_E2E=1\n');
});

test('L6: empty values reach the child as empty strings; E2E_BLANKED and E2E_SET name them', (t) => {
  const root = tree(t);
  const env = childEnv(root, { SMTP_URL: 'smtp://real.example.com' });
  assert.equal(env.SMTP_URL, '');
  assert.equal(env.E2E_BLANKED, 'SMTP_URL');
  assert.equal(env.E2E_SET, 'APP_E2E,DATABASE_URL,APP_STATE_DIR,APP_BASE_URL');
});

test('L7: HOME and XDG folders under a fresh .e2e/home; tool locations from the real home', (t) => {
  const root = tree(t);
  const out = outside(t);
  writeFileSync(join(out, 'keep.txt'), 'real');
  mkdirSync(join(root, '.e2e', 'home', '.config'), { recursive: true });
  writeFileSync(join(root, '.e2e', 'home', '.npmrc'), '//registry/:_authToken=planted');
  symlinkSync(out, join(root, '.e2e', 'home', '.local'));
  const env = childEnv(root, { PNPM_HOME: '/opt/pnpm' });
  const home = join(root, '.e2e', 'home');
  assert.equal(env.HOME, home);
  assert.equal(env.XDG_CONFIG_HOME, join(home, '.config'));
  assert.equal(env.XDG_DATA_HOME, join(home, '.local', 'share'));
  assert.equal(env.XDG_STATE_HOME, join(home, '.local', 'state'));
  assert.equal(env.XDG_CACHE_HOME, join(home, '.cache'));
  for (const sub of ['.config', '.local/share', '.local/state', '.cache']) {
    assert.ok(lstatSync(join(home, sub)).isDirectory(), sub);
  }
  assert.ok(!lstatSync(join(home, '.local')).isSymbolicLink(), 'the planted link is gone');
  assert.ok(!existsSync(join(home, '.npmrc')), 'a planted credential file is gone');
  assert.deepEqual(readdirSync(out), ['keep.txt'], 'the link target is untouched');
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, '/home/someone/.cache/ms-playwright');
  assert.equal(env.COREPACK_HOME, '/home/someone/.cache/node/corepack');
  assert.equal(env.PNPM_HOME, '/opt/pnpm');
});

async function waitFor(file, ms = 10000) {
  const until = Date.now() + ms;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 50));
  return readFileSync(file, 'utf8');
}

test('L8: a held lock gives not run (exit 4); the lock lives while launcher or child runs, then frees', async (t) => {
  const root = tree(t);
  const ready = join(root, 'ready');
  const holder = spawn(
    NODE,
    [join(root, 'harness.mjs'), '--', NODE, '-e', `require('fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setTimeout(() => {}, 30000)`],
    { cwd: root, env: baseEnv(), stdio: 'ignore', detached: true },
  );
  t.after(() => {
    try {
      process.kill(-holder.pid, 'SIGKILL');
    } catch {}
  });
  const childPid = Number(await waitFor(ready));
  const second = launch(root, ['--', 'true']);
  assert.equal(second.status, 4);
  assert.equal(second.err, 'not run: e2e run in progress\n');
  process.kill(holder.pid, 'SIGKILL');
  await new Promise((r) => holder.once('exit', r));
  assert.equal(launch(root, ['--', 'true']).status, 4, 'the child still holds the lock');
  process.kill(childPid, 'SIGKILL');
  const until = Date.now() + 5000;
  let free;
  do {
    await new Promise((r) => setTimeout(r, 50));
    free = launch(root, ['--', 'true']);
  } while (free.status !== 0 && Date.now() < until);
  assert.equal(free.status, 0, free.err);
});

const REPORT = (root, tests) =>
  JSON.stringify({
    config: { rootDir: root, forbidOnly: true },
    suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: tests.map((status, i) => ({
      title: `t${i}`, file: 'a.spec.ts',
      tests: [{ expectedStatus: status === 'skipped' ? 'skipped' : 'passed', status, annotations: [], results: [{ status: status === 'expected' ? 'passed' : 'skipped' }] }],
    })) }],
    errors: [],
  });

test('L9: the report path is fixed and absolute, the old report goes first, --expect judges it', (t) => {
  const root = tree(t);
  const report = join(root, '.e2e', 'report.json');
  mkdirSync(join(root, '.e2e'));
  writeFileSync(report, REPORT(root, ['expected']));
  const look = [NODE, '-e', 'const f = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE; process.stdout.write(f + " " + require("fs").existsSync(f))'];
  assert.equal(launch(root, ['--', ...look]).out, `${report} false`);
  const writer = (body, code = 0) => js(root, `require('fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, ${JSON.stringify(body)}); process.exit(${code})`);
  const ok = launch(root, ['--expect', 'a.spec.ts', '--', ...writer(REPORT(root, ['expected']))]);
  assert.equal(ok.out, 'e2e verdict: ok (1 files, 1 passed)\n');
  assert.equal(ok.status, 0);
  const skipped = launch(root, ['--expect', 'a.spec.ts', '--', ...writer(REPORT(root, ['expected', 'skipped']))]);
  assert.equal(skipped.out, 'e2e verdict: FAIL skipped: a.spec.ts > t1\n');
  assert.equal(skipped.status, 1);
  const exit2 = launch(root, ['--expect', 'a.spec.ts', '--', ...writer(REPORT(root, ['expected']), 2)]);
  assert.equal(exit2.out, 'e2e verdict: FAIL runner exit 2\n');
  assert.equal(exit2.status, 1);
  writeFileSync(report, REPORT(root, ['expected']));
  const died = launch(root, ['--expect', 'a.spec.ts', '--', ...js(root, 'process.exit(1)')]);
  assert.equal(died.out, `e2e verdict: FAIL no report: ${report}\n`, 'an old ok report never counts');
  assert.equal(died.status, 1);
  assert.equal(launch(root, ['--', NODE, '-e', 'process.exit(5)']).status, 5, 'without --expect: the child\'s code');
});

test('L9c: with --expect the verdict is judged while the lock is held', (t) => {
  const root = tree(t);
  const seen = join(root, 'second.json');
  const write = js(root, `require('fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, ${JSON.stringify(REPORT(root, ['expected']))})`);
  const r = launch(root, ['--expect', 'a.spec.ts', '--', ...write], { HARNESS_SECOND: seen });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), { status: 4, stderr: 'not run: e2e run in progress\n' });
});

test('L10: .e2e, .e2e/home or the lock file a symlink: refused before any write', (t) => {
  const target = outside(t);
  writeFileSync(join(target, 'report.json'), 'planted');
  const root = tree(t);
  symlinkSync(target, join(root, '.e2e'));
  const r = launch(root, ['--', 'true']);
  assert.equal(r.status, 3);
  assert.equal(r.err, 'refused: .e2e is a symlink\n');
  assert.deepEqual(readdirSync(target), ['report.json']);
  assert.equal(readFileSync(join(target, 'report.json'), 'utf8'), 'planted');
  assert.equal(launch(root, ['--check']).status, 1);

  const homeTarget = outside(t);
  writeFileSync(join(homeTarget, '.npmrc'), 'planted');
  const root2 = tree(t);
  mkdirSync(join(root2, '.e2e'));
  symlinkSync(homeTarget, join(root2, '.e2e', 'home'));
  const r2 = launch(root2, ['--', 'true']);
  assert.equal(r2.err, 'refused: .e2e/home is a symlink\n');
  assert.deepEqual(readdirSync(homeTarget), ['.npmrc']);
  assert.ok(!existsSync(join(root2, '.e2e', 'run.lock')), 'refused before the lock file');

  const lockTarget = join(outside(t), 'lock');
  const root3 = tree(t);
  mkdirSync(join(root3, '.e2e'));
  symlinkSync(lockTarget, join(root3, '.e2e', 'run.lock'));
  const r3 = launch(root3, ['--', 'true']);
  assert.equal(r3.err, 'refused: .e2e/run.lock is a symlink\n');
  assert.ok(!existsSync(lockTarget));
});

test('L11: the network answering is refused before anything is written or started', (t) => {
  const root = tree(t);
  const started = join(root, 'started');
  const r = launch(root, ['--', NODE, '-e', `require('fs').writeFileSync(${JSON.stringify(started)}, '')`], { HARNESS_NET: '1' });
  assert.equal(r.status, 3);
  assert.equal(r.err, 'refused: network reachable (run inside the sandbox)\n');
  assert.ok(!existsSync(started));
  assert.ok(!existsSync(join(root, '.e2e')));
  assert.equal(launch(root, ['--check'], { HARNESS_NET: '1' }).status, 0, '--check makes no network probe');
});

test('L11c: outsideSandbox: SANDBOX_RUNTIME=1, every interface address internal, the network silent', async () => {
  const { outsideSandbox } = await import('./launch.mjs');
  const good = { env: { SANDBOX_RUNTIME: '1' }, interfaces: { lo: [{ address: '127.0.0.1', internal: true }] }, probe: async () => false };
  assert.equal(await outsideSandbox(good), null);
  assert.equal(await outsideSandbox({ ...good, env: {} }), 'not in the sandbox (SANDBOX_RUNTIME is not 1)');
  const eth0 = { ...good.interfaces, eth0: [{ address: '10.0.0.2', internal: false }] };
  assert.equal(await outsideSandbox({ ...good, interfaces: eth0 }), 'network interface eth0 (run inside the sandbox)');
  assert.equal(await outsideSandbox({ ...good, probe: async () => true }), 'network reachable (run inside the sandbox)');
});

test('L11d: the real entry point without SANDBOX_RUNTIME is refused before anything is written', (t) => {
  const root = tree(t);
  const r = spawnSync(NODE, [join(root, 'e2e', 'launch.mjs'), '--', 'true'], { cwd: root, env: baseEnv(), encoding: 'utf8' });
  assert.equal(r.stderr, 'refused: not in the sandbox (SANDBOX_RUNTIME is not 1)\n');
  assert.equal(r.status, 3);
  assert.ok(!existsSync(join(root, '.e2e')));
});

test('L11e: run() without a sandbox option checks the parent it is given, interfaces included', (t) => {
  // A script calling run() with only `parent`: the default check, not a test's own.
  const root = tree(t);
  writeFileSync(join(root, 'default.mjs'), "import { run } from './e2e/launch.mjs';\nprocess.exitCode = await run(['--', 'true'], { parent: JSON.parse(process.env.PARENT) });\n");
  const call = (parent, own = {}) =>
    spawnSync(NODE, [join(root, 'default.mjs')], { cwd: root, env: baseEnv({ PARENT: JSON.stringify(parent), ...own }), encoding: 'utf8' });
  // The parent given decides, not the process's own environment.
  const unset = call(baseEnv(), { SANDBOX_RUNTIME: '1' });
  assert.equal(unset.stderr, 'refused: not in the sandbox (SANDBOX_RUNTIME is not 1)\n');
  assert.equal(unset.status, 3);
  assert.ok(!existsSync(join(root, '.e2e')));
  // Past the first check: an interface address that is not internal refuses. Inside the sandbox only
  // loopback is listed, so this leg runs only outside it (a CI runner, a desktop).
  const outer = Object.entries(networkInterfaces()).filter(([, a]) => (a ?? []).some((x) => x?.internal !== true)).map(([n]) => n);
  if (outer.length === 0) {
    t.diagnostic('L11e interface leg skipped: no address outside loopback is listed (inside the sandbox)');
    return;
  }
  const r = call(baseEnv({ SANDBOX_RUNTIME: '1' }));
  const m = /^refused: network interface (\S+) \(run inside the sandbox\)\n$/.exec(r.stderr);
  assert.ok(m && outer.includes(m[1]), r.stderr);
  assert.equal(r.status, 3);
  assert.ok(!existsSync(join(root, '.e2e')));
});

test('L11b: networkReachable says yes for a listening port and no for a closed one', async () => {
  const { networkReachable } = await import('./launch.mjs');
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  assert.equal(await networkReachable([['127.0.0.1', port]], 2000), true);
  server.close();
  await new Promise((r) => server.once('close', r));
  const t0 = Date.now();
  assert.equal(await networkReachable([['127.0.0.1', port]], 2000), false);
  assert.ok(Date.now() - t0 < 2500);
});

test('L12: with --expect, only allowed flags and whole files: anything else is not run (exit 4), nothing started', (t) => {
  const root = tree(t);
  const started = join(root, 'started');
  const child = js(root, `require('fs').writeFileSync(${JSON.stringify(started)}, '')`);
  const why = (arg) =>
    `not run: ${arg} may filter tests (with --expect only -c, --config, --reporter, -j, --workers, --trace, --output and whole files)\n`;
  // Filters by title, project, list, history or shard; joined short flags; flags whose effect is not
  // a filter (-u, --headed) are refused too: an allow list, so a flag a later Playwright adds is.
  const flags = ['-g', '-gx', '-xg', '-g=x', '--grep', '--grep=x', '--grep-invert', '--grep-invert=x', '--project',
    '--project=a', '--test-list', '--test-list=l.txt', '--test-list-invert', '--test-list-invert=l.txt', '--last-failed',
    '--only-changed', '--only-changed=main', '--shard', '--shard=1/2', '--ignore-snapshots', '-u', '--update-snapshots',
    '-x', '--headed', '-c=x', '-j4', '--', '-'];
  for (const flag of flags) {
    const r = launch(root, ['--expect', 'a.spec.ts', '--', ...child, 'test', flag, 'x']);
    assert.equal(r.err, why(flag), flag);
    assert.equal(r.status, 4, flag);
  }
  // A file:line or file:line:column picks tests inside a file.
  for (const arg of ['a.spec.ts:3', 'a.spec.ts:3:5', 'e2e/acceptance/a.spec.ts:12']) {
    const r = launch(root, ['--expect', 'a.spec.ts', '--', ...child, 'test', arg]);
    assert.equal(r.err, why(arg), arg);
    assert.equal(r.status, 4, arg);
  }
  assert.ok(!existsSync(started), 'a filtered command started');
  assert.ok(!existsSync(join(root, '.e2e')), '.e2e was created');
  // The allowed flags and their --name=value forms, with values and whole files, run.
  const allowed = ['test', '-c', 'e2e/p.config.ts', '--config', 'e2e/p.config.ts', '--config=e2e/p.config.ts', '--reporter',
    'line,json', '--reporter=line,json', '-j', '2', '--workers', '2', '--workers=2', '--trace', 'on', '--trace=on',
    '--output', '.e2e/out', '--output=.e2e/out', 'a.spec.ts', 'e2e/acceptance/'];
  const ok = launch(root, ['--expect', 'a.spec.ts', '--', ...child, ...allowed]);
  assert.equal(ok.status, 1, ok.err);
  assert.equal(ok.out, `e2e verdict: FAIL no report: ${join(root, '.e2e', 'report.json')}\n`);
  assert.ok(existsSync(started), 'the allowed command did not start');
  rmSync(started);
  assert.equal(launch(root, ['--', ...child, '--grep', 'x', 'a.spec.ts:3']).status, 0, 'without --expect the command runs as given');
  assert.ok(existsSync(started));
});

test('--check: exit 0 with the names counted; usage errors and an unknown command', (t) => {
  const root = tree(t);
  const c = launch(root, ['--check']);
  assert.equal(c.out, 'e2e env: 5 names, all local\n');
  assert.equal(c.status, 0);
  assert.equal(launch(root, ['--expect', 'a.spec.ts']).status, 2);
  assert.equal(launch(root, []).status, 2);
  const missing = launch(root, ['--', 'no-such-command-e2e']);
  assert.equal(missing.status, 4);
  assert.equal(missing.err, 'not run: no-such-command-e2e: ENOENT\n');
});
