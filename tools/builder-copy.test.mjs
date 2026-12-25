// Tests for tools/builder-copy.mjs. Each builds a small repo in the scratch folder, with HOME there too,
// and builder copies as Claude Code makes them (linked worktrees under .claude/worktrees/). A test
// named "protects" fails when the refusal it is about is taken out of the script.
//   node --test tools/builder-copy.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL = join(dirname(fileURLToPath(import.meta.url)), 'builder-copy.mjs');
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'builder-copy-test-')));
after(() => { spawnSync('chmod', ['-R', 'u+w', scratch]); rmSync(scratch, { recursive: true, force: true }); });
writeFileSync(join(scratch, '.gitconfig'), '[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[protocol "file"]\n\tallow = always\n');
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), HOME: scratch, TMPDIR: scratch, GIT_CONFIG_NOSYSTEM: '1' };

const sh = (dir, cmd, args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env });
function git(dir, ...args) {
  const r = sh(dir, 'git', args);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trimEnd();
}
const put = (dir, f, text) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); };
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
const lines = (word) => `${Array.from({ length: 40 }, (_, i) => `${word} ${i + 1}`).join('\n')}\n`;
const edit = (dir, f, from, to) => { const t = read(dir, f); assert.ok(t.includes(`${from}\n`), `${f} has ${from}`); writeFileSync(join(dir, f), t.replace(`${from}\n`, `${to}\n`)); };

const template = join(scratch, 'template');
mkdirSync(template);
git(template, 'init', '-q');
for (const f of ['one', 'two', 'ren', 'gone/deep/del']) put(template, `src/${f}.txt`, lines(f.split('/').pop()));
put(template, 'bin.dat', 'a\0b');
put(template, 'run.sh', '#!/bin/sh\n');
put(template, 'a dir/with space.txt', 'x\n');
symlinkSync('run.sh', join(template, 'link'));
put(template, '.gitignore', '*.log\n.env\n.agent-runs/\n.claude/worktrees/\n.cc-writes/\nnode_modules/\n');
git(template, 'add', '.'); git(template, 'commit', '-qm', 'base');

const RUN = '.agent-runs/t'; // the task's run folder
let n = 0;
function repo() {
  const main = join(scratch, `r${++n}`);
  cpSync(template, main, { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(main, RUN), { recursive: true });
  const t = {
    main,
    tool: (args, extra = {}) => spawnSync('node', [TOOL, ...args], { cwd: main, encoding: 'utf8', env: { ...env, ...extra } }),
    snapshot: (...files) => ok(t.tool(['snapshot', '--', ...files])).trim(),
    copy(name, start = git(main, 'rev-parse', 'HEAD')) {
      const dir = join(main, '.claude/worktrees', name);
      git(main, 'worktree', 'add', '-q', '-b', `worktree-agent-${name}`, dir, start);
      put(main, `${RUN}/scratch-${name}/spec.md`, 'spec\n');
      return { name, dir, start };
    },
    landArgs: (c, allowed, ...options) => ['land', c.dir, '--start', c.start, '--run', c.run ?? RUN, '--name', c.name, ...options, '--', ...allowed],
    land: (c, allowed, ...options) => t.tool(t.landArgs(c, allowed, ...options)),
    dropArgs: (c, id = git(main, 'rev-parse', 'HEAD')) => ['drop', c.dir, '--commit', id, '--run', c.run ?? RUN, '--name', c.name, '--'],
    drop: (c, ...onPurpose) => t.tool([...t.dropArgs(c), ...onPurpose]),
    commit: (...files) => { git(main, 'add', '--', ...files); git(main, 'commit', '-qm', 'work', '--', ...files); },
    state: () => ['status --porcelain -uall', 'diff HEAD --binary', 'diff --cached --binary', 'rev-parse HEAD'].map((a) => git(main, ...a.split(' '))).join('\n'),
  };
  return t;
}
const asRoot = process.getuid?.() === 0; // root writes read-only files
const ok = (r) => { assert.equal(r.status, 0, r.stderr); return r.stdout; };
// A refusal: exit 1, the reason in one line, and the main checkout as it was.
function refused(t, why, action) {
  const before = t.state();
  const r = action();
  assert.equal(r.status, 1, `not refused: ${why}\n${r.stdout}`);
  assert.match(r.stderr, /^builder-copy: refused: [^\n]*\n$/);
  assert.match(r.stderr, why);
  assert.equal(t.state(), before, 'nothing changed');
}

// Every kind of change, in a copy.
function allKinds(c) {
  edit(c.dir, 'src/one.txt', 'one 6', 'one six'); renameSync(join(c.dir, 'src/ren.txt'), join(c.dir, 'src/ren new.txt')); put(c.dir, 'a dir/new file.txt', 'new\n');
  unlinkSync(join(c.dir, 'src/gone/deep/del.txt')); chmodSync(join(c.dir, 'a dir/with space.txt'), 0o755); put(c.dir, 'bin.dat', 'a\0c\n');
  unlinkSync(join(c.dir, 'link')); symlinkSync('bin.dat', join(c.dir, 'link')); put(c.dir, 'z.log', 'log\n'); put(c.dir, 'node_modules/x/i.js', 'd\n');
}
const KINDS = ['src/', 'a dir/', 'bin.dat', 'link'];

it('protects a staged .env and other staged work: only the named files go in (finding 3)', () => {
  const t = repo(); put(t.main, '.env', 'SECRET\n'); put(t.main, 'other.txt', 'o\n'); put(t.main, 'src/new one.txt', 'n\n'); git(t.main, 'add', '-f', '.env', 'other.txt');
  git(t.main, 'rm', '-q', 'bin.dat'); edit(t.main, 'src/one.txt', 'one 1', 'one x');
  const before = t.state();
  const r = t.tool(['snapshot', '--', 'src/new one.txt', 'src/one.txt', 'bin.dat', 'src/two.txt']);
  assert.match(ok(r), /^[0-9a-f]{40}\n$/);
  assert.equal(git(t.main, 'diff-tree', '-r', '--name-status', 'HEAD', r.stdout.trim()), 'D\tbin.dat\nA\tsrc/new one.txt\nM\tsrc/one.txt');
  assert.match(r.stderr, /uncommitted and not in it: .*other\.txt/);
  assert.equal(t.state(), before);
  refused(t, /\.env: a \.env file never/, () => t.tool(['snapshot', '--', '.env']));
  assert.equal(ok(t.tool(['snapshot'], { GIT_DIR: '/nope', GIT_INDEX_FILE: '/nope' })).trim(), git(t.main, 'rev-parse', 'HEAD'));
});
it('a file name with [ ] is a name, not a pattern: the --leave file beside it stays out', () => {
  const t = repo(); const both = ['src/[id]/p.txt', 'src/i/p.txt']; // tracked: git takes a new file's name as it is
  for (const f of both) put(t.main, f, 'old\n');
  git(t.main, 'add', 'src'); git(t.main, 'commit', '-qm', 'both'); const c = t.copy('A');
  for (const f of both) put(c.dir, f, 'new\n');
  assert.match(ok(t.land(c, both.slice(0, 1), '--leave', both[1])), /^landed 1 files/);
  assert.deepEqual(both.map((f) => read(t.main, f)), ['new\n', 'old\n']);
});
it('protects against a file that would be left out: ignored, missing, folder, submodule, nested repo', () => {
  const t = repo(); git(t.main, 'submodule', '--quiet', 'add', template, 'sub'); git(t.main, 'commit', '-qm', 'sub'); appendFileSync(join(t.main, 'sub/run.sh'), 'x\n');
  put(t.main, 'z.log', 'l\n'); git(t.main, 'init', '-q', 'nest'); put(t.main, 'nest/f', 'f\n');
  for (const f of ['z.log', 'nothere', 'src', 'sub', 'sub/run.sh', 'nest/', 'nest/f']) refused(t, /not a file of this repo that can go in/, () => t.tool(['snapshot', '--', f]));
});
it('protects an open conflict, and runs only from the top of the main checkout', () => {
  const t = repo(); const c = t.copy('A');
  const from = (dir) => () => spawnSync('node', [TOOL, 'snapshot'], { cwd: dir, encoding: 'utf8', env });
  refused(t, /run it from the top.*in its own worktree builds its parts one by one/, from(c.dir));
  refused(t, /run it from the top/, from(join(t.main, 'src')));
  const blob = git(t.main, 'rev-parse', 'HEAD:src/one.txt');
  spawnSync('git', ['update-index', '--index-info'], { cwd: t.main, env, input: `0 ${'0'.repeat(40)}\tsrc/one.txt\n100644 ${blob} 1\tsrc/one.txt\n100644 ${blob} 2\tsrc/one.txt\n` });
  refused(t, /an open conflict in the main checkout: src\/one\.txt/, () => t.tool(['snapshot']));
});
it('lands every kind of file from a read-only copy, stages nothing, says what it left (findings 5 and 10)', () => {
  const t = repo(); put(t.main, 'other.txt', 'not part of it\n');
  const c = t.copy('A');
  allKinds(c);
  const gitDir = git(c.dir, 'rev-parse', '--absolute-git-dir');
  const index = readFileSync(join(gitDir, 'index'));
  sh(t.main, 'chmod', ['-R', 'a-w', gitDir, c.dir]); // as the copy of an ended session
  const out = ok(t.land(c, [...KINDS, 'src/two.txt']));
  assert.match(out, /^landed 8 files, nothing staged:/);
  assert.match(out, /ignored in the copy, not landed: node_modules\/, z\.log/);
  assert.match(out, /allowed, not changed in the copy: src\/two\.txt/);
  assert.match(out, /also uncommitted in the main checkout: other\.txt/);
  assert.deepEqual(readFileSync(join(gitDir, 'index')), index, 'the copy is only read');
  assert.equal(git(t.main, 'diff', '--cached', '--name-only'), '');
  assert.equal(read(t.main, 'src/one.txt'), read(c.dir, 'src/one.txt'));
  assert.equal(read(t.main, 'src/ren new.txt'), lines('ren'));
  assert.equal(read(t.main, 'bin.dat'), 'a\0c\n');
  assert.equal(readlinkSync(join(t.main, 'link')), 'bin.dat');
  assert.ok(lstatSync(join(t.main, 'a dir/with space.txt')).mode & 0o100);
  for (const f of ['src/ren.txt', 'src/gone', 'z.log', 'node_modules']) assert.ok(!existsSync(join(t.main, f)), `${f} is not there`);
  t.commit('a dir', 'bin.dat', 'link', 'src'); sh(t.main, 'chmod', ['-R', 'u+w', c.dir]);
  assert.match(ok(t.drop(c)), /^dropped /);
  assert.ok(!existsSync(c.dir));
  assert.equal(git(t.main, 'status', '--porcelain'), '?? other.txt');
});
it('protects a review fix: a second landing is refused, under another name too (finding 2)', () => {
  const t = repo(); const c = t.copy('A'); put(c.dir, 'src/new.txt', 'removed in review\n'); edit(c.dir, 'src/one.txt', 'one 1', 'one x');
  ok(t.land(c, ['src/']));
  unlinkSync(join(t.main, 'src/new.txt')); t.commit('src/one.txt');
  refused(t, /this copy has landed/, () => t.land(c, ['src/']));
  put(t.main, `${RUN}/scratch-B/spec.md`, 's\n');
  refused(t, /landed\.json is about/, () => t.land({ ...c, name: 'B' }, ['src/']));
  refused(t, /landed\.json is about .*use a new letter, copy the spec to scratch-<new>/, () => t.land({ ...t.copy('C'), name: 'A' }, ['src/']));
});
it('protects a review fix in the earlier part when the next one lands (finding 6)', () => {
  const t = repo(); put(t.main, 'src/a new.txt', 'a\n'); edit(t.main, 'src/one.txt', 'one 5', 'one bug');
  const c = t.copy('B', t.snapshot('src/a new.txt', 'src/one.txt')); unlinkSync(join(t.main, 'src/a new.txt')); edit(t.main, 'src/one.txt', 'one bug', 'one FIXED');
  t.commit('src/one.txt'); edit(c.dir, 'src/one.txt', 'one 25', 'one b');
  assert.match(ok(t.land(c, ['src/one.txt'])), /^landed 1 files/);
  assert.ok(!existsSync(join(t.main, 'src/a new.txt')));
  assert.match(read(t.main, 'src/one.txt'), /one FIXED\n[^]*one b\n/);
});
it('protects uncommitted work: a dirty, staged or untracked file is never written over (finding 6)', () => {
  const t = repo(); const c = t.copy('A'); edit(c.dir, 'src/one.txt', 'one 1', 'one x'); put(c.dir, 'src/new.txt', 'copy\n');
  edit(t.main, 'src/one.txt', 'one 30', 'one mine');
  refused(t, /uncommitted in the main checkout too: src\/one\.txt/, () => t.land(c, ['src/']));
  t.commit('src/one.txt'); put(t.main, 'other.txt', 'mine\n'); git(t.main, 'add', 'other.txt');
  refused(t, /staged in the main checkout: other\.txt/, () => t.land(c, ['src/']));
  t.commit('other.txt'); put(t.main, 'src/new.txt', 'mine\n');
  refused(t, /uncommitted in the main checkout too: src\/new\.txt/, () => t.land(c, ['src/']));
  unlinkSync(join(t.main, 'src/new.txt'));
  ok(t.land(c, ['src/']));
  assert.match(read(t.main, 'src/one.txt'), /one x\n[^]*one mine\n/);
});
it('protects ignored files and folder links of the main checkout that are in the way', () => {
  const t = repo(); const c = t.copy('A');
  const allowed = ['.gitignore', 'data.log', 'out.log/'];
  put(c.dir, '.gitignore', '.agent-runs/\n.claude/\n'); put(c.dir, 'data.log', 'copy\n'); put(t.main, 'data.log', 'mine\n');
  refused(t, /data\.log: in the way/, () => t.land(c, allowed));
  assert.equal(read(t.main, 'data.log'), 'mine\n');
  unlinkSync(join(t.main, 'data.log')); unlinkSync(join(c.dir, 'data.log')); put(c.dir, 'out.log/real/f.txt', 'copy\n');
  mkdirSync(join(scratch, `elsewhere${n}/real`), { recursive: true }); symlinkSync(join(scratch, `elsewhere${n}`), join(t.main, 'out.log'));
  refused(t, /out\.log\/real: a file or link in the way/, () => t.land(c, allowed));
  assert.ok(!existsSync(join(scratch, `elsewhere${n}/real/f.txt`)));
  unlinkSync(join(t.main, 'out.log')); put(t.main, 'out.log', 'a file\n');
  refused(t, /out\.log: a file or link in the way/, () => t.land(c, allowed));
  unlinkSync(join(t.main, 'out.log')); chmodSync(join(t.main, '.gitignore'), 0o444);
  if (!asRoot) refused(t, /\.gitignore: read-only/, () => t.land(c, allowed));
});
it('protects the order: a part started from uncommitted work waits for its commit (plan finding 5)', () => {
  const t = repo(); put(t.main, 'src/a new.txt', 'A\n');
  const b = t.copy('B', t.snapshot('src/a new.txt')); put(b.dir, 'src/b new.txt', 'B\n');
  refused(t, /started from work still uncommitted in the main checkout: src\/a new\.txt/, () => t.land(b, ['src/b new.txt']));
  const c = t.copy('C', b.start); put(c.dir, 'src/c.txt', 'C\n');
  ok(t.land(c, ['src/c.txt'], '--together'));
  t.commit('src/a new.txt');
  ok(t.land(b, ['src/b new.txt']));
});
it('protects against the wrong copy, start, run folder or name', () => {
  const t = repo(); const c = t.copy('A'); edit(c.dir, 'src/one.txt', 'one 1', 'one x'); edit(t.main, 'src/two.txt', 'two 1', 'two x'); t.commit('src/two.txt');
  const head = git(t.main, 'rev-parse', 'HEAD');
  refused(t, /the copy is at [0-9a-f]{40}, not at the start/, () => t.land({ ...c, start: head }, ['src/']));
  refused(t, /not a linked worktree/, () => t.land({ ...c, dir: t.main, start: head }, ['src/']));
  refused(t, /not a linked worktree/, () => t.land({ ...c, dir: template }, ['src/']));
  refused(t, /--start takes the full/, () => t.land({ ...c, start: 'HEAD' }, ['src/']));
  refused(t, /give --run <run folder> and --name/, () => t.land({ ...c, name: '../A' }, ['src/']));
  refused(t, /no such copy/, () => t.land({ ...c, dir: join(t.main, 'nope') }, ['src/']));
  refused(t, /wrong run folder or name/, () => t.land({ ...c, name: 'Z' }, ['src/']));
  renameSync(join(c.dir, '.git'), join(c.dir, '.git-off')); // git now answers for the main checkout
  refused(t, /not a linked worktree/, () => t.land({ ...c, start: head }, ['src/', '.git-off']));
});
it('protects against files the brief does not allow; --leave is the way out (plan finding 11)', () => {
  const t = repo(); const c = t.copy('A');
  refused(t, /nothing to land/, () => t.land(c, ['src/']));
  edit(c.dir, 'src/one.txt', 'one 1', 'one x'); put(c.dir, 'extra.txt', 'only here\n'); put(c.dir, '.env.local', 'SECRET\n');
  refused(t, /not in the allowed list: \.env\.local, extra\.txt/, () => t.land(c, ['src/', '.env.local']));
  refused(t, /not in the allowed list: \.env\.local/, () => t.land(c, ['src/', '.env.local'], '--leave', 'extra.txt'));
  const leave = ['--leave', 'extra.txt', '--leave', '.env.local'];
  refused(t, /--leave names what the copy did not change: typo/, () => t.land(c, ['src/'], ...leave, '--leave', 'typo'));
  assert.match(ok(t.land(c, ['src/'], ...leave)), /left in the copy: extra\.txt, \.env\.local/);
  assert.ok(!existsSync(join(t.main, 'extra.txt')) && !existsSync(join(t.main, '.env.local')));
  t.commit('src/one.txt');
  refused(t, /not in [0-9a-f]{40}: extra\.txt, \.env\.local/, () => t.drop(c));
  ok(t.drop(c, 'extra.txt', '.env.local'));
  const secret = spawnSync('git', ['hash-object', '--stdin'], { cwd: t.main, env, input: 'SECRET\n', encoding: 'utf8' }).stdout.trim();
  assert.notEqual(sh(t.main, 'git', ['cat-file', '-e', secret]).status, 0, 'the .env file never went into git');
});
it('protects a submodule edit and a restore copy, which would not land', () => {
  const t = repo(); git(t.main, 'submodule', '--quiet', 'add', template, 'sub'); git(t.main, 'commit', '-qm', 'sub');
  const c = t.copy('A'); edit(c.dir, 'src/one.txt', 'one 1', 'one x'); git(c.dir, 'submodule', '--quiet', 'update', '--init');
  appendFileSync(join(c.dir, 'sub/run.sh'), 'x\n');
  refused(t, /a submodule or nested repo changed in the copy: sub/, () => t.land(c, ['src/', 'sub']));
  git(c.dir, 'submodule', '--quiet', 'deinit', '-f', 'sub'); put(t.main, `${RUN}/scratch-A/restore/src/one.txt.orig`, 'o\n');
  refused(t, /restore holds one\.txt\.orig: put it back in the copy first/, () => t.land(c, ['src/']));
  unlinkSync(join(t.main, `${RUN}/scratch-A/restore/src/one.txt.orig`));
  assert.match(ok(t.land(c, ['src/'])), /^landed 1 files/);
});
function clashing() {
  const t = repo(); const c = t.copy('A');
  edit(c.dir, 'src/one.txt', 'one 6', 'one copy'); put(c.dir, 'bin.dat', 'a\0copy'); edit(c.dir, 'src/ren.txt', 'ren 9', 'ren copy');
  edit(t.main, 'src/one.txt', 'one 6', 'one main'); put(t.main, 'bin.dat', 'a\0main'); renameSync(join(t.main, 'src/ren.txt'), join(t.main, 'src/moved.txt'));
  git(t.main, 'add', '-A'); git(t.main, 'commit', '-qm', 'main moves on');
  return { t, c, land: (...o) => t.land(c, ['src/', 'bin.dat'], ...o) };
}
it('protects the main checkout: nothing is written, the files are named, one renamed in main too', () => {
  const { t, land } = clashing();
  refused(t, /clash, nothing changed: bin\.dat, src\/one\.txt, src\/moved\.txt/, () => land());
  assert.ok(!existsSync(join(t.main, `${RUN}/scratch-A/landed.json`)));
});
it('a new file in a folder main renamed lands where the copy put it', () => {
  const t = repo(); const c = t.copy('A'); put(c.dir, 'src/new.txt', 'n\n'); git(t.main, 'mv', 'src', 'lib'); git(t.main, 'commit', '-qm', 'renamed');
  assert.match(ok(t.land(c, ['src/'])), /  A src\/new\.txt/);
});
it('protects against committed markers and a binary choice nobody made', () => {
  const { t, c, land } = clashing();
  assert.match(ok(land('--with-conflicts')), /RESOLVE BY HAND: bin\.dat: main's version kept, the copy's is .*bin\.dat/);
  assert.match(read(t.main, 'src/moved.txt'), /ren copy/);
  t.commit('src/one.txt', 'src/moved.txt');
  refused(t, /bin\.dat \(left out on purpose/, () => t.drop(c));
  refused(t, /conflict markers are still in [0-9a-f]{40}: src\/one\.txt/, () => t.drop(c, 'bin.dat'));
  put(t.main, 'src/one.txt', lines('one').replace('one 6\n', 'one both\n')); t.commit('src/one.txt');
  ok(t.drop(c, 'bin.dat'));
});
it('the printed check finds markers in an untracked file with odd characters, staged or not (plan finding 3)', () => {
  const t = repo(); const c = t.copy('A'); renameSync(join(c.dir, 'src/one.txt'), join(c.dir, "src/it's one.txt")); edit(c.dir, "src/it's one.txt", 'one 6', 'one copy');
  edit(t.main, 'src/one.txt', 'one 6', 'one main'); t.commit('src/one.txt');
  const check = ok(t.land(c, ['src/'], '--with-conflicts')).match(/ nothing.*: (grep .*)$/m)[1];
  const run = () => sh(t.main, 'sh', ['-c', check]).stdout;
  assert.match(run(), /<{7} /);
  git(t.main, 'add', '-A', 'src');
  assert.match(run(), /<{7} /);
  put(t.main, "src/it's one.txt", 'resolved\n');
  assert.equal(run(), '');
});
it('protects against the longer markers of a file renamed on both sides; the check ends silent (item 9)', () => {
  const t = repo(); const c = t.copy('A'); renameSync(join(c.dir, 'src/ren.txt'), join(c.dir, 'src/theirs.txt')); edit(c.dir, 'src/theirs.txt', 'ren 9', 'ren copy');
  git(t.main, 'mv', 'src/ren.txt', 'src/ours.txt'); edit(t.main, 'src/ours.txt', 'ren 9', 'ren main');
  unlinkSync(join(c.dir, 'src/two.txt')); edit(t.main, 'src/two.txt', 'two 1', 'two main'); git(t.main, 'commit', '-qam', 'main moves on');
  const out = ok(t.land(c, ['src/'], '--with-conflicts'));
  assert.match(out, /src\/two\.txt: main's version kept, the copy deleted or renamed it/);
  const check = () => sh(t.main, 'sh', ['-c', out.match(/ nothing.*: (grep .*)$/m)[1]]);
  assert.match(check().stdout, /src\/ours\.txt:\d+:<{8} /);
  t.commit('src');
  refused(t, /conflict markers are still in [0-9a-f]{40}: src\/ours\.txt, src\/theirs\.txt/, () => t.drop(c, 'src/ren.txt', 'src/two.txt'));
  for (const f of ['ours', 'theirs']) put(t.main, `src/${f}.txt`, 'resolved\n');
  assert.deepEqual([check().stdout, check().stderr], ['', '']);
});
it('protects a fix committed since the start: the patch holds only what the landing changed (plan finding 1)', () => {
  const t = repo();
  const c = t.copy('B'); edit(c.dir, 'src/one.txt', 'one 5', 'one FIXED'); edit(c.dir, 'src/one.txt', 'one 25', 'one b');
  edit(t.main, 'src/one.txt', 'one 5', 'one FIXED'); t.commit('src/one.txt'); // the same fix, committed
  const before = t.state();
  ok(t.land(c, ['src/']));
  const landed = t.state();
  edit(t.main, 'src/one.txt', 'one b', 'one fixed in review');
  assert.equal(sh(t.main, 'git', ['apply', '-R', `${RUN}/scratch-B/part.patch`]).status, 1, 'edited by hand: git refuses (item 7)');
  edit(t.main, 'src/one.txt', 'one fixed in review', 'one b');
  assert.equal(t.state(), landed, 'and changes nothing');
  git(t.main, 'apply', '-R', `${RUN}/scratch-B/part.patch`);
  assert.equal(t.state(), before);
});
it('protects its work: without its record drop refuses, and it lands again (plan finding 2)', () => {
  const t = repo();
  const [a, b] = [t.copy('A'), t.copy('B')];
  edit(a.dir, 'src/one.txt', 'one 5', 'one a'); edit(b.dir, 'src/one.txt', 'one 25', 'one b');
  ok(t.land(b, ['src/']));
  git(t.main, 'apply', '-R', `${RUN}/scratch-B/part.patch`); unlinkSync(join(t.main, `${RUN}/scratch-B/landed.json`));
  ok(t.land(a, ['src/']));
  t.commit('src/one.txt');
  refused(t, /no record of a landing/, () => t.drop(b));
  edit(b.dir, 'src/one.txt', 'one 26', 'one b fixed');
  ok(t.land(b, ['src/']));
  assert.match(read(t.main, 'src/one.txt'), /one a\n[^]*one b\none b fixed\n/);
});
it('protects work the builder committed: only a snapshot or a commit of this branch is a start (item 5)', () => {
  const t = repo(); const c = t.copy('A'); edit(c.dir, 'src/one.txt', 'one 1', 'one x'); git(c.dir, 'commit', '-qam', 'by the builder');
  edit(c.dir, 'src/two.txt', 'two 1', 'two x');
  refused(t, /not at the start .*reset --soft/, () => t.land(c, ['src/']));
  refused(t, /neither a snapshot nor a commit of this branch .*reset --soft/, () => t.land({ ...c, start: git(c.dir, 'rev-parse', 'HEAD') }, ['src/']));
  git(c.dir, 'reset', '-q', '--soft', c.start);
  assert.match(ok(t.land(c, ['src/'])), /^landed 2 files/);
});
it('protects against a probe landing under a wrong --name, not against another builder\'s probe (item 6)', () => {
  const t = repo(); const c = t.copy('A'); t.copy('B'); edit(c.dir, 'src/one.txt', 'one 1', 'one PROBE'); put(t.main, `${RUN}/scratch-A/restore/src/one.txt.orig`, 'o\n');
  refused(t, /scratch-A\/restore\/src\/one\.txt\.orig: a restore copy of a file this copy changed/, () => t.land({ ...c, name: 'B' }, ['src/']));
  renameSync(join(t.main, `${RUN}/scratch-A/restore`), join(t.main, `${RUN}/scratch-B/restore`));
  renameSync(join(t.main, `${RUN}/scratch-B/restore/src/one.txt.orig`), join(t.main, `${RUN}/scratch-B/restore/src/two.txt.orig`));
  ok(t.land(c, ['src/']));
});
it('protects a review fix from every run folder of the project, and takes no run folder elsewhere (item 4)', () => {
  const t = repo(); const [c, d] = [t.copy('A'), t.copy('B')]; edit(c.dir, 'src/one.txt', 'one 1', 'one x'); put(d.dir, 'src/b.txt', 'b\n');
  for (const run of ['.agent-runs/u', '.agent-runs/t/in', 'run']) for (const x of 'AB') put(t.main, `${run}/scratch-${x}/spec.md`, 's\n');
  symlinkSync(join(t.main, 'run'), join(t.main, '.agent-runs/link'));
  for (const run of ['.agent-runs/t/in', 'run', '.agent-runs/link', '.agent-runs', 'none']) refused(t, /--run must be the task's folder, directly in/, () => t.land({ ...c, run }, ['src/']));
  symlinkSync(join(t.main, 'run/scratch-A'), join(t.main, `${RUN}/scratch-L`));
  refused(t, /wrong run folder or name/, () => t.land({ ...c, name: 'L' }, ['src/']));
  assert.equal(t.tool(t.landArgs(c, ['src/']), { BUILDER_COPY_STOP: 'record' }).signal, 'SIGKILL');
  refused(t, /t\/scratch-A\/landed\.json says writing/, () => t.land({ ...d, run: '.agent-runs/u' }, ['src/']));
  ok(t.land(c, ['src/']));
  t.commit('src/one.txt'); put(t.main, 'src/one.txt', lines('one')); t.commit('src/one.txt'); // the review takes it out
  refused(t, /t\/scratch-A\/landed\.json is about/, () => t.land({ ...c, run: '.agent-runs/u' }, ['src/']));
  ok(t.land({ ...d, run: '.agent-runs/u' }, ['src/']));
});
it('protects both parts when two lands run at once: one of them writes nothing (item 2)', () => {
  const t = repo(); const [a, b] = [t.copy('A'), t.copy('B')]; const bin = join(t.main, RUN, 'bin');
  edit(a.dir, 'src/one.txt', 'one 5', 'one a'); edit(b.dir, 'src/one.txt', 'one 30', 'one b');
  // A stops at its merge, its look at the main checkout done, until B is about to write; B waits there until A is through
  const wait = (f) => `i=0; while [ ! -e ${bin}/${f} ] && [ $i -lt 200 ]; do i=$((i+1)); sleep 0.05; done`;
  put(bin, 'git', `#!/bin/sh\ncase "$ROLE $*" in\nA*merge-tree*) (ROLE=B node ${[TOOL, ...t.landArgs(b, ['src/'])].map((x) => `'${x}'`).join(' ')}; echo $? > ${bin}/b.done) > ${bin}/b.out 2>&1 < /dev/null & ${wait('b.ready')};;
B*checkout-index*) touch ${bin}/b.ready; ${wait('a.done')};;\nesac\nPATH='${env.PATH}' exec git "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const r = t.tool(t.landArgs(a, ['src/']), { ROLE: 'A', PATH: `${bin}:${env.PATH}` });
  put(bin, 'a.done', ''); sh(bin, 'sh', ['-c', wait('b.done')]);
  assert.match(read(bin, 'b.out'), /^landed 1 files/);
  assert.match(r.stderr, /refused: another land or drop ran at the same moment, nothing written/, `both landed: ${r.stdout}${read(t.main, 'src/one.txt').match(/one [ab]\n/g)}`);
  t.commit('src/one.txt');
  ok(t.land(a, ['src/']));
  assert.match(read(t.main, 'src/one.txt'), /one a\n[^]*one b\n/);
});
for (const step of ['patch', 'record', 'file1', 'file2', 'file5', 'file8', 'written']) it(`land killed at ${step}: the rerun finishes, a third run is refused`, () => {
  const t = repo(); const c = t.copy('A');
  allKinds(c);
  assert.equal(t.tool(t.landArgs(c, KINDS), { BUILDER_COPY_STOP: step }).signal, 'SIGKILL');
  assert.equal(ok(t.land(c, KINDS)).includes('finished a landing that was cut'), step !== 'patch');
  git(c.dir, 'add', '-A'); git(t.main, 'add', '-A');
  assert.equal(git(t.main, 'write-tree'), git(c.dir, 'write-tree'));
  git(t.main, 'reset', '-q');
  refused(t, /this copy has landed/, () => t.land(c, KINDS));
});
it('protects an edit made after the kill, and the next landing waits for the cut one (plan finding 6)', () => {
  const t = repo();
  const [c, d] = [t.copy('A'), t.copy('B')];
  edit(c.dir, 'src/one.txt', 'one 1', 'one x'); edit(c.dir, 'src/two.txt', 'two 1', 'two x'); put(d.dir, 'src/b.txt', 'b\n');
  assert.equal(t.tool(t.landArgs(c, ['src/']), { BUILDER_COPY_STOP: 'file1' }).signal, 'SIGKILL');
  refused(t, /scratch-A\/landed\.json says writing: .* rerun it first; .*sed -i/, () => t.land(d, ['src/']));
  refused(t, /its landing was cut/, () => t.drop(c));
  appendFileSync(join(t.main, 'src/two.txt'), 'mine\n');
  refused(t, /since then changed in the main checkout: src\/two\.txt \(save them first/, () => t.land(c, ['src/']));
  put(t.main, 'src/two.txt', lines('two'));
  ok(t.land(c, ['src/']));
  ok(t.land(d, ['src/']));
});
it('protects edits made after the kill in files of one name: the printed command saves each', () => {
  const t = repo(); const c = t.copy('A'); const both = ['a dir/[id]/page.txt', "b/it's/page.txt"];
  for (const f of both) put(c.dir, f, 'part\n');
  assert.equal(t.tool(t.landArgs(c, ['a dir/', 'b/']), { BUILDER_COPY_STOP: 'written' }).signal, 'SIGKILL');
  for (const f of both) put(t.main, f, `mine in ${f}\n`);
  let r;
  refused(t, /since then changed/, () => (r = t.land(c, ['a dir/', 'b/'])));
  assert.equal(sh(t.main, 'sh', ['-c', r.stderr.match(/`(mkdir .*)`/)[1]]).status, 0);
  for (const f of both) assert.equal(read(t.main, `${RUN}/scratch-A/since/${f}`), `mine in ${f}\n`);
});
it('a rerun after a cut names what it wrote now: a file taken out by hand comes back', () => {
  const t = repo(); const c = t.copy('A'); put(c.dir, 'src/new.txt', 'n\n'); edit(c.dir, 'src/one.txt', 'one 1', 'one x');
  assert.equal(t.tool(t.landArgs(c, ['src/']), { BUILDER_COPY_STOP: 'written' }).signal, 'SIGKILL');
  unlinkSync(join(t.main, 'src/new.txt'));
  assert.match(ok(t.land(c, ['src/'])), /^written now: src\/new\.txt \(reverted by hand/m);
});
for (const step of ['written', 'file1']) it(`protects a commit made after a landing cut at ${step}: no rerun, and the closed record frees the next (item 1)`, () => {
  const t = repo(); const [c, d] = [t.copy('A'), t.copy('B')];
  edit(c.dir, 'src/one.txt', 'one 1', 'one x'); edit(c.dir, 'src/two.txt', 'two 1', 'two x'); put(d.dir, 'src/b.txt', 'b\n');
  assert.equal(t.tool(t.landArgs(c, ['src/']), { BUILDER_COPY_STOP: step }).signal, 'SIGKILL');
  if (step === 'written') { t.commit('src'); for (const w of ['one', 'two']) put(t.main, `src/${w}.txt`, lines(w)); } else edit(t.main, 'src/two.txt', 'two 3', 'two committed');
  t.commit('src');
  let r;
  refused(t, /HEAD moved since this landing was cut/, () => (r = t.land(c, ['src/'])));
  assert.equal(sh(t.main, 'sh', ['-c', r.stderr.match(/sed -i .*$/m)[0]]).status, 0);
  refused(t, /this copy has landed/, () => t.land(c, ['src/']));
  ok(t.land(d, ['src/']));
});
it('drop killed half way: the rerun finishes', () => {
  const t = repo(); const c = t.copy('A'); edit(c.dir, 'src/one.txt', 'one 1', 'one x');
  ok(t.land(c, ['src/']));
  t.commit('src/one.txt');
  assert.equal(t.tool(t.dropArgs(c), { BUILDER_COPY_STOP: 'dropping' }).signal, 'SIGKILL');
  put(c.dir, 'late.txt', 'late\n');
  refused(t, /changed after it landed/, () => t.drop(c)); // nothing deleted yet: checked again (item 3)
  unlinkSync(join(c.dir, 'late.txt'));
  assert.equal(t.tool(t.dropArgs(c), { BUILDER_COPY_STOP: 'unlinked' }).signal, 'SIGKILL');
  assert.deepEqual(['.git', 'src/one.txt'].map((f) => existsSync(join(c.dir, f))), [false, true], '.git goes first');
  rmSync(join(c.dir, 'src'), { recursive: true });
  ok(t.drop(c));
  assert.ok(!existsSync(c.dir));
  git(t.main, 'worktree', 'prune'); git(t.main, 'worktree', 'add', '-q', '--detach', c.dir); put(c.dir, 'precious.txt', 'p\n');
  refused(t, /already dropped, nothing left to do/, () => t.drop(c));
  assert.ok(existsSync(join(c.dir, 'precious.txt')));
  put(t.main, `${RUN}/scratch-B/spec.md`, 's\n');
  ok(t.land({ ...c, name: 'B', start: git(t.main, 'rev-parse', 'HEAD') }, ['precious.txt'])); // a new copy at the old path
});
it('protects ignored and .env files made after the landing; Claude Code\'s own folder is no work (item 3)', () => {
  const t = repo(); const c = t.copy('A'); put(c.dir, 'src/new.txt', 'n\n'); put(c.dir, 'before.log', 'b\n');
  assert.match(ok(t.land(c, ['src/'])), /ignored in the copy, not landed: before\.log\n/);
  t.commit('src'); mkdirSync(join(c.dir, '.claude/.cc-writes'), { recursive: true }); put(c.dir, 'result.log', 'r\n'); put(c.dir, '.env.local', 'S\n');
  refused(t, /made in the copy after it landed: result\.log, \.env\.local \(copy out/, () => t.drop(c));
  refused(t, /made in the copy after it landed: \.env\.local \(copy out/, () => t.drop(c, 'result.log'));
  appendFileSync(join(t.main, '.git/info/exclude'), '.claude/\n'); // now the entry is the folder above .cc-writes
  refused(t, /after it landed: \.env\.local \(copy out/, () => t.drop(c, 'result.log'));
  sh(t.main, 'chmod', ['a-w', c.dir]);
  if (!asRoot) refused(t, /is read-only here: leave the folder/, () => t.drop(c, 'result.log', '.env.local')); // item 10
  assert.match(read(t.main, `${RUN}/scratch-A/landed.json`), /"state": "landed"/);
  sh(t.main, 'chmod', ['u+w', c.dir]);
  assert.match(ok(t.drop(c, 'result.log', '.env.local')), /\ndeleted with it, ignored by git: before\.log, result\.log\n/);
});
it('the sandbox\'s empty read-only files are no work, in the copy and in main; the same file writable, or with text, is', () => {
  const t = repo(); const c = t.copy('A'); const left = ['.mcp.json', '.claude/agents', '.claude/settings.json', 'src/.claude/skills'];
  const leave = (dir) => { for (const f of left) { put(dir, f, ''); chmodSync(join(dir, f), 0o444); } };
  edit(c.dir, 'src/one.txt', 'one 1', 'one x'); leave(c.dir); leave(t.main);
  for (const f of ['.claude/new.json', 'src/empty.txt']) { put(c.dir, f, ''); refused(t, new RegExp(`not in the allowed list: ${f} \\(`), () => t.land(c, ['src/one.txt'])); unlinkSync(join(c.dir, f)); }
  put(c.dir, 'plain', ''); chmodSync(join(c.dir, 'plain'), 0o444); refused(t, /not in the allowed list: plain \(/, () => t.land(c, ['src/one.txt'])); unlinkSync(join(c.dir, 'plain'));
  put(c.dir, '.npmrc', 'x\n'); chmodSync(join(c.dir, '.npmrc'), 0o444); refused(t, /not in the allowed list: \.npmrc \(/, () => t.land(c, ['src/one.txt'])); unlinkSync(join(c.dir, '.npmrc'));
  const out = ok(t.land(c, ['src/one.txt'])); assert.match(out, /^landed 1 files/); assert.doesNotMatch(out.split('\npatch:')[0], /mcp|claude\//);
  t.commit('src/one.txt'); ok(t.drop(c));
});
it('protects work that is in no commit: not committed, changed after landing, a commit from elsewhere', () => {
  const t = repo(); const c = t.copy('A'); edit(c.dir, 'src/one.txt', 'one 1', 'one x'); put(c.dir, 'src/new.txt', 'n\n');
  ok(t.land(c, ['src/']));
  refused(t, /not in [0-9a-f]{40}: src\/new\.txt, src\/one\.txt/, () => t.drop(c));
  edit(t.main, 'src/one.txt', 'one x', 'one fixed in review'); t.commit('src/one.txt');
  refused(t, /not in [0-9a-f]{40}: src\/new\.txt \(left out/, () => t.drop(c));
  refused(t, /not a commit of this branch made after the landing/, () => t.tool(t.dropArgs(c, t.snapshot('src/new.txt'))));
  t.commit('src/new.txt'); put(c.dir, 'late.txt', 'late\n');
  refused(t, /changed after it landed/, () => t.drop(c));
  unlinkSync(join(c.dir, 'late.txt')); git(c.dir, 'init', '-q', 'nest'); put(c.dir, 'nest/f', 'f\n');
  refused(t, /changed after it landed/, () => t.drop(c));
  rmSync(join(c.dir, 'nest'), { recursive: true });
  refused(t, /landed\.json is about/, () => t.drop({ ...c, dir: t.main }));
  refused(t, /--commit takes the full/, () => t.tool(t.dropArgs(c, 'HEAD')));
  const id = git(t.main, 'rev-parse', 'HEAD'); git(t.main, 'commit', '-q', '--amend', '-m', 'amended');
  refused(t, /made after the landing \(if main was amended or rebased: check/, () => t.tool(t.dropArgs(c, id)));
  ok(t.drop(c));
  const record = JSON.parse(read(t.main, `${RUN}/scratch-A/landed.json`)); // a record never points drop at the main checkout
  put(t.main, `${RUN}/scratch-A/landed.json`, JSON.stringify({ ...record, copy: t.main, state: 'dropping' }));
  refused(t, /not a linked worktree/, () => t.drop({ ...c, dir: t.main }));
});
it('a record that cannot be read stops the landing and says what to do with it', () => {
  const t = repo(); const c = t.copy('A'); put(c.dir, 'src/new.txt', 'n\n'); put(t.main, '.agent-runs/u/scratch-Z/landed.json', '{');
  assert.match(t.land(c, ['src/']).stderr, /failed: .*u\/scratch-Z\/landed\.json: .*rename it to landed\.json\.bad if/);
});
it('a file that does not read back as merged is an error, not a landing', () => {
  const t = repo(); const c = t.copy('A'); put(c.dir, 'src/new.txt', 'n\n');
  git(t.main, 'config', 'filter.grow.clean', 'sed s/n/nn/'); appendFileSync(join(t.main, '.git/info/attributes'), 'src/new.txt filter=grow\n');
  const r = t.land(c, ['src/']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /failed: not as merged after writing: src\/new\.txt; the landing is not complete, rerun/);
});
