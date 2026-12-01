// Tests of the run-pushed install (tools/run-pushed-install.sh; docs/sandbox.md, "Commands that
// must run outside the sandbox"). Each test uses a temp HOME with its own ~/.claude/settings.json
// and a fake blueprint folder holding the install and a wrapper copy that accepts file:// URLs
// only (so no test reaches GitHub; tools/run-pushed.test.mjs checks that copy's diff). The --task
// and --uninstall tests run an install copy whose one POWERSHELL line points at a stub keeping the
// Windows tasks in a JSON file; the first test checks that this line is the only difference.
//   node --test tools/run-pushed-install.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = readFileSync(join(REPO, 'tools/run-pushed-install.sh'), 'utf8');
const PS_LINE = 'POWERSHELL=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const WRAPPER = readFileSync(join(REPO, 'tools/run-pushed.sh'), 'utf8')
  .replace(
    "URL_RE='^https://github\\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'",
    () => "URL_RE='^file:///[A-Za-z0-9._/-]+$'",
  )
  .replace(
    'PROTOCOLS=(-c protocol.allow=never -c protocol.https.allow=always)',
    () => 'PROTOCOLS=(-c protocol.allow=never -c protocol.file.allow=always)',
  );

assert.ok(WRAPPER.includes("URL_RE='^file:///") && WRAPPER.includes('protocol.file.allow=always'));

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'run-pushed-install-test-')));
after(() => {
  spawnSync('chmod', ['-R', 'u+w', scratch]);
  rmSync(scratch, { recursive: true, force: true });
});

// The stub: decodes -EncodedCommand, keeps tasks in STUB_STATE, logs each call with whether the
// settings still held the run-pushed entries and the area still existed at that moment.
// STUB_MODE=stuck: every change exits 0 but changes nothing (a register that silently fails).
// STUB_MODE=nostart: Start-ScheduledTask fails (exit 1); everything else works.
const STUB = `#!${process.execPath}
const fs = require('fs');
const f = process.env.STUB_STATE;
const st = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { tasks: {}, calls: [], started: [] };
const save = () => fs.writeFileSync(f, JSON.stringify(st, null, 2));
const a = process.argv.slice(2);
const i = a.indexOf('-EncodedCommand');
if (i < 0) {
  st.calls.push({ command: a[a.indexOf('-Command') + 1], interop: process.env.WSL_INTEROP ?? null });
  save();
  console.log('ok');
  process.exit(0);
}
const script = Buffer.from(a[i + 1], 'base64').toString('utf16le');
const s = process.env.STUB_SETTINGS;
st.calls.push({
  script,
  settingsHadEntries: fs.existsSync(s) && fs.readFileSync(s, 'utf8').includes('run-pushed.sh p1 status'),
  areaExisted: fs.existsSync(process.env.STUB_AREA),
});
if (!script.startsWith("$ErrorActionPreference='Stop'\\n")) { save(); process.exit(99); }
const q = "'((?:[^']|'')*)'";
const unq = (x) => x.replace(/''/g, "'");
const name = unq(new RegExp('-TaskName ' + q).exec(script)[1]);
const stuck = process.env.STUB_MODE === 'stuck';
const action = () => {
  const ar = new RegExp('-Argument ' + q).exec(script);
  return { execute: unq(new RegExp('-Execute ' + q).exec(script)[1]), arguments: ar ? unq(ar[1]) : '' };
};
if (script.includes('Unregister-ScheduledTask')) { if (!stuck) delete st.tasks[name]; }
else if (script.includes('Register-ScheduledTask') || script.includes('Set-ScheduledTask')) { if (!stuck) st.tasks[name] = action(); }
else if (script.includes('Start-ScheduledTask')) {
  if (process.env.STUB_MODE === 'nostart') { save(); process.exit(1); }
  st.started.push(name);
}
else if (script.includes('Get-ScheduledTask')) {
  const t = st.tasks[name];
  process.stdout.write(t ? 'ACTIONS=1\\r\\nEXECUTE=' + t.execute + '\\r\\nARGUMENTS=' + t.arguments + '\\r\\n' : 'NONE\\r\\n');
}
save();
`;

const GITENV = { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
function git(cwd, ...args) {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args],
    { cwd, env: GITENV, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const OLD_ACTION = (w) => ({
  execute: 'conhost.exe',
  arguments: `--headless wsl.exe -d TestDistro -- bash -lc "${w.home}/code/p1/ops/copy-backups.sh host1"`,
});

let n = 0;
function world({ settings, task = true } = {}) {
  const root = join(scratch, `w${++n}`);
  const home = join(root, 'home');
  const area = join(home, '.local/share/run-pushed');
  const bp = join(root, 'bp/tools');
  mkdirSync(bp, { recursive: true });
  writeFileSync(join(bp, 'run-pushed.sh'), WRAPPER);
  writeFileSync(join(bp, 'run-pushed-install.sh'), INSTALL);
  const stub = join(root, 'stub/powershell.exe');
  mkdirSync(dirname(stub));
  writeFileSync(stub, STUB);
  chmodSync(stub, 0o755);
  const patched = join(root, 'bp-ps/tools');
  mkdirSync(patched, { recursive: true });
  writeFileSync(join(patched, 'run-pushed.sh'), WRAPPER);
  writeFileSync(
    join(patched, 'run-pushed-install.sh'),
    INSTALL.split('\n')
      .map((l) => (l === PS_LINE ? `POWERSHELL=${stub}` : l))
      .join('\n'),
  );
  for (const p of ['p1', 'p2', 'p3']) mkdirSync(join(home, 'code', p, 'ops'), { recursive: true });
  writeFileSync(join(home, 'code/p2/.env'), 'TOKEN=x\n');
  mkdirSync(join(home, '.claude'));
  const sf = join(home, '.claude/settings.json');
  const base = settings ?? {
    permissions: { deny: ['Read(~/.ssh/**)', 'Edit(~/code/p2/.env)'] },
    sandbox: { enabled: true, filesystem: { denyRead: ['~/.ssh'], denyWrite: ['~/code/p2/.env'] } },
  };
  writeFileSync(sf, typeof base === 'string' ? base : JSON.stringify(base, null, 2) + '\n');
  const state = join(root, 'stub.json');
  const w = {
    root,
    home,
    area,
    sf,
    state,
    bare: join(root, 'gh.git'),
    src: join(root, 'src'),
    settings: () => JSON.parse(readFileSync(sf, 'utf8')),
    raw: () => readFileSync(sf, 'utf8'),
    stub: () => JSON.parse(readFileSync(state, 'utf8')),
    backups: () => readdirSync(join(home, '.claude')).filter((x) => x.startsWith('settings.json.before-run-pushed-')),
    run(args, { ps = false, env = {} } = {}) {
      const r = spawnSync('bash', [join(ps ? patched : bp, 'run-pushed-install.sh'), ...args], {
        cwd: root,
        env: {
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: home,
          WSL_DISTRO_NAME: 'TestDistro',
          WSL_INTEROP: '/run/WSL/1_interop',
          STUB_STATE: state,
          STUB_SETTINGS: sf,
          STUB_AREA: area,
          ...env,
        },
        encoding: 'utf8',
        timeout: 60000,
      });
      return { ...r, out: r.stdout + r.stderr };
    },
    // O1 for p1 and p2 (p2 with its .env), then p1's projects.conf line pointed at the local bare repo.
    o1() {
      const r = w.run([
        '--project', 'p1', 'https://github.com/x/p1', join(home, 'code/p1'),
        '--project', 'p2', 'https://github.com/x/p2', join(home, 'code/p2'), '--env', join(home, 'code/p2/.env'),
      ]);
      assert.equal(r.status, 0, r.out);
      const conf = join(area, 'projects.conf');
      chmodSync(conf, 0o600);
      writeFileSync(
        conf,
        readFileSync(conf, 'utf8').replace(/^p1 \S+/m, `p1 file://${w.bare}`),
      );
      chmodSync(conf, 0o400);
      return r;
    },
    push(files) {
      for (const [k, v] of Object.entries(files)) {
        mkdirSync(dirname(join(w.src, k)), { recursive: true });
        writeFileSync(join(w.src, k), v);
      }
      git(w.src, 'add', '-A');
      git(w.src, 'commit', '-q', '-m', 'c');
      git(w.src, 'push', '-q', w.bare, 'HEAD:refs/heads/main');
    },
  };
  git(root, 'init', '-q', '--bare', w.bare);
  git(root, 'init', '-q', w.src);
  writeFileSync(
    state,
    JSON.stringify({ tasks: task ? { 'p1-backup-copy': OLD_ACTION(w) } : {}, calls: [], started: [] }),
  );
  return w;
}
const ENTRY_CONF = {
  'ops/run-pushed.conf': 'run copy-backups ops/copy-backups.sh host1\nuses copy-backups ops/scrub.sql\n',
  'ops/copy-backups.sh': 'echo copied\n',
  'ops/scrub.sql': 'select 1;\n',
};
// The checkout holding the same entry files as main (status: same).
const checkoutLikeMain = (w) => {
  for (const [k, v] of Object.entries(ENTRY_CONF)) writeFileSync(join(w.home, 'code/p1', k), v);
};
// A68-style write protections on p1's entry files, its state, backups and analysis folders, and .env.
function plantA68(w) {
  const s = w.settings();
  const ph = (x) => `~/${x}`;
  const files = ['code/p1/ops/copy-backups.sh', 'code/p1/ops/scrub.sql', 'code/p1/.env'];
  const dirs = ['.local/state/p1', 'backups/p1', '.local/share/p1/analysis'];
  for (const x of files) s.sandbox.filesystem.denyWrite.push(ph(x)), s.permissions.deny.push(`Edit(${ph(x)})`);
  for (const x of dirs) s.sandbox.filesystem.denyWrite.push(ph(x)), s.permissions.deny.push(`Edit(${ph(x)}/**)`);
  s.permissions.deny.push(`Write(/${w.home}/code/p1/ops/scrub.sql)`);
  writeFileSync(w.sf, JSON.stringify(s, null, 2) + '\n');
}
const sorted = (s) => ({
  denyRead: [...(s.sandbox?.filesystem?.denyRead ?? [])].sort(),
  denyWrite: [...(s.sandbox?.filesystem?.denyWrite ?? [])].sort(),
  excludedCommands: [...(s.sandbox?.excludedCommands ?? [])].sort(),
  allow: [...(s.permissions?.allow ?? [])].sort(),
  deny: [...(s.permissions?.deny ?? [])].sort(),
});

describe('run-pushed install', () => {
  it('the --task and --uninstall tests patch exactly the one POWERSHELL line', () => {
    const w = world();
    const a = INSTALL.split('\n');
    const b = readFileSync(join(w.root, 'bp-ps/tools/run-pushed-install.sh'), 'utf8').split('\n');
    assert.equal(a.length, b.length);
    const changed = a.map((l, i) => (l === b[i] ? -1 : i)).filter((i) => i >= 0);
    assert.deepEqual(changed.map((i) => a[i]), [PS_LINE]);
  });

  it('T20 O1 makes the area owner-only and adds exactly the missing settings entries', () => {
    const w = world();
    const before = w.settings();
    const r = w.run([
      '--project', 'p1', 'https://github.com/x/p1', join(w.home, 'code/p1'),
      '--project', 'p2', 'https://github.com/x/p2', join(w.home, 'code/p2'), '--env', join(w.home, 'code/p2/.env'),
    ]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^run-pushed: installed \(blueprint main unknown\)$/m);
    assert.match(r.stdout, /^projects: p1 p2$/m);
    assert.match(r.stderr, /^p1: no entries on main yet \(status exit 6\)$/m);
    assert.match(r.stdout, /^settings: 10 entries added; backup ~\/\.claude\/settings\.json\.before-run-pushed-\d{8}-\d{6}$/m);
    assert.match(r.stdout, /^undo: rerun this line with --uninstall/m);
    const mode = (p) => (statSync(p).mode & 0o777).toString(8);
    assert.equal(mode(w.area), '700');
    for (const d of ['clones', 'locks', 'log', 'state']) assert.equal(mode(join(w.area, d)), '700');
    assert.equal(mode(join(w.area, 'run-pushed.sh')), '555');
    assert.equal(mode(join(w.area, 'projects.conf')), '400');
    assert.equal(mode(join(w.area, 'settings-manifest.json')), '600');
    assert.equal(readFileSync(join(w.area, 'run-pushed.sh'), 'utf8'), WRAPPER);
    // The --env file is p2's 4th field (the only file the wrapper links into an env entry); p1 has none.
    const pc = readFileSync(join(w.area, 'projects.conf'), 'utf8');
    assert.match(pc, new RegExp(`^p2 https://github.com/x/p2 ${w.home}/code/p2 ${w.home}/code/p2/\\.env$`, 'm'));
    assert.match(pc, new RegExp(`^p1 https://github.com/x/p1 ${w.home}/code/p1$`, 'm'));
    const P = `${w.area}/run-pushed.sh`;
    const want = {
      permissions: {
        deny: [
          ...before.permissions.deny,
          'Read(~/.local/share/run-pushed/**)',
          'Edit(~/.local/share/run-pushed/**)',
          'Write(~/.local/share/run-pushed/**)',
          'Write(~/code/p2/.env)',
        ],
        allow: [`Bash(${P} p1 status)`, `Bash(${P} p2 status)`],
      },
      sandbox: {
        enabled: true,
        filesystem: {
          denyRead: ['~/.ssh', '~/.local/share/run-pushed'],
          denyWrite: ['~/code/p2/.env', '~/.local/share/run-pushed'],
        },
        excludedCommands: [`${P} p1 status`, `${P} p2 status`],
      },
    };
    assert.deepEqual(sorted(w.settings()), sorted(want));
    const s = w.settings();
    for (const v of [...s.sandbox.excludedCommands, ...s.permissions.allow]) assert.ok(!v.includes('*'), v);
    for (const v of [...s.permissions.allow, ...s.permissions.deny]) {
      const m = /^(Read|Edit|Write)\((.*)\)$/.exec(v);
      if (m) assert.match(m[2], /^(~\/|\/\/)/, `rule path not in ~/ or // form: ${v}`);
    }
    assert.equal(w.backups().length, 1);
    const raw = w.raw();
    const again = w.run(['--project', 'p1', 'https://github.com/x/p1', join(w.home, 'code/p1')]);
    assert.equal(again.status, 0, again.out);
    assert.match(again.stdout, /^settings: nothing to change$/m);
    assert.equal(w.raw(), raw);
    assert.equal(w.backups().length, 1);
    const third = w.run(['--project', 'p3', 'https://github.com/x/p3', join(w.home, 'code/p3')]);
    assert.equal(third.status, 0, third.out);
    assert.match(third.stdout, /^settings: 2 entries added; backup /m);
    assert.match(third.stdout, /^projects: p1 p2 p3$/m);
    assert.equal(w.backups().length, 2);
  });

  it('T20 O1 counts a protection already written in absolute form as present, never a settings-relative one', () => {
    const w = world({ settings: {} });
    const h = w.home;
    const planted = {
      // The // form is a slash before the absolute path: home /tmp/x gives //tmp/x.
      permissions: { deny: [`Edit(/${h}/code/p2/.env)`, 'Write(/code/p2/.env)', `Read(/${h}/.local/share/run-pushed/**)`] },
      sandbox: { filesystem: { denyRead: [`${h}/.local/share/run-pushed`], denyWrite: [`${h}/code/p2/.env`, `${h}/.local/share/run-pushed/`] } },
    };
    writeFileSync(w.sf, JSON.stringify(planted, null, 2) + '\n');
    const r = w.run([
      '--project', 'p1', 'https://github.com/x/p1', join(h, 'code/p1'),
      '--project', 'p2', 'https://github.com/x/p2', join(h, 'code/p2'), '--env', join(h, 'code/p2/.env'),
    ]);
    assert.equal(r.status, 0, r.out);
    // Added: Edit and Write on the area, two status commands per project (exclusion and allow), and
    // Write(~/code/p2/.env), since the single-slash rule is relative to a settings folder, not home.
    assert.match(r.stdout, /^settings: 7 entries added; backup /m);
    const s = w.settings();
    assert.deepEqual(s.sandbox.filesystem.denyRead, planted.sandbox.filesystem.denyRead);
    assert.deepEqual(s.sandbox.filesystem.denyWrite, planted.sandbox.filesystem.denyWrite);
    assert.deepEqual(s.permissions.deny, [
      ...planted.permissions.deny,
      'Edit(~/.local/share/run-pushed/**)',
      'Write(~/.local/share/run-pushed/**)',
      'Write(~/code/p2/.env)',
    ]);
  });

  it('T20 O1 refuses bad input and unreadable settings before touching the area', () => {
    for (const [args, code, why, settings] of [
      [['--project', 'p1', 'https://github.com.invalid/x/p1', 'CO'], 2, /not a GitHub https URL/],
      [['--project', 'p1', 'ext::sh -c x', 'CO'], 2, /not a GitHub https URL/],
      [['--project', 'P1', 'https://github.com/x/p1', 'CO'], 2, /bad project name/],
      [['--project', 'p1', 'https://github.com/x/p1', 'relative/co'], 2, /not a plain absolute path/],
      [['--project', 'p1', 'https://github.com/x/p1', 'CO', '--env', 'CO/.env'], 2, /missing, a link or not a file/],
      [['--project', 'p1', 'https://github.com/x/p1', 'CO', 'extra'], 2, /usage/],
      [['--project', 'p2', 'https://github.com/x/p2', 'CO2', '--env', 'CO2/.env', '--env', 'CO2/.env'], 2, /a second --env for p2/],
      [['--project', 'p1', 'https://github.com/x/p1', 'CO'], 1, /cannot be read as JSON/, '{"permissions": '],
      [['--project', 'p1', 'https://github.com/x/p1', 'CO'], 1, /unexpected shape/, '{"sandbox": {"excludedCommands": "x"}}'],
    ]) {
      const w = world({ settings });
      const raw = w.raw();
      const r = w.run(args.map((x) => x.replace('CO2', join(w.home, 'code/p2')).replace('CO', join(w.home, 'code/p1'))));
      assert.equal(r.status, code, `${args.join(' ')}: ${r.out}`);
      assert.match(r.stderr, why);
      assert.equal(existsSync(w.area), false);
      assert.equal(w.raw(), raw);
      assert.equal(w.backups().length, 0);
    }
  });

  it('T22 --task refuses without the entry on main, then re-points the task, checks it, and lifts only the entry files and state', () => {
    const w = world();
    w.o1();
    w.push({ 'ops/run-pushed.conf': 'run other ops/other.sh\n', 'ops/other.sh': 'true\n' });
    plantA68(w);
    const raw = w.raw();
    const r0 = w.run(['--task', 'p1'], { ps: true });
    assert.equal(r0.status, 6, r0.out);
    assert.match(r0.stderr, /no runnable entry copy-backups on p1's main \(status exit 0\); nothing changed/);
    assert.equal(w.stub().calls.length, 0);
    assert.equal(w.raw(), raw);

    w.push(ENTRY_CONF);
    const r = w.run(['--task', 'p1'], { ps: true });
    assert.equal(r.status, 0, r.out);
    const P = `${w.area}/run-pushed.sh`;
    const arg = `--headless wsl.exe -d TestDistro --exec ${P} p1 copy-backups --main`;
    const old = OLD_ACTION(w);
    assert.match(r.stdout, /^interop without WSL_INTEROP: works$/m);
    assert.ok(r.stdout.includes(`\nprevious action: ${old.execute} ${old.arguments}\n`), r.stdout);
    assert.ok(r.stdout.includes(`\nnew action: C:\\Windows\\System32\\conhost.exe ${arg}\n`), r.stdout);
    assert.match(r.stdout, /^read back: matches\ntask started$/m);
    assert.match(
      r.stdout,
      /^settings: added 2, lifted ~\/code\/p1\/ops\/copy-backups\.sh, ~\/code\/p1\/ops\/scrub\.sql, ~\/\.local\/state\/p1; backup ~\/\.claude\/settings\.json\.before-run-pushed-/m,
    );
    const st = w.stub();
    assert.deepEqual(st.tasks['p1-backup-copy'], { execute: 'C:\\Windows\\System32\\conhost.exe', arguments: arg });
    assert.ok(!st.tasks['p1-backup-copy'].arguments.includes('bash -lc'));
    assert.deepEqual(st.started, ['p1-backup-copy']);
    assert.equal(st.calls[0].interop, null);
    for (const c of st.calls.slice(1)) assert.ok(c.script.startsWith("$ErrorActionPreference='Stop'\n"));
    const reg = st.calls.find((c) => c.script?.includes('Register-ScheduledTask')).script;
    for (const x of ['-AtLogOn', "'PT10M'", '-RepetitionInterval (New-TimeSpan -Hours 6)', '-MultipleInstances IgnoreNew', '-LogonType Interactive -RunLevel Limited', "-TaskName 'p1-backup-copy'"]) {
      assert.ok(reg.includes(x), x);
    }
    const m = JSON.parse(readFileSync(join(w.area, 'settings-manifest.json'), 'utf8'));
    assert.deepEqual(m.tasks.p1, { name: 'p1-backup-copy', previous: old });
    const s = w.settings();
    const dw = s.sandbox.filesystem.denyWrite;
    const deny = s.permissions.deny;
    for (const x of ['~/code/p1/ops/copy-backups.sh', '~/code/p1/ops/scrub.sql', '~/.local/state/p1']) {
      assert.ok(!dw.includes(x), x);
      assert.ok(!deny.some((d) => d.includes(x.slice(1))), x);
    }
    assert.ok(!deny.some((d) => d.includes('scrub.sql')));
    for (const x of ['~/code/p1/.env', '~/backups/p1', '~/.local/share/p1/analysis', '~/code/p2/.env']) assert.ok(dw.includes(x), x);
    for (const x of ['Edit(~/code/p1/.env)', 'Edit(~/backups/p1/**)', 'Edit(~/.local/share/p1/analysis/**)']) assert.ok(deny.includes(x), x);
    assert.ok(s.sandbox.excludedCommands.includes(`${P} p1 copy-backups`));
    assert.ok(s.permissions.allow.includes(`Bash(${P} p1 copy-backups)`));

    const again = w.run(['--task', 'p1'], { ps: true });
    assert.equal(again.status, 0, again.out);
    assert.match(again.stdout, /already holds p1's previous action; kept/);
    assert.match(again.stdout, /^settings: nothing to change$/m);
    assert.deepEqual(JSON.parse(readFileSync(join(w.area, 'settings-manifest.json'), 'utf8')).tasks.p1.previous, old);
  });

  it('T22 --task refuses an entry the wrapper would refuse (exit 6, no Windows call, settings unchanged)', () => {
    for (const [extra, why] of [
      ['uses copy-backups ops/missing.sql\n', /entry copy-backups: refused \(ops\/missing\.sql is a link, a folder or missing on main\)/],
      ['env copy-backups\n', /entry copy-backups: refused \(env: no --env file recorded; rerun O1 with --env\)/],
    ]) {
      const w = world();
      w.o1();
      w.push({ ...ENTRY_CONF, 'ops/run-pushed.conf': ENTRY_CONF['ops/run-pushed.conf'] + extra });
      plantA68(w);
      const raw = w.raw();
      const backups = w.backups().length;
      const r = w.run(['--task', 'p1'], { ps: true });
      assert.equal(r.status, 6, r.out);
      assert.match(r.stderr, why);
      assert.match(r.stderr, /no runnable entry copy-backups on p1's main \(status exit 0\); nothing changed/);
      assert.equal(w.stub().calls.length, 0);
      assert.equal(w.raw(), raw);
      assert.equal(w.backups().length, backups);
    }
  });

  it('T22 --task: a task that cannot be started says so and never prints task started', () => {
    const w = world();
    w.o1();
    w.push(ENTRY_CONF);
    plantA68(w);
    const r = w.run(['--task', 'p1'], { ps: true, env: { STUB_MODE: 'nostart' } });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^read back: matches$/m);
    assert.doesNotMatch(r.stdout, /task started/);
    assert.match(r.stderr, /the task is set but could not be started; it runs at the next trigger/);
    assert.deepEqual(w.stub().started, []);
    assert.match(r.stdout, /^settings: added 2, lifted /m);
  });

  it('T22 --task: a register that exits 0 but leaves the old action reads back as differs, exit 7, nothing lifted', () => {
    const w = world();
    w.o1();
    w.push(ENTRY_CONF);
    plantA68(w);
    const raw = w.raw();
    const backups = w.backups().length;
    const r = w.run(['--task', 'p1'], { ps: true, env: { STUB_MODE: 'stuck' } });
    assert.equal(r.status, 7, r.out);
    assert.match(r.stdout, /^read back: differs$/m);
    assert.match(r.stdout, /expected: C:\\Windows\\System32\\conhost\.exe --headless wsl\.exe -d TestDistro --exec /);
    assert.match(r.stdout, /found: {4}conhost\.exe --headless wsl\.exe -d TestDistro -- bash -lc/);
    assert.equal(w.raw(), raw);
    assert.equal(w.backups().length, backups);
    assert.deepEqual(w.stub().started, []);
    assert.deepEqual(w.stub().tasks['p1-backup-copy'], OLD_ACTION(w));
  });

  it('T22 --task never lifts a hidden path an entry uses, and needs a WSL terminal and O1 first', () => {
    const w = world();
    const none = w.run(['--task', 'p1'], { ps: true });
    assert.equal(none.status, 2, none.out);
    assert.match(none.stderr, /run O1 \(--project\) first/);
    w.o1();
    w.push({ ...ENTRY_CONF, 'ops/run-pushed.conf': ENTRY_CONF['ops/run-pushed.conf'] + 'uses copy-backups .claude/x.json\n', '.claude/x.json': '{}\n' });
    const s = w.settings();
    s.sandbox.filesystem.denyWrite.push('~/code/p1/.claude/x.json');
    writeFileSync(w.sf, JSON.stringify(s, null, 2) + '\n');
    const nowsl = w.run(['--task', 'p1'], { ps: true, env: { WSL_DISTRO_NAME: '' } });
    assert.equal(nowsl.status, 2, nowsl.out);
    assert.match(nowsl.stderr, /run this from a WSL terminal/);
    const r = w.run(['--task', 'p1'], { ps: true });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stderr, /kept the protection of \.claude\/x\.json/);
    assert.ok(w.settings().sandbox.filesystem.denyWrite.includes('~/code/p1/.claude/x.json'));
  });

  it('T24 --uninstall removes and checks each task first, printing its previous action (never restored), then removes exactly what was added, then the area', () => {
    const w = world();
    plantA68(w);
    const planted = w.settings();
    w.o1();
    w.push(ENTRY_CONF);
    checkoutLikeMain(w);
    assert.equal(w.run(['--task', 'p1'], { ps: true }).status, 0);
    const s = w.settings();
    s.permissions.allow.push('Bash(ls)');
    writeFileSync(w.sf, JSON.stringify(s, null, 2) + '\n');
    const calls = w.stub().calls.length;
    const old = OLD_ACTION(w);
    const r = w.run(['--uninstall'], { ps: true });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.stdout.includes(`\ntask p1-backup-copy: removed; its previous action was: ${old.execute} ${old.arguments}\n`), r.stdout);
    assert.match(r.stdout, /^run-pushed: area deleted$/m);
    const st = w.stub();
    assert.equal(st.tasks['p1-backup-copy'], undefined);
    const mine = st.calls.slice(calls);
    assert.ok(!mine.some((c) => c.script?.includes('Set-ScheduledTask') || c.script?.includes('Register-ScheduledTask -')));
    const un = mine.findIndex((c) => c.script?.includes('Unregister-ScheduledTask'));
    assert.ok(un >= 0);
    const check = mine[un + 1];
    assert.match(check.script, /Get-ScheduledTask/);
    assert.equal(check.settingsHadEntries, true);
    assert.equal(check.areaExisted, true);
    assert.equal(existsSync(w.area), false);
    // The --env file's write protection O1 added stays: the file still holds secrets.
    assert.match(r.stdout, /^ {2}kept deny: Write\(~\/code\/p2\/\.env\) \(an env file's write protection\)$/m);
    const want = structuredClone(planted);
    want.permissions.allow = ['Bash(ls)'];
    want.permissions.deny.push('Write(~/code/p2/.env)');
    want.sandbox.excludedCommands = [];
    assert.deepEqual(sorted(w.settings()), sorted(want));
  });

  it('T24 --uninstall removes the task whatever sessions did to the checkout or the state (edited script, linked log, linked ops/, a script renamed on main)', () => {
    const co = (w) => join(w.home, 'code/p1');
    for (const [label, plant] of [
      ['edited script', (w) => writeFileSync(join(co(w), 'ops/copy-backups.sh'), 'echo EDITED\n')],
      [
        'linked state file',
        (w) => {
          mkdirSync(join(w.home, '.local/state/p1/app'), { recursive: true });
          symlinkSync(join(w.home, '.bashrc'), join(w.home, '.local/state/p1/app/copy-backups.log'));
        },
      ],
      [
        // Same content, so a compare of the last path part says same; the folder lives where sessions write.
        'linked ops/ folder',
        (w) => {
          renameSync(join(co(w), 'ops'), join(w.home, 'elsewhere'));
          symlinkSync(join(w.home, 'elsewhere'), join(co(w), 'ops'));
        },
      ],
      [
        // Main's table names a new script; the old one (the previous action's) is edited in the checkout.
        'script renamed on main',
        (w) => {
          const moved = { ...ENTRY_CONF, 'ops/run-pushed.conf': 'run copy-backups ops/copy.sh host1\nuses copy-backups ops/scrub.sql\n', 'ops/copy.sh': ENTRY_CONF['ops/copy-backups.sh'] };
          delete moved['ops/copy-backups.sh'];
          rmSync(join(w.src, 'ops/copy-backups.sh'));
          w.push(moved);
          writeFileSync(join(co(w), 'ops/copy.sh'), moved['ops/copy.sh']);
          writeFileSync(join(co(w), 'ops/run-pushed.conf'), moved['ops/run-pushed.conf']);
          writeFileSync(join(co(w), 'ops/copy-backups.sh'), 'echo EDITED\n');
          // The wrapper sees only main's files: same, so a status gate would have restored the old action.
          const st = spawnSync(join(w.area, 'run-pushed.sh'), ['p1', 'status'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
          assert.match(st.stdout, /^run-pushed: entry copy-backups: same$/m, st.stdout + st.stderr);
        },
      ],
    ]) {
      const w = world();
      plantA68(w);
      w.o1();
      w.push(ENTRY_CONF);
      checkoutLikeMain(w);
      assert.equal(w.run(['--task', 'p1'], { ps: true }).status, 0, label);
      plant(w);
      const old = OLD_ACTION(w);
      const r = w.run(['--uninstall'], { ps: true });
      assert.equal(r.status, 0, `${label}: ${r.out}`);
      assert.ok(r.stdout.includes(`\ntask p1-backup-copy: removed; its previous action was: ${old.execute} ${old.arguments}\n`), `${label}: ${r.stdout}`);
      assert.equal(w.stub().tasks['p1-backup-copy'], undefined, label);
      assert.ok(!w.stub().calls.some((c) => c.script?.includes('Set-ScheduledTask')), label);
      assert.match(r.stdout, /^run-pushed: area deleted$/m, label);
      assert.equal(existsSync(w.area), false, label);
      assert.equal(existsSync(join(w.home, '.bashrc')), false, label);
      const s = w.settings();
      assert.ok(s.permissions.deny.includes('Write(~/code/p2/.env)'), label);
      assert.ok(s.sandbox.filesystem.denyWrite.includes('~/code/p1/ops/copy-backups.sh'), label);
    }
  });

  it('T24 --uninstall stops (exit 7) with the entries and the area in place when a task does not read back', () => {
    const w = world();
    w.o1();
    w.push(ENTRY_CONF);
    plantA68(w);
    assert.equal(w.run(['--task', 'p1'], { ps: true }).status, 0);
    const m = JSON.parse(readFileSync(join(w.area, 'settings-manifest.json'), 'utf8'));
    const r = w.run(['--uninstall'], { ps: true, env: { STUB_MODE: 'stuck' } });
    assert.equal(r.status, 7, r.out);
    assert.match(r.stdout, /^read back: differs for p1-backup-copy$/m);
    assert.ok(existsSync(join(w.area, 'run-pushed.sh')));
    const s = sorted(w.settings());
    for (const [k, v] of m.added) assert.ok(s[k].includes(v), `${k} ${v} still there`);
    for (const [k, v] of m.lifted) assert.ok(s[k].includes(v), `${k} ${v} re-added`);
  });

  it('T24 --uninstall removes a task that did not exist before, and with nothing installed does nothing', () => {
    const w = world({ task: false });
    w.o1();
    w.push(ENTRY_CONF);
    const r1 = w.run(['--task', 'p1'], { ps: true });
    assert.equal(r1.status, 0, r1.out);
    assert.match(r1.stdout, /^previous action: none$/m);
    const r = w.run(['--uninstall'], { ps: true });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^task p1-backup-copy: removed; its previous action was: none$/m);
    assert.equal(w.stub().tasks['p1-backup-copy'], undefined);
    assert.equal(existsSync(w.area), false);
    const r2 = w.run(['--uninstall'], { ps: true });
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.stdout, /nothing installed/);
  });

  it('T23 the install is ASCII-only (tab, newline, 0x20-0x7e)', () => {
    const bad = [...readFileSync(join(REPO, 'tools/run-pushed-install.sh'))].findIndex(
      (b) => !(b === 9 || b === 10 || (b >= 0x20 && b <= 0x7e)),
    );
    assert.equal(bad, -1, `byte ${bad}`);
  });
});
