// Tests for templates/ops/claude-vm/repo-keys.sh (kumo-vm part A): a new repo's keys looked at before an install takes
// the list (check), the clones (cloned), the to-do copies after them (copies), a repo left out of one run (without).
// Real: repo-keys.sh with claude-vm.sh sync-keys, claude-push.py keys and the guest's guest-common.sh, ssh-keygen, git.
// Fake: ssh (the VM, and GitHub: per repo the public keys it holds and whether each may write), sudo, runuser, id,
// getent, systemctl. BOX_ROOT, GUEST_ROOT and claude-push's --test-root prefix every path. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import * as k from './claude-vm-pushgate-kit.mjs';

const VM = join(k.HERE, 'claude-vm');
const T = fs.mkdtempSync(join(tmpdir(), 'repo-keys-'));
test.after(() => fs.rmSync(T, { recursive: true, force: true }));
const read = (p) => fs.readFileSync(p, 'utf8');
const ls = (p) => (fs.existsSync(p) ? fs.readdirSync(p).sort() : []);
const LIST = read(join(VM, 'guest/repos.conf')), TODO = read(join(VM, 'guest/todo.conf'));
const ROWS = LIST.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0].split('/')[1]);
const PRIV = LIST.split('\n').filter((l) => / private( |$)/.test(l) && !l.startsWith('#')).map((l) => l.split(/\s+/)[0].split('/')[1]);
const SLUG = (r) => LIST.split('\n').map((l) => l.split(/\s+/)[0]).find((s) => s.endsWith(`/${r}`));
const noKumo = (t) => t.split('\n').filter((l) => !/^(\S+\/)?kumo/.test(l)).join('\n');
const main = '0123456789abcdef0123456789abcdef01234567';
const wrap = (body) => `#!/bin/bash\n${body}\n`;

// GitHub: $F/gh/<repo> holds lines "<public key body> ro|rw"; $F/down: no answer at all; $F/hang-receive: a push
// offer dropped by the network (255), so nobody can tell whether the key writes.
const SSH = `F=__F__ B=__B__ G=__G__
printf '%s\\n' "$*" >>"$F/ssh.log"
last="\${!#}"
case "$*" in
  *vmadmin@*)
    [ ! -f "$F/vm-down" ] || { echo "ssh: connect to host port 22: No route to host" >&2; exit 255; }
    case "$last" in
      "cat /var/lib/claude-vm/setup.sha" | setup.sha) cat "$G/var/lib/claude-vm/setup.sha" ;;
      "sudo /usr/local/lib/claude-vm/vm-sync-ops.sh todo-state") cat "$F/todo-state" ;;
      "sudo /bin/bash -s -- "*) [ ! -f "$F/vm-cut" ] || exec head -c 0
        PATH="$F/gbin:$PATH" GUEST_ROOT="$G" exec /bin/bash -s -- \${last#"sudo /bin/bash -s -- "} ;;
      *) case "$*" in *" cat /var/lib/claude-vm/setup.sha") cat "$G/var/lib/claude-vm/setup.sha" ;; *) echo "ssh fake: $last" >&2; exit 99 ;; esac ;;
    esac; exit ;;
esac
key="" cfg=""
a=("$@"); for ((i = 0; i < \${#a[@]}; i++)); do case "\${a[$i]}" in -i) key="\${a[$((i + 1))]}" ;; -F) cfg="\${a[$((i + 1))]}" ;; esac; done
if [ "$cfg" != /dev/null ]; then # the VM: the temp config, copied for the test with its folder's mode
  cp "$cfg" "$F/cfg-$(basename "$cfg")"; stat -c '%a' "$(dirname "$cfg")" "$cfg" | paste -sd' ' - >>"$F/cfg-modes"
  key="$G$(awk '/IdentityFile/ { print $2 }' "$cfg")"
fi
repo="\${last#*/}" repo="\${repo%%.git*}"
[ ! -f "$F/down" ] || { echo "ssh: connect to host ssh.github.com port 443: Connection timed out" >&2; exit 255; }
right="$(awk -v k="$(cut -d' ' -f2 "$key.pub")" '$1 == k { print $2 }' "$F/gh/$repo" 2>/dev/null)"
[ -n "$right" ] || { echo "git@github.com: Permission denied (publickey)." >&2; exit 255; }
adv() { printf '003d${main} refs/heads/main\\n0000'; }
case "$last" in
  git-upload-pack*) adv; cat >/dev/null ;;
  git-receive-pack*) [ ! -f "$F/hang-receive" ] || { echo "Connection reset by peer" >&2; exit 255; }
    [ ! -f "$F/other-refusal" ] || [ "$right" = rw ] || { echo "ERROR: This repository is archived so it is read-only." >&2; exit 1; }
    [ "$right" = rw ] || { echo "ERROR: The key you are authenticating with has been marked as read only." >&2; exit 1; }; adv ;;
esac`;

function world({ old = noKumo(LIST), pushgate = 'on', cloned = PRIV.filter((r) => !r.startsWith('kumo')) } = {}) {
  const B = k.makeRoot(T), F = join(B, 'fake'), G = join(B, 'guest'), src = join(B, 'home/owner/claude-vm-src');
  const put = (p, text, mode = 0o644) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, text); fs.chmodSync(p, mode); };
  fs.cpSync(VM, src, { recursive: true, filter: (p) => !p.endsWith('/pc') });
  put(join(B, 'repos.conf'), LIST); // claude-push.py's list under a test root
  for (const d of ['run', 'var/lib']) fs.mkdirSync(join(B, d, 'selfhost-box'), { recursive: true });
  put(join(B, 'usr/local/lib/selfhost-box/box-common.sh'), read(join(k.HERE, 'box/box-common.sh')));
  if (old !== null) put(join(B, 'usr/local/lib/selfhost-box/claude-vm/guest/repos.conf'), old);
  put(join(B, 'etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner').replace(/^PUSHGATE=off$/m, `PUSHGATE=${pushgate}`));
  fs.mkdirSync(join(B, 'home/owner/.ssh'), { recursive: true, mode: 0o700 });
  put(join(G, '.guest-test-root'), '');
  put(join(G, 'usr/local/lib/claude-vm/guest-common.sh'), read(join(VM, 'guest/guest-common.sh')));
  put(join(G, 'var/lib/claude-vm/setup.sha'), `${'e'.repeat(64)}\n`);
  fs.mkdirSync(join(G, 'run'));
  for (const r of cloned) put(join(G, 'var/lib/claude-vm/clones', r), '');
  put(join(G, 'home/claude/.ssh/config'), `${['kanri', 'saku-private'].map((r) => `Host gh-${r}
  HostName ssh.github.com
  Port 443
  User git
  IdentityFile /home/claude/.ssh/deploy-${r}
  IdentitiesOnly yes
  HostKeyAlias github.com
  HostKeyAlgorithms ssh-ed25519
  ProxyCommand /usr/local/lib/claude-vm/ssh-connect 10.0.0.1:3129 %h %p`).join('\n\n')}\n`);
  fs.mkdirSync(join(F, 'gh'), { recursive: true });
  const fill = (s) => s.replaceAll('__F__', F).replaceAll('__B__', B).replaceAll('__G__', G);
  const bin = (d, n, b) => put(join(F, d, n), wrap(fill(b)), 0o755);
  bin('bin', 'ssh', SSH);
  bin('bin', 'id', 'case "$1" in -un) echo root ;; *) echo 0 ;; esac');
  bin('obin', 'id', 'case "$1" in -un) echo owner ;; *) echo 1000 ;; esac');
  bin('bin', 'getent', '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"');
  bin('bin', 'systemctl', 'echo "$*" >>__F__/systemctl.log; n=$(wc -l <__F__/systemctl.log); [ ! -f __F__/after-$n ] || . __F__/after-$n');
  // the temp folder's own mode and files, seen where another user first enters it (finding 7)
  bin('bin', 'runuser', `echo "$*" >>__F__/runuser.log
d=(__B__/run/repo-keys.*); stat -c '%a' "\${d[0]}" "\${d[0]}/known" "\${d[0]}/claude-vm/guest/repos.conf" | paste -sd' ' - >>__F__/tmp-modes
while [ "$1" != -- ]; do shift; done; shift
a=(); for x; do case "$x" in PATH=*) a+=("TMPDIR=$TMPDIR"); x="PATH=__F__/obin:\${x#PATH=}" ;; esac; a+=("$x"); done; exec "\${a[@]}"`);
  // the VM's sudo: as claude, /usr/bin/ssh there being the fake
  bin('gbin', 'sudo', `[ "$1 $2 $3 $4" = "-u claude -H /usr/bin/env" ] || { echo "sudo fake: $*" >&2; exit 99; }; shift 3
a=(); for x; do [ "$x" != /usr/bin/ssh ] || x=__F__/bin/ssh; a+=("$x"); done; exec "\${a[@]}"`);
  bin('gbin', 'chown', ':');
  bin('gbin', 'sleep', ':');
  for (const [n, to] of [['usr/bin/ssh', 'exec __F__/bin/ssh "$@"'], ['usr/bin/mkdir', 'exec /usr/bin/mkdir "$@"'], ['usr/bin/ssh-keygen', 'exec /usr/bin/ssh-keygen "$@"'],
    ['usr/sbin/runuser', 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"']]) put(join(B, n), wrap(fill(to)), 0o755);
  // L5: what claude-push.py is called as, and the kumo rows in the list beside it (under a test root it reads another list)
  bin('bin', 'python3', `for x; do case "$x" in */claude-push.py) echo "$x" >>__F__/push.log; grep -c '^sp1aca9fa/kumo' "$(dirname "$x")/guest/repos.conf" >>__F__/push.log ;; esac; done; exec /usr/bin/python3 "$@"`);
  const run = (...args) => runIn(src, ...args);
  const runIn = (dir, ...args) => {
    const p = spawnSync('bash', [join(dir, 'repo-keys.sh'), ...args], { encoding: 'utf8', input: '', env: { PATH: `${join(F, 'bin')}:/usr/bin:/bin`, LANG: 'C.UTF-8', TMPDIR: T, BOX_ROOT: B, VM_UPDATE_WAIT: '0', REPO_KEYS_WAIT: '0' } });
    return { code: p.status, out: p.stdout + p.stderr };
  };
  const KEYS = { vm: join(G, 'home/claude/.ssh/deploy-'), sync: join(B, 'home/owner/.ssh/claude-vm-sync-gh-'), push: join(B, 'var/lib/claude-push/keys/gh-') };
  const pub = (kind, r) => read(`${KEYS[kind]}${r}.pub`).trim();
  // GitHub takes the key: kind vm, sync (read) or push (write), or the right given
  const add = (kind, r, right = kind === 'push' ? 'rw' : 'ro') => fs.appendFileSync(join(F, 'gh', r), `${pub(kind, r).split(' ')[1]} ${right}\n`);
  const addAll = (rs = ROWS) => { for (const r of rs) { for (const kind of PRIV.includes(r) ? ['vm', 'sync'] : []) add(kind, r); add('push', r); } };
  const sshlog = () => (fs.existsSync(join(F, 'ssh.log')) ? read(join(F, 'ssh.log')) : '');
  const clean = () => assert.deepEqual([ls(join(B, 'run')).filter((x) => x.startsWith('repo-keys')), ls(join(G, 'run'))], [[], []], 'no temp folder left');
  const rec = join(B, 'var/lib/selfhost-box/claude-vm-new-repos'), mark = join(B, 'var/lib/selfhost-box/claude-vm-enabled');
  return { B, F, G, src, run, runIn, rec, mark, pub, add, addAll, sshlog, clean, KEYS, put, flag: (n, on = true) => (on ? put(join(F, n), '') : fs.rmSync(join(F, n))) };
}
// The keys a check printed: [slug, title, write] in order, and the key lines
const asked = (out) => [...out.matchAll(/^\d+\. (\S+): .*\n {3}page: https:\/\/github\.com\/(\S+)\/settings\/keys\/new\n {3}title: (.*)\n {3}Allow write access: (on|off)\n {3}key:\n(ssh-ed25519 \S+)\n {3}GitHub now: (.*)$/gm)]
  .map((m) => { assert.equal(m[1], m[2]); return { r: m[1].split('/')[1], title: m[3], write: m[4], key: m[5], why: m[6] }; });

test('check: six keys for the two new repos made first and printed with their page, title and tick; the same keys on a rerun; all added: exit 0', () => {
  const w = world();
  const z = w.run('check');
  assert.equal(z.code, 10, z.out); // the first look makes every key; the four present repos' then go to GitHub
  w.addAll(ROWS.filter((r) => !r.startsWith('kumo')));
  const a = w.run('check');
  assert.equal(a.code, 10, a.out);
  const q = asked(a.out);
  assert.deepEqual(q.map((x) => [x.r, x.title.replace(/ \S+$/, (h) => (x.write === 'on' ? '' : h)), x.write]), [
    ['kumo', 'claude-vm', 'off'], ['kumo', 'claude-vm-sync', 'off'], ['kumo-private', 'claude-vm', 'off'], ['kumo-private', 'claude-vm-sync', 'off'],
    ['kumo', 'claude-push write', 'on'], ['kumo-private', 'claude-push write', 'on']]);
  const two = (s) => s.split(' ').slice(0, 2).join(' ');
  // L5: claude-push.py is the one in the root-owned copy, its list with the new repos beside it
  const push = read(join(w.F, 'push.log')).trim().split('\n');
  assert.ok(push.length >= 8 && push.length % 2 === 0, `${push}`);
  for (let i = 0; i < push.length; i += 2) { assert.match(push[i], new RegExp(`^${w.B}/run/repo-keys\\.\\w+/claude-vm/claude-push\\.py$`)); assert.equal(push[i + 1], '2'); }
  assert.deepEqual(q.map((x) => x.key), [['vm', 'kumo'], ['sync', 'kumo'], ['vm', 'kumo-private'], ['sync', 'kumo-private'], ['push', 'kumo'], ['push', 'kumo-private']].map(([x, r]) => two(w.pub(x, r))));
  assert.equal(new Set(q.map((x) => x.key)).size, 6);
  assert.match(a.out, /^repo-keys: 6 keys to add on GitHub/m);
  assert.deepEqual(asked(w.run('check').out).map((x) => x.key), q.map((x) => x.key), 'a rerun makes no other key');
  w.addAll(['kumo', 'kumo-private']);
  const c = w.run('check');
  assert.deepEqual([c.code, c.out.trim().split('\n').at(-1)], [0, 'repo-keys: every key works'], c.out);
  // the kept keys' owners' modes, and nothing left behind
  for (const p of Object.values(w.KEYS)) assert.equal(fs.statSync(`${p}kumo`).mode & 0o777, 0o600);
  w.clean();
});

test('check, findings 7 and 8: the box\'s temp folder and the VM\'s are 755 with 644 files; the VM\'s temp ssh config names only that repo\'s key; the VM\'s own config untouched', () => {
  const w = world(), conf = join(w.G, 'home/claude/.ssh/config'), before = read(conf);
  w.run('check');
  assert.deepEqual([...new Set(read(join(w.F, 'tmp-modes')).trim().split('\n'))], ['755 644 644']);
  assert.deepEqual([...new Set(read(join(w.F, 'cfg-modes')).trim().split('\n'))], ['755 644']);
  assert.equal(read(join(w.F, 'cfg-ssh-kumo')), `Host gh-kumo
  HostName ssh.github.com
  Port 443
  User git
  IdentityFile /home/claude/.ssh/deploy-kumo
  IdentitiesOnly yes
  HostKeyAlias github.com
  HostKeyAlgorithms ssh-ed25519
  ProxyCommand /usr/local/lib/claude-vm/ssh-connect 10.0.0.1:3129 %h %p

`);
  assert.equal(read(conf), before);
  w.clean();
});

test('check: a read key that can write, a push key that cannot, a write right nobody can tell: each still to do, never good', () => {
  const w = world();
  w.run('check');
  w.addAll(ROWS.filter((r) => !r.startsWith('kumo')));
  w.add('vm', 'kumo', 'rw'); w.add('sync', 'kumo', 'rw'); w.add('push', 'kumo', 'ro');
  w.add('vm', 'kumo-private'); w.add('sync', 'kumo-private'); w.add('push', 'kumo-private');
  const a = w.run('check');
  assert.equal(a.code, 10, a.out);
  const q = asked(a.out);
  assert.deepEqual(q.map((x) => [x.r, x.write]), [['kumo', 'off'], ['kumo', 'off'], ['kumo', 'on']], a.out);
  for (const x of q.slice(0, 2)) assert.match(x.why, /can write and must not: delete it .* add it again with Allow write access off/);
  assert.match(q[2].why, /no write: .*marked as read only/);
  fs.rmSync(join(w.F, 'gh/kumo'));
  w.addAll(['kumo']);
  assert.equal(w.run('check').code, 0);
  w.flag('hang-receive'); // reads fine, the write question unanswered: cannot tell is not good
  const b = w.run('check');
  assert.equal(b.code, 10, b.out);
  // F5: nothing to add, so no key block and no word of adding, also for the repos the box has; looked at again on Enter
  const N = 2 * PRIV.length + ROWS.length, group = (o, why) => {
    assert.deepEqual(asked(o), []); assert.doesNotMatch(o, /keys to add|settings\/keys|; add the key|: add it/);
    const l = o.slice(o.indexOf(`repo-keys: ${N} keys could not be checked, nothing to add: press Enter to look again\n`)).trim().split('\n').slice(1);
    assert.equal(l.length, N, o); assert.ok(l.every((x) => /^ {3}sp1aca9fa\/\S+: \S/.test(x) && why.test(x)), o);
  };
  group(b.out, /Connection reset by peer/);
  w.flag('hang-receive', false); w.flag('down');
  const d = w.run('check');
  assert.equal(d.code, 10);
  group(d.out, /Connection timed out/);
  // any other refusal of the push is not "read only": never good. A key GitHub does not know stays one to add
  w.flag('down', false); w.flag('other-refusal');
  const o = w.run('check');
  assert.equal(o.code, 10); assert.doesNotMatch(o.out, /every key works/);
  assert.equal((o.out.match(/reads it \(.*ERROR: This repository is archived/g) || []).length, 2 * PRIV.length, o.out);
  fs.rmSync(join(w.F, 'gh/kumo'));
  const m = w.run('check');
  assert.deepEqual(asked(m.out).map((x) => [x.r, x.write]), [['kumo', 'off'], ['kumo', 'off'], ['kumo', 'on']], m.out);
  assert.match(m.out, /3 keys to add on GitHub[^]*keys could not be checked/);
});

test('the read-only line is the one vm-setup-repos.sh looks for, word for word', () => {
  const ro = (f) => read(join(VM, f)).match(/^RO='([^']*)'/m)[1];
  assert.equal(ro('repo-keys.sh'), ro('guest/vm-setup-repos.sh'));
});

test('check: nothing new asks GitHub nothing; the same list with a clone missing asks; no list on the box: nothing', () => {
  const w = world({ old: LIST, cloned: PRIV });
  assert.deepEqual(w.run('check'), { code: 0, out: 'repo-keys: no new repo\n' });
  assert.doesNotMatch(w.sshlog(), /git-(upload|receive)-pack/);
  assert.deepEqual([fs.existsSync(`${w.KEYS.sync}kumo`), fs.existsSync(`${w.KEYS.push}kumo`)], [false, false]);
  const half = world({ old: LIST, cloned: PRIV.filter((r) => r !== 'kumo-private') });
  const hr = half.run('check');
  assert.equal(hr.code, 10, hr.out);
  assert.match(half.sshlog(), /git-upload-pack 'sp1aca9fa\/kumo-private\.git'/);
  const first = world({ old: null });
  assert.deepEqual(first.run('check'), { code: 0, out: 'repo-keys: no list on this box yet: a first install makes the keys itself\n' });
  assert.equal(first.sshlog(), '');
});

test('check: the VM down or cut off: a new list stops (1), saying nothing changed; the list the box has goes on (0)', () => {
  const w = world();
  w.flag('vm-down');
  const a = w.run('check');
  assert.equal(a.code, 1);
  assert.match(a.out, /^repo-keys: FAIL: the VM does not answer, so a new repo's keys cannot be made: nothing changed; .*No route to host\)$/m);
  assert.equal(fs.existsSync(`${w.KEYS.sync}kumo`), false);
  w.flag('vm-down', false); w.flag('vm-cut');
  assert.equal(w.run('check').code, 1);
  const same = world({ old: LIST });
  same.flag('vm-down');
  assert.deepEqual(same.run('check'), { code: 0, out: 'repo-keys: the list brings no repo the box lacks; the VM does not answer, so its clones were not looked at\n' });
});

test('check with the push gate off: its keys are neither made nor asked, and it says so', () => {
  const w = world({ pushgate: 'off' });
  const a = w.run('check');
  assert.equal(a.code, 10, a.out);
  assert.ok(asked(a.out).every((x) => x.write === 'off'));
  assert.match(a.out, /^repo-keys: the push gate is off on this box: its write keys were not looked at$/m);
  assert.deepEqual(ls(join(w.B, 'var/lib/claude-push/keys')), []);
});

test('check for a list that only leaves a repo out (--without): brings nothing new, so neither GitHub nor a silent VM stops the way back', () => {
  const w = world({ old: LIST });
  assert.equal(w.run('without', 'kumo').code, 0);
  assert.deepEqual(w.run('check'), { code: 0, out: 'repo-keys: no new repo\n' });
  assert.equal(w.sshlog().split('\n').filter((l) => l && !l.includes('vmadmin@')).length, 0);
  w.flag('vm-down');
  assert.equal(w.run('check').code, 0);
});

test('new: the private repo of its own that the box lacks, by its own name also when only its nested one is missing; never one the VM merely has not cloned', () => {
  const w = world(), L = join(w.B, 'usr/local/lib/selfhost-box/claude-vm/guest/repos.conf');
  assert.deepEqual(w.run('new'), { code: 0, out: 'kumo\n' });
  w.put(L, LIST);
  assert.deepEqual(world({ old: LIST }).run('new'), { code: 0, out: '' }, 'a rebuilt VM: nothing cloned, nothing new');
  assert.deepEqual(world({ old: LIST.split('\n').filter((l) => !l.startsWith('sp1aca9fa/kumo-private')).join('\n') }).run('new'), { code: 0, out: 'kumo\n' }, 'only its nested one');
  // F1: recorded, so still named though the box has all of it, until the sessions are up again; a name not in the list never
  assert.equal(read(w.rec), 'kumo\n');
  assert.deepEqual(w.run('new'), { code: 0, out: 'kumo\n' });
  w.put(w.rec, 'kumo\nrepo-keys: FAIL: x\nnope\nsaku-private\n');
  assert.deepEqual(w.run('new'), { code: 0, out: 'kumo\n' });
  w.put(w.mark, '');
  assert.deepEqual(w.run('new'), { code: 0, out: '' });
  w.flag('vm-down');
  assert.deepEqual(w.run('new'), { code: 0, out: '' });
  w.put(L, noKumo(LIST));
  assert.deepEqual(w.run('new'), { code: 0, out: 'kumo\n' }, 'the VM silent: by the list');
  assert.deepEqual(world({ old: null }).run('new'), { code: 0, out: '' });
  const x = world(); fs.mkdirSync(`${x.rec}.new`); // the record cannot be written: fails, so vm-update takes no name from it
  const f = x.run('new'); assert.equal(f.code, 1); assert.match(f.out, /repo-keys: FAIL: cannot write .*claude-vm-new-repos$/m);
});

// F1: back. Fake: install.sh (each folder's own, saying which) and claude-vm; real: repo-keys.sh, its lists, record and log.
const OPT = 'usr/local/lib/selfhost-box/claude-vm';
function backWorld() {
  const w = world({ old: LIST }), inst = join(w.B, OPT), calls = join(w.F, 'calls');
  fs.cpSync(w.src, inst, { recursive: true });
  for (const d of [w.src, inst]) w.put(join(d, 'install.sh'), wrap(`echo "install $* ${d === inst ? 'box' : 'sent'} $(grep -c '^sp1aca9fa/kumo' "${d}/guest/repos.conf")" >>${calls}; [ ! -f ${w.F}/install-bad ] || { [ ! -f ${w.F}/busy-once ] || rm ${w.F}/busy-once ${w.F}/install-bad; exit 75; }`), 0o755);
  w.put(join(w.F, 'bin/claude-vm'), wrap(`echo "$1" >>${calls}; case $1 in verify) cat ${w.F}/verify; [ ! -f ${w.F}/verify-bad ] ;; enable) [ ! -f ${w.F}/enable-bad ] && : >${w.mark} ;; esac`), 0o755);
  w.put(join(w.F, 'verify'), 'verify: PASS (109 of 109)\n'); w.put(w.rec, 'kumo\n');
  return { ...w, inst, took: () => { const c = fs.existsSync(calls) ? read(calls).trim().split('\n') : []; fs.rmSync(calls, { force: true }); return c; } };
}
const UP = 'repo-keys: kumo left out; up: selfhost-blueprint, tora-v2, saku, kanri\n';
test('back: from the sent folder and from the box\'s own: out of the lists, install --new-repos, verify, enable; the record gone, a root log; a second time after a stop goes on, after a good end does nothing', () => {
  for (const at of ['src', 'inst']) {
    const w = backWorld(), dir = w[at], i = `install --new-repos ${at === 'src' ? 'sent' : 'box'} 0`, log = join(w.B, 'var/lib/selfhost-box/claude-vm-back.log');
    w.flag('install-bad');
    const a = w.runIn(dir, 'back', 'kumo');
    assert.equal(a.code, 1, a.out); assert.match(a.out, /this run leaves out: kumo kumo-private[^]*FAIL: install, exit 75: nothing enabled; the same line again goes on/); assert.deepEqual(w.took(), [i, i]); assert.ok(fs.existsSync(w.rec));
    w.flag('busy-once');
    const b = w.runIn(dir, 'back', 'kumo');
    assert.equal(b.code, 0, b.out); assert.ok(b.out.endsWith(UP), b.out); assert.match(b.out, /out of this folder's lists already/); assert.match(b.out, /another job holds the box: waiting 10 minutes/); assert.deepEqual(w.took(), [i, i, 'verify', 'enable']);
    assert.deepEqual([read(join(dir, 'guest/repos.conf')), fs.existsSync(w.rec)], [noKumo(LIST), false]);
    assert.equal(read(log), a.out + b.out); assert.equal(fs.statSync(log).mode & 0o777, 0o600);
    const c = w.runIn(dir, 'back', 'kumo'); assert.equal(c.code, 0); assert.match(c.out, /nothing to do/); assert.deepEqual(w.took(), []);
  }
});
test('back: no enable without verify\'s PASS line and a good exit; a failed enable says what to run; public, nested or odd names stop before the install', () => {
  const w = backWorld();
  for (const [says, bad] of [['verify: FAIL x\n', true], ['verify: ok\n', false], ['verify: PASS (109 of 109)\n', true]]) {
    w.put(join(w.F, 'verify'), says); if (bad) w.flag('verify-bad'); else fs.rmSync(join(w.F, 'verify-bad'), { force: true });
    const a = w.run('back', 'kumo'); assert.equal(a.code, 1, a.out); assert.match(a.out, /FAIL: verify, exit .*: not enabled/); assert.deepEqual(w.took(), ['install --new-repos sent 0', 'verify']); assert.ok(fs.existsSync(w.rec));
  }
  fs.rmSync(join(w.F, 'verify-bad')); w.flag('enable-bad');
  const e = w.run('back', 'kumo'); assert.equal(e.code, 1); assert.match(e.out, /within 1 hour run: sudo claude-vm enable\n/); w.took();
  for (const n of ['saku', 'saku-private']) { const p = w.run('back', n); assert.equal(p.code, 1, n); assert.match(p.out, /nothing changed/); }
  for (const n of ['', '../x', 'a b', '-x']) assert.equal(w.run('back', n).code, 2, n);
  assert.deepEqual(w.took(), []);
});
test('up: the same with no repo taken out; nothing while the sessions are up; no name taken', () => {
  const w = backWorld(), list = read(join(w.inst, 'guest/repos.conf'));
  const a = w.runIn(w.inst, 'up');
  assert.equal(a.code, 0, a.out); assert.ok(a.out.endsWith('repo-keys: up: selfhost-blueprint, tora-v2, saku, kanri, kumo\n'), a.out);
  assert.deepEqual(w.took(), ['install --new-repos box 2', 'verify', 'enable']); assert.equal(read(join(w.inst, 'guest/repos.conf')), list);
  assert.match(w.runIn(w.inst, 'up').out, /the sessions are up: nothing to do/); assert.equal(w.runIn(w.inst, 'up', 'kumo').code, 2); assert.deepEqual(w.took(), []);
});
test('back goes on when the ssh connection drops: a hangup, and nobody reading what it says', () => {
  const w = backWorld();
  w.put(join(w.F, 'bin/claude-vm'), wrap(`echo "$1" >>${w.F}/calls; [ $1 != verify ] || { kill -HUP 0; for i in 1 2 3; do echo "line $i"; sleep 0.2; done; echo "verify: PASS (1 of 1)"; }`), 0o755);
  const p = spawnSync('setsid', ['-w', 'bash', '-c', 'bash "$0" back kumo | head -n 1', join(w.src, 'repo-keys.sh')], { encoding: 'utf8', input: '', env: { PATH: `${join(w.F, 'bin')}:/usr/bin:/bin`, LANG: 'C.UTF-8', TMPDIR: T, BOX_ROOT: w.B } });
  for (let i = 0; i < 50 && fs.existsSync(w.rec); i++) spawnSync('sleep', ['0.1']);
  spawnSync('sleep', ['0.3']);
  assert.deepEqual(w.took(), ['install --new-repos sent 0', 'verify', 'enable'], p.stderr); assert.ok(read(join(w.B, 'var/lib/selfhost-box/claude-vm-back.log')).endsWith(UP));
});
test('way: two lines that copy cleanly, at most 65 characters; the sent copy while the box\'s own cannot do it; check names it when an earlier run stopped with the repo', () => {
  const w = backWorld(), hand = (p, r) => `\nsudo ${p}/repo-keys.sh \\\n  back ${r}\n`, long = 'a-much-longer-repo-name-than-kumo';
  const a = w.run('way', 'kumo', long).out;
  assert.ok(a.includes(`${hand(`/${OPT}`, 'kumo')}${hand(`/${OPT}`, long).slice(1)}`), a);
  assert.ok(a.split('\n').filter((l) => /^(sudo| {2}back)/.test(l)).every((l) => l.length <= 65)); assert.match(a, /needs the ending --without=kumo --without=a-much/);
  fs.rmSync(join(w.inst, 'repo-keys.sh')); assert.ok(w.run('way', 'kumo').out.includes(hand('~/claude-vm-src', 'kumo')));
  assert.ok(w.run('check').out.includes(hand('~/claude-vm-src', 'kumo'))); w.put(w.mark, ''); assert.doesNotMatch(w.run('check').out, /back kumo/);
});

test('cloned: 10 names what is not cloned, 0 when all are, 1 when the VM does not say', () => {
  const w = world();
  assert.deepEqual(w.run('cloned'), { code: 10, out: 'repo-keys: not cloned in the VM yet: kumo kumo-private\n' });
  w.put(join(w.G, 'var/lib/claude-vm/clones/kumo'), '');
  assert.deepEqual(w.run('cloned'), { code: 10, out: 'repo-keys: not cloned in the VM yet: kumo-private\n' });
  w.put(join(w.G, 'var/lib/claude-vm/clones/kumo-private'), '');
  assert.deepEqual(w.run('cloned'), { code: 0, out: '' });
  w.flag('vm-cut');
  assert.equal(w.run('cloned').code, 1);
});

test('copies, finding 6: up to 3 sync starts, each followed by the look; ready after the second: two; never ready: fails naming the list', () => {
  const lists = TODO.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0]);
  const A = 'a'.repeat(40), sha = 'e'.repeat(64);
  const state = (skip) => `${lists.map((l) => (l === skip ? `todo-state ${l} notcloned` : `todo-state ${l} ${A} ${A} - 2026-12-26 01:00 UTC`)).join('\n')}\nvm-sync-ops: OK: todo-state\n`;
  const w = world(), sync = join(w.B, 'home/owner/.local/share/claude-vm/sync');
  for (const l of lists) w.put(join(sync, `${l}.todo`), `${A} x ${sha}\n`);
  w.put(join(w.F, 'todo-state'), state('kumo-private'));
  w.put(join(w.F, 'ready'), state());
  w.put(join(w.F, 'after-2'), `cp ${w.F}/ready ${w.F}/todo-state\n`);
  const a = w.run('copies');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^repo-keys: to-do copies: .*kumo-private aaaaaaa/m);
  assert.equal(read(join(w.F, 'systemctl.log')), 'start claude-vm-sync.service\n'.repeat(2));
  w.put(join(w.F, 'todo-state'), state('kumo-private'));
  fs.rmSync(join(w.F, 'after-2')); fs.rmSync(join(w.F, 'systemctl.log'));
  const b = w.run('copies');
  assert.equal(b.code, 1);
  assert.match(b.out, /^repo-keys: FAIL: to-do copies not ready after 3 sync runs: kumo-private \(not cloned in the VM\)$/m);
  assert.equal(read(join(w.F, 'systemctl.log')), 'start claude-vm-sync.service\n'.repeat(3));
});

test('without, finding 2: the repo, what is nested in it and its to-do list leave this folder\'s lists, every other line as it was; any other name changes nothing', () => {
  const w = world(), L = join(w.src, 'guest/repos.conf'), D = join(w.src, 'guest/todo.conf');
  for (const bad of ['kumo-private', 'saku', 'nope', 'saku-private', 'kum.']) {
    const p = w.run('without', bad);
    assert.equal(p.code, 1, bad);
    assert.match(p.out, /nothing changed/);
  }
  assert.deepEqual([read(L), read(D)], [LIST, TODO]);
  const ino = fs.statSync(L).ino;
  assert.deepEqual(w.run('without', 'kumo'), { code: 0, out: 'repo-keys: this run leaves out: kumo kumo-private\n' });
  assert.deepEqual([read(L), read(D)], [noKumo(LIST), noKumo(TODO)]);
  assert.equal(fs.statSync(L).ino, ino, 'written in place: its owner stays');
  assert.equal(w.sshlog(), '');
  assert.equal(w.run('without').code, 2);
  assert.equal(w.run('check', 'x').code, 2);
});
