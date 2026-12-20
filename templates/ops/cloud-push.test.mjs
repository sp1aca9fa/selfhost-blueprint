// Tests for templates/ops/claude-vm/push-keys.sh (A79 plan 1.3): the owner's git push of the public repos goes
// over one deploy key per repo, so GitHub's rule can refuse everybody else. A temp HOME, a fake GitHub behind a
// fake ssh (what each key is, is the file gh-<key name>), the real ssh-keygen (with an empty passphrase) and ssh -G.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(OPS, 'claude-vm/push-keys.sh');
const real = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const SSH = real('ssh'), KEYGEN = real('ssh-keygen');
let T, H, BIN;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const CFG = () => join(H, '.ssh/config');
const env = () => ({ PATH: `${BIN}:${process.env.PATH}`, HOME: H, TMPDIR: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
const exe = (n, body) => fs.writeFileSync(join(BIN, n), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
function git(dir, ...a) {
  const p = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: env() });
  return { code: p.status, out: p.stdout.trim(), all: p.stdout + p.stderr };
}
const folder = (n) => join(T, 'code', n);
function repo(n, url) {
  fs.mkdirSync(folder(n), { recursive: true });
  git(folder(n), 'init', '-q', '-b', 'main');
  git(folder(n), 'remote', 'add', 'origin', url);
}
// What GitHub says to a key: 'deploy acme/app', 'read acme/app', 'account acme', 'down', or nothing (unknown).
const github = (key, what) => fs.writeFileSync(join(T, `gh-${key}`), `${what}\n`);
function run(args, input = '\n\n\n') {
  const p = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', input, env: env(), timeout: 60000 });
  return { code: p.status, out: p.stdout + p.stderr, last: p.stdout.trim().split('\n').pop() };
}
const gitcfg = (n) => read(join(folder(n), '.git/config'));
const G = (host) => spawnSync(SSH, ['-F', CFG(), '-G', host], { encoding: 'utf8', env: env() }).stdout;
const OWN = 'ServerAliveInterval 17\nAddKeysToAgent yes\n\nHost box\n  HostName 192.0.2.7\n  User me\n\nHost *\n  IdentityFile ~/.ssh/id_ed25519\n  ControlMaster auto\n  ControlPath ~/.ssh/cm-%C\n  Compression yes';

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'cloud-push-'));
  H = join(T, 'home'); BIN = join(T, 'bin');
  fs.mkdirSync(join(H, '.ssh'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(BIN);
  exe('ssh-keygen', `echo "keygen $*" >>"${T}/ssh.log"; exec ${KEYGEN} "$@" -N ''`);
  exe('ssh', `echo "ssh $*" >>"${T}/ssh.log"
while [ $# -gt 0 ]; do case "$1" in -O) exit 0 ;; -i) key="$(basename "$2")"; shift 2 ;; -[Fo]) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift; read -r kind who <"${T}/gh-$key" 2>/dev/null || kind=none
case "$kind" in
  none) echo "git@github.com: Permission denied (publickey)." >&2; exit 255 ;;
  down) echo "ssh: connect to host github.com port 22: Connection timed out" >&2; exit 255 ;;
esac
if [ $# = 0 ]; then echo "Hi $who! You've successfully authenticated, but GitHub does not provide shell access." >&2; exit 1; fi
[ "$*" = "git-receive-pack '$who.git'" ] || { echo "ERROR: Repository not found." >&2; exit 1; }
[ "$kind" = deploy ] || { echo "ERROR: The key you are authenticating with has been marked as read only." >&2; exit 1; }
printf '00b1%040d refs/heads/main\\0report-status delete-refs\\n0000' 1; cat >/dev/null`);
  repo('app', 'git@github.com:acme/app.git');
  repo('tool', 'https://github.com/acme/tool.git');
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

test('pc: the key is made and shown, proven after Enter, then set; a second run changes no byte; fetches as before; the undo lines give both configs back', () => {
  fs.writeFileSync(CFG(), OWN, { mode: 0o640 });
  fs.chmodSync(CFG(), 0o640);
  const before = [G('github.com'), G('box')], git0 = gitcfg('app');
  github('push-app', 'deploy acme/app');
  github('push-tool', 'deploy acme/tool');
  const a = run(['pc', folder('app'), folder('tool')]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^ssh-ed25519 \S+ push-app$/m);
  assert.match(a.out, /https:\/\/github\.com\/acme\/app\/settings\/keys\/new/);
  assert.match(a.out, /^push-keys: OK: app: git push uses ~\/\.ssh\/push-app, a deploy key of acme\/app that can write$/m);
  assert.equal(a.last, 'push-keys: OK: 2 of 2 repos');
  assert.equal(git(folder('app'), 'remote', 'get-url', 'origin').out, 'git@github.com:acme/app.git');
  assert.equal(git(folder('tool'), 'remote', 'get-url', 'origin').out, 'https://github.com/acme/tool.git');
  assert.equal(git(folder('tool'), 'remote', 'get-url', '--push', 'origin').out, 'git@push-tool:acme/tool.git');
  assert.equal(git(folder('app'), 'config', 'remote.origin.tagOpt').out, '--no-tags');
  // the owner's own hosts answer as before, options before their first Host included
  assert.deepEqual([G('github.com'), G('box')], before);
  assert.match(before[0], /^serveraliveinterval 17$/m);
  // a push host: our key first, GitHub's host key by name, no agent and no shared connection
  const P = G('push-app');
  for (const re of [/^hostname github\.com$/m, /^user git$/m, /^identitiesonly yes$/m, /^hostkeyalias github\.com$/m, /^addkeystoagent false$/m, /^controlmaster false$/m, /^identityagent none$/m]) assert.match(P, re);
  assert.doesNotMatch(P, /^controlpath (?!none)/m);
  assert.equal(/^identityfile (.*)$/m.exec(P)[1], join(H, '.ssh/push-app'));
  assert.equal(fs.statSync(CFG()).mode & 0o777, 0o640);
  // every proof used that key alone and the pinned host key
  for (const l of read(join(T, 'ssh.log')).split('\n').filter((x) => /^ssh .*git@github/.test(x))) {
    assert.match(l, /-F \/dev\/null -i \S+\/\.ssh\/push-(app|tool) -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes/);
  }
  const snap = [read(CFG()), gitcfg('app'), gitcfg('tool'), read(join(H, '.ssh/push-app'))];
  const b = run(['pc', folder('app'), folder('tool')], '');
  assert.equal(b.last, 'push-keys: OK: 2 of 2 repos', b.out);
  assert.doesNotMatch(b.out, /settings\/keys\/new/);
  assert.deepEqual([read(CFG()), gitcfg('app'), gitcfg('tool'), read(join(H, '.ssh/push-app'))], snap);
  assert.equal(read(join(T, 'ssh.log')).match(/^keygen /gm).length, 2);
  // A79 plan section 5, step 4
  const u = spawnSync('bash', ['-c', `git -C "${folder('app')}" config --unset remote.origin.pushurl; git -C "${folder('app')}" config --unset remote.origin.tagOpt
sed -i '/^# cloud push keys: begin$/,/^# cloud push keys: end$/d' ~/.ssh/config`], { encoding: 'utf8', env: env() });
  assert.equal(u.status, 0, u.stderr);
  assert.equal(read(CFG()), OWN);
  assert.equal(gitcfg('app'), git0);
});

test('pc: the default folders are the three beside the blueprint holding the script; no ssh config yet is fine', () => {
  for (const n of ['selfhost-blueprint', 'saku', 'tora-v2']) { repo(n, `git@github.com:acme/${n}.git`); github(`push-${n}`, `deploy acme/${n}`); }
  const base = join(T, 'code/selfhost-blueprint-base/templates/ops/claude-vm');
  fs.mkdirSync(base, { recursive: true });
  for (const f of ['push-keys.sh', 'claude-vm-git.sh']) fs.copyFileSync(join(OPS, 'claude-vm', f), join(base, f));
  const p = spawnSync('bash', [join(base, 'push-keys.sh'), 'pc'], { encoding: 'utf8', input: '\n\n\n', env: env() });
  assert.equal(p.stdout.trim().split('\n').pop(), 'push-keys: OK: 3 of 3 repos', p.stdout + p.stderr);
  assert.equal(fs.statSync(CFG()).mode & 0o777, 0o600);
  assert.equal(read(CFG()).match(/^Host push-/gm).length, 3);
  assert.match(read(CFG()), /^Match all\n# cloud push keys: end\n$/m);
});

test('pc: a key GitHub does not take as a writing deploy key of that repo changes nothing for it; the others go on', () => {
  fs.writeFileSync(CFG(), OWN);
  const git0 = gitcfg('app');
  const cases = [
    [null, /^push-keys: FAIL: app: GitHub does not know this key yet: nothing changed for app, run this again after adding it$/m],
    ['account acme', /^push-keys: FAIL: app: GitHub knows this key as your account \(Hi acme\), not as the repo: remove it at https:\/\/github\.com\/settings\/keys and add it at https:\/\/github\.com\/acme\/app\/settings\/keys\/new$/m],
    ['deploy acme/other', /^push-keys: FAIL: app: GitHub knows this key as a deploy key of acme\/other, not of acme\/app/m],
    ['read acme/app', /^push-keys: FAIL: app: the key can only read: delete it at https:\/\/github\.com\/acme\/app\/settings\/keys and add it again with "Allow write access" ticked$/m],
    ['down', /^push-keys: FAIL: app: no answer from GitHub \(ssh: connect to host github\.com port 22: Connection timed out\): nothing changed for app$/m],
  ];
  github('push-tool', 'deploy acme/tool');
  for (const [what, re] of cases) {
    if (what) github('push-app', what); else fs.rmSync(join(T, 'gh-push-app'), { force: true });
    const a = run(['pc', folder('app'), folder('tool')]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    assert.equal(a.last, 'push-keys: FAIL: 1 of 2 repos (the FAIL lines above say why)');
    assert.equal(gitcfg('app'), git0);
    assert.doesNotMatch(read(CFG()), /Host push-app/);
    assert.match(read(CFG()), /^Host push-tool$/m);
  }
  // a working repo keeps its section when another is run alone
  github('push-app', 'deploy acme/app');
  assert.equal(run(['pc', folder('app')]).code, 0);
  assert.deepEqual(read(CFG()).match(/^Host push-.*$/gm), ['Host push-tool', 'Host push-app']);
});

test('pc: refused with nothing written: another host, no repo, a push address of the owner, half a block in the ssh config, bad arguments', () => {
  repo('lab', 'git@gitlab.com:acme/lab.git');
  github('push-app', 'deploy acme/app');
  for (const [d, re] of [[folder('lab'), /FAIL: lab: .* is not a github\.com address/], [join(T, 'none'), /FAIL: none: no git repo with a remote named origin/]]) {
    const a = run(['pc', d]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
  }
  git(folder('app'), 'config', 'remote.origin.pushurl', 'git@github.com:me/fork.git');
  assert.match(run(['pc', folder('app')]).out, /FAIL: app: it already pushes to git@github\.com:me\/fork\.git/);
  git(folder('app'), 'config', '--unset', 'remote.origin.pushurl');
  for (const broken of ['# cloud push keys: begin\nHost x\n', '# cloud push keys: end\n# cloud push keys: begin\n']) {
    fs.writeFileSync(CFG(), broken);
    const a = run(['pc', folder('app')]);
    assert.match(a.last, /^push-keys: FAIL: the "cloud push keys" lines in ~\/\.ssh\/config are not one whole block/, a.out);
    assert.equal(read(CFG()), broken);
  }
  assert.equal(read(join(T, 'ssh.log')), '');
  for (const a of [[], ['box'], ['undo'], ['box', 'acme'], ['box', "acme/a'b"]]) assert.equal(run(a).code, 2);
});

test('box: the key box-push looks for, proven; no git or ssh setting is touched', () => {
  github('github-push-app', 'deploy acme/app');
  const a = run(['box', 'acme/app']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^push-keys: OK: app: box-push pushes with ~\/\.ssh\/github-push-app, a deploy key of acme\/app that can write$/m);
  assert.equal(a.last, 'push-keys: OK: 1 of 1 repos');
  assert.ok(!fs.existsSync(CFG()));
  assert.equal(fs.statSync(join(H, '.ssh/github-push-app')).mode & 0o777, 0o600);
});

// GitHub's rule in small: the account may move claude/ branches only, the deploy key anything.
test('two addresses: the account one is refused for main, the push address works, fetch still reads the first and takes no tag', () => {
  const bare = join(T, 'gh/acme/app.git');
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  fs.writeFileSync(join(bare, 'hooks/update'), '#!/bin/bash\n[[ "$1" == refs/heads/claude/* ]] || [ "$WHO" = push-app ] || { echo "GH013: Repository rule violations found for $1." >&2; exit 1; }\n', { mode: 0o755 });
  exe('gitssh', `echo "$1" >>"${T}/who.log"; export WHO="\${1#git@}"; cd "${T}/gh" && exec bash -c "$2"`);
  github('push-app', 'deploy acme/app');
  assert.equal(run(['pc', folder('app')]).code, 0);
  const d = folder('app');
  for (const [k, v] of [['user.name', 'x'], ['user.email', 'x@example.com'], ['core.sshCommand', join(BIN, 'gitssh')], ['ssh.variant', 'simple']]) git(d, 'config', k, v);
  git(d, 'commit', '-q', '--allow-empty', '-m', 'one');
  const no = git(d, 'push', 'git@github.com:acme/app.git', 'main');
  assert.notEqual(no.code, 0);
  assert.match(no.all, /GH013/);
  const yes = git(d, 'push', 'origin', 'main');
  assert.equal(yes.code, 0, yes.all);
  // a tag a cloud session could push, named like the branch people compare with
  git(bare, 'tag', 'origin/main', 'main');
  fs.rmSync(join(T, 'who.log'));
  const f = git(d, 'fetch', 'origin');
  assert.equal(f.code, 0, f.all);
  assert.equal(read(join(T, 'who.log')), 'git@github.com\n');
  assert.equal(git(d, 'tag').out, '');
});
