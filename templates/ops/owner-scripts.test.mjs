// Tests for the owner's step scripts: ssh-unlock.sh, vm-update.sh, vm-logs.sh. Stand-ins for ssh, scp, ssh-agent, ssh-add,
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
const exe = (p, s) => { fs.writeFileSync(p, s, { mode: 0o755 }); return p; };

function world({ install = 'echo "claude-vm-install: stage 1 done, run verify"', verify = 'echo "verify: PASS (109 of 109)"', enable = 'echo "enabled 4 units"', agentHasKey = false } = {}) {
  const w = fs.mkdtempSync(join(T, 'w')), bin = join(w, 'bin'), home = join(w, 'home'), log = join(w, 'calls'), main = join(w, 'bp'), base = join(w, 'bp-base');
  for (const d of [bin, join(home, '.ssh'), join(home, 'claude-vm-src')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(home, '.ssh/id_ed25519'), 'k'); fs.writeFileSync(log, '');
  const say = (n) => `printf '%s\\n' "${n} $*" >>"${log}"\n`;
  exe(join(bin, 'ssh-agent'), `#!/bin/bash\n${say('ssh-agent')}[ "$1" = -a ] && [ "$3" = -t ] || exit 9\necho "$4" >"${w}/life"; ls -ld "$(dirname "$2")" >"${w}/sockdir"; shift 4; SSH_AUTH_SOCK=fake exec "$@"\n`);
  exe(join(bin, 'ssh-add'), `#!/bin/bash\n[ "$1" = -l ] && exit ${agentHasKey ? 0 : 1}\n${say('ssh-add')}exit \${ADD_EXIT:-0}\n`);
  // ssh: the last argument is the remote command, run here with the box's commands on PATH, as sshd's shell would
  exe(join(bin, 'ssh'), `#!/bin/bash\necho "ssh" >>"${log}"\n[ -z "\${SSH_EXIT:-}" ] || case "$*" in *sudo*) exit $SSH_EXIT ;; esac\nexec bash -c "\${!#}"\n`);
  exe(join(bin, 'scp'), `#!/bin/bash\n${say('scp')}mkdir -p "$HOME/claude-vm-src"; cp "${w}/inst" "$HOME/claude-vm-src/install.sh"\n`);
  exe(join(bin, 'sudo'), `#!/bin/bash\necho "sudo" >>"${log}"\nexec "$@"\n`);
  exe(join(w, 'inst'), `#!/bin/bash\necho install >>"${log}"\n${install}\n`);
  exe(join(bin, 'claude-vm'), `#!/bin/bash\necho "claude-vm $1" >>"${log}"\ncase $1 in verify) ${verify} ;; enable) ${enable} ;; esac\n`);
  exe(join(bin, 'run-log'), `#!/bin/bash\necho "run-log $1" >>"${log}"\nshift\nexec "$@"\n`);
  const env = { ...process.env, ...GITENV, HOME: home, PATH: `${bin}:${process.env.PATH}`, SHELL: '/bin/true', VM_UPDATE_WAIT: '0', SSH_UNLOCK_UNTIL: '' };
  const git = (d, ...a) => { const r = spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', env }); assert.equal(r.status, 0, `${a}: ${r.stderr}`); return r.stdout.trim(); };
  const repo = (d, files) => { fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main'); for (const [n, s] of Object.entries(files)) { fs.mkdirSync(join(d, n, '..'), { recursive: true }); exe(join(d, n), s); } git(d, 'add', '-A'); git(d, 'commit', '-qm', 'one');
    const o = `${d}-origin`; spawnSync('git', ['init', '-q', '--bare', '-b', 'main', o], { env }); git(d, 'remote', 'add', 'origin', o); return o; };
  const read = (n) => fs.readFileSync(join(OPS, n), 'utf8');
  const origin = repo(main, { 'templates/ops/vm-update.sh': read('vm-update.sh'), 'templates/ops/ssh-unlock.sh': read('ssh-unlock.sh'), 'templates/ops/vm-logs.sh': read('vm-logs.sh'), 'templates/ops/claude-vm/x': '',
    'claude/install.sh': `#!/bin/bash\necho "advance $*" >>"${log}"\n[ -z "\${ADV_FAIL:-}" ] || exit 1\ngit -C "${base}" fetch -q origin && git -C "${base}" checkout -q --detach "$2"\n` });
  repo(join(main, 'private'), { a: '' }); git(main, 'push', '-q', 'origin', 'main'); git(w, 'clone', '-q', origin, base); git(base, 'checkout', '-q', '--detach'); git(base, 'config', 'claudebase.main', main);
  fs.writeFileSync(join(main, 'new'), 'x'); git(main, 'add', 'new'); git(main, 'commit', '-qm', 'two');
  return { w, home, main, base, origin, git, sha: git(main, 'rev-parse', 'main'), calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run: (n, a = [], e = {}) => spawnSync('bash', [join(base, 'templates/ops', n), ...a], { encoding: 'utf8', env: { ...env, ...e }, cwd: w }) };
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
  const t = world(), r = t.run('vm-update.sh', [t.sha]), c = t.calls();
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /DONE \(\d\d:\d\d\): installed, verified, enabled/);
  assert.equal(t.git(t.origin, 'rev-parse', 'main'), t.sha); assert.equal(t.git(t.base, 'rev-parse', 'HEAD'), t.sha);
  for (const x of ['ssh-add', 'sudo', 'run-log']) assert.equal(count(c, x), 1, x);
  const order = ['advance', 'scp', 'sudo', 'install', 'claude-vm verify', 'claude-vm enable'].map((x) => c.findIndex((l) => l.startsWith(x)));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), `${order}\n${c.join('\n')}`);
});
test('vm-update: a failed verify shows the failing lines and never enables; so does one with no PASS line', () => {
  const t = world({ verify: 'echo "verify: ok"; echo "scan: HIT x 2 parts"; echo "verify: FAIL leak scan"; exit 1' }), r = t.run('vm-update.sh', [t.sha]);
  assert.equal(r.status, 1); assert.match(r.stdout, /STOPPED at step 5 of 6[^]*HIT x 2 parts\nverify: FAIL leak scan\n[^]*check the logs/); assert.equal(count(t.calls(), 'claude-vm enable'), 0);
  const u = world({ verify: 'echo odd' }); assert.equal(u.run('vm-update.sh', [u.sha]).status, 1); assert.equal(count(u.calls(), 'claude-vm enable'), 0);
});
test('vm-update: install held by another job is tried once more; a failed install runs no verify; nothing to change ends well', () => {
  const held = 'echo "claude-vm-install: FAIL: x: run install again once it ends"; exit 1';
  const a = world({ install: `[ -e "$HOME/once" ] && echo "claude-vm-install: stage 1 done, run verify" || { touch "$HOME/once"; ${held}; }` });
  assert.equal(a.run('vm-update.sh', [a.sha]).status, 0); assert.equal(count(a.calls(), 'install'), 2);
  const b = world({ install: held }); assert.equal(b.run('vm-update.sh', [b.sha]).status, 1); assert.equal(count(b.calls(), 'install'), 2); assert.equal(count(b.calls(), 'claude-vm verify'), 0);
  const c = world({ install: 'echo "claude-vm-install: nothing to change"' }), r = c.run('vm-update.sh', [c.sha]); assert.equal(r.status, 0); assert.match(r.stdout, /no verify needed/); assert.equal(count(c.calls(), 'claude-vm verify'), 0);
});
test('vm-update: main moved on, a base that does not move, a dropped connection and a run outside the base each stop', () => {
  const t = world(), before = t.git(t.origin, 'rev-parse', 'main'); fs.writeFileSync(join(t.main, 'n2'), ''); t.git(t.main, 'add', 'n2'); t.git(t.main, 'commit', '-qm', 'three');
  const r = t.run('vm-update.sh', [t.sha]); assert.equal(r.status, 1); assert.match(r.stdout, /step 1 of 6: main is not at/); assert.equal(t.git(t.origin, 'rev-parse', 'main'), before);
  const a = world(), x = a.run('vm-update.sh', [a.sha], { ADV_FAIL: '1' }); assert.match(x.stdout, /step 2 of 6/); assert.equal(count(a.calls(), 'scp'), 0);
  const d = world(), y = d.run('vm-update.sh', [d.sha], { SSH_EXIT: '255' }); assert.equal(y.status, 1); assert.match(y.stdout, /connection to the box dropped/);
  assert.equal(spawnSync('bash', [join(d.main, 'templates/ops/vm-update.sh'), d.sha], { encoding: 'utf8', env: { ...process.env, ...GITENV } }).status, 2);
  for (const bad of [[], ['abc'], [d.sha, '--x']]) assert.equal(d.run('vm-update.sh', bad).status, 2);
});
test('vm-logs: its box part runs through the quoting, hides sign-in texts; hours checked', () => {
  const t = world(); exe(join(t.w, 'bin/claude-vm'), '#!/bin/bash\necho "vm: running it\'s sk-ant-si-abc.def-1"\n');
  for (const n of ['journalctl', 'getent']) exe(join(t.w, `bin/${n}`), '#!/bin/bash\nexit 0\n');
  const r = t.run('vm-logs.sh', ['3'], { SUDO_USER: 'x' }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /##### claude-vm status\nvm: running it's sk-ant-\(hidden\)\n/); assert.doesNotMatch(r.stdout, /abc\.def/);
  assert.match(r.stdout, /requests of the last 3 h[^]*--- odd: 0[^]*##### VM: errors in the journal/); assert.match(r.stdout, /vm-logs: done/); assert.equal(count(t.calls(), 'ssh-add'), 1);
  for (const a of ['0', 'x', '100']) assert.equal(t.run('vm-logs.sh', [a]).status, 2, a);
});
