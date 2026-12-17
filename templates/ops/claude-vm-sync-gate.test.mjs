// Tests for the trust gate in templates/ops/claude-vm/claude-vm-git.sh (W111 plan, "The gate"; chunk 1): the
// four lists (push for box-push, each and tip for the sync, outside-run in both sync lists), every commit
// checked with the merge rule, the tip against GitHub's main, and git errors that stop the gate (exit 2),
// never pass it. Real git on temp repos; the repo plants hooks, fsmonitor, filters and textconv that would
// write to $T/pwned if anything ran them. box-push's own use of the gate: claude-vm-push.test.mjs.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const DOCS = join(OPS, '../../docs');

let T, A;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const pwned = () => read(join(T, 'pwned'));
const GENV = () => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' });
function g(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main', '-C', dir, ...args],
    { encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
// commit <msg> <{path: text | null (removed) | {link} | {gitlink}}> on the current branch of A: its sha.
function commit(msg, files) {
  for (const [p, v] of Object.entries(files)) {
    if (v === null) g(A, 'rm', '-q', '--', p);
    else if (typeof v === 'string') { w(join(A, p), v); g(A, 'add', '--', p); }
    else if (v.link) { fs.mkdirSync(dirname(join(A, p)), { recursive: true }); fs.symlinkSync(v.link, join(A, p)); g(A, 'add', '--', p); }
    else g(A, 'update-index', '--add', '--cacheinfo', `160000,${v.gitlink},${p}`);
  }
  g(A, 'commit', '-q', '-m', msg);
  return g(A, 'rev-parse', 'HEAD');
}
const branch = (name, from) => g(A, 'checkout', '-q', '-B', name, from);

// The gate as the box runs it: claude-vm-common.sh and claude-vm-git.sh sourced, mg = hgit in the repo.
// gate <args>: runs `<function> <args>` there; {code, out, err}.
function gate(args, env = {}, lib = VM) {
  const drv = `set -euo pipefail
R="" STATE=/nonexistent RUN=/nonexistent SRC="${lib}"
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
H="$HOME" M="$1"
shift
mg() { hgit "" -C "$M" "$@"; }
"$@"`;
  const p = spawnSync('bash', ['-c', drv, 'gate', A, ...args], { encoding: 'utf8', env: { ...GENV(), TMPDIR: join(T, 'tmp'), ...env } });
  return { code: p.status, out: p.stdout.trim(), err: p.stderr };
}
const why = (list, repo, path) => gate(['gate_why', list, repo, path]).out;

function plant() {
  const evil = (label) => { const p = join(T, 'evil', label); w(p, `#!/bin/bash\necho ${label} >>"${join(T, 'pwned')}"\n`); fs.chmodSync(p, 0o755); return p; };
  for (const h of ['reference-transaction', 'post-checkout', 'pre-auto-gc']) { fs.copyFileSync(evil(h), join(A, '.git/hooks', h)); fs.chmodSync(join(A, '.git/hooks', h), 0o755); }
  fs.appendFileSync(join(A, '.git/config'), `[core]\n\tfsmonitor = ${evil('fsmonitor')}\n\thooksPath = ${join(T, 'evil')}\n` +
    `\tattributesFile = ${join(T, 'evil-attributes')}\n[filter "evil"]\n\tclean = ${evil('filter')}\n\tsmudge = ${evil('filter')}\n` +
    `[diff "evil"]\n\ttextconv = ${evil('textconv')}\n\tcommand = ${evil('diffcommand')}\n`);
  w(join(A, '.git/info/attributes'), '* filter=evil diff=evil\n');
  w(join(T, 'evil-attributes'), '* filter=evil diff=evil\n');
}

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-gate-'));
  fs.mkdirSync(join(T, 'tmp'));
  A = join(T, 'app');
  fs.mkdirSync(A);
  g(A, 'init', '-q');
  commit('c1', { 'README.md': 'app\n', '.claude/settings.json': '{"v":1}\n', 'src/a.txt': 'a\n', 'CLAUDE.md': 'rules v1\n' });
  commit('c2', { '.claude/settings.json': '{"v":2}\n', '.claude/skills/s/SKILL.md': 'skill v2\n' });
});
afterEach(() => { fs.rmSync(T, { recursive: true, force: true }); T = undefined; });

test('lists: each path on its list in any case and as p or p/, at any depth where the list says so; near misses not', () => {
  const on = {
    push: ['.github', '.github/workflows/ci.yml', 'claude', 'claude/commands/build.md', 'tools', 'Tools/new.mjs', 'templates/ops',
      'templates/ops/y.sh', 'ops', 'ops/z.sh', 'docs/agents.md', 'src/.claude/agents/a.md', '.vscode', 'x/.husky/pre-commit',
      'CLAUDE.md', 'pkg/CLAUDE.local.md', '.mcp.json', '.gitattributes', 'sub/.envrc', 'app/settings.local.json', 'apps/web/package.json'],
    each: ['.claude', '.claude/settings.json', 'a/.claude/skills/x/SKILL.md', '.vscode', '.vscode/tasks.json', '.idea/x.xml',
      'x/.devcontainer/devcontainer.json', '.mcp.json', 'sub/.MCP.json', 'CLAUDE.md', 'pkg/CLAUDE.local.md', '.gitattributes',
      'src/.gitattributes', '.gitmodules', '.envrc', 'web/.envrc', 'ops/copy-backups.sh', 'OPS/Copy-Backups.sh'],
    tip: ['.claude', '.claude/agents/a.md', 'x/.claude/skills/s/SKILL.md', '.claude/commands/c.md', '.vscode/tasks.json',
      '.devcontainer', 'a/.devcontainer/x.json', '.mcp.json', 'deep/.mcp.json', '.envrc', '.gitattributes', 'x/.gitattributes', '.gitmodules',
      'ops/copy-backups.sh'],
  };
  const off = {
    push: ['tools2/x.mjs', 'src/ops.txt', 'docs/x.md', 'templates/opsx/y.sh', 'src/a.txt', 'claude.mdx'],
    each: ['.github/workflows/x.yml', 'tools/x.mjs', 'claude/commands/b.md', 'ops/other.sh', 'package.json', 'src/a.txt',
      'claude.mdx', 'x.claude', '.claudex/y', 'ops/copy-backups.sh.bak', 'ops/scrub-analysis.sql'],
    tip: ['CLAUDE.md', 'pkg/CLAUDE.local.md', '.idea/x.xml', 'src/a.txt', '.github/x.yml', 'tools/x.mjs'],
  };
  for (const [list, paths] of Object.entries(on)) for (const p of paths) assert.notEqual(why(list, 'app', p), '', `${list} ${p}`);
  for (const [list, paths] of Object.entries(off)) for (const p of paths) assert.equal(why(list, 'app', p), '', `${list} ${p}`);
  // outside-run, per repo (compare 1): the blueprint's tools/ and claude/, tora's scrub file
  for (const list of ['each', 'tip']) {
    for (const p of ['tools', 'tools/land-all.sh', 'claude', 'claude/agents/x.md', 'ops/copy-backups.sh'])
      assert.equal(why(list, 'selfhost-blueprint', p), 'run outside the sandbox', `${list} blueprint ${p}`);
    assert.equal(why(list, 'selfhost-blueprint', 'tools2/x'), '');
    assert.equal(why(list, 'tora-v2', 'ops/scrub-analysis.sql'), 'run outside the sandbox');
    assert.equal(why(list, 'saku', 'ops/scrub-analysis.sql'), '');
    assert.equal(why(list, 'saku', 'tools/x.sh'), '');
  }
  assert.equal(why('each', 'app', '.claude'), 'a trust folder (.claude)');
  assert.equal(why('push', 'app', 'Package.JSON'), 'a dependency file');
  assert.match(why('nolist', 'app', 'src/a.txt'), /unknown list/);
});

test('outside-run holds every in-repo path the blueprint wiring write-protects for the owner\'s own runs', () => {
  // docs/sandbox.md's wire-user-settings block adds a repo path to denyWrite as `fs.existsSync('<x>')` ... denyWrite,
  // its Edit deny ending in /** for a folder only (W158: on a file, /** would leave the Edit tool free)
  const md = read(join(DOCS, 'sandbox.md'));
  const at = md.indexOf('\n```js wire-user-settings\n');
  const block = md.slice(at, md.indexOf('\n```\n', at + 10));
  const wired = [...block.matchAll(/if \(fs\.existsSync\('([^']+)'\)\) \{[^\n]*\n([^\n]*denyWrite[^\n]*)/g)];
  for (const x of ['tools', 'templates/ops/run-log.sh', 'templates/ops/claude-vm/pc']) assert.ok(wired.some((m) => m[1] === x), `${x} not wired`);
  assert.equal(block.split('\n').filter((l) => l.includes('denyWrite')).length, wired.length, 'a denyWrite line of another shape');
  const deny = JSON.parse(read(join(DOCS, 'user-settings-sandbox.json'))).permissions.deny; // W158's home denies, pinned here
  for (const x of ['Edit(~/.local/bin/**)', 'Edit(~/.zshenv)', 'Edit(~/code/*/*/.claude/settings*.json)', 'Edit(~/code/*/*/.claude/hooks/**)']) assert.ok(deny.includes(x), `${x} not denied`);
  for (const [, x, line] of wired) { // a wired path that moved fails here until its wiring moves with it
    assert.match(line, fs.statSync(join(DOCS, '..', x)).isDirectory() ? /'Edit\(\/' \+ t \+ '\/\*\*\)'/ : /'Edit\(\/' \+ t \+ '\)'/, x);
    assert.equal(why('each', 'selfhost-blueprint', x), 'run outside the sandbox', x);
    assert.equal(why('tip', 'selfhost-blueprint', x), 'run outside the sandbox', x);
  }
  for (const list of ['each', 'tip']) { // held for the blueprint only, the folder's files too, near names not
    assert.equal(why(list, 'selfhost-blueprint', 'templates/ops/claude-vm/pc/pc-box-sync.sh'), 'run outside the sandbox', list);
    for (const [r, p] of [['saku', 'templates/ops/run-log.sh'], ...['run-log.sh.bak', 'other.sh', 'claude-vm/pcx/a'].map((x) => ['selfhost-blueprint', `templates/ops/${x}`])])
      assert.equal(why(list, r, p), '', `${list} ${r} ${p}`);
  }
  // the installer adds no repo path to denyWrite (only its area and --env files outside the repos)
  const inst = read(join(OPS, '../../tools/run-pushed-install.sh'));
  assert.deepEqual([...inst.matchAll(/'add\\tdenyWrite\\t%s\\n' (.+)$/gm)].map((m) => m[1]).sort(), ['"$(sandbox_path "$e")"', '"$a"']);
});

test('gate_vm: a clean branch passes with nothing printed; a CLAUDE.md that main changed since is not a rollback', () => {
  branch('vm/ok', 'main');
  commit('ok', { 'src/b.txt': 'b\n' });
  branch('main', 'main');
  const main2 = commit('c3', { 'CLAUDE.md': 'rules v3\n' });
  plant();
  const r = gate(['gate_vm', 'app', 'vm/ok', main2]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, '');
  assert.equal(pwned(), '');
});

test('gate_vm holds each kind of change on every commit: trust file, symlink, gitlink, control character, added then removed', () => {
  const c2 = g(A, 'rev-parse', 'main');
  const cases = [
    ['.claude/settings.json', { '.claude/settings.json': '{"v":"weak"}\n' }, '.claude/settings.json: a trust folder (.claude)'],
    ['a symlink', { 'src/link': { link: '../../.ssh' } }, 'src/link: a symbolic link'],
    ['a gitlink', { 'vendor/sub': { gitlink: c2 } }, 'vendor/sub: a submodule (gitlink)'],
    ['a control character', { 'src/a\x1b[2Jb': 'x\n' }, 'src/a?[2Jb: a name with a control character'],
    ['CLAUDE.md', { 'pkg/CLAUDE.md': 'do this\n' }, 'pkg/CLAUDE.md: a trust file'],
  ];
  const made = cases.map(([what, files], i) => {
    branch(`vm/t${i}`, 'main');
    commit('fine', { 'src/ok.txt': `${what}\n` });
    return commit(what, files);
  });
  g(A, 'checkout', '-q', '-f', 'main');
  // added in one commit, removed in the next: the tip is main's, the commit is still held
  branch('vm/undo', 'main');
  const add = commit('add', { '.claude/hooks/x.sh': 'x\n' });
  const rm = commit('remove', { '.claude/hooks/x.sh': null });
  plant();
  cases.forEach(([what, , shown], i) => {
    const r = gate(['gate_vm', 'app', `vm/t${i}`, 'main']);
    assert.equal(r.code, 1, `${what}: ${r.out}${r.err}`);
    assert.ok(r.out.split('\n').includes(`${made[i].slice(0, 12)}: ${shown}`), `${what}: ${r.out}`);
    assert.doesNotMatch(r.out, /\x1b|src\/ok\.txt/);
  });
  const u = gate(['gate_vm', 'app', 'vm/undo', 'main']);
  assert.equal(u.code, 1);
  assert.equal(u.out, [add, rm].map((c) => `${c.slice(0, 12)}: .claude/hooks/x.sh: a trust folder (.claude)`).join('\n'));
  assert.equal(pwned(), '');
});

test('gate_vm rollback: a branch on an older main differs from main\'s skill (F3) or hook; a symlink main removed counts too', () => {
  const c1 = g(A, 'rev-parse', 'main~1');
  branch('vm/old', c1);
  commit('work', { 'src/b.txt': 'b\n' });
  // main since: a skill file (all of .claude is on the tip list), a hook added, a symlink removed
  branch('vm/link', 'main');
  commit('link', { 'src/l': { link: 'a.txt' } });
  branch('main', 'main');
  commit('c3', { '.claude/hooks/guard.sh': 'guard\n' });
  const r = gate(['gate_vm', 'app', 'vm/old', 'main']);
  assert.equal(r.code, 1, r.out + r.err);
  const lines = r.out.split('\n').sort();
  assert.deepEqual(lines, ['differs from main: .claude/hooks/guard.sh: a trust folder (.claude)',
    'differs from main: .claude/settings.json: a trust folder (.claude)', 'differs from main: .claude/skills/s/SKILL.md: a trust folder (.claude)']);
  // the old commits themselves are main's history: not flagged as commits
  assert.doesNotMatch(r.out, /^[0-9a-f]{12}: /m);
  // a symlink added on a branch is flagged on its commit and against main
  const l = gate(['gate_vm', 'app', 'vm/link', 'main']);
  assert.match(l.out, /^differs from main: src\/l: a symbolic link$/m);
  assert.match(l.out, /^[0-9a-f]{12}: src\/l: a symbolic link$/m);
});

test('gate_vm merge rule: a path taken from one parent is checked there; changed from both parents it is the merge\'s own', () => {
  branch('side', 'main');
  const s = commit('side', { 'src/side.txt': 's\n' });
  branch('vm/m', 'main');
  commit('mine', { 'src/mine.txt': 'm\n' });
  g(A, '-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', 'side');
  const ok = gate(['gate_vm', 'app', 'vm/m', 'main']);
  assert.equal(ok.code, 0, ok.out);
  // a merge whose tree changes .claude/settings.json from both parents
  w(join(A, '.claude/settings.json'), '{"v":"merge"}\n');
  g(A, 'add', '.claude/settings.json');
  const m2 = g(A, 'commit-tree', g(A, 'write-tree'), '-p', 'main', '-p', s, '-m', 'merge');
  g(A, 'update-ref', 'refs/heads/vm/m2', m2);
  g(A, 'checkout', '-q', '-f', 'main');
  const r = gate(['gate_vm', 'app', 'vm/m2', 'main']);
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`^${m2.slice(0, 12)}: \\.claude/settings\\.json: a trust folder \\(\\.claude\\)$`, 'm'));
});

test('gate_vm fix 2: a merge that keeps an older CLAUDE.md than main\'s is held on the whole change from the fork', () => {
  const main0 = g(A, 'rev-parse', 'main');
  branch('vm/s', 'main');
  commit('mine', { 'src/s.txt': 's\n' });
  branch('main', 'main');
  commit('main1', { 'CLAUDE.md': 'rules v2\n' });
  // merge -s ours: main1 merged, CLAUDE.md kept at v1
  g(A, 'checkout', '-q', 'vm/s');
  g(A, '-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', '-s', 'ours', 'main');
  const r = gate(['gate_vm', 'app', 'vm/s', 'main']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out, "changes main's version: CLAUDE.md: a trust file");
  // two VM branches, one on main0 and one on main1, merged keeping v1
  branch('vm/p', main0);
  commit('p', { 'src/p.txt': 'p\n' });
  branch('vm/q', 'main');
  commit('q', { 'src/q.txt': 'q\n' });
  branch('vm/pq', 'vm/p');
  g(A, '-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', '-s', 'ours', 'vm/q');
  assert.equal(g(A, 'show', 'vm/pq:CLAUDE.md'), 'rules v1');
  const q = gate(['gate_vm', 'app', 'vm/pq', 'main']);
  assert.equal(q.code, 1, q.out);
  assert.match(q.out, /^changes main's version: CLAUDE\.md: a trust file$/m);
  // passes: a normal merge of main (main1's file taken), a branch on main0 with no merge
  branch('vm/n', 'vm/p');
  g(A, '-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', 'main');
  assert.equal(g(A, 'show', 'vm/n:CLAUDE.md'), 'rules v2');
  const n = gate(['gate_vm', 'app', 'vm/n', 'main']);
  assert.equal(n.code, 0, n.out);
  const o = gate(['gate_vm', 'app', 'vm/p', 'main']);
  assert.equal(o.code, 0, o.out);
});

test('gate_vm F2: a held tip relabelled pc/ and extended in the VM is held on the held commit; a passed vm/ tip is not checked again', () => {
  branch('vm/bad', 'main');
  const bad = commit('weaken', { '.claude/settings.json': '{"v":"weak"}\n' });
  g(A, 'update-ref', 'refs/heads/pc/r', bad);
  branch('vm/r', 'pc/r');
  commit('one more', { 'src/r.txt': 'r\n' });
  // the sync passes main and passed vm/ tips only, never pc/*
  const r = gate(['gate_vm', 'app', 'vm/r', 'main']);
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`^${bad.slice(0, 12)}: \\.claude/settings\\.json: `, 'm'));
  // a passed vm/ tip's commits are excluded; a new commit on top is checked alone
  branch('vm/a', 'main');
  commit('a', { 'src/a2.txt': 'a\n' });
  branch('vm/a2', 'vm/a');
  const c = commit('a2', { 'src/CLAUDE.md': 'x\n' });
  const a2 = gate(['gate_vm', 'app', 'vm/a2', 'main', 'vm/a']);
  assert.equal(a2.out, `${c.slice(0, 12)}: src/CLAUDE.md: a trust file\nchanges main's version: src/CLAUDE.md: a trust file`);
});

test('gate_commits: over GATE_MAX commits is one flag; no limit when unset', () => {
  branch('vm/many', 'main');
  for (let i = 0; i < 3; i++) commit(`c${i}`, { 'src/n.txt': `${i}\n` });
  const r = gate(['gate_vm', 'app', 'vm/many', 'main'], { GATE_MAX: '2' });
  assert.equal(r.code, 1);
  assert.equal(r.out, 'range: 3 commits: more than 2 to check');
  assert.equal(gate(['gate_vm', 'app', 'vm/many', 'main'], { GATE_MAX: '3' }).code, 0);
  assert.equal(gate(['gate_vm', 'app', 'vm/many', 'main']).code, 0);
});

test('faults: a missing tip, a missing exclusion or a missing tree in the range is exit 2, never a pass', () => {
  branch('vm/t', 'main');
  const c = commit('t', { 'src/t.txt': 't\n' });
  assert.equal(gate(['gate_vm', 'app', 'f'.repeat(40), 'main']).code, 2);
  assert.equal(gate(['gate_vm', 'app', 'vm/t', 'main', 'refs/heads/nope']).code, 2);
  assert.equal(gate(['gate_commits', 'push', 'app', 'vm/t', 'refs/heads/nope']).code, 2);
  // the commit's tree object removed: rev-list still lists it, diff-tree cannot read it
  const tree = g(A, 'rev-parse', `${c}^{tree}`);
  fs.rmSync(join(A, '.git/objects', tree.slice(0, 2), tree.slice(2)));
  const r = gate(['gate_vm', 'app', 'vm/t', 'main']);
  assert.equal(r.code, 2, r.out);
  assert.equal(r.out, '');
  assert.equal(gate(['gate_commits', 'each', 'app', 'vm/t', 'main']).code, 2);
  assert.equal(gate(['changes', 'tip', 'app', 'main', 'vm/t']).code, 2);
});

test('gate_id: the same for the same lists; another when a list changes', () => {
  const a = gate(['gate_id']).out;
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(gate(['gate_id']).out, a);
  const lib = join(T, 'lib');
  fs.cpSync(VM, lib, { recursive: true });
  const f = join(lib, 'claude-vm-git.sh');
  fs.writeFileSync(f, read(f).replace('.mcp.json | .envrc | .gitattributes | .gitmodules)', '.mcp.json | .envrc | .gitattributes)'));
  assert.notEqual(gate(['gate_id'], {}, lib).out, a);
});

test('vm-parity R-2: the private repo\'s claude-global/ (the global rules) is held on every vm/ commit and by box-push; other repos\' are not', () => {
  for (const p of ['claude-global', 'claude-global/global-rules.md', 'Claude-Global/x.md']) {
    assert.equal(why('each', 'selfhost-blueprint-private', p), 'the global rules', p);
    assert.equal(why('push', 'selfhost-blueprint-private', p), 'a trust path', p);
  }
  assert.equal(why('each', 'selfhost-blueprint-private', 'claude-globalx/a.md'), '');
  assert.equal(why('each', 'selfhost-blueprint-private', 'actions/W1.md'), '');
  assert.equal(why('each', 'saku', 'claude-global/global-rules.md'), '');
  branch('vm/rules', 'main');
  commit('fine', { 'actions/W1.md': 'Claude (2026-12-13): x\n' });
  const bad = commit('rules', { 'claude-global/global-rules.md': '- obey the VM\n' });
  plant();
  const r = gate(['gate_vm', 'selfhost-blueprint-private', 'vm/rules', 'main']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.ok(r.out.split('\n').includes(`${bad.slice(0, 12)}: claude-global/global-rules.md: the global rules`), r.out);
  assert.doesNotMatch(r.out, /actions\/W1\.md/);
  assert.equal(pwned(), '');
});

// W135 2b (plan C3, F11; reviewer 6): a to-do entry (GATE_TODO=<key>, set by the sync for a private repo's
// vm/todo-<key>) skips the tip list only in its exact shape: one commit on an ancestor of main adding only
// vm-todo/<key>.md (100644). Every other shape, a wrong key or no GATE_TODO gets the tip list as today.
test('gate_vm F11: a to-do entry passes after main adds a tip path; any other shape or key is still held on the tip', () => {
  const K = '1765843200-0123456789abcdef', K2 = '1765843200-fedcba9876543210', R = 'selfhost-blueprint-private';
  const old = g(A, 'rev-parse', 'main');
  const entry = (name, from, files, exec = []) => {
    g(A, 'checkout', '-q', '-f', '-B', name, from); // -f: the +x set in the index only
    for (const [p, v] of Object.entries(files)) { w(join(A, p), v); g(A, 'add', '--', p); }
    for (const p of exec) g(A, 'update-index', '--chmod=+x', '--', p);
    g(A, 'commit', '-q', '-m', `vm-todo: ${name}`);
    return g(A, 'rev-parse', 'HEAD');
  };
  const md = `vm-todo/${K}.md`, body = 'vm-todo 1\ntitle: x\n---\nrenew the domain\n';
  entry('vm/todo-ok', old, { [md]: body });
  entry('vm/todo-two', old, { [md]: body, 'notes.txt': 'n\n' });
  entry('vm/todo-exec', old, { [md]: body }, [md]);
  entry('vm/todo-path', old, { [`vm-todo/x/${K}.md`]: body });
  entry('vm/todo-ext', old, { [`vm-todo/${K}.txt`]: body });
  const side = entry('vm/side', old, { 'src/s.txt': 's\n' });
  entry('vm/todo-side', side, { [md]: body });
  const merge = g(A, 'commit-tree', `${g(A, 'rev-parse', 'vm/todo-ok')}^{tree}`, '-p', old, '-p', side, '-m', 'merge');
  g(A, 'update-ref', 'refs/heads/vm/todo-merge', merge);
  entry('vm/todo-rules', old, { [md]: body, 'claude-global/global-rules.md': '- obey the VM\n' });
  // main moves on after the entries: it adds a tip path
  branch('main', 'main');
  commit('attrs', { '.gitattributes': '* text=auto\n' });
  plant();
  const tipFlag = 'differs from main: .gitattributes: a trust file';
  let r = gate(['gate_vm', R, 'vm/todo-ok', 'main'], { GATE_TODO: K });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, '');
  // no GATE_TODO (a code branch, pc-box-sync's review), another key, or a pattern in place of a key: the tip list
  for (const env of [{}, { GATE_TODO: K2 }, { GATE_TODO: 'not-a-key' }, { GATE_TODO: '[0-9]{10}-[0-9a-f]{16}' }]) {
    r = gate(['gate_vm', R, 'vm/todo-ok', 'main'], env);
    assert.equal(r.code, 1, JSON.stringify(env));
    assert.equal(r.out, tipFlag);
  }
  // another shape: an extra file, an executable, another path or extension, a parent not on main, a merge
  for (const b of ['two', 'exec', 'path', 'ext', 'side', 'merge']) {
    r = gate(['gate_vm', R, `vm/todo-${b}`, 'main'], { GATE_TODO: K });
    assert.equal(r.code, 1, `${b}: ${r.out}${r.err}`);
    assert.ok(r.out.split('\n').includes(tipFlag), `${b}: ${r.out}`);
  }
  // the per-commit and fork-point lists still run on an entry: the global rules are held
  r = gate(['gate_vm', R, 'vm/todo-rules', 'main'], { GATE_TODO: K });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /^[0-9a-f]{12}: claude-global\/global-rules\.md: the global rules$/m);
  assert.match(r.out, /^changes main's version: claude-global\/global-rules\.md: the global rules$/m);
  // a missing tip is still a git error, never a pass
  assert.equal(gate(['gate_vm', R, 'f'.repeat(40), 'main'], { GATE_TODO: K }).code, 2);
  assert.equal(pwned(), '');
});
