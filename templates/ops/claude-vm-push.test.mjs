// Tests for templates/ops/claude-vm chunk C4 of the A75 plan: vm-git-serve (the VM's side of the fetch
// key), box-push and claude-vm-bundle. Real git on temp repos: the VM's clones under GUEST_ROOT, GitHub as
// local bare repos. A fake ssh runs the real vm-git-serve for vmfetch@ (as sshd's forced command would) and
// git's own upload-pack or receive-pack for git@github.com. Fakes: ssh, id, getent, df, pgrep. BOX_ROOT
// prefixes the host's paths. Every test plants, in the VM's repo and the host's home, hooks, fsmonitor,
// core.sshCommand, filters and textconv that would write to $T/pwned if anything ran them.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const VMIP = '192.168.123.10';
const REPOS = 'acme/app public\nacme/tool public\n';

let T, ROOT, FAKE, BIN, LIBVM, GROOT, GH, H, M;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const vmdir = (repo) => join(GROOT, 'home/claude/code', repo);
const pwned = () => read(join(T, 'pwned'));

// git for the test's own setup: no config but this, never a hook.
const GENV = () => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' });
function g(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main', '-C', dir, ...args],
    { encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
// commit <repo dir> <msg> <{path: text | null (removed) | {link} | {gitlink}}>: one commit, its sha.
function commit(dir, msg, files) {
  for (const [p, v] of Object.entries(files)) {
    if (v === null) g(dir, 'rm', '-q', '--', p);
    else if (typeof v === 'string' || Buffer.isBuffer(v)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
    else if (v.link) { fs.mkdirSync(dirname(join(dir, p)), { recursive: true }); fs.symlinkSync(v.link, join(dir, p)); g(dir, 'add', '--', p); }
    else g(dir, 'update-index', '--add', '--cacheinfo', `160000,${v.gitlink},${p}`);
  }
  g(dir, 'commit', '-q', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}
const ghRefs = (repo) => g(join(GH, `acme/${repo}.git`), 'for-each-ref', '--format=%(refname) %(objectname)');
const ghHas = (repo, ref) => spawnSync('git', ['-C', join(GH, `acme/${repo}.git`), 'rev-parse', '-q', '--verify', ref], { encoding: 'utf8', env: GENV() }).stdout.trim();

// A script that, if run, records <label> in $T/pwned.
function evil(label) {
  const p = join(T, 'evil', label);
  exe(p, `echo ${label} >>"${join(T, 'pwned')}"; exit 0`);
  return p;
}
// The VM's repo and the host's home and mirror, each with everything a host git could be tricked into running.
function plant(repo = 'app') {
  const d = vmdir(repo), gd = join(d, '.git');
  const hooks = ['pre-push', 'post-update', 'reference-transaction', 'pre-auto-gc', 'post-checkout', 'fsmonitor-watchman', 'pre-receive', 'update', 'post-receive'];
  for (const h of hooks) fs.copyFileSync(evil(`vmhook-${h}`), join(gd, 'hooks', h)), fs.chmodSync(join(gd, 'hooks', h), 0o755);
  fs.mkdirSync(join(T, 'evilhooks'), { recursive: true });
  for (const h of hooks) fs.copyFileSync(evil(`hookspath-${h}`), join(T, 'evilhooks', h)), fs.chmodSync(join(T, 'evilhooks', h), 0o755);
  fs.appendFileSync(join(gd, 'config'), `[core]\n\tfsmonitor = ${evil('vm-fsmonitor')}\n\tsshCommand = ${evil('vm-sshcommand')}\n` +
    `\thooksPath = ${join(T, 'evilhooks')}\n\tpager = ${evil('vm-pager')}\n\tgitProxy = ${evil('vm-gitproxy')}\n` +
    `[filter "evil"]\n\tclean = ${evil('vm-filter-clean')}\n\tsmudge = ${evil('vm-filter-smudge')}\n\tprocess = ${evil('vm-filter-process')}\n\trequired = true\n` +
    `[diff "evil"]\n\ttextconv = ${evil('vm-textconv')}\n\tcommand = ${evil('vm-diffcommand')}\n` +
    `[uploadpack]\n\tpackObjectsHook = ${evil('vm-packobjectshook')}\n`);
  w(join(gd, 'info/attributes'), '* filter=evil diff=evil\n');
  const hostEvil = `[core]\n\tfsmonitor = ${evil('host-fsmonitor')}\n\tsshCommand = ${evil('host-sshcommand')}\n\thooksPath = ${join(T, 'evilhooks')}\n` +
    `\tattributesFile = ${join(T, 'evil-attributes')}\n[url "file:///nonexistent/"]\n\tinsteadOf = git@github.com:\n` +
    `[filter "evil"]\n\tclean = ${evil('host-filter')}\n\tsmudge = ${evil('host-filter')}\n[diff "evil"]\n\ttextconv = ${evil('host-textconv')}\n`;
  w(join(H, '.gitconfig'), hostEvil);
  w(join(H, '.config/git/config'), hostEvil);
  w(join(T, 'evil-attributes'), '* filter=evil diff=evil\n');
}
// The mirror a previous run left, then tampered with.
function plantMirror() {
  w(join(M, 'config'), `[core]\n\tbare = true\n\tfsmonitor = ${evil('mirror-fsmonitor')}\n\thooksPath = ${join(T, 'evilhooks')}\n` +
    `[filter "evil"]\n\tclean = ${evil('mirror-filter')}\n[diff "evil"]\n\ttextconv = ${evil('mirror-textconv')}\n`);
  for (const h of ['reference-transaction', 'pre-push', 'post-update']) {
    fs.copyFileSync(evil(`mirror-${h}`), join(M, 'hooks', h));
    fs.chmodSync(join(M, 'hooks', h), 0o755);
  }
  w(join(M, 'info/attributes'), '* filter=evil diff=evil\n');
}

function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-push-'));
  [ROOT, FAKE, BIN, GROOT, GH] = ['root', 'fake', 'bin', 'guest', 'gh'].map((d) => join(T, d));
  H = r('home/owner');
  M = join(H, '.local/share/claude-vm/mirrors/app.git');
  fs.mkdirSync(FAKE, { recursive: true });
  fs.mkdirSync(join(T, 'tmp'));
  // The host's copy of the scripts, as install.sh lays them out, with the test's repos.conf.
  LIBVM = join(T, 'lib/claude-vm');
  fs.cpSync(VM, LIBVM, { recursive: true });
  fs.copyFileSync(join(OPS, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  w(join(LIBVM, 'guest/repos.conf'), REPOS);
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner')
    .replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=0'));
  w(join(H, '.ssh/github-push'), 'not a real key: the fake ssh ignores it\n');
  w(join(H, '.ssh/claude-vm-fetch'), 'not a real key\n');
  fs.mkdirSync(r('var/lib/selfhost-box/claude-vm-bundles'), { recursive: true, mode: 0o700 });
  fs.chmodSync(r('var/lib/selfhost-box/claude-vm-bundles'), 0o700);
  // The VM: its root marker, repos.conf, claude's clones.
  w(join(GROOT, '.guest-test-root'));
  w(join(GROOT, 'etc/claude-vm/repos.conf'), REPOS);
  const SERVE = join(LIBVM, 'guest/vm-git-serve.sh');
  exe(join(BIN, 'ssh'), `echo "ssh $*" >>"${f('ssh.log')}"
while [ $# -gt 0 ]; do
  case "$1" in
    -O) [ "$2" != exit ] || exit 0; shift 2 ;;
    -[FiopSlcEJLRDWwbBeIm]) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"; shift; cmd="$*"
case "$host" in
  vmfetch@${VMIP})
    if [ -f "${f('size')}" ] && [[ "$cmd" == size\\ * ]]; then cat "${f('size')}"; exit 0; fi
    # W98 fix 1: exit124 '<regex>': the VM's git timed out on that command (item 9); bigheads: a list of
    # branches over 1 MiB (item 13; cut short by the box's head, it exits 141 as ssh would); linger: a process left behind, holding what this ssh was handed (item 11)
    if [ -f "${f('exit124')}" ]; then read -r re <"${f('exit124')}"; [[ ! "$cmd" =~ $re ]] || exit 124; fi
    if [ -f "${f('bigheads')}" ] && [[ "$cmd" == heads\\ * ]]; then yes "$(printf '0%.0s' {1..40}) $(printf 'b%.0s' {1..150})" | head -c 2000000; exit "\${PIPESTATUS[1]}"; fi
    [ ! -f "${f('linger')}" ] || { sleep 8 </dev/null >/dev/null 2>&1 & }
    if [ -f "${f('slow')}" ]; then read -r re t <"${f('slow')}"; [[ ! "$cmd" =~ $re ]] || sleep "$t"; fi
    # W98: the bytes each answer moved, one line '<command>|<bytes>' in moved.log
    env -i "PATH=$PATH" "TMPDIR=${join(T, 'tmp')}" GUEST_ROOT="${GROOT}" "SSH_ORIGINAL_COMMAND=$cmd" bash "${SERVE}" | { n="$(set -o pipefail; tee /dev/fd/3 | wc -c)" || n="$n cut"; echo "$cmd|\${n% cut}" >>"${f('moved.log')}"; [ "$n" = "\${n% cut}" ]; } 3>&1
    s=("\${PIPESTATUS[@]}")
    [ ! -f "${f('after-heads')}" ] || [[ "$cmd" != heads\\ * ]] || bash "${f('after-heads')}"
    # a cut write (ulimit -f) fails the call, as the real ssh would
    [ "\${s[0]}" = 0 ] || exit "\${s[0]}"
    exit "\${s[1]}" ;;
  git@github.com)
    [[ "$cmd" =~ ^git-(upload|receive)-pack\\ \\'([a-z0-9/.-]+)\\'$ ]] || { echo "fake github: refused $cmd" >&2; exit 1; }
    echo "github \${BASH_REMATCH[1]}-pack \${BASH_REMATCH[2]}" >>"${f('ssh.log')}"
    exec env -i "PATH=$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null "\${BASH_REMATCH[1]}-pack" "${GH}/\${BASH_REMATCH[2]}" ;;
  *) echo "fake ssh: unknown host $host" >&2; exit 255 ;;
esac`);
  exe(join(BIN, 'id'), `u="$(cat "${f('uid')}" 2>/dev/null || echo 1000)"
case "$1" in -u) echo "$u" ;; -un) if [ "$u" = 0 ]; then echo root; else echo owner; fi ;; *) echo "uid=$u" ;; esac`);
  exe(join(BIN, 'getent'), '[ "$1 $2" = "passwd owner" ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"');
  exe(join(BIN, 'df'), `[ ! -f "${f('df-fail')}" ] || exit 1\n[ ! -f "${f('df-slow')}" ] || { rm -f "${f('df-slow')}"; sleep 3; }\nexec ${which('df')} "$@"`);
  // the real pgrep would see other test files' processes
  exe(join(BIN, 'pgrep'), 'exit 1');

  // app: GitHub main at c2 (c1 has tools/x.mjs v1, c2 v2); the VM's clone in step, with a branch fix.
  const app = vmdir('app');
  fs.mkdirSync(app, { recursive: true });
  g(app, 'init', '-q');
  commit(app, 'c1', { 'README.md': 'app\n', 'tools/x.mjs': 'v1\n', 'src/a.txt': 'a\n' });
  commit(app, 'c2', { 'tools/x.mjs': 'v2\n' });
  for (const repo of ['app', 'tool']) g(T, 'init', '-q', '--bare', join(GH, `acme/${repo}.git`));
  g(app, 'push', '-q', join(GH, 'acme/app.git'), 'main');
  g(app, 'checkout', '-q', '-b', 'fix');
  commit(app, 'Fix the dates\n\nLonger text.', { 'src/a.txt': 'a fixed\n' });
  g(app, 'checkout', '-q', 'main');
  // tool: cloned in the VM, on GitHub too.
  const tool = vmdir('tool');
  fs.mkdirSync(tool, { recursive: true });
  g(tool, 'init', '-q');
  commit(tool, 't1', { 'x.txt': 'x\n' });
  g(tool, 'push', '-q', join(GH, 'acme/tool.git'), 'main');
}
beforeEach(fresh);
afterEach(() => { fs.rmSync(T, { recursive: true, force: true }); T = undefined; });

const ENV = () => ({ PATH: `${BIN}:${process.env.PATH}`, BOX_ROOT: ROOT, TZ: 'UTC', LC_ALL: 'C', HOME: H, TMPDIR: join(T, 'tmp') });
function push(args, input = 'yes\n') {
  const p = spawnSync('bash', [join(LIBVM, 'box-push.sh'), ...args], { encoding: 'utf8', input, env: ENV(), timeout: 120000 });
  // git's own messages (stderr) first: the script's verdict is the last line of its stdout
  return { code: p.status, out: p.stderr + p.stdout };
}
// the last line, without the prompt a piped "yes" leaves before it
const tail = (s) => s.trim().split('\n').pop().replace(/^.*Type yes: /, '');
const pushed = () => read(f('ssh.log')).includes('github receive-pack');
const mirrorHas = (sha) => spawnSync('git', ['--git-dir', M, 'cat-file', '-e', sha], { env: GENV() }).status === 0;

test('box-push: a branch shown, confirmed and pushed as a new branch; nothing a VM repo, the home or the mirror plants runs', () => {
  plant();
  // the plants are live: plain git in the VM's repo runs its fsmonitor
  spawnSync('git', ['-C', vmdir('app'), 'status'], { env: GENV() });
  assert.match(pwned(), /vm-fsmonitor/);
  fs.rmSync(join(T, 'pwned'));
  const fixTip = g(vmdir('app'), 'rev-parse', 'fix');
  const a = push(['app', 'fix']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /box-push: 1 commit\(s\) from the VM's fix to acme\/app fix \(a new branch\):/);
  assert.match(a.out, /Fix the dates\n\s*\n\s*Longer text\./);
  assert.match(a.out, /src\/a\.txt \| 2 \+-/);
  assert.match(a.out, /Type yes: /);
  assert.equal(tail(a.out), `box-push: OK: pushed 1 commit(s) to acme/app fix (now ${fixTip.slice(0, 12)})`);
  assert.equal(ghHas('app', 'refs/heads/fix'), fixTip);
  assert.equal(pwned(), '');
  // the VM was reached only as vmfetch, never with the owner's agent; GitHub with the pinned key
  const L = read(f('ssh.log')).split('\n').filter((l) => l.startsWith('ssh '));
  for (const l of L.filter((x) => x.includes(`vmfetch@${VMIP}`))) {
    assert.match(l, /-F \/dev\/null -i \S+\/\.ssh\/claude-vm-fetch -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes/);
  }
  for (const l of L.filter((x) => x.includes('git@github.com'))) {
    assert.match(l, /-i \S+\/\.ssh\/github-push -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+\/github_known_hosts/);
  }
  // the mirror's config is the host's; the fetch left no ref behind but refs/gh and refs/vm
  assert.match(read(join(M, 'config')), /hooksPath = \/dev\/null/);
  // a second run with nothing new, after the mirror was tampered with: nothing runs, nothing pushed
  plantMirror();
  fs.rmSync(f('ssh.log'));
  const b = push(['app', 'fix']);
  assert.equal(b.code, 0, b.out);
  assert.equal(tail(b.out), 'box-push: nothing to push (acme/app fix already has fix)');
  assert.ok(!pushed());
  assert.equal(pwned(), '');
  assert.doesNotMatch(read(join(M, 'config')), /evil/);
  assert.ok(!fs.existsSync(join(M, 'info/attributes')));
  assert.deepEqual(fs.readdirSync(join(M, 'hooks')), []);
});

test('box-push: a fast-forward of main with a merge in it; a later commit pushes only the new one', () => {
  const app = vmdir('app');
  g(app, 'checkout', '-q', '-b', 'side', 'main');
  commit(app, 'side work', { 'src/b.txt': 'b\n' });
  g(app, 'checkout', '-q', 'fix');
  g(app, 'merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
  g(app, 'checkout', '-q', 'main');
  plant();
  const a = push(['app', 'fix', 'main']);
  assert.equal(a.code, 0, a.out);
  assert.match(tail(a.out), /^box-push: OK: pushed 3 commit\(s\) to acme\/app main/);
  assert.equal(ghHas('app', 'refs/heads/main'), g(app, 'rev-parse', 'fix'));
  // one more commit, made without a checkout (the planted filters would run in the test's own git)
  g(app, 'update-ref', 'refs/heads/fix', g(app, 'commit-tree', 'fix^{tree}', '-p', 'fix', '-m', 'more'));
  const b = push(['app', 'fix', 'main']);
  assert.match(tail(b.out), /^box-push: OK: pushed 1 commit\(s\) to acme\/app main/, b.out);
  assert.equal(pwned(), '');
});

test('box-push refuses, pushing nothing: not confirmed, not a fast-forward, a VM without GitHub\'s commits', () => {
  // GitHub's main moved on: fix (from c2) is not a fast-forward of it
  const before = ghRefs('app');
  const app = vmdir('app');
  g(app, 'checkout', '-q', '-b', 'elsewhere', 'main');
  commit(app, 'made at the PC', { 'src/pc.txt': 'pc\n' });
  g(app, 'push', '-q', join(GH, 'acme/app.git'), 'elsewhere:main');
  g(app, 'checkout', '-q', 'main');
  const moved = ghRefs('app');
  assert.notEqual(moved, before);
  plant();
  const a = push(['app', 'fix'], 'y\n');
  assert.equal(a.code, 1);
  assert.equal(tail(a.out), 'box-push: FAIL: not confirmed: nothing pushed');
  const e = push(['app', 'fix'], '');
  assert.equal(tail(e.out), 'box-push: FAIL: not confirmed: nothing pushed');
  const b = push(['app', 'fix', 'main']);
  assert.equal(b.code, 1);
  assert.match(tail(b.out), /FAIL: fix is not a fast-forward of GitHub's main \(history rewritten, or GitHub moved on\)/);
  assert.equal(ghRefs('app'), moved);
  // tool on GitHub replaced by another history the VM never had
  const other = join(T, 'other');
  fs.mkdirSync(other);
  g(other, 'init', '-q');
  commit(other, 'unrelated', { 'y.txt': 'y\n' });
  g(other, 'push', '-q', '-f', join(GH, 'acme/tool.git'), 'main');
  const c = push(['tool', 'main']);
  assert.equal(c.code, 1);
  assert.match(tail(c.out), /FAIL: the VM's tool has none of GitHub's recent main commits: in the VM, update it first \(claude-vm sync tool\)/);
  assert.ok(!pushed());
  assert.equal(pwned(), '');
});

test('box-push refuses every trust path, with no override and nothing pushed', () => {
  const cases = [
    '.github/workflows/ci.yml', '.GitHub/workflows/x.yml', '.claude/settings.json', 'src/.claude/agents/a.md', 'claude/commands/build.md',
    'tools/new.mjs', 'templates/ops/y.sh', 'ops/z.sh', 'docs/agents.md', 'AGENTS.md', 'CLAUDE.md', 'pkg/CLAUDE.local.md', '.mcp.json',
    '.gitmodules', '.gitattributes', 'src/.gitattributes', '.lfsconfig', 'CODEOWNERS', '.husky/pre-commit', 'hooks/pre-commit', '.githooks/x',
    '.vscode/settings.json', 'app/settings.local.json', '.idea/x.xml', '.devcontainer/devcontainer.json', '.envrc', '.npmrc', 'mise.toml',
    'lefthook.yml', '.pre-commit-config.yaml', 'x.code-workspace',
    'package.json', 'apps/web/package.json', 'pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'pkg/yarn.lock',
    'pnpm-workspace.yaml', '.nvmrc', 'tools2/.node-version', 'Package.JSON', 'sub/.npmrc',
    // kumo-vm L3: Go's
    'go.mod', 'cmd/x/go.mod', 'go.sum', 'go.work', 'go.work.sum', 'vendor/modules.txt', 'cmd/x/vendor/a.example/b/b.go',
  ];
  const app = vmdir('app');
  const c2 = g(app, 'rev-parse', 'main');
  const special = [
    ['a symbolic link', { 'src/link': { link: '../tools' } }, 'src/link'],
    ['a submodule', { 'vendor/sub': { gitlink: c2 } }, 'vendor/sub'],
    ['a control character', { 'src/a\x1b[2Jb': 'x\n' }, 'src/a?[2Jb'],
    ['a trust file deleted', { 'tools/x.mjs': null }, 'tools/x.mjs'],
  ];
  const body = (p) => (p.endsWith('.gitmodules') ? '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n' : '* filter=evil\n');
  const all = [...cases.map((p) => [p, { [p]: body(p) }, p]), ...special];
  all.forEach(([, files], i) => {
    g(app, 'checkout', '-q', '-b', `t${i}`, 'main');
    commit(app, `t${i}`, { 'src/ok.txt': `ok ${i}\n` });
    commit(app, `t${i} trust`, files);
    g(app, 'checkout', '-q', '-f', 'main');
  });
  // added in one commit, removed in the next: the whole branch is clean, the commit is not
  g(app, 'checkout', '-q', '-b', 'undo', 'main');
  commit(app, 'add', { 'tools/tmp.mjs': 'x\n' });
  commit(app, 'remove', { 'tools/tmp.mjs': null });
  g(app, 'checkout', '-q', '-f', 'main');
  plant();
  const before = ghRefs('app');
  all.forEach(([what, , shown], i) => {
    const a = push(['app', `t${i}`]);
    assert.equal(a.code, 1, `${what}: ${a.out}`);
    assert.equal(tail(a.out), `box-push: FAIL: trust paths in t${i}: nothing pushed`, what);
    assert.ok(a.out.includes(`: ${shown}: `), `${what}: ${a.out}`);
    assert.doesNotMatch(a.out, /\x1b/);
    assert.doesNotMatch(a.out, /src\/ok\.txt: /);
  });
  const pj = cases.indexOf('apps/web/package.json');
  assert.match(push(['app', `t${pj}`]).out, /^[0-9a-f]{12}: apps\/web\/package\.json: a dependency file$/m);
  for (const [x, why] of [['go.mod', 'a dependency file'], ['cmd/x/vendor/a.example/b/b.go', 'a dependency folder (vendor)']])
    assert.ok(push(['app', `t${cases.indexOf(x)}`]).out.includes(`: ${x}: ${why}\n`), x);
  const u = push(['app', 'undo']);
  assert.equal(tail(u.out), 'box-push: FAIL: trust paths in undo: nothing pushed');
  assert.match(u.out, /^[0-9a-f]{12}: tools\/tmp\.mjs: a trust path$/m);
  assert.doesNotMatch(u.out, /whole branch/);
  // into main too: main is allowed, its trust paths are not
  const m = push(['app', 't0', 'main']);
  assert.equal(tail(m.out), 'box-push: FAIL: trust paths in t0: nothing pushed');
  assert.equal(ghRefs('app'), before);
  assert.ok(!pushed());
  assert.equal(pwned(), '');
});

test('box-push: a merge that brings back an old GitHub version of a trust file is caught by the whole-branch check', () => {
  const app = vmdir('app');
  const [c1, c2] = [g(app, 'rev-parse', 'main~1'), g(app, 'rev-parse', 'main')];
  // tree: c2's with tools/x.mjs as in c1; parents c2 and c1, so it equals one parent's version
  g(app, 'checkout', '-q', '-b', 'crafted', 'main');
  w(join(app, 'tools/x.mjs'), 'v1\n');
  g(app, 'add', 'tools/x.mjs');
  const tree = g(app, 'write-tree');
  const mc = g(app, 'commit-tree', tree, '-p', c2, '-p', c1, '-m', 'innocent merge');
  g(app, 'update-ref', 'refs/heads/crafted', mc);
  g(app, 'checkout', '-q', '-f', 'main');
  // a merge that changes a trust path from both parents
  g(app, 'checkout', '-q', '-b', 'm2', 'main');
  w(join(app, 'tools/x.mjs'), 'v3\n');
  g(app, 'add', 'tools/x.mjs');
  const m2 = g(app, 'commit-tree', g(app, 'write-tree'), '-p', c2, '-p', c1, '-m', 'merge');
  g(app, 'update-ref', 'refs/heads/m2', m2);
  g(app, 'checkout', '-q', '-f', 'main');
  plant();
  const a = push(['app', 'crafted', 'main']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^whole branch: tools\/x\.mjs: a trust path$/m);
  assert.equal(tail(a.out), 'box-push: FAIL: trust paths in crafted: nothing pushed');
  // the merge that changes it from both parents is caught on the commit itself
  const b = push(['app', 'm2', 'main']);
  assert.match(b.out, new RegExp(`^${m2.slice(0, 12)}: tools/x\\.mjs: a trust path$`, 'm'));
  assert.ok(!pushed());
  assert.equal(pwned(), '');
});

test('box-push size: refused before any fetch above PUSH_MAX_MB; a VM that lies is caught after it, the objects removed; ulimit stops a huge one', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^PUSH_MAX_MB=.*$/m, 'PUSH_MAX_MB=1'));
  const app = vmdir('app');
  g(app, 'checkout', '-q', '-b', 'big', 'main');
  w(join(app, 'src/big.bin'), randomBytes(1536 * 1024));
  g(app, 'add', 'src/big.bin');
  g(app, 'commit', '-q', '-m', 'big');
  const blob = g(app, 'rev-parse', 'big:src/big.bin');
  g(app, 'checkout', '-q', '-b', 'huge', 'main');
  w(join(app, 'src/huge.bin'), randomBytes(3 * 1024 * 1024));
  g(app, 'add', 'src/huge.bin');
  g(app, 'commit', '-q', '-m', 'huge');
  const hblob = g(app, 'rev-parse', 'huge:src/huge.bin');
  g(app, 'checkout', '-q', 'main');
  plant();
  const noRefs = () => spawnSync('git', ['--git-dir', M, 'for-each-ref', 'refs/vm'], { encoding: 'utf8', env: GENV() }).stdout === '';
  const noTmp = () => fs.readdirSync(join(M, 'objects/pack')).every((x) => !x.startsWith('tmp_'));
  const a = push(['app', 'big']);
  assert.equal(a.code, 1);
  assert.match(tail(a.out), /FAIL: big adds 2 MB over GitHub's main: above PUSH_MAX_MB=1, nothing fetched/);
  assert.ok(!mirrorHas(blob));
  w(f('size'), '1\n');
  const b = push(['app', 'big']);
  assert.equal(b.code, 1);
  assert.match(tail(b.out), /FAIL: big adds 2 MB over GitHub's main: above PUSH_MAX_MB=1 \(the VM said 1 MB\); fetched objects removed/);
  assert.ok(!mirrorHas(blob) && noRefs() && noTmp());
  const c = push(['app', 'huge']);
  assert.equal(c.code, 1);
  assert.match(tail(c.out), /FAIL: cannot fetch huge of app from the VM \(above; a file over 2 MB or a bad object stops it\)/);
  assert.ok(!mirrorHas(hblob) && noRefs() && noTmp());
  // not a number from the VM
  w(f('size'), '12abc\n');
  assert.match(tail(push(['app', 'big']).out), /FAIL: the VM gave '12abc' as the size of big/);
  assert.ok(!pushed());
  assert.equal(pwned(), '');
});

test('box-push refuses before fetching: low or unknown free space, bad names, an unlisted repo, root, a bad conf', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const good = read(conf);
  w(conf, good.replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=9999999'));
  assert.match(tail(push(['app', 'fix']).out), /FAIL: \S+mirrors has \d+ MB free; this push needs \d+ MB \(PUSH_FREE_FLOOR_GB=9999999 plus twice 1 MB\): nothing fetched/);
  w(conf, good);
  w(f('df-fail'));
  assert.match(tail(push(['app', 'fix']).out), /FAIL: cannot read the free space of \S+mirrors \(df\)/);
  fs.rmSync(f('df-fail'));
  assert.ok(!read(f('ssh.log')).includes(`git-upload-pack 'app'`));
  const cases = [
    [['../app', 'fix'], /FAIL: '\.\.\/app' is not a repo name/],
    [['app', 'a..b'], /FAIL: 'a\.\.b' is not a branch name/],
    [['app', 'fix', '-f'], /FAIL: '-f' is not a branch name/],
    [['app', 'x.lock'], /FAIL: 'x\.lock' is not a branch name/],
    [['app', 'a\x1bb'], /FAIL: 'a\?b' is not a branch name/],
    [['other', 'fix'], /FAIL: 'other' is not in \S+repos\.conf/],
    [['app', 'nope'], /FAIL: the VM did not give the size of nope in app/],
  ];
  for (const [args, re] of cases) {
    const a = push(args);
    assert.equal(a.code, 1, a.out);
    assert.match(tail(a.out), re);
  }
  w(f('uid'), '0');
  assert.match(tail(push(['app', 'fix']).out), /FAIL: run as owner, not root or sudo/);
  fs.rmSync(f('uid'));
  for (const [k, v, re] of [['PUSH_MAX_MB', '0', /PUSH_MAX_MB='0' .* is not 1-99999/], ['PUSH_KEY', '/etc/shadow', /PUSH_KEY='\/etc\/shadow' .* is not a path in your home/],
    ['PUSH_KEY', '.ssh/none', /no push key at \S+\.ssh\/none/], ['OWNER_USER', 'root', /OWNER_USER in \S+ is not set/]]) {
    w(conf, good.replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${v}`));
    assert.match(tail(push(['app', 'fix']).out), re);
  }
  w(conf, good);
  for (const args of [[], ['app'], ['a', 'b', 'c', 'd'], ['--help']]) {
    const u = push(args);
    assert.equal(u.code, 2);
    assert.match(u.out, /^usage: box-push <repo> <branch> \[<target>\]$/m);
    assert.match(u.out, /^box-push saku fix-dates$/m);
    assert.match(u.out, /^ssh-keygen -t ed25519 -f ~\/\.ssh\/github-push$/m);
  }
  assert.ok(!pushed());
});

// A79: GitHub's rule lets only deploy keys past claude/, so box-push's one write uses the repo's own key when it is there.
test('box-push: with ~/.ssh/github-push-<repo> the push alone uses it, on its own connection; without it all as before', () => {
  const plain = push(['app', 'fix'], 'no\n');
  assert.doesNotMatch(plain.out, /pushing with/);
  const none = push(['app', 'fix']);
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /box-push: pushing with \S+\/\.ssh\/github-push$/m);
  commit(vmdir('tool'), 't2', { 'x.txt': 'x2\n' });
  w(join(H, '.ssh/github-push-tool'), 'not a real key\n');
  fs.rmSync(f('ssh.log'));
  const a = push(['tool', 'main']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /pushing with \S+\/\.ssh\/github-push-tool$/m);
  const L = read(f('ssh.log')).split('\n').filter((l) => l.startsWith('ssh ') && l.includes('git@github.com') && !l.includes('-O exit'));
  const W = L.filter((l) => l.includes('git-receive-pack')), R = L.filter((l) => !l.includes('git-receive-pack'));
  assert.equal(W.length, 1);
  assert.match(W[0], /-i \S+\/\.ssh\/github-push-tool -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+\/github_known_hosts/);
  assert.doesNotMatch(W[0], /Control(Path|Master)/);
  assert.ok(R.length > 0);
  for (const l of R) assert.match(l, /-i \S+\/\.ssh\/github-push -o .*ControlPath=/);
  // there but unreadable, or a link to nothing: stopped before GitHub is asked anything, never the other key
  for (const breakIt of [() => fs.chmodSync(join(H, '.ssh/github-push-tool'), 0), () => { fs.rmSync(join(H, '.ssh/github-push-tool')); fs.symlinkSync('nowhere', join(H, '.ssh/github-push-tool')); }]) {
    breakIt();
    fs.rmSync(f('ssh.log'), { force: true });
    const b = push(['tool', 'main']);
    assert.equal(b.code, 1);
    assert.match(tail(b.out), /FAIL: cannot read \S+\/\.ssh\/github-push-tool$/);
    assert.equal(read(f('ssh.log')), '');
  }
});

test('vm-git-serve: only upload-pack, size, bundle and heads, on a listed and cloned repo; anything else refused with nothing on stdout', () => {
  plant();
  fs.rmSync(vmdir('tool'), { recursive: true });
  // the client's flush packet: it wants nothing, so upload-pack ends after its list of refs
  const serve = (cmd) => {
    const p = spawnSync('bash', [join(LIBVM, 'guest/vm-git-serve.sh')], { encoding: 'utf8', input: '0000',
      env: { PATH: process.env.PATH, TMPDIR: join(T, 'tmp'), GUEST_ROOT: GROOT, SSH_ORIGINAL_COMMAND: cmd }, timeout: 60000 });
    return { code: p.status, out: p.stdout, err: p.stderr };
  };
  const c2 = g(vmdir('app'), 'rev-parse', 'main');
  const up = serve(`git-upload-pack 'app'`);
  assert.equal(up.code, 0, up.err);
  assert.match(up.out, /^[0-9a-f]{4}[0-9a-f]{40} /);
  assert.match(up.out, /refs\/heads\/fix/);
  const sz = serve(`size app fix ${'e'.repeat(40)} ${c2}`);
  assert.equal(sz.code, 0, sz.err);
  assert.match(sz.out, /^[1-9][0-9]*\n$/);
  const none = serve(`size app fix ${'e'.repeat(40)}`);
  assert.equal(none.code, 3);
  assert.match(none.err, /the VM's app has none of GitHub's commits given/);
  const bu = serve('bundle app');
  assert.equal(bu.code, 0, bu.err);
  assert.match(bu.out, /^# v[23] git bundle\n/);
  // fix 1b item 19, W98: '<sha> <branch>' per branch, one branch's bundle, without what given commits reach
  const fx = g(vmdir('app'), 'rev-parse', 'fix');
  assert.deepEqual(serve('heads app').out.split('\n').filter(Boolean).sort(), [`${c2} main`, `${fx} fix`].sort());
  const b1 = serve('bundle app fix');
  assert.equal(b1.code, 0, b1.err);
  assert.match(b1.out, /^# v[23] git bundle\n(-[^\n]*\n)*[0-9a-f]{40} refs\/heads\/fix\n\n/);
  const b2 = serve(`bundle app fix ${'e'.repeat(40)} ${c2}`);
  assert.equal(b2.code, 0, b2.err);
  assert.match(b2.out, new RegExp(`^# v[23] git bundle\n(@[^\n]*\n)*-${c2}[^\n]*\n${fx} refs/heads/fix\n\n`));
  assert.ok(b2.out.length < b1.out.length);
  // with no base, the size is all the branch reaches; a branch that is not there is exit 4
  assert.ok(+serve('size app fix').out > +sz.out);
  for (const cmd of ['size app nope', `size app nope ${c2}`, 'bundle app nope', `bundle app nope ${c2}`]) {
    const a = serve(cmd);
    assert.equal(a.code, 4, `${cmd}: ${a.err}`);
    assert.equal(a.out, '');
    assert.match(a.err, /no such branch 'nope' in the VM's app/);
  }
  for (const [cmd, re] of [
    [`git-receive-pack 'app'`, /refused: 'git-receive-pack 'app''/], [`git-upload-archive 'app'`, /refused/], [`git-upload-pack 'other'`, /refused: 'other' is not in repos\.conf/],
    [`git-upload-pack '../app'`, /refused/], [`git-upload-pack 'app'; touch ${T}/pwned`, /refused/], ['git-upload-pack app', /refused/],
    [`git-upload-pack 'app'\nid`, /refused: 'git-upload-pack 'app'\?id'/], ['bundle app --all', /refused/], ['bundle tool', /tool is not cloned in the VM/],
    ['sh', /refused/], ['', /refused: ''/], [`size app ../x ${c2}`, /refused/], [`size app a..b ${c2}`, /'a\.\.b' is not a branch name/],
    [`size app fix ${c2} --all`, /refused/], [`size app fix${` ${c2}`.repeat(65)}`, /refused/], [`bundle app fix ${c2} --all`, /refused/],
    ['bundle app a..b', /'a\.\.b' is not a branch name/], ['bundle app --all', /refused/], ['branches app', /refused/],
    ['heads app x', /refused/], ['heads other', /'other' is not in repos\.conf/],
  ]) {
    const a = serve(cmd);
    assert.equal(a.code, 1, `${cmd}: ${a.err}`);
    assert.equal(a.out, '', cmd);
    assert.match(a.err, re, cmd);
  }
  assert.equal(pwned(), '');
});

const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
// An older app.bundle that reads, holding only the VM's main: where a run skips a branch, a placeholder text
// file would be an unread bundle, kept and a FAIL (W98 fix 3 item 2).
const oldMain = (p) => { fs.mkdirSync(dirname(p), { recursive: true }); g(vmdir('app'), 'bundle', 'create', '-q', p, 'main'); };
function bundle() {
  const p = spawnSync('bash', [join(LIBVM, 'claude-vm-bundle.sh')], { encoding: 'utf8', env: ENV(), timeout: 120000 });
  return { code: p.status, out: p.stderr + p.stdout };
}
test('claude-vm-bundle: every branch of each repo bundled and checked; folders older than 30 days pruned, never today\'s', () => {
  plant();
  plant('tool');
  const D = r('var/lib/selfhost-box/claude-vm-bundles');
  for (const d of [day(45), day(31), day(29)]) w(join(D, d, 'app.bundle'), 'old');
  w(join(D, 'notes', 'x'), 'kept: not a date');
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  const out = join(D, day(0));
  assert.match(tail(a.out), new RegExp(`^claude-vm-bundle: OK: 2 repos bundled in ${out} \\(\\S+\\); 2 old day\\(s\\) removed, 30 days kept$`));
  assert.deepEqual(fs.readdirSync(D).sort(), ['.lock', day(29), day(0), 'last-run', 'notes'].sort());
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  const heads = g(T, 'bundle', 'list-heads', join(out, 'app.bundle'));
  assert.match(heads, new RegExp(`^${g(vmdir('app'), 'rev-parse', 'fix')} refs/heads/fix$`, 'm'));
  assert.match(heads, new RegExp(`^${g(vmdir('app'), 'rev-parse', 'main')} refs/heads/main$`, 'm'));
  assert.ok(fs.existsSync(join(out, 'tool.bundle')));
  assert.match(read(join(D, 'last-run')), /claude-vm-bundle: OK: 2 repos bundled/);
  assert.equal(pwned(), '');
  // a run the same day replaces the day's bundles; no .part is left
  assert.equal(bundle().code, 0);
  assert.deepEqual(fs.readdirSync(out).sort(), ['app.bundle', 'tool.bundle']);
});

test('claude-vm-bundle FAIL: a repo not cloned, low space, a folder not 700, root; only the old bundles of a repo that bundled pruned', () => {
  const D = r('var/lib/selfhost-box/claude-vm-bundles');
  w(join(D, day(45), 'app.bundle'), 'old');
  fs.rmSync(vmdir('tool'), { recursive: true });
  const a = bundle();
  assert.equal(a.code, 1);
  assert.match(tail(a.out), /^claude-vm-bundle: FAIL: 1 of 2 bundled in \S+; tool: vm-git-serve: FAIL: tool is not cloned in the VM; old bundles of the repos that bundled removed: 1$/);
  // fix 1b item 19: app bundled, so its old bundle went by date (the folder with it, left empty)
  assert.ok(!fs.existsSync(join(D, day(45))));
  w(join(D, day(45), 'app.bundle'), 'old');
  assert.match(read(join(D, 'last-run')), /FAIL: 1 of 2 bundled/);
  assert.ok(!fs.readdirSync(join(D, day(0))).some((x) => x.endsWith('.part')));
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const good = read(conf);
  w(conf, good.replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=9999999'));
  assert.match(tail(bundle().out), /FAIL: 0 of 2 bundled in \S+; app: \d+ MB free, under PUSH_FREE_FLOOR_GB plus twice PUSH_MAX_MB; tool: /);
  w(conf, good);
  fs.chmodSync(D, 0o755);
  assert.match(tail(bundle().out), /FAIL: \S+claude-vm-bundles is missing, not owner's or not mode 700/);
  fs.chmodSync(D, 0o700);
  w(f('uid'), '0');
  assert.match(tail(bundle().out), /FAIL: run as owner, not root or sudo/);
  assert.ok(fs.existsSync(join(D, day(45))));
});

// fix 1b item 19: one branch over twice PUSH_MAX_MB is skipped and listed, never the whole repo; a FAIL still
// prunes, by date, the old bundles of the repos that bundled.
test('claude-vm-bundle: a branch over the limit is skipped and listed, the others bundled; a FAIL still prunes the repos that bundled', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^PUSH_MAX_MB=.*$/m, 'PUSH_MAX_MB=1'));
  const app = vmdir('app');
  g(app, 'checkout', '-q', '-b', 'big');
  commit(app, 'a big file', { 'big.bin': randomBytes(3 << 20) });
  g(app, 'checkout', '-q', 'main');
  plant();
  const D = r('var/lib/selfhost-box/claude-vm-bundles');
  for (const d of [day(45), day(31)]) oldMain(join(D, d, 'app.bundle'));
  w(join(D, day(45), 'tool.bundle'), 'old');
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  const out = join(D, day(0));
  assert.match(a.out, /^claude-vm-bundle: WARN: app: branch big skipped: over twice PUSH_MAX_MB \(2 MB\)/m);
  assert.match(tail(a.out), /^claude-vm-bundle: OK: 2 repos bundled in \S+ \(\S+\); 1 branch\(es\) skipped \(over twice PUSH_MAX_MB\): app big \(no older bundle holds it\); 2 old day\(s\) removed, 30 days kept$/);
  assert.match(read(join(D, 'last-run')), /skipped \(over twice PUSH_MAX_MB\): app big \(no older bundle holds it\);/);
  const heads = g(T, 'bundle', 'list-heads', join(out, 'app.bundle'));
  assert.match(heads, new RegExp(`^${g(app, 'rev-parse', 'fix')} refs/heads/fix$`, 'm'));
  assert.match(heads, new RegExp(`^${g(app, 'rev-parse', 'main')} refs/heads/main$`, 'm'));
  assert.doesNotMatch(heads, /refs\/heads\/big/);
  assert.ok(fs.statSync(join(out, 'app.bundle')).size < 2 << 20);
  g(T, 'init', '-q', '--bare', join(T, 'chk'));
  g(join(T, 'chk'), 'bundle', 'verify', '-q', join(out, 'app.bundle'));
  assert.deepEqual(fs.readdirSync(D).sort(), ['.lock', day(0), 'last-run'].sort());
  assert.deepEqual(fs.readdirSync(out).sort(), ['app.bundle', 'tool.bundle']);
  // tool gone: the run FAILs; app's old bundles still go by date, tool's stay
  for (const d of [day(45), day(31)]) oldMain(join(D, d, 'app.bundle'));
  w(join(D, day(45), 'tool.bundle'), 'old');
  fs.rmSync(vmdir('tool'), { recursive: true });
  const b = bundle();
  assert.equal(b.code, 1);
  assert.match(tail(b.out), /^claude-vm-bundle: FAIL: 1 of 2 bundled in \S+; 1 branch\(es\) skipped \(over twice PUSH_MAX_MB\): app big \(no older bundle holds it\); tool: vm-git-serve: FAIL: tool is not cloned in the VM; old bundles of the repos that bundled removed: 2$/);
  assert.deepEqual(fs.readdirSync(join(D, day(45))), ['tool.bundle']);
  assert.ok(!fs.existsSync(join(D, day(31))));
  assert.equal(pwned(), '');
});

// fix 2 item 6: the newest older bundle that still holds a skipped branch is kept through the prune.
test('claude-vm-bundle: a skipped branch keeps the newest older bundle that holds it, past 30 days, with or without a FAIL', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const app = vmdir('app');
  g(app, 'checkout', '-q', '-b', 'big');
  commit(app, 'a big file', { 'big.bin': randomBytes(3 << 20) });
  g(app, 'checkout', '-q', 'main');
  plant();
  const D = r('var/lib/selfhost-box/claude-vm-bundles');
  // older bundles: day 45 holds big, day 40 holds big too (the newest that does), day 31 only main
  const mk = (d, ...refs) => { fs.mkdirSync(join(D, d), { recursive: true }); g(app, 'bundle', 'create', '-q', join(D, d, 'app.bundle'), ...refs); };
  mk(day(45), 'big', 'main');
  mk(day(40), 'big', 'main');
  mk(day(31), 'main');
  w(join(D, day(40), 'tool.bundle'), 'old');
  w(conf, read(conf).replace(/^PUSH_MAX_MB=.*$/m, 'PUSH_MAX_MB=1'));
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  assert.match(tail(a.out), new RegExp(`; 1 branch\\(es\\) skipped \\(over twice PUSH_MAX_MB\\): app big \\(kept: ${day(40)}/app\\.bundle\\); 2 old day\\(s\\) removed, 30 days kept$`));
  assert.deepEqual(fs.readdirSync(D).sort(), ['.lock', day(40), day(0), 'last-run'].sort());
  assert.deepEqual(fs.readdirSync(join(D, day(40))), ['app.bundle']);
  assert.match(g(T, 'bundle', 'list-heads', join(D, day(40), 'app.bundle')), /refs\/heads\/big$/m);
  // a FAIL (tool gone): the kept file still stays; another repo's old file is never touched
  w(join(D, day(45), 'app.bundle'), 'old');
  w(join(D, day(45), 'tool.bundle'), 'old');
  fs.rmSync(vmdir('tool'), { recursive: true });
  const b = bundle();
  assert.equal(b.code, 1);
  assert.match(tail(b.out), new RegExp(`app big \\(kept: ${day(40)}/app\\.bundle\\); tool: .*; old bundles of the repos that bundled removed: 1$`));
  assert.deepEqual(fs.readdirSync(join(D, day(40))), ['app.bundle']);
  assert.deepEqual(fs.readdirSync(join(D, day(45))), ['tool.bundle']);
  assert.equal(pwned(), '');
});

// --- W98 item 5: sized before fetched, fetched without what is taken, caps; the same-day keep; the lock ---
const MAX1 = () => { const c = r('etc/selfhost-box/claude-vm.conf'); w(c, read(c).replace(/^PUSH_MAX_MB=.*$/m, 'PUSH_MAX_MB=1')); };
// <names> off <from> in the VM's app, each adding big.bin = <blob> (one object when shared)
function branches(names, blob, from = 'main') {
  const app = vmdir('app');
  for (const b of names) { g(app, 'checkout', '-q', '-b', b, from); commit(app, b, { [`${b}.txt`]: `${b}\n`, 'big.bin': blob }); }
  g(app, 'checkout', '-q', 'main');
}
// [command, bytes] per VM answer the fake ssh relayed
const moved = () => read(f('moved.log')).split('\n').filter(Boolean).map((l) => [l.slice(0, l.lastIndexOf('|')), +l.slice(l.lastIndexOf('|') + 1)]);
const bundleT = (t) => {
  const p = spawnSync('bash', [join(LIBVM, 'claude-vm-bundle.sh')], { encoding: 'utf8', env: { ...ENV(), CLAUDE_VM_BUNDLE_TEST: t }, timeout: 120000 });
  return { code: p.status, out: p.stderr + p.stdout };
};
const headsOf = (p) => g(T, 'bundle', 'list-heads', p).split('\n').map((l) => l.split(' ')[1]).sort();
const BD = () => r('var/lib/selfhost-box/claude-vm-bundles');

test('claude-vm-bundle: branches sharing a big blob are fetched once; a branch over the limit by size is never fetched', () => {
  MAX1();
  branches(['s1', 's2'], randomBytes(1536 << 10));
  branches(['big'], randomBytes(3 << 20));
  plant();
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  assert.match(tail(a.out), /: OK: 2 repos bundled .*; 1 branch\(es\) skipped \(over twice PUSH_MAX_MB\): app big \(no older bundle holds it\);/);
  const one = moved().filter(([c]) => /^bundle app \S+/.test(c));
  assert.ok(!one.some(([c]) => /^bundle app big/.test(c)), 'big fetched');
  const sum = one.reduce((t, [, n]) => t + n, 0);
  assert.ok(sum < 2 << 20, `branch bundles moved ${sum} bytes`);
  assert.deepEqual(headsOf(join(BD(), day(0), 'app.bundle')), ['refs/heads/fix', 'refs/heads/main', 'refs/heads/s1', 'refs/heads/s2']);
  assert.equal(pwned(), '');
});

test('claude-vm-bundle: 25 branches over the limit by size are skipped with no transfer and not counted to the cap; main and fix bundled', () => {
  MAX1();
  const blob = randomBytes((2 << 20) + 4096);
  branches(Array.from({ length: 25 }, (_, i) => `z${i}`), blob);
  const a = bundleT('3 600 600');
  assert.equal(a.code, 0, a.out);
  assert.match(tail(a.out), /: OK: 2 repos bundled .*; 25 branch\(es\) skipped \(over twice PUSH_MAX_MB\): app z/);
  assert.ok(!moved().some(([c]) => /^bundle app z/.test(c)));
  assert.deepEqual(headsOf(join(BD(), day(0), 'app.bundle')), ['refs/heads/fix', 'refs/heads/main']);
});

test('claude-vm-bundle: fetches that come over the limit (size faked low) end the repo at the cap: FAIL, partial bundle, its older file kept; the next repo bundles', () => {
  MAX1();
  branches(['z1', 'z2', 'z3', 'z4'], randomBytes((2 << 20) + 4096));
  oldMain(join(BD(), day(45), 'app.bundle'));
  w(join(BD(), day(45), 'tool.bundle'), 'old');
  w(f('size'), '1\n');
  const a = bundleT('3 600 600');
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /: FAIL: 1 of 2 bundled in \S+; 3 branch\(es\) skipped .*; app: skip cap 3 reached \([^)]*\); partial: [12] of 6 branches bundled; old bundles of the repos that bundled removed: 1$/);
  assert.equal(moved().filter(([c]) => /^bundle app z/.test(c)).length, 3);
  assert.deepEqual(fs.readdirSync(join(BD(), day(45))), ['app.bundle']);
  assert.ok(headsOf(join(BD(), day(0), 'app.bundle')).includes('refs/heads/main'));
  assert.ok(fs.existsSync(join(BD(), day(0), 'tool.bundle')));
});

test('claude-vm-bundle: the time budget ends a slow repo, what it took kept; the next repo bundles', () => {
  MAX1();
  branches(['z1'], randomBytes(3 << 20));
  w(f('slow'), '^size.app.z1 20\n');
  // the repo's cap (3 s), then its share of the run's (6 s for 2 repos: 3 s, 2 if the start took a second)
  for (const t of ['20 600 3', '20 6 600']) {
    fs.rmSync(join(BD(), day(0)), { recursive: true, force: true });
    const t0 = Date.now(), p0 = performance.now();
    const a = bundleT(t);
    assert.ok(Date.now() - t0 < 15000, `${t}: not cut at the budget`);
    assert.equal(a.code, 1, a.out);
    // WSL's clock steps back 1 s (W182): bash's SECONDS then lies before the budget though `timeout` ended the read
    const stepped = performance.now() - p0 - (Date.now() - t0) > 300;
    const why = stepped ? "(time budget [23] s reached|size of z1: the VM's git timed out \\(a FIFO or lock planted\\?\\))" : 'time budget [23] s reached';
    assert.match(tail(a.out), new RegExp(`: FAIL: 1 of 2 bundled in \\S+; app: ${why}; partial: [12] of 3 branches bundled; `));
    assert.ok(headsOf(join(BD(), day(0), 'app.bundle')).includes('refs/heads/main'));
    assert.ok(fs.existsSync(join(BD(), day(0), 'tool.bundle')));
  }
});

test('claude-vm-bundle: a branch deleted after the list (exit 4) is gone, not unknown; a size that is not a number ends the repo', () => {
  MAX1();
  branches(['z1'], randomBytes(3 << 20));
  w(f('after-heads'), `git -C '${vmdir('app')}' branch -q -D fix`);
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^claude-vm-bundle: app: branch fix is gone from the VM since its list$/m);
  assert.deepEqual(headsOf(join(BD(), day(0), 'app.bundle')), ['refs/heads/main']);
  w(f('size'), '12x\n');
  const b = bundle();
  assert.equal(b.code, 1);
  assert.match(tail(b.out), /: FAIL: 1 of 2 bundled in \S+; app: size of main unknown \(the VM gave '12x'\); old bundles/);
});

// W98 same-day rerun: today's earlier file is kept (hard link) when the new one lacks any of its heads.
test('claude-vm-bundle: a same-day rerun keeps the earlier file when a branch was rewound, advanced or deleted, replaces it otherwise', () => {
  const app = vmdir('app'), out = join(BD(), day(0)), ab = join(out, 'app.bundle');
  const at = (hms) => { const d = new Date(`${day(0)}T${hms}Z`); fs.utimesSync(ab, d, d); };
  assert.equal(bundle().code, 0);
  at('01:02:03');
  const same = bundle();
  assert.equal(same.code, 0, same.out);
  assert.doesNotMatch(tail(same.out), /earlier today/);
  assert.deepEqual(fs.readdirSync(out).sort(), ['app.bundle', 'tool.bundle']);
  const c2 = g(app, 'rev-parse', 'main'), f1 = g(app, 'rev-parse', 'fix');
  const steps = [
    ['01:02:03', () => g(app, 'reset', '-q', '--hard', 'HEAD~1'), `${c2} refs/heads/main`],
    ['02:03:04', () => { g(app, 'checkout', '-q', 'fix'); commit(app, 'more', { 'm.txt': 'm\n' }); g(app, 'checkout', '-q', 'main'); }, `${f1} refs/heads/fix`],
    ['03:04:05', () => g(app, 'branch', '-q', '-D', 'fix'), 'refs/heads/fix'],
  ];
  for (const [hms, change, gone] of steps) {
    at(hms);
    const ino = fs.statSync(ab).ino;
    change();
    const a = bundle();
    assert.equal(a.code, 0, a.out);
    const k = join(out, `app.bundle.${hms.replaceAll(':', '')}`);
    assert.match(tail(a.out), new RegExp(`; earlier today's kept: app\\.bundle\\.${hms.replaceAll(':', '')} \\(1 head\\(s\\) not in the new bundle\\);`));
    assert.equal(fs.statSync(k).ino, ino);
    assert.ok(g(T, 'bundle', 'list-heads', k).includes(gone));
    assert.ok(!g(T, 'bundle', 'list-heads', ab).includes(gone));
  }
  // the link's name taken: that repo FAILs, both files stay
  const before = fs.statSync(ab).ino;
  at('03:04:05');
  g(app, 'branch', '-q', 'fix2');
  commit(app, 'c3', { 'n.txt': 'n\n' });
  const t = bundle();
  assert.equal(t.code, 1);
  assert.match(tail(t.out), /app: today's earlier app\.bundle not kept: app\.bundle\.030405 is taken \(both left, the new bundle dropped\)/);
  assert.equal(fs.statSync(ab).ino, before);
  // a branch now over the limit: skipped, and held by today's kept file, which the verdict names
  fs.rmSync(join(out, 'app.bundle.030405'));
  assert.equal(bundle().code, 0);
  at('04:05:06');
  MAX1();
  branches(['fix2b'], randomBytes(3 << 20), 'fix2');
  g(app, 'branch', '-q', '-f', 'fix2', 'fix2b');
  g(app, 'branch', '-q', '-D', 'fix2b');
  const s = bundle();
  assert.equal(s.code, 0, s.out);
  assert.match(tail(s.out), new RegExp(`app fix2 \\(kept: ${day(0)}/app\\.bundle\\.040506\\); earlier today's kept: app\\.bundle\\.040506 \\(1 head\\(s\\) not in the new bundle\\);`));
});

// W98 fix 1 item 11: one line on stderr, exit 1, and the running one's last-run left as it is.
test('claude-vm-bundle: a run while another holds the lock exits 1 with one line and touches nothing, last-run included', () => {
  w(join(BD(), day(0), 'app.bundle.part'), 'the other run\'s');
  w(join(BD(), 'last-run'), 'the other run\'s verdict\n');
  const p = spawnSync('flock', [join(BD(), '.lock'), 'bash', join(LIBVM, 'claude-vm-bundle.sh')], { encoding: 'utf8', env: ENV(), timeout: 60000 });
  assert.equal(p.status, 1, p.stdout + p.stderr);
  assert.equal(p.stdout, '');
  assert.match(p.stderr, /^claude-vm-bundle: another claude-vm-bundle is running \(\S+\/\.lock held\); this run did nothing\n$/);
  assert.deepEqual(fs.readdirSync(join(BD(), day(0))), ['app.bundle.part']);
  assert.equal(read(join(BD(), 'last-run')), 'the other run\'s verdict\n');
  assert.ok(!moved().length);
});

// --- W98 fix 1 ---
// The host's git, with the test's flags: hslow (once): check()'s rev-list takes 30 s (item 8); linger: a
// bundle verify leaves a process behind, holding what this git was handed (item 11).
function hostGit() {
  exe(join(BIN, 'git'), `if [ -f "${f('hslow')}" ] && [[ " $* " == *" rev-list --objects --quiet "* ]]; then rm -f "${f('hslow')}"; sleep 30 </dev/null >/dev/null 2>&1; fi
if [ -f "${f('linger')}" ] && [[ " $* " == *" bundle verify "* ]]; then sleep 8 </dev/null >/dev/null 2>&1 & fi
# W98 fix 2: each file list-heads reads, logged (item 1: one whose text is "slow" takes 30 s, so only hgd's kill
# at the deadline ends it in time, W98 fix 3 item 5); the host's bundle of what was taken exits 124, as hgd's
# timeout does at the deadline (item 6)
if [[ " $* " == *" bundle list-heads "* ]]; then printf '%s\\n' "\${@: -1}" >>"${f('lh.log')}"; [ "$(head -c 4 -- "\${@: -1}" 2>/dev/null)" != slow ] || sleep 30 </dev/null >/dev/null 2>&1; fi
if [ -f "${f('bc124')}" ] && [[ " $* " == *"/s bundle create -q "* ]]; then exit 124; fi
exec ${which('git')} "$@"`);
}

test('claude-vm-bundle W98 fix 1 item 1: a bundle cut by a .git/shallow planted in the VM does not check; older bundles stay; the next repo bundles', () => {
  const app = vmdir('app');
  commit(app, 'c3', { 'c3.txt': 'c3\n' });
  w(join(app, '.git/shallow'), `${g(app, 'rev-parse', 'main~1')}\n`); // c2's parent c1 left out of the VM's bundle
  w(join(BD(), day(45), 'app.bundle'), 'old');
  const a = bundle();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /: FAIL: 1 of 2 bundled in \S+; app: the bundle did not check \([^)]*\); old bundles/);
  assert.ok(!fs.existsSync(join(BD(), day(0), 'app.bundle')));
  assert.equal(read(join(BD(), day(45), 'app.bundle')), 'old');
  assert.ok(fs.existsSync(join(BD(), day(0), 'tool.bundle')));
});

test('claude-vm-bundle W98 fix 1 item 8: the host\'s git checking a bundle is cut at the time budget; the next repo bundles', () => {
  hostGit();
  w(f('hslow'));
  const t0 = Date.now();
  const a = bundleT('20 600 3');
  assert.ok(Date.now() - t0 < 15000, 'not cut at the budget');
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /: FAIL: 1 of 2 bundled in \S+; app: time budget [23] s reached; /);
  assert.ok(!fs.existsSync(join(BD(), day(0), 'app.bundle')));
  assert.ok(fs.existsSync(join(BD(), day(0), 'tool.bundle')));
});

test('claude-vm-bundle W98 fix 1 item 9: the VM\'s git timing out (exit 124) before the deadline is named, never a time budget', () => {
  w(f('exit124'), '^bundle app$\n');
  const a = bundle();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /: FAIL: 1 of 2 bundled in \S+; app: the VM's git timed out \(a FIFO or lock planted\?\); /);
  MAX1();
  branches(['big'], randomBytes(3 << 20));
  w(f('exit124'), '^size app fix\n');
  const b = bundle();
  assert.equal(b.code, 1, b.out);
  assert.match(tail(b.out), /; app: size of fix: the VM's git timed out \(a FIFO or lock planted\?\); partial: 1 of 3 branches bundled; /);
  assert.deepEqual(headsOf(join(BD(), day(0), 'app.bundle')), ['refs/heads/main']);
});

test('claude-vm-bundle W98 fix 1 item 10: a branch that does not check, or a branch name it cannot take, still bundles what was taken; the repo FAILs naming it', () => {
  MAX1();
  branches(['big'], randomBytes(3 << 20));
  const app = vmdir('app');
  // orph: an orphan branch, its first commit cut from its bundle by a planted .git/shallow
  g(app, 'checkout', '-q', '--orphan', 'orph');
  commit(app, 'o1', { 'o.txt': 'o1\n' });
  commit(app, 'o2', { 'o.txt': 'o2\n' });
  w(join(app, '.git/shallow'), `${g(app, 'rev-parse', 'orph')}\n`);
  g(app, 'checkout', '-q', '-f', 'main');
  const a = bundle();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /; app: branch orph: the bundle did not check \([^)]*\); partial: [12] of 4 branches bundled; /);
  assert.ok(headsOf(join(BD(), day(0), 'app.bundle')).includes('refs/heads/main'));
  assert.ok(!headsOf(join(BD(), day(0), 'app.bundle')).includes('refs/heads/orph'));
  // a name git allows that the host does not take (feat+x): the others bundled, the repo FAILs naming it
  fs.rmSync(join(app, '.git/shallow'));
  g(app, 'branch', '-q', '-D', 'orph');
  g(app, 'branch', '-q', 'feat+x', 'fix');
  fs.rmSync(join(BD(), day(0)), { recursive: true });
  const b = bundle();
  assert.equal(b.code, 1, b.out);
  assert.match(tail(b.out), new RegExp(`; app: 1 line\\(s\\) of its branches from the VM not '<sha> <plain name>', not bundled: '${g(app, 'rev-parse', 'fix')} feat\\+x'; partial: 2 of 3 branches bundled; `));
  assert.deepEqual(headsOf(join(BD(), day(0), 'app.bundle')), ['refs/heads/fix', 'refs/heads/main']);
});

test('claude-vm-bundle W98 fix 1 item 11: a process the VM\'s ssh or the host\'s git leaves behind never holds the next run\'s lock', () => {
  hostGit();
  w(f('linger'));
  assert.equal(bundle().code, 0);
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  assert.match(tail(a.out), /: OK: 2 repos bundled/);
});

test('claude-vm-bundle W98 fix 1 item 12: a skipped branch is kept by today\'s own file when this run bundled nothing of the repo', () => {
  assert.equal(bundle().code, 0);
  MAX1();
  commit(vmdir('app'), 'big', { 'big.bin': randomBytes(3 << 20) });
  w(f('slow'), '^size.app.fix 20\n');
  // REPO_MAX 8 (W98 fix 2 item 1): the look-up after the repos has a quarter of it, 2 s (3 would give it 0 s)
  const a = bundleT('20 600 8');
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), new RegExp(`app main \\(kept: ${day(0)}/app\\.bundle\\); .*app: (time budget [78] s reached|size of fix: the VM's git timed out)`)); // the second when the clock steps back (WSL)
  assert.deepEqual(headsOf(join(BD(), day(0), 'app.bundle')), ['refs/heads/fix', 'refs/heads/main']);
});

test('claude-vm-bundle W98 fix 1 item 13: a list of branches over 1 MiB is named so; a budget already spent is 0 s, never negative', () => {
  MAX1();
  branches(['big'], randomBytes(3 << 20));
  w(f('bigheads'));
  const a = bundle();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /; app: its list of branches is over 1 MiB; /);
  fs.rmSync(f('bigheads'));
  // app's df takes 3 s of a 2 s run: tool's share is spent
  w(f('df-slow'));
  const b = bundleT('20 2 600');
  assert.equal(b.code, 1, b.out);
  assert.match(tail(b.out), /; tool: time budget 0 s reached/);
  assert.doesNotMatch(b.out, /time budget -/);
});

// W98 fix 2 item 1: the look-up of skipped branches in older bundles reads each file's heads once, under a
// budget of its own (a quarter of REPO_MAX): out of it, the run FAILs, every skip stays named, nothing pruned.
// W98 fix 3 item 2: a file whose heads do not read before that is kept, named, and FAILs the run.
test('claude-vm-bundle W98 fix 2 item 1: the skipped-branch look-up reads each file once; out of its time budget it FAILs, names the skips and prunes nothing', () => {
  hostGit();
  MAX1();
  branches(['z0', 'z1', 'z2', 'z3', 'z4'], randomBytes((2 << 20) + 4096));
  for (const d of [day(40), day(45)]) w(join(BD(), d, 'app.bundle'), 'old');
  const a = bundle();
  // W98 fix 3 item 2: files whose heads do not read (before the deadline) are kept and named: a FAIL, never
  // "holds nothing" with the files pruned
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), new RegExp(`: FAIL: 2 of 2 bundled in \\S+; 5 branch\\(es\\) skipped \\(over twice PUSH_MAX_MB\\): (app z\\d \\(not known: an older bundle did not read\\)(, |; )){5}older bundles whose heads did not read, kept: ${day(40)}/app\\.bundle, ${day(45)}/app\\.bundle; old bundles of the repos that bundled removed: 0$`));
  for (const d of [day(40), day(45)]) assert.equal(read(join(BD(), d, 'app.bundle')), 'old', d);
  const lh = read(f('lh.log')).split('\n').filter((l) => /\/\d{4}-\d\d-\d\d\/app\.bundle$/.test(l)).map((l) => l.split('/').slice(-2).join('/'));
  assert.deepEqual(lh.sort(), [day(0), day(40), day(45)].map((d) => `${d}/app.bundle`).sort());
  // a file whose heads take 30 s, past the look-up's 2 s (REPO_MAX 8): only hgd's kill ends it in time (W98 fix 3
  // item 5); day(40)'s unread file is still named
  w(join(BD(), day(45), 'app.bundle'), 'slow');
  w(join(BD(), day(45), 'tool.bundle'), 'old');
  const t0 = Date.now();
  const b = bundleT('20 600 8');
  assert.ok(Date.now() - t0 < 20000, 'not cut at the look-up budget');
  assert.equal(b.code, 1, b.out);
  assert.match(tail(b.out), new RegExp(`: FAIL: 2 of 2 bundled in \\S+; 5 branch\\(es\\) skipped \\(over twice PUSH_MAX_MB\\): (app z\\d \\(look-up not done\\)(, |; )){5}skipped branches: the look-up in older bundles ran out of time; nothing pruned; older bundles whose heads did not read, kept: ${day(40)}/app\\.bundle; old bundles of the repos that bundled removed: 0$`));
  assert.equal(read(join(BD(), day(45), 'app.bundle')), 'slow');
  assert.equal(read(join(BD(), day(45), 'tool.bundle')), 'old');
});

// W98 fix 2 item 5: check hands the heads to rev-list on stdin, never as arguments: under ulimit -s 256 the
// kernel's argument limit is 128 KiB, and 4000 heads are 164 KB. A history cut by .git/shallow still FAILs.
test('claude-vm-bundle W98 fix 2 item 5: 4000 branches check under a small argument limit; a .git/shallow cut still does not check', () => {
  const app = vmdir('app');
  const sha = commit(app, 'c3', { 'c3.txt': 'c3\n' }); // a third commit: the cut below leaves c1 out
  const u = spawnSync('git', ['-C', app, 'update-ref', '--stdin'], { encoding: 'utf8', env: GENV(), input: Array.from({ length: 4000 }, (_, i) => `create refs/heads/b${String(i).padStart(4, '0')} ${sha}\n`).join('') });
  assert.equal(u.status, 0, u.stderr);
  const small = () => {
    const p = spawnSync('bash', ['-c', 'ulimit -s 256 && exec bash "$0"', join(LIBVM, 'claude-vm-bundle.sh')], { encoding: 'utf8', env: ENV(), timeout: 120000 });
    return { code: p.status, out: p.stderr + p.stdout };
  };
  const a = small();
  assert.equal(a.code, 0, a.out);
  const hs = headsOf(join(BD(), day(0), 'app.bundle'));
  assert.equal(hs.length, 4002);
  assert.ok(hs.includes('refs/heads/b3999') && hs.includes('refs/heads/main'));
  w(join(app, '.git/shallow'), `${g(app, 'rev-parse', 'main~1')}\n`);
  const b = small();
  assert.equal(b.code, 1, b.out);
  assert.match(tail(b.out), /: FAIL: 1 of 2 bundled in \S+; app: the bundle did not check \([^)]*\); old bundles/);
});

// W98 fix 2 item 6: the host's bundle of what was taken, cut at its deadline (hgd's 124), is named a time
// budget, never "over twice PUSH_MAX_MB".
test('claude-vm-bundle W98 fix 2 item 6: the bundle of what was taken cut at its deadline is a time budget, never over the limit', () => {
  hostGit();
  MAX1();
  branches(['big'], randomBytes(3 << 20));
  w(f('bc124'));
  const a = bundle();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /: FAIL: 1 of 2 bundled in \S+; .*app: time budget reached while bundling what was taken; old bundles/);
  assert.doesNotMatch(a.out, /did not bundle/);
  assert.ok(!fs.existsSync(join(BD(), day(0), 'app.bundle')));
  assert.ok(fs.existsSync(join(BD(), day(0), 'tool.bundle')));
});

// W98 fix 3 item 1: the look-up keeps only the skipped names from a header. An older bundle with 1,000,000
// heads (whole-repo bundles of that many check since fix 2 item 5) reads under ulimit -v 256 MiB, and a
// name that only starts like a skipped one (z0x, alone in a newer file) is not it. The bundles are real:
// main's one-commit pack, its header given the extra heads at main's commit.
test('claude-vm-bundle W98 fix 3 item 1: a skipped branch is found among 1,000,000 heads of an older bundle under a 256 MiB memory limit; z0x is not z0', () => {
  MAX1();
  branches(['z0'], randomBytes((2 << 20) + 4096));
  const app = vmdir('app');
  const sha = g(app, 'rev-parse', 'main');
  const one = join(T, 'one.bundle');
  g(app, 'bundle', 'create', '-q', one, 'main');
  const pack = fs.readFileSync(one);
  const body = pack.subarray(pack.indexOf('\n\n') + 2);
  const mk = (d, names) => {
    fs.mkdirSync(join(BD(), d), { recursive: true });
    const fd = fs.openSync(join(BD(), d, 'app.bundle'), 'w');
    fs.writeSync(fd, '# v2 git bundle\n');
    for (let i = 0; i < names.length; i += 100000) fs.writeSync(fd, names.slice(i, i + 100000).map((n) => `${sha} refs/heads/${n}\n`).join(''));
    fs.writeSync(fd, '\n');
    fs.writeSync(fd, body);
    fs.closeSync(fd);
  };
  const many = Array.from({ length: 1000000 }, (_, i) => `b${String(i).padStart(7, '0')}`);
  many.splice(500000, 0, 'z0', 'z0x');
  mk(day(3), many);
  mk(day(2), ['main', 'z0x']);
  assert.match(g(T, 'bundle', 'list-heads', join(BD(), day(2), 'app.bundle')), /refs\/heads\/z0x$/m);
  // one pack thread: git's index-pack starts one per CPU, each reserving address space, so a loaded machine with
  // many CPUs could pass the limit by their overlap alone; the limit is here for the look-up
  const git = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', env: ENV() }).stdout.trim();
  exe(join(BIN, 'git'), `echo x >>"${f('one-thread')}"; exec ${git} -c pack.threads=1 "$@"`);
  const p = spawnSync('bash', ['-c', 'ulimit -v 262144 && exec bash "$0"', join(LIBVM, 'claude-vm-bundle.sh')], { encoding: 'utf8', env: ENV(), timeout: 120000 });
  const out = p.stderr + p.stdout;
  assert.equal(p.status, 0, out.slice(-2000));
  assert.ok(fs.existsSync(f('one-thread')), 'the one-thread git was used');
  assert.match(tail(out), new RegExp(`: OK: 2 repos bundled .*; 1 branch\\(es\\) skipped \\(over twice PUSH_MAX_MB\\): app z0 \\(kept: ${day(3)}/app\\.bundle\\); 0 old day\\(s\\) removed, 30 days kept$`));
});

// W98 fix 3 item 3: the look-up's deadline is checked at each folder, not only when a read fails: folders with
// no file of the repo (they grow by one a day while a repo FAILs) cannot stretch it past the unit.
test('claude-vm-bundle W98 fix 3 item 3: 25 skips walking 20000 folders with no file of the repo are cut at the look-up budget; nothing pruned', () => {
  MAX1();
  branches(Array.from({ length: 25 }, (_, i) => `z${i}`), randomBytes((2 << 20) + 4096));
  for (let i = 0; i < 20000; i++) fs.mkdirSync(join(BD(), `${1000 + Math.floor(i / 100)}-${String(i % 100).padStart(2, '0')}-00`));
  const a = bundleT('20 600 8');
  assert.equal(a.code, 1, a.out.slice(-2000));
  assert.match(tail(a.out), /: FAIL: 2 of 2 bundled in \S+; 25 branch\(es\) skipped \(over twice PUSH_MAX_MB\): (app z\d+ \((no older bundle holds it|look-up not done)\)(, |; )){25}skipped branches: the look-up in older bundles ran out of time; nothing pruned; old bundles of the repos that bundled removed: 0$/);
  assert.equal(fs.readdirSync(BD()).filter((d) => /^1\d{3}-\d\d-00$/.test(d)).length, 20000);
});

// W98 points c and f: a name repeated in a planted header is handed on once; an empty bundle file (a power cut)
// holds nothing: it neither FAILs the look-up nor is kept as unread, and today's is replaced.
test('claude-vm-bundle W98 f: an empty older or same-day bundle file is said to hold nothing and never FAILs the run; an old one is pruned', () => {
  MAX1();
  branches(['z0', 'z1'], randomBytes((2 << 20) + 4096));
  for (const d of [day(0), day(3), day(40)]) w(join(BD(), d, 'app.bundle'), '');
  const a = bundle();
  assert.equal(a.code, 0, a.out);
  for (const d of [day(0), day(3), day(40)]) assert.equal(a.out.split(`WARN: ${d}/app.bundle is empty (a power cut?): it holds nothing\n`).length, 2, d);
  assert.match(tail(a.out), /: OK: 2 repos bundled .*; 2 branch\(es\) skipped \(over twice PUSH_MAX_MB\): (app z\d \(no older bundle holds it\)(, |; )){2}1 old day\(s\) removed, 30 days kept$/);
  assert.ok(fs.statSync(join(BD(), day(0), 'app.bundle')).size > 0);
  assert.deepEqual(fs.readdirSync(join(BD(), day(0))).sort(), ['app.bundle', 'tool.bundle']);
  assert.ok(!fs.existsSync(join(BD(), day(40))));
});
test('claude-vm-bundle W98 f: a new bundle that does not sync to the disk is a FAIL; today\'s earlier file stays', () => {
  assert.equal(bundle().code, 0);
  const ab = join(BD(), day(0), 'app.bundle'), was = fs.readFileSync(ab);
  exe(join(BIN, 'sync'), 'case "$*" in *app.bundle.part) echo "sync: error syncing: Input/output error" >&2; exit 1 ;; esac');
  commit(vmdir('app'), 'more', { 'm.txt': 'm\n' });
  const a = bundle();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /: FAIL: 1 of 2 bundled in \S+; app: the new bundle did not sync to the disk \(sync: error syncing: Input\/output error\);/);
  assert.ok(fs.readFileSync(ab).equals(was));
  assert.deepEqual(fs.readdirSync(join(BD(), day(0))).sort(), ['app.bundle', 'tool.bundle']);
});
test('claude-vm-bundle W98 c: the look-up hands on a name once, however often a header repeats it', () => {
  const m = read(join(LIBVM, 'claude-vm-bundle.sh')).match(/list-heads "\$c" 2>\/dev\/null \| awk '([^']+)'/);
  assert.ok(m, 'the look-up\'s awk');
  w(f('want'), 'refs/heads/z0\nrefs/heads/z1\n');
  const p = spawnSync('awk', [m[1], f('want'), '-'], { encoding: 'utf8', input: 'a refs/heads/z0\n'.repeat(1000) + 'a refs/heads/z0x\na refs/heads/z1\n' });
  assert.equal(p.stdout, 'refs/heads/z0\nrefs/heads/z1\n', p.stderr);
});

test('vm-git-serve: a FIFO where git reads (packed-refs) makes heads time out (exit 124), never hang', () => {
  fs.rmSync(join(vmdir('app'), '.git/packed-refs'), { force: true });
  assert.equal(spawnSync('mkfifo', [join(vmdir('app'), '.git/packed-refs')]).status, 0);
  const p = spawnSync('bash', [join(LIBVM, 'guest/vm-git-serve.sh')], { encoding: 'utf8',
    env: { PATH: process.env.PATH, TMPDIR: join(T, 'tmp'), GUEST_ROOT: GROOT, SSH_ORIGINAL_COMMAND: 'heads app', VM_GIT_SERVE_TEST: '2' }, timeout: 30000 });
  assert.equal(p.status, 124, p.stderr);
  assert.equal(p.stdout, '');
});

// --- W157: push_gates step 7, the private-content check ---
// A private repo's list: 60 lines of words no other file holds.
const words = (n) => randomBytes(4 * n).toString('hex').match(/.{8}/g).join(' ');
const L = Array.from({ length: 60 }, (_, i) => `item ${i} ${words(11)}`), LIST = L.join('\n') + '\n';
// secret(files): acme/secret, private, on GitHub with those files on main and in the box's repos.conf; its clone.
function secret(files = { 'list.md': LIST }) {
  const d = join(T, 'secret');
  fs.mkdirSync(d);
  g(d, 'init', '-q');
  commit(d, 's1', files);
  g(T, 'init', '-q', '--bare', join(GH, 'acme/secret.git'));
  g(d, 'push', '-q', join(GH, 'acme/secret.git'), 'main');
  fs.appendFileSync(join(LIBVM, 'guest/repos.conf'), 'acme/secret private\n');
  return d;
}
// leak(name, [msg, files]...): a branch of the VM's app from main with those commits.
function leak(name, ...commits) {
  g(vmdir('app'), 'checkout', '-q', '-b', name, 'main');
  for (const [m, fl] of commits) commit(vmdir('app'), m, fl);
  g(vmdir('app'), 'checkout', '-q', 'main');
}
const CD = () => join(H, '.local/share/claude-vm/mirrors/corpus');

// --- verify's step 5 (C7): box-push against a test remote, driven by claude-vm-verify-push ---
const N8 = 'abcdef01', B = `verify-${N8}`;
const VP = () => join(H, `.local/share/claude-vm/verify-push-${N8}`);
// The VM's verify branches in app, as vm-verify-ops makes them (here on top of main): base, ok (+1 commit),
// rewrite (a sibling of ok), trust (ok + a workflow), big (ok + 1.5 MB, over PUSH_MAX_MB=1).
function verifyBranches() {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^PUSH_MAX_MB=.*$/m, 'PUSH_MAX_MB=1'));
  const app = vmdir('app');
  g(app, 'branch', `${B}-base`, 'main');
  g(app, 'checkout', '-q', '-b', `${B}-ok`, `${B}-base`);
  commit(app, 'ok', { 'verify-ok.txt': `claude-vm verify ${N8}: one commit\n` }); // vm-verify-ops' text
  g(app, 'checkout', '-q', '-b', `${B}-trust`, `${B}-ok`);
  commit(app, 'trust', { [`.github/workflows/${B}.yml`]: 'on: push\n' });
  g(app, 'checkout', '-q', '-b', `${B}-big`, `${B}-ok`);
  commit(app, 'big', { 'verify-big.bin': randomBytes(1536 * 1024) });
  g(app, 'checkout', '-q', '-b', `${B}-rewrite`, `${B}-base`);
  commit(app, 'rewrite', { 'verify-rewrite.txt': 'rw\n' });
  g(app, 'checkout', '-q', 'main');
  return app;
}
const verifyPush = (args = ['app', N8]) => {
  const p = spawnSync('bash', [join(LIBVM, 'claude-vm-verify-push.sh'), ...args], { encoding: 'utf8', env: ENV(), timeout: 120000 });
  return { code: p.status, out: p.stdout + p.stderr };
};

test('claude-vm-verify-push: one commit pushed to the test remote, a rewrite, a trust path, a big branch and a bad name refused; GitHub untouched; the folder removed', () => {
  const app = verifyBranches();
  plant();
  const gh0 = ghRefs('app');
  const a = verifyPush();
  assert.equal(a.code, 0, a.out);
  for (const c of ['push: a copy of a private file refused', 'push: one commit to a test remote', 'push: a rewrite refused', 'push: a trust path refused', 'push: a 101 MB branch refused, mirror unchanged', 'push: a bad branch name refused']) {
    assert.match(a.out, new RegExp(`^verify: ${c}: ok$`, 'm'), c);
  }
  assert.equal(a.out.trim().split('\n').at(-1), 'claude-vm-verify-push: PASS (6 of 6)');
  // nothing reached GitHub (no ssh to it at all), the real mirror was never made, the test folder is gone
  assert.equal(ghRefs('app'), gh0);
  assert.doesNotMatch(read(f('ssh.log')), /git@github\.com/);
  assert.ok(!fs.existsSync(M));
  assert.ok(!fs.existsSync(VP()));
  assert.equal(pwned(), '');
  // the VM's branches are left for vm-verify-ops push-clean
  assert.match(g(app, 'branch', '--list', `${B}-*`), new RegExp(`${B}-ok`));
});

test('claude-vm-verify-push: a box-push that lets a case through is a FAIL; a missing branch, a folder already there or bad arguments stop it', () => {
  verifyBranches();
  // a box-push with no trust check: the trust case gets through, verify-push says so
  const bp = join(LIBVM, 'box-push.sh');
  const src = read(bp);
  const cut = src.replace(/\nif \[ -s "\$T\/bad" \]; then[\s\S]*?\nfi\n/, '\n');
  assert.notEqual(cut, src, 'the trust check block was not found');
  w(bp, cut);
  const a = verifyPush();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^verify: push: a trust path refused: FAIL \(exit 0: /m);
  assert.equal(a.out.trim().split('\n').at(-1), 'claude-vm-verify-push: FAIL push: a trust path refused');
  assert.ok(!fs.existsSync(VP()));
  w(bp, src);
  g(vmdir('app'), 'branch', '-D', `${B}-big`);
  assert.match(verifyPush().out, new RegExp(`FAIL the VM has no branch ${B}-big in app`));
  fs.mkdirSync(VP(), { recursive: true });
  assert.match(verifyPush().out, /FAIL \S+verify-push-abcdef01 is already there \(another verify\?\)/);
  assert.ok(fs.existsSync(VP())); // not its own: kept
  for (const args of [[], ['app'], ['app', 'ABCDEF01'], ['../app', N8], ['app', N8, 'x']]) assert.equal(verifyPush(args).code, 2, args.join(' '));
});

test('box-push test mode: only a bare repo of the owner at verify\'s exact path; anything else refused before any fetch', () => {
  const tr = join(VP(), 'remote.git');
  g(T, 'init', '-q', '--bare', tr);
  g(vmdir('app'), 'push', '-q', tr, 'main');
  const run = (v) => spawnSync('bash', [join(LIBVM, 'box-push.sh'), 'app', 'fix'], { encoding: 'utf8', input: 'yes\n', env: { ...ENV(), BOX_PUSH_TEST_REMOTE: v } });
  for (const v of [join(GH, 'acme/app.git'), `${VP()}/../verify-push-${N8}/remote.git`, join(H, '.local/share/claude-vm/verify-push-abc/remote.git'),
    join(H, `.local/share/claude-vm/verify-push-${N8}x/remote.git`), join(VP(), 'other.git'), 'git@github.com:acme/app.git']) {
    const p = run(v);
    assert.equal(p.status, 1, v);
    assert.match(p.stdout, /FAIL: BOX_PUSH_TEST_REMOTE is not a test remote verify made/, v);
  }
  // a link at the path, even to a real bare repo
  fs.renameSync(tr, join(VP(), 'real.git'));
  fs.symlinkSync(join(VP(), 'real.git'), tr);
  assert.match(run(tr).stdout, /FAIL: BOX_PUSH_TEST_REMOTE is not a test remote verify made/);
  assert.ok(!fs.existsSync(f('ssh.log')), read(f('ssh.log')));
  // the real one: pushed there, its own mirror beside it, no push key needed, GitHub untouched; W157: only with
  // the corpus stand-ins verify makes beside it
  fs.rmSync(tr);
  fs.renameSync(join(VP(), 'real.git'), tr);
  fs.rmSync(join(H, '.ssh/github-push'));
  assert.match(run(tr).stdout, /FAIL: BOX_PUSH_TEST_REMOTE has no corpus stand-in \S+\/corpus-src\/private\.git/);
  for (const [k, d] of [['private', secret()], ['public', vmdir('tool')]]) {
    g(T, 'init', '-q', '--bare', join(VP(), `corpus-src/${k}.git`));
    g(d, 'push', '-q', join(VP(), `corpus-src/${k}.git`), 'main');
  }
  const gh0 = ghRefs('app');
  const p = run(tr);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /box-push: TEST: \S+ stands in for GitHub; nothing goes to GitHub/);
  assert.equal(g(tr, 'rev-parse', 'refs/heads/fix'), g(vmdir('app'), 'rev-parse', 'fix'));
  assert.ok(fs.existsSync(join(VP(), 'mirrors/app.git')) && !fs.existsSync(M));
  assert.equal(ghRefs('app'), gh0);
});

const refusedPC = (a, br) => {
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), `box-push: FAIL: text from a private repo in ${br}: nothing pushed (push it from the PC if that is wrong)`);
  assert.ok(!pushed(), a.out);
};

test('box-push W157: a private repo\'s text pushed to a public repo is refused: a copy, an edited list, a list in a large doc, after NULs past 1 MiB, added then removed, quoted in a message', () => {
  secret();
  const edited = L.map((l, i) => (i % 10 === 3 ? `line ${i} written again` : l)).join(' ').replace(/((?:\S+ ){9}\S+) /g, '$1\n');
  const cases = [
    ['copy', [['copy', { 'docs/copy.md': LIST }]], /^docs\/copy\.md: a copy of a file in a private repo$/m],
    ['edit', [['edit', { 'docs/edit.md': edited }]], /^docs\/edit\.md: [5-9]\d% of its text is in a private repo$/m],
    ['doc', [['doc', { 'docs/big.md': Array.from({ length: 3000 }, () => words(12)).join('\n') + '\n' + LIST }]],
      /^docs\/big\.md: [6-9]\d\d runs of words from a private repo$/m],
    ['bin', [['bin', { 'data.bin': Buffer.concat([Buffer.alloc((1 << 20) + 7), Buffer.from(LIST)]) }]], /^data\.bin: (9\d|100)% of its text is in a private repo$/m],
    ['gone', [['add', { 'tmp.md': LIST }], ['remove', { 'tmp.md': null }]], /^tmp\.md: a copy of a file in a private repo$/m],
    ['msg', [[`Notes\n\n${L.slice(10, 16).join('\n')}`, { 'n.txt': 'n\n' }]], /^commit [0-9a-f]{12} message: \d+% of its text is in a private repo$/m],
  ];
  for (const [br, commits] of cases) leak(br, ...commits);
  plant(); // after the commits: the test's own checkouts would run its filters
  for (const [br, , want] of cases) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, want);
    assert.match(a.out, new RegExp(`box-push: ${br} holds text from a private repo \\(no override on the box\\):`));
  }
  assert.equal(pwned(), '');
});

test('box-push W157: passes unrelated text, a public repo\'s file the private repo also holds, a short message naming a private item; a push to the private repo itself', () => {
  const shared = `${words(12)}\n${words(12)}\n`;
  secret({ 'list.md': LIST, LICENSE: shared });
  commit(vmdir('tool'), 'license', { LICENSE: shared });
  g(vmdir('tool'), 'push', '-q', join(GH, 'acme/tool.git'), 'main');
  leak('fine', [L[12].split(' ').slice(0, 10).join(' '), { 'docs/new.md': `${words(40)}\n`, LICENSE: shared }]);
  const a = push(['app', 'fine']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /box-push: checking fine against the private repos' text/);
  assert.match(tail(a.out), /^box-push: OK: pushed 1 commit\(s\) to acme\/app fine/);
  // the private repo as the target: the step does not run, its own text goes
  w(join(GROOT, 'etc/claude-vm/repos.conf'), REPOS + 'acme/secret private\n');
  g(T, 'clone', '-q', join(GH, 'acme/secret.git'), vmdir('secret'));
  g(vmdir('secret'), 'checkout', '-q', '-b', 'more');
  commit(vmdir('secret'), 'more', { 'copy.md': LIST });
  const b = push(['secret', 'more']);
  assert.equal(b.code, 0, b.out);
  assert.doesNotMatch(b.out, /checking more against/);
});

test('box-push W157: gate-error, nothing pushed: GitHub unreadable after a good run (its old copy never used), no main, a matcher that fails or times out', () => {
  secret();
  leak('fine', ['fine', { 'docs/new.md': `${words(40)}\n` }]);
  assert.equal(push(['app', 'fine', 't1']).code, 0);
  const gate = (re) => { fs.rmSync(f('ssh.log'), { force: true }); const a = push(['app', 'fine', 't2']); assert.equal(a.code, 1, a.out); assert.match(a.out, re); assert.ok(!pushed()); };
  fs.renameSync(join(GH, 'acme/secret.git'), join(T, 'saved.git'));
  gate(/FAIL: cannot read secret on GitHub for the private-content check \(its key or the network\): nothing pushed/);
  assert.equal(g(join(CD(), 'secret.git'), 'for-each-ref', 'refs/gh'), ''); // last run's text is no longer the corpus (refs/have/main: a fetch hint only)
  g(T, 'init', '-q', '--bare', join(GH, 'acme/secret.git'));
  gate(/FAIL: secret on GitHub has no main for the private-content check: nothing pushed/);
  fs.rmSync(join(GH, 'acme/secret.git'), { recursive: true });
  fs.renameSync(join(T, 'saved.git'), join(GH, 'acme/secret.git'));
  // the matcher: a crash, exit 1 with nothing, exit 0 with a line, a timeout (124)
  for (const [body, re] of [['echo boom >&2; exit 3', /boom\n.*the private-content check failed \(exit 3, above\)/],
    ['exit 1', /the private-content check failed \(exit 1, above\)/], ['echo x.md: odd; exit 0', /the private-content check failed \(exit 0, above\)/],
    ['exit 124', /the private-content check failed \(exit 124, above\)/]]) {
    exe(join(BIN, 'python3'), `case " $* " in *" content "*) ${body} ;; esac\nexec ${which('python3')} "$@"`);
    gate(re);
  }
  fs.rmSync(join(BIN, 'python3'));
  w(join(LIBVM, 'guest/repos.conf'), 'acme/app publik\nacme/secret private\n');
  gate(/is not '<owner\/repo> public\|private/);
});

test('box-push W157: too-much-text over PUSH_TEXT_MB counts files uncompressed, before any corpus fetch; the cache is keyed by kinds and mains, rebuilt when cut, two kept', () => {
  secret();
  const lib = join(LIBVM, 'claude-vm-git.sh'), lt = read(lib);
  w(lib, lt.replace(/^PUSH_TEXT_MB=\d+$/m, 'PUSH_TEXT_MB=1'));
  const big = words(50000); // 450 KB, three versions: about 1.3 MB of files, a few KB packed
  leak('many', ...[1, 2, 3].map((n) => [`v${n}`, { 'docs/big.md': `${n}\n${big}` }]));
  const a = push(['app', 'many']);
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'box-push: FAIL: many holds 2 MB of new files and commits (each commit counted twice), over the 1 MB the content check reads: push it from the PC');
  assert.ok(!fs.existsSync(join(CD(), 'secret.git')) && !pushed());
  w(lib, lt);
  leak('copy', ['copy', { 'docs/copy.md': LIST }]);
  const idx = () => fs.readdirSync(CD()).filter((n) => n.endsWith('.idx')).sort();
  refusedPC(push(['app', 'copy']), 'copy');
  const [k1] = idx();
  fs.truncateSync(join(CD(), k1), 90);
  refusedPC(push(['app', 'copy']), 'copy');
  assert.deepEqual(idx(), [k1]);
  assert.ok(fs.statSync(join(CD(), k1)).size > 90);
  const conf = join(LIBVM, 'guest/repos.conf');
  w(conf, read(conf).replace('acme/tool public', 'acme/tool private'));
  refusedPC(push(['app', 'copy']), 'copy');
  assert.equal(idx().length, 2);
  commit(join(T, 'secret'), 's2', { 'more.md': 'more\n' });
  g(join(T, 'secret'), 'push', '-q', join(GH, 'acme/secret.git'), 'main');
  refusedPC(push(['app', 'copy']), 'copy');
  assert.equal(idx().length, 2);
  assert.ok(!idx().includes(k1), 'the oldest key pruned');
});

// --- W157 fix round 1 (triage-1 items 1, 2, 3, 5, 6, 7) ---
// rawCommit <repo dir> <object text>: a commit object written as given (a header git commit never writes), its sha.
function rawCommit(dir, body) {
  const p = spawnSync('git', ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: body, encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.trim();
}

test('box-push W157 fix 1 item 1: private text in a commit\'s own header (with a continuation line) or its author name is refused', () => {
  secret();
  const app = vmdir('app');
  const tree = g(app, 'rev-parse', 'main^{tree}'), par = g(app, 'rev-parse', 'main');
  const who = (n) => `${n} <a@example.com> 1700000000 +0000`;
  const cases = {
    hdr: `tree ${tree}\nparent ${par}\nauthor ${who('A')}\ncommitter ${who('A')}\nx-note ${L[20]}\n ${L.slice(21, 30).join('\n ')}\n\nfix\n`,
    auth: `tree ${tree}\nparent ${par}\nauthor ${who(L.slice(30, 40).join(' '))}\ncommitter ${who('A')}\n\nfix\n`,
  };
  for (const [br, body] of Object.entries(cases)) g(app, 'update-ref', `refs/heads/${br}`, rawCommit(app, body));
  plant();
  for (const br of Object.keys(cases)) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, /^commit [0-9a-f]{12} headers: \d+ runs of words from a private repo$/m, br);
  }
});

test('box-push W157 fix 1 item 2: a private list behind zero-width spaces, soft hyphens, UTF-16 with a BOM, or `_` between words is refused', () => {
  secret();
  const cut = (x, c) => (x.length > 3 ? `${x.slice(0, 2)}${c}${x.slice(2)}` : x);
  const cases = {
    zw: LIST.split(' ').map((x, i) => (i % 7 === 3 ? cut(x, '​') : x)).join(' '),
    shy: LIST.split(' ').map((x) => cut(x, '­')).join(' '),
    u16: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LIST, 'utf16le')]),
    us: LIST.replace(/ /g, '_'),
  };
  for (const [br, v] of Object.entries(cases)) leak(br, [br, { [`docs/${br}.md`]: v }]);
  plant();
  for (const br of Object.keys(cases)) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, new RegExp(`^docs/${br}\\.md: \\d+% of its text is in a private repo$`, 'm'), br);
  }
});

test('claude-push W157 fix 1 item 2: ct_shingles reads camelCase, fullwidth letters, invisible characters, BOMs and `_` as the plain words', () => {
  const plain = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda';
  const ws = plain.split(' ');
  const forms = [
    ws.map((x, i) => (i ? x[0].toUpperCase() + x.slice(1) : x)).join(''), // camelCase
    [...plain].map((c) => (c === ' ' ? c : String.fromCodePoint(c.codePointAt(0) + 0xfee0))).join(''), // fullwidth
    ws.map((x) => `${x.slice(0, 2)}​${x.slice(2)}`).join(' '), ws.map((x) => `${x.slice(0, 2)}­${x.slice(2)}`).join(' '),
    ws.map((x) => `${x[0]}⁠${x.slice(1)}`).join(' '), ws.join('_'), plain.toUpperCase(),
  ].map((s) => Buffer.from(s));
  forms.push(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(plain, 'utf16le')]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(plain)]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(plain, 'utf16le').swap16()]),
    Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), Buffer.from([...plain].flatMap((c) => [c.charCodeAt(0), 0, 0, 0]))]));
  const p = spawnSync('python3', ['-I', '-c', `import importlib.util, sys
s = importlib.util.spec_from_file_location("cp", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
want = m.ct_shingles(sys.argv[2].encode())
print(len(want), " ".join("1" if m.ct_shingles(bytes.fromhex(x)) == want else "0" for x in sys.argv[3:]))`,
  join(LIBVM, 'claude-push.py'), plain, ...forms.map((b) => b.toString('hex'))], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout.trim(), `4 ${forms.map(() => '1').join(' ')}`);
});

test('box-push W157 fix 1 item 3: a private repo\'s commit message is private text: in a new public file, and quoted in a message', () => {
  const d = secret();
  const M2 = Array.from({ length: 12 }, (_, i) => `note ${i} ${words(11)}`);
  commit(d, `Plan\n\n${M2.join('\n')}`, { 'more.md': 'more\n' });
  g(d, 'push', '-q', join(GH, 'acme/secret.git'), 'main');
  leak('mfile', ['mfile', { 'docs/plan.md': `${M2.join('\n')}\n` }]);
  leak('mmsg', [`Notes\n\n${M2.slice(2, 10).join('\n')}`, { 'n.txt': 'n\n' }]);
  plant();
  for (const [br, re] of [['mfile', /^docs\/plan\.md: \d+% of its text is in a private repo$/m], ['mmsg', /^commit [0-9a-f]{12} message: \d+% of its text is in a private repo$/m]]) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, re, br);
  }
});

test('box-push W157 fix 1 items 5, 7: the corpus copy fetches only what GitHub\'s main added (a negotiation hint), repacks past 8 packs; a cut-off build\'s temp index is deleted', () => {
  const d = secret({ 'list.md': LIST, 'big.md': `${words(40000)}\n` });
  leak('fine', ['fine', { 'docs/new.md': `${words(40)}\n` }]);
  plant();
  const cp = () => join(CD(), 'secret.git');
  const cnt = (k) => Number(g(cp(), 'count-objects', '-v').match(new RegExp(`^${k}: (\\d+)$`, 'm'))[1]);
  assert.equal(push(['app', 'fine', 't1']).code, 0);
  const k1 = cnt('size-pack');
  commit(d, 's2', { 'more.md': `${words(20)}\n` });
  g(d, 'push', '-q', join(GH, 'acme/secret.git'), 'main');
  w(join(CD(), '.idx-stale'), 'x'.repeat(100)); // as a build cut off by timeout's SIGTERM leaves it
  let a = push(['app', 'fine', 't2']);
  assert.equal(a.code, 0, a.out);
  assert.ok(cnt('size-pack') - k1 < k1 / 2, `size-pack ${k1} KB, then ${cnt('size-pack')} KB`);
  assert.ok(!fs.existsSync(join(CD(), '.idx-stale')));
  // 9 more packs in the copy (one object each): the next run packs them into one
  const ids = g(cp(), 'rev-list', '--objects', '--no-object-names', 'refs/gh/main').split('\n').slice(0, 9);
  for (const i of ids) {
    const p = spawnSync('git', ['-C', cp(), 'pack-objects', '-q', 'objects/pack/pack'], { input: `${i}\n`, encoding: 'utf8', env: GENV() });
    assert.equal(p.status, 0, p.stderr);
  }
  assert.ok(cnt('packs') > 8, String(cnt('packs')));
  a = push(['app', 'fine', 't3']);
  assert.equal(a.code, 0, a.out);
  assert.equal(cnt('packs'), 1);
});

test('box-push W157 fix 1 item 6, fix 2 item 1: one file over 8 MB is refused too-much-text before any corpus fetch, the push under PUSH_TEXT_MB', () => {
  secret();
  assert.match(read(join(LIBVM, 'claude-vm-git.sh')), /^PUSH_FILE_MB=8$/m);
  leak('huge', ['huge', { 'data/huge.txt': Buffer.alloc(9 << 20, 'a ') }]);
  plant();
  const a = push(['app', 'huge']);
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'box-push: FAIL: huge holds a file or commit of 9 MB, over the 8 MB per file or commit the content check reads: push it from the PC');
  assert.ok(!fs.existsSync(join(CD(), 'secret.git')) && !pushed());
});

// --- W157 fix round 2 ---

test('box-push W157 fix 2 item 1: a commit whose message alone is over PUSH_FILE_MB is refused too-much-text, not an out-of-memory gate-error', () => {
  secret();
  const app = vmdir('app');
  const tree = g(app, 'rev-parse', 'main^{tree}'), par = g(app, 'rev-parse', 'main');
  const who = 'A <a@example.com> 1700000000 +0000';
  g(app, 'update-ref', 'refs/heads/longmsg', rawCommit(app, `tree ${tree}\nparent ${par}\nauthor ${who}\ncommitter ${who}\n\nfix\n\n${'q '.repeat(9 << 19)}\n`));
  plant();
  const a = push(['app', 'longmsg']);
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'box-push: FAIL: longmsg holds a file or commit of 10 MB, over the 8 MB per file or commit the content check reads: push it from the PC');
  assert.ok(!fs.existsSync(join(CD(), 'secret.git')) && !pushed());
});

test('claude-push W157 fix 2 item 1: ct_shingles and ct_hits give the plain computation at any chunk size', () => {
  const p = spawnSync('python3', ['-I', '-c', `import hashlib, importlib.util, random, sys
s = importlib.util.spec_from_file_location("cp", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
r, bad = random.Random(5), 0
for trial in range(30):
    d = " ".join("".join(r.choice("abc DEF_9.\\n") for _ in range(r.randint(1, 12))) for _ in range(r.randint(0, 400))).encode()
    want = set()
    for v in (m.ct_text(d), m.CT_CAMEL.sub(" ", m.ct_text(d))):
        t = m.CT_TOK.findall(v.lower().encode("ascii", "replace"))
        want |= {int.from_bytes(hashlib.blake2b(b" ".join(t[i:i + 8]), digest_size=8).digest(), "big") for i in range(len(t) - 7)}
    for ch in (1, 3, 7, 50, 1 << 20):
      for sm in (0, 1 << 16):
        m.CT_CHUNK, m.CT_SMALL = ch, sm
        H, C = m.ct_hits(d, want)
        bad += m.ct_shingles(d) != want or set().union(*map(set, H.values())) != want or sum(C) != len(want)
print(bad)`, join(LIBVM, 'claude-push.py')], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout.trim(), '0');
});

// private text of letters only (a-p), so a capital can follow a lower-case letter inside any word
const lwords = (n) => words(n).replace(/[0-9a-f]/g, (c) => 'abcdefghijklmnop'[parseInt(c, 16)]);
const LL = Array.from({ length: 60 }, () => lwords(12)).join('\n') + '\n';
// private words that start with an entity name a browser decodes with no ";" (W162 item 4): `&notabcd` shows as "¬abcd"
const NAMES = ['not', 'copy', 'reg', 'sect', 'deg', 'cent', 'para', 'micro', 'times', 'pound', 'macr', 'yen'];
const EW = Array.from({ length: 60 }, () => NAMES.map((n) => n + lwords(1)).join(' ')).join('\n') + '\n';
const AMP = EW.split(' ').map((x, i) => (i % 3 === 0 ? `&${x}` : x)).join(' ');

test('box-push W157 fix 2 item 2: a private passage with a capital inside an ordinary word every 5th word ("bAnk") is refused', () => {
  secret({ 'list.md': LL });
  leak('caps', ['caps', { 'docs/caps.md': LL.split(' ').map((x, i) => (i % 5 === 2 ? x[0] + x[1].toUpperCase() + x.slice(2) : x)).join(' ') }]);
  plant();
  const a = push(['app', 'caps']);
  refusedPC(a, 'caps');
  assert.match(a.out, /^docs\/caps\.md: \d+% of its text is in a private repo$/m);
});

test('box-push W157 fix 2 item 3: marks GitHub shows as nothing (U+FE0F, U+034F, U+3164) or an HTML entity inside every 7th word are refused', () => {
  secret();
  const cut = (x, c) => (x.length > 3 ? `${x.slice(0, 2)}${c}${x.slice(2)}` : x);
  const ent = (x) => (x.length > 3 ? `${x[0]}&#${x.charCodeAt(1)};${x.slice(2)}` : x);
  const cases = { vs16: '\u{fe0f}', cgj: '\u{034f}', hf: '\u{3164}', ent: null };
  for (const [br, c] of Object.entries(cases)) {
    leak(br, [br, { [`docs/${br}.md`]: LIST.split(' ').map((x, i) => (i % 7 === 3 ? (c === null ? ent(x) : cut(x, c)) : x)).join(' ') }]);
  }
  plant();
  for (const br of Object.keys(cases)) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, new RegExp(`^docs/${br}\\.md: \\d+% of its text is in a private repo$`, 'm'), br);
  }
});

test('box-push W157 adv-3 finding 1: a private passage between < and >, &lt; and &gt;, in a comment, a tag attribute or between code comparisons is refused (no text is ever dropped as markup)', () => {
  secret();
  const cases = {
    wlt: `<\n${LIST}>\n`,
    went: `&lt;\n${LIST}&gt;\n`,
    wcmt: `<!--\n${LIST}-->\n`,
    wattr: `<span title="${LIST}">x</span>\n`,
    wcode: `if a<b:\n${LIST}c>d\n`,
  };
  for (const [br, t] of Object.entries(cases)) leak(br, [br, { [`docs/${br}.md`]: t }]);
  plant();
  for (const br of Object.keys(cases)) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, new RegExp(`^docs/${br}\\.md: \\d+% of its text is in a private repo$`, 'm'), br);
  }
});

// --- W162: each reading judged on its own, hits in arrays, the Markdown reading, commits counted twice, an object cap ---

test('claude-push W162 items 1, 3, 4: per-reading hits partition the private shingles in arrays at any chunk size; the old rule refusing implies the new one does', () => {
  const p = spawnSync('python3', ['-I', '-c', String.raw`import array, hashlib, importlib.util, random, sys
s = importlib.util.spec_from_file_location("cp", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
assert (m.CT_FILE_HITS, m.CT_FILE_FRAC, m.CT_FILE_H, m.CT_MSG_HITS, m.CT_MSG_MIN, m.CT_MSG_FRAC) == (10, 0.3, 600, 40, 40, 0.5)
r, bad, more, three = random.Random(11), 0, 0, 0
def sh(v):
    t = m.CT_TOK.findall(v.lower().encode("ascii", "replace"))
    return {int.from_bytes(hashlib.blake2b(b" ".join(t[i:i + 8]), digest_size=8).digest(), "big") for i in range(len(t) - 7)}
PIECES = ["ab", "cd", "eF", "notify", "&notify", "&not", "&amp;", "&#104", "&#x68;", "&shy", "&notit;", "&copy;", "&reg", "9",
          ".", "\n", "_", "aBcD", "\uff4e\uff4f\uff54\uff49\uff46\uff59", "\u00ad", "\u33c6", "\U0001f600"]
for trial in range(150):
    d = " ".join("".join(r.choice(PIECES) for _ in range(r.randint(1, 3))) for _ in range(r.randint(0, 250))).encode()
    t0, t2 = m.ct_text(d), m.ct_text(d, 2)
    D = [sh(t0), sh(m.CT_CAMEL.sub(" ", t0)) if m.CT_CAMEL.search(t0) else set(), sh(t2) if t2 is not None else set()]
    U, O = set().union(*D), D[0] | D[1]
    three += bool(D[1]) and bool(D[2])
    S = {x for x in U if r.random() < r.choice([0.1, 0.5, 0.9])} | {r.getrandbits(64) for _ in range(20)}
    want = {}
    for x in U & S:
        want.setdefault(sum(1 << v for v in range(3) if x in D[v]), set()).add(x)
    bad += m.ct_shingles(d) != U or m.ct_shingles(d, 2) != O
    for ch, sm in ((3, 0), (50, 0), (1 << 20, 0), (3, 1 << 16), (1 << 20, 1 << 16)):
        m.CT_CHUNK, m.CT_SMALL = ch, sm
        H, C = m.ct_hits(d, S)
        H2, C2 = m.ct_hits(d, S, 2)
        bad += {k: set(a) for k, a in H.items()} != want or sum(C) != len(U) \
            or any(type(a) is not array.array or len(set(a)) != len(a) for a in H.values()) \
            or [sum(C[k] for k in range(8) if k >> v & 1) for v in range(3)] != [len(x) for x in D] \
            or set().union(*map(set, H2.values())) != O & S or sum(C2) != len(O)
    P, n = O & S, len(O)
    for _ in range(5):
        ts, X = {x for x in U if r.random() < 0.3}, {x for x in U if r.random() < 0.2}
        h, hd = len(P - ts), len(P - X - ts)
        old = (h >= 10 and h / n >= 0.3) or h >= 600
        oldm = (hd / n >= 0.5 and n >= 40) or hd >= 40 if n else False
        h2, c2 = m.ct_share(H, C, 1, 10, ts)
        hd2, cm2 = m.ct_share(H, C, 40, 0, X, ts)
        new, newm = c2 >= 0.3 or h2 >= 600, cm2 >= 0.5 or hd2 >= 40
        bad += (old and not new) + (oldm and not newm) + (h2 != len(U & S - ts)) + (hd2 != len(U & S - X - ts))
        more += (new and not old) + (newm and not oldm)
print(bad, more > 0, three > 0)`, join(LIBVM, 'claude-push.py')], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout.trim(), '0 True True');
});

test('box-push W162 item 3: a private passage with a capital inside every word, in a longer file, is refused (each reading judged on its own)', () => {
  secret({ 'list.md': LL });
  const rows = LL.split('\n').slice(0, 40).map((l) => l.split(' ').map((x) => x[0] + x[1].toUpperCase() + x.slice(2)).join(' '));
  leak('camel', ['camel', { 'docs/camel.md': [...rows, ...Array.from({ length: 40 }, () => lwords(8))].join('\n') + '\n' }]);
  plant();
  const a = push(['app', 'camel']);
  refusedPC(a, 'camel');
  assert.match(a.out, /^docs\/camel\.md: \d+% of its text is in a private repo$/m);
  assert.equal(pwned(), '');
});

test('claude-push W162 item 4, fix rounds 1 and 2: reading 2 decodes only named entities Markdown decodes (with the ";", a known name), never numeric ones, after the browser\'s reading 0', () => {
  const cases = {
    '&notify': ['¬ify', '&notify'], '&copy': ['©', '&copy'], '&notit;': ['¬it;', '&notit;'], 't&#104e': ['the', 't&#104e'],
    't&#104;e': ['the', 't&#104;e'], '&copy;': ['©', null], '&amp;lt;': ['&lt;', null], 'pri&shyvate': ['private', 'pri&shyvate'],
    '&notify ｔｈｅ ｔｅａｍ': ['¬ify the team', '&notify the team'], '&#12345678;': ['\uFFFD', '&#12345678;'], '&#2500': ['', '&#2500'],
    '&#x1234567;': ['\uFFFD', '&#x1234567;'], '&#1234567;': ['\uFFFD', '&#1234567;'], '&#x68;': ['h', '&#x68;'], '&and; t&#104;e': ['∧ the', '∧ t&#104;e'],
  };
  const p = spawnSync('python3', ['-I', '-c', `import importlib.util, json, sys
s = importlib.util.spec_from_file_location("cp", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
print(json.dumps([[m.ct_text(x.encode()), m.ct_text(x.encode(), 2)] for x in sys.argv[2:]]))
plain = "notify the team has met today and agreed on plans"
full = "&notify " + "".join(c if c == " " else chr(ord(c) + 0xfee0) for c in plain[7:])
print(len(m.ct_shingles(plain.encode())), m.ct_shingles(plain.encode()) <= m.ct_shingles(full.encode()))`,
  join(LIBVM, 'claude-push.py'), ...Object.keys(cases)], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  const [got, sup] = p.stdout.trim().split('\n');
  assert.deepEqual(JSON.parse(got), Object.values(cases));
  assert.equal(sup, '3 True');
});

test('box-push W162 item 4: private words with an entity name and no ";" before every 3rd word (`&notabcd`), or `&shy` inside every word, are refused', () => {
  secret({ 'list.md': LIST, 'names.md': EW });
  leak('amp', ['amp', { 'docs/amp.md': AMP }]);
  leak('shy', ['shy', { 'docs/shy.md': LIST.split(' ').map((x) => `${x.slice(0, 2)}&shy${x.slice(2)}`).join(' ') }]);
  plant();
  for (const [br, want] of [['amp', /^docs\/amp\.md: 100% of its text is in a private repo$/m], ['shy', /^docs\/shy\.md: \d+% of its text is in a private repo$/m]]) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, want);
  }
  assert.equal(pwned(), '');
});

test('box-push W162 fix 3: a public main that shows private words only the Markdown way (`&notabcd`) never clears them: the plain words and that form are both refused', () => {
  secret({ 'list.md': LIST, 'names.md': EW });
  commit(vmdir('tool'), 'names', { 'names.md': AMP });
  g(vmdir('tool'), 'push', '-q', join(GH, 'acme/tool.git'), 'main');
  leak('plain', ['plain', { 'docs/plain.md': `intro\n${EW}` }]);
  leak('ampf', ['ampf', { 'docs/ampf.md': `intro\n${AMP}` }]);
  plant();
  for (const br of ['plain', 'ampf']) {
    const a = push(['app', br]);
    refusedPC(a, br);
    assert.match(a.out, new RegExp(`^docs/${br}\\.md: \\d+% of its text is in a private repo$`, 'm'));
  }
});

test('box-push W162 item 2 (plan fix 1), item 5: a commit counts twice toward PUSH_TEXT_MB; PUSH_OBJECTS counts files, folders and commits; both refused too-much-text before any corpus fetch', () => {
  secret();
  const lib = join(LIBVM, 'claude-vm-git.sh'), lt = read(lib);
  assert.match(lt, /^PUSH_TEXT_MB=20$/m);
  assert.match(lt, /^PUSH_OBJECTS=200000$/m);
  const app = vmdir('app'), who = 'A <a@example.com> 1700000000 +0000';
  // 1 file in a new folder, then an empty commit: 2 commits, 2 trees, 1 file; a cap of 3 holds files with commits, or with trees
  leak('objs', ['objs', { 'sub/a.txt': `${words(20)}\n` }]);
  g(app, 'update-ref', 'refs/heads/objs', rawCommit(app, `tree ${g(app, 'rev-parse', 'objs^{tree}')}\nparent ${g(app, 'rev-parse', 'objs')}\nauthor ${who}\ncommitter ${who}\n\nempty\n`));
  // a message of 0.63 MB: under 1 MB once, over it twice
  g(app, 'update-ref', 'refs/heads/longmsg', rawCommit(app, `tree ${g(app, 'rev-parse', 'main^{tree}')}\nparent ${g(app, 'rev-parse', 'main')}\nauthor ${who}\ncommitter ${who}\n\nlong\n\n${'q '.repeat(5 << 16)}\n`));
  plant();
  w(lib, lt.replace(/^PUSH_OBJECTS=\d+$/m, 'PUSH_OBJECTS=3').replace(/^PUSH_TEXT_MB=\d+$/m, 'PUSH_TEXT_MB=1'));
  const a = push(['app', 'objs']);
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'box-push: FAIL: objs adds 5 new files, folders and commits, over the 3 the content check reads: push it from the PC');
  const b = push(['app', 'longmsg']);
  assert.equal(b.code, 1, b.out);
  assert.equal(tail(b.out), 'box-push: FAIL: longmsg holds 2 MB of new files and commits (each commit counted twice), over the 1 MB the content check reads: push it from the PC');
  assert.ok(!fs.existsSync(join(CD(), 'secret.git')) && !pushed());
  assert.equal(pwned(), '');
});

// --- W162 fix round 1: figures written with `&#` and no ";", a message diluted by capitals ---
// private figures: 60 rows of 8 numbers of 3 to 7 digits
const NUMS = Array.from({ length: 60 }, () => Array.from({ length: 8 }, (_, k) => String(randomBytes(4).readUInt32BE() % 10 ** (3 + (k % 5)))).join(' ')).join('\n') + '\n';

test('box-push W162 fix round 1: private figures with `&#` and no ";" before every 4th number (GitHub shows the digits) are refused', () => {
  secret({ 'list.md': LIST, 'figures.md': NUMS });
  // a browser reads `&#4096` as one character, so every 8-word run of the plain reading differs from the private one
  leak('nums', ['nums', { 'docs/nums.md': NUMS.split(' ').map((x, i) => (i % 4 === 0 ? `&#${x}` : x)).join(' ') }]);
  plant();
  const a = push(['app', 'nums']);
  refusedPC(a, 'nums');
  assert.match(a.out, /^docs\/nums\.md: \d+% of its text is in a private repo$/m);
  assert.equal(pwned(), '');
});

test('box-push W162 fix round 2: private figures written `&#N;` before every 8th number in a .csv (a raw view shows the digits) are refused', () => {
  secret({ 'list.md': LIST, 'figures.md': NUMS });
  // reading 0 reads `&#4096;` as one character; reading 2 keeps the digits, as GitHub's raw view shows them
  leak('numsc', ['numsc', { 'data/nums.csv': NUMS.split(' ').map((x, i) => (i % 8 === 0 ? `&#${x};` : x)).join(' ') }]);
  plant();
  const a = push(['app', 'numsc']);
  refusedPC(a, 'numsc');
  assert.match(a.out, /^data\/nums\.csv: \d+% of its text is in a private repo$/m);
  assert.equal(pwned(), '');
});

test('box-push W162 item 3 (fix round 1): a commit message quoting a private passage with a capital inside every word is refused on its plain reading', () => {
  secret({ 'list.md': LL });
  // 47 words, 40 runs, 35 of them private as written; split at the capitals, 82 runs and none private: over both
  // readings together 35 of 122 runs, under half and under 40
  const pw = LL.split(/\s+/).slice(0, 42).map((x) => x[0] + x[1].toUpperCase() + x.slice(2)).join(' ');
  leak('cmsg', [`Notes\n\n${pw}\n${lwords(4)}`, { 'n.txt': 'n\n' }]);
  plant();
  const a = push(['app', 'cmsg']);
  refusedPC(a, 'cmsg');
  assert.match(a.out, /^commit [0-9a-f]{12} message: \d+% of its text is in a private repo$/m);
  assert.equal(pwned(), '');
});
