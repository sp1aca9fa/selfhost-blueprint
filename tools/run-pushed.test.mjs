// Tests of the run-pushed wrapper (tools/run-pushed.sh; docs/sandbox.md, "Commands that must run
// outside the sandbox"). Each test builds a synthetic world in a temp folder: a bare repo stands in
// for GitHub, a plain folder for the checkout, a temp area (under a temp home) holds the wrapper.
// The fetch tests run a copy of the wrapper whose two constant lines URL_RE and PROTOCOLS allow
// file:// instead of GitHub https; the first test checks that those two lines are the only
// difference, so the real file carries no test hook. Nothing here reads or writes the real home.
//   node --test tools/run-pushed.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REAL = readFileSync(join(REPO, 'tools/run-pushed.sh'), 'utf8');
const SWAPS = [
  [
    "URL_RE='^https://github\\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'",
    "URL_RE='^file:///[A-Za-z0-9._/-]+$'",
  ],
  [
    'PROTOCOLS=(-c protocol.allow=never -c protocol.https.allow=always)',
    'PROTOCOLS=(-c protocol.allow=never -c protocol.file.allow=always)',
  ],
];
const PATCHED = REAL.split('\n')
  .map((l) => SWAPS.find(([a]) => a === l)?.[1] ?? l)
  .join('\n');

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'run-pushed-test-')));
after(() => {
  spawnSync('chmod', ['-R', 'u+w', scratch]);
  rmSync(scratch, { recursive: true, force: true });
});

const GITENV = {
  PATH: process.env.PATH,
  HOME: scratch,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
function git(cwd, ...args) {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args],
    { cwd, env: GITENV, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function writeTree(dir, files) {
  for (const [name, body] of Object.entries(files)) {
    const f = join(dir, name);
    mkdirSync(dirname(f), { recursive: true });
    rmSync(f, { force: true });
    if (body && typeof body === 'object' && body.link) symlinkSync(body.link, f);
    else writeFileSync(f, body);
  }
}
const conf = (...lines) => lines.join('\n') + '\n';
const BASE = {
  'ops/run-pushed.conf': conf('# test table', 'run hello ops/hello.sh', 'run quiet ops/quiet.sh'),
  'ops/hello.sh': 'echo PUSHED-v1 "$@"\n',
  'ops/quiet.sh': 'true\n',
};
const writeMode = (f, text, mode) => {
  if (existsSync(f)) chmodSync(f, 0o600);
  writeFileSync(f, text);
  chmodSync(f, mode);
};

// A world: GitHub stand-in, checkout, area with the wrapper (patched by default).
let n = 0;
function world({ files = BASE, wrapper = PATCHED, checkout = true } = {}) {
  const root = join(scratch, `w${++n}`);
  const home = join(root, 'home');
  const area = join(home, '.local/share/run-pushed');
  mkdirSync(area, { recursive: true });
  chmodSync(area, 0o700);
  for (const d of ['clones', 'locks', 'log', 'state']) mkdirSync(join(area, d), { mode: 0o700 });
  writeFileSync(join(area, 'run-pushed.sh'), wrapper);
  chmodSync(join(area, 'run-pushed.sh'), 0o555);
  const bare = join(root, 'gh.git');
  git(root, 'init', '-q', '--bare', bare);
  const src = join(root, 'src');
  git(root, 'init', '-q', src);
  const co = join(root, 'co');
  mkdirSync(co);
  const w = {
    root,
    home,
    area,
    bare,
    src,
    co,
    clone: join(area, 'clones/p1'),
    log: join(area, 'log/p1.log'),
    wrapper: join(area, 'run-pushed.sh'),
    setConf(text) {
      writeMode(join(area, 'projects.conf'), text, 0o400);
    },
    push(more, { force = false } = {}) {
      writeTree(src, more);
      git(src, 'add', '-A');
      git(src, 'commit', '-q', '--allow-empty', '-m', 'c');
      git(src, 'push', '-q', ...(force ? ['-f'] : []), bare, 'HEAD:refs/heads/main');
      return git(src, 'rev-parse', 'HEAD');
    },
    run(args, { env = {}, cwd = root, timeout = 60000 } = {}) {
      const r = spawnSync(join(area, 'run-pushed.sh'), args, {
        cwd,
        env: { PATH: '/usr/bin:/bin', ...env },
        encoding: 'utf8',
        timeout,
      });
      return { ...r, out: r.stdout + r.stderr };
    },
    readLog: () => (existsSync(join(area, 'log/p1.log')) ? readFileSync(join(area, 'log/p1.log'), 'utf8') : ''),
  };
  w.setConf(`# name url checkout\np1 file://${bare} ${co}\n`);
  w.sha = w.push(files);
  if (checkout) writeTree(co, files);
  return w;
}
const marker = (w, name) => join(w.root, `marker-${name}`);
const present = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const markerScript = (w, name) => `#!/bin/sh\ntouch ${marker(w, name)}\nexit 1\n`;

describe('run-pushed (wrapper)', () => {
  it('the fetch tests patch exactly the two constant lines URL_RE and PROTOCOLS', () => {
    const a = REAL.split('\n');
    const b = PATCHED.split('\n');
    assert.equal(a.length, b.length);
    const changed = a.map((l, i) => (l === b[i] ? -1 : i)).filter((i) => i >= 0);
    assert.equal(changed.length, 2);
    assert.deepEqual(
      changed.map((i) => a[i]),
      SWAPS.map(([x]) => x),
    );
  });

  it('T1 runs main\'s copy of the entry, never the checkout\'s', () => {
    const w = world();
    writeTree(w.co, { 'ops/hello.sh': 'echo PLANTED\n' });
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /PUSHED-v1/);
    assert.doesNotMatch(r.out, /PLANTED/);
    assert.match(r.stdout, /run-pushed: p1 hello --main from main [0-9a-f]{7} \(fetched /);
    assert.match(w.readLog(), new RegExp(`hello --main ${w.sha.slice(0, 7)} entry exit 0`));
  });

  it('T2 refuses (exit 3, names the file) when the checkout differs, without --main', () => {
    const w = world();
    writeTree(w.co, { 'ops/hello.sh': 'echo PLANTED\n' });
    const r = w.run(['p1', 'hello']);
    assert.equal(r.status, 3, r.out);
    assert.match(r.stderr, /run-pushed: ops\/hello.sh differs from main [0-9a-f]{7} .*nothing ran/);
    assert.doesNotMatch(r.out, /PUSHED|PLANTED/);
    const same = world();
    const ok = same.run(['p1', 'hello']);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.stdout, /PUSHED-v1/);
  });

  it('T3 takes main from the URL in projects.conf, never from the checkout\'s refs', () => {
    const w = world();
    git(w.co, 'init', '-q');
    writeTree(w.co, { 'ops/hello.sh': 'echo PLANTED\n' });
    git(w.co, 'add', '-A');
    git(w.co, 'commit', '-q', '-m', 'planted');
    git(w.co, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /PUSHED-v1/);
    assert.doesNotMatch(r.out, /PLANTED/);
  });

  it('T4 the real wrapper refuses every URL but GitHub https, before any git call (exit 6)', () => {
    const w = world({ wrapper: REAL });
    writeFileSync(join(w.root, 'ext.sh'), markerScript(w, 'ext'));
    chmodSync(join(w.root, 'ext.sh'), 0o755);
    for (const url of [
      `file://${w.bare}`,
      `ext::${join(w.root, 'ext.sh')}`,
      'git@github.com:a/b',
      'http://github.com/a/b',
      'https://github.com.invalid/a/b',
      'https://x@github.com/a/b',
      'https://github.com/a/..',
      'https://github.com/a/b/c',
      `${w.bare}`,
    ]) {
      w.setConf(`p1 ${url} ${w.co}\n`);
      const r = w.run(['p1', 'hello', '--main']);
      assert.equal(r.status, 6, `${url}: ${r.out}`);
      assert.match(r.stderr, /not a GitHub https URL/);
      assert.equal(existsSync(w.clone), false, url);
      assert.equal(existsSync(marker(w, 'ext')), false, url);
    }
  });

  it('T5 takes only <project> <entry> [--main] or <project> status (exit 2, nothing runs)', () => {
    const w = world();
    for (const args of [
      ['p1'],
      ['p1', 'hello', 'extra'],
      ['p1', 'hello', '-oProxyCommand=x'],
      ['p1', '../x'],
      ['p1', 'a;b'],
      ['p1', 'hello', '--main', 'x'],
      ['p1', '--main', 'hello'],
      ['p1', 'status', '--main'],
      ['P1', 'hello'],
      ['p1', 'hello/../x'],
    ]) {
      const r = w.run(args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.out}`);
      assert.doesNotMatch(r.out, /PUSHED/);
      assert.equal(existsSync(w.clone), false, args.join(' '));
    }
  });

  it('T6 runs with a fixed PATH and a scrubbed environment, whatever the caller sets', () => {
    const w = world();
    const out = join(w.root, 'env.out');
    const sha = w.push({
      'ops/run-pushed.conf': conf('run envdump ops/envdump.sh ' + out),
      'ops/envdump.sh': 'env -0 >"$1"\n',
    });
    writeTree(w.co, {
      'ops/run-pushed.conf': conf('run envdump ops/envdump.sh ' + out),
      'ops/envdump.sh': 'env -0 >"$1"\n',
    });
    const cwd = join(w.root, 'cwd');
    const fake = join(w.root, 'fakebin');
    const exec = join(w.root, 'fakeexec');
    for (const d of [cwd, fake, exec]) mkdirSync(d);
    for (const name of ['getent', 'id', 'dirname', 'realpath', 'git', 'stat', 'flock', 'cmp', 'timeout', 'env', 'date']) {
      for (const d of [cwd, fake]) {
        writeFileSync(join(d, name), markerScript(w, `${d === cwd ? 'cwd' : 'bin'}-${name}`));
        chmodSync(join(d, name), 0o755);
      }
    }
    writeFileSync(
      join(exec, 'git-upload-pack'),
      `#!/bin/sh\ntouch ${marker(w, 'exec-path')}\nexec /usr/lib/git-core/git-upload-pack "$@"\n`,
    );
    chmodSync(join(exec, 'git-upload-pack'), 0o755);
    writeFileSync(join(w.root, 'bashenv'), `touch ${marker(w, 'bash-env')}\n`);
    const r = w.run(['p1', 'envdump'], {
      cwd,
      env: {
        PATH: `.:${fake}:/usr/bin:/bin`,
        BASH_ENV: join(w.root, 'bashenv'),
        ENV: join(w.root, 'bashenv'),
        GIT_DIR: join(w.root, 'nogit'),
        GIT_EXEC_PATH: exec,
        TZ: 'Pacific/Kiritimati',
        MYAPP_COPY_DIR: join(w.root, 'elsewhere'),
        WSL_INTEROP: '/run/WSL/1_interop',
        WSL_DISTRO_NAME: 'Test',
        LANG: 'ja_JP.SJIS',
        'BASH_FUNC_cmp%%': `() { touch ${marker(w, 'func')}; }`,
        'a-b': '1',
      },
    });
    assert.equal(r.status, 0, r.out);
    const markers = spawnSync('sh', ['-c', `ls ${w.root} | grep '^marker-' || true`], { encoding: 'utf8' }).stdout;
    assert.equal(markers, '');
    const env = Object.fromEntries(
      readFileSync(out, 'utf8')
        .split('\0')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    assert.deepEqual(Object.keys(env).sort(), [
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_TERMINAL_PROMPT',
      'HOME',
      'LANG',
      'LOGNAME',
      'PATH',
      'PWD',
      'RUN_PUSHED_ENTRY',
      'RUN_PUSHED_PROJECT',
      'RUN_PUSHED_SHA',
      'SHLVL',
      'USER',
      'XDG_STATE_HOME',
      '_',
    ]);
    assert.equal(env.PATH, '/usr/local/bin:/usr/bin:/bin');
    assert.equal(env.XDG_STATE_HOME, join(w.area, 'state/p1'));
    assert.equal(env.LANG, 'C.UTF-8');
    assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(env.RUN_PUSHED_SHA, sha);
    assert.equal(env.PWD, w.clone);
  });

  it('T7 refuses an area that is not owner-only (exit 5, nothing runs)', () => {
    const cases = [
      ['area 770', (w) => chmodSync(w.area, 0o770)],
      ['wrapper 777', (w) => chmodSync(w.wrapper, 0o777)],
      ['conf g+w', (w) => chmodSync(join(w.area, 'projects.conf'), 0o460)],
      [
        'clones/ a link',
        (w) => {
          renameSync(join(w.area, 'clones'), join(w.area, 'clones-real'));
          symlinkSync(join(w.area, 'clones-real'), join(w.area, 'clones'));
        },
      ],
      ['log/ missing', (w) => rmSync(join(w.area, 'log'), { recursive: true })],
    ];
    for (const [name, spoil] of cases) {
      const w = world({ wrapper: REAL });
      spoil(w);
      const r = w.run(['p1', 'hello', '--main']);
      assert.equal(r.status, 5, `${name}: ${r.out}`);
      assert.match(r.stderr, /the area is not owner-only/, name);
      assert.doesNotMatch(r.out, /PUSHED/, name);
    }
  });

  it('T8 refuses a script or uses file that is a link on main (exit 6), so the link\'s target never runs', () => {
    const w = world();
    writeTree(w.co, { 'ops/planted.sh': 'echo PLANTED\n' });
    w.push({ 'ops/hello.sh': { link: join(w.co, 'ops/planted.sh') } });
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 6, r.out);
    assert.match(r.stderr, /ops\/hello.sh on main [0-9a-f]{7} is a link/);
    assert.doesNotMatch(r.out, /PLANTED/);
    const u = world();
    u.push({
      'ops/run-pushed.conf': conf('run hello ops/hello.sh', 'uses hello ops/data.sql'),
      'ops/data.sql': { link: join(u.co, 'ops/planted.sql') },
    });
    const r2 = u.run(['p1', 'hello', '--main']);
    assert.equal(r2.status, 6, r2.out);
    assert.match(r2.stderr, /ops\/data.sql on main/);
    assert.doesNotMatch(r2.out, /PUSHED/);
    // status says refused even when an earlier file of the entry differs in the checkout.
    writeTree(u.co, { 'ops/hello.sh': 'echo EDITED\n' });
    const s = u.run(['p1', 'status']);
    assert.match(s.stdout, /^run-pushed: entry hello: refused \(ops\/data.sql is a link, a folder or missing on main\)$/m);
  });

  it('T9 runs no git hook in the clone', () => {
    const w = world();
    assert.equal(w.run(['p1', 'hello', '--main']).status, 0);
    const hooks = join(w.clone, '.git/hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'post-checkout'), markerScript(w, 'hook'));
    chmodSync(join(hooks, 'post-checkout'), 0o755);
    w.push({ 'ops/hello.sh': 'echo PUSHED-v2\n' });
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /PUSHED-v2/);
    assert.equal(existsSync(marker(w, 'hook')), false);
  });

  it('T10 holds the project lock through the run: a second run waits', async () => {
    const w = world();
    const seq = join(w.root, 'seq');
    w.push({
      'ops/run-pushed.conf': conf(`run slow ops/slow.sh ${seq}`),
      'ops/slow.sh': 'echo START >>"$1"\nsleep 2\necho END >>"$1"\n',
    });
    const go = () =>
      new Promise((ok) => {
        const c = spawn(w.wrapper, ['p1', 'slow', '--main'], { env: { PATH: '/usr/bin:/bin' } });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (code) => ok({ code, out }));
      });
    const first = go();
    await new Promise((r) => setTimeout(r, 800));
    const second = go();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.code, 0, a.out);
    assert.equal(b.code, 0, b.out);
    assert.equal(readFileSync(seq, 'utf8'), 'START\nEND\nSTART\nEND\n');
    assert.match(b.out, /waiting for another run of p1/);
  });

  it('T11 refuses a checkout file that is a link (even to an identical copy), sits under a linked folder, or is not a plain file (exit 3)', () => {
    const w = world();
    copyFileSync(join(w.co, 'ops/hello.sh'), join(w.co, 'ops/copy.sh'));
    unlinkSync(join(w.co, 'ops/hello.sh'));
    symlinkSync(join(w.co, 'ops/copy.sh'), join(w.co, 'ops/hello.sh'));
    const r = w.run(['p1', 'hello']);
    assert.equal(r.status, 3, r.out);
    assert.match(r.stderr, /ops\/hello.sh in the checkout cannot be compared/);
    assert.doesNotMatch(r.out, /PUSHED/);
    const f = world();
    unlinkSync(join(f.co, 'ops/hello.sh'));
    assert.equal(spawnSync('mkfifo', [join(f.co, 'ops/hello.sh')]).status, 0);
    const t0 = Date.now();
    const r2 = f.run(['p1', 'hello'], { timeout: 20000 });
    assert.equal(r2.status, 3, r2.out);
    assert.ok(Date.now() - t0 < 15000);
    const m = world();
    unlinkSync(join(m.co, 'ops/hello.sh'));
    assert.equal(m.run(['p1', 'hello']).status, 3);
    // A linked ops/ folder holding identical copies: only the real path checkout/ops/hello.sh is read.
    const d = world();
    renameSync(join(d.co, 'ops'), join(d.root, 'elsewhere'));
    symlinkSync(join(d.root, 'elsewhere'), join(d.co, 'ops'));
    const r3 = d.run(['p1', 'hello']);
    assert.equal(r3.status, 3, r3.out);
    assert.match(r3.stderr, /ops\/hello.sh in the checkout cannot be compared/);
    assert.doesNotMatch(r3.out, /PUSHED/);
    assert.match(d.run(['p1', 'status']).stdout, /^run-pushed: entry hello: cannot read \(ops\/hello\.sh\)$/m);
  });

  it('T12 GitHub unreachable: runs the last fetched main with a warning; nothing fetched yet: exit 4', () => {
    const w = world();
    writeTree(w.co, { 'ops/hello.sh': 'echo PLANTED\n' });
    assert.equal(w.run(['p1', 'hello', '--main']).status, 0);
    renameSync(w.bare, w.bare + '.away');
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /run-pushed: GitHub unreachable: using main [0-9a-f]{7} fetched \d{4}-/);
    assert.match(r.stdout, /PUSHED-v1/);
    assert.doesNotMatch(r.out, /PLANTED/);
    const fresh = world();
    writeTree(fresh.co, { 'ops/hello.sh': 'echo PLANTED\n' });
    renameSync(fresh.bare, fresh.bare + '.away');
    const r2 = fresh.run(['p1', 'hello', '--main']);
    assert.equal(r2.status, 4, r2.out);
    assert.match(r2.stderr, /no main fetched yet; nothing ran/);
    assert.doesNotMatch(r2.out, /PUSHED|PLANTED/);
  });

  it('T13 parses the table strictly, never as shell (exit 6)', () => {
    for (const [table, why] of [
      [conf('run hello ops/hello.sh', `run bad ops/hello.sh $(touch\${IFS}MARK)`), 'bad argument'],
      [conf('run hello ops/hello.sh', 'run bad ops/hello.sh -oProxyCommand=touch'), 'bad argument'],
      [conf('run hello ops/hello.sh', 'run bad ops/hello.sh `touch MARK`'), 'bad argument'],
      [conf('run hello ../x/hello.sh'), 'bad path'],
      [conf('run hello /etc/passwd'), 'bad path'],
      [conf('run hello ops/hello.sh', 'uses hello ops/../x'), 'bad path'],
      [conf('run hello ops/hello.sh', 'exec hello x'), 'unknown kind'],
      [conf('run hello ops/hello.sh', 'run status ops/hello.sh'), 'bad entry name'],
      [conf('run hello ops/hello.sh', 'run hello ops/hello.sh'), 'a second run line'],
      [conf('run hello ops/hello.sh', 'env other'), 'other has no run line'],
    ]) {
      const w = world();
      const t = table.replaceAll('MARK', marker(w, 'table'));
      w.push({ 'ops/run-pushed.conf': t });
      const r = w.run(['p1', 'hello', '--main']);
      assert.equal(r.status, 6, `${t}: ${r.out}`);
      assert.ok(r.stderr.includes(why), `${t}: ${r.stderr}`);
      assert.doesNotMatch(r.out, /PUSHED/);
      assert.equal(existsSync(marker(w, 'table')), false);
    }
    const w = world();
    const r = w.run(['p1', 'nosuch', '--main']);
    assert.equal(r.status, 6, r.out);
    assert.match(r.stderr, /no entry nosuch on main [0-9a-f]{7}/);
    const none = world({ files: { 'ops/hello.sh': 'echo PUSHED-v1\n' } });
    const r2 = none.run(['p1', 'hello', '--main']);
    assert.equal(r2.status, 6);
    assert.match(r2.stderr, /no ops\/run-pushed.conf on main/);
  });

  it('T14 links only the env file O1 recorded, only for env entries, and only a plain file', () => {
    const files = {
      'ops/run-pushed.conf': conf('run withenv ops/show.sh', 'env withenv', 'run noenv ops/show.sh'),
      'ops/show.sh': 'if [ -e .env ]; then echo "ENV: $(cat .env)"; else echo NOENV; fi\n',
    };
    // None recorded (a 3-field line): the env entry refuses before anything runs, nothing is linked.
    const w = world({ files });
    writeFileSync(join(w.co, '.env'), 'SECRET=1\n');
    const r0 = w.run(['p1', 'withenv']);
    assert.equal(r0.status, 6, r0.out);
    assert.match(r0.stderr, /entry withenv reads an env file but the install recorded none \(rerun O1 with --env\); nothing ran/);
    assert.doesNotMatch(r0.out, /ENV|SECRET/);
    assert.equal(present(join(w.clone, '.env')), false);
    const s0 = w.run(['p1', 'status']);
    assert.equal(s0.status, 0, s0.out);
    assert.match(s0.stdout, /^run-pushed: entry withenv: refused \(env: no --env file recorded; rerun O1 with --env\)$/m);
    assert.match(s0.stdout, /^run-pushed: entry noenv: same$/m);
    assert.doesNotMatch(s0.stdout, /env file:/);
    assert.match(w.run(['p1', 'noenv']).stdout, /NOENV/);
    // Recorded (a 4th field): exactly that file is linked, not the checkout's .env.
    const envf = join(w.co, 'config/run.env');
    mkdirSync(dirname(envf));
    writeFileSync(envf, 'RECORDED=1\n');
    w.setConf(`p1 file://${w.bare} ${w.co} ${envf}\n`);
    const r = w.run(['p1', 'withenv']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /ENV: RECORDED=1/);
    assert.doesNotMatch(r.out, /SECRET/);
    assert.equal(readlinkSync(join(w.clone, '.env')), envf);
    assert.ok(w.run(['p1', 'status']).stdout.includes(`\nrun-pushed: env file: ${envf}\n`));
    const r2 = w.run(['p1', 'noenv']);
    assert.match(r2.stdout, /NOENV/);
    // A recorded file outside the checkout, with .., or a fifth field: exit 6, nothing runs.
    for (const [line, why] of [
      [`${join(w.root, 'other.env')}`, /env file is not a plain path in its checkout/],
      [`${w.co}/../other.env`, /env file is not a plain path in its checkout/],
      [`${envf} extra`, /bad or second line for p1/],
    ]) {
      w.setConf(`p1 file://${w.bare} ${w.co} ${line}\n`);
      const rb = w.run(['p1', 'noenv']);
      assert.equal(rb.status, 6, `${line}: ${rb.out}`);
      assert.match(rb.stderr, why);
      assert.doesNotMatch(rb.out, /NOENV/);
    }
    // A link at the recorded path is never linked.
    const l = world({ files });
    writeFileSync(join(l.root, 'other'), 'LINKED=1\n');
    symlinkSync(join(l.root, 'other'), join(l.co, '.env'));
    l.setConf(`p1 file://${l.bare} ${l.co} ${join(l.co, '.env')}\n`);
    const r3 = l.run(['p1', 'withenv']);
    assert.equal(r3.status, 0, r3.out);
    assert.match(r3.stdout, /run-pushed: warning: no env file at /);
    assert.match(r3.stdout, /NOENV/);
    assert.doesNotMatch(r3.out, /LINKED/);
  });

  it('T15 checks main out fresh each run: leftovers in the clone are gone', () => {
    const w = world();
    assert.equal(w.run(['p1', 'hello', '--main']).status, 0);
    writeFileSync(join(w.clone, 'leftover'), 'x');
    writeFileSync(join(w.clone, 'ops/hello.sh'), 'echo EDITED\n');
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /PUSHED-v1/);
    assert.equal(existsSync(join(w.clone, 'leftover')), false);
  });

  it('T16 an entry\'s background child does not hold the lock', () => {
    const w = world();
    const pidf = join(w.root, 'bg.pid');
    w.push({
      'ops/run-pushed.conf': conf(`run bg ops/bg.sh ${pidf}`, 'run hello ops/hello.sh'),
      'ops/bg.sh': 'sleep 30 >/dev/null 2>&1 &\necho $! >"$1"\n',
    });
    assert.equal(w.run(['p1', 'bg', '--main']).status, 0);
    try {
      const t0 = Date.now();
      const r = w.run(['p1', 'hello', '--main'], { timeout: 20000 });
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(r.out, /waiting/);
      assert.ok(Date.now() - t0 < 10000);
    } finally {
      spawnSync('kill', [readFileSync(pidf, 'utf8').trim()]);
    }
  });

  it('T17 status runs nothing and shows main, the area, the compare, settings, changes and the logs', () => {
    const files = {
      'ops/run-pushed.conf': conf('run hello ops/hello.sh', 'run touch ops/touch.sh', 'uses touch ops/data.sql'),
      'ops/hello.sh': 'echo PUSHED-v1\n',
      'ops/touch.sh': 'touch MARK\n',
      'ops/data.sql': 'select 1;\n',
    };
    const w = world({ files: { ...files, 'ops/touch.sh': `touch ${join(scratch, 'never')}\n` } });
    writeTree(w.co, { 'ops/hello.sh': 'echo PLANTED\n' });
    mkdirSync(join(w.home, '.claude'));
    const c = `${w.wrapper} p1 touch`;
    writeFileSync(
      join(w.home, '.claude/settings.json'),
      JSON.stringify({ sandbox: { excludedCommands: [c] }, permissions: { allow: [`Bash(${c})`] } }),
    );
    const r = w.run(['p1', 'status']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, new RegExp(`^run-pushed: p1 main ${w.sha.slice(0, 7)} \\(fetched `, 'm'));
    assert.match(r.stdout, /^run-pushed: area: ok$/m);
    assert.match(r.stdout, /^run-pushed: entry hello: differs \(ops\/hello.sh\)$/m);
    assert.match(r.stdout, /^run-pushed: entry touch: same$/m);
    assert.match(r.stdout, /^run-pushed: files touch: ops\/touch.sh ops\/data.sql$/m);
    assert.match(r.stdout, /^run-pushed: files hello: ops\/hello.sh$/m);
    assert.match(r.stdout, /^run-pushed: entry hello: not in settings: rerun O1$/m);
    assert.doesNotMatch(r.stdout, /entry touch: not in settings/);
    assert.equal(existsSync(join(scratch, 'never')), false);
    assert.doesNotMatch(r.out, /PUSHED|PLANTED/);
    assert.match(w.readLog(), /^\S+ status$/m);
    // The first record is the baseline: nothing is new or changed yet.
    assert.doesNotMatch(r.stdout, /changed on main|new on main|changed since last run/);
    writeFileSync(join(w.area, 'probe'), '');
    const sha2 = w.push({ 'ops/data.sql': 'select 2;\n' });
    const r2 = w.run(['p1', 'status']);
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.stdout, /^run-pushed: area: unexpected probe$/m);
    assert.match(r2.stdout, /^run-pushed: log p1.log \| \S+ status$/m);
    assert.match(r2.stdout, /^run-pushed: entry touch: differs \(ops\/data.sql\)$/m);
    const change = /run-pushed: changed since last run ops\/data.sql [0-9a-f]{7} -> [0-9a-f]{7}/;
    assert.match(r2.stdout, change);
    assert.match(w.readLog(), change);
    assert.ok(sha2);
    const listed = (out) =>
      [...out.matchAll(/^run-pushed: changed on main \d{4}-\d\d-\d\d \d\d:\d\d: (\S+) [0-9a-f]{7}$/gm)].map((m) => m[1]);
    assert.deepEqual(listed(r2.stdout), ['ops/data.sql']);
    // An entry's log shows its last 20 lines, the wrapper's own log its last 3.
    mkdirSync(join(w.area, 'state/p1/app'), { recursive: true });
    writeFileSync(join(w.area, 'state/p1/app/copy.log'), Array.from({ length: 25 }, (_, i) => `line${i + 1}`).join('\n') + '\n');
    const r3 = w.run(['p1', 'status']);
    const tail = r3.stdout.match(/^run-pushed: log app\/copy.log \| .*$/gm);
    assert.deepEqual(tail, Array.from({ length: 20 }, (_, i) => `run-pushed: log app/copy.log | line${i + 6}`));
    assert.equal(r3.stdout.match(/^run-pushed: log p1.log \| /gm).length, 3);
    assert.doesNotMatch(r3.stdout, /^run-pushed: changed since last run/m);
    assert.deepEqual(listed(r3.stdout), ['ops/data.sql']);
    // The table switches an entry to a new script: the table changed and the script is new on main,
    // and both stay listed after a run and two more status calls, until 7 days have passed.
    w.push({
      'ops/run-pushed.conf': conf('run hello ops/hello.sh', 'run touch ops/other.sh', 'uses touch ops/data.sql'),
      'ops/other.sh': 'true\n',
    });
    const r4 = w.run(['p1', 'status']);
    assert.match(r4.stdout, /^run-pushed: new on main ops\/other.sh [0-9a-f]{7}$/m);
    assert.match(r4.stdout, /^run-pushed: changed since last run ops\/run-pushed.conf [0-9a-f]{7} -> [0-9a-f]{7}$/m);
    const all = ['ops/data.sql', 'ops/other.sh', 'ops/run-pushed.conf'];
    assert.deepEqual(listed(r4.stdout), all);
    assert.equal(w.run(['p1', 'hello', '--main']).status, 0);
    w.run(['p1', 'status']);
    const r5 = w.run(['p1', 'status']);
    assert.doesNotMatch(r5.stdout, /changed since last run|new on main/);
    assert.deepEqual(listed(r5.stdout), all);
    const blobs = join(w.area, 'log/p1.blobs');
    const eightDays = Math.floor(Date.now() / 1000) - 8 * 86400;
    writeFileSync(blobs, readFileSync(blobs, 'utf8').replace(/ \d+$/gm, ` ${eightDays}`));
    assert.deepEqual(listed(w.run(['p1', 'status']).stdout), []);
  });

  it('T18 a force-pushed main runs the new tip', () => {
    const w = world();
    assert.match(w.run(['p1', 'hello', '--main']).stdout, /PUSHED-v1/);
    git(w.src, 'checkout', '-q', '--orphan', 'other');
    w.push({ ...BASE, 'ops/hello.sh': 'echo PUSHED-v2\n' }, { force: true });
    const r = w.run(['p1', 'hello', '--main']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /PUSHED-v2/);
  });

  it('T23 the wrapper is ASCII-only (tab, newline, 0x20-0x7e)', () => {
    const bad = [...readFileSync(join(REPO, 'tools/run-pushed.sh'))].findIndex(
      (b) => !(b === 9 || b === 10 || (b >= 0x20 && b <= 0x7e)),
    );
    assert.equal(bad, -1, `byte ${bad}`);
  });
});
