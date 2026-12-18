// The W111 rehearsal (plan "Rehearsal (chunk 6)"): the whole branch sync loop, PC -> box -> VM and back, on
// throwaway copies. GitHub is local bare repos (app public through CLAUDE_VM_SYNC_TEST's folder, sub private
// through git@github.com); the PC is a work repo with sub as its submodule-shaped repo (git folder under
// app/.git/modules); the box is BOX_ROOT with its pub and in mirrors; the VM is GUEST_ROOT with the same two.
// A fake ssh runs the real forced commands: vmfetch@ -> vm-git-serve, vmadmin@ -> vm-sync-ops (sudo faked),
// git@github.com -> git upload-pack, owner@box -> box-sync-serve with its pre-receive hook. The real scripts
// run: claude-vm-sync (box timer), pc-box-sync (PC unit), claude-vm-check (box alerts, own fake root). One
// clock ($FAKE/now) drives every date. Every repo plants hooks and config that write $T/pwned if run.
// SYNC_REHEARSAL_OUT=<file> writes the transcript: each line as got, with the plan's line where they differ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const PCSRC = join(VM, 'pc');
const VMIP = '192.168.123.10';
const REPOS = 'acme/app public\nacme/sub private app sub sub\n';
const HC = 'https://hc.example.com/ping/abc';
const B0 = Date.parse('2026-12-09T08:00:00Z') / 1000;

// The plan's expected lines (plan.md, Rehearsal), as written there.
const PLAN = [
  'pc: pc/t1 sent -> box pub pc/t1 = PC tip',
  'box: pc/t1 into the VM -> VM refs/remotes/box/pc/t1 = PC tip',
  'vm: vm/t1 = box/pc/t1 + 1; vm/bad edits .claude/settings.json; vm/old on main~1 (weaker settings); vm/relabel = 1 commit on the PC\'s pc/r, which the PC set to vm/bad\'s held tip',
  'box: vm/t1 passed; vm/bad held (each); vm/old held (tip: differs from main); vm/relabel held (each)',
  'pc: box/vm/t1 present; vm/bad absent (also by sha); review/app/vm/bad.txt holds the diff',
  'github main moves: box pub, VM main (clean) and PC main (clean) at the new sha; submodule repo moved',
  'pc main dirty: "main waits: local changes"; pc main 1 ahead: "main waits: ahead", not reset; vm same',
  'pc .git swapped for one with a filter, insteadOf and sshCommand, mid-run: nothing runs',
  'VM lost box/pc/t1\'s base: recv exit 5, whole bundle, VM refs right',
  'pc pushes main through box-sync-serve: refused; pc/t1 and vm/t1 apart: "diverged t1"',
  'box failures 59 min: no alert; 61 min: one; 62 min: none',
  'pc failures 61 min with a 2 h sleep gap inside: none; 61 min awake: one /fail; recovery: one ping',
];

let T, ROOT, FAKE, BIN, LIBVM, GROOT, GH, H, SD, STD, PCH, PCR, WORK, SUBW;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const vmdir = (repo) => join(GROOT, 'home/claude/code', repo);
const vmgd = (repo) => (repo === 'sub' ? join(vmdir('app'), '.git/modules/sub') : join(vmdir(repo), '.git'));
const pub = (repo = 'app') => join(SD, `pub/${repo}.git`), inn = (repo = 'app') => join(SD, `in/${repo}.git`);
const pwned = () => read(join(T, 'pwned'));
const s12 = (s) => s.slice(0, 12);
const GENV = (x = {}) => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Rehearsal', GIT_AUTHOR_EMAIL: 'r@example.com', GIT_COMMITTER_NAME: 'Rehearsal', GIT_COMMITTER_EMAIL: 'r@example.com', ...x });
// The harness's own git: no hook, fsmonitor, gc or global config (the repos' planted config is only for the scripts).
function gx(dir, args, env = {}) {
  return spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main', '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false', '-c', 'protocol.file.allow=always', '-C', dir, ...args], { encoding: 'utf8', env: GENV(env) });
}
function g(dir, ...args) {
  const p = gx(dir, args);
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const rev = (dir, ref) => gx(dir, ['rev-parse', '-q', '--verify', ref]).stdout.trim();
const has = (dir, sha) => gx(dir, ['cat-file', '-e', sha]).status === 0;
const refs = (dir, prefix) => g(dir, 'for-each-ref', '--format=%(refname) %(objectname)', prefix);
function commit(dir, msg, files = {}) {
  for (const [p, v] of Object.entries(files)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
  g(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}
// branch <work dir> <name> <from> <files>: one commit on a new branch, the checkout back where it was.
function branch(dir, name, from, files) {
  const head = g(dir, 'symbolic-ref', '-q', '--short', 'HEAD');
  g(dir, 'checkout', '-q', '-B', name, from);
  const s = commit(dir, `${name}: work`, files);
  g(dir, 'checkout', '-q', head);
  return s;
}
function ghMove(repo, msg, files) {
  const c = join(T, 'ghwork', repo);
  if (!fs.existsSync(c)) g(T, 'clone', '-q', join(GH, `acme/${repo}.git`), c);
  g(c, 'pull', '-q', '--ff-only');
  const s = commit(c, msg, files);
  g(c, 'push', '-q', 'origin', 'main');
  return s;
}
const tick = (s) => w(f('now'), `${Number(read(f('now'))) + s}\n`);
const setNow = (t) => w(f('now'), `${t}\n`);
function evil(label) { const p = join(T, 'evil', label); exe(p, `echo ${label} >>"${join(T, 'pwned')}"`); return p; }
// plant <git folder> [full]: hooks, and in full also config naming commands (the PC's repos: a session there
// can write all of it; the VM's config is the VM's own business, its hooks and fsmonitor are planted).
function plant(gd, full) {
  fs.mkdirSync(join(gd, 'hooks'), { recursive: true });
  for (const h of ['pre-receive', 'update', 'post-update', 'reference-transaction', 'post-checkout', 'post-merge', 'pre-push', 'pre-auto-gc',
    'post-index-change', 'fsmonitor-watchman']) {
    evil(h);
    fs.copyFileSync(evil(`hook-${h}`), join(gd, 'hooks', h));
    fs.chmodSync(join(gd, 'hooks', h), 0o755);
  }
  let c = `[core]\n\tfsmonitor = ${evil('fsmonitor')}\n\thooksPath = ${join(T, 'evil')}\n[uploadpack]\n\tpackObjectsHook = ${evil('pack-hook')}\n[gc]\n\tauto = 1\n`;
  if (full) {
    w(join(T, 'evil-include'), `[core]\n\tsshCommand = ${evil('include-ssh')}\n\tpager = ${evil('pager')}\n`);
    c += `[core]\n\tsshCommand = ${evil('ssh-cmd')}\n\talternateRefsCommand = ${evil('alt-refs')}\n[include]\n\tpath = ${join(T, 'evil-include')}\n` +
      `[filter "x"]\n\tclean = ${evil('clean')}\n\tsmudge = ${evil('smudge')}\n\tprocess = ${evil('process')}\n` +
      `[diff "x"]\n\ttextconv = ${evil('textconv')}\n\tcommand = ${evil('ext-diff')}\n[url "${join(T, 'nowhere')}/"]\n\tinsteadOf = owner@box:\n`;
  }
  fs.appendFileSync(join(gd, 'config'), c);
}

function setup() {
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-sync-loop-'));
  [ROOT, FAKE, BIN, GROOT, GH, PCR] = ['root', 'fake', 'bin', 'guest', 'gh', 'pcroot'].map((d) => join(T, d));
  H = r('home/owner');
  SD = join(H, '.local/share/claude-vm/sync');
  STD = r('var/lib/selfhost-box/claude-vm-sync');
  PCH = join(T, 'pchome');
  WORK = join(PCH, 'code/acme/app');
  SUBW = join(WORK, 'sub');
  for (const d of ['tmp', 'fake/vm']) fs.mkdirSync(join(T, d), { recursive: true });
  setNow(B0);
  // The box: install's layout (scripts, box-common.sh beside them, the hook folder), the conf, the keys' files.
  LIBVM = join(T, 'lib/claude-vm');
  fs.cpSync(VM, LIBVM, { recursive: true });
  fs.copyFileSync(join(OPS, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  fs.mkdirSync(join(LIBVM, 'sync-hooks'));
  fs.symlinkSync('../box-sync-pre-receive.sh', join(LIBVM, 'sync-hooks/pre-receive'));
  w(join(LIBVM, 'guest/repos.conf'), REPOS);
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner')
    .replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=0'));
  for (const k of ['claude-vm-fetch', 'claude-vm', 'claude-vm-sync-gh-sub']) w(join(H, '.ssh', k), 'not a real key\n');
  fs.mkdirSync(STD, { recursive: true, mode: 0o700 });
  w(join(H, '.gitconfig'), `[core]\n\thooksPath = ${join(T, 'evil')}\n\tfsmonitor = ${evil('box-home-fsmonitor')}\n\tsshCommand = ${evil('box-home-ssh')}\n`);
  // The VM's root
  w(join(GROOT, '.guest-test-root'));
  w(join(GROOT, 'var/lib/claude-vm/setup.sha'), `${'5'.repeat(40)}\n`); // vm-bundle fix round 1 item 3: guest setup done
  w(join(GROOT, 'etc/claude-vm/repos.conf'), REPOS);
  const SERVE = join(LIBVM, 'guest/vm-git-serve.sh'), OPSV = join(LIBVM, 'guest/vm-sync-ops.sh');
  // One ssh for every host. owner@box: $FAKE/down fails it (the PC away); $FAKE/swap replaces the PC's app .git
  // with $T/swap on the PC's push (mid-run). vmadmin@: each vm-sync-ops call and its exit logged in ops.log.
  exe(join(BIN, 'ssh'), `while [ $# -gt 0 ]; do
  case "$1" in -[FiopSlcEJLRDWwbBeIm]) shift 2 ;; -*) shift ;; *) break ;; esac
done
host="$1"; shift; cmd="$*"
echo "$host $cmd" >>"${f('calls.log')}"
case "$host" in
  vmfetch@${VMIP})
    exec env -i "PATH=$PATH" "TMPDIR=${join(T, 'tmp')}" GUEST_ROOT="${GROOT}" "SSH_ORIGINAL_COMMAND=$cmd" bash "${SERVE}" ;;
  vmadmin@${VMIP})
    [[ "$cmd" =~ ^sudo\\ /usr/local/lib/claude-vm/vm-sync-ops\\.sh\\ (.*)$ ]] || { echo "fake vmadmin: refused $cmd" >&2; exit 1; }
    a="\${BASH_REMATCH[1]}"
    env -i "PATH=${join(FAKE, 'vmbin')}:/usr/bin:/bin" "TMPDIR=${join(T, 'tmp')}" GUEST_ROOT="${GROOT}" FAKE="${join(FAKE, 'vm')}" bash "${OPSV}" $a
    rc=$?; echo "$a exit $rc" >>"${f('ops.log')}"; exit $rc ;;
  git@github.com)
    [[ "$cmd" =~ ^git-upload-pack\\ \\'([a-z0-9/.-]+)\\'$ ]] || { echo "fake github: refused $cmd" >&2; exit 1; }
    exec env -i "PATH=$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null upload-pack "${GH}/\${BASH_REMATCH[1]}" ;;
  owner@box)
    [ ! -f "${f('down')}" ] || { echo "ssh: connect to host box port 22: Connection timed out" >&2; exit 255; }
    if [ -f "${f('swap')}" ] && [ "$cmd" = "git-receive-pack 'app'" ]; then
      rm -f "${f('swap')}"; mv "${WORK}/.git" "${WORK}/.git-real" && mv "${join(T, 'swap')}" "${WORK}/.git" || exit 99
    fi
    exec env -i "PATH=$PATH" BOX_ROOT="${ROOT}" HOME="${H}" "SSH_ORIGINAL_COMMAND=$cmd" "CLAUDE_VM_SYNC_TEST=\${CLAUDE_VM_SYNC_TEST:-}" bash "${join(LIBVM, 'box-sync-serve.sh')}" ;;
  *) echo "fake ssh: unknown host $host" >&2; exit 255 ;;
esac`);
  exe(join(BIN, 'virsh'), '[ "$*" = "-r -c qemu:///system domstate claude-vm" ] || exit 9\necho running');
  exe(join(BIN, 'id'), 'case "$1" in -u) echo 1000 ;; -un) echo owner ;; *) echo uid=1000 ;; esac');
  exe(join(BIN, 'getent'), '[ "$1 $2" = "passwd owner" ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"');
  exe(join(BIN, 'pgrep'), 'exit 1');
  exe(join(BIN, 'date'), `for a; do case "$a" in -d*) exec /usr/bin/date "$@" ;; esac; done\nexec /usr/bin/date -d "@$(cat "${f('now')}")" "$@"`);
  exe(join(BIN, 'curl'), `echo "$*" >>"${f('curl.log')}"`);
  // bwrap: the PC unit jails its work-repo git (fix 1); nested namespaces fail in the test sandbox: run it as is
  exe(join(BIN, 'bwrap'), 'while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');
  // The VM's sudo and chown, as claude-vm-sync-vm.test.mjs fakes them
  exe(join(FAKE, 'vmbin/sudo'), `[ "$1 $2 $3 $4 $5" = "-u claude -H /usr/bin/env -i" ] || { echo "sudo stub: unexpected: $*" >&2; exit 99; }
shift 5
e=()
while [[ "$1" == *=* ]]; do case "$1" in HOME=*) ;; *) e+=("$1") ;; esac; shift; done
if [ "$1 $2 $4" = "/bin/sh -c _" ] && [ "$3" = '"$@"; s=$?; sleep 1; exit $s' ]; then shift 4; fi
exec /usr/bin/env -i "\${e[@]}" HOME="${join(FAKE, 'vm')}" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "$@"`);
  exe(join(FAKE, 'vmbin/chown'), 'exit 0');

  // GitHub: app's main is two commits, the second making .claude/settings.json stricter; sub one commit.
  const sa = join(T, 'seed/app'), ss = join(T, 'seed/sub');
  g(T, 'init', '-q', sa);
  commit(sa, 'app: one', { 'readme.txt': 'app\n', '.claude/settings.json': '{ "sandbox": { "enabled": false } }\n' });
  commit(sa, 'app: settings stricter', { '.claude/settings.json': '{ "sandbox": { "enabled": true } }\n' });
  g(T, 'init', '-q', ss);
  commit(ss, 'sub: one', { 'readme.txt': 'sub\n' });
  for (const [s, n] of [[sa, 'app'], [ss, 'sub']]) g(T, 'clone', '-q', '--bare', s, join(GH, `acme/${n}.git`));
  // The VM: app cloned, sub as app's submodule (its git folder under app/.git/modules); origin is GitHub.
  g(T, 'clone', '-q', join(GH, 'acme/app.git'), vmdir('app'));
  fs.mkdirSync(join(vmdir('app'), '.git/modules'));
  g(T, 'clone', '-q', '--separate-git-dir', vmgd('sub'), join(GH, 'acme/sub.git'), vmdir('app/sub'));
  plant(vmgd('app'), false);
  plant(vmgd('sub'), false);
  // The PC: the same shape under ~/code, its root (/etc), key and pinned host key; sub's HEAD detached as a
  // superproject leaves it.
  g(T, 'clone', '-q', join(GH, 'acme/app.git'), WORK);
  fs.mkdirSync(join(WORK, '.git/modules'));
  g(T, 'clone', '-q', '--separate-git-dir', join(WORK, '.git/modules/sub'), join(GH, 'acme/sub.git'), SUBW);
  g(SUBW, 'checkout', '-q', '--detach');
  plant(join(WORK, '.git'), true);
  plant(join(WORK, '.git/modules/sub'), true);
  w(join(PCH, '.gitconfig'), `[core]\n\thooksPath = ${join(T, 'evil')}\n\tsshCommand = ${evil('pc-home-ssh')}\n\tfsmonitor = ${evil('pc-home-fsmonitor')}\n`);
  w(join(PCR, '.pc-test-root'));
  w(join(PCR, 'etc/pc-box-sync.known_hosts'), 'box-sync ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake\n');
  w(join(PCR, 'etc/pc-box-sync.conf'), ['BOX=box', 'BOX_USER=owner', `PC_HC_URL=${HC}`, `app ${WORK} ${join(WORK, '.git')}`,
    `sub ${SUBW} ${join(WORK, '.git/modules/sub')}`, ''].join('\n'));
  w(join(PCH, '.ssh/box-sync'), 'not a real key\n');
}

function box() {
  const p = spawnSync('bash', [join(LIBVM, 'claude-vm-sync.sh')], { encoding: 'utf8', timeout: 300000,
    env: { PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: ROOT, TZ: 'UTC', LC_ALL: 'C', HOME: H, TMPDIR: join(T, 'tmp'), CLAUDE_VM_SYNC_TEST: `30 120 ${GH}` } });
  return { code: p.status, out: p.stdout + p.stderr, last: p.stdout.trim().split('\n').pop() };
}
function boxOk() {
  const b = box();
  assert.equal(b.code, 0, b.out);
  assert.match(b.last, /^claude-vm-sync: OK: 2 repo\(s\) in \d+ s$/);
  return b;
}
function pc() {
  const p = spawnSync('bash', [join(PCSRC, 'pc-box-sync.sh')], { encoding: 'utf8', timeout: 300000,
    env: { PATH: `${BIN}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: PCH, PC_BOX_SYNC_ROOT: PCR, LC_ALL: 'C', TMPDIR: join(T, 'tmp') } });
  return { code: p.status, out: p.stdout + p.stderr, last: p.stdout.trim().split('\n').pop() };
}
function pcOk() {
  const p = pc();
  assert.equal(p.code, 0, p.out);
  assert.match(p.last, /^pc-box-sync: OK: 2 repo\(s\) in \d+ s$/);
  return p;
}
const bstat = (repo = 'app') => read(join(STD, repo));
const pstat = () => read(join(PCH, '.local/state/pc-box-sync/status'));
const review = (p) => join(PCH, '.local/state/pc-box-sync/review', p);
// The harness's own repo talking to the box as the PC does (the PC key's forced command); never the work repo.
const X = () => join(T, 'x');
const xgit = (...args) => gx(X(), args, { GIT_SSH_COMMAND: join(BIN, 'ssh'), PATH: `${BIN}:/usr/bin:/bin` });

// claude-vm-check in its own fake root (claude-vm-check.test.mjs's fakes, cut to what it calls), reading the
// box's status files as the sync wrote them.
const ALLOWED = 'bash sh env cat sed cut mkdir rm mv flock readlink dirname grep cp awk stat head tail sort tr paste ls timeout gzip wc mktemp touch basename python3'.split(' ');
let CK;
function checkRoot() {
  CK = join(T, 'check');
  const cb = join(CK, 'bin'), ca = join(CK, 'allow'), cr = (p) => join(CK, 'root', p), cf = (p) => join(CK, 'fake', p);
  const fakes = {
    id: 'case "${1:-}" in -un) echo root ;; *) echo 0 ;; esac',
    getent: '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"',
    date: 'for a; do case "$a" in -d*) exec /usr/bin/date "$@" ;; esac; done; exec /usr/bin/date -d "@$(cat "$FAKE/clock")" "$@"',
    sleep: 'echo $(($(cat "$FAKE/clock") + ${1%%[!0-9]*})) >"$FAKE/clock"',
    pgrep: 'exit 1',
    logger: 'shift 2; [ "$1" != -- ] || shift; echo "$*" >>"$FAKE/journal"',
    curl: 'echo "curl $*" >>"$FAKE/log"; for a; do case "$a" in @*) cat "${a#@}" >>"$FAKE/sent" ;; esac; done',
    systemctl: `case "$1" in
  show) [ "$3" != LoadState ] || echo loaded; [ "$3" != ActiveState ] || echo inactive ;;
  is-active) echo active ;;
  is-enabled) echo enabled ;;
  *) echo "systemctl $*" >>"$FAKE/log" ;;
esac`,
    ip: 'case "$*" in "-4 route show default") echo "default via 192.168.1.1 dev wlp1s0 proto dhcp src 192.168.1.20 metric 600" ;; *) exit 1 ;; esac',
    ping: 'exit 0',
    nmcli: '[ "$1" != -t ] || echo "wlp1s0:connected"',
    networkctl: '[ "$1" != list ] || echo "3 wlp1s0 wlan routable configured"',
    virsh: '[ "$1" != -c ] || shift 2; case "$1" in domstate) echo running ;; dominfo | list) exit 0 ;; *) exit 1 ;; esac',
    dig: 'echo 203.0.113.7',
    tailscale: 'exit 1',
    'claude-vm-wall': 'exit 0',
    'claude-vm': 'case "$1" in status) exit 0 ;; wall-check) echo "wall-check: PASS" ;; guest-wall) echo "guest wall: loaded" ;; esac',
  };
  for (const [n, body] of Object.entries(fakes)) exe(join(cb, n), body);
  fs.mkdirSync(ca, { recursive: true });
  for (const c of ALLOWED) fs.symlinkSync(spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim(), join(ca, c));
  w(cr('.box-test-root'));
  w(cr('etc/selfhost-box/box.conf'), 'BOX_HC_UPDATES_URL=https://hc.example/ping/x\n');
  w(cr('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=.*$/m, 'OWNER_USER=owner'));
  w(cr('proc/uptime'), '36000.42 1000.00\n');
  w(cr('proc/sys/kernel/random/boot_id'), 'boot-1\n');
  w(cr('sys/class/net/wlp1s0/phy80211'));
  w(cr('var/lib/selfhost-box/claude-vm-wan4'), '203.0.113.7\n');
  w(cr('sys/fs/cgroup/machine.slice/memory.events'), 'low 0\nhigh 4\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n');
  fs.mkdirSync(cf('.'), { recursive: true });
}
// check: the box's status files copied as they are, then claude-vm-check at the shared clock; the sync's
// direction alerts it sent.
function check() {
  const d = join(CK, 'root/var/lib/selfhost-box/claude-vm-sync');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const n of fs.readdirSync(STD)) if (fs.statSync(join(STD, n)).isFile()) fs.copyFileSync(join(STD, n), join(d, n));
  w(join(CK, 'fake/clock'), read(f('now')));
  const p = spawnSync(join(CK, 'allow/bash'), [join(VM, 'claude-vm-check.sh')], { encoding: 'utf8', timeout: 60000,
    env: { PATH: `${join(CK, 'bin')}:${join(CK, 'allow')}`, BOX_ROOT: join(CK, 'root'), FAKE: join(CK, 'fake'), TZ: 'UTC', LC_ALL: 'C', HOME: '/nonexistent', TMPDIR: join(T, 'tmp') } });
  const n = (read(join(CK, 'fake/sent')).match(/the sync's gh direction has failed for over an hour in app /g) || []).length;
  return { out: p.stdout + p.stderr, n };
}

test('the rehearsal: PC -> box -> VM and back, held branches, main moves, a swapped .git, a lost base, refusals, alerts', { timeout: 900000 }, () => {
  setup();
  const L = [];
  let step = 0, fails = 0;
  // say <got> [<why the plan's text differs>]: line <step>'s transcript, the plan's line beside it when apart.
  const say = (got, why) => {
    L.push(`${step} ${got}`);
    if (why) { L.push(`  plan: ${PLAN[step - 1]}`, `  differs: ${why}`); fails++; }
  };
  try {
    // A first box run makes the mirrors (pub, in) and takes GitHub's main; the VM is current.
    boxOk();
    const M1 = rev(pub(), 'refs/heads/main');
    assert.equal(M1, rev(join(GH, 'acme/app.git'), 'main'));
    // Hooks planted in the box's own mirrors: mirror_reset clears them and box-sync-serve runs root's hook only.
    plant(pub(), false);
    plant(inn(), false);

    step = 1;
    g(WORK, 'checkout', '-q', '-b', 'pc/t1', 'main');
    const T1 = commit(WORK, 'pc/t1: work', { 'src/t1.txt': 'pc t1\n' });
    pcOk();
    assert.equal(rev(pub(), 'refs/heads/pc/t1'), T1);
    assert.match(pstat(), /^app out ok$/m);
    say(`pc: pc/t1 sent -> box pub pc/t1 = PC tip (${s12(T1)})`);

    step = 2;
    boxOk();
    assert.equal(rev(vmdir('app'), 'refs/remotes/box/pc/t1'), T1);
    say(`box: pc/t1 into the VM -> VM refs/remotes/box/pc/t1 = PC tip (${s12(T1)})`);

    step = 3;
    const V1 = branch(vmdir('app'), 'vm/t1', 'refs/remotes/box/pc/t1', { 'src/vm1.txt': 'vm t1\n' });
    const BAD = branch(vmdir('app'), 'vm/bad', 'main', { '.claude/settings.json': '{ "sandbox": { "enabled": false } }\n', 'src/bad.txt': 'x\n' });
    const OLD = branch(vmdir('app'), 'vm/old', 'main~1', { 'src/old.txt': 'old\n' });
    boxOk(); // run A: t1 passes, bad and old held
    // The PC side sets pc/r to bad's held tip: fetched from held/app with the PC key, pushed as pc/r.
    g(T, 'init', '-q', X());
    let x = xgit('fetch', '-q', 'owner@box:held/app', 'refs/held/bad:refs/heads/r');
    assert.equal(x.status, 0, x.stderr);
    x = xgit('push', '-q', 'owner@box:app', `${BAD}:refs/heads/pc/r`);
    assert.equal(x.status, 0, x.stderr);
    boxOk(); // run B: pc/r into the VM
    assert.equal(rev(vmdir('app'), 'refs/remotes/box/pc/r'), BAD);
    const REL = branch(vmdir('app'), 'vm/relabel', 'refs/remotes/box/pc/r', { 'src/relabel.txt': 'relabel\n' });
    say('vm: vm/t1 = box/pc/t1 + 1; vm/bad edits .claude/settings.json; vm/old on main~1 (weaker settings); vm/relabel = 1 commit on the PC\'s pc/r, which the PC set to vm/bad\'s held tip');

    step = 4;
    boxOk(); // run C: relabel gated
    assert.equal(rev(pub(), 'refs/heads/vm/t1'), V1);
    for (const n of ['bad', 'old', 'relabel']) assert.equal(rev(pub(), `refs/heads/vm/${n}`), '', `vm/${n} is not in pub`);
    assert.match(bstat(), new RegExp(`^held vm/bad ${BAD} each `, 'm'));
    assert.match(bstat(), new RegExp(`^held vm/old ${OLD} tip differs from main: \\.claude/settings\\.json: a trust folder \\(\\.claude\\)$`, 'm'));
    assert.match(bstat(), new RegExp(`^held vm/relabel ${REL} each `, 'm'));
    say(`box: vm/t1 passed; vm/bad held (each); vm/old held (tip: differs from main); vm/relabel held (each) [${bstat().split('\n').filter((l) => l.startsWith('held ')).map((l) => l.split(' ').slice(0, 4).join(' ').replace(/[0-9a-f]{40}/, (s) => s12(s))).join('; ')}]`);

    step = 5;
    pcOk();
    assert.equal(rev(WORK, 'refs/remotes/box/vm/t1'), V1);
    assert.equal(refs(WORK, 'refs/remotes/box/vm/'), `refs/remotes/box/vm/t1 ${V1}`);
    for (const s of [BAD, OLD, REL]) assert.ok(!has(WORK, s), `${s} is in the work repo`);
    assert.equal(rev(pub(), 'refs/heads/pc/r'), '', 'the PC prunes pc/r (only its own pc/* stay)');
    // by sha: the box's app (pub) does not have it and the held repo is never served under 'app'
    fs.rmSync(X(), { recursive: true, force: true });
    g(T, 'init', '-q', X());
    x = xgit('fetch', '-q', 'owner@box:app', BAD);
    assert.notEqual(x.status, 0, 'bad fetched by sha from owner@box:app');
    assert.ok(!has(X(), BAD));
    const rv = read(review('app/bad.txt'));
    assert.match(rv, new RegExp(`^held vm/bad ${BAD} main ${M1}\n`));
    assert.match(rv, /\.claude\/settings\.json/);
    assert.match(rv, /^\+\{ "sandbox": \{ "enabled": false \} \}$/m, 'the flagged path\'s patch');
    assert.ok(fs.existsSync(review('app/old.txt')) && fs.existsSync(review('app/relabel.txt')));
    for (const n of ['bad', 'old', 'relabel']) assert.match(pstat(), new RegExp(`^app held-branch vm/${n} [0-9a-f]{40}$`, 'm'));
    say(`pc: box/vm/t1 present; vm/bad absent (also by sha: "${(x.stderr.trim().split('\n').pop() || '').slice(0, 80)}"); review/app/bad.txt holds the diff`,
      'the review text is review/<repo>/<branch without vm/>.txt (pc-box-sync.sh held(), lines 181-199); the code is right, the plan\'s path was a sketch');

    step = 6;
    const M2 = ghMove('app', 'github moves', { 'src/m2.txt': 'm2\n' });
    const S2 = ghMove('sub', 'github moves sub', { 'm2.txt': 'm2\n' });
    const subMain0 = rev(join(WORK, '.git/modules/sub'), 'refs/heads/main');
    boxOk();
    assert.equal(rev(pub(), 'refs/heads/main'), M2);
    assert.equal(rev(pub('sub'), 'refs/heads/main'), S2);
    assert.equal(rev(vmdir('app'), 'refs/heads/main'), M2, 'the VM\'s checked-out clean main moves');
    assert.equal(g(vmdir('app'), 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(rev(vmgd('sub'), 'refs/remotes/origin/main'), S2);
    assert.match(read(f('ops.log')), new RegExp(`^main sub ${S2} exit 0$`, 'm'));
    const p6 = pcOk();
    assert.equal(rev(WORK, 'refs/heads/main'), M2);
    assert.equal(rev(join(WORK, '.git/modules/sub'), 'refs/heads/main'), S2);
    assert.match(pstat(), new RegExp(`^app main ok moved ${s12(M1)} -> ${s12(M2)}$`, 'm'));
    assert.match(pstat(), new RegExp(`^sub main ok moved ${s12(subMain0)} -> ${s12(S2)}$`, 'm'));
    assert.ok(p6);
    say(`github main moves: box pub, VM main (checked out, clean) and PC main (checked out nowhere) at the new sha (${s12(M2)}); submodule repo: box pub and PC main moved, VM fetched (${s12(S2)})`,
      'the PC moves only a main checked out nowhere (no work tree written; chunk 5\'s call), and the VM only fetches a submodule (vm-sync-ops.sh line 109: repos.conf\'s 5th field); behavior as designed');

    step = 7;
    const M3 = ghMove('app', 'github moves again', { 'src/m3.txt': 'm3\n' });
    w(join(vmdir('app'), 'readme.txt'), 'dirty\n');
    boxOk();
    assert.match(bstat(), /^main-wait local changes$/m);
    assert.equal(rev(vmdir('app'), 'refs/heads/main'), M2);
    g(vmdir('app'), 'checkout', '-q', '--', 'readme.txt');
    const VA = commit(vmdir('app'), 'vm main ahead', { 'src/vmahead.txt': 'ahead\n' });
    boxOk();
    assert.match(bstat(), /^main-wait ahead \(main holds commits origin\/main lacks\)$/m);
    assert.equal(rev(vmdir('app'), 'refs/heads/main'), VA, 'the VM\'s main is not reset');
    g(vmdir('app'), 'reset', '-q', '--hard', M2);
    // The PC: app's main checked out with a local change; sub's main one commit ahead of the box's.
    g(WORK, 'checkout', '-q', 'main');
    w(join(WORK, 'readme.txt'), 'dirty\n');
    g(SUBW, 'checkout', '-q', 'main');
    const SA = commit(SUBW, 'pc sub ahead', { 'ahead.txt': 'a\n' });
    g(SUBW, 'checkout', '-q', '--detach');
    pcOk();
    assert.match(pstat(), /^app main ok behind box main: a session runs git merge --ff-only box\/main$/m);
    assert.equal(rev(WORK, 'refs/heads/main'), M2);
    assert.equal(read(join(WORK, 'readme.txt')), 'dirty\n');
    assert.equal(rev(WORK, 'refs/remotes/box/main'), M3);
    assert.match(pstat(), /^sub main ok waits: ahead of box main \(or apart from it\)$/m);
    assert.equal(rev(join(WORK, '.git/modules/sub'), 'refs/heads/main'), SA, 'not reset');
    g(WORK, 'checkout', '-q', '--', 'readme.txt');
    g(WORK, 'checkout', '-q', 'pc/t1');
    say('pc main checked out, dirty: "behind box main: a session runs git merge --ff-only box/main"; pc main 1 ahead: "waits: ahead of box main (or apart from it)", not reset; vm dirty: "main-wait local changes"; vm 1 ahead: "main-wait ahead (main holds commits origin/main lacks)", not reset',
      'settled before chunk 6: the PC never reads its tree, so a dirty or checked-out main says "behind box main: ..."; the VM\'s status line is "main-wait <why>" (claude-vm sync-status shows "main waits in the VM: <why>")');

    step = 8;
    g(T, 'clone', '-q', '--bare', WORK, join(T, 'swap'));
    const sc = join(T, 'swap/config');
    w(sc, read(sc).replace(/bare = true/, 'bare = false'));
    plant(join(T, 'swap'), true);
    w(join(T, 'swap/info/attributes'), '* filter=x diff=x\n');
    w(join(WORK, '.gitattributes'), '* filter=x diff=x\n');
    w(f('swap'));
    const p8 = pc();
    assert.ok(!fs.existsSync(f('swap')), 'the swap happened');
    assert.ok(fs.existsSync(join(WORK, '.git-real')));
    assert.equal(pwned(), '', 'a planted command ran');
    // app's out ran before the swap; its in then found another folder at .git (r2 fix 1, the dev:ino pin): no
    // jailed git ran there, held and main skipped. sub's git folder went away with the old .git (its modules/),
    // so sub fails, named, nothing written for it.
    assert.equal(p8.code, 1, p8.out);
    assert.equal(p8.last, 'pc-box-sync: FAIL: app in,sub out,sub in (~/.local/state/pc-box-sync/status)');
    assert.match(pstat(), /^app out ok$/m);
    const GD = join(WORK, '.git');
    assert.ok(pstat().split('\n').includes(`app in fail cannot read ${GD}/objects: pc-box-sync: ${GD} changed during the run`), pstat());
    for (const d of ['held', 'main']) assert.match(pstat(), new RegExp(`^app ${d} skipped \\(in failed\\)$`, 'm'));
    assert.match(pstat(), new RegExp(`^sub out fail no git folder at ${join(WORK, '.git/modules/sub')}$`, 'm'));
    assert.notEqual(rev(GD, 'refs/remotes/box/main'), M3, 'nothing written into the swapped folder');
    fs.rmSync(join(WORK, '.gitattributes'));
    fs.rmSync(join(WORK, '.git'), { recursive: true });
    fs.renameSync(join(WORK, '.git-real'), join(WORK, '.git'));
    say(`pc .git swapped for one with a filter, insteadOf and sshCommand, mid-run: nothing runs (app's in stopped: the folder at .git changed during the run, the dev:ino pin; nothing ran or was written there; sub failed, named, as its git folder left with the old .git: ${p8.last})`);

    step = 9;
    const T1B = commit(WORK, 'pc/t1: more', { 'src/t1b.txt': 'more\n' });
    const T2A = branch(WORK, 'pc/t2', 'main', { 'src/t2a.txt': 'a\n' });
    g(WORK, 'checkout', '-q', 'pc/t2');
    const T2 = commit(WORK, 'pc/t2: two', { 'src/t2.txt': 'b\n' });
    g(WORK, 'checkout', '-q', 'pc/t1');
    pcOk();
    assert.equal(rev(pub(), 'refs/heads/pc/t1'), T1B);
    assert.equal(rev(pub(), 'refs/heads/pc/t2'), T2);
    // A VM session points box/pc/t1 at a commit the VM lacks and pub has: the box takes it as a base.
    assert.ok(!has(vmdir('app'), T2A));
    w(join(vmgd('app'), 'refs/remotes/box/pc/t1'), `${T2A}\n`);
    w(f('ops.log'), '');
    boxOk();
    const recv = read(f('ops.log')).split('\n').filter((l) => l.startsWith('recv app '));
    assert.deepEqual(recv, ['recv app 200 exit 5', 'recv app 200 exit 0']);
    assert.equal(refs(vmdir('app'), 'refs/remotes/box/'), `refs/remotes/box/pc/t1 ${T1B}\nrefs/remotes/box/pc/t2 ${T2}`);
    say(`VM lost box/pc/t1's base: recv exit 5, whole bundle, VM refs right (${recv.join(', then ')})`);

    step = 10;
    const pm = rev(pub(), 'refs/heads/main');
    x = xgit('fetch', '-q', 'owner@box:app', 'refs/heads/pc/t2:refs/heads/t2');
    assert.equal(x.status, 0, x.stderr);
    x = xgit('push', 'owner@box:app', `+${T2}:refs/heads/main`);
    assert.notEqual(x.status, 0);
    const why = x.stderr.split('\n').find((l) => l.includes('box-sync-pre-receive: refused')) || '';
    assert.match(why, /box-sync-pre-receive: refused: the box takes only refs\/heads\/pc\/<name> from the PC \(not refs\/heads\/main\)/);
    assert.equal(rev(pub(), 'refs/heads/main'), pm);
    assert.match(bstat(), /^diverged t1$/m);
    say(`pc pushes main through box-sync-serve: refused ("${why.replace(/^remote: /, '').trim()}"); pc/t1 and vm/t1 apart: "diverged t1"`);

    step = 11;
    checkRoot();
    fs.renameSync(join(GH, 'acme/app.git'), join(GH, 'acme/app.git.off'));
    const C0 = B0 + 3600;
    const sync11 = (min) => { setNow(C0 + min * 60); const b = box(); assert.equal(b.code, 1, b.out); assert.match(b.last, /FAIL: 1 direction\(s\) failing: app:gh /); };
    sync11(0);
    assert.match(bstat(), new RegExp(`^dir gh fail ${C0} ${C0} cannot read acme/app on GitHub$`, 'm'));
    const got = [];
    for (const m of [59, 61, 62]) { sync11(m); got.push(check().n); }
    assert.match(bstat(), new RegExp(`^dir gh fail ${C0} ${C0 + 62 * 60} `, 'm'));
    assert.deepEqual(got, [0, 1, 1], `alerts after 59, 61, 62 min: ${got}`);
    fs.renameSync(join(GH, 'acme/app.git.off'), join(GH, 'acme/app.git'));
    say(`box failures 59 min: no alert; 61 min: one; 62 min: none (sent so far: ${got.join(', ')})`);

    step = 12;
    w(f('curl.log'), '');
    w(f('down'));
    const P0 = C0 + 2 * 3600;
    const failPings = () => read(f('curl.log')).split('\n').filter((l) => l.endsWith(`${HC}/fail`)).length;
    const oks = () => read(f('curl.log')).split('\n').filter((l) => l.includes('--data-raw pc-box-sync: OK ')).length;
    const pcFail = (t) => { setNow(t); const p = pc(); assert.equal(p.code, 1, p.out); };
    // 30 min awake (4-min runs), a 2 h sleep, 28 min awake: 3 h 58 min since the first failure, 58 min awake.
    let t = P0;
    for (; t <= P0 + 30 * 60; t += 240) pcFail(t);
    t += 2 * 3600;
    const t2 = t;
    for (; t <= t2 + 28 * 60; t += 240) pcFail(t);
    const at58 = failPings();
    // 3 more runs: 61 min awake and on
    for (let i = 0; i < 3; i++, t += 240) pcFail(t);
    const at61 = failPings();
    for (let i = 0; i < 3; i++, t += 240) pcFail(t);
    const after = failPings();
    fs.rmSync(f('down'));
    setNow(t);
    pcOk();
    setNow(t + 60);
    pcOk();
    assert.deepEqual([at58, at61, after, oks()], [0, 1, 1, 1], read(f('curl.log')));
    assert.match(read(join(PCH, '.local/state/pc-box-sync/health')), /^last \d+ fail 0 failsec 0 sent 0 okping \d+ recover 0\n$/);
    say(`pc failures 61 min with a 2 h sleep gap inside: none; 61 min awake: one /fail; recovery: one ping (curl: ${read(f('curl.log')).trim().split('\n').map((l) => l.split(' ').pop()).join(', ')})`);
    step = 0;
  } finally {
    const pw = pwned();
    L.push(`pwned: ${pw === '' ? 'empty' : pw.trim().split('\n').join(', ')}`);
    if (step) L.push(`rehearsal: FAIL at line ${step}`);
    else L.push(`rehearsal: PASS (12 of 12; ${12 - fails} as the plan words them, ${fails} worded as the code does: see "differs")`);
    if (process.env.SYNC_REHEARSAL_OUT) fs.writeFileSync(process.env.SYNC_REHEARSAL_OUT, L.join('\n') + '\n');
    fs.rmSync(T, { recursive: true, force: true });
  }
  assert.equal(pwned(), '');
});
