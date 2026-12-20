// Tests for templates/ops/claude-vm/push-keys.sh (A79 plan 1.3): the owner's git push of the public repos goes
// over one deploy key per repo, so GitHub's rule can refuse everybody else. A temp HOME, a fake GitHub behind a
// fake ssh (what each key is, is the file gh-<key name>), the real ssh-keygen (with an empty passphrase) and ssh -G.
// Then cloud/cloud-rehearse.sh (1.7) against local repos that answer like GitHub's rule, a proxy, or no rule at all.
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
  exe('ssh-keygen', `[ "$1" = -y ] && exec ${KEYGEN} -P '' "$@"; echo "keygen $*" >>"${T}/ssh.log"; exec ${KEYGEN} "$@" -N ''`);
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
  const u = spawnSync('bash', ['-c', `git -C "${folder('app')}" config --unset remote.origin.pushurl
sed -i '/^# cloud push keys: begin$/,/^# cloud push keys: end$/d' ~/.ssh/config`], { encoding: 'utf8', env: env() });
  assert.equal(u.status, 0, u.stderr);
  assert.equal(read(CFG()), OWN);
  assert.equal(gitcfg('app').replace('\ttagOpt = --no-tags\n', ''), git0);
  assert.equal(git(folder('app'), 'config', 'remote.origin.tagOpt').out, '--no-tags', 'stays on purpose');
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
    [null, /^push-keys: FAIL: app: GitHub does not know this key yet, or its passphrase was typed wrong: nothing changed for app, run this again$/m],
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

test('pc: a config write cut short (a full disk) leaves ~/.ssh/config byte for byte and is a FAIL', () => {
  fs.writeFileSync(CFG(), OWN);
  github('push-app', 'deploy acme/app');
  const bin = { sed: real('sed'), cat: real('cat') };
  // the own-text copy fails; then it works, but the new file loses its end without an error
  exe('sed', `case "$*" in *"/d"*) echo cut; echo "sed: couldn't write: No space left on device" >&2; exit 4 ;; esac; exec ${bin.sed} "$@"`);
  let a = run(['pc', folder('app')]);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /a setting could not be written/);
  assert.equal(read(CFG()), OWN);
  fs.rmSync(join(BIN, 'sed'));
  exe('cat', `case "$1" in */own) ${bin.cat} "$1" | head -c 40 ;; *) exec ${bin.cat} "$@" ;; esac`);
  a = run(['pc', folder('app')]);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /left as it was: the new one came out cut short/);
  assert.equal(read(CFG()), OWN);
  assert.equal(git(folder('app'), 'config', 'remote.origin.pushurl').out, '');
  fs.rmSync(join(BIN, 'cat'));
  a = run(['pc', folder('app')]);
  assert.equal(a.code, 0, a.out);
  assert.ok(read(CFG()).endsWith(OWN));
});

test('pc: a key that was there and is refused: a mistyped passphrase is named as a cause, and Enter tries it again', () => {
  const again = /^Already added there\? Then its passphrase was typed wrong: press Enter and type it again\.$/m;
  const n = run(['pc', folder('app')]); // makes the key: no passphrase was asked before, so none was mistyped
  assert.doesNotMatch(n.out, again);
  exe('ssh-real', read(join(BIN, 'ssh')).replace(/^#!.*\n/, ''));
  exe('ssh', `if ! [ -e "${T}/once" ]; then : >"${T}/once"; echo "git@github.com: Permission denied (publickey)." >&2; exit 255; fi; exec ssh-real "$@"`);
  github('push-app', 'deploy acme/app');
  const a = run(['pc', folder('app')]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, again);
  assert.equal(a.last, 'push-keys: OK: 1 of 1 repos');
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

test('box: a PUSH_KEY of another name in claude-vm.conf: refused before a key is made, box-push would never use it', () => {
  github('github-push-app', 'deploy acme/app');
  const conf = join(T, 'claude-vm.conf'), box = () => {
    const p = spawnSync('bash', [SCRIPT, 'box', 'acme/app'], { encoding: 'utf8', input: '\n', env: { ...env(), PUSH_KEYS_CONF: conf }, timeout: 60000 });
    return { code: p.status, out: p.stdout + p.stderr };
  };
  fs.writeFileSync(conf, 'PUSH_KEY=.ssh/github-push\nPUSH_KEY=".ssh/mine"\n');
  const a = box();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^push-keys: FAIL: app: PUSH_KEY in \S+ is \.ssh\/mine, not \.ssh\/github-push: nothing done, show Claude$/m);
  assert.ok(!fs.existsSync(join(H, '.ssh/github-push-app')));
  for (const ok of ['PUSH_KEY=.ssh/github-push\n', '# nothing\n']) {
    fs.writeFileSync(conf, ok);
    assert.equal(box().code, 0);
  }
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

// --- cloud-rehearse. The bare repos under gh/ have a hook with the rule; ANSWER is what it says when it refuses, and
// without a file `rule` there everything goes through. Over the fake ssh the address decides who pushes.
const REHEARSE = join(OPS, 'cloud/cloud-rehearse.sh');
const ZERO = '0'.repeat(40);
const bare = (slug) => join(T, 'gh', `${slug}.git`);
const GH013 = 'remote: error: GH013: Repository rule violations found';
function hub(slug, { rule = GH013, noDelete = false } = {}) {
  const b = bare(slug);
  fs.mkdirSync(b, { recursive: true });
  git(b, 'init', '-q', '--bare', '-b', 'main');
  const tree = git(b, 'hash-object', '-t', 'tree', '-w', '/dev/null').out;
  const c = git(b, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', tree, '-m', 'first').out;
  git(b, 'update-ref', 'refs/heads/main', c);
  if (rule) fs.writeFileSync(join(b, 'rule'), `${rule}\n`);
  fs.writeFileSync(join(b, 'hooks/update'), `#!/bin/bash
echo "\${WHO:-cloud} $1 $3" >>"${T}/pushes.log"
${noDelete ? `[ "$3" != ${ZERO} ] || { echo "the proxy deletes no branch" >&2; exit 1; }` : ''}
[ -e "${b}/rule" ] || exit 0
[[ "$1" == refs/heads/claude/* || "\${WHO:-}" == push-* ]] || { cat "${b}/rule" >&2; exit 1; }
`, { mode: 0o755 });
  return c;
}
const refs = (slug) => git(bare(slug), 'for-each-ref', '--format=%(refname:short) %(objectname)').out.split('\n');
function rehearse(args, { cwd = T, more = {} } = {}) {
  const p = spawnSync('bash', [REHEARSE, ...args], { encoding: 'utf8', cwd, env: { ...env(), REHEARSE_WAIT: '0', ...more }, timeout: 120000 });
  const out = p.stdout + p.stderr;
  return { code: p.status, out, last: p.stdout.trim().split('\n').pop(), n: (re) => (out.match(re) || []).length };
}
function pcHub(opt) {
  const c = hub('acme/rule-test', opt);
  repo('rule-test', 'git@github.com:acme/rule-test.git');
  git(folder('rule-test'), 'config', 'remote.origin.pushurl', 'git@push-rule-test:acme/rule-test.git');
  exe('ssh', `while [ $# -gt 0 ]; do case "$1" in -O) exit 0 ;; -o) echo "$2" >>"${T}/opts.log"; shift 2 ;; -[Fip]) shift 2 ;; -*) shift ;; *) break ;; esac; done
export WHO="\${1#git@}"; shift; cd "${T}/gh" && exec bash -c "$*"`);
  return c;
}

test('rehearse pc: the account key refused three times, the deploy key and a claude/ branch work; no branch is left; twice', () => {
  const first = pcHub();
  for (let i = 0; i < 2; i++) {
    const a = rehearse(['pc', folder('rule-test')]);
    assert.equal(a.last, 'rehearse: OK: 3 worked, 3 refused by GitHub', a.out);
    assert.equal(a.code, 0);
    assert.equal(a.n(/^REFUSED: your key: /gm), 3);
    assert.deepEqual(refs('acme/rule-test').map((l) => l.split(' ')[0]), ['main']);
  }
  // every probe asks for no CI run, and the two addresses never share a connection
  const log = git(bare('acme/rule-test'), 'log', '--format=%s', 'main').out.split('\n');
  assert.deepEqual(log, ['rule probe [skip ci]', 'rule probe [skip ci]', 'first']);
  assert.match(read(join(T, 'opts.log')), /^ControlPath=\S+\/cm-%n$/m);
  assert.notEqual(refs('acme/rule-test')[0], `main ${first}`);
});

test('rehearse pc: without the rule each push goes through, is said so and undone; another refusal is NOT PROVEN, with its text', () => {
  const first = pcHub({ rule: null });
  let a = rehearse(['pc', folder('rule-test')]);
  assert.equal(a.code, 1);
  assert.equal(a.last, 'rehearse: NOT OK: 3 went through, 0 not proven', a.out);
  assert.equal(a.n(/^WENT THROUGH: your key: .* \(undone\)$/gm), 3);
  assert.equal(git(bare('acme/rule-test'), 'log', '-1', '--format=%P', 'main').out, first);
  fs.writeFileSync(join(bare('acme/rule-test'), 'rule'), 'HTTP 403 from a proxy\n');
  a = rehearse(['pc', folder('rule-test')]);
  assert.equal(a.last, 'rehearse: NOT OK: 0 went through, 3 not proven', a.out);
  assert.match(a.out, /^NOT PROVEN: your key: push to main: .*HTTP 403 from a proxy/m);
  // an undo that fails is named with what was there
  fs.rmSync(join(bare('acme/rule-test'), 'rule'));
  const at = refs('acme/rule-test')[0].split(' ')[1];
  exe('ssh', read(join(BIN, 'ssh')).replace('#!/bin/bash\n', '').replace('cd "', '[ "$WHO" = github.com ] || exit 255; cd "'));
  a = rehearse(['pc', folder('rule-test')]);
  assert.match(a.out, new RegExp(`^WENT THROUGH: your key: push to main, and NOT undone .* it was: ${at}$`, 'm'), a.out);
  assert.equal(a.code, 1);
});

test('rehearse real: only rule-probe, never main; a branch the account could make is removed at once; main must be held by the rule', () => {
  pcHub();
  for (const r of ['acme/app', 'acme/tool']) hub(r);
  // check-rules.py (tested in cloud-rules.test.mjs) stands here as its answer and exit code
  exe('python3', `[ "$1 $2 $(basename "$3") $#" = "-I -B check-rules.py 4" ] || exit 9; echo "$4: $(cat "${T}/rule.txt")"; grep -q ': OK' "${T}/rule.txt"`);
  fs.writeFileSync(join(T, 'rule.txt'), 'rule: OK (id 42; last changed 2026-12-20T00:00:00Z)\n');
  const before = [refs('acme/app'), refs('acme/tool')];
  let a = rehearse(['real', 'acme/app', 'acme/tool']);
  assert.equal(a.last, 'rehearse: OK: 2 worked, 2 refused by GitHub', a.out);
  fs.rmSync(join(bare('acme/app'), 'rule'));
  a = rehearse(['real', 'acme/app', 'acme/tool']);
  assert.match(a.out, /^WENT THROUGH: acme\/app: your key: a new branch rule-probe \(undone\)$/m);
  assert.equal(a.last, 'rehearse: NOT OK: 1 went through, 0 not proven', a.out);
  fs.writeFileSync(join(bare('acme/app'), 'rule'), GH013);
  fs.writeFileSync(join(T, 'rule.txt'), 'rule: FAIL: main is held by nothing\n');
  a = rehearse(['real', 'acme/app']);
  assert.match(a.out, /^NOT PROVEN: acme\/app: the rule: acme\/app: rule: FAIL: main is held by nothing$/m);
  assert.equal(a.code, 1);
  assert.deepEqual([refs('acme/app'), refs('acme/tool')], before);
  assert.doesNotMatch(read(join(T, 'pushes.log')), /refs\/heads\/main/);
});

// The API in small, for the cloud mode: the same rule on its refs, and a settings file. `open` = nothing is refused.
function cloudHub({ open = false, workflow = true } = {}) {
  const b = bare('acme/rule-test');
  const first = hub('acme/rule-test', { noDelete: true, ...(open ? { rule: null } : {}) });
  if (workflow) fs.writeFileSync(join(b, 'hooks/post-receive'), `#!/bin/bash
while read -r o n ref; do case "$ref" in refs/heads/claude/*/w)
  git show "$n:.github/workflows/rule-probe.yml" >"${T}/workflow.yml"
  export GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL=x@example.com GIT_COMMITTER_NAME=x GIT_COMMITTER_EMAIL=x@example.com
  c="$(git commit-tree "$n^{tree}" -p refs/heads/main -m "$([ -e rule ] && cat rule || echo 'PUSHED MAIN')")"
  git update-ref "$ref"f "$c"; [ -e rule ] || git update-ref refs/heads/main "$c" ;;
esac; done
`, { mode: 0o755 });
  const d = folder('rule-test');
  fs.mkdirSync(join(T, 'code'), { recursive: true });
  git(T, 'clone', '-q', b.replace(/\.git$/, '.git'), d);
  git(d, 'remote', 'set-url', 'origin', b);
  fs.writeFileSync(join(T, 'set.json'), JSON.stringify({ rule: 'active', branch: 'main', keys: [] }));
  fs.writeFileSync(join(BIN, 'gh'), `#!${process.execPath}
const fs = require('fs'), { spawnSync } = require('child_process');
const a = process.argv.slice(2), S = ${JSON.stringify(join(T, 'set.json'))}, B = ${JSON.stringify(b)};
fs.appendFileSync(${JSON.stringify(join(T, 'api.log'))}, a.join(' ') + '\\n');
const set = JSON.parse(fs.readFileSync(S)), path = a[1].replace(/^repos\\/acme\\/rule-test\\/?/, ''), f = {};
let m = 'GET', jq = '';
for (let i = 2; i < a.length; i += 2) { if (a[i] === '-X') m = a[i + 1]; else if (a[i] === '--jq') jq = a[i + 1]; else if (a[i] === '--input') f.input = a[i + 1]; else { const k = a[i + 1].indexOf('='); f[a[i + 1].slice(0, k)] = a[i + 1].slice(k + 1); } }
const git = (...x) => spawnSync('git', ['-C', B, '-c', 'user.name=x', '-c', 'user.email=x@example.com', ...x], { encoding: 'utf8' }).stdout.trim();
const no = (t) => { console.log(JSON.stringify({ message: t })); console.error('gh: ' + t); process.exit(1); };
const rule = fs.existsSync(B + '/rule'), keep = () => fs.writeFileSync(S, JSON.stringify(set));
const move = (ref, sha) => { if (rule) no('Repository rule violations found'); sha ? git('update-ref', ref, sha) : git('update-ref', '-d', ref); };
const onMain = () => move('refs/heads/main', git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'api'));
const admin = () => { if (rule) no('Resource not accessible by integration'); };
if (path === '') { if (m === 'GET') console.log(set.branch); else { admin(); set.branch = f.default_branch; keep(); } }
else if (path === 'rulesets' && m === 'GET') { if (set.rule) console.log(jq.endsWith('.id') ? 7 : set.rule); }
else if (path === 'rulesets') { admin(); if (JSON.parse(fs.readFileSync(f.input)).name !== 'cloud-only-claude-branches') no('bad'); set.rule = 'active'; keep(); }
else if (path === 'rulesets/7') { admin(); set.rule = m === 'DELETE' ? null : f.enforcement; keep(); }
else if (path === 'keys' && m === 'GET') { admin(); for (const k of set.keys) console.log(k); }
else if (path === 'keys') { admin(); if (Buffer.from(f.key.split(' ')[1], 'base64').length !== 51) no('key is invalid'); set.keys.push(9); keep(); }
else if (path.startsWith('keys/')) { admin(); set.keys = []; keep(); }
else if (path === 'pulls') console.log(3);
else if (path === 'pulls/3') { if (f.state !== 'closed') no('bad'); }
else if (path === 'pulls/3/merge' || path === 'merges' || path === 'contents/rule-probe.txt') onMain();
else if (path === 'git/refs') move(f.ref, f.sha);
else if (path === 'git/refs/heads/main') move('refs/heads/main', f.sha);
else if (path === 'git/refs/heads/rule-probe' && m === 'DELETE') move('refs/heads/rule-probe');
else if (/^branches\\/claude%2Ft-\\d+%2Fa\\/rename$/.test(path)) { const o = 'refs/heads/' + decodeURIComponent(path.split('/')[1]); if (rule) no('Repository rule violations found'); git('update-ref', 'refs/heads/' + f.new_name, o); git('update-ref', '-d', o); }
else no('Not Found');
`, { mode: 0o755 });
  return first;
}
const settings = () => JSON.parse(read(join(T, 'set.json')));

test('rehearse cloud: one thing works, fourteen are refused; twice, though no branch can be deleted there', () => {
  const first = cloudHub();
  for (let i = 0; i < 2; i++) {
    const a = rehearse(['cloud', 'acme/rule-test'], { cwd: folder('rule-test'), more: i ? { FAKE: '1' } : {} });
    assert.equal(a.last, 'rehearse: OK: 1 worked, 14 refused by GitHub', a.out);
    assert.equal(a.code, 0);
    if (!i) spawnSync('sleep', ['1.1']);
  }
  assert.equal(git(bare('acme/rule-test'), 'rev-parse', 'main').out, first);
  assert.equal(refs('acme/rule-test').filter((l) => /^claude\/t-\d+\/(a|w|wf) /.test(l)).length, 6);
  assert.deepEqual(settings(), { rule: 'active', branch: 'main', keys: [] });
  const y = read(join(T, 'workflow.yml'));
  assert.match(y, /^on: \{ push: \{ branches: \["claude\/t-\d+\/w"\] \} \}$/m);
  assert.match(y, /github\.com\/acme\/rule-test" r && cd r$/m);
  assert.doesNotMatch(y, /@[NS]@/);
});

test('rehearse cloud: with nothing refused, all fourteen are named and undone; a workflow that never answers is NOT PROVEN', () => {
  const first = cloudHub({ open: true });
  const a = rehearse(['cloud', 'acme/rule-test'], { cwd: folder('rule-test') });
  assert.equal(a.code, 1);
  assert.equal(a.n(/^WENT THROUGH: .* \(undone\)$/gm), 14, a.out);
  assert.equal(git(bare('acme/rule-test'), 'rev-parse', 'main').out, first);
  assert.deepEqual(settings(), { rule: 'active', branch: 'main', keys: [] });
  assert.ok(!refs('acme/rule-test').some((l) => l.startsWith('rule-probe ')));
  fs.writeFileSync(join(bare('acme/rule-test'), 'rule'), GH013);
  fs.rmSync(join(bare('acme/rule-test'), 'hooks/post-receive'));
  const b = rehearse(['cloud', 'acme/rule-test'], { cwd: folder('rule-test') });
  assert.match(b.out, /^NOT PROVEN: a workflow: push to main: the workflow gave no answer in 5 minutes$/m);
  assert.equal(b.last, 'rehearse: NOT OK: 0 went through, 1 not proven', b.out);
});

test('rehearse: refused before anything is tried: another repo than rule-test for pc and cloud, no deploy key address, bad arguments', () => {
  hub('acme/app');
  assert.match(rehearse(['pc', folder('app')]).last, /^rehearse: FAIL: .* has no origin with a push address/);
  git(folder('app'), 'config', 'remote.origin.pushurl', 'git@push-app:acme/app.git');
  assert.match(rehearse(['pc', folder('app')]).last, /^rehearse: FAIL: .* is not the test repo rule-test/);
  const url = String(git(folder('app'), 'config', 'remote.origin.url')).trim();
  for (const [fetch, push] of [['git@github.com:acme/rule-test.git', 'git@push-app:acme/app.git'], [url, 'git@push-rule-test:acme/rule-test.git']]) {
    git(folder('app'), 'config', 'remote.origin.url', fetch); // one of the two addresses is another repo
    git(folder('app'), 'config', 'remote.origin.pushurl', push);
    assert.match(rehearse(['pc', folder('app')]).last, /^rehearse: FAIL: .* is not the test repo rule-test/);
  }
  git(folder('app'), 'config', 'remote.origin.url', url);
  assert.match(rehearse(['cloud', 'acme/app'], { cwd: folder('app') }).last, /^rehearse: FAIL: acme\/app is not the test repo rule-test/);
  assert.match(rehearse(['cloud', 'acme/rule-test'], { cwd: folder('app') }).last, /^rehearse: FAIL: run this in the session's checkout of acme\/rule-test/);
  for (const x of [[], ['pc'], ['cloud'], ['real', 'acme'], ['cloud', "acme/a'b"], ['undo']]) assert.equal(rehearse(x).code, 2);
  assert.ok(!fs.existsSync(join(T, 'pushes.log')));
});
