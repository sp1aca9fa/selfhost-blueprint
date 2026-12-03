// Tests for templates/ops/claude-vm/guest, chunk C3 of the A75 plan: guest-setup.sh, vm-setup-repos.sh, the
// settings generator, the trust edit, the hook dispatcher, the units. GUEST_ROOT prefixes every path.
// Stubs: sudo (runs "as claude" as the runner, git with a test config that maps GitHub and the ssh names to
// bare repos under $FAKE/remotes; a push is refused as GitHub refuses a read-only key), id, systemctl,
// systemd-tmpfiles, chown, apparmor_parser, bwrap, curl; node, corepack and claude are fake programs in the
// fake home. Real: git, ssh-keygen, python3, coreutils.
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const GUEST = join(OPS, 'claude-vm', 'guest');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const ALLOWED = ('bash env cat sed cut mkdir rm mv readlink dirname grep cp awk cmp install ln chmod mktemp tail head ' +
  'sort wc ssh-keygen basename find ls python3').split(' ');
const NODEDIR = 'home/claude/.nvm/versions/node/v24.22.1';
const NVM = '4e8758a801eea9479b32a904f31093e410ddaba4';
const PRIV = ['kanri', 'selfhost-blueprint-private', 'tora-collectors', 'saku-private'];

const FAKES = {
  sudo: `echo "sudo $*" >>"$FAKE/log"
if [ "$1" = -l ]; then
  if [ -f "$FAKE/sudo-allowed" ]; then echo "User claude may run the following commands on vm:"; else echo "User claude is not allowed to run sudo on vm."; fi
  exit 0
fi
[ "$1 $2 $3 $4 $5" = "-u claude -H /usr/bin/env -i" ] || { echo "sudo stub: unexpected: $*" >&2; exit 99; }
shift 5
e=()
while [[ "$1" == *=* ]]; do case "$1" in HOME=*) ;; *) e+=("$1") ;; esac; shift; done
case "$1" in /usr/bin/curl | /usr/bin/bwrap) c="$BIN/\${1##*/}" ;; *) c="$1" ;; esac
shift
a=" $* "
if [[ "$c" == /usr/bin/git && "$a" == *"/.nvm rev-parse HEAD "* ]]; then cat "$FAKE/nvm-head"; exit; fi
if [[ "$c" == /usr/bin/git && "$a" == *" push --dry-run "* ]]; then
  [ ! -f "$FAKE/push-ok" ] || exit 0
  if [ -f "$FAKE/push-odd" ]; then echo "ssh: Could not resolve hostname gh-x: Temporary failure in name resolution" >&2; exit 128; fi
  printf 'ERROR: The key you are authenticating with has been marked as read only.\\nfatal: Could not read from remote repository.\\n' >&2; exit 128
fi
exec /usr/bin/env -i "\${e[@]}" HOME="$FAKE/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$FAKE/gitconfig" FAKE="$FAKE" BIN="$BIN" "$c" "$@"`,
  id: `case "$*" in
  -u) echo 0 ;;
  claude) echo "uid=1001(claude) gid=1001(claude) groups=1001(claude)" ;;
  "-nG claude") cat "$FAKE/groups" 2>/dev/null || echo claude ;;
  *) exit 1 ;; esac`,
  systemctl: `echo "systemctl $*" >>"$FAKE/log"
case "$1" in is-active) grep -qx "$3" "$FAKE/active" 2>/dev/null ;; esac`,
  'systemd-tmpfiles': 'echo "systemd-tmpfiles $*" >>"$FAKE/log"',
  // Owners as chown left them ($FAKE/owners, newest last); a path chown never touched is root's.
  chown: 'echo "chown $*" >>"$FAKE/log"; [ "$1" = -R ] || echo "$2 \${1%%:*}" >>"$FAKE/owners"',
  stat: `if [ "$1 $2" = "-c %U %a" ]; then
  o="$(awk -v p="$3" '$1 == p { o = $2 } END { print o }' "$FAKE/owners" 2>/dev/null)"
  echo "\${o:-root} $(/usr/bin/stat -c %a "$3")"
else exec /usr/bin/stat "$@"; fi`,
  apparmor_parser: 'echo "apparmor_parser $*" >>"$FAKE/log"; [ -f "$FAKE/apparmor-useless" ] || : >"$FAKE/apparmor-loaded"',
  bwrap: '[ ! -f "$FAKE/userns-blocked" ] || [ -f "$FAKE/apparmor-loaded" ]',
  curl: 'echo "curl $*" >>"$FAKE/log"; while [ $# -gt 1 ]; do [ "$1" = -o ] && o="$2"; shift; done; cp "$FAKE/www/install.sh" "$o"',
};

let T, ROOT, FAKE, BIN, ALLOW, LIBD, REMOTES;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p), H = (p) => r(`home/claude/${p}`);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const log = () => read(f('log')).split('\n').filter(Boolean);
const owner = (p) => read(f('owners')).split('\n').filter((l) => l.startsWith(`${p} `)).map((l) => l.split(' ')[1]).at(-1) ?? 'root';
const tail = (out) => out.trimEnd().split('\n').at(-1);
const git = (cwd, ...args) => {
  const p = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: T0, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
};

// The remotes, made once: the three public repos (tora-v2 and saku with their private submodules, the
// blueprint ignoring /private/) and the four private ones, as GitHub holds them.
let T0;
function bare(slug, files, gitlinks = {}) {
  const work = join(T0, 'work', slug);
  fs.mkdirSync(work, { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  for (const [n, s] of Object.entries(files)) w(join(work, n), s);
  git(work, 'add', '.');
  for (const [p, sha] of Object.entries(gitlinks)) git(work, 'update-index', '--add', '--cacheinfo', `160000,${sha},${p}`);
  git(work, 'commit', '-q', '-m', 'init');
  git(T0, 'clone', '-q', '--bare', work, join(T0, 'remotes', `${slug}.git`));
  return git(work, 'rev-parse', 'HEAD');
}
const gm = (name, path, slug) => `[submodule "${name}"]\n\tpath = ${path}\n\turl = git@github.com:${slug}.git\n`;
before(() => {
  T0 = fs.mkdtempSync(join(tmpdir(), 'claude-vm-guest-remotes-'));
  const sub = {};
  for (const p of PRIV) sub[p] = bare(`sp1aca9fa/${p}`, { 'README.md': `${p}\n` });
  bare('sp1aca9fa/selfhost-blueprint', { 'README.md': 'bp\n', '.gitignore': '/private/\n' });
  bare('sp1aca9fa/tora-v2', { '.nvmrc': '24.22.1\n', '.gitmodules': gm('collectors', 'collectors', 'sp1aca9fa/tora-collectors') }, { collectors: sub['tora-collectors'] });
  bare('sp1aca9fa/saku', { '.nvmrc': '22\n', '.gitmodules': gm('plugins', 'private', 'sp1aca9fa/saku-private') }, { private: sub['saku-private'] });
  REMOTES = join(T0, 'remotes');
});
process.on('exit', () => { if (T0) fs.rmSync(T0, { recursive: true, force: true }); });

// The git config "as claude": https://github.com/ and each ssh name lead to the bare repos; a key not added
// on GitHub is an ssh name that leads nowhere.
function gitconfig(nokey = []) {
  const names = PRIV.map((p) => `\tinsteadOf = gh-${p}:\n`).filter((_, i) => !nokey.includes(PRIV[i])).join('');
  const none = nokey.map((p) => `\tinsteadOf = gh-${p}:\n`).join('');
  w(f('gitconfig'), `[protocol "file"]\n\tallow = always\n[url "file://${REMOTES}/"]\n\tinsteadOf = https://github.com/\n${names}` +
    (none ? `[url "file://${T}/no-such-remote/"]\n${none}` : ''));
}

// The host's restricted fetch key, as install.sh puts it in setup.env.
const FETCH = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFetchKeyOfTheHostForVmGitServeOnly0123456789ab';
function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-guest-'));
  [ROOT, FAKE, BIN, ALLOW] = ['root', 'fake', 'bin', 'allow'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), body);
  fs.mkdirSync(ALLOW);
  for (const c of ALLOWED) fs.symlinkSync(which(c), join(ALLOW, c));
  fs.mkdirSync(join(T, 'tmp'));
  fs.mkdirSync(f('home'), { recursive: true });
  w(r('.guest-test-root'));
  // The folder install.sh copies to /usr/local/lib/claude-vm, with setup.env.
  LIBD = join(T, 'lib', 'claude-vm');
  fs.cpSync(GUEST, LIBD, { recursive: true });
  w(join(LIBD, 'setup.env'), `SIGNIN_MODE=login\nRC_REPOS="selfhost-blueprint tora-v2 saku"\nRC_CAPACITY=2\nFETCH_PUBKEY="${FETCH}"\n`);
  // cloud-init's part: claude's home and code folder. The tools as a first run would leave them.
  fs.mkdirSync(H('code'), { recursive: true });
  exe(r(`${NODEDIR}/bin/node`), 'echo v24.22.1');
  exe(r(`${NODEDIR}/bin/corepack`), `case "$1" in
  install) mkdir -p "$COREPACK_HOME/v1/pnpm/12.10.1" && echo pnpm >"$COREPACK_HOME/v1/pnpm/12.10.1/pnpm.cjs" ;;
  enable) printf '#!/bin/sh\\n' >"$(dirname "$0")/pnpm" ;;
  *) exit 1 ;; esac`);
  exe(H('.local/bin/claude'), 'echo "2.1.335 (Claude Code)"');
  w(f('nvm-head'), `${NVM}\n`);
  w(f('www/install.sh'), `#!/bin/bash\nmkdir -p "${H('.local/bin')}" && printf '#!/bin/bash\\necho "2.1.336 (Claude Code)"\\n' >"${H('.local/bin/claude')}" && chmod 755 "${H('.local/bin/claude')}"\n`);
  gitconfig();
}
beforeEach(fresh);
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const ENV = (extra) => ({ PATH: `${BIN}:${ALLOW}`, GUEST_ROOT: ROOT, FAKE, BIN, TZ: 'UTC', LC_ALL: 'C', HOME: '/nonexistent', TMPDIR: join(T, 'tmp'), ...extra });
const STAMP = 'a'.repeat(64);
function run(script, args, env = {}) {
  const p = spawnSync(join(ALLOW, 'bash'), [join(LIBD, script), ...args], { encoding: 'utf8', env: ENV(env), timeout: 120000 });
  return { code: p.status, out: p.stdout + p.stderr };
}
const setup = (env) => run('guest-setup.sh', ['--stamp', STAMP], env);
const setupRepos = (env) => run('vm-setup-repos.sh', [], env);
const json = (p) => JSON.parse(read(p));
const managed = () => json(r('etc/claude-code/managed-settings.json'));
const phone = () => json(r('etc/claude-code/phone-settings.json'));
function snap() {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = join(d, n), s = fs.lstatSync(p), k = p.slice(ROOT.length);
      if (s.isSymbolicLink()) out[k] = `link ${fs.readlinkSync(p)}`;
      else if (s.isDirectory()) { out[k] = `dir ${s.mode & 0o7777}`; walk(p); }
      else out[k] = `file ${s.mode & 0o7777} ${read(p)}`;
    }
  };
  walk(ROOT);
  return out;
}
const KEYLINE = (repo, slug) => new RegExp(`^deploy key for ${repo}: ssh-ed25519 AAAA\\S+ {2}add at https://github\\.com/sp1aca9fa/${slug}/settings/keys/new$`, 'm');

// --- static files ---
test('the units: restart limits in [Unit], the phone settings, no token in Remote Control, the tmux token file', () => {
  for (const u of ['claude-rc@.service', 'claude-tmux@.service']) {
    const s = read(join(GUEST, u));
    const unit = s.split('[Service]')[0];
    assert.match(unit, /^StartLimitIntervalSec=1h$/m, u);
    assert.match(unit, /^StartLimitBurst=5$/m, u);
    assert.match(s, /^User=claude$/m);
    assert.match(s, /^RestartSec=60$/m);
    assert.match(s, /^WorkingDirectory=\/home\/claude\/code\/%i$/m);
    assert.match(s, /--settings \/etc\/claude-code\/phone-settings\.json/);
    assert.match(s, /^Environment=GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core\.hooksPath GIT_CONFIG_VALUE_0=\/etc\/claude-vm\/no-hooks GIT_CONFIG_KEY_1=core\.fsmonitor GIT_CONFIG_VALUE_1=false$/m);
    assert.match(s, /COREPACK_HOME=\/opt\/claude-vm\/corepack/);
  }
  const rc = read(join(GUEST, 'claude-rc@.service'));
  assert.match(rc, /^UnsetEnvironment=CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN$/m);
  assert.match(rc, /^ExecStart=\/home\/claude\/\.local\/bin\/claude remote-control --name %i --spawn worktree --capacity \$\{RC_CAPACITY\} /m);
  assert.match(rc, /^EnvironmentFile=\/etc\/claude-vm\/rc\.conf$/m);
  assert.doesNotMatch(rc, /token\.env/);
  const tm = read(join(GUEST, 'claude-tmux@.service'));
  assert.match(tm, /^EnvironmentFile=\/etc\/claude-vm\/token\.env$/m);
  assert.match(tm, /^ExecStart=\/usr\/bin\/tmux -S \/run\/claude-tmux\/%i\.sock new-session -d -s %i /m);
  assert.match(read(join(GUEST, 'claude-tmux.tmpfiles')), /^d \/run\/claude-tmux 0700 claude claude -$/m);
  // nothing in the guest enables a unit: only `claude-vm enable`, after verify
  for (const s of ['guest-setup.sh', 'vm-setup-repos.sh', 'guest-common.sh']) assert.doesNotMatch(read(join(GUEST, s)), /systemctl[^\n]*\benable\b/, s);
  // the hook copy is tora-v2's guard as committed
  assert.match(read(join(GUEST, 'hooks/tora-v2/no-turso.py')), /DATABASE_AUTH_TOKEN/);
});

test('the base settings: sandbox on and closed, managed-only rules, hooks and MCP; no Edit(**/.claude/**); denyWrite left to the generator', () => {
  const m = json(join(GUEST, 'managed-settings.json'));
  assert.equal(m.sandbox.enabled, true);
  assert.equal(m.sandbox.failIfUnavailable, true);
  assert.equal(m.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(m.sandbox.credentials.envVars, [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', mode: 'deny' }]);
  assert.equal(m.sandbox.network.allowManagedDomainsOnly, true);
  assert.equal(m.sandbox.network.strictAllowlist, true);
  assert.deepEqual(m.sandbox.network.allowedDomains, ['registry.npmjs.org', 'github.com', '*.github.com', '*.githubusercontent.com']);
  for (const p of ['~/.ssh', '~/.claude/.credentials.json', '~/.claude.json', '/etc/claude-vm/token.env']) assert.ok(m.sandbox.filesystem.denyRead.includes(p), p);
  assert.equal(m.sandbox.filesystem.denyWrite, undefined);
  assert.equal(m.permissions.disableBypassPermissionsMode, 'disable');
  assert.ok(!m.permissions.deny.some((x) => /^Edit\(\*\*\/\.claude\/\*\*\)$/.test(x)));
  assert.ok(m.permissions.deny.includes('Edit(~/code/**/.claude/hooks/**)'));
  for (const k of ['allowManagedPermissionRulesOnly', 'allowManagedHooksOnly', 'allowManagedMcpServersOnly']) assert.equal(m[k], true, k);
  assert.deepEqual(m.allowedMcpServers, []);
  assert.deepEqual(m.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/etc/claude-code/hooks/dispatch tora-v2 no-turso.py' }] }]);
  const p = json(join(GUEST, 'phone-settings.json'));
  assert.equal(p.permissions.defaultMode, 'acceptEdits');
  assert.equal(p.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.equal(p.permissions.deny, undefined);
});

// --- guest-setup.sh ---
test('guest-setup: tools, root files, home locked, public clones, keys printed, trust, settings with exact paths; a re-run changes nothing', () => {
  // claude's own .bashrc from cloud-init: kept, made root's
  w(H('.bashrc'), '# skel\n');
  w(f('owners'), `${H('.bashrc')} claude\n`);
  const a = setup();
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'guest-setup: OK');
  assert.match(a.out, /^guest-setup: Claude Code 2\.1\.335 \(Claude Code\), node v24\.22\.1, pnpm 12\.10\.1$/m);
  for (const [repo, slug] of PRIV.map((p) => [p, p])) assert.match(a.out, KEYLINE(repo, slug));
  assert.match(a.out, /^guest-setup: WARN: saku wants node 22 \(\.nvmrc\); the VM has 24\.22\.1$/m);
  assert.doesNotMatch(a.out, /WARN: tora-v2/);
  // root's files
  const cc = (p) => r(`etc/claude-code/${p}`);
  assert.equal(read(cc('hooks/dispatch')), read(join(GUEST, 'hook-dispatch.sh')));
  assert.equal(fs.statSync(cc('hooks/dispatch')).mode & 0o777, 0o755);
  assert.equal(read(cc('hooks/tora-v2/no-turso.py')), read(join(GUEST, 'hooks/tora-v2/no-turso.py')));
  assert.equal(read(cc('CLAUDE.md')), read(join(GUEST, 'managed-CLAUDE.md')));
  assert.match(read(cc('CLAUDE.md')), /qrun <command>/);
  assert.equal(read(r('etc/claude-vm/rc.conf')), 'RC_CAPACITY=2\n');
  assert.equal(read(r('etc/claude-vm/repos.conf')), read(join(GUEST, 'repos.conf')));
  for (const u of ['claude-rc@.service', 'claude-tmux@.service']) assert.equal(read(r(`etc/systemd/system/${u}`)), read(join(GUEST, u)));
  assert.equal(read(r('etc/tmpfiles.d/claude-tmux.conf')), read(join(GUEST, 'claude-tmux.tmpfiles')));
  assert.equal(fs.readlinkSync(r('usr/local/sbin/vm-setup-repos')), join(LIBD, 'vm-setup-repos.sh'));
  assert.equal(fs.readlinkSync(r('usr/local/sbin/vm-wall-check')), join(LIBD, 'vm-wall-check.sh'));
  assert.equal(fs.readlinkSync(r('usr/local/sbin/vm-git-serve')), join(LIBD, 'vm-git-serve.sh'));
  // the host's fetch key runs vm-git-serve and nothing else
  assert.equal(read(r('etc/ssh/authorized_keys/vmfetch')), `restrict,command="/usr/local/sbin/vm-git-serve" ${FETCH}\n`);
  assert.equal(fs.statSync(r('etc/ssh/authorized_keys/vmfetch')).mode & 0o777, 0o644);
  assert.equal(read(r('opt/claude-vm/node')), read(r(`${NODEDIR}/bin/node`)));
  assert.ok(fs.existsSync(r('opt/claude-vm/corepack/v1/pnpm/12.10.1/pnpm.cjs')) && !fs.existsSync(r('opt/claude-vm/corepack.new')));
  assert.ok(fs.existsSync(r(`${NODEDIR}/bin/pnpm`)));
  assert.ok(!fs.existsSync(r('etc/apparmor.d/bwrap')));
  const L = log();
  assert.ok(L.includes('systemctl daemon-reload'));
  assert.ok(L.includes('systemd-tmpfiles --create /etc/tmpfiles.d/claude-tmux.conf'));
  assert.ok(!L.some((l) => /systemctl (enable|start)/.test(l)));
  assert.ok(L.includes(`chown -R root:root ${r('opt/claude-vm/corepack.new')}`));
  // claude's home: rc and git files root's, ssh root's with the pinned GitHub key and one name per key
  for (const x of ['.bash_profile', '.bash_login', '.bash_logout', '.profile', '.bashrc', '.gitconfig']) {
    assert.equal(fs.statSync(H(x)).mode & 0o777, 0o644, x);
    assert.equal(owner(H(x)), 'root', x);
  }
  assert.ok(L.includes(`chown root:root ${H('.bashrc')}`));
  assert.equal(read(H('.bashrc')), '# skel\n');
  for (const x of ['.config', '.cache', '.npm', '.local/share/pnpm', '.local/bin', '.claude', '.claude.json', 'code/tora-v2/.git/hooks', 'code/tora-v2/.git/refs/heads/main']) assert.equal(owner(H(x)), 'claude', x);
  assert.match(read(H('.gitconfig')), /^\[user\]\n\tname = Claude \(VM\)\n\temail = claude-vm@example\.invalid$/m);
  for (const x of ['.ssh', '.config/git', '.ssh/config', '.ssh/known_hosts']) assert.equal(owner(H(x)), 'root', x);
  assert.equal(read(H('.ssh/known_hosts')), 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n');
  const sc = read(H('.ssh/config'));
  assert.match(sc, /^Host \*\n {2}StrictHostKeyChecking yes\n {2}UserKnownHostsFile \/home\/claude\/\.ssh\/known_hosts\n/m);
  assert.match(sc, /BatchMode yes/);
  for (const p of PRIV) {
    assert.match(sc, new RegExp(`^Host gh-${p}\\n {2}HostName github\\.com\\n {2}User git\\n {2}IdentityFile /home/claude/\\.ssh/deploy-${p}\\n {2}IdentitiesOnly yes\\n`, 'm'));
    assert.equal(fs.statSync(H(`.ssh/deploy-${p}`)).mode & 0o777, 0o600);
    assert.ok(L.includes(`chown claude:claude ${H(`.ssh/deploy-${p}`)}`));
  }
  assert.equal(fs.statSync(H('.claude')).mode & 0o777, 0o700);
  // public clones, every protected git path made; the private ones not yet
  for (const repo of ['selfhost-blueprint', 'tora-v2', 'saku']) {
    const g = H(`code/${repo}/.git`);
    assert.equal(read(`${g}/commondir`), '.\n');
    assert.ok(fs.existsSync(`${g}/packed-refs`) && fs.statSync(`${g}/hooks`).isDirectory());
    assert.match(read(`${g}/refs/heads/main`), /^[0-9a-f]{40}\n$/);
    for (const x of ['hooks', 'agents', 'commands', 'skills']) assert.ok(fs.statSync(H(`code/${repo}/.claude/${x}`)).isDirectory());
  }
  assert.ok(!fs.existsSync(H('code/kanri')) && !fs.existsSync(H('code/tora-v2/collectors/.git')));
  // submodule addresses: the ssh name of each private repo's key
  assert.match(read(H('code/tora-v2/.git/config')), /\[submodule "collectors"\]\n\t(active = true\n\t)?url = gh-tora-collectors:sp1aca9fa\/tora-collectors\.git/);
  assert.match(read(H('code/saku/.git/config')), /url = gh-saku-private:sp1aca9fa\/saku-private\.git/);
  // trust
  const tr = json(H('.claude.json'));
  for (const repo of ['selfhost-blueprint', 'tora-v2', 'saku']) assert.equal(tr.projects[`/home/claude/code/${repo}`].hasTrustDialogAccepted, true);
  assert.equal(fs.statSync(H('.claude.json')).mode & 0o777, 0o600);
  // the settings: exact paths only (the sandbox skips write globs on Linux), each also an Edit rule
  const m = managed(), dw = m.sandbox.filesystem.denyWrite;
  assert.ok(!dw.some((p) => p.includes('*')), dw.join(' '));
  for (const p of ['~/.ssh', '~/.bashrc', '~/.profile', '~/.gitconfig', '~/.config/git', '~/.local/bin', '~/.nvm', '~/.claude', '~/.claude.json',
    '~/code/tora-v2/.git/hooks', '~/code/tora-v2/.git/config', '~/code/tora-v2/.git/HEAD', '~/code/tora-v2/.git/refs/heads/main', '~/code/tora-v2/.git/packed-refs',
    '~/code/tora-v2/.git/commondir', '~/code/saku/.claude/hooks', '~/code/selfhost-blueprint/.claude/commands']) {
    assert.ok(dw.includes(p), p);
    assert.ok(m.permissions.deny.includes(`Edit(${p})`), p);
  }
  for (const x of ['Edit(~/.ssh/**)', 'Edit(~/code/tora-v2/.git/hooks/**)', 'Read(~/.ssh)', 'Read(~/.ssh/**)', 'Read(//etc/claude-vm/token.env)', 'Read(~/code/**/.env)']) assert.ok(m.permissions.deny.includes(x), x);
  assert.ok(!m.permissions.deny.includes('Edit(~/.bashrc/**)'));
  assert.ok(!dw.some((p) => /kanri|collectors|saku\/private|blueprint\/private/.test(p)));
  assert.equal(m.allowManagedHooksOnly, true);
  // the phone file: the managed sandbox whole, plus the phone keys; no rules or hooks of its own
  const p = phone();
  const { autoAllowBashIfSandboxed, ...rest } = p.sandbox;
  assert.equal(autoAllowBashIfSandboxed, true);
  const want = structuredClone(m.sandbox);
  want.filesystem.allowRead = ['~/.nvm', '~/.gitconfig', '~/.config/git'];
  assert.deepEqual(rest, want);
  assert.deepEqual(p.permissions, { defaultMode: 'acceptEdits', blockReadsOutsideWorkingDirectories: true, disableBypassPermissionsMode: 'disable' });
  assert.equal(p.hooks, undefined);
  assert.equal(p.autoCompactEnabled, true);
  assert.equal(read(r('var/lib/claude-vm/setup.sha')), `${STAMP}\n`);
  // a re-run: the same keys printed, nothing changed
  fs.rmSync(f('log'));
  const s1 = snap();
  const b = setup();
  assert.equal(b.code, 0, b.out);
  assert.equal(tail(b.out), 'guest-setup: nothing to change');
  assert.match(b.out, KEYLINE('kanri', 'kanri'));
  assert.deepEqual(snap(), s1);
  assert.ok(!log().some((l) => /^(chown|systemctl|systemd-tmpfiles|apparmor_parser)/.test(l)), log().join('\n'));
});

test('guest-setup: a missing Claude Code is installed from its downloaded installer; bwrap blocked gets the AppArmor profile', () => {
  fs.rmSync(H('.local/bin/claude'));
  w(f('userns-blocked'));
  const a = setup();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /Claude Code 2\.1\.336/);
  assert.ok(log().includes(`curl -fsSL --proto =https -o ${H('.claude-install.sh')} https://claude.ai/install.sh`), log().join('\n'));
  assert.ok(!fs.existsSync(H('.claude-install.sh')));
  assert.match(a.out, /added the AppArmor profile for bwrap/);
  assert.equal(read(r('etc/apparmor.d/bwrap')), read(join(GUEST, 'apparmor-bwrap')));
  assert.ok(log().includes(`apparmor_parser -r ${r('etc/apparmor.d/bwrap')}`));
});

test('guest-setup refuses, writing no stamp: sudo for claude, another group, a credential file, a bad setup.env, wrong nvm, bwrap still blocked, a link, an unlisted submodule, a planted commondir', () => {
  const cases = [
    [() => w(f('sudo-allowed')), /FAIL: sudo -l -U claude does not say 'not allowed'/],
    [() => w(f('groups'), 'claude sudo\n'), /FAIL: claude is in groups 'claude sudo', not only claude/],
    [() => w(H('.git-credentials'), 'x'), /FAIL: \/home\/claude\/\.git-credentials exists/],
    [() => w(join(LIBD, 'setup.env'), 'SIGNIN_MODE=both\nRC_REPOS=x\nRC_CAPACITY=2\n'), /FAIL: setup\.env: SIGNIN_MODE 'both' is not login or token/],
    [() => w(join(LIBD, 'setup.env'), 'SIGNIN_MODE=login\nRC_REPOS="tora-v2"\nRC_CAPACITY=2\nEVIL=1\n'), /FAIL: setup\.env: unknown key 'EVIL'/],
    [() => w(join(LIBD, 'setup.env'), `SIGNIN_MODE=login\nRC_REPOS="collectors"\nRC_CAPACITY=2\nFETCH_PUBKEY="${FETCH}"\n`), /FAIL: RC_REPOS names 'collectors', which repos\.conf does not list/],
    [() => w(join(LIBD, 'setup.env'), 'SIGNIN_MODE=login\nRC_REPOS="saku"\nRC_CAPACITY=2\n'), /FAIL: setup\.env: FETCH_PUBKEY is not an ssh-ed25519 key/],
    [() => w(join(LIBD, 'setup.env'), `SIGNIN_MODE=login\nRC_REPOS="saku"\nRC_CAPACITY=2\nFETCH_PUBKEY="${FETCH}" command="sh"\n`), /FAIL: setup\.env: FETCH_PUBKEY is not an ssh-ed25519 key/],
    [() => w(f('nvm-head'), `${'b'.repeat(40)}\n`), /FAIL: \/home\/claude\/\.nvm is at 'b{40}', not nvm v0\.41\.0/],
    [() => { w(f('userns-blocked')); w(f('apparmor-useless')); }, /FAIL: bwrap still cannot make a user namespace as claude/],
    [() => { fs.mkdirSync(H(''), { recursive: true }); fs.symlinkSync('/etc/passwd', H('.bashrc')); }, /FAIL: \/home\/claude\/\.bashrc is a link/],
    [() => w(H('.config/git/config'), '[core]\n\tsshCommand = evil\n'), /FAIL: \/home\/claude\/\.config\/git\/config is not root's/],
    [() => w(join(LIBD, 'repos.conf'), read(join(GUEST, 'repos.conf')).replace(/^sp1aca9fa\/saku-private .*\n/m, '')), /FAIL: saku has a submodule at 'private' that repos\.conf does not list/],
    [() => w(join(LIBD, 'repos.conf'), read(join(GUEST, 'repos.conf')).replace('tora-v2 collectors', 'tora-v2 other')), /FAIL: tora-v2 neither has a submodule at other nor ignores it/],
    [() => w(join(LIBD, 'repos.conf'), read(join(GUEST, 'repos.conf')).replace('saku-private private saku private', 'kanri private saku private')), /FAIL: \S+repos\.conf line \d+: kanri is listed twice/],
  ];
  for (const [arrange, re] of cases) {
    fresh();
    arrange();
    const a = setup();
    assert.equal(a.code, 1, `${re}\n${a.out}`);
    assert.match(a.out, re);
    assert.ok(!fs.existsSync(r('var/lib/claude-vm/setup.sha')), `${re}: stamp written`);
  }
  // a commondir pointing elsewhere (a session planted it): refused on the next run
  fresh();
  assert.equal(setup().code, 0);
  w(H('code/tora-v2/.git/commondir'), '../../../evil\n');
  fs.rmSync(r('var/lib/claude-vm/setup.sha'));
  const b = setup();
  assert.equal(b.code, 1);
  assert.match(b.out, /FAIL: \S+tora-v2\/\.git\/commondir names '\.\.\/\.\.\/\.\.\/evil', not the folder itself: someone planted it/);
  assert.ok(!fs.existsSync(r('var/lib/claude-vm/setup.sha')));
});

test('guest-setup: trust is written while the repo units are stopped, then they start again; other keys are kept', () => {
  w(H('.claude.json'), JSON.stringify({ numStartups: 4, projects: { '/home/claude/code/saku': { allowedTools: [], hasTrustDialogAccepted: false } } }));
  w(f('active'), 'claude-rc@tora-v2\n');
  const a = setup();
  assert.equal(a.code, 0, a.out);
  const L = log();
  const stop = L.indexOf('systemctl stop claude-rc@tora-v2'), start = L.indexOf('systemctl start claude-rc@tora-v2');
  assert.ok(stop >= 0 && start > stop, L.join('\n'));
  const j = json(H('.claude.json'));
  assert.equal(j.numStartups, 4);
  assert.deepEqual(j.projects['/home/claude/code/saku'], { allowedTools: [], hasTrustDialogAccepted: true });
  // bad JSON there: setup stops and the file stays as it was
  fresh();
  w(H('.claude.json'), '{"projects": ');
  const b = setup();
  assert.equal(b.code, 1);
  assert.match(b.out, /FAIL: \/home\/claude\/\.claude\.json cannot be read for trust/);
  assert.equal(read(H('.claude.json')), '{"projects": ');
});

// --- vm-setup-repos.sh ---
test('vm-setup-repos: the private repos cloned with their keys, push refused on each, settings with their paths; a re-run changes nothing', () => {
  assert.equal(setup().code, 0);
  const a = setupRepos();
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'repos: 3 public, 4 private cloned; push denied on all private (good)');
  assert.ok(fs.existsSync(H('code/kanri/.git')) && fs.existsSync(H('code/selfhost-blueprint/private/.git/HEAD')));
  assert.match(read(H('code/tora-v2/collectors/.git')), /^gitdir: /);
  assert.ok(fs.statSync(H('code/tora-v2/.git/modules/collectors')).isDirectory());
  assert.equal(read(H('code/saku/private/README.md')), 'saku-private\n');
  assert.equal(read(H('code/kanri/.git/commondir')), '.\n');
  assert.equal(read(H('code/tora-v2/.git/modules/collectors/commondir')), '.\n');
  assert.equal(log().filter((l) => / push --dry-run /.test(l)).length, 4);
  const dw = managed().sandbox.filesystem.denyWrite;
  for (const p of ['~/code/kanri/.git/hooks', '~/code/kanri/.git/refs/heads/main', '~/code/kanri/.claude/hooks', '~/code/selfhost-blueprint/private/.git/config',
    '~/code/tora-v2/.git/modules/collectors/hooks', '~/code/tora-v2/.git/modules/collectors/config', '~/code/tora-v2/.git/modules/collectors/commondir',
    '~/code/tora-v2/collectors/.git', '~/code/saku/.git/modules/plugins/HEAD', '~/code/saku/private/.git']) assert.ok(dw.includes(p), p);
  assert.ok(phone().sandbox.filesystem.denyWrite.includes('~/code/kanri/.git/hooks'));
  fs.rmSync(f('log'));
  const s1 = snap();
  const b = setupRepos();
  assert.equal(tail(b.out), 'repos: 3 public, 4 private cloned; push denied on all private (good)');
  assert.deepEqual(snap(), s1);
});

test('vm-setup-repos: a key not added names it again and fails, the others clone; a push accepted or an unclear failure is no pass', () => {
  assert.equal(setup().code, 0);
  gitconfig(['kanri', 'tora-collectors']);
  const a = setupRepos();
  assert.equal(a.code, 1);
  assert.match(a.out, /^kanri: not cloned \(.+\)\n {2}deploy key for kanri: ssh-ed25519 AAAA\S+ {2}add at https:\/\/github\.com\/sp1aca9fa\/kanri\/settings\/keys\/new$/m);
  assert.match(a.out, /deploy key for tora-collectors: /);
  assert.match(a.out, /vm-setup-repos: FAIL: 2 private repos not cloned \(add each key above, read-only, then run again\)\n$/);
  assert.ok(fs.existsSync(H('code/saku/private/.git')) && !fs.existsSync(H('code/kanri/.git')));
  gitconfig();
  const b = setupRepos();
  assert.equal(tail(b.out), 'repos: 3 public, 4 private cloned; push denied on all private (good)', b.out);
  w(f('push-ok'));
  const c = setupRepos();
  assert.equal(c.code, 1);
  assert.match(c.out, /FAIL: a push from kanri was accepted: its deploy key has write access/);
  fs.rmSync(f('push-ok'));
  w(f('push-odd'));
  const d = setupRepos();
  assert.equal(d.code, 1);
  assert.match(d.out, /FAIL: the push check of kanri failed without a refusal, so nothing is proven: ssh: Could not resolve hostname/);
  // before guest-setup: refused
  fresh();
  const e = setupRepos();
  assert.equal(e.code, 1);
  assert.match(e.out, /FAIL: cannot read \S+repos\.conf/);
});

// --- the settings generator ---
test('vm-settings.py: a missing required path, a link, a phone key that changes a managed value or a preset denyWrite gives no settings', () => {
  assert.equal(setup().code, 0);
  const gen = (base, add) => spawnSync('python3', ['-I', join(GUEST, 'vm-settings.py'), base, add, H(''), r('etc/claude-vm/repos.conf'), join(T, 'm.json'), join(T, 'p.json')], { encoding: 'utf8' });
  const B = join(GUEST, 'managed-settings.json'), P = join(GUEST, 'phone-settings.json');
  assert.equal(gen(B, P).status, 0);
  fs.rmSync(join(T, 'm.json'));
  fs.rmSync(H('code/saku/.git/packed-refs'));
  let p = gen(B, P);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /saku\/\.git\/packed-refs is missing/);
  assert.ok(!fs.existsSync(join(T, 'm.json')));
  w(H('code/saku/.git/packed-refs'));
  fs.renameSync(H('.profile'), join(T, 'profile'));
  fs.symlinkSync(join(T, 'profile'), H('.profile'));
  p = gen(B, P);
  assert.match(p.stderr, /\.profile is a link/);
  fs.rmSync(H('.profile'));
  fs.renameSync(join(T, 'profile'), H('.profile'));
  w(join(T, 'add.json'), JSON.stringify({ sandbox: { allowUnsandboxedCommands: true } }));
  p = gen(B, join(T, 'add.json'));
  assert.equal(p.status, 1);
  assert.match(p.stderr, /the phone file would change sandbox\.allowUnsandboxedCommands from False to True/);
  const base = json(B);
  base.sandbox.filesystem.denyWrite = ['~/x'];
  w(join(T, 'base.json'), JSON.stringify(base));
  p = gen(join(T, 'base.json'), P);
  assert.match(p.stderr, /already lists denyWrite paths/);
  fs.rmSync(H('code/tora-v2'), { recursive: true });
  p = gen(B, P);
  assert.match(p.stderr, /~\/code\/tora-v2 is not cloned/);
});

// --- the trust edit ---
test('vm-trust.py: keeps every key, exits 3 when a change is needed, refuses bad JSON, a link or a foreign folder without writing', () => {
  const tr = (...a) => spawnSync('python3', ['-I', join(GUEST, 'vm-trust.py'), ...a], { encoding: 'utf8' });
  const file = join(T, 'c.json'), d = '/home/claude/code/tora-v2';
  assert.equal(tr('--check', file, d).status, 3);
  let p = tr(file, d);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, `trusted ${d}\n`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(tr('--check', file, d).status, 0);
  w(file, JSON.stringify({ a: 1, projects: { [d]: { x: [1] } } }));
  fs.chmodSync(file, 0o640);
  assert.equal(tr(file, d).status, 0);
  assert.deepEqual(json(file), { a: 1, projects: { [d]: { x: [1], hasTrustDialogAccepted: true } } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.equal(tr(file, d).stdout, '');
  for (const bad of ['{"projects": ', '[1]', '{"projects": []}', `{"projects": {"${d}": 1}}`]) {
    w(file, bad);
    p = tr(file, d);
    assert.equal(p.status, 1, bad);
    assert.match(p.stderr, /nothing written/);
    assert.equal(read(file), bad);
    assert.equal(tr('--check', file, d).status, 1, bad);
  }
  fs.rmSync(file);
  fs.symlinkSync(join(T, 'elsewhere.json'), file);
  assert.match(tr(file, d).stderr, /is a link/);
  assert.ok(!fs.existsSync(join(T, 'elsewhere.json')));
  for (const dir of ['/home/claude/code', '/home/claude/code/../x', '/etc', 'code/x', '/home/claude/code/a/b']) assert.equal(tr(join(T, 'n.json'), dir).status, 1, dir);
  assert.ok(!fs.existsSync(join(T, 'n.json')));
});

// --- the hook dispatcher ---
test('dispatch: a repo hook runs only in that repo and its worktrees; a missing copy, an unknown kind or a bad argument blocks', () => {
  w(r('etc/claude-code/hooks/tora-v2/no-turso.py'), read(join(GUEST, 'hooks/tora-v2/no-turso.py')));
  w(r('etc/claude-code/hooks/tora-v2/x.sh'), 'exit 0\n');
  const turso = JSON.stringify({ tool_input: { command: 'turso db shell tora' } });
  const ls = JSON.stringify({ tool_input: { command: 'ls' } });
  const d = (args, dir, input) => spawnSync(join(ALLOW, 'bash'), [join(GUEST, 'hook-dispatch.sh'), ...args], { encoding: 'utf8', input, env: { PATH: '/usr/bin:/bin', GUEST_ROOT: ROOT, ...(dir ? { CLAUDE_PROJECT_DIR: dir } : {}) } });
  const A = ['tora-v2', 'no-turso.py'];
  assert.equal(d(A, '/home/claude/code/tora-v2', turso).status, 2);
  assert.match(d(A, '/home/claude/code/tora-v2', turso).stderr, /Blocked by the Tora hook/);
  assert.equal(d(A, '/home/claude/code/tora-v2/.claude/worktrees/w1', turso).status, 2);
  assert.equal(d(A, '/home/claude/code/tora-v2', ls).status, 0);
  for (const dir of ['/home/claude/code/saku', '/home/claude/code/tora-v2-other', '', null]) assert.equal(d(A, dir, turso).status, 0, String(dir));
  assert.equal(d(['tora-v2', 'gone.py'], '/home/claude/code/tora-v2', ls).status, 2);
  assert.equal(d(['tora-v2', 'x.sh'], '/home/claude/code/tora-v2', ls).status, 2);
  for (const args of [['tora-v2'], ['..', 'no-turso.py'], ['tora-v2', '../tora-v2/no-turso.py'], ['tora-v2', 'a..py'], ['tora-v2', 'no-turso.py', 'x']]) {
    assert.equal(d(args, '/home/claude/code/tora-v2', ls).status, 2, args.join(' '));
  }
  // GUEST_ROOT without its marker: refused
  fs.rmSync(r('.guest-test-root'));
  assert.equal(d(A, '/home/claude/code/tora-v2', ls).status, 2);
});
