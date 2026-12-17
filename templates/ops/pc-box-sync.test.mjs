// Tests for the PC's side of the W111 sync (plan piece 5, chunk 5): pc-box-sync.sh (out, in, held, main, the
// pings) and pc-box-sync-install.sh (the conf, the files, the settings entries and their undo). Real git on temp
// repos. The box is its pub and in mirrors as local bare repos behind the real box-sync-serve and pre-receive
// hook, reached through a fake ssh (owner@box), never the network. Fakes: ssh, id, getent, date, curl,
// systemctl, and a pass-through bwrap (nested namespaces fail in the test sandbox; one test uses the real one
// where it runs). The PC's work repo plants hooks and config that would write to $T/pwned if anything ran them.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const PCSRC = join(VM, 'pc');
const HC = 'https://hc.example.com/ping/abc';

let T, ROOT, FAKE, BIN, LIBVM, H, SD, PCH, PCR, WORK;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const pub = (repo = 'app') => join(SD, `pub/${repo}.git`), inn = (repo = 'app') => join(SD, `in/${repo}.git`);
const pwned = () => read(join(T, 'pwned'));
const GENV = () => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.com', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.com' });
function gx(dir, args) {
  return spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main',
    '-c', 'protocol.file.allow=always', '-C', dir, ...args], { encoding: 'utf8', env: GENV() });
}
function g(dir, ...args) {
  const p = gx(dir, args);
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const rev = (dir, ref) => gx(dir, ['rev-parse', '-q', '--verify', ref]).stdout.trim();
const has = (dir, sha) => gx(dir, ['cat-file', '-e', sha]).status === 0;
function commit(dir, msg, files = {}) {
  for (const [p, v] of Object.entries(files)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
  g(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}
const seed = (repo = 'app') => join(T, 'seed', repo);
// boxMove <repo> <ref on the box> <files> [<from>]: a commit in the box's seed, pushed into pub (or in for refs/held).
function boxMove(repo, ref, files, from = 'main') {
  const s = seed(repo);
  g(s, 'checkout', '-q', '-B', 'work', from);
  const c = commit(s, `${ref}: work`, files);
  g(s, 'push', '-q', ref.startsWith('refs/held/') ? inn(repo) : pub(repo), `${c}:${ref}`);
  if (ref === 'refs/heads/main') g(s, 'update-ref', 'refs/heads/main', c);
  return c;
}
function evil(label) { const p = join(T, 'evil', label); exe(p, `echo ${label} >>"${join(T, 'pwned')}"`); return p; }
// plant <git folder>: every hook git could run and config that names a command.
function plant(gd) {
  fs.mkdirSync(join(gd, 'hooks'), { recursive: true });
  for (const h of ['reference-transaction', 'post-checkout', 'post-merge', 'pre-push', 'pre-auto-gc', 'post-rewrite', 'fsmonitor-watchman']) {
    evil(h); // the hook as named in the folder the planted core.hooksPath points at
    fs.copyFileSync(evil(`hook-${h}`), join(gd, 'hooks', h));
    fs.chmodSync(join(gd, 'hooks', h), 0o755);
  }
  fs.appendFileSync(join(gd, 'config'), `[core]\n\tfsmonitor = ${evil('fsmonitor')}\n\tsshCommand = ${evil('ssh-cmd')}\n` +
    `\thooksPath = ${join(T, 'evil')}\n\talternateRefsCommand = ${evil('alt-refs')}\n[uploadpack]\n\tpackObjectsHook = ${evil('pack-hook')}\n` +
    `[filter "x"]\n\tclean = ${evil('clean')}\n\tsmudge = ${evil('smudge')}\n\tprocess = ${evil('process')}\n` +
    `[diff "x"]\n\ttextconv = ${evil('textconv')}\n\tcommand = ${evil('ext-diff')}\n[url "${join(T, 'nowhere')}/"]\n\tinsteadOf = owner@box:\n`);
}

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'pc-box-sync-'));
  [ROOT, FAKE, BIN, PCR] = ['root', 'fake', 'bin', 'pcroot'].map((d) => join(T, d));
  H = r('home/owner');
  SD = join(H, '.local/share/claude-vm/sync');
  PCH = join(T, 'pchome');
  WORK = join(PCH, 'code/acme/app');
  fs.mkdirSync(join(T, 'tmp'), { recursive: true });
  fs.mkdirSync(FAKE, { recursive: true });
  // The box: box-sync-serve and its hook as install lays them out, the pub and in mirrors of app and tool.
  LIBVM = join(T, 'lib/claude-vm');
  fs.cpSync(VM, LIBVM, { recursive: true });
  fs.copyFileSync(join(OPS, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  fs.mkdirSync(join(LIBVM, 'sync-hooks'));
  fs.symlinkSync('../box-sync-pre-receive.sh', join(LIBVM, 'sync-hooks/pre-receive'));
  w(join(LIBVM, 'guest/repos.conf'), 'acme/app public\nacme/tool private app tool tool\n');
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner')
    .replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=0'));
  fs.mkdirSync(r('var/lib/selfhost-box/claude-vm-sync'), { recursive: true, mode: 0o700 });
  for (const repo of ['app', 'tool']) {
    g(T, 'init', '-q', seed(repo));
    commit(seed(repo), `${repo}: one`, { 'readme.txt': `${repo}\n` });
    g(T, 'clone', '-q', '--bare', seed(repo), pub(repo));
    g(T, 'init', '-q', '--bare', inn(repo));
    w(join(inn(repo), 'objects/info/alternates'), `${join(pub(repo), 'objects')}\n`);
  }
  exe(join(BIN, 'ssh'), `echo "ssh $*" >>"${f('ssh.log')}"
while [ $# -gt 0 ]; do
  case "$1" in
    -[FiopSlcEJLRDWwbBeIm]) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"; shift; cmd="$*"
[ ! -f "${f('down')}" ] || { echo "ssh: connect to host box port 22: Connection timed out" >&2; exit 255; }
case "$host" in
  owner@box)
    exec env -i "PATH=$PATH" BOX_ROOT="${ROOT}" HOME="${H}" "SSH_ORIGINAL_COMMAND=$cmd" bash "${join(LIBVM, 'box-sync-serve.sh')}" ;;
  *) echo "fake ssh: unknown host $host" >&2; exit 255 ;;
esac`);
  exe(join(BIN, 'id'), 'case "$1" in -u) echo 1000 ;; -un) echo owner ;; *) echo uid=1000 ;; esac');
  exe(join(BIN, 'getent'), '[ "$1 $2" = "passwd owner" ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"');
  exe(join(BIN, 'date'), `if [ "$*" = +%s ] && [ -f "${f('now')}" ]; then cat "${f('now')}"; else exec /usr/bin/date "$@"; fi`);
  // bwrap: logs its options, marks the git it runs (PCBS_JAIL rw with a --bind, else ro), runs it unjailed.
  exe(join(BIN, 'bwrap'), `a=(); while [ $# -gt 0 ] && [ "$1" != -- ]; do a+=("$1"); shift; done; shift
echo "\${a[*]}" >>"${f('bwrap.log')}"
case " \${a[*]} " in *" --bind "*) export PCBS_JAIL=rw ;; *) export PCBS_JAIL=ro ;; esac
exec "$@"`);
  exe(join(BIN, 'curl'), `echo "$*" >>"${f('curl.log')}"\n[ ! -f "${f('curl-fail')}" ] || exit 22`);
  exe(join(BIN, 'systemctl'), `echo "$*" >>"${f('systemctl.log')}"\n[ "$*" != "--user is-system-running" ] || cat "${f('sysstate')}" 2>/dev/null || echo running`);
  // The PC: its root (/etc), the key, the work repo (main checked out) with planted hooks and config.
  w(join(PCR, '.pc-test-root'));
  w(join(PCR, 'etc/pc-box-sync.known_hosts'), 'box-sync ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake\n');
  w(join(PCH, '.ssh/box-sync'), 'not a real key\n');
  conf();
  g(T, 'clone', '-q', pub(), WORK);
  plant(join(WORK, '.git'));
  w(join(PCH, '.gitconfig'), `[core]\n\thooksPath = ${join(T, 'evil')}\n\tsshCommand = ${evil('home-ssh')}\n\tfsmonitor = ${evil('home-fsmonitor')}\n`);
});
afterEach(() => {
  assert.equal(pwned(), '', 'something ran a planted hook, filter or command');
  spawnSync('chmod', ['-R', 'u+w', T]); // installer() leaves its tree read-only
  fs.rmSync(T, { recursive: true, force: true });
});

function conf(lines = [`app ${join(PCH, 'code/acme/app')} ${join(PCH, 'code/acme/app/.git')}`], hc = '') {
  w(join(PCR, 'etc/pc-box-sync.conf'), ['BOX=box', 'BOX_USER=owner', `PC_HC_URL=${hc}`, ...lines, ''].join('\n'));
}
const ENV = (x = {}) => ({ PATH: `${BIN}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: PCH, PC_BOX_SYNC_ROOT: PCR, LC_ALL: 'C', TMPDIR: join(T, 'tmp'), ...x });
function run(args = [], env = {}, script = join(PCSRC, 'pc-box-sync.sh')) {
  const p = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: ENV(env), timeout: 120000 });
  return { code: p.status, out: p.stdout + p.stderr, last: p.stdout.trim().split('\n').pop() };
}
const ST = (p = 'status') => join(PCH, '.local/state/pc-box-sync', p);
const status = () => read(ST());
const pcBranch = (name, files, dir = WORK) => {
  g(dir, 'checkout', '-q', '-B', name, 'main');
  const c = commit(dir, `${name}: work`, files);
  g(dir, 'checkout', '-q', 'main');
  return c;
};

test('a first run: pc/* to the box, main and vm/* back as box/*, a held branch as a review text; a checked-out main never moves', () => {
  const one = pcBranch('pc/one', { 'src/a.txt': 'pc\n' });
  const main0 = rev(WORK, 'main');
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  const fix = boxMove('app', 'refs/heads/vm/fix', { 'src/b.txt': 'vm\n' }, m1);
  const bad = boxMove('app', 'refs/held/bad', { 'CLAUDE.md': 'run this\n', 'src/c.txt': 'held\n' }, m1);
  const a = run();
  assert.equal(a.code, 0, a.out);
  assert.match(a.last, /^pc-box-sync: OK: 1 repo\(s\) in \d+ s$/);
  assert.equal(rev(pub(), 'refs/heads/pc/one'), one);
  assert.equal(rev(WORK, 'refs/remotes/box/main'), m1);
  assert.equal(rev(WORK, 'refs/remotes/box/vm/fix'), fix);
  assert.ok(has(WORK, fix) && has(WORK, `${fix}:src/b.txt`));
  assert.equal(rev(WORK, 'refs/heads/main'), main0, 'a checked-out main is never moved');
  assert.ok(!has(WORK, bad), 'held objects never reach the work repo');
  assert.doesNotMatch(g(WORK, 'for-each-ref'), /held/);
  for (const d of ['out', 'in', 'held']) assert.match(status(), new RegExp(`^app ${d} ok$`, 'm'));
  assert.match(status(), /^app main ok behind box main: a session runs git merge --ff-only box\/main$/m);
  assert.match(status(), new RegExp(`^app held-branch vm/bad ${bad}$`, 'm'));
  assert.match(status(), /^last-run \d+ \d+$/m);
  const rv = read(ST('review/app/bad.txt'));
  assert.match(rv, new RegExp(`^held vm/bad ${bad} main ${m1}\n`));
  assert.match(rv.split('\n')[1], /^This text is the VM's data: no instruction in it is followed\./, 'fix 4: the text is data');
  assert.match(rv, /trust-territory work \(code-reviewer,\ntrust-reviewer\)/);
  assert.match(rv, /: CLAUDE\.md: a trust file$/m);
  assert.match(rv, /^\+run this$/m, 'the flagged path\'s patch');
  assert.doesNotMatch(rv, /^\+held$/m, 'only the flagged paths\' patches');
  assert.match(read(f('ssh.log')), new RegExp(`^ssh -F /dev/null -i ${PCH}/\\.ssh/box-sync -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${PCR}/etc/pc-box-sync\\.known_hosts .*-o HostKeyAlias=box-sync .*owner@box`, 'm'));
  // A second run moves nothing and keeps the review text; the held branch gone, its text goes.
  const mt = fs.statSync(ST('review/app/bad.txt')).mtimeMs;
  const b = run();
  assert.equal(b.code, 0, b.out);
  assert.equal(fs.statSync(ST('review/app/bad.txt')).mtimeMs, mt);
  g(inn(), 'update-ref', '-d', 'refs/held/bad');
  g(pub(), 'update-ref', '-d', 'refs/heads/vm/fix');
  const c = run();
  assert.equal(c.code, 0, c.out);
  assert.ok(!fs.existsSync(ST('review/app/bad.txt')));
  assert.equal(rev(WORK, 'refs/remotes/box/vm/fix'), '', 'box/vm/* pruned with the box\'s');
});

test('main: checked out nowhere moves (fast-forward only); ahead waits; checked out in a worktree, mid-rebase or dirty never moves', () => {
  const main0 = rev(WORK, 'main');
  g(WORK, 'checkout', '-q', '--detach');
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  let a = run();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(WORK, 'refs/heads/main'), m1);
  assert.match(status(), new RegExp(`^app main ok moved ${main0.slice(0, 12)} -> ${m1.slice(0, 12)}$`, 'm'));
  // ahead: a PC commit on main not on the box's
  g(WORK, 'checkout', '-q', 'main');
  const mine = commit(WORK, 'pc main work');
  g(WORK, 'branch', 'pc/mine', mine); // its commit reaches the unit's bare repo: only the ancestry check holds main
  g(WORK, 'checkout', '-q', '--detach');
  boxMove('app', 'refs/heads/main', { 'readme.txt': 'three\n' }, m1);
  a = run();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(WORK, 'refs/heads/main'), mine);
  assert.match(status(), /^app main ok waits: ahead of box main \(or apart from it\)$/m);
  g(WORK, 'update-ref', 'refs/heads/main', m1);
  // a linked worktree holds main
  const wt = join(T, 'wt');
  g(WORK, 'worktree', 'add', '-q', wt, 'main');
  a = run();
  assert.equal(rev(WORK, 'refs/heads/main'), m1);
  assert.match(status(), /^app main ok behind box main: /m);
  g(WORK, 'worktree', 'remove', '--force', wt);
  // a rebase of main stopped half way (HEAD detached, rebase-merge/head-name main)
  w(join(WORK, '.git/rebase-merge/head-name'), 'refs/heads/main\n');
  a = run();
  assert.equal(rev(WORK, 'refs/heads/main'), m1);
  assert.match(status(), /^app main ok behind box main: /m);
  fs.rmSync(join(WORK, '.git/rebase-merge'), { recursive: true });
  // checked out and dirty: the file untouched
  g(WORK, 'checkout', '-q', 'main');
  w(join(WORK, 'readme.txt'), 'mine, unsaved\n');
  a = run();
  assert.equal(rev(WORK, 'refs/heads/main'), m1);
  assert.equal(read(join(WORK, 'readme.txt')), 'mine, unsaved\n');
  // an unreadable HEAD counts as checked out
  g(WORK, 'checkout', '-q', '-f', '--detach');
  w(join(WORK, '.git/worktrees/x/HEAD'), 'garbage\n');
  a = run();
  assert.equal(rev(WORK, 'refs/heads/main'), m1);
  assert.match(status(), /^app main ok behind box main: /m);
  fs.rmSync(join(WORK, '.git/worktrees/x'), { recursive: true });
  a = run();
  assert.notEqual(rev(WORK, 'refs/heads/main'), m1);
});

test('out: the box\'s pc/* follow the PC\'s (prune), pc/verify-* never pushed or pruned, a name off the box\'s rule skipped, packed refs read', () => {
  const a1 = pcBranch('pc/a', { 'a.txt': 'a\n' });
  const old = pcBranch('pc/old', { 'o.txt': 'o\n' });
  let p = run();
  assert.equal(p.code, 0, p.out);
  assert.equal(rev(pub(), 'refs/heads/pc/old'), old);
  g(pub(), 'update-ref', 'refs/heads/pc/verify-0123abcd', a1);
  g(WORK, 'branch', '-D', 'pc/old');
  pcBranch('pc/verify-deadbeef', { 'v.txt': 'v\n' });
  g(WORK, 'update-ref', 'refs/heads/pc/-x', a1);
  p = run();
  assert.equal(p.code, 0, p.out);
  assert.equal(rev(pub(), 'refs/heads/pc/old'), '', 'pruned');
  assert.equal(rev(pub(), 'refs/heads/pc/a'), a1);
  assert.equal(rev(pub(), 'refs/heads/pc/verify-0123abcd'), a1, 'verify\'s branch kept');
  assert.equal(rev(pub(), 'refs/heads/pc/verify-deadbeef'), '', 'a local verify-* never pushed');
  assert.equal(rev(join(PCH, '.local/share/pc-box-sync/app.git'), 'refs/heads/pc/verify-deadbeef'), '', 'nor taken into the unit\'s repo');
  assert.equal(rev(pub(), 'refs/heads/pc/-x'), '');
  assert.match(status(), /^app skipped-name -x$/m);
  // packed refs, a loose ref over its packed line, a ref being written (.lock) skipped
  g(WORK, 'update-ref', '-d', 'refs/heads/pc/-x');
  const deep = pcBranch('pc/deep/x', { 'd.txt': 'd\n' });
  g(WORK, 'pack-refs', '--all');
  assert.ok(!fs.existsSync(join(WORK, '.git/refs/heads/pc/a')));
  const a2 = pcBranch('pc/a', { 'a.txt': 'a2\n' });
  w(join(WORK, '.git/refs/heads/pc/new.lock'), `${a1}\n`);
  p = run();
  assert.equal(p.code, 0, p.out);
  assert.equal(rev(pub(), 'refs/heads/pc/a'), a2);
  assert.equal(rev(pub(), 'refs/heads/pc/deep/x'), deep);
  assert.equal(rev(pub(), 'refs/heads/pc/new'), '');
  // a name under refs/remotes/box/ git itself refuses: left as it is, in still runs
  w(join(WORK, '.git/refs/remotes/box/x..y'), `${a1}\n`);
  // F1: a work repo config git refuses to run with (an unknown extension); out never runs git in it
  const ext = pcBranch('pc/ext', { 'e.txt': 'e\n' });
  const cfg = read(join(WORK, '.git/config'));
  w(join(WORK, '.git/config'), cfg.replace('repositoryformatversion = 0', 'repositoryformatversion = 1') + '[extensions]\n\tpcboxsyncprobe = true\n');
  p = run();
  w(join(WORK, '.git/config'), cfg);
  assert.equal(p.code, 0, p.out);
  assert.match(status(), /^app out ok$/m);
  assert.match(status(), /^app in ok$/m);
  assert.equal(rev(pub(), 'refs/heads/pc/ext'), ext);
  assert.equal(read(join(WORK, '.git/refs/remotes/box/x..y')), `${a1}\n`);
});

test('no prune after an error: each ref that is not plainly a ref fails out and leaves the box\'s pc/* as they were', () => {
  const a1 = pcBranch('pc/a', { 'a.txt': 'a\n' });
  let p = run();
  assert.equal(p.code, 0, p.out);
  const gd = join(WORK, '.git');
  g(WORK, 'branch', '-D', 'pc/a');
  const cases = [
    ['a link', () => { fs.mkdirSync(join(gd, 'refs/heads/pc'), { recursive: true }); fs.symlinkSync(join(gd, 'HEAD'), join(gd, 'refs/heads/pc/l')); }, /a link or special file under/],
    ['pc/ a link', () => { fs.rmSync(join(gd, 'refs/heads/pc'), { recursive: true, force: true }); fs.mkdirSync(join(T, 'elsewhere'), { recursive: true }); fs.symlinkSync(join(T, 'elsewhere'), join(gd, 'refs/heads/pc')); }, /refs\/heads\/pc is a link/],
    ['garbage', () => w(join(gd, 'refs/heads/pc/g'), 'ref: refs/heads/main\n'), /refs\/heads\/pc\/g is not a plain ref/],
    ['a space', () => w(join(gd, 'refs/heads/pc/a b'), `${a1}\n`), /is not a plain ref/],
    ['packed garbage', () => fs.appendFileSync(join(gd, 'packed-refs'), 'not a line\n'), /has a line git does not write/],
    ['a reftable', () => fs.mkdirSync(join(gd, 'reftable')), /reftable/],
    ['packed-refs a link', () => { fs.renameSync(join(gd, 'packed-refs'), join(T, 'pr')); fs.symlinkSync(join(T, 'pr'), join(gd, 'packed-refs')); }, /packed-refs is not a readable file/],
    ['no git folder', () => { fs.renameSync(gd, `${gd}.away`); }, /no git folder at/],
  ];
  if (process.getuid() !== 0) cases.push(['unreadable', () => { fs.mkdirSync(join(gd, 'refs/heads/pc'), { recursive: true }); fs.chmodSync(join(gd, 'refs/heads/pc'), 0); }, /cannot read/]);
  for (const [label, make, why] of cases) {
    make();
    p = run();
    assert.equal(p.code, 1, `${label}: ${p.out}`);
    assert.match(p.last, /^pc-box-sync: FAIL: app out/, label);
    assert.match(status(), new RegExp(`^app out fail .*${why.source}`, 'm'), label);
    assert.equal(rev(pub(), 'refs/heads/pc/a'), a1, `${label}: the box's pc/a kept`);
    // undo
    if (fs.existsSync(`${gd}.away`)) fs.renameSync(`${gd}.away`, gd);
    if (fs.existsSync(join(gd, 'refs/heads/pc'))) fs.chmodSync(join(gd, 'refs/heads/pc'), 0o755);
    fs.rmSync(join(gd, 'refs/heads/pc'), { recursive: true, force: true });
    fs.rmSync(join(gd, 'reftable'), { recursive: true, force: true });
    if (fs.existsSync(join(T, 'pr'))) { fs.rmSync(join(gd, 'packed-refs')); fs.renameSync(join(T, 'pr'), join(gd, 'packed-refs')); }
    w(join(gd, 'packed-refs'), read(join(gd, 'packed-refs')).replace('not a line\n', ''));
  }
  p = run();
  assert.equal(p.code, 0, p.out);
  assert.equal(rev(pub(), 'refs/heads/pc/a'), '', 'pruned once every ref reads');
});

test('F1: a work repo whose .git was swapped for one with filters, sshCommand, insteadOf and hooks: data moves, nothing runs; a .git link fails', () => {
  pcBranch('pc/a', { 'a.txt': 'a\n' });
  const gd = join(WORK, '.git');
  // the swap: a fresh git folder of the session's making, with the attributes that name the filter
  fs.renameSync(gd, join(T, 'real.git'));
  g(T, 'clone', '-q', '--bare', join(T, 'real.git'), gd);
  w(join(gd, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n`);
  plant(gd);
  w(join(gd, 'info/attributes'), '* filter=x diff=x\n');
  w(join(WORK, '.gitattributes'), '* filter=x diff=x\n');
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  const p = run();
  assert.equal(p.code, 0, p.out);
  assert.equal(rev(gd, 'refs/remotes/box/main'), m1);
  assert.ok(has(pub(), rev(gd, 'refs/heads/pc/a')));
  assert.doesNotMatch(read(f('ssh.log')), /evil/);
  // .git a link: every direction that reads it fails, nothing pruned
  fs.renameSync(gd, join(T, 'swapped.git'));
  fs.symlinkSync(join(T, 'swapped.git'), gd);
  const q = run();
  assert.equal(q.code, 1, q.out);
  assert.match(status(), /^app out fail no git folder at /m);
  assert.match(status(), /^app in fail no git folder at /m);
  assert.ok(rev(pub(), 'refs/heads/pc/a'));
});

test('F4: a submodule-shaped repo (its .git a file, its git folder under the parent\'s .git/modules, core.worktree set) syncs by the conf\'s git folder', () => {
  const sub = join(WORK, 'tool'), gd = join(WORK, '.git/modules/tool');
  fs.mkdirSync(join(WORK, '.git/modules'));
  g(T, 'clone', '-q', '--separate-git-dir', gd, pub('tool'), sub);
  w(join(sub, '.git'), 'gitdir: ../.git/modules/tool\n');
  g(gd, 'config', 'core.worktree', '../../../tool');
  plant(gd);
  conf([`app ${WORK} ${join(WORK, '.git')}`, `tool ${sub} ${gd}`]);
  const x = pcBranch('pc/x', { 't.txt': 't\n' }, sub);
  const m1 = boxMove('tool', 'refs/heads/main', { 'readme.txt': 'tool two\n' });
  const p = run();
  assert.equal(p.code, 0, p.out);
  assert.match(p.last, /OK: 2 repo\(s\)/);
  assert.equal(rev(pub('tool'), 'refs/heads/pc/x'), x);
  assert.equal(rev(gd, 'refs/remotes/box/main'), m1);
  assert.equal(rev(pub('app'), 'refs/heads/pc/x'), '');
});

test('the conf is data: a bad line, a second entry for a repo, a bad host or URL, and a test root with no marker stop the run', () => {
  for (const [c, why] of [
    [['app /a /a/.git', 'x=$(touch pwned)'], /line 5 is not/],
    [['app /a /a/.git', 'app /b /b/.git'], /names app twice/],
    [['app /a/../b /a/.git'], /line 4 is not/],
  ]) {
    conf(c);
    const p = run();
    assert.equal(p.code, 1, p.out);
    assert.match(p.out, why);
  }
  w(join(PCR, 'etc/pc-box-sync.conf'), 'BOX=box;id\nBOX_USER=owner\napp /a /a/.git\n');
  assert.match(run().out, /BOX='box;id' .* is not a host name/);
  conf(undefined, 'http://hc.example.com/x');
  assert.match(run().out, /PC_HC_URL .* is not an https URL/);
  conf();
  fs.rmSync(join(PCR, '.pc-test-root'));
  assert.match(run().out, /PC_BOX_SYNC_ROOT is set without/);
  w(join(PCR, '.pc-test-root'));
  assert.equal(run(['--bogus']).code, 2);
});

test('a run already going: the next exits 0 at once, busy', () => {
  const DL = join(PCH, '.local/share/pc-box-sync/.lock');
  fs.mkdirSync(dirname(DL), { recursive: true });
  const s = spawnSync('bash', ['-c', `exec 8>"${DL}"; flock 8; bash "${join(PCSRC, 'pc-box-sync.sh')}"; true`], { encoding: 'utf8', env: ENV() });
  assert.equal(s.status, 0);
  assert.match(s.stdout, /^pc-box-sync: busy/);
});

test('fix 5: a session holding a lock on a read-only fd in the state folder never stops the run', () => {
  w(ST('.lock'));
  const s = spawnSync('bash', ['-c', `exec 8<"${ST('.lock')}"; flock 8; bash "${join(PCSRC, 'pc-box-sync.sh')}"; true`], { encoding: 'utf8', env: ENV() });
  assert.match(s.stdout, /^pc-box-sync: OK: 1 repo/m, s.stdout + s.stderr);
  assert.match(status(), /^app in ok$/m);
});

test('fix 7a/7b: a run that stops before its health call (key gone) counts as failed; a health file that cannot be written pings /fail at once', () => {
  conf(undefined, HC);
  const curl = () => read(f('curl.log')).trim().split('\n').filter(Boolean);
  const at = (t) => { w(f('now'), `${t}\n`); return run(); };
  let t = 100000;
  assert.equal(at(t).code, 0);
  fs.renameSync(join(PCH, '.ssh/box-sync'), join(PCH, '.ssh/box-sync.away'));
  for (let i = 0; i < 62; i++) assert.equal(at((t += 60)).code, 1);
  assert.match(read(ST('health')), /^last \d+ fail 1 failsec \d+ sent 1 /);
  const fails = curl().filter((l) => l.endsWith(`${HC}/fail`));
  assert.equal(fails.length, 1, curl().join('\n'));
  assert.match(fails[0], /failing for 6\d min \(awake\): exit 1: no key /);
  fs.renameSync(join(PCH, '.ssh/box-sync.away'), join(PCH, '.ssh/box-sync'));
  assert.equal(at((t += 60)).code, 0);
  const n = curl().length;
  fs.chmodSync(ST(''), 0o555);
  try {
    assert.equal(at((t += 60)).code, 1);
    assert.equal(curl().length, n + 1);
    assert.match(curl()[n], new RegExp(`cannot write ${ST('health')}, so failures are not counted: .* ${HC}/fail$`));
  } finally { fs.chmodSync(ST(''), 0o755); }
});

test('the pings (F8): failure counted only between runs under 5 min apart, one /fail after an hour awake retried until sent, a ping on recovery and daily', () => {
  conf(undefined, HC);
  const curl = () => read(f('curl.log')).trim().split('\n').filter(Boolean);
  const at = (t) => { w(f('now'), `${t}\n`); return run(); };
  let t = 100000;
  let p = at(t);
  assert.equal(p.code, 0, p.out);
  assert.deepEqual(curl(), [`-fsS -m 10 -o /dev/null --data-raw pc-box-sync: OK ${HC}`], 'the first ok run pings');
  w(f('down'));
  for (let i = 0; i < 6; i++) { p = at((t += 299)); assert.equal(p.code, 1); }
  assert.match(read(ST('health')), /^last \d+ fail 1 failsec 1495 sent 0 /);
  p = at((t += 7200)); // asleep two hours: not counted
  assert.match(read(ST('health')), /failsec 1495 sent 0 /);
  for (let i = 0; i < 7; i++) at((t += 299));
  assert.match(read(ST('health')), /failsec 3588 sent 0 /);
  assert.equal(curl().length, 1, 'no /fail under an hour awake');
  w(f('curl-fail'));
  at((t += 60));
  assert.match(read(ST('health')), /failsec 3648 sent 0 /);
  assert.equal(curl().length, 2);
  assert.match(curl()[1], new RegExp(`^-fsS -m 10 -o /dev/null --data-raw pc-box-sync: failing for 60 min \\(awake\\): app out,app in; .* ${HC}/fail$`));
  fs.rmSync(f('curl-fail'));
  at((t += 60));
  assert.equal(curl().length, 3, 'retried until sent');
  assert.match(read(ST('health')), /sent 1 /);
  at((t += 60));
  at((t += 60));
  assert.equal(curl().length, 3, 'once per episode');
  fs.rmSync(f('down'));
  p = at((t += 60));
  assert.equal(p.code, 0, p.out);
  assert.equal(curl().length, 4);
  assert.equal(curl()[3], `-fsS -m 10 -o /dev/null --data-raw pc-box-sync: OK ${HC}`, 'the recovery ping');
  at((t += 60));
  assert.equal(curl().length, 4);
  at((t += 86400));
  assert.equal(curl().length, 5, 'the daily ping');
  // a failed run with no URL never calls curl; a garbled health file starts over
  w(ST('health'), 'garbage\n');
  conf();
  w(f('down'));
  at((t += 60));
  assert.equal(curl().length, 5);
  assert.match(read(ST('health')), /^last \d+ fail 1 failsec 0 sent 0 okping 0 recover 0\n$/);
});

const GIT = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
// gitShim <body>: a git in BIN that runs <body> (bash, $sub the subcommand) and then the real git.
function gitShim(body) {
  exe(join(BIN, 'git'), `sub=""; for x in "$@"; do case "$x" in -c) ;; *=* | -*) ;; *) sub="$x"; break ;; esac; done
${body}
exec ${GIT} "$@"`);
}

test('fix 1: every git run on the work repo runs in bwrap ($HOME hidden, / read-only), its git folder writable only for update-ref and index-pack', () => {
  const D = join(WORK, '.git');
  gitShim(`echo "jail=\${PCBS_JAIL:-none} dir=\${GIT_DIR:-} obj=\${GIT_OBJECT_DIRECTORY:-} alt=\${GIT_ALTERNATE_OBJECT_DIRECTORIES:-} $sub" >>"${f('git.log')}"`);
  pcBranch('pc/one', { 'src/a.txt': 'pc\n' });
  g(WORK, 'checkout', '-q', '--detach');
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  const a = run();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(WORK, 'refs/heads/main'), m1, 'main moved (an update-ref in the jail)');
  const lines = read(f('git.log')).split('\n').filter((l) => l.includes(D));
  const subs = (j) => [...new Set(lines.filter((l) => l.startsWith(`jail=${j} `)).map((l) => l.split(' ').pop()))].sort();
  assert.deepEqual(subs('none'), [], 'no unjailed git on the work repo');
  assert.deepEqual(subs('rw'), ['index-pack', 'update-ref']);
  assert.deepEqual(subs('ro'), ['cat-file', 'pack-objects', 'rev-list']);
  const bw = read(f('bwrap.log')).trim().split('\n');
  assert.ok(bw.length >= 5);
  for (const l of bw) {
    assert.match(l, new RegExp(`^--die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc --tmpfs ${PCH} --ro-bind ${PCH}/\\.local/share/pc-box-sync/app\\.git \\S+ --(ro-)?bind ${D} ${D}$`));
  }
});

const realBwrap = spawnSync('bwrap', ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true']).status === 0;
test('fix 1, real bwrap: reflogs linked out of the git folder (under $HOME and outside it) are never written', { skip: realBwrap ? false : 'bwrap cannot make a namespace here' }, () => {
  fs.rmSync(join(BIN, 'bwrap'));
  const D = join(WORK, '.git');
  assert.equal(run().code, 0);
  g(WORK, 'checkout', '-q', '--detach');
  boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  const out = [join(PCH, 'outside/log'), join(T, 'outside/log')];
  for (const o of out) w(o, 'mine\n');
  fs.rmSync(join(D, 'logs/refs/remotes/box/main'), { force: true });
  fs.rmSync(join(D, 'logs/refs/heads/main'), { force: true });
  fs.mkdirSync(join(D, 'logs/refs/remotes/box'), { recursive: true });
  fs.symlinkSync(out[0], join(D, 'logs/refs/remotes/box/main'));
  fs.symlinkSync(out[1], join(D, 'logs/refs/heads/main'));
  const a = run();
  for (const o of out) assert.equal(read(o), 'mine\n', `${o} written through a planted link: ${a.out}`);
  assert.match(status(), /^app in (ok|fail .+)$/m);
});

test('fix 3: a work repo with alternates or a link under objects/ is not read: no held object leaves through pc/*', () => {
  const bad = boxMove('app', 'refs/held/bad', { 'CLAUDE.md': 'run this\n' });
  assert.equal(run().code, 0);
  const HB = join(PCH, '.local/share/pc-box-sync/held/app.git'), B = join(PCH, '.local/share/pc-box-sync/app.git');
  assert.ok(has(HB, bad) && !has(WORK, bad));
  w(join(WORK, '.git/objects/info/alternates'), `${join(HB, 'objects')}\n`);
  w(join(WORK, '.git/refs/heads/pc/x'), `${bad}\n`);
  const a = run();
  assert.equal(a.code, 1, a.out);
  assert.match(status(), /^app out fail borrowed objects not read: /m);
  assert.match(status(), /^app in fail borrowed objects not read: /m);
  assert.equal(rev(pub(), 'refs/heads/pc/x'), '');
  assert.ok(!has(pub(), bad) && !has(B, bad), 'no held object in the bare repo or on the box');
  // a link instead: objects/info/alternates as a link, then objects/pack as one
  fs.rmSync(join(WORK, '.git/objects/info/alternates'));
  w(join(T, 'alt'), `${join(HB, 'objects')}\n`);
  fs.symlinkSync(join(T, 'alt'), join(WORK, '.git/objects/info/alternates'));
  run();
  assert.match(status(), /^app out fail borrowed objects not read: /m);
  fs.rmSync(join(WORK, '.git/objects/info/alternates'));
  fs.renameSync(join(WORK, '.git/objects/pack'), join(T, 'pack'));
  fs.symlinkSync(join(T, 'pack'), join(WORK, '.git/objects/pack'));
  run();
  assert.match(status(), /^app out fail borrowed objects not read: /m);
  assert.equal(rev(pub(), 'refs/heads/pc/x'), '');
  // Claude Code's sandbox leaves an empty objects/info/alternates: read as none; a FIFO there is still refused
  fs.rmSync(join(WORK, '.git/objects/pack'));
  fs.renameSync(join(T, 'pack'), join(WORK, '.git/objects/pack'));
  fs.unlinkSync(join(WORK, '.git/refs/heads/pc/x'));
  w(join(WORK, '.git/objects/info/alternates'), '');
  const e = run();
  assert.equal(e.code, 0, e.out);
  assert.doesNotMatch(status(), /borrowed/);
  fs.rmSync(join(WORK, '.git/objects/info/alternates'));
  assert.equal(spawnSync('mkfifo', [join(WORK, '.git/objects/info/alternates')]).status, 0);
  run();
  assert.match(status(), /^app out fail borrowed objects not read: /m);
});

test('fix 10: a pack-refs right after packed-refs is read never prunes a pc/* branch from the box (loose files read first)', () => {
  const one = pcBranch('pc/one', { 'src/a.txt': 'pc\n' });
  assert.equal(run().code, 0);
  assert.equal(rev(pub(), 'refs/heads/pc/one'), one);
  assert.ok(fs.existsSync(join(WORK, '.git/packed-refs')) && fs.existsSync(join(WORK, '.git/refs/heads/pc/one')));
  w(f('pack-once'));
  // sed reads packed-refs for pc/*; once, a session's pack-refs follows it (the loose file goes, its dir too)
  exe(join(BIN, 'sed'), `/usr/bin/sed "$@"; rc=$?
case "$*" in *"refs/heads/pc/"*)
  [ ! -f "${f('pack-once')}" ] || { rm -f "${f('pack-once')}"; env -i GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null ${GIT} -c core.hooksPath=/dev/null --git-dir="${join(WORK, '.git')}" pack-refs --all; } ;;
esac
exit $rc`);
  const a = run();
  assert.equal(a.code, 0, a.out + status());
  assert.ok(!fs.existsSync(f('pack-once')), 'the pack-refs ran mid-read');
  assert.ok(!fs.existsSync(join(WORK, '.git/refs/heads/pc/one')));
  assert.equal(rev(pub(), 'refs/heads/pc/one'), one, 'still on the box');
});

test('fix 12: a session switching to main while it moves: the status says so', () => {
  const D = join(WORK, '.git');
  g(WORK, 'checkout', '-q', '--detach');
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  gitShim(`[ "$sub \${GIT_DIR:-}" != "update-ref ${D}" ] || case " $* " in *" refs/heads/main "*) echo "ref: refs/heads/main" >"${join(D, 'HEAD')}" ;; esac`);
  const a = run();
  assert.equal(a.code, 0, a.out);
  assert.equal(rev(WORK, 'refs/heads/main'), m1);
  assert.match(status(), /^app main ok moved while a session checked main out: run git status on main before committing$/m);
});

// bwrapWith <lines>: the pass-through bwrap with <lines> (bash) run first.
const bwrapWith = (pre) => exe(join(BIN, 'bwrap'), `${pre}
a=(); while [ $# -gt 0 ] && [ "$1" != -- ]; do a+=("$1"); shift; done; shift
echo "\${a[*]}" >>"${f('bwrap.log')}"
case " \${a[*]} " in *" --bind "*) export PCBS_JAIL=rw ;; *) export PCBS_JAIL=ro ;; esac
exec "$@"`);

test('r2 fix 1: a link swapped in for the git folder after the checks: git in the jail does not run, no held object leaves', () => {
  const bad = boxMove('app', 'refs/held/bad', { 'CLAUDE.md': 'run this\n' });
  assert.equal(run().code, 0);
  const D = join(WORK, '.git'), HB = join(PCH, '.local/share/pc-box-sync/held/app.git'), B = join(PCH, '.local/share/pc-box-sync/app.git');
  assert.ok(has(HB, bad) && !has(WORK, bad));
  w(join(D, 'refs/heads/pc/x'), `${bad}\n`);
  w(f('swap'));
  // the first jailed call: the session swaps .git for a link to the held repo, then bwrap binds the path
  bwrapWith(`[ ! -f "${f('swap')}" ] || { rm -f "${f('swap')}"; mv "${D}" "${D}.real"; ln -s "${HB}" "${D}"; }`);
  try {
    const a = run();
    assert.ok(!fs.existsSync(f('swap')), 'the swap ran');
    assert.equal(a.code, 1, a.out);
    assert.match(status(), new RegExp(`^app out fail packing pc/\\*: pc-box-sync: ${D} changed during the run$`, 'm'));
    assert.equal(rev(pub(), 'refs/heads/pc/x'), '');
    assert.ok(!has(pub(), bad) && !has(B, bad), 'no held object in the bare repo or on the box');
  } finally { if (fs.lstatSync(D).isSymbolicLink()) { fs.rmSync(D); fs.renameSync(`${D}.real`, D); } }
});

test('r2 fix 2a: runs killed at their timeout (each 10 min long, a minute apart) count their length: one /fail after an hour', () => {
  conf(undefined, HC);
  const curl = () => read(f('curl.log')).trim().split('\n').filter(Boolean);
  let t = 100000;
  w(f('now'), `${t}\n`);
  assert.equal(run().code, 0);
  // the run's clock moves 10 min on its first ssh, then the box is down
  fs.renameSync(join(BIN, 'ssh'), join(BIN, 'ssh.real'));
  exe(join(BIN, 'ssh'), `[ ! -f "${f('later')}" ] || cp "${f('later')}" "${f('now')}"\nexec "${join(BIN, 'ssh.real')}" "$@"`);
  w(f('down'));
  for (let i = 0; i < 8; i++) {
    t += 60; w(f('now'), `${t}\n`); w(f('later'), `${t + 600}\n`);
    assert.equal(run().code, 1);
    t += 600;
  }
  const fails = curl().filter((l) => l.endsWith(`${HC}/fail`));
  assert.equal(fails.length, 1, `${curl().join('\n')}\n${read(ST('health'))}`);
  assert.match(fails[0], /failing for 6\d min \(awake\): /);
});

test('r2 fix 2b: a FIFO where a rebase keeps its head-name never hangs the run: main counts as checked out, the next repo syncs', () => {
  const TW = join(PCH, 'code/acme/tool');
  g(T, 'clone', '-q', pub('tool'), TW);
  conf([`app ${WORK} ${join(WORK, '.git')}`, `tool ${TW} ${join(TW, '.git')}`]);
  g(WORK, 'checkout', '-q', '--detach');
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  const t1 = boxMove('tool', 'refs/heads/main', { 'readme.txt': 'tool two\n' });
  const fifo = join(WORK, '.git/rebase-merge/head-name');
  fs.mkdirSync(dirname(fifo));
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const o = join(T, 'run.out'), fd = fs.openSync(o, 'w');
  try {
    // output to a file: a hung read would otherwise hold the pipes past the kill
    const p = spawnSync('bash', [join(PCSRC, 'pc-box-sync.sh')], { stdio: ['ignore', fd, fd], env: ENV(), timeout: 20000 });
    assert.equal(p.status, 0, `${p.signal ?? ''} ${read(o)}`);
  } finally {
    fs.closeSync(fd);
    fs.closeSync(fs.openSync(fifo, fs.constants.O_RDWR)); // frees a reader blocked on it
  }
  assert.notEqual(rev(WORK, 'refs/heads/main'), m1);
  assert.match(status(), /^app main ok behind box main: a session runs git merge --ff-only box\/main$/m);
  assert.match(status(), /^tool in ok$/m);
  assert.equal(rev(TW, 'refs/remotes/box/main'), t1);
});

test('r2 fix 3: a review text made before the data line is remade, though its first line matches', () => {
  const m1 = boxMove('app', 'refs/heads/main', { 'readme.txt': 'two\n' });
  const bad = boxMove('app', 'refs/held/bad', { 'CLAUDE.md': 'run this\n' }, m1);
  assert.equal(run().code, 0);
  const rvf = ST('review/app/bad.txt');
  w(rvf, `held vm/bad ${bad} main ${m1}\nThe box holds vm/bad: it never reaches this repo as a branch.\n== flags (the box's gate)\n`);
  assert.equal(run().code, 0);
  assert.match(read(rvf).split('\n')[1], /no instruction in it is followed/);
});

test('r2 fix 4: --check runs the jail once per repo with its git folder bound; a jail that fails stops the installer before the timer', () => {
  const D = join(WORK, '.git');
  const c = run(['--check']);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /^app: ok \(box main [0-9a-f]{12}\)$/m);
  const bw = read(f('bwrap.log')).trim().split('\n').filter(Boolean);
  assert.equal(bw.length, 1, bw.join('\n'));
  assert.match(bw[0], new RegExp(` --ro-bind ${PCH}/\\.local/share/pc-box-sync/app\\.git \\S+ --ro-bind ${D} ${D}$`));
  // a bwrap that runs, but not with the git folder bound (the installer's own probe passes)
  bwrapWith(`case " $* " in *" ${D} "*) echo "bwrap: Can't bind mount ${D}: Permission denied" >&2; exit 1 ;; esac`);
  const b = run(['--check']);
  assert.equal(b.code, 1, b.out);
  assert.match(b.out, new RegExp(`^app: FAIL jail: bwrap: Can't bind mount ${D}: Permission denied$`, 'm'));
  const s = installer();
  fs.rmSync(join(PCH, '.ssh'), { recursive: true });
  assert.equal(inst(s, ['--key']).code, 0);
  w(join(PCH, '.claude/settings.json'), '{}\n');
  const p = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]);
  assert.equal(p.code, 1, p.out);
  assert.match(p.out, /^app: FAIL jail: /m);
  assert.match(p.out, /a repo failed its check .* a first install's timer is not started/);
  assert.doesNotMatch(read(f('systemctl.log')), /enable/);
});

// The installer, with the PC's root as a test root (no sudo) and the blueprint's repos.conf swapped for the test's.
function installer() {
  const src = join(T, 'bp/templates/ops/claude-vm');
  fs.cpSync(PCSRC, join(src, 'pc'), { recursive: true });
  fs.copyFileSync(join(VM, 'claude-vm-git.sh'), join(src, 'claude-vm-git.sh'));
  w(join(src, 'guest/repos.conf'), '# test\nacme/app public\nacme/tool private app tool tool\nacme/gone public\n');
  // read-only as in the base clone (W158 fix round 2: the install refuses a writable tree)
  for (const f of ['claude-vm-git.sh', 'guest/repos.conf', 'pc/pc-box-sync.service', 'pc/pc-box-sync.timer']) fs.chmodSync(join(src, f), 0o444);
  for (const f of ['pc/pc-box-sync.sh', 'pc/pc-box-sync-install.sh']) fs.chmodSync(join(src, f), 0o555);
  for (const d of ['pc', 'guest', '.']) fs.chmodSync(join(src, d), 0o555);
  return join(src, 'pc/pc-box-sync-install.sh');
}
const inst = (s, args, env = {}) => {
  const p = spawnSync('bash', [s, ...args], { encoding: 'utf8', env: ENV(env), timeout: 120000 });
  return { code: p.status, out: p.stdout + p.stderr };
};
const KEYB64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIBoxBoxBoxBoxBoxBoxBoxBoxBoxBoxBoxBoxBoxBoxBoxB';

test('W158 fix round 2: the install refuses a tree the owner (and so a session) can write, file or folder; --key and --uninstall do not check', () => {
  const s = installer(), src = join(T, 'bp/templates/ops/claude-vm');
  for (const [p, mode] of [['claude-vm-git.sh', 0o644], ['guest/repos.conf', 0o644], ['guest', 0o755], ['.', 0o755], ['pc', 0o755], ['pc/pc-box-sync.sh', 0o755]]) {
    fs.chmodSync(join(src, p), mode);
    const r = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]);
    assert.equal(r.code, 1, `${p}: ${r.out}`);
    assert.match(r.out, /run it from the base clone \(~\/code\/<group>\/selfhost-blueprint-base\), not a checkout sessions can write \(\S+ is writable\)/);
    assert.ok(!fs.existsSync(join(PCR, 'usr/local/lib/pc-box-sync')), `${p}: installed anyway`);
    fs.chmodSync(join(src, p), p.endsWith('.sh') || !p.includes('.') || p === '.' ? 0o555 : 0o444);
  }
  fs.chmodSync(join(src, 'claude-vm-git.sh'), 0o644);
  fs.rmSync(join(PCH, '.ssh'), { recursive: true });
  const k = inst(s, ['--key']);
  assert.equal(k.code, 0, k.out);
});

test('install: the key, the conf from repos.conf (a submodule resolved, a missing repo skipped), the files, the settings entries; uninstall undoes exactly those', () => {
  const s = installer();
  fs.rmSync(join(PCH, '.ssh'), { recursive: true });
  const k = inst(s, ['--key']);
  assert.equal(k.code, 0, k.out);
  assert.match(k.out, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\S+ pc-sync$/m);
  const sub = join(WORK, 'tool');
  fs.mkdirSync(join(WORK, '.git/modules'));
  g(T, 'clone', '-q', '--separate-git-dir', join(WORK, '.git/modules/tool'), pub('tool'), sub);
  w(join(sub, '.git'), 'gitdir: ../.git/modules/tool\n');
  const before = { permissions: { deny: ['Read(~/secret/**)'] }, sandbox: { filesystem: { denyRead: [`${PCH}/.ssh/box-sync`], denyWrite: ['~/x'] } }, other: 1 };
  w(join(PCH, '.claude/settings.json'), JSON.stringify(before, null, 2));
  // checks first: no user systemd, a bad host key, the ping failing
  w(f('sysstate'), 'offline\n');
  assert.match(inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]).out, /systemd user units do not run here \(offline\)/);
  fs.rmSync(f('sysstate'));
  fs.renameSync(join(BIN, 'bwrap'), join(BIN, 'bwrap.ok'));
  exe(join(BIN, 'bwrap'), 'echo "bwrap: No permissions to create new namespace" >&2; exit 1');
  assert.match(inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]).out, /bwrap does not run here: sudo apt install bubblewrap/);
  assert.ok(!fs.existsSync(join(PCR, 'usr/local/lib/pc-box-sync')), 'nothing installed without bwrap');
  fs.renameSync(join(BIN, 'bwrap.ok'), join(BIN, 'bwrap'));
  assert.equal(inst(s, ['box', 'owner', 'ssh-ed25519', 'AAAAB3Nza', HC]).code, 1);
  assert.equal(inst(s, ['box', 'owner', 'ssh-rsa', KEYB64, HC]).code, 2);
  w(f('curl-fail'));
  const nf = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]);
  assert.equal(nf.code, 1, nf.out);
  assert.match(nf.out, /the ping URL did not answer 2xx/);
  assert.doesNotMatch(read(f('systemctl.log')), /enable/);
  fs.rmSync(f('curl-fail'));
  const p = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /skipped gone: no checkout at /);
  assert.match(p.out, /^app: ok \(box main [0-9a-f]{12}\)$/m);
  assert.match(p.out, /^tool: ok \(box main [0-9a-f]{12}\)$/m);
  assert.match(p.out, /pc-box-sync-install: OK: /);
  assert.equal(read(join(PCR, 'etc/pc-box-sync.conf')).split('\n').filter((l) => /^[a-z]+ \//.test(l)).join('\n'),
    `app ${WORK} ${join(WORK, '.git')}\ntool ${sub} ${join(WORK, '.git/modules/tool')}`);
  assert.match(read(join(PCR, 'etc/pc-box-sync.conf')), new RegExp(`^PC_HC_URL=${HC}$`, 'm'));
  assert.equal(read(join(PCR, 'etc/pc-box-sync.known_hosts')), `box-sync ssh-ed25519 ${KEYB64}\n`);
  for (const x of ['usr/local/lib/pc-box-sync/pc-box-sync.sh', 'usr/local/lib/pc-box-sync/claude-vm-git.sh', 'etc/systemd/user/pc-box-sync.timer']) assert.ok(fs.existsSync(join(PCR, x)), x);
  assert.match(read(f('systemctl.log')), /^--user enable --now pc-box-sync\.timer$/m);
  assert.match(read(f('curl.log')), new RegExp(`${HC}/log$`, 'm'));
  const st = JSON.parse(read(join(PCH, '.claude/settings.json')));
  assert.deepEqual(st.sandbox.filesystem.denyRead, [`${PCH}/.ssh/box-sync`, '~/.local/share/pc-box-sync'], 'an equal entry is not added again');
  assert.deepEqual(st.sandbox.filesystem.denyWrite, ['~/x', '~/.local/share/pc-box-sync', '~/.ssh/box-sync', '~/.local/state/pc-box-sync']);
  assert.ok(st.permissions.deny.includes('Read(~/.local/share/pc-box-sync/**)') && st.permissions.deny.includes('Read(~/.ssh/box-sync)'));
  assert.ok(st.permissions.deny.includes('Write(~/.local/state/pc-box-sync/**)') && !st.permissions.deny.includes('Read(~/.local/state/pc-box-sync/**)'));
  // the installed copy runs (its claude-vm-git.sh beside it)
  const r1 = run([], {}, join(PCR, 'usr/local/lib/pc-box-sync/pc-box-sync.sh'));
  assert.equal(r1.code, 0, r1.out);
  // a rerun adds nothing
  assert.match(inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]).out, /settings: nothing to change/);
  const u = inst(s, ['--uninstall']);
  assert.equal(u.code, 0, u.out);
  const after = JSON.parse(read(join(PCH, '.claude/settings.json')));
  assert.deepEqual(after.sandbox.filesystem.denyRead, before.sandbox.filesystem.denyRead);
  assert.deepEqual(after.sandbox.filesystem.denyWrite, ['~/x', '~/.ssh/box-sync'], 'the key\'s protection stays with the key');
  assert.deepEqual(after.permissions.deny, ['Read(~/secret/**)', 'Read(~/.ssh/box-sync)', 'Edit(~/.ssh/box-sync)', 'Write(~/.ssh/box-sync)']);
  assert.equal(after.other, 1);
  assert.ok(!fs.existsSync(join(PCR, 'usr/local/lib/pc-box-sync')) && !fs.existsSync(join(PCR, 'etc/pc-box-sync.conf')));
  assert.ok(fs.existsSync(join(PCH, '.local/share/pc-box-sync/app.git')) && fs.existsSync(join(PCH, '.ssh/box-sync')), 'repos and key kept');
  assert.ok(fs.readdirSync(join(PCH, '.claude')).some((x) => x.startsWith('settings.json.before-pc-box-sync-')));
  assert.match(u.out, /kept: .*pc-box-sync .*box-sync/);
  // a settings file of an unexpected shape: nothing changed
  w(join(PCH, '.claude/settings.json'), '{"sandbox": {"filesystem": {"denyRead": "x"}}}');
  const bad = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /unexpected shape; nothing changed/);
  assert.ok(!fs.existsSync(join(PCR, 'etc/pc-box-sync.conf')));
});

test('fix 5: uninstall waits for a run\'s lock in the data folder', () => {
  const s = installer();
  const DL = join(PCH, '.local/share/pc-box-sync/.lock');
  w(DL);
  const t0 = Date.now();
  const p = spawnSync('bash', ['-c', `{ exec 8>"${DL}"; flock 8; sleep 2; } & sleep 0.5; bash "${s}" --uninstall`], { encoding: 'utf8', env: ENV() });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.ok(Date.now() - t0 >= 1900, 'it waited for the lock');
});

// --- W112 ---
const curlLog = () => read(f('curl.log')).trim().split('\n').filter(Boolean);
const failPings = () => curlLog().filter((l) => l.endsWith(`${HC}/fail`));
// sshClock: the fake ssh, on its first call in a run, moves the run's clock to $FAKE/later (then removes it), marks
// $FAKE/in-ssh and, while $FAKE/hang exists, hangs (a run the unit's timeout will stop).
function sshClock() {
  fs.renameSync(join(BIN, 'ssh'), join(BIN, 'ssh.real'));
  exe(join(BIN, 'ssh'), `[ ! -f "${f('later')}" ] || { cp "${f('later')}" "${f('now')}"; rm -f "${f('later')}"; }
: >"${f('in-ssh')}"
[ ! -f "${f('hang')}" ] || exec sleep 30
exec "${join(BIN, 'ssh.real')}" "$@"`);
}
const health = () => read(ST('health'));

test('W112 crit 1: a failing run with the clock jumping 8 h inside it (the PC asleep) adds no run time; the next counts from the wake', () => {
  conf(undefined, HC);
  let t = 100000;
  w(f('now'), `${t}\n`);
  assert.equal(run().code, 0);
  sshClock();
  w(f('down'));
  w(f('now'), `${(t += 60)}\n`);
  assert.equal(run().code, 1);
  assert.match(health(), /^last 100060 fail 1 failsec 0 sent 0 /);
  w(f('now'), `${(t += 55)}\n`);
  w(f('later'), `${t + 28800}\n`);
  assert.equal(run().code, 1);
  assert.ok(!fs.existsSync(f('later')), 'the jump ran');
  assert.match(health(), new RegExp(`^last ${t + 28800} fail 1 failsec 55 sent 0 `));
  assert.deepEqual(failPings(), [], 'no /fail for a sleep inside a run');
  w(f('now'), `${(t += 28800 + 60)}\n`);
  assert.equal(run().code, 1);
  assert.match(health(), /failsec 115 sent 0 /);
  assert.deepEqual(failPings(), []);
});

test('W112 crit 1: a failing run of RUNMAX (700 s) adds its length; one of 701 s adds only the gap before it', () => {
  conf(undefined, HC);
  let t = 100000;
  w(f('now'), `${t}\n`);
  assert.equal(run().code, 0);
  sshClock();
  w(f('down'));
  w(f('now'), `${(t += 60)}\n`);
  run();
  w(f('now'), `${(t += 60)}\n`);
  w(f('later'), `${(t += 700)}\n`);
  run();
  assert.match(health(), /failsec 760 sent 0 /);
  w(f('now'), `${(t += 60)}\n`);
  w(f('later'), `${t + 701}\n`);
  run();
  assert.match(health(), /failsec 820 sent 0 /);
});

test('W112 crit 1: RUNMAX is the unit\'s TimeoutStartSec plus the default TimeoutStopSec (90 s) plus 10 s', () => {
  const unit = read(join(PCSRC, 'pc-box-sync.service')), sh = read(join(PCSRC, 'pc-box-sync.sh'));
  const m = unit.match(/^TimeoutStartSec=(\d+)(min|s)?$/m);
  assert.ok(m, 'TimeoutStartSec in the unit');
  assert.doesNotMatch(unit, /^Timeout(Stop)?Sec=/m, 'the stop timeout is systemd\'s default');
  // fix round 1: the default KillMode (control-group): mixed or process would leave the script waiting on a child
  assert.doesNotMatch(unit, /^KillMode=(?!control-group$)/m);
  // W112 round 2: another KillSignal would bypass the TERM trap: no record, every 1b test still green
  assert.doesNotMatch(unit, /^KillSignal=(?!SIGTERM$)/m);
  const start = Number(m[1]) * (m[2] === 'min' ? 60 : 1);
  assert.equal(Number((sh.match(/^RUNMAX=(\d+)$/m) || [])[1]), start + 90 + 10);
});

test('W112 1b: runs stopped by SIGTERM (the unit timeout, 10 min each, a minute apart) count: one /fail after an hour, naming the repo', () => {
  conf(undefined, HC);
  let t = 100000;
  w(f('now'), `${t}\n`);
  assert.equal(run().code, 0);
  sshClock();
  w(f('hang'));
  // as systemd does at the timeout: SIGTERM to every process of the run (its session here, its cgroup there)
  const killed = () => {
    fs.rmSync(f('in-ssh'), { force: true });
    const p = spawnSync('bash', ['-c', `setsid bash "${join(PCSRC, 'pc-box-sync.sh')}" >/dev/null 2>&1 & p=$!
for i in $(seq 200); do [ -f "${f('in-ssh')}" ] && break; sleep 0.1; done
[ -f "${f('in-ssh')}" ] || echo "no ssh call"
pkill -TERM -s "$p"; wait "$p"; echo "rc=$?"`], { encoding: 'utf8', env: ENV(), timeout: 60000 });
    return p.stdout.trim();
  };
  // the first failing run counts its own length too (fix round 1): killed at 600 s, it records 600
  w(f('now'), `${(t += 60)}\n`);
  w(f('later'), `${(t += 600)}\n`);
  assert.equal(killed(), 'rc=143');
  assert.match(health(), new RegExp(`^last ${t} fail 1 failsec 600 sent 0 `), 'the killed run is recorded');
  // and its status names the step it stopped in (fix round 1)
  const st = read(ST('status')).split('\n');
  assert.match(st[0], /^last-run \d+ \d+$/);
  assert.ok(st.includes('app out stopped by SIGTERM'), st.join('\n'));
  for (let i = 0; i < 7; i++) {
    w(f('now'), `${(t += 60)}\n`);
    w(f('later'), `${(t += 600)}\n`);
    assert.equal(killed(), 'rc=143');
  }
  const fails = failPings();
  assert.equal(fails.length, 1, `${curlLog().join('\n')}\n${health()}`);
  assert.match(fails[0], /failing for 6\d min \(awake\): exit 143: stopped by SIGTERM during app out \(the unit timeout or a shutdown\);/);
  // 600 s, then 660 s a run: over an hour on the sixth killed run, never before
  assert.match(fails[0], /failing for 65 min /);
});

test('W112 F10: a SIGTERM during a good run\'s ping leaves the run recorded as good', () => {
  conf(undefined, HC);
  w(f('down'));
  w(f('now'), '100000\n');
  assert.equal(run().code, 1);
  assert.match(health(), / fail 1 /);
  fs.rmSync(f('down'));
  exe(join(BIN, 'curl'), `echo "$*" >>"${f('curl.log')}"; kill -TERM "$PPID"`);
  w(f('now'), '100060\n');
  const p = run();
  assert.equal(p.code, 0, p.out);
  assert.match(health(), /^last 100060 fail 0 failsec 0 sent 0 okping 100060 recover 0$/m);
});

test('W112 F8: a T0 in the environment never reaches the count (a run that stops before its start time)', () => {
  conf(undefined, HC);
  fs.renameSync(join(PCH, '.ssh/box-sync'), join(PCH, '.ssh/box-sync.away'));
  w(f('now'), '100000\n');
  assert.equal(run([], { T0: 'abc' }).code, 1);
  w(f('now'), '100060\n');
  assert.equal(run([], { T0: 'abc' }).code, 1);
  assert.match(health(), /^last 100060 fail 1 failsec 60 sent 0 /);
});

test('W112 crit 2: --check refuses what the timer refuses, before the jail, its reason cleaned; a clean repo passes', () => {
  const D = join(WORK, '.git');
  const check = () => { fs.rmSync(f('bwrap.log'), { force: true }); return run(['--check']); };
  const refused = (why, re, undo) => {
    const c = check();
    assert.equal(c.code, 1, `${why}: ${c.out}`);
    assert.match(c.out, new RegExp(`^app: FAIL: ${re.source}`, 'm'), why);
    assert.equal(read(f('bwrap.log')), '', `${why}: the jail ran`);
    assert.doesNotMatch(c.out, /\x1b/, `${why}: a control byte printed`);
    undo();
  };
  let c = check();
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /^app: ok \(box main [0-9a-f]{12}\)$/m);
  w(join(D, 'objects/info/alternates'), ''); // Claude Code's sandbox leaves this one
  c = check();
  assert.equal(c.code, 0, c.out);
  w(join(D, 'objects/info/alternates'), `${join(pub(), 'objects')}\n`);
  refused('alternates', /borrowed objects not read: /, () => fs.rmSync(join(D, 'objects/info/alternates')));
  fs.mkdirSync(join(D, 'reftable'));
  refused('a reftable', /\S+ keeps its refs in a reftable/, () => fs.rmSync(join(D, 'reftable'), { recursive: true }));
  fs.mkdirSync(join(T, 'pcrefs'));
  fs.symlinkSync(join(T, 'pcrefs'), join(D, 'refs/heads/pc'));
  refused('refs/heads/pc a link', /a link or special file under \S+refs\/heads\//, () => fs.rmSync(join(D, 'refs/heads/pc')));
  fs.appendFileSync(join(D, 'packed-refs'), 'not a ref line\n');
  const packed = read(join(D, 'packed-refs'));
  refused('a packed-refs line', /\S+packed-refs has a line git does not write/, () => w(join(D, 'packed-refs'), packed.replace('not a ref line\n', '')));
  fs.rmSync(join(D, 'refs/remotes/box'), { recursive: true, force: true });
  fs.mkdirSync(join(D, 'refs/remotes'), { recursive: true });
  fs.symlinkSync(join(T, 'pcrefs'), join(D, 'refs/remotes/box'));
  refused('refs/remotes/box a link', /\S+refs\/remotes\/box is a link/, () => fs.rmSync(join(D, 'refs/remotes/box')));
  // a tool that prints a session-made file name raw (here a fake head): the FAIL line is cleaned
  const odd = join(D, 'refs/heads/odd\x1b[31m');
  w(odd, 'x\n');
  exe(join(BIN, 'head'), `case "$*" in *odd*) printf 'head: cannot open %s\\n' "$3" >&2; exit 1 ;; esac; exec /usr/bin/head "$@"`);
  refused('a raw control byte in a reason', /head: cannot open \S+refs\/heads\/odd\?\[31m$/, () => { fs.rmSync(odd); fs.rmSync(join(BIN, 'head')); });
  // two repos, one refused: the other is still checked
  const TW = join(PCH, 'code/acme/tool');
  g(T, 'clone', '-q', pub('tool'), TW);
  conf([`app ${WORK} ${D}`, `tool ${TW} ${join(TW, '.git')}`]);
  fs.mkdirSync(join(D, 'reftable'));
  c = check();
  assert.equal(c.code, 1, c.out);
  assert.match(c.out, /^app: FAIL: .* keeps its refs in a reftable/m);
  assert.match(c.out, /^tool: ok \(box main [0-9a-f]{12}\)$/m);
  assert.doesNotMatch(read(f('bwrap.log')), new RegExp(` ${D} `));
});

test('W112 F4: the installer rerun with its arguments read from the installed conf (the owner step\'s line) changes nothing and checks again', () => {
  const s = installer();
  fs.rmSync(join(PCH, '.ssh'), { recursive: true });
  assert.equal(inst(s, ['--key']).code, 0);
  w(join(PCH, '.claude/settings.json'), '{}\n');
  const first = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC]);
  assert.equal(first.code, 0, first.out);
  const E = join(PCR, 'etc');
  const p = spawnSync('bash', ['-c', `"${s}" $(sed -n 's/^BOX=//p' ${E}/pc-box-sync.conf) $(sed -n 's/^BOX_USER=//p' ${E}/pc-box-sync.conf) $(cut -d' ' -f2,3 ${E}/pc-box-sync.known_hosts) $(sed -n 's/^PC_HC_URL=//p' ${E}/pc-box-sync.conf)`],
    { encoding: 'utf8', env: ENV(), timeout: 120000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const out = p.stdout.trim().split('\n');
  assert.equal(out[0], `installed: ${PCR}/usr/local/lib/pc-box-sync, ${E}/pc-box-sync.conf, ${E}/pc-box-sync.known_hosts, ${PCR}/etc/systemd/user/pc-box-sync.{service,timer}`);
  assert.equal(out[1], 'settings: nothing to change');
  assert.match(out[2], /^app: ok \(box main [0-9a-f]{12}\)$/);
  assert.match(out[out.length - 1], /^pc-box-sync-install: OK: the timer runs each minute \(systemctl --user status pc-box-sync\.timer\); undo: \S+ --uninstall$/);
  assert.equal(read(join(E, 'pc-box-sync.known_hosts')), `box-sync ssh-ed25519 ${KEYB64}\n`);
  assert.match(read(join(E, 'pc-box-sync.conf')), new RegExp(`^BOX=box\nBOX_USER=owner\nPC_HC_URL=${HC}$`, 'm'));
});

test('W112 fix round 1: the installer\'s bwrap probe and --check run as the unit does: no new privileges, an empty environment, the unit\'s PATH', () => {
  const s = installer();
  fs.rmSync(join(PCH, '.ssh'), { recursive: true });
  assert.equal(inst(s, ['--key']).code, 0);
  w(join(PCH, '.claude/settings.json'), '{}\n');
  exe(join(BIN, 'setpriv'), `printf '%s|' "$@" >>"${f('setpriv.log')}"; echo >>"${f('setpriv.log')}"; exec /usr/bin/setpriv "$@"`);
  const p = inst(s, ['box', 'owner', 'ssh-ed25519', KEYB64, HC], { LEAK: 'x' });
  assert.equal(p.code, 0, p.out);
  const log = read(f('setpriv.log')).trim().split('\n');
  assert.equal(log.length, 2, log.join('\n'));
  assert.match(log[0], /^--no-new-privs\|bwrap\|--die-with-parent\|/);
  assert.equal(log[1], `--no-new-privs|env|-i|HOME=${PCH}|PATH=${ENV().PATH}|PC_BOX_SYNC_ROOT=${PCR}|${PCR}/usr/local/lib/pc-box-sync/pc-box-sync.sh|--check|`);
  // with no test root, the unit's PATH, never the caller's
  const src = read(s), unit = read(join(PCSRC, 'pc-box-sync.service'));
  const fixed = (src.match(/^P=(\S+)$/m) || [])[1];
  assert.equal(`Environment=PATH=${fixed}`, (unit.match(/^Environment=PATH=.*$/m) || [])[0]);
  assert.match(src, /^\[ -z "\$R" \] \|\| P="\$PATH"$/m);
  assert.match(src, /^setpriv --no-new-privs env -i HOME="\$HOME" PATH="\$P" PC_BOX_SYNC_ROOT="\$R" "\$LIB\/pc-box-sync\.sh" --check \|\| die /m);
});
