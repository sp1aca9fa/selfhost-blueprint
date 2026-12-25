// Tests for the owner's step scripts: ssh-unlock.sh, vm-update.sh, vm-logs.sh, box-run.sh, box-sudo.sh. Stand-ins for ssh, scp, ssh-agent, ssh-add,
// sudo and the box's commands, in a temp folder: no key, no network, no box. The real ssh-agent needs the owner's terminal
// (Claude's sandbox opens no unix socket), so the unlock itself is shown only there.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const T = fs.mkdtempSync(join(tmpdir(), 'owner-scripts-')); after(() => fs.rmSync(T, { recursive: true, force: true }));
const OPS = import.meta.dirname, GITENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
// tty: runs a command on a terminal of its own and types each answer when its prompt shows (or all at the first prompt,
// ahead: true; retype: again after the password is taken); out is what the terminal showed.
const DRIVE = join(T, 'drive.py');
fs.writeFileSync(DRIVE, `import json, os, pty, select, signal, sys, time
a = json.loads(sys.argv[1]); pid, fd = pty.fork()
if pid == 0: signal.signal(signal.SIGPIPE, signal.SIG_DFL); os.execvp(a['cmd'][0], a['cmd'])
out, ask, seen, end = b'', a['answers'], 0, time.time() + 60
while time.time() < end:
    if select.select([fd], [], [], 0.2)[0]:
        try: d = os.read(fd, 65536)
        except OSError: break
        if not d: break
        out += d
    while ask and ask[0][0].encode() in out[seen:]:
        seen = out.index(ask[0][0].encode(), seen) + len(ask[0][0])
        time.sleep(0.05); os.write(fd, (ask.pop(0)[1] + '\\n').encode())
        while a['ahead'] and ask: time.sleep(0.05); os.write(fd, (ask.pop(0)[1] + '\\n').encode())
else: os.kill(pid, 9)
sys.stdout.buffer.write(out.replace(b'\\r', b'')); sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`);
const PASS = "the ssh key's: ", BOXPW = "the box's sudo password: ", PW = `s3 cr'et"$x\\ %s`;
const ANS = [[PASS, 'phrase'], [BOXPW, PW]];
const exe = (p, s) => { fs.writeFileSync(p, s, { mode: 0o755 }); return p; };

function world({ install = 'echo "claude-vm-install: stage 1 done, run verify"', verify = 'echo "verify: PASS (109 of 109)"', enable = 'echo "enabled 4 units"', agentHasKey = false,
  // kumo-vm: keys (what each look at the keys finds missing), uncloned, setup-repos and the to-do copies; go: go-step.sh. None given: a commit from before both
  keys = null, uncloned = false, repos = 'rm -f "$W/uncloned"', copies = ':', cloned = '', go = null,
  // back: what repo-keys back does (a good return by default); newFail: new cannot tell; mark, tripped: the box's enabled mark and its guard's trip
  back = 'echo "repo-keys: $2 left out; up: selfhost-blueprint, tora-v2, saku, kanri"', newFail = false, news = 'kumo', mark = false, tripped = false } = {}) {
  const w = fs.mkdtempSync(join(T, 'w')), bin = join(w, 'bin'), home = join(w, 'home'), log = join(w, 'calls'), main = join(w, 'bp'), base = join(w, 'bp-base');
  for (const d of [bin, join(home, '.ssh'), join(home, 'claude-vm-src')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(home, '.ssh/id_ed25519'), 'k'); fs.writeFileSync(log, '');
  const state = join(w, 'box/var/lib/selfhost-box'); fs.mkdirSync(state, { recursive: true });
  if (mark) fs.writeFileSync(join(state, 'claude-vm-enabled'), ''); if (tripped) fs.writeFileSync(join(state, 'claude-vm-guard.tripped'), '');
  const say = (n) => `printf '%s\\n' "${n} $*" >>"${log}"\n`;
  exe(join(bin, 'ssh-agent'), `#!/bin/bash\n${say('ssh-agent')}[ "$1" = -a ] && [ "$3" = -t ] || exit 9\necho "$4" >"${w}/life"; ls -ld "$(dirname "$2")" >"${w}/sockdir"; shift 4; SSH_AUTH_SOCK=fake exec "$@"\n`);
  exe(join(bin, 'ssh-add'), `#!/bin/bash\n[ "$1" = -l ] && exit ${agentHasKey ? 0 : 1}\n${say('ssh-add')}[ -z "\${TTY_TEST:-}" ] || { printf "${PASS}" >/dev/tty; IFS= read -rs x </dev/tty; echo >/dev/tty; }\nexit \${ADD_EXIT:-0}\n`);
  // ssh: the last argument is the remote command, run here with the box's commands on PATH, as sshd's shell would
  exe(join(bin, 'ssh'), `#!/bin/bash\necho "ssh" >>"${log}"\n[ -z "\${KEY_OUT:-}" ] || [[ "$*" != *"-o BatchMode=yes box true" ]] || { echo "Permission denied (publickey)." >&2; exit 255; }\n[ -z "\${SSH_EXIT:-}" ] || case "$*" in *"true' check"*) [ -z "\${TTY_CHECK:-}" ] || { sleep 0.4; exit 255; } ;; *"sudo "*install.sh*) cat >/dev/null; exit $SSH_EXIT ;; esac\nenv >>"${w}/env"; printf '%s\\n' "$*" >>"${w}/args"\n[ -z "\${DROP:-}" ] || case "$*" in *"true' check"*) ;; *sudo*) bash -c "\${!#}" | head -n 1; exit 255 ;; esac\nexec bash -c "\${!#}"\n`);
  exe(join(bin, 'scp'), `#!/bin/bash\n${say('scp')}mkdir -p "$HOME/claude-vm-src"; cp "${w}/inst" "$HOME/claude-vm-src/install.sh"; for x in repo-keys go-step; do [ ! -e "${w}/$x" ] || cp "${w}/$x" "$HOME/claude-vm-src/$x.sh"; done\n`);
  if (keys) {
    fs.writeFileSync(join(w, 'keys'), `${keys.join('\n')}\n`); if (uncloned) fs.writeFileSync(join(w, 'uncloned'), '');
    exe(join(w, 'repo-keys'), `#!/bin/bash\nW="${w}"; echo "repo-keys $*" >>"${log}"\ncase $1 in\n  check) n="$(head -n 1 "$W/keys")"; sed -i 1d "$W/keys"; case "$n" in 0) ;; [1-9]) echo "repo-keys: $n keys to add on GitHub"; exit 10 ;; *) echo "repo-keys: FAIL: $n"; exit 1 ;; esac ;;
  new) ${newFail ? 'echo "repo-keys: FAIL: cannot write kumo"; exit 1' : `{ [ ! -e "$W/uncloned" ] && [ ! -e "${state}/claude-vm-new-repos" ]; } || { printf '%s\\n' ${news} | tee "${state}/claude-vm-new-repos"; }`} ;;\n  back) ${back} ;;\n  way) shift; for r; do printf 'sudo /box/repo-keys.sh \\\\\\n  back %s\\n' "$r"; done ;;\n  cloned) ${cloned}\n    [ ! -e "$W/uncloned" ] || { echo "not cloned in the VM yet: kumo"; exit 10; } ;;\n  copies) ${copies} ;;\n  without) echo "repo-keys: this run leaves out: $2"; rm -f "$W/uncloned" ;;\nesac\n`);
  }
  if (go) exe(join(w, 'go-step'), `#!/bin/bash\necho "go-step $*" >>"${log}"\n${go}\n`);
  exe(join(bin, 'sudo'), `#!/bin/bash\n[ "$1 $2 $3 $4 $5" = "-k -S -p  --" ] || exit 9\nIFS= read -r p; [ "$p" = "$(cat "${w}/pw")" ] || { echo "Sorry, try again." >&2; exit 1; }\nshift 5\ncase "$*" in *"exec </dev/null"$'\\n'"true check"*) echo "sudo-check" >>"${log}" ;; *) echo "sudo" >>"${log}" ;; esac\nexec "$@"\n`);
  fs.writeFileSync(join(w, 'pw'), `${PW}\n`);
  exe(join(w, 'inst'), `#!/bin/bash\necho install $* >>"${log}"\n${install}\n`);
  exe(join(bin, 'claude-vm'), `#!/bin/bash\necho "claude-vm $1" >>"${log}"\ncase $1 in verify) ${verify} ;; enable) ${enable} ;; setup-repos) W="${w}"; ${repos} ;; esac\n`);
  const env = { ...process.env, ...GITENV, HOME: home, PATH: `${bin}:${process.env.PATH}`, SHELL: '/bin/true', VM_UPDATE_WAIT: '0', VM_UPDATE_REPOS_WAIT: '0', BOX_ROOT: join(w, 'box'), VM_UPDATE_GO: join(w, 'go-step'), SSH_UNLOCK_UNTIL: '' };
  const git = (d, ...a) => { const r = spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', env }); assert.equal(r.status, 0, `${a}: ${r.stderr}`); return r.stdout.trim(); };
  const repo = (d, files) => { fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main'); for (const [n, s] of Object.entries(files)) { fs.mkdirSync(join(d, n, '..'), { recursive: true }); exe(join(d, n), s); } git(d, 'add', '-A'); git(d, 'commit', '-qm', 'one');
    const o = `${d}-origin`; spawnSync('git', ['init', '-q', '--bare', '-b', 'main', o], { env }); git(d, 'remote', 'add', 'origin', o); return o; };
  const read = (n) => fs.readFileSync(join(OPS, n), 'utf8');
  const origin = repo(main, { 'templates/ops/vm-update.sh': read('vm-update.sh'), 'templates/ops/ssh-unlock.sh': read('ssh-unlock.sh'), 'templates/ops/vm-logs.sh': read('vm-logs.sh'), 'templates/ops/box-run.sh': read('box-run.sh'), 'templates/ops/box-sudo.sh': read('box-sudo.sh'), 'templates/ops/claude-vm/x': '', ...(keys && { 'templates/ops/claude-vm/repo-keys.sh': '' }),
    'claude/install.sh': `#!/bin/bash\necho "advance $*" >>"${log}"\n[ -z "\${ADV_FAIL:-}" ] || exit 1\ngit -C "${base}" fetch -q origin && git -C "${base}" checkout -q --detach "$2"\n` });
  repo(join(main, 'private'), { a: '' }); git(main, 'push', '-q', 'origin', 'main'); git(w, 'clone', '-q', origin, base); git(base, 'checkout', '-q', '--detach'); git(base, 'config', 'claudebase.main', main);
  fs.writeFileSync(join(main, 'new'), 'x'); git(main, 'add', 'new'); git(main, 'commit', '-qm', 'two');
  fs.mkdirSync(join(main, 'run-logs'));
  const logs = () => fs.readdirSync(join(main, 'run-logs')).map((n) => [n, fs.readFileSync(join(main, 'run-logs', n), 'utf8')]);
  return { w, state, logs, home, main, base, origin, git, sha: git(main, 'rev-parse', 'main'), calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run: (n, a = [], e = {}) => spawnSync('bash', [join(base, 'templates/ops', n), ...a], { encoding: 'utf8', env: { ...env, ...e }, cwd: w }),
    tty: (n, a = [], e = {}, answers = ANS, ahead = false) => spawnSync('python3', [DRIVE, JSON.stringify({ cmd: ['bash', join(base, 'templates/ops', n), ...a], answers, ahead })], { encoding: 'utf8', env: { ...env, TTY_TEST: '1', ...e }, cwd: w }) };
}
const count = (c, x) => c.filter((l) => l === x || l.startsWith(`${x} `)).length;

test('ssh-unlock <command>: one unlock, its exit code, the socket in a private ~/.ssh folder that is gone after', () => {
  const t = world(), r = t.run('ssh-unlock.sh', ['bash', '-c', 'echo "got $1"; exit 7', '_', 'a b']);
  assert.equal(r.status, 7, r.stderr); assert.equal(r.stdout, 'got a b\n'); assert.equal(count(t.calls(), 'ssh-add'), 1);
  assert.match(fs.readFileSync(join(t.w, 'sockdir'), 'utf8'), /^drwx------.*\/\.ssh\/unlock-/); assert.equal(fs.readFileSync(join(t.w, 'life'), 'utf8'), '7200\n');
  assert.deepEqual(fs.readdirSync(join(t.home, '.ssh')), ['id_ed25519']);
});
test('ssh-unlock alone: says until when and that it is locked again; a wrong passphrase runs nothing', () => {
  const t = world(), r = t.run('ssh-unlock.sh', ['-t', '30m']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /unlocked in this terminal until \d\d:\d\d/); assert.match(r.stderr, /locked again\n$/); assert.equal(fs.readFileSync(join(t.w, 'life'), 'utf8'), '1800\n');
  const f = t.run('ssh-unlock.sh', ['echo', 'ran'], { ADD_EXIT: '1' }); assert.equal(f.status, 1); assert.equal(f.stdout, ''); assert.match(f.stderr, /nothing run/);
});
test('ssh-unlock: in an unlocked terminal no second passphrase; bad or long times refused', () => {
  const t = world({ agentHasKey: true }), r = t.run('ssh-unlock.sh', ['echo', 'ran'], { SSH_UNLOCK_UNTIL: '12:00' });
  assert.equal(r.stdout, 'ran\n'); assert.equal(count(t.calls(), 'ssh-add') + count(t.calls(), 'ssh-agent'), 0);
  for (const a of [['-t', '9h'], ['-t', '0m'], ['-t', 'x'], ['-t'], ['-x']]) assert.equal(t.run('ssh-unlock.sh', a).status, 2, a.join(' '));
});
test('vm-update: push, base, copy, install, verify, enable in order; one passphrase, one box sudo, one log', () => {
  const t = world(), r = t.tty('vm-update.sh', [t.sha]), c = t.calls();
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /DONE \(\d\d:\d\d\): installed, verified, enabled/);
  assert.equal(t.git(t.origin, 'rev-parse', 'main'), t.sha); assert.equal(t.git(t.base, 'rev-parse', 'HEAD'), t.sha);
  for (const x of ['ssh-add', 'sudo']) assert.equal(count(c, x), 1, x);
  assert.equal(t.logs().length, 1); assert.match(t.logs()[0][1], /^run-log: vm-update\nstarted: .*\ncommand: vm-update [0-9a-f]{40}\n\n\nvm-update: both passwords are in[^]*step 1 of 6[^]*DONE \(.*\): installed, verified, enabled\n\nexit: 0\nended: .*\n$/);
  assert.match(r.stdout, /saved .*run-logs\/vm-update-.*\.log \(exit 0\)\n$/); assert.doesNotMatch(t.logs()[0][1], /password: /);
  const order = ['advance', 'scp', 'sudo', 'install', 'claude-vm verify', 'claude-vm enable'].map((x) => c.findIndex((l) => l === x || l.startsWith(`${x} `)));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), `${order}\n${c.join('\n')}`);
});
test('vm-update: a failed verify shows the failing lines and never enables; so does one with no PASS line', () => {
  const t = world({ verify: 'echo "verify: ok"; echo "scan: HIT x 2 parts"; echo "verify: FAIL leak scan"; exit 1' }), r = t.tty('vm-update.sh', [t.sha]);
  assert.equal(r.status, 1); assert.match(r.stdout, /STOPPED at step 5 of 6[^]*HIT x 2 parts\nverify: FAIL leak scan\n[^]*check the logs/); assert.equal(count(t.calls(), 'claude-vm enable'), 0);
  const u = world({ verify: 'echo odd' }); assert.equal(u.tty('vm-update.sh', [u.sha]).status, 1); assert.equal(count(u.calls(), 'claude-vm enable'), 0);
});
test('vm-update: install held by another job is tried once more; a failed install runs no verify; nothing to change ends well', () => {
  const held = 'echo "claude-vm-install: FAIL: x: run install again once it ends"; exit 1';
  const a = world({ install: `[ -e "$HOME/once" ] && echo "claude-vm-install: stage 1 done, run verify" || { touch "$HOME/once"; ${held}; }` });
  assert.equal(a.tty('vm-update.sh', [a.sha]).status, 0); assert.equal(count(a.calls(), 'install'), 2);
  const b = world({ install: held }); assert.equal(b.tty('vm-update.sh', [b.sha]).status, 1); assert.equal(count(b.calls(), 'install'), 2); assert.equal(count(b.calls(), 'claude-vm verify'), 0);
  const c = world({ install: 'echo "claude-vm-install: nothing to change"' }), r = c.tty('vm-update.sh', [c.sha]); assert.equal(r.status, 0); assert.match(r.stdout, /no verify needed/); assert.equal(count(c.calls(), 'claude-vm verify'), 0);
});
test('vm-update: main moved on, a base that does not move, a dropped connection and a run outside the base each stop', () => {
  const t = world(), before = t.git(t.origin, 'rev-parse', 'main'); fs.writeFileSync(join(t.main, 'n2'), ''); t.git(t.main, 'add', 'n2'); t.git(t.main, 'commit', '-qm', 'three');
  const r = t.tty('vm-update.sh', [t.sha]); assert.equal(r.status, 1); assert.match(r.stdout, /step 1 of 6: main is not at/); assert.equal(t.git(t.origin, 'rev-parse', 'main'), before);
  const a = world(), x = a.tty('vm-update.sh', [a.sha], { ADV_FAIL: '1' }); assert.match(x.stdout, /step 2 of 6/); assert.equal(count(a.calls(), 'scp'), 0);
  const d = world(), y = d.tty('vm-update.sh', [d.sha], { SSH_EXIT: '255' }); assert.equal(y.status, 1); assert.match(y.stdout, /connection to the box dropped/);
  assert.equal(spawnSync('bash', [join(d.main, 'templates/ops/vm-update.sh'), d.sha], { encoding: 'utf8', env: { ...process.env, ...GITENV } }).status, 2);
  for (const bad of [[], ['abc'], [d.sha, '--x']]) assert.equal(d.run('vm-update.sh', bad).status, 2);
});
// kumo-vm part A: the keys of a new repo first, its clone before verify, the way back on each stop, Go last
const ENTER = 'then press Enter here', steps = (c) => c.filter((l) => !/^(ssh|ssh-agent|ssh-add|sudo|sudo-check|scp|repo-keys way)( |$)/.test(l)).map((l) => l.replace(/^advance .*/, 'advance'));
const NEW = { keys: [6, 1, 0], uncloned: true, go: 'echo "Go: PASS (go1.27.5)"' };
test('vm-update with a new repo: keys, Enter, still one, Enter, then install --new-repos, its clone and to-do copies, one verify, enable, Go last', () => {
  const t = world(NEW), r = t.tty('vm-update.sh', [t.sha], {}, [...ANS, [ENTER, ''], [ENTER, '']]);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(steps(t.calls()), ['advance', 'repo-keys check', 'repo-keys check', 'repo-keys check', 'repo-keys new', 'install --new-repos', 'repo-keys cloned', 'claude-vm setup-repos', 'repo-keys copies', 'claude-vm verify', 'claude-vm enable', 'go-step']);
  assert.match(r.stdout, /stay until it says you can leave[^]*step 3 of 6[^]*6 keys to add on GitHub[^]*Ctrl\+C stops: the VM and its sessions are as before[^]*1 keys to add[^]*you can leave now \(about 1 hour, the PC awake\)[^]*step 4 of 6[^]*DONE [^]*\nGo: PASS \(go1\.27\.5\)\nsaved .* \(exit 0\)\n$/);
  assert.equal(r.stdout.match(/you can leave now/g).length, 1); assert.equal(count(t.calls(), 'sudo-check'), 1); assert.doesNotMatch(r.stdout, /--without/);
});
test('vm-update with nothing new: no wait, no clone; the box already had all of it: Go alone, last', () => {
  const t = world({ keys: [0], go: NEW.go, install: 'echo "claude-vm-install: nothing to change"' }), r = t.tty('vm-update.sh', [t.sha]);
  assert.equal(r.status, 0, r.stdout); assert.deepEqual(steps(t.calls()), ['advance', 'repo-keys check', 'repo-keys new', 'install --new-repos', 'go-step']);
  assert.doesNotMatch(r.stdout, /press Enter/); assert.match(r.stdout, /no verify needed\n[^]*\nGo: PASS \(go1\.27\.5\)\nsaved /);
  const u = world({ keys: [0] }), x = u.tty('vm-update.sh', [u.sha]); assert.equal(x.status, 0, x.stdout); assert.equal(count(u.calls(), 'claude-vm setup-repos') + count(u.calls(), 'repo-keys copies'), 0); assert.doesNotMatch(x.stdout, /Go/);
  const y = world({ keys: [0], cloned: 'echo "repo-keys: FAIL: the VM"; exit 1' }), z = y.tty('vm-update.sh', [y.sha]); assert.equal(z.status, 0, z.stdout); assert.match(z.stdout, /not known: going on/); assert.equal(count(y.calls(), 'claude-vm verify'), 1);
});
test('vm-update stopped at the keys (Ctrl+C, no Enter in time, keys that cannot be looked at): nothing installed, no session stopped', () => {
  for (const [keys, e, answers, code, text] of [[[6], {}, [[ENTER, '\x03']], 130, /stopped with Ctrl\+C/], [[6, 6, 6], { VM_UPDATE_KEYS_WAIT: '1' }, [], 1, /STOPPED at step 3 of 6: no Enter for 1 hour; nothing installed/],
    [['no answer'], {}, [], 1, /FAIL: no answer\n[^]*STOPPED at step 3 of 6: the keys could not be looked at; nothing installed/]]) {
    const t = world({ ...NEW, keys }), r = t.tty('vm-update.sh', [t.sha], e, [...ANS, ...answers]);
    assert.equal(r.status, code, r.stdout); assert.match(r.stdout, text); assert.doesNotMatch(r.stdout, /you can leave now/);
    assert.deepEqual(steps(t.calls()), ['advance', 'repo-keys check']);
  }
});
// F1: the one way back. HAND: the line repo-keys.sh way prints, whole, on two lines of its own
const HAND = '\nsudo /box/repo-keys.sh \\\n  back kumo\n', fails = (l) => `echo "x: FAIL ${l}"; exit 1`, FAILS = { install: fails('i'), repos: fails('r'), copies: fails('c'), verify: fails('v') };
const at = (out) => out.slice(out.indexOf('STOPPED at step')), isBack = (l) => l.startsWith('repo-keys back');
test('vm-update: install, setup-repos, the copies, verify (a FAIL, no PASS line) failing with a new repo: taken out again once, by itself; exit 1, the four up as the last line, no Go', () => {
  for (const [i, f] of [...Object.entries(FAILS).map(([k, v]) => ({ [k]: v })), { verify: 'echo odd' }].entries()) {
    const t = world({ ...NEW, keys: [0], ...f }), r = t.tty('vm-update.sh', [t.sha]), c = steps(t.calls());
    assert.equal(r.status, 1, r.stdout); assert.deepEqual(c.filter((l) => /back/.test(l)), ['repo-keys back kumo'], r.stdout); assert.equal(c.at(-1), 'repo-keys back kumo');
    assert.match(r.stdout, new RegExp(`STOPPED at step ${i < 3 ? 4 : 5} of 6[^]*tell Claude "vm-update, check the logs"\\nvm-update: kumo left out, up again: selfhost-blueprint, tora-v2, saku, kanri\\nsaved .* \\(exit 1\\)\\n$`));
    assert.equal(r.stdout.match(/tell Claude/g).length, 1); assert.equal(count(c, 'claude-vm enable') + count(c, 'go-step'), 0);
  }
  const m = world({ ...NEW, keys: [0], news: 'kumo sora', verify: FAILS.verify }), x = m.tty('vm-update.sh', [m.sha]); // two at once: one install and verify
  assert.deepEqual(steps(m.calls()).slice(-2), ['repo-keys without kumo', 'repo-keys back sora']); assert.match(x.stdout, /\nvm-update: kumo, sora left out, up again: /);
});
test('vm-update never takes it out by itself: nothing new, new failed, sessions up, the box held, the guard tripped, enable or Go failed, the keys, the connection', () => {
  const held = 'echo "claude-vm-install: FAIL: y: run install again once it ends"; exit 1', v = { verify: FAILS.verify };
  for (const [name, o, hand, e = {}, answers = [], code = 1] of [['nothing new', { ...v, uncloned: false }, false], ['new failed', { ...v, newFail: true }, false], ['sessions up', { ...v, mark: true }, true], ['install, sessions up', { install: FAILS.install, mark: true }, true],
    ['exit 75', { install: 'echo "claude-vm-install: FAIL: busy: x"; exit 75' }, true], ['held twice', { install: held }, true], ['tripped', { ...v, tripped: true }, true], ['enable', { enable: fails('e') }, true], ['Go', { go: 'echo "Go: FAIL x"; exit 1' }, false, {}, [], 3],
    ['no keys', { keys: ['no answer'] }, false], ['Ctrl+C', { keys: [6] }, false, {}, [[ENTER, '\x03']], 130], ['the connection', v, false, { SSH_EXIT: '255' }]]) {
    const t = world({ ...NEW, keys: [0], ...o }), r = t.tty('vm-update.sh', [t.sha], e, [...ANS, ...answers]);
    assert.equal(r.status, code, `${name}: ${r.stdout}`); assert.equal(t.calls().filter(isBack).length, 0, name); assert.equal(at(r.stdout).includes(HAND), hand, `${name}: ${r.stdout}`);
    if (name === 'new failed') assert.match(r.stdout, /which repos are new is not known, so a stop names no way back: repo-keys: FAIL: cannot write kumo\n/);
    if (name === 'enable') assert.match(r.stdout, /STOPPED at step 6 of 6 \(enable, though verify passed: within 1 hour, on the box: sudo claude-vm enable\)/);
  }
});
test('vm-update: a return that fails too is not tried again, and is named for the owner; the next run names the repo from its start; a good end forgets it', () => {
  const t = world({ ...NEW, keys: [0, 0], verify: FAILS.verify, back: 'echo "repo-keys: FAIL: verify, exit 1"; exit 1' }), r = t.tty('vm-update.sh', [t.sha]);
  assert.equal(r.status, 1); assert.equal(t.calls().filter(isBack).length, 1); assert.match(r.stdout, /taking kumo out again failed too[^]*goes on from here\nsudo /); assert.ok(at(r.stdout).includes(HAND), r.stdout);
  assert.ok(fs.existsSync(join(t.state, 'claude-vm-new-repos')));
  spawnSync('sleep', ['1.1']); const d = t.tty('vm-update.sh', [t.sha]); assert.ok(d.stdout.slice(0, d.stdout.indexOf('step 4 of 6')).includes(HAND), d.stdout);
  for (const o of [{}, { install: 'echo "claude-vm-install: nothing to change"' }]) { const g = world({ ...NEW, keys: [0], ...o }); assert.equal(g.tty('vm-update.sh', [g.sha]).status, 0); assert.equal(fs.existsSync(join(g.state, 'claude-vm-new-repos')), false); }
});
test('vm-update: the clone is tried 3 times: the third good goes on to one verify, none good is one return', () => {
  const twice = 'echo x >>"$W/tries"; [ "$(wc -l <"$W/tries")" = 3 ] || { echo "vm-setup-repos: FAIL: net"; exit 1; }; rm -f "$W/uncloned"';
  const a = world({ ...NEW, keys: [0], repos: twice }), r = a.tty('vm-update.sh', [a.sha]); assert.equal(r.status, 0, r.stdout);
  assert.deepEqual([count(a.calls(), 'claude-vm setup-repos'), count(a.calls(), 'claude-vm verify'), a.calls().filter(isBack).length], [3, 1, 0]);
  const b = world({ ...NEW, keys: [0], repos: FAILS.repos }), x = b.tty('vm-update.sh', [b.sha]); assert.equal(x.status, 1);
  assert.deepEqual([count(b.calls(), 'claude-vm setup-repos'), count(b.calls(), 'claude-vm verify'), b.calls().filter(isBack).length], [3, 0, 1]);
});
test('vm-update: the ssh key run out at the end of the keys: stops there, never "you can leave", nothing installed', () => {
  const t = world({ ...NEW, keys: [0] }), r = t.tty('vm-update.sh', [t.sha], { KEY_OUT: '1' });
  assert.equal(r.status, 1); assert.match(r.stdout, /STOPPED at step 3 of 6: the ssh key's time ran out[^\n]*; nothing installed: the VM and its sessions are as before; the same line again\n/);
  assert.doesNotMatch(r.stdout, /you can leave now/); assert.deepEqual(steps(t.calls()), ['advance', 'repo-keys check']);
});
test('vm-update --without: the repo leaves the copied lists before the keys are looked at; options in any order, anything else refused', () => {
  const t = world({ ...NEW, keys: [0] }), r = t.tty('vm-update.sh', ['--without=kumo', t.sha, '--installer-read=ab']);
  assert.equal(r.status, 0, r.stdout); assert.deepEqual(steps(t.calls()).slice(0, 6), ['advance', 'repo-keys without kumo', 'repo-keys check', 'repo-keys new', 'install --new-repos', 'repo-keys cloned']);
  assert.ok(t.calls().includes(`advance --advance ${t.sha} --installer-read=ab`)); assert.equal(count(t.calls(), 'claude-vm setup-repos'), 0);
  for (const bad of [['--without=kumo'], [t.sha, '--without='], [t.sha, '--without=a b'], [t.sha, "--without=a'b"], [t.sha, '--without=../x'], [t.sha, t.sha], [t.sha, '--without', 'kumo']]) assert.equal(t.run('vm-update.sh', bad).status, 2, bad.join(' '));
  // a source with no repo-keys.sh cannot leave one out: nothing installed
  const u = world(), x = u.tty('vm-update.sh', [u.sha, '--without=kumo']); assert.equal(x.status, 1); assert.match(x.stdout, /leaving kumo out; nothing installed/); assert.equal(count(u.calls(), 'install'), 0);
});
test('vm-update: Go failed (its own line, no line, a PASS with an error): enabled stays, exit 3, the Go line last', () => {
  for (const [go, last] of [['echo "Go: FAIL a hash"; exit 1', 'Go: FAIL a hash'], ['echo x; exit 7', 'Go: FAIL no result line (exit 7)'], ['echo "Go: PASS"; exit 1', 'Go: FAIL no result line (exit 1)'], ['exit 0', 'Go: FAIL no result line (exit 0)']]) {
    const t = world({ keys: [0], go }), r = t.tty('vm-update.sh', [t.sha]);
    assert.equal(r.status, 3, r.stdout); assert.match(r.stdout, /DONE [^]*only Go failed: the VM and its phone sessions are up/); assert.ok(r.stdout.includes(`\n${last}\nsaved `), r.stdout); assert.equal(count(t.calls(), 'claude-vm enable'), 1);
  }
});
test('vm-logs: its box part runs through the quoting, hides sign-in texts; hours checked', () => {
  const t = world(); exe(join(t.w, 'bin/claude-vm'), '#!/bin/bash\necho "vm: running it\'s sk-ant-si-abc.def-1"\n');
  for (const n of ['journalctl', 'getent']) exe(join(t.w, `bin/${n}`), '#!/bin/bash\nexit 0\n');
  const r = t.tty('vm-logs.sh', ['3'], { SUDO_USER: 'x' }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /##### claude-vm status\nvm: running it's sk-ant-\(hidden\)\n/); assert.doesNotMatch(r.stdout, /abc\.def/);
  assert.match(r.stdout, /requests of the last 3 h[^]*--- odd: 0[^]*##### VM: errors in the journal/); assert.match(r.stdout, /vm-logs: done/); assert.equal(count(t.calls(), 'ssh-add'), 1);
  for (const a of ['0', 'x', '100']) assert.equal(t.run('vm-logs.sh', [a]).status, 2, a);
});
test('vm-update: both passwords at the start, before anything is done; the sudo one checked at once, a typo asked again', () => {
  const t = world(), r = t.tty('vm-update.sh', [t.sha], {}, [ANS[0], [BOXPW, 'wrong'], [BOXPW, ''], ANS[1]]), c = t.calls();
  assert.equal(r.status, 0, r.stdout); assert.equal(count(c, 'sudo-check'), 1); assert.equal(count(c, 'sudo'), 1);
  assert.match(r.stdout, /password: \nchecking it on the box...\nthe box did not take it\nthe box's sudo password: \nnothing typed\nthe box's sudo password: \nchecking it on the box...\nok: nothing more is asked\n\nvm-update: both passwords are in[^]*step 1 of 6/);
  assert.ok(c.indexOf('sudo-check') < c.findIndex((l) => l.startsWith('advance')));
  const u = world(), before = u.git(u.origin, 'rev-parse', 'main'), x = u.tty('vm-update.sh', [u.sha], {}, [ANS[0], [BOXPW, 'a'], [BOXPW, 'b'], [BOXPW, 'c']]);
  assert.equal(x.status, 1); assert.match(x.stdout, /STOPPED: no sudo password that the box takes; nothing done/); assert.equal(u.git(u.origin, 'rev-parse', 'main'), before);
  assert.equal(count(u.calls(), 'advance') + count(u.calls(), 'scp') + u.logs().length, 0);
});
test('the box password is never shown, an argument, in the environment or in a file, also when typed ahead', () => {
  for (const ahead of [false, true]) {
    const t = world({ verify: 'cat; env; echo "verify: PASS (1 of 1)"' }), r = t.tty('vm-update.sh', [t.sha], { BOX_PW: 'old', SHELLOPTS: 'allexport' }, ANS, ahead);
    assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /installed, verified, enabled/);
    for (const x of [PW, 'cr\'et']) assert.ok(!r.stdout.includes(x), `shown, ahead ${ahead}`);
    fs.rmSync(join(t.w, 'pw'));
    const all = fs.readdirSync(t.w, { recursive: true }).map((n) => join(t.w, n)).filter((n) => fs.statSync(n).isFile());
    assert.ok(all.some((n) => n.endsWith('/args')) && all.some((n) => n.endsWith('/env')));
    for (const n of all) assert.ok(!fs.readFileSync(n, 'utf8').includes("cr'et"), n);
  }
});
test('box-run: any commands as root in one log, both passwords first, their exit code, no input; not without a terminal', () => {
  const t = world(), r = t.tty('box-run.sh', ['verify', `cat; echo "it's $(echo in)"; claude-vm verify; exit 3`]), c = t.calls();
  assert.equal(r.status, 3, r.stdout); assert.match(r.stdout, /ok: nothing more is asked\nit's in\nverify: PASS[^]*box-run: ended \(exit 3\); tell Claude "verify, check the logs"\nsaved .*\/verify-.*\(exit 3\)\n$/);
  assert.deepEqual([count(c, 'ssh-add'), count(c, 'sudo'), t.logs().length], [1, 1, 1]); assert.match(t.logs()[0][1], /\n\nit's in\nverify: PASS[^]*\nexit: 3\n/);
  const x = t.tty('box-run.sh', ['verify', 'claude-vm verify'], {}, [ANS[0], [BOXPW, 'a'], [BOXPW, 'b'], [BOXPW, 'c']]); assert.equal(x.status, 1); assert.match(x.stdout, /nothing done/); assert.equal(count(t.calls(), 'sudo'), 1);
  for (const bad of [[], ['a'], ['a b', 'x'], ['a', ''], ['a', 'b', 'c']]) assert.equal(t.run('box-run.sh', bad).status, 2, bad.join(' '));
});
test('a dropped connection: the step on the box goes on to its end, and vm-update starts no later one', () => {
  const slow = 'echo a; sleep 0.3; echo b; sleep 0.3; echo c; echo "claude-vm-install: stage 1 done, run verify"; touch "$HOME/end"';
  const t = world({ install: slow }), r = t.tty('vm-update.sh', [t.sha], { DROP: '1' });
  assert.equal(r.status, 1); assert.match(r.stdout, /the connection to the box dropped/); assert.ok(fs.existsSync(join(t.home, 'end'))); assert.equal(count(t.calls(), 'claude-vm'), 0);
  const u = world(), x = u.tty('box-run.sh', ['job', slow], { DROP: '1' });
  assert.equal(x.status, 255); assert.match(x.stdout, /dropped; the commands may still be running/); assert.ok(fs.existsSync(join(u.home, 'end')));
});
test('box_start: a log folder that is a link or missing, or a run outside the base copy, does nothing; typing during the run is thrown away', () => {
  const t = world(), d = join(t.main, 'run-logs'); fs.rmdirSync(d);
  const r = t.tty('box-run.sh', ['job', 'true']); assert.equal(r.status, 2); assert.match(r.stdout, /missing, a link or not a folder: nothing done/);
  fs.mkdirSync(join(t.w, 'else')); fs.symlinkSync(join(t.w, 'else'), d);
  assert.equal(t.tty('box-run.sh', ['job', 'true']).status, 2); assert.equal(fs.readdirSync(join(t.w, 'else')).length, 0); assert.equal(count(t.calls(), 'sudo'), 0);
  const o = world(); o.git(o.base, 'config', '--unset', 'claudebase.main'); const x = o.tty('box-run.sh', ['job', 'true']); assert.equal(x.status, 2); assert.match(x.stdout, /run the base copy's script/); assert.equal(count(o.calls(), 'ssh-add'), 0);
  const u = world(); fs.renameSync(join(u.base, 'templates/ops/box-run.sh'), join(u.base, 'templates/ops/real.sh'));
  fs.writeFileSync(join(u.base, 'templates/ops/box-run.sh'), `bash "$(dirname "$0")/real.sh" "$@"; read -r -t 0.5 x; echo "left:$x"\n`);
  const z = u.tty('box-run.sh', ['job', 'true'], { SSH_EXIT: '255', TTY_CHECK: '1' }, [ANS[0], [BOXPW, PW], ['checking it', 'RETYPED']]); assert.match(z.stdout, /does not answer over ssh\n[^]*nothing done\nleft:\n$/);
  const y = u.tty('box-run.sh', ['job', 'echo begun; sleep 0.5'], {}, [...ANS, ['begun', 'RETYPED']]); assert.match(y.stdout, /\nleft:\n$/); assert.doesNotMatch(u.logs()[0][1], /RETYPED/);
});
