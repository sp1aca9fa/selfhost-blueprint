#!/usr/bin/env node
// Gives a builder in its own copy (a worktree Claude Code made for it) an exact start, and brings its work
// back into the main checkout once. When: claude/commands/build-parts/5-worktree-carry.txt, last section.
//   node builder-copy.mjs snapshot [-- <files>]
//   node builder-copy.mjs land <copy> --start <id> --run <run folder> --name <A|B|..>
//        [--with-conflicts] [--together] [--leave <file>]... -- <files or folder/ the brief allows>
//   node builder-copy.mjs drop <copy> --commit <id> --run <run folder> --name <A|B|..> [-- <files left out on purpose>]
// Run from the top of the main checkout. Exit 0, or 1 with one line: `refused` (nothing changed) or
// `failed` (an error; once the landing's record exists, the same command again finishes it).
// - git's own index, branches and HEAD are never written: every index is a temporary file.
// - snapshot: a commit of HEAD plus exactly the named files, as they are on disk. Prints its id.
// - land: merges start..copy onto HEAD apart from the checkout, then puts each result file in place
//   with a rename, so a file is always whole, old or new. <run>/scratch-<name>/landed.json records
//   it before the first write; a second landing is refused, a cut one is finished.
// - drop: deletes a landed copy's folder once a commit holds its work. BUILDER_COPY_STOP is for the tests.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };
const stopAt = (step) => { if (process.env.BUILDER_COPY_STOP === step) process.kill(process.pid, 'SIGKILL'); };
const tmp = mkdtempSync(join(tmpdir(), 'builder-copy-'));
const WHO = 'builder-copy@localhost'; // marks a snapshot, and needs no name from the user's config
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
for (const role of ['AUTHOR', 'COMMITTER']) Object.assign(env, { [`GIT_${role}_NAME`]: 'builder-copy', [`GIT_${role}_EMAIL`]: WHO });
const FIXED = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false', '-c', 'merge.directoryRenames=false'];

function run(dir, args, { index, input = '', ok = [0] } = {}) {
  const r = spawnSync('git', [...FIXED, '-C', dir, ...args], { env: index ? { ...env, GIT_INDEX_FILE: index } : env, input, maxBuffer: 2 ** 30 });
  if (!ok.includes(r.status)) throw new Error(`git ${args[0]}: ${String(r.stderr).trim().split('\n')[0] || r.error || `exit ${r.status}`}`);
  return r;
}
const git = (...a) => run(...a).stdout;
const line = (...a) => String(git(...a)).trim();
const list = (buf) => String(buf).split('\0').filter(Boolean);
const some = (a) => a.slice(0, 20).join(', ') + (a.length > 20 ? ` and ${a.length - 20} more` : '');
const uniq = (a) => [...new Set(a)];
const isEnv = (f) => f.split('/').some((p) => p.startsWith('.env'));
const q = (f) => `'${f.replaceAll("'", "'\\''")}'`;
const fullId = (id, option) => (/^[0-9a-f]{40}$/.test(id ?? '') ? id : refuse(`${option} takes the full 40-character id`));
function onDisk(path) {
  try { return lstatSync(path); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes(e.code)) return null; throw e; }
}
const mounts = existsSync('/proc/self/mountinfo') ? readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' ')[4]) : [];
// Not the builder's: a sandbox placeholder (a device; an empty file, mounted at that very path or left behind there: read-only,
// under a name with a dot in front), and Claude Code's .cc-writes
const isPlaceholder = (dir, f, s = onDisk(join(dir, f))) => !s || (s.isFile()
  ? s.size === 0 && (mounts.includes(join(dir, f)) || (!(s.mode & 0o222) && /(^|\/)\./.test(f)))
  : !s.isSymbolicLink() && !s.isDirectory());
const isOwn = (dir, f) => f.startsWith('.claude/.cc-writes/') || isPlaceholder(dir, f)
  || (f === '.claude/' && readdirSync(join(dir, f)).every((name) => name === '.cc-writes' || isPlaceholder(dir, f + name)));
function newIndex(dir, tree) {
  const index = join(mkdtempSync(join(tmp, 'i')), 'index');
  git(dir, ['read-tree', tree], { index });
  return index;
}

function scan(dir, tree) { // how a folder's files differ from a commit or tree, never through its own index
  const out = { changed: new Set(), foreign: [], ignored: [] };
  const args = ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'];
  for (const e of list(git(dir, args, { index: newIndex(dir, tree) }))) {
    const tracked = e[0] === '1';
    const f = tracked ? e.split(' ').slice(8).join(' ') : e.slice(2);
    if (tracked && e[3] === '.') continue; // the tree differs from HEAD, the file on disk does not
    if (!tracked && isOwn(dir, f)) continue;
    if (e[0] === '!') out.ignored.push(f);
    else if (f.endsWith('/') || (tracked && e.split(' ')[2][0] === 'S')) out.foreign.push(f); // nested repo, submodule
    else out.changed.add(f);
  }
  return out;
}
function treeWith(dir, base, files) {
  const index = newIndex(dir, base);
  if (files.length) git(dir, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { index, input: files.join('\0') });
  return line(dir, ['write-tree'], { index });
}
const commit = (dir, tree, parent) => line(dir, ['commit-tree', tree, '-p', parent, '-m', 'builder-copy: working state, not a commit of the task']);
const entries = (dir, tree) => new Map(list(git(dir, ['ls-tree', '-r', '-z', tree])).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t'))]));

const inOrder = (dir, a, b) => run(dir, ['merge-base', '--is-ancestor', a, b], { ok: [0, 1] }).status === 0;

const folders = (dir) => line(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']).split('\n');
function mainCheckout() {
  const [top, own, common] = folders('.');
  if (own !== common || top !== realpathSync('.')) refuse('run it from the top folder of the main checkout; a session working in its own worktree builds its parts one by one');
  const open = uniq(list(git(top, ['ls-files', '-u', '-z'])).map((l) => l.slice(l.indexOf('\t') + 1)));
  if (open.length) refuse(`an open conflict in the main checkout: ${some(open)} (resolve it first)`);
  return { top, common, head: line(top, ['rev-parse', 'HEAD']) };
}
function linkedCopy(m, copy) {
  if (!existsSync(copy)) refuse(`no such copy: ${copy}`);
  const [top, own, common] = folders(copy);
  if (top !== copy || common !== m.common || own === common) refuse(`${copy} is not a linked worktree of this repo`); // .git gone: git answers for main
}

function snapshot(files) {
  const m = mainCheckout();
  const { changed } = scan(m.top, m.head);
  const held = entries(m.top, m.head);
  for (const f of files) {
    if (isEnv(f)) refuse(`${f}: a .env file never goes in a snapshot`);
    if (!changed.has(f) && !held.get(f)?.includes(' blob ')) refuse(`${f}: not a file of this repo that can go in (missing, ignored, a folder, or in a submodule or nested repo)`);
  }
  const rest = [...changed].filter((f) => !files.includes(f));
  if (rest.length) console.error(`uncommitted and not in it: ${some(rest)}`);
  console.log(files.length ? commit(m.top, treeWith(m.top, m.head, files), m.head) : m.head);
}

const saveWhole = (file, data) => { writeFileSync(`${file}.new`, data); renameSync(`${file}.new`, file); };
const put = ({ dir, ...rec }) => saveWhole(join(dir, 'landed.json'), `${JSON.stringify(rec, null, 1)}\n`);
const subfolders = (dir, start = '') => (!existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith(start)).map((e) => join(dir, e.name)));
// of every task, not only this one: a copy lands once, whatever run folder is given
const records = (top) => subfolders(join(top, '.agent-runs')).flatMap((runDir) => subfolders(runDir, 'scratch-')).flatMap((dir) => {
  const file = join(dir, 'landed.json');
  try { return [{ ...JSON.parse(readFileSync(file, 'utf8')), dir }]; } catch (e) { if (e.code === 'ENOENT') return []; throw new Error(`${file}: ${e.message} (it may be another task's record: look at it, then rename it to landed.json.bad if its copy is dropped or gone)`); }
});
const closing = (dir) => `make by hand what the main checkout still lacks of ${dir}/part.patch, then close the record: sed -i 's/"state": "writing"/"state": "landed"/' ${q(join(dir, 'landed.json'))}`;
function scratchOf(top, o) {
  if (!o.run || !/^[A-Za-z0-9-]+$/.test(o.name ?? '')) refuse('give --run <run folder> and --name <A|B|..>');
  const runDir = existsSync(o.run) ? realpathSync(o.run) : '';
  if (dirname(runDir) !== join(top, '.agent-runs')) refuse(`--run must be the task's folder, directly in ${top}/.agent-runs/`);
  const dir = join(runDir, `scratch-${o.name}`);
  return existsSync(join(dir, 'spec.md')) && realpathSync(dir) === dir ? dir : refuse(`no ${dir}/spec.md: wrong run folder or name`);
}

function land(copy, o, allowed) {
  const m = mainCheckout();
  const dir = scratchOf(m.top, o);
  const all = records(m.top);
  const others = (a) => JSON.stringify(a.filter((r) => r.dir !== dir));
  const mine = all.find((r) => r.dir === dir) ?? all.find((r) => r.copy === copy && r.state !== 'dropped');
  const used = mine?.dir === dir && (mine.copy !== copy || mine.state === 'dropped') ? ' (wrong --name, or a letter used before: use a new letter, copy the spec to scratch-<new>/spec.md; never remove that record)' : '';
  if (mine && (mine.dir !== dir || mine.copy !== copy || mine.start !== o.start)) refuse(`${mine.dir}/landed.json is about ${mine.copy} from ${mine.start}${used}`);
  if (mine && mine.state !== 'writing') refuse('this copy has landed: later fixes are made in the main checkout, or in a new copy');
  if (mine && mine.head !== m.head) refuse(`HEAD moved since this landing was cut (${mine.head} to ${m.head}), a rerun could undo a commit: on another branch, switch back and rerun; else ${closing(dir)}`);
  if (mine) return write(m, mine, true);
  const cut = all.find((r) => r.state === 'writing');
  if (cut) refuse(`${cut.dir}/landed.json says writing: that landing of ${cut.copy} was cut, or still runs. Once no land runs, rerun it first; if it cannot be finished, ${closing(cut.dir)}`);

  const restore = join(dir, 'restore');
  const pending = !existsSync(restore) ? [] : readdirSync(restore, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory());
  if (pending.length) refuse(`${restore} holds ${some(pending.map((e) => e.name))}: put it back in the copy first, never in the main checkout`);
  linkedCopy(m, copy);
  const at = line(copy, ['rev-parse', 'HEAD']);
  const hint = `if the builder committed: git -C ${q(copy)} reset --soft <the id snapshot printed>, then land from that id, never from the copy's new one (where that fails: take the copy's diff from that id over by hand); if main was amended or rebased: take the copy's diff over by hand`;
  if (at !== fullId(o.start, '--start')) refuse(`the copy is at ${at}, not at the start ${o.start} (${hint})`);
  const fromSnapshot = line(m.top, ['show', '-s', '--format=%ce', o.start]) === WHO;
  if (!fromSnapshot && !inOrder(m.top, o.start, m.head)) refuse(`the start ${o.start} is neither a snapshot nor a commit of this branch (${hint})`);
  const staged = list(git(m.top, ['diff-index', '--cached', '--name-only', '-z', m.head]));
  if (staged.length) refuse(`staged in the main checkout: ${some(staged)} (commit it, or git reset -q -- <files>)`);
  const dirty = scan(m.top, m.head).changed;
  // a snapshot holds work that had no commit yet: landing on top of it before its commit mixes two parts
  if (!o.together && fromSnapshot) {
    const under = list(git(m.top, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', `${o.start}^`, o.start])).filter((f) => dirty.has(f));
    if (under.length) refuse(`the copy started from work still uncommitted in the main checkout: ${some(under)} (land after its commit; files done first for this same commit: --together)`);
  }

  const c = scan(copy, o.start);
  const foreign = c.foreign.filter((f) => !o.leave.includes(f));
  if (foreign.length) refuse(`a submodule or nested repo changed in the copy: ${some(foreign)} (commit it inside that repo, or --leave it)`);
  const typo = o.leave.filter((f) => !c.changed.has(f) && !c.foreign.includes(f));
  if (typo.length) refuse(`--leave names what the copy did not change: ${some(typo)}`);
  const changed = [...c.changed].filter((f) => !o.leave.includes(f));
  const covers = (a, f) => a === f || (a.endsWith('/') && f.startsWith(a));
  const extra = changed.filter((f) => isEnv(f) || !allowed.some((a) => covers(a, f)));
  if (extra.length) refuse(`changed in the copy, not in the allowed list: ${some(extra)} (read its diff, then allow it, or --leave it; a .env file only --leave)`);
  if (!changed.length) refuse('nothing to land from the copy');
  const probe = subfolders(dirname(dir), 'scratch-').flatMap((d) => changed.map((f) => join(d, 'restore', `${f}.orig`))).find(onDisk);
  if (probe) refuse(`${probe}: a restore copy of a file this copy changed (wrong --name, or a probe still open): put it back in the copy it came from first`);
  const theirs = commit(m.top, treeWith(copy, o.start, changed), o.start);
  const merge = String(run(m.top, ['merge-tree', '--write-tree', '-z', `--merge-base=${o.start}`, m.head, theirs], { ok: [0, 1] }).stdout);
  const [found, notes = ''] = merge.split('\0\0');
  const [tree, ...stages] = found.split('\0').filter(Boolean);
  const raw = list(git(m.top, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', m.head, tree]));
  const touched = raw.flatMap((s, i) => (i % 2 ? [] : [[s, raw[i + 1]]]));
  // git follows a rename made in the main checkout: a result in a file the copy never changed counts as a clash
  const clash = uniq([...stages.map((l) => l.slice(l.indexOf('\t') + 1)), ...touched.map((t) => t[1]).filter((f) => !c.changed.has(f))]);
  const busy = uniq([...changed, ...touched.map((t) => t[1])]).filter((f) => dirty.has(f));
  if (busy.length) refuse(`uncommitted in the main checkout too: ${some(busy)} (commit it first, or --leave it and make the change by hand)`);
  if (clash.length && !o['with-conflicts']) refuse(`clash, nothing changed: ${some(clash)}; rerun with --with-conflicts to write it and resolve by hand`);
  for (const [s, f] of touched) {
    const path = join(m.top, f);
    if (s === 'A' && onDisk(path)) refuse(`${f}: in the way in the main checkout (untracked or ignored; move it aside, never delete it)`);
    let up = dirname(path);
    while (!onDisk(up)) up = dirname(up);
    if (!onDisk(up).isDirectory() || realpathSync(up) !== up) refuse(`${up}: a file or link in the way of ${f} (move it aside, never delete it)`);
    try { accessSync(up, constants.W_OK); if (onDisk(path)?.isFile()) accessSync(path, constants.W_OK); } catch { refuse(`${f}: read-only in the main checkout (--leave it and make the change by hand where it can be written)`); }
  }

  // from HEAD to the result, so taking it out again never touches what others changed since the start
  saveWhole(join(dir, 'part.patch'), git(m.top, ['diff-tree', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', m.head, tree]));
  stopAt('patch');
  const [was, is] = [entries(m.top, m.head), entries(m.top, tree)];
  const rec = {
    dir, state: 'writing', copy, start: o.start, head: m.head, tree, touched, clash, left: o.leave, ignored: c.ignored,
    copyTree: treeWith(copy, o.start, [...c.changed].filter((f) => !isEnv(f))),
    unused: allowed.filter((a) => ![...c.changed].some((f) => covers(a, f))),
    notes: [...notes.split('\0').filter((x) => /^CONFLICT.*\): /.test(x)).map((x) => x.trim().replaceAll(m.head, 'main').replaceAll(theirs, 'the copy')),
      ...clash.filter((f) => is.has(f) && is.get(f) === was.get(f)).map((f) => `${f}: main's version kept, ${onDisk(join(copy, f)) ? `the copy's is ${join(copy, f)}` : 'the copy deleted or renamed it'}`)],
  };
  put(rec);
  stopAt('record');
  if (others(records(m.top)) !== others(all)) { // read again after its own record is there: of two runs at once, at least one sees the other
    unlinkSync(join(dir, 'landed.json'));
    refuse('another land or drop ran at the same moment, nothing written: run them one after the other');
  }
  write(m, rec);
}

// Also the rerun after a cut: a merged file is skipped, one as recorded is written, any other stops it.
function write(m, rec, again) {
  const todo = () => { const differs = scan(m.top, rec.tree).changed; return rec.touched.filter(([s, f]) => (s === 'D' ? onDisk(join(m.top, f)) : differs.has(f))); };
  const now = scan(m.top, rec.head).changed;
  const rest = todo();
  const other = rest.map((t) => t[1]).filter((f) => now.has(f));
  const since = q(join(rec.dir, 'since'));
  const save = other.filter((f) => onDisk(join(m.top, f))).map(q).join(' ');
  if (other.length) refuse(`the landing was cut, and since then changed in the main checkout: ${some(other)} (${save && `save them first, from the top folder: \`mkdir -p ${since} && cp -a --parents -- ${save} ${since}\`; then `}put the version in ${rec.head} back (a new file: remove it), rerun, then make your change again by hand)`);
  const [gone, files] = [true, false].map((d) => rest.filter(([s]) => (s === 'D') === d).map((t) => t[1]));
  const out = join(rec.dir, 'out');
  rmSync(out, { recursive: true, force: true });
  git(m.top, ['checkout-index', '-z', '--stdin', `--prefix=${out}/`], { index: newIndex(m.top, rec.tree), input: files.join('\0') });
  try {
    for (const [i, f] of [...gone, ...files].entries()) {
      const path = join(m.top, f);
      if (i < gone.length) {
        unlinkSync(path);
        try { for (let d = dirname(path); d !== m.top; d = dirname(d)) rmdirSync(d); } catch { /* not empty */ }
      } else {
        mkdirSync(dirname(path), { recursive: true });
        renameSync(join(out, f), path);
      }
      stopAt(`file${i + 1}`);
    }
    const bad = todo().map((t) => t[1]);
    if (bad.length) throw new Error(`not as merged after writing: ${some(bad)}`);
  } catch (e) { throw new Error(`${e.message}; the landing is not complete, rerun the same command; if it fails again, ${closing(rec.dir)}`); }
  stopAt('written');
  put({ ...rec, state: 'landed' });
  rmSync(out, { recursive: true, force: true });
  console.log(`landed ${rec.touched.length} files${again ? ' (finished a landing that was cut)' : ''}, nothing staged:`);
  for (const [s, f] of rec.touched) console.log(`  ${s} ${f}`);
  if (again && rest.length) console.log(`written now: ${rest.map((t) => t[1]).join(', ')} (reverted by hand since the cut? take them out again)`);
  for (const note of rec.notes) console.log(`RESOLVE BY HAND: ${note}`);
  if (rec.clash.length) console.log(`markers are gone when this prints nothing (a file kept whole has none, see above): grep -snE '^(<{7,}|>{7,}) ' -- ${rec.clash.map(q).join(' ')}`);
  for (const [what, a] of [['left in the copy', rec.left], ['ignored in the copy, not landed', rec.ignored], ['allowed, not changed in the copy', rec.unused],
    ['also uncommitted in the main checkout', [...now].filter((f) => !rec.touched.some((t) => t[1] === f))]]) if (a.length) console.log(`${what}: ${some(a)}`);
  console.log(`patch: ${rec.dir}/part.patch (to take the part out: git apply -R it, undo by hand what is left until git status --short -- <its files> prints nothing, only then rm ${rec.dir}/landed.json)`);
}

function drop(copy, o, onPurpose) {
  const m = mainCheckout();
  const dir = scratchOf(m.top, o);
  const rec = records(m.top).find((r) => r.dir === dir) ?? refuse('no record of a landing: the copy may hold the only version of its work (land it first)');
  if (rec.copy !== copy) refuse(`${dir}/landed.json is about ${rec.copy}`);
  if (rec.state === 'writing') refuse('its landing was cut: rerun land first');
  if (rec.state === 'dropped') refuse(`already dropped, nothing left to do; a folder now at ${copy} is another one`);
  let { ignored } = rec;
  if (rec.state === 'landed' || onDisk(join(copy, '.git'))) { // its .git goes first: while it is there, nothing else was deleted
    linkedCopy(m, copy);
    const id = fullId(o.commit, '--commit');
    if (!inOrder(m.top, rec.head, id) || !inOrder(m.top, id, m.head)) refuse(`${id} is not a commit of this branch made after the landing (if main was amended or rebased: check that the work is in it, then leave the folder for the owner's prune step)`);
    const s = scan(copy, rec.start);
    if (s.foreign.some((f) => !rec.left.includes(f)) || treeWith(copy, rec.start, [...s.changed].filter((f) => !isEnv(f))) !== rec.copyTree) refuse('the copy changed after it landed: that work is nowhere else (take that change into main by hand or a new copy, then leave this folder for the owner\'s prune step)');
    const late = [...s.ignored.filter((f) => !rec.ignored.includes(f)), ...[...s.changed].filter((f) => isEnv(f) && !rec.left.includes(f))].filter((f) => !onPurpose.includes(f));
    if (late.length) refuse(`made in the copy after it landed: ${some(late)} (copy out what is needed, then name them after --)`);
    ({ ignored } = s);
    const [was, is] = [entries(m.top, rec.head), entries(m.top, id)];
    const missing = [...rec.touched.map((t) => t[1]), ...rec.clash].filter((f) => is.get(f) === was.get(f));
    const lost = uniq([...missing, ...rec.left]).filter((f) => !onPurpose.includes(f));
    if (lost.length) refuse(`landed or left in the copy, but not in ${id}: ${some(lost)} (left out on purpose: name them after --)`);
    const marked = rec.clash.filter((f) => is.has(f) && run(m.top, ['grep', '-qE', '^(<{7,}|>{7,}) ', id, '--', f], { ok: [0, 1] }).status === 0);
    if (marked.length) refuse(`conflict markers are still in ${id}: ${some(marked)}`);
    try { accessSync(copy, constants.W_OK); } catch { refuse(`${copy} is read-only here: leave the folder for the owner's prune step`); }
    put({ ...rec, state: 'dropping' });
  }
  stopAt('dropping');
  rmSync(join(copy, '.git'), { force: true });
  stopAt('unlinked');
  rmSync(copy, { recursive: true, force: true });
  put({ ...rec, state: 'dropped' });
  console.log(`dropped ${copy} (git's own record of it stays until a git worktree prune: harmless)`);
  if (ignored.length) console.log(`deleted with it, ignored by git: ${some(ignored)}`);
}

try {
  const argv = process.argv.slice(2);
  const cut = argv.includes('--') ? argv.indexOf('--') : argv.length;
  const files = argv.slice(cut + 1);
  const text = { type: 'string' };
  const { values, positionals: [command, path, ...more] } = parseArgs({ args: argv.slice(0, cut), allowPositionals: true, options: {
    start: text, run: text, name: text, commit: text, leave: { ...text, multiple: true }, together: { type: 'boolean' }, 'with-conflicts': { type: 'boolean' },
  } });
  const o = { leave: [], ...values };
  const copy = path && (existsSync(path) ? realpathSync(path) : resolve(path));
  if (command === 'snapshot' && !path) snapshot(files);
  else if (command === 'land' && path && !more.length) land(copy, o, files);
  else if (command === 'drop' && path && !more.length) drop(copy, o, files);
  else refuse('use: snapshot | land <copy> | drop <copy> (the top of this script says how)');
} catch (e) {
  console.error(`builder-copy: ${e instanceof Refused ? 'refused' : 'failed'}: ${e.message}`);
  process.exitCode = 1;
} finally { rmSync(tmp, { recursive: true, force: true }); }
