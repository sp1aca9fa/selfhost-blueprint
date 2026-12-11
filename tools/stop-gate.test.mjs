import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUDGET_MS, HANDOFF, REASON_MAX, canonical, listPath, parseStatus, reasonLine } from './stop-gate.mjs';

// Every repo is a throwaway under $TMPDIR; git reads no user or system config (HOME is the scratch
// folder), so the owner's real repos and settings are never touched.
const scratch = mkdtempSync(join(tmpdir(), 'stop-gate-test-'));
Object.assign(process.env, { HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(scratch, 'xdg') });
delete process.env.STOP_GATE_HANDOFF;
delete process.env.STOP_GATE_NESTED;
// Set when the tests run inside a Claude Code session; each case passes its own where it needs one.
delete process.env.CLAUDE_PROJECT_DIR;
const children = new Set();
after(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(scratch, { recursive: true, force: true });
});

const SCRIPT = fileURLToPath(new URL('./stop-gate.mjs', import.meta.url));
const NOW = Math.floor(Date.now() / 1000);
const T_OLD = NOW - 3000; // before the hand-off
const T_HANDOFF = NOW - 2000;
const T_NEW = NOW - 1000; // after the hand-off

let count = 0;
const git = (dir, args, env = {}) => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const setTime = (p, t) => utimesSync(p, t, t);
const write = (p, text, t) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
  if (t !== undefined) setTime(p, t);
};
// HEAD's reflog dates every HEAD move; a test dates it like the move it stands for.
const ageHead = (dir, t) => setTime(resolve(dir, git(dir, ['rev-parse', '--git-path', 'logs/HEAD']).trim()), t);
const commit = (dir, msg, t) => {
  const date = `@${t} +0000`;
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  ageHead(dir, t);
};
// What the tracker (tools/stop-gate-track.mjs, tested end to end in its own file) leaves behind: the
// paths a session edited, on that session's list in the project at dir.
const edited = (dir, rels, sid = 's1') => {
  const list = listPath(dir, sid);
  mkdirSync(dirname(list), { recursive: true });
  appendFileSync(list, rels.map((r) => `${canonical(join(dir, r))}\n`).join(''));
};

// A repo like a set-up project: .agent-runs/ git-ignored, one commit before the hand-off, a hand-off
// written at T_HANDOFF, every tracked file older than it. Clean: the gate must let a stop through.
function project({ handoff = true, ignore = '/.agent-runs/\n/private/\nbuild/\n' } = {}) {
  const dir = join(scratch, `repo-${(count += 1)}`);
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  write(join(dir, '.gitignore'), ignore, T_OLD);
  write(join(dir, 'a.txt'), 'a\n', T_OLD);
  write(join(dir, 'sub', 'b.txt'), 'b\n', T_OLD);
  setTime(join(dir, 'sub'), T_OLD);
  commit(dir, 'first', T_OLD);
  if (handoff) write(join(dir, HANDOFF), 'No work in progress\n', T_HANDOFF);
  return dir;
}

// A run the gate cut short at its own time budget (BUDGET_MS) decided nothing: under a full parallel
// test run, node's start and git alone can use it up (W108), and the gate then lets the stop through
// by design. Such a run is repeated (up to 5 tries) instead of judged; the hang test opts out, since
// running into the budget is what it checks.
const runOnce = (text, env) => {
  const start = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT], { input: text, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 10000 });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - start };
};
const run = (input, env = {}, { retry = true } = {}) => {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  let r = runOnce(text, env);
  for (let i = 1; retry && i < 5 && r.out === '' && r.ms >= BUDGET_MS - 100; i += 1) r = runOnce(text, env);
  return { code: r.code, out: r.out, err: r.err };
};
const nestedRepo = (dir, name = 'private') => {
  const nested = join(dir, name);
  mkdirSync(nested, { recursive: true });
  git(nested, ['init', '-q', '-b', 'main']);
  write(join(nested, 'items.md'), 'i\n', T_OLD);
  commit(nested, 'p', T_OLD);
  return nested;
};
const stop = (cwd, extra = {}) => ({ session_id: 's1', transcript_path: join(scratch, 't.jsonl'), cwd, stop_hook_active: false, ...extra });
// A plain allow has no error on stderr: a rule let the stop through, not the error fallback.
const allows = (r) => {
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '', `expected no output, got ${r.out}`);
  assert.equal(r.err, '');
};
const allowsAfterError = (r) => {
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '', `expected no output, got ${r.out}`);
  assert.match(r.err, /^stop-gate: allowed after an error: /);
};
const refuses = (r) => {
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.decision, 'block');
  return out.reason;
};

describe('lets the stop through', () => {
  it('a clean repo whose last commit is older than the hand-off', () => {
    allows(run(stop(project())));
  });
  it('from a subfolder of that repo (the repo root decides)', () => {
    allows(run(stop(join(project(), 'sub'))));
  });
  it('changes made before the hand-off was written (the intended path after a wrap)', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_OLD + 10);
    write(join(dir, 'new.txt'), 'new\n', T_OLD + 10);
    edited(dir, ['a.txt', 'new.txt']);
    allows(run(stop(dir)));
  });
  it('then refuses again once a file changes after the hand-off', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_OLD + 10);
    edited(dir, ['a.txt']);
    allows(run(stop(dir)));
    setTime(join(dir, 'a.txt'), T_NEW);
    refuses(run(stop(dir)));
  });
  it('a git-ignored file changed after the hand-off', () => {
    const dir = project();
    write(join(dir, 'build', 'out.js'), 'x\n', T_NEW);
    edited(dir, ['build/out.js']);
    allows(run(stop(dir)));
  });
  it('only the hand-off changed, also at a path that is not git-ignored (STOP_GATE_HANDOFF)', () => {
    const dir = project();
    write(join(dir, 'ops', 'handoff.md'), 'state\n', T_HANDOFF);
    commit(dir, 'hand-off tracked', T_OLD + 1);
    write(join(dir, 'ops', 'handoff.md'), 'new state\n');
    edited(dir, ['ops/handoff.md']);
    allows(run(stop(dir), { STOP_GATE_HANDOFF: 'ops/handoff.md' }));
    allows(run(stop(dir), { STOP_GATE_HANDOFF: join(dir, 'ops', 'handoff.md') }));
  });
  it('the sandbox stand-in files at the repo root, even when not git-ignored', () => {
    const dir = project();
    const names = ['.bash_profile', '.gitmodules', '.profile', '.ripgreprc', '.zprofile', '.zshrc', '.bashrc'];
    for (const name of names) write(join(dir, name), '', T_NEW);
    edited(dir, names);
    allows(run(stop(dir)));
  });
  it('empty untracked files anywhere (the stand-ins under .claude/, a new empty file)', () => {
    const dir = project();
    const names = ['.claude/agents', '.claude/commands', '.claude/settings.json', 'sub/.zshrc', 'sub/empty.txt'];
    for (const name of names) write(join(dir, name), '', T_NEW);
    edited(dir, names);
    allows(run(stop(dir)));
  });
  it('stop_hook_active: never refuses twice in a row, whatever changed', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    commit(dir, 'later', T_NEW);
    write(join(dir, 'a.txt'), 'changed again\n', T_NEW);
    allows(run(stop(dir, { stop_hook_active: true })));
  });
  it('outside a git repo', () => {
    const dir = join(scratch, `plain-${(count += 1)}`);
    mkdirSync(dir);
    write(join(dir, 'x.txt'), 'x\n');
    allows(run(stop(dir)));
  });
  it('no hand-off and a clean tree', () => {
    allows(run(stop(project({ handoff: false }))));
  });
  it('no hand-off where its path is not git-ignored (a repo not set up for hand-offs)', () => {
    const dir = project({ handoff: false, ignore: 'build/\n' });
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    allows(run(stop(dir)));
  });
  it('a nested repo listed in STOP_GATE_NESTED= (empty) is not checked', () => {
    const dir = project();
    const priv = join(dir, 'private');
    mkdirSync(priv);
    git(priv, ['init', '-q', '-b', 'main']);
    write(join(priv, 'p.md'), 'p\n', T_NEW);
    edited(dir, ['private/p.md']);
    allows(run(stop(dir), { STOP_GATE_NESTED: '' }));
  });
  it('a private/ folder that is not its own repo adds nothing (and is git-ignored)', () => {
    const dir = project();
    write(join(dir, 'private', 'p.md'), 'p\n', T_NEW);
    edited(dir, ['private/p.md']);
    allows(run(stop(dir)));
  });
});

// W117 criteria 2 and 3: only this session's listed edits count; HEAD counts whoever moved it.
describe('counts only what this session edited', () => {
  it('a changed file this session did not edit (no list: the tracker not wired, or nothing edited)', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    write(join(dir, 'notes', 'new.md'), 'n\n', T_NEW);
    allows(run(stop(dir)));
  });
  it('a changed file missing from a list that names other files', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['sub/b.txt', 'elsewhere.md']);
    allows(run(stop(dir)));
    edited(dir, ['a.txt']);
    assert.match(refuses(run(stop(dir))), /\(a\.txt\)/);
  });
  it('another session\'s edits never trip this one', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt'], 'other-session-2');
    allows(run(stop(dir)));
    assert.match(refuses(run(stop(dir, { session_id: 'other-session-2' }))), /a\.txt/);
  });
  it('a session_id that could leave the list folder gets no list', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    allows(run(stop(dir, { session_id: '../.stop-gate/s1' })));
    allows(run(stop(dir, { session_id: 's1/' })));
    allows(run(stop(dir, { session_id: 5 })));
    allows(run(stop(dir, { session_id: undefined })));
  });
  it('no list: a commit after the hand-off still refuses (HEAD counts whoever moved it)', () => {
    const dir = project();
    write(join(dir, 'c.txt'), 'c\n', T_OLD + 10);
    commit(dir, 'later', T_NEW);
    assert.match(refuses(run(stop(dir))), /commits were made since the hand-off \(this or another session\)/);
  });
  it('no list and no hand-off: nothing counts (no time to compare HEAD with)', () => {
    const dir = project({ handoff: false });
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    commit(dir, 'later', T_NEW);
    allows(run(stop(dir)));
  });
  it('a listed path reached through a symlinked project folder', () => {
    const real = project();
    const link = join(scratch, `link-${(count += 1)}`);
    symlinkSync(real, link);
    write(join(real, 'a.txt'), 'changed\n', T_NEW);
    edited(link, ['a.txt']);
    assert.match(refuses(run(stop(link))), /a\.txt/);
  });
});

// W117 criterion 4: one neutral line.
describe('the reason is one neutral line', () => {
  const oneLine = (reason) => {
    assert.match(reason, /^Routine check: /);
    assert.doesNotMatch(reason, /[\r\n]/);
    assert.doesNotMatch(reason, /error|block|refus|must|W64|Stop gate/i);
    assert.match(reason, /\(and run \/wrap if the task is done\)\.$/);
    assert.ok(reason.length <= 200, `${reason.length} characters: ${reason}`);
    return reason;
  };
  it('a file changed after the hand-off: names it', () => {
    const dir = project();
    write(join(dir, 'sub', 'b.txt'), 'changed\n', T_NEW);
    edited(dir, ['sub/b.txt']);
    assert.equal(oneLine(refuses(run(stop(dir)))),
      'Routine check: files changed since the hand-off (sub/b.txt); update it (and run /wrap if the task is done).');
  });
  it('names at most three files and counts the rest', () => {
    const dir = project();
    const names = [1, 2, 3, 4, 5].map((n) => `n${n}.txt`);
    for (const n of names) write(join(dir, n), 'n\n', T_NEW);
    edited(dir, names);
    assert.match(oneLine(refuses(run(stop(dir)))), /\(n1\.txt, n2\.txt, n3\.txt and 2 more\)/);
  });
  it('only HEAD moved: says it may be another session\'s', () => {
    const dir = project();
    commit(dir, 'later', T_NEW);
    assert.equal(oneLine(refuses(run(stop(dir)))),
      'Routine check: commits were made since the hand-off (this or another session); update it (and run /wrap if the task is done).');
  });
  it('files and HEAD', () => {
    const dir = project();
    commit(dir, 'later', T_NEW);
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    assert.match(oneLine(refuses(run(stop(dir)))), /^Routine check: files changed \(a\.txt\) and commits were made since the hand-off \(this or another session\); update it \(and run/);
  });
  it('no hand-off yet', () => {
    const dir = project({ handoff: false });
    write(join(dir, 'a.txt'), 'changed\n', T_OLD);
    edited(dir, ['a.txt']);
    assert.match(oneLine(refuses(run(stop(dir)))), /there is no hand-off yet \(a\.txt\); write it/);
  });
  it('reasonLine on its own: long names still one line of at most REASON_MAX, the rest counted', () => {
    const long = Array.from({ length: 9 }, (_, i) => `${'folder/'.repeat(4)}file-${i}.md`);
    for (const [files, head, none] of [[long, true, false], [long, false, false], [long, false, true], [long.slice(0, 1), true, false], [['a.md'], true, false]]) {
      const r = reasonLine(files, head, none);
      assert.doesNotMatch(r, /[\r\n]/);
      assert.ok(r.length <= REASON_MAX, `${r.length}: ${r}`);
      assert.match(r, /^Routine check: .*\(and run \/wrap if the task is done\)\.$/);
    }
    assert.match(reasonLine(long, false, false), /file-0\.md, folder\/folder\/folder\/folder\/file-1\.md and 7 more\)/);
    assert.match(reasonLine(long, true, false), /\(folder\/folder\/folder\/folder\/file-0\.md and 8 more\) and commits/);
    assert.match(reasonLine(['x'.repeat(300)], false, false), /\(1 file\)/);
    assert.match(reasonLine(['a.md', 'b.md'], true, false), /\(a\.md, b\.md\) and commits were made/);
  });
});

describe('refuses once, for each kind of change this session made', () => {
  it('a tracked file changed after the hand-off', () => {
    const dir = project();
    write(join(dir, 'sub', 'b.txt'), 'changed\n', T_NEW);
    edited(dir, ['sub/b.txt']);
    assert.match(refuses(run(stop(dir))), /sub\/b\.txt/);
  });
  it('an untracked file created after the hand-off', () => {
    const dir = project();
    write(join(dir, 'notes', 'new.md'), 'n\n', T_NEW);
    edited(dir, ['notes/new.md']);
    assert.match(refuses(run(stop(dir))), /notes\/new\.md/);
  });
  it('a staged rename after the hand-off (the new path on the list)', () => {
    const dir = project();
    git(dir, ['mv', 'a.txt', 'renamed.txt']);
    setTime(join(dir, 'renamed.txt'), T_NEW);
    edited(dir, ['renamed.txt']);
    assert.match(refuses(run(stop(dir))), /renamed\.txt/);
  });
  it('a file deleted after the hand-off (dated by its folder), but not one deleted before', () => {
    const dir = project();
    edited(dir, ['sub/b.txt']);
    unlinkSync(join(dir, 'sub', 'b.txt'));
    setTime(join(dir, 'sub'), T_OLD + 10);
    allows(run(stop(dir)));
    setTime(join(dir, 'sub'), T_NEW);
    assert.match(refuses(run(stop(dir))), /sub\/b\.txt/);
  });
  it('a whole folder deleted after the hand-off (dated by the nearest folder left)', () => {
    const dir = project();
    edited(dir, ['sub/b.txt']);
    rmSync(join(dir, 'sub'), { recursive: true });
    setTime(dir, T_NEW);
    assert.match(refuses(run(stop(dir))), /sub\/b\.txt/);
  });
  it('a commit newer than the hand-off, with a clean tree', () => {
    const dir = project();
    write(join(dir, 'c.txt'), 'c\n', T_OLD + 10);
    commit(dir, 'later', T_NEW);
    assert.match(refuses(run(stop(dir))), /commits were made/);
  });
  it('a fast-forward to a branch committed before the hand-off, with a clean tree', () => {
    const dir = project();
    git(dir, ['checkout', '-q', '-b', 'feat']);
    write(join(dir, 'f.txt'), 'f\n', T_OLD + 5);
    commit(dir, 'feat', T_OLD + 5);
    git(dir, ['checkout', '-q', 'main']);
    ageHead(dir, T_OLD + 6);
    allows(run(stop(dir)));
    git(dir, ['merge', '-q', '--ff-only', 'feat']);
    assert.match(refuses(run(stop(dir))), /commits were made/);
  });
  it('a reset --hard back to an older commit, with a clean tree', () => {
    const dir = project();
    write(join(dir, 'c.txt'), 'c\n', T_OLD + 5);
    commit(dir, 'second', T_OLD + 5);
    allows(run(stop(dir)));
    git(dir, ['reset', '-q', '--hard', 'HEAD~1']);
    setTime(dir, T_OLD + 5); // the deleted c.txt dates by its folder: only HEAD's move is left to see
    assert.match(refuses(run(stop(dir))), /commits were made/);
  });
  it('without a reflog, the HEAD commit time decides', () => {
    const dir = project();
    git(dir, ['config', 'core.logAllRefUpdates', 'false']);
    rmSync(join(dir, '.git', 'logs'), { recursive: true });
    allows(run(stop(dir)));
    write(join(dir, 'c.txt'), 'c\n', T_OLD + 5);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'later'], { GIT_AUTHOR_DATE: `@${T_NEW} +0000`, GIT_COMMITTER_DATE: `@${T_NEW} +0000` });
    assert.match(refuses(run(stop(dir))), /commits were made/);
  });
  it('a stand-in name that is not empty is a real change', () => {
    const dir = project();
    write(join(dir, '.profile'), 'export X=1\n', T_NEW);
    edited(dir, ['.profile']);
    assert.match(refuses(run(stop(dir))), /\.profile/);
    const dir2 = project();
    write(join(dir2, '.claude', 'agents'), 'x\n', T_NEW);
    edited(dir2, ['.claude/agents']);
    assert.match(refuses(run(stop(dir2))), /\.claude\/agents/);
  });
  it('a tracked file emptied after the hand-off is a real change', () => {
    const dir = project();
    write(join(dir, 'a.txt'), '', T_NEW);
    edited(dir, ['a.txt']);
    assert.match(refuses(run(stop(dir))), /a\.txt/);
  });
  it('a tracked stand-in name that changes is a real change', () => {
    const dir = project();
    write(join(dir, '.gitmodules'), '', T_OLD);
    commit(dir, 'tracked .gitmodules', T_OLD + 1);
    write(join(dir, '.gitmodules'), '# x\n', T_NEW);
    edited(dir, ['.gitmodules']);
    assert.match(refuses(run(stop(dir))), /\.gitmodules/);
  });
  it('no hand-off with changes, where the hand-off path is git-ignored', () => {
    const dir = project({ handoff: false });
    write(join(dir, 'a.txt'), 'changed\n', T_OLD);
    edited(dir, ['a.txt']);
    assert.match(refuses(run(stop(dir))), /no hand-off yet/);
  });
  it('a change in the nested private/ repo (git-ignored by the outer one)', () => {
    const dir = project();
    const priv = join(dir, 'private');
    mkdirSync(priv);
    git(priv, ['init', '-q', '-b', 'main']);
    write(join(priv, 'items.md'), 'i\n', T_OLD);
    commit(priv, 'p', T_OLD);
    allows(run(stop(dir)));
    write(join(priv, 'actions', 'W1.md'), 'w\n', T_NEW);
    edited(dir, ['private/actions/W1.md']);
    assert.match(refuses(run(stop(dir))), /private\/actions\/W1\.md/);
  });
  it('a commit in the nested private/ repo newer than the hand-off', () => {
    const dir = project();
    const priv = join(dir, 'private');
    mkdirSync(priv);
    git(priv, ['init', '-q', '-b', 'main']);
    write(join(priv, 'items.md'), 'i\n', T_OLD);
    commit(priv, 'p', T_NEW);
    assert.match(refuses(run(stop(dir))), /commits were made/);
  });
  it('a nested repo named in STOP_GATE_NESTED', () => {
    const dir = project();
    const ops = join(dir, 'ops');
    mkdirSync(ops);
    git(ops, ['init', '-q', '-b', 'main']);
    write(join(ops, 'x.md'), 'x\n', T_NEW);
    write(join(dir, '.gitignore'), '/.agent-runs/\n/ops/\n', T_OLD);
    commit(dir, 'ignore ops', T_OLD + 1);
    edited(dir, ['ops/x.md']);
    allows(run(stop(dir)));
    assert.match(refuses(run(stop(dir), { STOP_GATE_NESTED: 'private, ops' })), /ops\/x\.md/);
  });
  it('a change inside a git submodule', () => {
    const lib = project({ handoff: false });
    const dir = project();
    git(dir, ['submodule', 'add', '-q', lib, 'lib']);
    ageHead(join(dir, 'lib'), T_OLD);
    commit(dir, 'submodule', T_OLD + 1);
    allows(run(stop(dir)));
    write(join(dir, 'lib', 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['lib/a.txt']);
    assert.match(refuses(run(stop(dir))), /lib\/a\.txt/);
  });
  it('cwd inside the nested private/ repo: the outer project decides', () => {
    const dir = project();
    const priv = nestedRepo(dir);
    allows(run(stop(priv)));
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    assert.match(refuses(run(stop(join(priv)))), /a\.txt/);
  });
  it('cwd inside a submodule: the superproject decides', () => {
    const lib = project({ handoff: false });
    const dir = project();
    git(dir, ['submodule', 'add', '-q', lib, 'lib']);
    ageHead(join(dir, 'lib'), T_OLD);
    commit(dir, 'submodule', T_OLD + 1);
    allows(run(stop(join(dir, 'lib'))));
    write(join(dir, 'sub', 'b.txt'), 'changed\n', T_NEW);
    edited(dir, ['sub/b.txt']);
    assert.match(refuses(run(stop(join(dir, 'lib')))), /sub\/b\.txt/);
  });
  it('CLAUDE_PROJECT_DIR decides over cwd', () => {
    const dir = project();
    const other = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    assert.match(refuses(run(stop(other), { CLAUDE_PROJECT_DIR: dir })), /a\.txt/);
    allows(run(stop(dir), { CLAUDE_PROJECT_DIR: other }));
  });
  it('CLAUDE_PROJECT_DIR outside any repo falls back to cwd', () => {
    const dir = project();
    const plain = join(scratch, `plain-${(count += 1)}`);
    mkdirSync(plain, { recursive: true });
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    assert.match(refuses(run(stop(dir), { CLAUDE_PROJECT_DIR: plain })), /a\.txt/);
  });
  it('an untracked symlink created after the hand-off', () => {
    const dir = project();
    symlinkSync('a.txt', join(dir, 'link.txt'));
    const t = new Date(T_NEW * 1000);
    lutimesSync(join(dir, 'link.txt'), t, t);
    edited(dir, ['link.txt']);
    assert.match(refuses(run(stop(dir))), /link\.txt/);
  });
});

describe('a broken gate never traps a session (allows, exit 0)', () => {
  const dirty = () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    edited(dir, ['a.txt']);
    return dir;
  };
  it('bad JSON', () => {
    allowsAfterError(run('{not json'));
  });
  it('JSON that is not an object', () => {
    allowsAfterError(run('null'));
    allowsAfterError(run('5'));
  });
  it('git missing from PATH', () => {
    const empty = join(scratch, `empty-bin-${(count += 1)}`);
    mkdirSync(empty);
    allowsAfterError(run(stop(dirty()), { PATH: empty }));
  });
  it('git that hangs: gives up within the time budget', () => {
    const bin = join(scratch, `slow-bin-${(count += 1)}`);
    mkdirSync(bin);
    write(join(bin, 'git'), '#!/bin/sh\nsleep 20\n');
    chmodSync(join(bin, 'git'), 0o755);
    const start = Date.now();
    allowsAfterError(run(stop(dirty()), { PATH: `${bin}:/usr/bin:/bin` }, { retry: false }));
    assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`);
  });
  it('git that fails on status (even where a newer commit alone would refuse)', () => {
    const dir = project();
    commit(dir, 'later', T_NEW);
    const bin = join(scratch, `bad-bin-${(count += 1)}`);
    mkdirSync(bin);
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    write(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = status ] && exit 2; done\nexec ${real} "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    allowsAfterError(run(stop(dir), { PATH: `${bin}:/usr/bin:/bin` }));
    refuses(run(stop(dir)));
  });
  it('a list that cannot be read (a folder in its place)', () => {
    const dir = dirty();
    rmSync(listPath(dir, 's1'));
    mkdirSync(listPath(dir, 's1'));
    allowsAfterError(run(stop(dir)));
  });
  it('stdin that never closes: exits within the time budget', async () => {
    const start = Date.now();
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT], { env: process.env });
      children.add(child);
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.on('error', reject);
      child.on('close', (c) => {
        children.delete(child);
        assert.equal(out, '');
        resolve(c);
      });
    });
    assert.equal(code, 0);
    assert.ok(Date.now() - start < 5000);
  });
  it('a missing cwd folder', () => {
    allows(run(stop(join(scratch, 'no-such-folder'))));
  });
});

describe('parts', () => {
  it('parseStatus skips the old path of a rename', () => {
    assert.deepEqual(parseStatus('R  new.txt\0old.txt\0?? x y.md\0 M a/b.txt\0'), [
      { xy: 'R ', path: 'new.txt' },
      { xy: '??', path: 'x y.md' },
      { xy: ' M', path: 'a/b.txt' },
    ]);
    assert.deepEqual(parseStatus(''), []);
  });
  it('canonical resolves folder symlinks, keeps the file as named, and copes with missing folders', () => {
    const dir = join(scratch, `canon-${(count += 1)}`);
    mkdirSync(join(dir, 'real'), { recursive: true });
    symlinkSync(join(dir, 'real'), join(dir, 'via'));
    symlinkSync('target', join(dir, 'real', 'link'));
    const realDir = canonical(join(dir, 'real', 'x'));
    assert.equal(canonical(join(dir, 'via', 'x')), realDir);
    assert.equal(canonical(join(dir, 'via', 'link')), join(dirname(realDir), 'link'));
    assert.equal(canonical(join(dir, 'via', 'gone', 'deeper', 'f.md')), join(dirname(realDir), 'gone', 'deeper', 'f.md'));
  });
  it('the blueprint ignores every sandbox stand-in W64 names', () => {
    const ignore = readFileSync(fileURLToPath(new URL('../.gitignore', import.meta.url)), 'utf8').split('\n');
    for (const n of ['.bash_profile', '.gitmodules', '.profile', '.ripgreprc', '.zprofile', '.zshrc']) assert.ok(ignore.includes(`/${n}`), n);
  });
});
