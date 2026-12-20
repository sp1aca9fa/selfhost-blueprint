// A142: both sides joined, as on a day away: the real todo-file in a session's worktree, the real vm-git-serve behind a
// stand-in ssh, the real tick, claude-todo.sh, gate and filer, and GitHub a bare repo under the test root. The other
// claude-vm-todo-* tests each put a stand-in for the other side; a difference between the two shows only here.
// TODO_REAL_LIST=<a clone of the real private list>: the same on a copy of it (by hand, never in the checks).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pk from './claude-vm-pushgate-kit.mjs';
import { HERE, makeList, readList, write as w } from './claude-vm-todo-kit.mjs';

const GUEST = join(HERE, 'claude-vm/guest');
const REAL = process.env.TODO_REAL_LIST ?? '';
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
let T, LIB, ROOT, GROOT, BIN, GH, SLUG, LIST;
const C = (p) => join(GROOT, 'home/claude/code', p);
const WT = (repo) => C(`${repo}/.claude/worktrees/w`);
const STAMP = () => join(GROOT, 'var/lib/claude-vm-push/results/.todo-direct');
const GENV = () => ({ PATH: process.env.PATH, HOME: T, TMPDIR: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'o', GIT_AUTHOR_EMAIL: 'o@example.com', GIT_COMMITTER_NAME: 'o', GIT_COMMITTER_EMAIL: 'o@example.com' });
function g(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', '-C', dir, ...args],
    { encoding: 'utf8', env: GENV(), maxBuffer: 64 << 20 });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const at = (path) => spawnSync('git', ['-C', GH, 'show', `main:${path}`], { encoding: 'utf8', env: GENV() }).stdout;
const count = () => Number(g(GH, 'rev-list', '--count', 'main'));

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'todo-e2e-'));
  [BIN, GROOT] = [join(T, 'bin'), join(T, 'vm')];
  for (const d of ['tmp', 'r', 'seed']) fs.mkdirSync(join(T, d));
  // the box: the shipped files, the shipped repos.conf and todo.conf
  LIB = join(T, 'lib/claude-vm');
  fs.cpSync(join(HERE, 'claude-vm'), LIB, { recursive: true, filter: (s) => !s.includes('__pycache__') });
  fs.copyFileSync(join(HERE, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  ROOT = pk.makeRoot(join(T, 'r'), [pk.newKey()]);
  w(join(ROOT, 'etc/selfhost-box/claude-vm.conf'), read(join(LIB, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner')
    .replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=0'));
  w(join(ROOT, 'var/lib/claude-push/keys/vmfetch'), 'not a real key\n');
  for (const d of ['var/lib/claude-push-inbox', 'var/lib/claude-push-view']) fs.mkdirSync(join(ROOT, d), { recursive: true });
  // the socket has its own test (claude-vm-todo-box B15): here each connection is a socket pair
  const py = join(LIB, 'claude-todo.py'), s = read(py), out = s.replace(/\ndef connect\(\):\n[^]*?\n\n\n/, () => `
def connect():  # a test
    a, b = socket.socketpair()
    a.settimeout(T_FILER)
    subprocess.Popen([${JSON.stringify(process.execPath)}, HERE + '/claude-todo.mjs'], stdin=b, stdout=b, env={'PATH': '/usr/bin:/bin', 'TMPDIR': ${JSON.stringify(join(T, 'tmp'))}})
    b.close()
    return a


`);
  assert.notEqual(out, s);
  fs.writeFileSync(py, out);
  // GitHub's main of the list
  LIST = read(join(GUEST, 'todo.conf')).split('\n').find((l) => l.split(/\s+/)[1] === 'global-actions.md').split(/\s+/)[0];
  SLUG = read(join(GUEST, 'repos.conf')).split('\n').map((l) => l.split(/\s+/)[0]).find((x) => x.endsWith(`/${LIST}`));
  GH = join(ROOT, `github/${SLUG}.git`);
  if (REAL) g(T, 'clone', '-q', '--bare', '--no-hardlinks', '--branch', 'main', REAL, GH);
  else {
    makeList(join(T, 'seed'));
    g(T, 'init', '-q', '--bare', GH);
    g(join(T, 'seed'), 'init', '-q'); g(join(T, 'seed'), 'add', '-A', '.'); g(join(T, 'seed'), 'commit', '-q', '-m', 'list');
    g(join(T, 'seed'), 'push', '-q', GH, 'HEAD:main');
  }
  // the VM: its two confs, each project a repo with a session's worktree, the results folder, the list's copy and index
  w(join(GROOT, '.guest-test-root'), '');
  for (const d of ['claude-vm', 'claude-session']) w(join(GROOT, `etc/${d}/repos.conf`), read(join(GUEST, 'repos.conf')));
  w(join(GROOT, 'etc/claude-session/todo.conf'), read(join(GUEST, 'todo.conf')));
  fs.mkdirSync(join(GROOT, 'var/lib/claude-vm-push/results'), { recursive: true });
  for (const r of ['saku', 'tora-v2', 'kanri', 'selfhost-blueprint']) {
    fs.mkdirSync(C(r), { recursive: true });
    g(C(r), 'init', '-q'); g(C(r), 'commit', '-q', '--allow-empty', '-m', r); g(C(r), 'worktree', 'add', '-q', '-b', 'w', WT(r));
  }
  copy();
  w(join(BIN, 'ssh'), `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in -i) shift 2 ;; -[FopSlcEJLRDWwbBeIm]) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
SSH_ORIGINAL_COMMAND="$*" GUEST_ROOT="${GROOT}" TMPDIR="${T}" exec bash "${GUEST}/vm-git-serve.sh" pusher
`);
  w(join(BIN, 'id'), '#!/bin/bash\ncase "$1" in -u) echo 1000 ;; -un) echo claude-push ;; *) echo "uid=1000(claude-push)" ;; esac\n');
  for (const f of ['ssh', 'id']) fs.chmodSync(join(BIN, f), 0o755);
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

// the VM's read-only copy of the list at GitHub's main, and its id index (vm-base.py's own, as its todo run writes it)
function copy() {
  const cur = join(GROOT, `opt/claude-vm/todo/${LIST}/current`);
  fs.rmSync(cur, { recursive: true, force: true });
  fs.mkdirSync(cur, { recursive: true });
  g(GH, `--work-tree=${cur}`, 'checkout', '-q', '-f', 'main', '--', '.');
  const p = spawnSync('python3', ['-I', '-B', '-c', `import importlib.util, sys
s = importlib.util.spec_from_file_location("vb", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
for l in open(sys.argv[3]):
    w = l.split()
    if w and w[0] == sys.argv[4]:
        m.put_index(sys.argv[2] + "/opt/claude-vm/todo-ids", w[0], m.id_index(sys.argv[2] + "/opt/claude-vm/todo/" + w[0] + "/current", w[1:], "0" * 40, "2026-12-18 09:00 UTC"))`,
  join(GUEST, 'vm-base.py'), GROOT, join(GROOT, 'etc/claude-session/todo.conf'), LIST], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
}
function tick() {
  const p = spawnSync('python3', ['-I', '-B', join(LIB, 'claude-todo.py'), 'tick'],
    { encoding: 'utf8', env: { PATH: `${BIN}:${process.env.PATH}`, LANG: 'C.UTF-8', BOX_ROOT: ROOT, HOME: join(ROOT, 'var/lib/claude-push') }, timeout: 130000 });
  assert.deepEqual([p.status, p.stdout], [0, ''], p.stderr);
  return p.stderr;
}
const TF = (cwd, args, env) => ['python3', ['-I', join(GUEST, 'todo-file.py'), ...args], { cwd, env: { ...GENV(), GUEST_ROOT: GROOT, TZ: 'UTC', ...env } }];
// said: todo-file as a session runs it, the box's minute passing while it waits. {code, out, err}
async function said(cwd, args, input = '', { wait = '60', ticks = true } = {}) {
  const c = spawn(...TF(cwd, args, { GUEST_TEST_TODO_WAIT: wait }));
  let out = '', err = '', box = '';
  c.stderr.on('data', (d) => { err += d; });
  const end = new Promise((ok) => c.on('close', (code) => ok(code)));
  await new Promise((ok) => { c.stdout.on('data', (d) => { out += d; if (/ saved /.test(out)) ok(); }); c.on('close', ok); c.stdin.end(input); });
  if (ticks) box = tick();
  return { code: await end, out, err, box };
}
const idOf = (r) => { assert.equal(r.code, 0, `${r.out}${r.err}${r.box}`); return / (?:filed as|answer added to|closed) ([A-Za-z]+[0-9]+) /.exec(r.out)?.[1] ?? assert.fail(r.out + r.box); };
const listOk = () => {
  const d = fs.mkdtempSync(join(T, 'co-'));
  g(GH, `--work-tree=${d}`, 'checkout', '-q', '-f', 'main', '--', '.');
  const p = spawnSync(process.execPath, [join(HERE, 'actions-index.mjs'), 'check', 'global-actions.md'], { cwd: d, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  return readList(d);
};

test('A142 e2e: a day on the phone, with no tap: file, note, answer and close from two projects\' sessions; each told its result, GitHub\'s list clean', async () => {
  // before the box's first good run: no route without a tap
  const early = await said(WT('selfhost-blueprint'), ['done', 'A1'], 'x\n', { ticks: false });
  assert.equal(early.code, 1);
  assert.match(early.err, /has not confirmed it in the last 10 minutes/);
  tick();
  assert.ok(fs.existsSync(STAMP()));
  const files = listOk(), before = count(), B = WT('selfhost-blueprint');
  const open = (kind) => Object.entries(files).filter(([p, t]) => /^actions\/[A-Z]+[0-9]+\.md$/.test(p) && t.includes(`\nkind: ${kind}\n`)).map(([p]) => p.slice(8, -3));
  const prefix = Object.keys(files).some((p) => p === 'actions/W1.md') ? 'A' : 'W';
  const a = idOf(await said(B, ['new', 'step', prefix, 'Buy a plug "for" the hôtel'], 'Two lines,\nthe second with `code` and <b>.\n'));
  assert.match(a, /^V[0-9]+$/);
  assert.match(at(`actions/${a}.md`), /the second with `code` and <b>\./);
  assert.match(at('global-actions.md'), new RegExp(`\\b${a}\\b`));
  // the item just filed, not yet in the VM's copy: noted from another project, then closed
  assert.equal(idOf(await said(WT('kanri'), ['note', a, '--for', 'global'], 'Seen from kanri.\n')).length > 1, true);
  const ans = open('decision').find((id) => !/^> Owner:/m.test(files[`actions/${id}.md`]));
  if (ans) {
    assert.equal(idOf(await said(B, ['answer', ans], 'Green, please.\n')), ans);
    assert.match(at(`actions/${ans}.md`), /Green, please\./);
  }
  assert.equal(idOf(await said(B, ['done', a], 'Bought.\n')), a);
  assert.equal(at(`actions/${a}.md`), '');
  assert.match(at('global-actions-done.md'), /Bought\./);
  const step = open('step').find((id) => !/^> Owner:/m.test(files[`actions/${id}.md`]));
  assert.equal(idOf(await said(WT('kanri'), ['done', step, '--for', 'global'], 'Done on the phone.\n')), step);
  // one commit an entry; nothing but the list's own files moved
  assert.equal(count() - before, ans ? 5 : 4);
  const moved = g(GH, 'diff', '--name-only', `main~${count() - before}`, 'main').split('\n');
  assert.deepEqual(moved.filter((p) => !/^(actions\/|global-(actions|waiting|actions-done)\.md$)/.test(p)), []);
  listOk();
  // the next copy has it all; the list command names each result
  copy();
  const [cmd, args, opt] = TF(B, ['list']), l = spawnSync(cmd, args, { ...opt, encoding: 'utf8' });
  assert.equal(l.status, 0, l.stderr);
  assert.match(l.stdout, new RegExp(`filed: step: Buy a plug .+ \\(${a}\\)`));
});

test('A142 e2e: refused and waiting reach the session in words; a session cut while it waits loses nothing; a burst goes in order', async () => {
  tick();
  const B = WT('selfhost-blueprint'), before = count();
  const no = await said(B, ['done', 'A99999'], 'x\n');
  assert.equal(no.code, 1, no.out);
  assert.match(no.err, /refused, the list is unchanged: .+ \([a-z-]+\)/);
  assert.equal(count(), before);
  // GitHub away: saved, the reason said, filed by itself when it is back, once
  fs.renameSync(GH, `${GH}.away`);
  const wait = await said(B, ['new', 'step', 'A', 'While GitHub is away'], '', { wait: '3' });
  assert.equal(wait.code, 0, wait.err);
  assert.match(wait.out, /not in the list yet: .+ It is saved and the box tries again each minute/);
  fs.renameSync(`${GH}.away`, GH);
  tick(); tick();
  assert.equal(count(), before + 1);
  // killed while it waits, then three more without waiting, as one burst; every one filed, in order, by one run
  const c = spawn(...TF(B, ['new', 'step', 'A', 'Cut off'], {}));
  await new Promise((ok) => { let o = ''; c.stdout.on('data', (d) => { o += d; if (/ saved /.test(o)) ok(); }); c.stdin.end('kept\n'); });
  c.kill('SIGKILL');
  for (const t of ['one', 'two', 'three']) {
    const [cmd, args, opt] = TF(B, ['new', 'step', 'A', `Burst ${t}`, '--no-wait']);
    const p = spawnSync(cmd, args, { ...opt, input: '', encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
  }
  tick(); tick();
  assert.equal(count(), before + 5);
  const files = listOk(), id = (t) => Number(Object.entries(files).find(([p, s]) => /^actions\/V\d+\.md$/.test(p) && s.includes(t))[0].slice(9, -3));
  const ids = ['Cut off', 'Burst one', 'Burst two', 'Burst three'].map(id);
  assert.deepEqual(ids, [...ids].sort((x, y) => x - y));
});
