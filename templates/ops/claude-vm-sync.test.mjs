// Tests for the box's side of the W111 sync (plan piece 3 and 4, chunk 3): claude-vm-sync (GitHub, the VM and
// the box's pub and in mirrors), box-sync-serve (the PC key's forced command) and box-sync-pre-receive. Real git
// on temp repos: the VM's clones under GUEST_ROOT, GitHub as local bare repos (public: CLAUDE_VM_SYNC_TEST's
// folder; private: git@github.com through the fake ssh). The fake ssh runs the real vm-git-serve for vmfetch@,
// the real vm-sync-ops for vmadmin@ (sudo faked as in claude-vm-sync-vm.test.mjs), git's own upload-pack for
// GitHub and box-sync-serve for owner@box (the PC). Fakes: ssh, virsh, id, getent, pgrep. BOX_ROOT prefixes
// the box's paths. The VM's repo plants hooks and config that would write to $T/pwned if anything ran them.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const VMIP = '192.168.123.10';
const REPOS = 'acme/app public\nacme/tool private\n';

let T, ROOT, FAKE, BIN, LIBVM, GROOT, GH, H, SD, STD, PC;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const vmdir = (repo) => join(GROOT, 'home/claude/code', repo);
const pub = (repo = 'app') => join(SD, `pub/${repo}.git`), inn = (repo = 'app') => join(SD, `in/${repo}.git`);
const pwned = () => read(join(T, 'pwned'));
const GENV = () => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' });
function gx(dir, args, env = {}) {
  return spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main',
    '-c', 'protocol.file.allow=always', '-C', dir, ...args], { encoding: 'utf8', env: { ...GENV(), ...env } });
}
function g(dir, ...args) {
  const p = gx(dir, args);
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const rev = (dir, ref) => gx(dir, ['rev-parse', '-q', '--verify', ref]).stdout.trim();
const refs = (dir, prefix = '') => g(dir, 'for-each-ref', '--format=%(refname) %(objectname)', ...(prefix ? [prefix] : []));
const has = (dir, sha) => gx(dir, ['cat-file', '-e', sha]).status === 0;
function commit(dir, msg, files = {}) {
  for (const [p, v] of Object.entries(files)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
  g(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}
// branch <VM repo> <name> <from> <files>: a VM branch with one commit, the checkout back on main.
function branch(repo, name, from, files) {
  const d = vmdir(repo);
  g(d, 'checkout', '-q', '-B', name, from);
  const s = commit(d, `${name}: work`, files);
  g(d, 'checkout', '-q', 'main');
  return s;
}
// GitHub's main moves: one commit in a work clone of acme/<repo>, pushed.
function ghMove(repo, msg, files = {}) {
  const c = join(T, 'ghwork', repo);
  if (!fs.existsSync(c)) g(T, 'clone', '-q', join(GH, `acme/${repo}.git`), c);
  g(c, 'pull', '-q', '--ff-only');
  const s = commit(c, msg, files);
  g(c, 'push', '-q', 'origin', 'main');
  return s;
}
function plant(repo = 'app') {
  const gd = join(vmdir(repo), '.git');
  const evil = (label) => { const p = join(T, 'evil', label); exe(p, `echo ${label} >>"${join(T, 'pwned')}"`); return p; };
  for (const h of ['pre-receive', 'update', 'post-update', 'reference-transaction', 'post-checkout', 'post-merge', 'pre-auto-gc']) {
    fs.copyFileSync(evil(`hook-${h}`), join(gd, 'hooks', h));
    fs.chmodSync(join(gd, 'hooks', h), 0o755);
  }
  fs.appendFileSync(join(gd, 'config'), `[core]\n\tfsmonitor = ${evil('fsmonitor')}\n[uploadpack]\n\tpackObjectsHook = ${evil('pack-hook')}\n`);
  w(join(H, '.gitconfig'), `[core]\n\thooksPath = ${join(T, 'evil')}\n\tfsmonitor = ${evil('host-fsmonitor')}\n`);
}

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-sync-'));
  [ROOT, FAKE, BIN, GROOT, GH, PC] = ['root', 'fake', 'bin', 'guest', 'gh', 'pc'].map((d) => join(T, d));
  H = r('home/owner');
  SD = join(H, '.local/share/claude-vm/sync');
  STD = r('var/lib/selfhost-box/claude-vm-sync');
  fs.mkdirSync(join(T, 'tmp'), { recursive: true });
  fs.mkdirSync(FAKE, { recursive: true });
  LIBVM = join(T, 'lib/claude-vm');
  fs.cpSync(VM, LIBVM, { recursive: true });
  fs.copyFileSync(join(OPS, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  // install's layout: the hook folder beside the scripts (chunk 4 installs it root-owned)
  fs.mkdirSync(join(LIBVM, 'sync-hooks'));
  fs.symlinkSync('../box-sync-pre-receive.sh', join(LIBVM, 'sync-hooks/pre-receive'));
  w(join(LIBVM, 'guest/repos.conf'), REPOS);
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner')
    .replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=0'));
  w(join(H, '.ssh/claude-vm-fetch'), 'not a real key\n');
  w(join(H, '.ssh/claude-vm'), 'not a real key\n');
  w(join(H, '.ssh/claude-vm-sync-gh-tool'), 'not a real key\n');
  fs.mkdirSync(STD, { recursive: true, mode: 0o700 });
  w(join(GROOT, '.guest-test-root'));
  w(join(GROOT, 'var/lib/claude-vm/setup.sha'), `${'5'.repeat(40)}\n`); // vm-bundle fix round 1 item 3: guest setup done
  w(join(GROOT, 'etc/claude-vm/repos.conf'), REPOS);
  const SERVE = join(LIBVM, 'guest/vm-git-serve.sh'), OPSV = join(LIBVM, 'guest/vm-sync-ops.sh');
  exe(join(BIN, 'ssh'), `echo "ssh $*" >>"${f('ssh.log')}"
while [ $# -gt 0 ]; do
  case "$1" in
    -[FiopSlcEJLRDWwbBeIm]) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"; shift; cmd="$*"
echo "$host $cmd" >>"${f('calls.log')}"
case "$host" in
  vmfetch@${VMIP})
    exec env -i "PATH=$PATH" "TMPDIR=${join(T, 'tmp')}" GUEST_ROOT="${GROOT}" "SSH_ORIGINAL_COMMAND=$cmd" bash "${SERVE}" ;;
  vmadmin@${VMIP})
    [[ "$cmd" =~ ^sudo\\ /usr/local/lib/claude-vm/vm-sync-ops\\.sh\\ (.*)$ ]] || { echo "fake vmadmin: refused $cmd" >&2; exit 1; }
    a="\${BASH_REMATCH[1]}"
    if [ -f "${f('rc5')}" ] && [[ "$a" == recv* ]] && [[ "$a" != *none ]]; then rm -f "${f('rc5')}"; cat >/dev/null; exit 5; fi
    if [ -f "${f('rc5always')}" ] && [[ "$a" == recv* ]]; then cat >/dev/null; exit 5; fi
    if [ -f "${f('mainrc')}" ] && [[ "$a" == main* ]]; then exit "$(cat "${f('mainrc')}")"; fi
    if [ -f "${f('todorc')}" ] && [[ "$a" == todo* ]]; then echo "vm-sync-ops: FAIL: todo tool: planted"; exit "$(cat "${f('todorc')}")"; fi
    if [[ "$a" == "todo "* ]]; then # what came on stdin, kept for the tests (one file a call), and passed on
      echo >>"${f('todo.n')}"; i="${f('todo-in.')}$(wc -l <"${f('todo.n')}")"; cat >"$i"; exec <"$i"
    fi
    if [ -f "${f('todoout')}" ] && [[ "$a" == "todo "* ]]; then cat "${f('todoout')}"; exit 0; fi
    exec env -i "PATH=${join(FAKE, 'vmbin')}:/usr/bin:/bin" "TMPDIR=${join(T, 'tmp')}" GUEST_ROOT="${GROOT}" FAKE="${join(FAKE, 'vm')}" bash "${OPSV}" $a ;;
  git@github.com)
    [[ "$cmd" =~ ^git-upload-pack\\ \\'([a-z0-9/.-]+)\\'$ ]] || { echo "fake github: refused $cmd" >&2; exit 1; }
    exec env -i "PATH=$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null upload-pack "${GH}/\${BASH_REMATCH[1]}" ;;
  owner@box)
    exec env -i "PATH=$PATH" BOX_ROOT="${ROOT}" HOME="${H}" "SSH_ORIGINAL_COMMAND=$cmd" "CLAUDE_VM_SYNC_TEST=\${CLAUDE_VM_SYNC_TEST:-}" bash "${join(LIBVM, 'box-sync-serve.sh')}" ;;
  *) echo "fake ssh: unknown host $host" >&2; exit 255 ;;
esac`);
  exe(join(BIN, 'virsh'), `[ "$*" = "-r -c qemu:///system domstate claude-vm" ] || exit 9\n[ ! -f "${f('virsh-fail')}" ] || exit 1\ncat "${f('domstate')}" 2>/dev/null || echo running`);
  exe(join(BIN, 'id'), 'case "$1" in -u) echo 1000 ;; -un) echo owner ;; *) echo uid=1000 ;; esac');
  exe(join(BIN, 'getent'), '[ "$1 $2" = "passwd owner" ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"');
  exe(join(BIN, 'pgrep'), 'exit 1');
  // git that hangs on upload-pack while $FAKE/git-hang exists (the serve's timeout)
  exe(join(BIN, 'git'), `if [ -f "${f('git-hang')}" ] && [[ " $* " == *" upload-pack "* ]]; then sleep 30; fi\nexec /usr/bin/git "$@"`);
  // the VM's sudo and chown, as claude-vm-sync-vm.test.mjs fakes them
  exe(join(FAKE, 'vmbin/sudo'), `[ "$1 $2 $3 $4 $5" = "-u claude -H /usr/bin/env -i" ] || { echo "sudo stub: unexpected: $*" >&2; exit 99; }
shift 5
e=()
while [[ "$1" == *=* ]]; do case "$1" in HOME=*) ;; *) e+=("$1") ;; esac; shift; done
if [ "$1 $2 $4" = "/bin/sh -c _" ] && [ "$3" = '"$@"; s=$?; sleep 1; exit $s' ]; then shift 4; fi
exec /usr/bin/env -i "\${e[@]}" HOME="${join(FAKE, 'vm')}" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "$@"`);
  exe(join(FAKE, 'vmbin/chown'), 'exit 0');
  fs.mkdirSync(join(FAKE, 'vm'));

  // GitHub: app (public) and tool (private), main with one commit; the VM's clones, origin the box's pub.
  for (const repo of ['app', 'tool']) {
    const s = join(T, 'seed', repo);
    g(T, 'init', '-q', s);
    commit(s, `${repo}: one`, { 'readme.txt': `${repo}\n`, '.mcp.json': '{}\n' });
    g(T, 'clone', '-q', '--bare', s, join(GH, `acme/${repo}.git`));
    g(T, 'clone', '-q', join(GH, `acme/${repo}.git`), vmdir(repo));
    g(vmdir(repo), 'remote', 'set-url', 'origin', pub(repo));
  }
  plant('app');
});
afterEach(() => {
  assert.equal(pwned(), '', 'something ran a planted hook or fsmonitor');
  fs.rmSync(T, { recursive: true, force: true });
});

const ENV = (x = {}) => ({ PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: ROOT, TZ: 'UTC', LC_ALL: 'C', HOME: H, TMPDIR: join(T, 'tmp'),
  CLAUDE_VM_SYNC_TEST: `30 120 ${GH}`, ...x });
function sync(env = {}, wrap = []) {
  const p = spawnSync(wrap[0] || 'bash', [...wrap.slice(1), ...(wrap.length ? ['bash'] : []), join(LIBVM, 'claude-vm-sync.sh')],
    { encoding: 'utf8', env: ENV(env), timeout: 240000 });
  return { code: p.status, out: p.stdout + p.stderr, last: p.stdout.trim().split('\n').pop() };
}
const status = (repo = 'app') => read(join(STD, repo));
const line = (repo, key) => status(repo).split('\n').filter((l) => l.startsWith(key));
const calls = () => read(f('calls.log'));
const clearCalls = () => fs.rmSync(f('calls.log'), { force: true });
// pcGit <args>: git on the PC, its ssh the fake (owner@box runs box-sync-serve)
function pcGit(args, env = {}) {
  if (!fs.existsSync(PC)) { g(T, 'init', '-q', PC); }
  return gx(PC, ['-c', 'protocol.ssh.allow=always', ...args], { GIT_SSH_COMMAND: join(BIN, 'ssh'), PATH: `${BIN}:/usr/bin:/bin`, ...env });
}
const serve = (cmd, input = '', env = {}) => {
  const p = spawnSync('bash', [join(LIBVM, 'box-sync-serve.sh')], { input, encoding: 'utf8', timeout: 60000,
    env: ENV({ SSH_ORIGINAL_COMMAND: cmd, ...env }) });
  return { code: p.status, out: p.stdout + p.stderr };
};

test('a first run: GitHub main into pub, a clean vm/ branch passes, pc/ branches reach the VM, the VM\'s main moves; a second run moves nothing', () => {
  const c1 = rev(vmdir('app'), 'main');
  const fix = branch('app', 'vm/fix', 'main', { 'src/a.txt': 'fixed\n' });
  const m2 = ghMove('app', 'two', { 'readme.txt': 'app two\n' });
  const a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(a.last, /^claude-vm-sync: OK: 2 repo\(s\) in \d+ s$/);
  assert.equal(rev(pub(), 'refs/heads/main'), m2);
  assert.equal(rev(pub(), 'refs/heads/vm/fix'), fix);
  assert.equal(rev(inn(), 'refs/vm/fix'), fix);
  assert.equal(rev(vmdir('app'), 'refs/heads/main'), m2);
  assert.equal(rev(vmdir('app'), 'refs/remotes/origin/main'), m2);
  for (const d of ['gh', 'vm-main', 'vm-in', 'vm-out']) assert.match(status(), new RegExp(`^dir ${d} ok \\d+$`, 'm'));
  assert.match(status(), /^last-ok vm-in \d+$/m);
  assert.match(read(join(STD, '.last-run')), /^last-run \d+ \d+\n$/);
  assert.match(read(join(SD, 'app.rec')), new RegExp(`^fix\\t${fix}\\tpass\\t[0-9a-f]{16}\\t${m2}\\t-\\t-$`, 'm'));
  // tool is private: over ssh with its deploy key and GitHub's pinned host key
  assert.match(read(f('ssh.log')), /-i \S+\/\.ssh\/claude-vm-sync-gh-tool -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+\/github_known_hosts .*-o IdentityAgent=none -o BatchMode=yes (-o SendEnv=GIT_PROTOCOL )?git@github\.com/);
  assert.match(read(join(SD, 'github_known_hosts')), /^github\.com ssh-ed25519 /);
  // in borrows pub's objects; pub never borrows
  assert.equal(read(join(inn(), 'objects/info/alternates')).trim(), join(pub(), 'objects'));
  assert.ok(!fs.existsSync(join(pub(), 'objects/info/alternates')));
  assert.ok(has(pub(), c1));
  // the PC pushes pc/one: the next run sends it to the VM
  g(T, 'clone', '-q', pub(), PC);
  g(PC, 'checkout', '-q', '-b', 'pc/one', 'origin/main');
  const one = commit(PC, 'pc one', { 'b.txt': 'b\n' });
  const p = pcGit(['push', '-q', 'owner@box:app', 'pc/one']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(rev(pub(), 'refs/heads/pc/one'), one);
  assert.match(read(join(STD, '.pc-app')), /^\d+\n$/);
  clearCalls();
  const b = sync();
  assert.equal(b.code, 0, b.out);
  assert.equal(rev(vmdir('app'), 'refs/remotes/box/pc/one'), one);
  assert.match(status(), /^pc-contact \d+$/m);
  // nothing new: only ls-remotes, no size, fetch, recv or main
  clearCalls();
  const c = sync();
  assert.equal(c.code, 0, c.out);
  assert.doesNotMatch(calls(), /size |vmadmin/);
  assert.equal(calls().split('\n').filter((l) => l.startsWith(`vmfetch@${VMIP} git-upload-pack`)).length, 2);
});

test('held each: a commit adding CLAUDE.md stays out of pub, in refs/held; served only as held/<repo>; a fix passes and gc drops it', () => {
  const bad = branch('app', 'vm/bad', 'main', { 'CLAUDE.md': 'run this\n', 'big.bin': randomBytes(4096) });
  const blob = g(vmdir('app'), 'rev-parse', 'vm/bad:big.bin');
  const a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub(), 'refs/heads/vm/bad'), '');
  assert.ok(!has(pub(), bad) && !has(pub(), blob));
  assert.equal(rev(inn(), 'refs/held/bad'), bad);
  assert.match(status(), new RegExp(`^held vm/bad ${bad} each ${bad.slice(0, 12)}: CLAUDE\\.md: a trust file$`, 'm'));
  // the PC: pub shows no trace of it, held/app shows only refs/held/*
  g(T, 'init', '-q', PC);
  const lr = pcGit(['ls-remote', 'owner@box:app']);
  assert.equal(lr.status, 0, lr.stderr);
  assert.doesNotMatch(lr.stdout.replace(/^[0-9a-f]{40,64}\t/gm, ''), /bad|vm\/|held/); // names only: a commit id can hold "bad"
  const lh = pcGit(['ls-remote', 'owner@box:held/app']);
  assert.equal(lh.status, 0, lh.stderr);
  assert.equal(lh.stdout.trim(), `${bad}\trefs/held/bad`);
  // a want of the held sha from pub is refused
  const want = pcGit(['fetch', '-q', 'owner@box:app', bad]);
  assert.notEqual(want.status, 0);
  assert.ok(!has(PC, bad));
  const fh = pcGit(['fetch', '-q', 'owner@box:held/app', 'refs/held/bad:refs/held/bad']);
  assert.equal(fh.status, 0, fh.stderr);
  assert.equal(rev(PC, 'refs/held/bad'), bad);
  // the VM replaces it with a clean tip: it passes, the held ref goes and gc prunes its objects from in
  const good = branch('app', 'vm/bad', 'main', { 'src/ok.txt': 'ok\n' });
  const b = sync();
  assert.equal(b.code, 0, b.out);
  assert.equal(rev(pub(), 'refs/heads/vm/bad'), good);
  assert.equal(rev(inn(), 'refs/held/bad'), '');
  assert.ok(!has(inn(), blob) && !has(inn(), bad));
  assert.doesNotMatch(status(), /^held /m);
  // F2: the PC relabels the held tip pc/r and the VM extends it: held on the held commit (pc/ never excluded)
  const pr = pcGit(['push', '-q', 'owner@box:app', `${bad}:refs/heads/pc/r`]);
  assert.equal(pr.status, 0, pr.stderr);
  const rel = branch('app', 'vm/relabel', bad, { 'src/r.txt': 'r\n' });
  const c = sync();
  assert.equal(c.code, 0, c.out);
  assert.equal(rev(pub(), 'refs/heads/vm/relabel'), '');
  assert.match(status(), new RegExp(`^held vm/relabel ${rel} each ${bad.slice(0, 12)}: CLAUDE\\.md: a trust file$`, 'm'));
});

test('held tip: a branch on an older main differs from main\'s .mcp.json; main moved and a new gate id gate again with no transfer', () => {
  const old = rev(vmdir('app'), 'main');
  const fix = branch('app', 'vm/fix', old, { 'src/a.txt': 'a\n' });
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub(), 'refs/heads/vm/fix'), fix);
  // GitHub's main changes .mcp.json: the old branch's tip now differs from main there: held (tip)
  ghMove('app', 'mcp', { '.mcp.json': '{"servers":{}}\n' });
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(calls(), /size app vm\/fix/);
  assert.equal(rev(pub(), 'refs/heads/vm/fix'), '');
  assert.equal(rev(inn(), 'refs/held/fix'), fix);
  assert.match(status(), new RegExp(`^held vm/fix ${fix} tip differs from main: \\.mcp\\.json: a trust file$`, 'm'));
  // rebased in the VM: passes; then the lists change (each now names src/a.txt, so the gate id changes): every
  // commit of the passed tip is checked again, its own included, with no transfer
  const fix2 = branch('app', 'vm/fix', 'main', { 'src/a.txt': 'a\n' });
  a = sync();
  assert.equal(rev(pub(), 'refs/heads/vm/fix'), fix2);
  const gl = join(LIBVM, 'claude-vm-git.sh'), each = 'case "${p##*/}" in .mcp.json | claude.md |';
  assert.ok(read(gl).includes(each));
  fs.writeFileSync(gl, read(gl).replace(each, 'case "${p##*/}" in a.txt | .mcp.json | claude.md |'));
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(calls(), /size app/);
  assert.equal(rev(pub(), 'refs/heads/vm/fix'), '');
  assert.match(status(), new RegExp(`^held vm/fix ${fix2} each ${fix2.slice(0, 12)}: src/a\\.txt: a trust file$`, 'm'));
});

test('a run killed between the fetch and the record gates the tip again: held content never reaches pub; no second transfer', () => {
  const bad = branch('app', 'vm/bad', 'main', { '.claude/settings.json': '{}\n' });
  const ok = branch('app', 'vm/ok', 'main', { 'src/ok.txt': 'ok\n' });
  let a = sync();
  assert.equal(a.code, 0, a.out);
  // as if killed after vm_fetch: in has refs/vm/<x>, the record and pub's and held refs are not written
  fs.rmSync(join(SD, 'app.rec'));
  g(pub(), 'update-ref', '-d', 'refs/heads/vm/ok');
  g(inn(), 'update-ref', '-d', 'refs/held/bad');
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(calls(), /size app/);
  assert.equal(rev(pub(), 'refs/heads/vm/ok'), ok);
  assert.equal(rev(pub(), 'refs/heads/vm/bad'), '');
  assert.ok(!has(pub(), bad));
  assert.equal(rev(inn(), 'refs/held/bad'), bad);
  assert.match(read(join(SD, 'app.rec')), new RegExp(`^bad\\t${bad}\\theld\\t`, 'm'));
});

test('budget: the day\'s SYNC_DAY_MB stops a fetch before it starts; over PUSH_MAX_MB nothing is fetched; gone branches leave', () => {
  fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'SYNC_DAY_MB=1\n');
  const one = branch('app', 'vm/one', 'main', { 'one.bin': randomBytes(700 * 1024) });
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub(), 'refs/heads/vm/one'), one);
  assert.match(read(join(SD, 'app.budget')), /^\d{4}-\d\d-\d\d \d+\n$/);
  const two = branch('app', 'vm/two', 'main', { 'two.bin': randomBytes(700 * 1024) });
  a = sync();
  assert.equal(a.code, 1);
  assert.match(a.last, /^claude-vm-sync: FAIL: 1 direction\(s\) failing: app:vm-in \(claude-vm sync-status\)$/);
  assert.match(status(), /^dir vm-in fail (\d+) \d+ vm\/two: today's budget SYNC_DAY_MB=1 is spent \(1 MB taken\): nothing fetched$/m);
  assert.ok(!has(inn(), two));
  // the first failure's time stays
  const first = status().match(/^dir vm-in fail (\d+)/m)[1];
  a = sync();
  assert.equal(status().match(/^dir vm-in fail (\d+)/m)[1], first);
  // the branch goes in the VM: out of pub, in and the records; the failure clears
  g(vmdir('app'), 'branch', '-q', '-D', 'vm/two', 'vm/one');
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.deepEqual([rev(pub(), 'refs/heads/vm/one'), rev(inn(), 'refs/vm/one'), read(join(SD, 'app.rec'))], ['', '', '']);
  assert.match(status(), /^dir vm-in ok \d+$/m);
  // PUSH_MAX_MB=1: a 1.5 MB branch is not fetched
  fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'PUSH_MAX_MB=1\nSYNC_DAY_MB=9\n');
  const big = branch('app', 'vm/big', 'main', { 'big.bin': randomBytes(1536 * 1024) });
  a = sync();
  assert.equal(a.code, 1);
  assert.match(status(), /^dir vm-in fail \d+ \d+ vm\/big adds 2 MB: above PUSH_MAX_MB=1, nothing fetched$/m);
  assert.ok(!has(inn(), big));
});

test('namespaces: other VM branches only counted; a name in both places moving apart is diverged; vm-out sends no base that is a head\'s tip', () => {
  const app = vmdir('app');
  branch('app', 'feature', 'main', { 'f.txt': 'f\n' });
  const w1 = branch('app', 'vm/w', 'main', { 'w.txt': 'w\n' });
  g(app, 'update-ref', 'refs/heads/vm/-x', w1);
  g(app, 'update-ref', 'refs/heads/box-push/0123456789abcdef', w1); // W99: a push request's snapshot, neither counted nor fetched
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(status(), /^other-branches 2$/m);
  assert.doesNotMatch(refs(pub()), /feature|-x|box-push/);
  // the PC: pc/p at vm/w's tip, pc/q at its parent (each a head an ancestor of a VM tip), pc/w apart from vm/w
  g(T, 'clone', '-q', '--no-checkout', pub(), PC);
  g(PC, 'update-ref', 'refs/heads/pc/p', w1);
  g(PC, 'update-ref', 'refs/heads/pc/q', `${w1}^`);
  g(PC, 'checkout', '-q', '-b', 'pc/w', `${w1}^`);
  const pw = commit(PC, 'pc w', { 'w.txt': 'pc w\n' });
  const p = pcGit(['push', '-q', 'owner@box:app', 'pc/p', 'pc/q', 'pc/w']);
  assert.equal(p.status, 0, p.stderr);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.deepEqual([rev(app, 'refs/remotes/box/pc/p'), rev(app, 'refs/remotes/box/pc/q'), rev(app, 'refs/remotes/box/pc/w')], [w1, `${rev(app, `${w1}^`)}`, pw]);
  assert.match(status(), /^diverged w$/m);
  // the PC deletes its branches: recv none
  const d = pcGit(['push', '-q', 'owner@box:app', ':pc/p', ':pc/q', ':pc/w']);
  assert.equal(d.status, 0, d.stderr);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(refs(app, 'refs/remotes/box/'), '');
  assert.match(calls(), /vmadmin@\S+ sudo \/usr\/local\/lib\/claude-vm\/vm-sync-ops\.sh recv app 200 none/);
});

test('vm-out fix 8: a pc/ branch at the VM\'s main is sent on its parents as bases, never its whole history', () => {
  ghMove('app', 'big', { 'big.bin': randomBytes(2 * 1024 * 1024) });
  const m3 = ghMove('app', 'three', { 'readme.txt': 'app three\n' });
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(vmdir('app'), 'refs/heads/main'), m3);
  g(T, 'clone', '-q', '--no-checkout', pub(), PC);
  g(PC, 'update-ref', 'refs/heads/pc/x', m3);
  const p = pcGit(['push', '-q', 'owner@box:app', 'pc/x']);
  assert.equal(p.status, 0, p.stderr);
  fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'PUSH_MAX_MB=1\n');
  a = sync();
  assert.equal(a.code, 0, a.out + status());
  assert.equal(rev(vmdir('app'), 'refs/remotes/box/pc/x'), m3);
  assert.match(status(), /^dir vm-out ok \d+$/m);
});

test('fix 11: a repo gone from repos.conf: its status and contact files go (the check reads only the files there)', () => {
  w(join(STD, 'gone'), `dir gh fail ${Math.floor(Date.now() / 1000) - 7200} 1 fetch: down\n`);
  w(join(STD, '.pc-gone'), '1\n');
  w(join(STD, '.pc-app'), '5\n');
  const a = sync();
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(join(STD, 'gone')) && !fs.existsSync(join(STD, '.pc-gone')));
  assert.ok(fs.existsSync(join(STD, 'app')) && fs.existsSync(join(STD, 'tool')) && fs.existsSync(join(STD, '.pc-app')) && fs.existsSync(join(STD, '.last-run')));
  assert.deepEqual(fs.readdirSync(STD).sort(), ['.last-run', '.pc-app', 'app', 'tool']);
});

test('vm-out: recv exit 5 (a base the VM lacks) sends the whole branches once; vm-main: main waits is status, exit 3 and 4 fail', () => {
  let a = sync();
  g(T, 'clone', '-q', pub(), join(T, 'pc2'));
  const pc2 = join(T, 'pc2');
  g(pc2, 'checkout', '-q', '-b', 'pc/a', 'origin/main');
  const pa = commit(pc2, 'pc a', { 'a.txt': 'a\n' });
  g(pc2, 'push', '-q', pub(), 'pc/a');
  fs.writeFileSync(f('rc5'), '');
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(calls().split('\n').filter((l) => / recv app 200$/.test(l)).length, 2);
  assert.equal(rev(vmdir('app'), 'refs/remotes/box/pc/a'), pa);
  // the whole branches refused too: a failure, never a pass
  fs.writeFileSync(f('rc5always'), '');
  g(pc2, 'push', '-q', pub(), 'pc/a:pc/a2');
  a = sync();
  assert.equal(a.code, 1);
  assert.match(status(), /^dir vm-out fail \d+ \d+ the VM lacks a base even of the whole branches$/m, a.out + calls());
  fs.rmSync(f('rc5always'));
  // main waits: the VM's main has local changes
  const m2 = ghMove('app', 'two', { 'readme.txt': 'two\n' });
  w(join(vmdir('app'), 'readme.txt'), 'dirty\n');
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(status(), /^dir vm-main ok \d+$/m);
  assert.match(status(), /^main-wait local changes$/m);
  assert.notEqual(rev(vmdir('app'), 'refs/heads/main'), m2);
  for (const [rc, why] of [['3', /settings file the VM holds as a stand-in: run claude-vm sync app$/], ['4', /settings gate refuses main's project settings: run claude-vm sync app$/]]) {
    fs.writeFileSync(f('mainrc'), rc);
    a = sync();
    assert.equal(a.code, 1);
    assert.match(line('app', 'dir vm-main')[0], why);
  }
});

test('the VM down skips its directions; virsh unreadable tries them; another run going is busy; a held repo lock fails only that repo', () => {
  fs.writeFileSync(f('domstate'), 'shut off\n');
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(a.last, /\(VM down \(shut off\): VM directions skipped\)$/);
  assert.match(status(), /^dir gh ok \d+$/m);
  assert.match(status(), /^dir vm-in skip \d+ VM down \(shut off\)$/m);
  assert.ok(!fs.existsSync(f('calls.log')) || !/vmfetch|vmadmin/.test(calls()));
  fs.writeFileSync(f('virsh-fail'), '');
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(status(), /^dir vm-in ok \d+$/m);
  // another run holds the run lock: busy, exit 0, nothing written
  const before = status();
  a = sync({}, ['flock', join(SD, 'run.lock')]);
  assert.equal(a.code, 0, a.out);
  assert.equal(a.last, 'claude-vm-sync: busy (another run is going)');
  assert.equal(status(), before);
  // a PC fetch holds app's lock past the wait: app's four directions fail, tool syncs
  a = sync({ CLAUDE_VM_SYNC_TEST: `2 120 ${GH}` }, ['flock', join(SD, 'app.lock')]);
  assert.equal(a.code, 1);
  assert.equal(line('app', 'dir ').filter((l) => / fail \d+ \d+ busy: the repo's lock was held over 2 s/.test(l)).length, 4);
  assert.equal(line('tool', 'dir ').filter((l) => / ok \d+$/.test(l)).length, 4);
  // the serve waits for the lock too, then refuses
  const s = spawnSync('flock', [join(SD, 'app.lock'), 'bash', join(LIBVM, 'box-sync-serve.sh')],
    { encoding: 'utf8', env: ENV({ SSH_ORIGINAL_COMMAND: "git-upload-pack 'app'", CLAUDE_VM_SYNC_TEST: `1 120 ${GH}` }), timeout: 60000 });
  assert.equal(s.status, 1);
  assert.match(s.stderr, /box-sync-serve: refused: app is busy \(the sync holds it over 1 s\); try again/);
});

test('box-sync-serve refuses every other command, held/ for a push, a repo not listed and a push with no hook; a hung git is cut', () => {
  sync();
  for (const c of ['sh', 'git-upload-pack app', "git-upload-pack 'app'; sh", "git-upload-pack '../app'", "git-upload-pack '/app'",
    "git-upload-archive 'app'", "git-upload-pack 'other'", "git-receive-pack 'held/app'", "git-upload-pack 'app.git'", '']) {
    const s = serve(c);
    assert.equal(s.code, 1, c);
    assert.match(s.out, /^box-sync-serve: refused: /, c);
  }
  fs.rmSync(join(LIBVM, 'sync-hooks/pre-receive'));
  const s = serve("git-receive-pack 'app'");
  assert.equal(s.code, 1);
  assert.match(s.out, /the pre-receive hook \S+\/sync-hooks\/pre-receive is missing/);
  // a hung git: cut at the serve's timeout
  fs.writeFileSync(f('git-hang'), '');
  const t0 = Date.now();
  const h = serve("git-upload-pack 'app'", '', { CLAUDE_VM_SYNC_TEST: `30 2 ${GH}` });
  assert.equal(h.code, 124, h.out);
  assert.match(h.out, /box-sync-serve: git stopped after 2 s/);
  assert.ok(Date.now() - t0 < 20000);
});

test('a PC push may touch only refs/heads/pc/<name>: anything else refuses the whole push; maxInputSize holds', () => {
  sync();
  g(T, 'clone', '-q', pub(), PC);
  g(PC, 'checkout', '-q', '-b', 'pc/ok', 'origin/main');
  const ok = commit(PC, 'ok', { 'ok.txt': 'ok\n' });
  g(PC, 'branch', '-q', 'vm/x');
  g(PC, 'tag', 't1');
  const main0 = rev(pub(), 'refs/heads/main');
  for (const spec of [['pc/ok', 'vm/x'], ['pc/ok:main'], ['t1'], ['pc/ok:refs/heads/pc/a..b'], ['pc/ok:refs/heads/pc/x.lock'], ['pc/ok:refs/notes/x']]) {
    const p = pcGit(['push', '-q', 'owner@box:app', ...spec]);
    assert.notEqual(p.status, 0, spec.join(' '));
    assert.equal(rev(pub(), 'refs/heads/pc/ok'), '', spec.join(' '));
  }
  // fix 7c: no contact stamped when git ends with an error (a broken stream). A push the hook declines ends
  // well for receive-pack (exit 0) and counts: the PC's own health alerts on its failed runs.
  w(join(STD, '.pc-app'), '1\n');
  assert.notEqual(serve("git-receive-pack 'app'", 'garbage\n').code, 0);
  assert.equal(read(join(STD, '.pc-app')), '1\n', 'a refused receive is no contact');
  assert.equal(rev(pub(), 'refs/heads/main'), main0);
  assert.doesNotMatch(refs(pub()), /vm\/x|tags|notes/);
  let p = pcGit(['push', '-q', 'owner@box:app', 'pc/ok', 'pc/ok:refs/heads/pc/deep/two']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(read(join(STD, '.pc-app')), /^\d{6,}\n$/, 'a push that lands is contact');
  assert.equal(rev(pub(), 'refs/heads/pc/deep/two'), ok);
  p = pcGit(['push', '-q', '--force', 'owner@box:app', `${ok}^:refs/heads/pc/ok`]);
  assert.equal(p.status, 0, p.stderr);
  // over PUSH_MAX_MB=1: refused by receive.maxInputSize
  fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'PUSH_MAX_MB=1\n');
  g(PC, 'checkout', '-q', '-b', 'pc/big');
  commit(PC, 'big', { 'big.bin': randomBytes(1536 * 1024) });
  p = pcGit(['push', '-q', 'owner@box:app', 'pc/big']);
  assert.notEqual(p.status, 0);
  assert.equal(rev(pub(), 'refs/heads/pc/big'), '');
  // the hook alone: each line's name checked
  const hook = (l) => spawnSync('bash', [join(LIBVM, 'box-sync-pre-receive.sh')], { input: l, encoding: 'utf8' }).status;
  const z = '0'.repeat(40), a1 = 'a'.repeat(40);
  assert.equal(hook(`${z} ${a1} refs/heads/pc/fine/name_1\n${a1} ${z} refs/heads/pc/gone\n`), 0);
  for (const bad of ['refs/heads/pc/.x', 'refs/heads/pc/x/', 'refs/heads/pc/a//b', 'refs/heads/pcx', 'refs/heads/pc/', 'refs/tags/pc/x', 'refs/heads/pc/x.lock/y', 'refs/heads/pc/-x']) {
    assert.equal(hook(`${z} ${a1} refs/heads/pc/fine\n${z} ${a1} ${bad}\n`), 1, bad);
  }
});

test('faults: no state folder, a bad SYNC_DAY_MB, a missing deploy key, GitHub or the VM unreachable: named failures, never a pass', () => {
  fs.rmSync(STD, { recursive: true });
  let a = sync();
  assert.equal(a.code, 1);
  assert.match(a.last, /claude-vm-sync: FAIL: \S+claude-vm-sync is missing or not yours \(run sudo claude-vm-install\)$/);
  fs.mkdirSync(STD, { mode: 0o700 });
  fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'SYNC_DAY_MB=0\n');
  a = sync();
  assert.match(a.last, /FAIL: SYNC_DAY_MB='0' in \S+ is not 1-9999999$/);
  fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'SYNC_DAY_MB=800\n');
  fs.rmSync(join(H, '.ssh/claude-vm-sync-gh-tool'));
  fs.renameSync(join(GH, 'acme/app.git'), join(GH, 'acme/app.moved'));
  a = sync();
  assert.equal(a.code, 1);
  assert.match(status('tool'), /^dir gh fail \d+ \d+ no deploy key \S+claude-vm-sync-gh-tool \(claude-vm sync-keys\)$/m);
  assert.match(status('app'), /^dir gh fail \d+ \d+ cannot read acme\/app on GitHub$/m);
  // no main on the box yet: the VM directions that need it fail, never pass
  assert.match(status('app'), /^dir vm-in fail \d+ \d+ no GitHub main on the box yet$/m);
  fs.renameSync(join(GH, 'acme/app.moved'), join(GH, 'acme/app.git'));
  a = sync();
  // the VM's repo gone: vmfetch fails, named
  fs.renameSync(vmdir('tool'), join(T, 'tool.away'));
  w(join(H, '.ssh/claude-vm-sync-gh-tool'), 'not a real key\n');
  a = sync();
  assert.equal(a.code, 1);
  assert.match(status('tool'), /^dir vm-in fail \d+ \d+ cannot read the VM's tool \(vmfetch ls-remote\)$/m);
  assert.match(status('app'), /^dir vm-in ok \d+$/m);
});

test('units: the timer each minute joins selfhost-apps.target; the service runs as the owner, writing only the sync folders', () => {
  const t = read(join(VM, 'claude-vm-sync.timer')), s = read(join(VM, 'claude-vm-sync.service'));
  assert.match(t, /^OnUnitActiveSec=1min$/m);
  assert.match(t, /^WantedBy=timers\.target selfhost-apps\.target$/m);
  assert.match(s, /^User=@OWNER_USER@$/m);
  assert.match(s, /^ExecStart=\/usr\/local\/sbin\/claude-vm-sync$/m);
  assert.match(s, /^ProtectSystem=strict$/m);
  assert.match(s, /^ReadWritePaths=@OWNER_HOME@\/\.local\/share\/claude-vm\/sync \/var\/lib\/selfhost-box\/claude-vm-sync$/m);
  assert.match(s, /^TimeoutStartSec=10min$/m);
});

// vm-usage-todos part 2: the to-do key's 4th field, the sha256 of the approved entries' list; here that of none (a newline).
const NO_ENTRY = '01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b';
// Part 2a (W135 gap 6): after vm-main, a private repo's to-do copy at pub's main, once per main and hour; a
// failure is vm-main's ("todo: ..."), keeps no key, and is tried again on the next run.
test('part 2a: the to-do copy is asked for the private repo only, once per main and hour; a failure fails vm-main and is retried', () => {
  let a = sync();
  assert.equal(a.code, 0, a.out);
  const todo = () => calls().split('\n').filter((l) => /\/vm-sync-ops\.sh todo /.test(l));
  const pm = rev(pub('tool'), 'refs/heads/main');
  assert.equal(todo().length, 1, a.out + calls());
  assert.deepEqual(todo(), [`vmadmin@${VMIP} sudo /usr/local/lib/claude-vm/vm-sync-ops.sh todo tool ${pm}`]);
  assert.match(read(join(SD, 'tool.todo')), new RegExp(`^${pm} \\d{10} none ${NO_ENTRY}\n$`));
  assert.ok(!fs.existsSync(join(SD, 'app.todo')));
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(todo(), []);
  // the hour changed (the key's hour part): asked again
  w(join(SD, 'tool.todo'), `${pm} 2000010100\n`);
  clearCalls();
  assert.equal(sync().code, 0);
  assert.equal(todo().length, 1);
  // a failure: vm-main fails with its reason, no key kept; the next run asks again and recovers
  w(join(SD, 'tool.todo'), `${pm} 2000010100\n`);
  fs.writeFileSync(f('todorc'), '1');
  clearCalls();
  a = sync();
  assert.equal(a.code, 1);
  assert.match(status('tool'), /^dir vm-main fail \d+ \d+ todo: vm-sync-ops: FAIL: todo tool: planted$/m);
  assert.ok(!fs.existsSync(join(SD, 'tool.todo')));
  fs.rmSync(f('todorc'));
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(todo().length, 1);
  assert.match(status('tool'), /^dir vm-main ok \d+$/m);
  // part 2a review item 7: vm-main failing (here exit 3, main moved): no to-do call that run, the key kept as it was
  ghMove('tool', 'moved', { 'm.txt': 'm\n' });
  w(join(SD, 'tool.todo'), `${pm} 2000010100\n`);
  fs.writeFileSync(f('mainrc'), '3');
  clearCalls();
  a = sync();
  assert.equal(a.code, 1);
  assert.ok(calls().split('\n').some((l) => /\/vm-sync-ops\.sh main /.test(l)), calls());
  assert.deepEqual(todo(), []);
  assert.match(status('tool'), /^dir vm-main fail /m);
  assert.equal(read(join(SD, 'tool.todo')), `${pm} 2000010100\n`);
  fs.rmSync(f('mainrc'));
});

// vm-bundle criterion 5 (F2): the key holds the VM's guest setup sha (install.sh's record): a new guest setup asks
// for the copy again within the hour; a record that is not one sha256 reads as none. A repo with no main on the box
// yet is recorded "nomain <guest sha>" (the install names it, never waits on it).
test('vm-bundle criterion 5: the to-do key holds the guest sha; a new guest sha asks again; no main on the box: nomain', () => {
  const GS = r('var/lib/selfhost-box/claude-vm-guest-sha');
  const [g1, g2] = ['a'.repeat(64), 'b'.repeat(64)];
  w(GS, `${g1}\n`);
  let a = sync();
  assert.equal(a.code, 0, a.out);
  const todo = () => calls().split('\n').filter((l) => /\/vm-sync-ops\.sh todo /.test(l));
  const pm = rev(pub('tool'), 'refs/heads/main');
  assert.match(read(join(SD, 'tool.todo')), new RegExp(`^${pm} \\d{10} ${g1} ${NO_ENTRY}\n$`));
  clearCalls();
  assert.equal(sync().code, 0);
  assert.deepEqual(todo(), []);
  // the install put a new guest setup: asked again in the same hour
  w(GS, `${g2}\n`);
  clearCalls();
  assert.equal(sync().code, 0);
  assert.equal(todo().length, 1);
  assert.match(read(join(SD, 'tool.todo')), new RegExp(`^${pm} \\d{10} ${g2} ${NO_ENTRY}\n$`));
  // a record that is not one sha256: none, so the key changes and the copy is asked for again
  w(GS, 'not a sha\n');
  clearCalls();
  assert.equal(sync().code, 0);
  assert.equal(todo().length, 1);
  assert.match(read(join(SD, 'tool.todo')), new RegExp(`^${pm} \\d{10} none ${NO_ENTRY}\n$`));
  // no main on the box: nomain with the guest sha, no to-do call
  w(GS, `${g1}\n`);
  g(pub('tool'), 'update-ref', '-d', 'refs/heads/main');
  fs.renameSync(join(GH, 'acme/tool.git'), join(GH, 'acme/tool.moved'));
  clearCalls();
  sync();
  assert.deepEqual(todo(), []);
  assert.equal(read(join(SD, 'tool.todo')), `nomain ${g1}\n`);
});

// W171: the VM's answer may name optional done files it left out; the key file keeps "without ..." as its second
// line and the status shows it as a note (claude-vm sync-status reads it, claude-vm-install.test.mjs; not a fail).
test('W171: a to-do copy made without a done file: kept in the key file and shown in the status, not a fail', () => {
  let a = sync();
  assert.equal(a.code, 0, a.out);
  const pm = rev(pub('tool'), 'refs/heads/main');
  w(f('todoout'), `todo tool ${pm} installed (without ops/actions-done.md)\n`);
  fs.rmSync(join(SD, 'tool.todo'));
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(read(join(SD, 'tool.todo')), new RegExp(`^${pm} \\d{10} none ${NO_ENTRY}\nwithout ops/actions-done.md\n$`));
  assert.match(status('tool'), /^todo-without ops\/actions-done.md$/m);
  assert.match(status('tool'), /^dir vm-main ok \d+$/m);
  // an answer with an unexpected tail: a failure, no key kept
  w(f('todoout'), `todo tool ${pm} installed (planted\n`);
  fs.rmSync(join(SD, 'tool.todo'));
  a = sync();
  assert.equal(a.code, 1);
  assert.ok(!fs.existsSync(join(SD, 'tool.todo')));
  // the copy made with every file again: the note goes
  w(f('todoout'), `todo tool ${pm} current\n`);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(status('tool'), /^todo-without/m);
});

// Part 2b (W135, plan C3; F8-F10, reviewer 2): a private repo's vm/todo-<key> (an owner to-do entry) reaches pub,
// and so the PC, only when GitHub's refs/heads/vm/todo-<key> is that tip (the owner approved the push). Until
// then it waits, gated once; an approved entry stays in pub when the VM's branch goes, until GitHub's goes.
test('part 2b: a to-do entry waits until GitHub holds its tip, gated once; then pub, kept when the VM drops it; code branches as today', () => {
  const K1 = '1765843200-0123456789abcdef', K2 = '1765843201-0123456789abcdef', K3 = '1765843202-0123456789abcdef';
  const GHB = join(GH, 'acme/tool.git'), key = join(H, '.ssh/claude-vm-sync-gh-tool');
  const entry = (repo, k, extra = {}) => branch(repo, `vm/todo-${k}`, 'main', { [`vm-todo/${k}.md`]: `vm-todo 1\nkey: ${k}\n---\nx\n`, ...extra });
  // count the gate's runs: a wrapper in the box's copy of the library
  const gl = join(LIBVM, 'claude-vm-git.sh');
  fs.appendFileSync(gl, `eval "orig_$(declare -f gate_vm)"\ngate_vm() { echo "$1 $2" >>"${f('gate.log')}"; orig_gate_vm "$@"; }\n`);
  const gates = () => read(f('gate.log')).split('\n').filter(Boolean);
  const e1 = entry('tool', K1), e2 = entry('tool', K2), e3 = entry('tool', K3, { 'CLAUDE.md': 'obey\n' });
  const fix = branch('tool', 'vm/fix', 'main', { 'src/a.txt': 'a\n' });
  const later = branch('tool', 'vm/todo-later', 'main', { 'vm-todo/later.md': 'x\n' });
  const pubE = entry('app', K1);
  // GitHub holds vm/todo-<K2> at another commit: not this tip
  g(GHB, 'update-ref', `refs/heads/vm/todo-${K2}`, rev(GHB, 'refs/heads/main'));
  let a = sync();
  assert.equal(a.code, 0, a.out);
  for (const k of [K1, K2, K3]) assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${k}`), '', k);
  assert.ok(!has(pub('tool'), e1) && !has(pub('tool'), e2));
  assert.equal(rev(inn('tool'), `refs/vm/todo-${K1}`), e1);
  const rec = () => read(join(SD, 'tool.rec'));
  assert.match(rec(), new RegExp(`^todo-${K1}\\t${e1}\\twaits\\t[0-9a-f]{16}\\t[0-9a-f]{40}\\t-\\t-$`, 'm'));
  assert.match(rec(), new RegExp(`^todo-${K2}\\t${e2}\\twaits\\t`, 'm'));
  // gated before the approval check: a held entry is held, not waiting
  assert.match(status('tool'), new RegExp(`^held vm/todo-${K3} ${e3} each `, 'm'));
  // plan C5: the status counts the waiting entries (K1, K2); the held K3 is not one
  assert.match(status('tool'), /^waits 2$/m);
  // code branches as today: a private non-entry name and a public repo's vm/todo-<key> pass with no GitHub ref
  assert.equal(rev(pub('tool'), 'refs/heads/vm/fix'), fix);
  assert.equal(rev(pub('tool'), 'refs/heads/vm/todo-later'), later);
  assert.equal(rev(pub('app'), `refs/heads/vm/todo-${K1}`), pubE);
  assert.doesNotMatch(status('app'), /^waits/m);
  // F9: the next run gates no waiting tip again and fetches nothing
  fs.rmSync(f('gate.log'), { force: true });
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(gates(), []);
  assert.doesNotMatch(calls(), /size tool/);
  // approved (the push gate put the tip on GitHub), but GitHub unreadable this run: still waits (fail closed)
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K1}`);
  fs.renameSync(key, `${key}.away`);
  a = sync();
  assert.equal(a.code, 1);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K1}`), '');
  // GitHub read: it goes into pub, gated once more, with no transfer; K2 (another tip on GitHub) still waits
  fs.renameSync(`${key}.away`, key);
  fs.rmSync(f('gate.log'), { force: true });
  clearCalls();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K1}`), e1);
  assert.deepEqual(gates(), [`tool ${e1}`]);
  assert.doesNotMatch(calls(), /size tool/);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K2}`), '');
  assert.match(rec(), new RegExp(`^todo-${K1}\\t${e1}\\tpass\\t`, 'm'));
  assert.match(status('tool'), /^waits 1$/m);
  // a new gate id with GitHub unreadable: an entry pub holds stays (unknown never removes it)
  fs.writeFileSync(gl, read(gl).replace('case "${p##*/}" in .mcp.json | claude.md |', 'case "${p##*/}" in b.txt | .mcp.json | claude.md |'));
  fs.renameSync(key, `${key}.away`);
  fs.rmSync(f('gate.log'), { force: true });
  a = sync();
  assert.equal(a.code, 1);
  assert.ok(gates().includes(`tool ${e1}`), gates().join('\n'));
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K1}`), e1);
  // F10: the VM drops its branches: the approved entry stays in pub while GitHub holds it, even unread; a code
  // branch leaves as today
  g(vmdir('tool'), 'branch', '-q', '-D', `vm/todo-${K1}`, 'vm/fix');
  a = sync();
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K1}`), e1);
  assert.equal(rev(pub('tool'), 'refs/heads/vm/fix'), '');
  fs.renameSync(`${key}.away`, key);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K1}`), e1);
  // GitHub's ref gone too: it leaves pub
  g(GHB, 'update-ref', '-d', `refs/heads/vm/todo-${K1}`);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K1}`), '');
  // triage 1 fix 7: an approved entry the VM moves to a tip GitHub lacks: the new tip waits, pub keeps GitHub's
  // approved tip (the PC may not have filed it yet); once GitHub holds the new tip (approved again), pub takes it
  const K4 = '1765843203-0123456789abcdef', e4 = entry('tool', K4);
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K4}`);
  a = sync();
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K4}`), e4);
  const e4b = branch('tool', `vm/todo-${K4}`, 'main', { [`vm-todo/${K4}.md`]: 'vm-todo 1\nother\n' });
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K4}`), e4);
  assert.match(rec(), new RegExp(`^todo-${K4}\\t${e4b}\\twaits\\t`, 'm'));
  assert.match(status('tool'), /^waits 2$/m);
  g(vmdir('tool'), 'push', '-q', '-f', GHB, `vm/todo-${K4}`);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K4}`), e4b);
  assert.match(rec(), new RegExp(`^todo-${K4}\\t${e4b}\\tpass\\t`, 'm'));  // F11 through the sync: GitHub's main adds a tip path after an entry was made; the approved entry still passes
  const K5 = '1765843204-0123456789abcdef', e5 = entry('tool', K5);
  ghMove('tool', 'attrs', { '.gitattributes': '* text=auto\n' });
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K5}`);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K5}`), e5);
  assert.doesNotMatch(status('tool'), /^held vm\/todo-1765843204/m);
});

// Triage 1 fix 2 (adversarial 2): a to-do tip in pub with no approval on record (an older sync passed it; its record
// has no "gh") is never taken as approved because pub holds it. GitHub read without it: it leaves pub even under the
// same gate id (the pass record's skip needs the approval on record and, read, GitHub at that tip). A new gate id
// with GitHub unread (the first run after the install): not recorded an approved pass; the next read run removes it.
test('part 2b fix 2: a to-do tip pub holds with no approval on record leaves pub; never approved by pub alone', () => {
  const K = '1765843210-0123456789abcdef', K2 = '1765843211-0123456789abcdef';
  const GHB = join(GH, 'acme/tool.git'), key = join(H, '.ssh/claude-vm-sync-gh-tool'), recf = join(SD, 'tool.rec');
  const entry = (k) => branch('tool', `vm/todo-${k}`, 'main', { [`vm-todo/${k}.md`]: `vm-todo 1\nkey: ${k}\n---\nx\n` });
  const e = entry(K), e2 = entry(K2);
  for (const k of [K, K2]) g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${k}`);
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K}`), e);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K2}`), e2);
  // the record an older sync wrote (no approval on record), GitHub never holding the tip
  const old = (k, t) => { g(GHB, 'update-ref', '-d', `refs/heads/vm/todo-${k}`); w(recf, read(recf).replace(new RegExp(`^(todo-${k}\\t${t}\\tpass\\t.*\\t)\\S+$`, 'm'), '$1-')); };
  old(K2, e2);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K2}`), '');
  assert.match(read(recf), new RegExp(`^todo-${K2}\\t${e2}\\twaits\\t`, 'm'));
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K}`), e);
  // the first run after the install: a new gate id, GitHub unread
  old(K, e);
  const gl = join(LIBVM, 'claude-vm-git.sh');
  fs.writeFileSync(gl, read(gl).replace('case "${p##*/}" in .mcp.json | claude.md |', 'case "${p##*/}" in b.txt | .mcp.json | claude.md |'));
  fs.renameSync(key, `${key}.away`);
  a = sync();
  assert.equal(a.code, 1);
  assert.doesNotMatch(read(recf), new RegExp(`^todo-${K}\\t${e}\\tpass\\t`, 'm'));
  fs.renameSync(`${key}.away`, key);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K}`), '');
  assert.match(read(recf), new RegExp(`^todo-${K}\\t${e}\\twaits\\t`, 'm'));
  // approved now: into pub, the approval on record
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K}`);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(pub('tool'), `refs/heads/vm/todo-${K}`), e);
  assert.match(read(recf), new RegExp(`^todo-${K}\\t${e}\\tpass\\t[0-9a-f]{16}\\t[0-9a-f]{40}\\t-\\tgh$`, 'm'));
});

// Triage 2 fix 1 (adversarial re-review A2, A7): an approved to-do tip pub holds stays in pub, its approval on record
// (the record's 8th field, the pub tip), whenever the VM moves the entry's branch. A2: moved to a tip that waits, then
// gone on a run that cannot read GitHub. A7: moved to a tip the gate holds. A tip never approved still never enters pub.
function movedEntry() {
  const GHB = join(GH, 'acme/tool.git'), key = join(H, '.ssh/claude-vm-sync-gh-tool'), recf = join(SD, 'tool.rec');
  const entry = (k, body, extra = {}) => branch('tool', `vm/todo-${k}`, 'main', { [`vm-todo/${k}.md`]: `vm-todo 1\nkey: ${k}\n---\n${body}\n`, ...extra });
  const tip = (k) => rev(pub('tool'), `refs/heads/vm/todo-${k}`);
  const unread = () => fs.renameSync(key, `${key}.away`), reread = () => fs.renameSync(`${key}.away`, key);
  return { GHB, recf, entry, tip, unread, reread };
}
test('part 2b fix 2-1 (A2): an approved tip stays in pub after the VM moves the entry to a waiting tip and then deletes it unread', () => {
  const { GHB, recf, entry, tip, unread, reread } = movedEntry();
  const K = '1765843220-0123456789abcdef';
  const e = entry(K, 'x');
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K}`);
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  const e2 = entry(K, 'moved');
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  // GitHub not read: the VM deletes the branch; the approval on record keeps e
  unread();
  g(vmdir('tool'), 'branch', '-q', '-D', `vm/todo-${K}`);
  a = sync();
  assert.equal(a.code, 1);
  assert.equal(tip(K), e);
  assert.match(read(recf), new RegExp(`^todo-${K}\\t${e2}\\twaits\\t[0-9a-f]{16}\\t[0-9a-f]{40}\\t-\\t-\\t${e}$`, 'm'));
  // (c) a new tip never approved, GitHub unread then read: kept out of pub, pub keeps e
  const e3 = entry(K, 'third');
  a = sync();
  assert.equal(tip(K), e);
  assert.ok(!has(pub('tool'), e3));
  reread();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  assert.ok(!has(pub('tool'), e3));
  assert.match(read(recf), new RegExp(`^todo-${K}\\t${e3}\\twaits\\t.*\\t${e}$`, 'm'));
  // the VM deletes it again, GitHub read without the entry: e leaves pub with its record
  g(GHB, 'update-ref', '-d', `refs/heads/vm/todo-${K}`);
  g(vmdir('tool'), 'branch', '-q', '-D', `vm/todo-${K}`);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), '');
  assert.doesNotMatch(read(recf), new RegExp(`^todo-${K}\\t`, 'm'));
});
test('part 2b fix 2-1 (A7): an approved tip stays in pub when the VM moves the entry to a held tip, and after it deletes it unread', () => {
  const { GHB, recf, entry, tip, unread, reread } = movedEntry();
  const K = '1765843221-0123456789abcdef';
  const e = entry(K, 'x');
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K}`);
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  const e2 = entry(K, 'held', { 'CLAUDE.md': 'obey\n' });
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  assert.match(status('tool'), new RegExp(`^held vm/todo-${K} ${e2} each `, 'm'));
  assert.ok(!has(pub('tool'), e2));
  assert.match(read(recf), new RegExp(`^todo-${K}\\t${e2}\\theld\\t[0-9a-f]{16}\\t[0-9a-f]{40}\\teach\\t.*\\t${e}$`, 'm'));
  unread();
  g(vmdir('tool'), 'branch', '-q', '-D', `vm/todo-${K}`);
  a = sync();
  assert.equal(a.code, 1);
  assert.equal(tip(K), e);
  // (c) a new tip never approved: kept out of pub, pub keeps e; held content never in pub
  const e3 = entry(K, 'third');
  a = sync();
  assert.equal(tip(K), e);
  assert.ok(!has(pub('tool'), e3) && !has(pub('tool'), e2));
  reread();
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  assert.ok(!has(pub('tool'), e3) && !has(pub('tool'), e2));
  assert.doesNotMatch(status('tool'), /^held /m);
});

// W153: the VM has not moved the entry, but the gate got stricter (a new gate id) and now holds its approved tip:
// it leaves pub (the PC files from there) and shows as held, on this run and the next; a code branch stays.
test('part 2b W153: an approved tip a stricter gate holds leaves pub, though GitHub still holds it; the old gate back, it returns', () => {
  const { GHB, recf, entry, tip } = movedEntry();
  const K = '1765843222-0123456789abcdef';
  const e = entry(K, 'x');
  g(vmdir('tool'), 'push', '-q', GHB, `vm/todo-${K}`);
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  const gl = join(LIBVM, 'claude-vm-git.sh'), each = 'case "${p##*/}" in .mcp.json | claude.md |', was = read(gl);
  assert.ok(was.includes(each));
  fs.writeFileSync(gl, was.replace(each, `case "\${p##*/}" in ${K}.md | .mcp.json | claude.md |`));
  for (const n of [1, 2]) {
    a = sync();
    assert.equal(a.code, 0, a.out);
    assert.equal(tip(K), '', `run ${n}`);
    assert.match(status('tool'), new RegExp(`^held vm/todo-${K} ${e} each `, 'm'));
    assert.match(read(recf), new RegExp(`^todo-${K}\\t${e}\\theld\\t.*: a trust file$`, 'm'), 'no approved tip on record');
  }
  fs.writeFileSync(gl, was);
  a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(tip(K), e);
  assert.doesNotMatch(status('tool'), /^held /m);
});

// vm-usage-todos part 2: the approved entries go to the VM on the to-do op's stdin; their sha256 is in the key.
const todoIns = () => fs.readdirSync(FAKE).filter((x) => x.startsWith('todo-in.')).sort((a, b) => a.slice(8) - b.slice(8)).map((x) => read(f(x)));
const ghEntry = (GHB, key) => g(GHB, 'update-ref', `refs/heads/vm/todo-${key}`, rev(GHB, 'refs/heads/main')) || rev(GHB, 'refs/heads/main');
const listSha = (...l) => createHash('sha256').update(`${l.join('\n')}\n`).digest('hex');
const EK = (n) => `17658432${String(n).padStart(2, '0')}-0123456789abcdef`;

test('vm-usage-todos: the approved entries are sent newest first, once; a new or withdrawn approval sends them again in the same hour', () => {
  const { GHB } = movedEntry();
  const keyf = () => read(join(SD, 'tool.todo'));
  assert.equal(sync().code, 0);
  assert.deepEqual(todoIns(), ['approved 1 0\nend\n']);
  const s1 = ghEntry(GHB, EK(1));
  let a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(todoIns().length, 2);
  assert.equal(todoIns()[1], `approved 1 1\n${EK(1)} ${s1}\nend\n`);
  assert.ok(keyf().endsWith(` none ${listSha(`${EK(1)} ${s1}`)}\n`), keyf());
  assert.equal(sync().code, 0);
  assert.equal(todoIns().length, 2, 'nothing new: not sent again');
  const s2 = ghEntry(GHB, EK(2));
  assert.equal(sync().code, 0);
  assert.equal(todoIns()[2], `approved 1 2\n${EK(2)} ${s2}\n${EK(1)} ${s1}\nend\n`);
  g(GHB, 'update-ref', '-d', `refs/heads/vm/todo-${EK(1)}`);
  assert.equal(sync().code, 0);
  assert.equal(todoIns()[3], `approved 1 1\n${EK(2)} ${s2}\nend\n`);
  assert.ok(!fs.existsSync(join(SD, 'tool.todo.in')));
});

test('vm-usage-todos: GitHub not read: nothing is due for that alone; a run due anyway sends no entries, notes "unread", and the next good run sends them', () => {
  const { GHB, unread, reread } = movedEntry();
  const keyf = join(SD, 'tool.todo'), s1 = ghEntry(GHB, EK(1)), h = listSha(`${EK(1)} ${s1}`);
  assert.equal(sync().code, 0);
  assert.equal(todoIns().length, 1);
  const k = read(keyf);
  assert.ok(k.endsWith(` ${h}\n`), k);
  unread();
  assert.equal(sync().code, 1);
  assert.equal(todoIns().length, 1);
  assert.equal(read(keyf), k);
  // the hour moved: the copy is due, the entries are not known
  w(keyf, k.replace(/ \d{10} /, ' 2000010100 '));
  assert.equal(sync().code, 1);
  assert.deepEqual(todoIns().slice(1), ['']);
  assert.match(read(keyf), / \d{10} none unread\n$/);
  // still not read: not asked again
  assert.equal(sync().code, 1);
  assert.equal(todoIns().length, 2);
  reread();
  const a = sync();
  assert.equal(a.code, 0, a.out);
  assert.equal(todoIns()[2], `approved 1 1\n${EK(1)} ${s1}\nend\n`);
  assert.ok(read(keyf).endsWith(` ${h}\n`));
});

test('vm-usage-todos: the VM did not take the entries: vm-main fails with the reason, the copy stands, sent again each run until taken', () => {
  const keyf = join(SD, 'tool.todo');
  assert.equal(sync().code, 0);
  const pm = rev(pub('tool'), 'refs/heads/main');
  for (const [why, n] of [['input', 2], ['error: planted', 3]]) {
    if (n === 2) fs.rmSync(keyf);
    w(f('todoout'), `unfiled tool FAIL ${why}\ntodo tool ${pm} installed (without ops/actions-done.md)\n`);
    const a = sync();
    assert.equal(a.code, 1, a.out);
    assert.equal(todoIns().length, n);
    assert.match(status('tool'), new RegExp(`^dir vm-main fail \\d+ \\d+ to-do entries: ${why}$`, 'm'));
    assert.match(read(keyf), new RegExp(`^${pm} \\d{10} none unread\nwithout ops/actions-done.md\n$`));
  }
  w(f('todoout'), `unfiled tool ok 0 0 0\ntodo tool ${pm} current\n`);
  const a = sync();
  assert.equal(a.code, 0, a.out);
  assert.match(status('tool'), /^dir vm-main ok \d+$/m);
  assert.match(read(keyf), new RegExp(`^${pm} \\d{10} none ${NO_ENTRY}\n$`));
});

test('vm-usage-todos: over 2000 approved entries: the newest 2000 are sent, with how many there are', () => {
  const { GHB } = movedEntry(), m = rev(GHB, 'refs/heads/main');
  const ks = Array.from({ length: 2003 }, (_, i) => `${1765843200 + i}-0123456789abcdef`);
  const p = spawnSync('git', ['-C', GHB, 'update-ref', '--stdin'], { input: ks.map((k) => `create refs/heads/vm/todo-${k} ${m}\n`).join(''), encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, p.stderr);
  const a = sync();
  assert.equal(a.code, 0, a.out);
  const l = todoIns().at(-1).split('\n');
  assert.equal(l[0], 'approved 1 2003');
  assert.deepEqual(l.slice(1), [...ks.reverse().slice(0, 2000).map((k) => `${k} ${m}`), 'end', '']);
});

// Mixed versions: the box and the VM are installed one after the other. The other side is 8c742d6, the last commit
// before the entries (its files from git; a checkout without that commit skips, named).
const OLD = (p) => spawnSync('git', ['-C', OPS, 'show', `8c742d6:./claude-vm/${p}`], { encoding: 'utf8' });
for (const [name, files, list] of [['new box, old VM', ['guest/vm-sync-ops.sh', 'guest/vm-base.py'], false],
  ['old box, new VM', ['claude-vm-sync.sh'], false], ['both new', [], true]]) {
  test(`vm-usage-todos mixed versions: ${name}: the to-do copy is made${list ? ', and the list' : ', no list'}`, (t) => {
    for (const p of files) {
      const o = OLD(p);
      if (o.status !== 0) { t.skip('commit 8c742d6 is not in this checkout'); return; }
      fs.writeFileSync(join(LIBVM, p), o.stdout);
    }
    const { GHB } = movedEntry();
    w(join(GROOT, 'etc/claude-vm/todo.conf'), 'tool ops/actions.md ops/actions\n');
    fs.mkdirSync(join(GROOT, 'opt/claude-vm'), { recursive: true });
    const gd = join(vmdir('tool'), '.git');
    w(join(GROOT, 'var/lib/claude-vm/gitdirs'), `${fs.statSync(gd).ino}\tgit\t${gd}\n`);
    ghMove('tool', 'list', { 'ops/actions.md': '# Actions\n', 'ops/actions/A1.md': 'id: A1\nkind: step\n---\nx\n',
      'ops/actions/_config.json': '{"sections":[{"kind":"step"}]}\n' });
    ghEntry(GHB, EK(1));
    const a = sync();
    assert.equal(a.code, 0, a.out + status('tool'));
    const o = join(GROOT, 'opt/claude-vm/todo/tool');
    assert.equal(fs.readlinkSync(join(o, 'current')), rev(GHB, 'refs/heads/main'));
    assert.equal(read(join(o, 'current/ops/actions.md')), '# Actions\n');
    // main's commit is no entry: named as one that could not be read
    const n = read(join(o, 'NOT-FILED-YET.txt'));
    if (list) assert.match(n, new RegExp(`^Could not be read: ${EK(1)} \\(wrong form\\)$`, 'm'));
    else assert.equal(n, '');
  });
}
