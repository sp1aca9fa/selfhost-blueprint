// Tests for the VM's base and rules copies (vm-parity part 1, W135 gaps 1 and 2; plan-fixes F-3, F-8, R-3, R-7):
// guest/vm-base.py, guest/vm-git-batch.sh, guest-common.sh's base_do and base_status, `vm-sync-ops base`.
// Real git on temp repos under GUEST_ROOT, GitHub as local bare repos. Fake: sudo (runs "as claude" as the
// test's user, gitc's timeout kept), chown, stat (owners from $FAKE/owners, root by default). The VM's clones
// plant hooks and fsmonitor that would write to $T/pwned if anything ran them.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OPS = dirname(fileURLToPath(import.meta.url));
const GUEST = join(OPS, 'claude-vm/guest');
const SYNC = join(GUEST, 'vm-sync-ops.sh');
const REPOS = 'sp1aca9fa/selfhost-blueprint public\nsp1aca9fa/selfhost-blueprint-private private selfhost-blueprint private\n';
const BP = 'selfhost-blueprint', PV = 'selfhost-blueprint-private';
const BASE_FILES = {
  'claude/agents/builder.md': 'builder\n', 'claude/agents/code-reviewer.md': 'reviewer\n',
  'claude/commands/build.md': 'build\n', 'tools/stop-gate.mjs': 'gate\n', 'tools/agent-slug-gate.mjs': 'slug\n',
  'tools/usage.mjs': 'usage\n', 'tools/other.mjs': 'not taken\n', 'README.md': 'not taken\n',
};

let T, GROOT, FAKE, GH;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const vm = (...p) => join(GROOT, 'home/claude/code', ...p);
const opt = (...p) => join(GROOT, 'opt/claude-vm', ...p);
const st = (n) => read(join(GROOT, 'var/lib/claude-vm', n)).trim();
const GENV = () => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' });
function g(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main',
    '-c', 'protocol.file.allow=always', '-C', dir, ...args], { encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
function commit(dir, msg, files = {}, rm = []) {
  for (const [p, v] of Object.entries(files)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
  for (const p of rm) g(dir, 'rm', '-q', '-r', '--', p);
  g(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}
const work = (r) => join(T, 'ghwork', r);
// GitHub's main moves (one commit pushed from a work clone); the VM's clone then fetches it.
function ghMove(r, msg, files = {}, rm = [], { fetch = true } = {}) {
  const s = commit(work(r), msg, files, rm);
  g(work(r), 'push', '-q', 'origin', 'main');
  if (fetch) g(r === BP ? vm(BP) : vm(BP, 'private'), 'fetch', '-q', 'origin');
  return s;
}
const origin = (r) => g(r === BP ? vm(BP) : vm(BP, 'private'), 'rev-parse', 'refs/remotes/origin/main');
function ops(args, env = {}) {
  const p = spawnSync('bash', [SYNC, ...args], { cwd: T, timeout: 60000, encoding: 'utf8',
    env: { PATH: `${join(FAKE, 'bin')}:/usr/bin:/bin`, GUEST_ROOT: GROOT, TMPDIR: join(T, 'tmp'), FAKE, ...env } });
  return { code: p.status, out: p.stdout + p.stderr };
}
function exe(p, body) { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); }
function plant(gd) {
  const evil = join(T, 'evil');
  exe(evil, `echo ran >>"${join(T, 'pwned')}"`);
  for (const h of ['reference-transaction', 'post-checkout', 'fsmonitor-watchman']) { fs.copyFileSync(evil, join(gd, 'hooks', h)); fs.chmodSync(join(gd, 'hooks', h), 0o755); }
  fs.appendFileSync(join(gd, 'config'), `[core]\n\tfsmonitor = ${evil}\n`);
}
// A loose object file replaced by another object's bytes under the same name (unlinked first: the clone's
// objects are hard links to GitHub's here).
function tamper(gitdir, sha, type, body) {
  const p = join(gitdir, 'objects', sha.slice(0, 2), sha.slice(2));
  assert.ok(fs.existsSync(p), `${sha} is not a loose object`);
  fs.unlinkSync(p);
  fs.writeFileSync(p, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
}
const links = () => {
  for (const [n, t] of [['agents', '/opt/claude-vm/base/current/claude/agents'], ['commands', '/opt/claude-vm/base/current/claude/commands'],
    ['CLAUDE.md', '/opt/claude-vm/rules/current/claude-global/global-rules.md']]) {
    fs.rmSync(join(GROOT, 'home/claude/.claude', n), { recursive: true, force: true });
    fs.symlinkSync(t, join(GROOT, 'home/claude/.claude', n));
  }
};

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-base-'));
  [GROOT, FAKE, GH] = ['guest', 'fake', 'gh'].map((d) => join(T, d));
  fs.mkdirSync(join(T, 'tmp'));
  w(join(GROOT, '.guest-test-root'));
  w(join(GROOT, 'etc/claude-vm/repos.conf'), REPOS);
  fs.mkdirSync(join(GROOT, 'home/claude/.claude'), { recursive: true });
  exe(join(FAKE, 'bin/sudo'), `echo "sudo $*" >>"$FAKE/log"
[ "$1 $2 $3 $4 $5" = "-u claude -H /usr/bin/env -i" ] || { echo "sudo stub: unexpected: $*" >&2; exit 99; }
shift 5
e=()
while [[ "$1" == *=* ]]; do case "$1" in HOME=*) ;; *) e+=("$1") ;; esac; shift; done
if [ "$1 $2 $4" = "/bin/sh -c _" ] && [ "$3" = '"$@"; s=$?; sleep 1; exit $s' ]; then shift 4; fi
exec /usr/bin/env -i "\${e[@]}" HOME="$FAKE/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "$@"`);
  exe(join(FAKE, 'bin/chown'), 'echo "chown $*" >>"$FAKE/log"');
  exe(join(FAKE, 'bin/stat'), `if [ "$1 $2" = "-c %U %a" ]; then
  o="$(awk -v p="$3" '$1 == p { o = $2 } END { print o }' "$FAKE/owners" 2>/dev/null)"
  echo "\${o:-root} $(/usr/bin/stat -c %a "$3")"
else exec /usr/bin/stat "$@"; fi`);
  const seed = { [BP]: BASE_FILES, [PV]: { 'claude-global/global-rules.md': '- rule one\n', 'actions.md': 'x\n' } };
  for (const r of [BP, PV]) {
    const s = join(T, 'seed', r);
    g(T, 'init', '-q', s);
    commit(s, `${r}: one`, seed[r]);
    g(T, 'clone', '-q', '--bare', s, join(GH, `${r}.git`));
    g(T, 'clone', '-q', join(GH, `${r}.git`), work(r));
  }
  g(T, 'clone', '-q', join(GH, `${BP}.git`), vm(BP));
  g(T, 'clone', '-q', join(GH, `${PV}.git`), vm(BP, 'private'));
  plant(vm(BP, '.git'));
  plant(vm(BP, 'private/.git'));
});
afterEach(() => {
  assert.equal(read(join(T, 'pwned')), '', 'a planted hook or fsmonitor ran');
  fs.rmSync(T, { recursive: true, force: true });
});

test('base pin with no shas pins and installs origin/main of both repos: only the listed paths, root modes, current link', () => {
  const b = origin(BP), p = origin(PV);
  let a = ops(['base', 'pin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, new RegExp(`^base ${b} installed\nrules ${p} installed\nvm-sync-ops: OK: base pin\n$`));
  assert.equal(st('base.pin'), b);
  assert.equal(st('rules.pin'), p);
  assert.equal(st('base.sha'), b);
  assert.equal(fs.readlinkSync(opt('base/current')), b);
  assert.equal(fs.readlinkSync(opt('rules/current')), p);
  const files = spawnSync('find', [opt('base', b), '-mindepth', '1', '-printf', '%P %y %m\n'], { encoding: 'utf8' }).stdout.trim().split('\n').sort();
  assert.deepEqual(files, ['claude d 755', 'claude/agents d 755', 'claude/agents/builder.md f 644', 'claude/agents/code-reviewer.md f 644',
    'claude/commands d 755', 'claude/commands/build.md f 644', 'tools d 755', 'tools/agent-slug-gate.mjs f 644', 'tools/stop-gate.mjs f 644', 'tools/usage.mjs f 644']);
  assert.equal(read(opt('rules/current/claude-global/global-rules.md')), '- rule one\n');
  assert.deepEqual(fs.readdirSync(opt('rules', p)), ['claude-global']);
  // a second run: current, nothing rewritten
  const m = fs.statSync(opt('base', b, 'tools/usage.mjs')).mtimeMs;
  a = ops(['base', 'install']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, new RegExp(`^base ${b} current\nrules ${p} current\nvm-sync-ops: OK: base install\n$`));
  assert.equal(fs.statSync(opt('base', b, 'tools/usage.mjs')).mtimeMs, m);
});

test('base install follows only the pin, never origin/main; status shows the pin behind and the links, red on any fault', () => {
  ops(['base', 'pin']);
  const b = st('base.pin');
  const b2 = ghMove(BP, 'two', { 'claude/agents/new.md': 'new\n' });
  let a = ops(['base', 'install']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, new RegExp(`^base ${b} current$`, 'm'));
  assert.ok(!fs.existsSync(opt('base/current/claude/agents/new.md')));
  // links missing: red
  a = ops(['base', 'status']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, new RegExp(`^base: ${b.slice(0, 7)} installed \\(the pin\\)\nbase: pin behind origin/main by 1\nrules: [0-9a-f]{7} installed \\(the pin\\)\nlinks: ~/.claude/agents is not root's link to /opt/claude-vm/base/current/claude/agents\n`));
  links();
  a = ops(['base', 'status']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^links: ok\nvm-sync-ops: OK: base status\n$/m);
  // R-7: a link replaced by a folder, a link to elsewhere, a link a session made (claude's)
  const ag = join(GROOT, 'home/claude/.claude/agents');
  fs.rmSync(ag); fs.mkdirSync(ag);
  assert.match(ops(['base', 'status']).out, /^links: ~\/.claude\/agents is not root's link/m);
  links();
  fs.rmSync(ag); fs.symlinkSync('/home/claude/x', ag);
  assert.equal(ops(['base', 'status']).code, 1);
  links();
  w(join(FAKE, 'owners'), `${join(GROOT, 'home/claude/.claude/CLAUDE.md')} claude\n`);
  a = ops(['base', 'status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^links: ~\/.claude\/CLAUDE.md is not root's link/m);
  fs.rmSync(join(FAKE, 'owners'));
  // the copy gone, or current pointing elsewhere: red
  fs.rmSync(opt('base/current'));
  a = ops(['base', 'status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^base: pin [0-9a-f]{7}, copy [0-9a-f]{7} not installed/m);
  assert.equal(ops(['base', 'install']).code, 0);
  assert.equal(ops(['base', 'status']).code, 0);
  // no pin: red, and install says so without installing
  fs.rmSync(join(GROOT, 'var/lib/claude-vm/rules.pin'));
  assert.match(ops(['base', 'install']).out, /^rules: not pinned \(claude-vm base-advance pins it\)$/m);
  a = ops(['base', 'status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^rules: not pinned/m);
  // base-advance to the new main
  a = ops(['base', 'pin']);
  assert.equal(a.code, 0, a.out);
  assert.equal(st('base.pin'), b2);
  assert.equal(read(opt('base/current/claude/agents/new.md')), 'new\n');
});

test('base pin with shas: an older commit on the chain installs; one off the first-parent chain is refused, pin and copy kept', () => {
  const b1 = origin(BP), p1 = origin(PV);
  const b2 = ghMove(BP, 'two', { 'claude/agents/two.md': '2\n' });
  let a = ops(['base', 'pin', b1, p1]);
  assert.equal(a.code, 0, a.out);
  assert.equal(fs.readlinkSync(opt('base/current')), b1);
  a = ops(['base', 'pin', b2, p1]);
  assert.equal(a.code, 0, a.out);
  assert.equal(st('base.pin'), b2);
  // a commit on a side branch (fetched into the clone), and a merge's second parent
  g(work(BP), 'checkout', '-q', '-b', 'side', b1);
  const side = commit(work(BP), 'side', { 'claude/agents/side.md': 's\n' });
  g(work(BP), 'push', '-q', 'origin', 'side');
  g(work(BP), 'checkout', '-q', 'main');
  g(work(BP), 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  g(work(BP), 'push', '-q', 'origin', 'main');
  g(vm(BP), 'fetch', '-q', 'origin');
  for (const bad of [side, 'f'.repeat(40)]) {
    a = ops(['base', 'pin', bad, p1]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /^base: FAIL: (the pin [0-9a-f]{7} is not on origin\/main's first-parent chain|object f{40} is missing)/m);
    assert.match(a.out, new RegExp(`^rules ${p1} current$`, 'm'));
    assert.equal(st('base.pin'), b2);
    assert.equal(fs.readlinkSync(opt('base/current')), b2);
  }
  a = ops(['base', 'status']);
  assert.match(a.out, /^base: last install failed: /m);
  assert.equal(a.code, 1);
  // a GitHub main rewound past the pin: the install refuses, the copy stays
  g(work(BP), 'reset', '-q', '--hard', b1);
  g(work(BP), 'push', '-q', '-f', 'origin', 'main');
  g(vm(BP), 'fetch', '-q', '-f', 'origin');
  a = ops(['base', 'install']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^base: FAIL: the pin [0-9a-f]{7} is not on origin\/main's first-parent chain/m);
  assert.equal(fs.readlinkSync(opt('base/current')), b2);
  assert.equal(ops(['base', 'pin', 'x', p1]).code, 2);
  assert.equal(ops(['base', 'pin', b1]).code, 2);
  assert.equal(ops(['base']).code, 2);
  assert.equal(ops(['base', 'install', 'x']).code, 2);
});

test('base pin: a replaced object (blob, tree, commit) in the clone is refused by its hash; nothing changes', () => {
  ops(['base', 'pin']);
  const b1 = st('base.pin');
  const gd = vm(BP, '.git');
  for (const kind of ['blob', 'tree', 'commit']) {
    const b2 = ghMove(BP, `move ${kind}`, { [`claude/agents/${kind}.md`]: `${kind} text\n` });
    // the clone's objects for this commit are fresh loose files
    const sha = kind === 'commit' ? b2 : kind === 'tree' ? g(gd, 'rev-parse', `${b2}:claude/agents`) : g(gd, 'rev-parse', `${b2}:claude/agents/${kind}.md`);
    const body = kind === 'blob' ? Buffer.from('evil text\n') : Buffer.from(g(gd, 'cat-file', kind, sha) + '\n');
    if (kind !== 'blob') body[body.length - 2] ^= 1;
    if (!fs.existsSync(join(gd, 'objects', sha.slice(0, 2), sha.slice(2)))) g(gd, 'unpack-objects', '-q');
    tamper(gd, sha, kind, body);
    const a = ops(['base', 'pin']);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, new RegExp(`^base: FAIL: object ${sha} does not hash to its name \\(replaced in the clone's objects\\?\\) \\(pin and copy unchanged\\)$`, 'm'));
    assert.equal(st('base.pin'), b1);
    assert.equal(fs.readlinkSync(opt('base/current')), b1);
    // put the real object back for the next round
    fs.unlinkSync(join(gd, 'objects', sha.slice(0, 2), sha.slice(2)));
    g(gd, 'fetch', '-q', '--refetch', 'origin');
  }
});

test('vm-base.py refuses a batch answer whose content does not hash to the named sha', () => {
  const d = join(T, 'lib');
  fs.mkdirSync(d);
  fs.copyFileSync(join(GUEST, 'vm-base.py'), join(d, 'vm-base.py'));
  const b = origin(BP);
  // a batch that answers every name with a 4-byte commit
  exe(join(d, 'vm-git-batch.sh'), 'while read -r s; do printf "%s commit 4\\nabcd\\n" "$s"; done');
  fs.mkdirSync(join(T, 'out'));
  const p = spawnSync('python3', ['-I', join(d, 'vm-base.py'), 'base', vm(BP, '.git'), b, b, join(T, 'out'), join(T, 'tmp')], { encoding: 'utf8' });
  assert.equal(p.status, 1);
  assert.equal(p.stdout, `vm-base: FAIL: object ${b} does not hash to its name (replaced in the clone's objects?)\n`);
  assert.deepEqual(fs.readdirSync(join(T, 'out')), []);
});

test('base pin refuses a link, a gitlink, a bad name, depth 5, an object over 1 MiB, 401 files, a missing rules file; each kind on its own (F-8)', () => {
  ops(['base', 'pin']);
  const b1 = st('base.pin'), p1 = st('rules.pin');
  const tries = [
    [() => { fs.symlinkSync('/etc/passwd', join(work(BP), 'claude/agents/l.md')); g(work(BP), 'add', 'claude/agents/l.md'); }, /claude\/agents\/l\.md: git mode 120000/],
    [() => g(work(BP), 'update-index', '--add', '--cacheinfo', `160000,${b1},claude/commands/sub`), /claude\/commands\/sub: git mode 160000/],
    [() => { w(join(work(BP), 'claude/agents/a b.md'), 'x'); g(work(BP), 'add', 'claude/agents/a b.md'); }, /not a plain name/],
    [() => { w(join(work(BP), 'claude/agents/a/b/c.md'), 'x'); g(work(BP), 'add', 'claude/agents/a'); }, /claude\/agents\/a\/b is deeper than 4 parts/],
    [() => { w(join(work(BP), 'claude/agents/big.md'), 'x'.repeat((1 << 20) + 1)); g(work(BP), 'add', 'claude/agents/big.md'); }, /is over 1 MiB/],
    [() => { for (let i = 0; i < 401; i += 1) w(join(work(BP), `claude/commands/c${i}.md`), `${i}\n`); g(work(BP), 'add', 'claude/commands'); }, /over 400 files/],
    [() => g(work(BP), 'rm', '-q', 'tools/usage.mjs'), /tools\/usage\.mjs is missing at the pin/],
  ];
  for (const [make, why] of tries) {
    make();
    g(work(BP), 'commit', '-q', '-m', 'bad');
    g(work(BP), 'push', '-q', 'origin', 'main');
    g(vm(BP), 'fetch', '-q', 'origin');
    const a = ops(['base', 'pin']);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, why);
    assert.equal(st('base.pin'), b1);
    assert.equal(fs.readlinkSync(opt('base/current')), b1);
    g(work(BP), 'reset', '-q', '--hard', 'HEAD~1');
    g(work(BP), 'push', '-q', '-f', 'origin', 'main');
    g(vm(BP), 'fetch', '-q', '-f', 'origin');
  }
  // F-8: the rules file gone from the private main: rules refused, the base still advances
  const p2 = ghMove(PV, 'rules gone', {}, ['claude-global']);
  const b2 = ghMove(BP, 'base moves', { 'claude/agents/b2.md': 'b2\n' });
  const a = ops(['base', 'pin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, new RegExp(`^base ${b2} installed\nrules: FAIL: claude-global/global-rules.md is missing at the pin \\(pin and copy unchanged\\)$`, 'm'));
  assert.equal(st('base.pin'), b2);
  assert.equal(st('rules.pin'), p1);
  assert.notEqual(p1, p2);
  assert.equal(fs.readlinkSync(opt('rules/current')), p1);
});

test('base copies: the current and the previous one kept, older ones and leftovers removed', () => {
  ops(['base', 'pin']);
  const s1 = st('base.pin');
  const s2 = ghMove(BP, 'two', { 'claude/agents/2.md': '2\n' });
  ops(['base', 'pin']);
  w(opt('base', '.new-' + 'a'.repeat(40), 'x'), 'leftover');
  const s3 = ghMove(BP, 'three', { 'claude/agents/3.md': '3\n' });
  const a = ops(['base', 'pin']);
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(fs.readdirSync(opt('base')).sort(), [s2, s3, 'current'].sort());
  assert.ok(!fs.existsSync(opt('base', s1)));
});

test('read_repos refuses a repo named base or all (the dispatcher\'s modes); the base op needs root', () => {
  for (const n of ['base', 'all']) {
    w(join(GROOT, 'etc/claude-vm/repos.conf'), `${REPOS}acme/${n} public\n`);
    const a = ops(['base', 'status']);
    assert.equal(a.code, 1);
    assert.match(a.out, /may not be named base or all/);
  }
});
