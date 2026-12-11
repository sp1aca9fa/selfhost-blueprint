import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HANDOFF, LIST_DIR, listPath } from './stop-gate.mjs';
import { TRACK_BUDGET_MS } from './stop-gate-track.mjs';

// Throwaway repos under $TMPDIR; git reads no user or system config (HOME is the scratch folder).
const scratch = mkdtempSync(join(tmpdir(), 'stop-gate-track-test-'));
Object.assign(process.env, { HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(scratch, 'xdg') });
delete process.env.STOP_GATE_HANDOFF;
delete process.env.STOP_GATE_NESTED;
delete process.env.CLAUDE_PROJECT_DIR;
const children = new Set();
after(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(scratch, { recursive: true, force: true });
});

const TRACK = fileURLToPath(new URL('./stop-gate-track.mjs', import.meta.url));
const GATE = fileURLToPath(new URL('./stop-gate.mjs', import.meta.url));
const NOW = Math.floor(Date.now() / 1000);
const T_OLD = NOW - 3000;
const T_HANDOFF = NOW - 2000;
const T_NEW = NOW - 1000;

let count = 0;
const git = (dir, args) => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const write = (p, text, t) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
  if (t !== undefined) utimesSync(p, t, t);
};
function project({ ignore = '/.agent-runs/\n/private/\n' } = {}) {
  const dir = realpathSync(mkdtempSync(join(scratch, `repo-${(count += 1)}-`)));
  git(dir, ['init', '-q', '-b', 'main']);
  write(join(dir, '.gitignore'), ignore, T_OLD);
  write(join(dir, 'a.txt'), 'a\n', T_OLD);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'first'], );
  const log = join(dir, '.git', 'logs', 'HEAD');
  utimesSync(log, T_OLD, T_OLD);
  write(join(dir, HANDOFF), 'No work in progress\n', T_HANDOFF);
  return dir;
}

const runScript = (script, input, env = {}) => {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  const start = Date.now();
  const r = spawnSync(process.execPath, [script], { input: text, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 10000 });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - start };
};
// The tracker under a full parallel test run can hit its own 1 s cap before it writes (node's start
// alone can take that long); like the gate's tests, such a run is repeated, not judged.
const track = (input, env = {}) => {
  let r = runScript(TRACK, input, env);
  for (let i = 1; i < 5 && r.ms >= TRACK_BUDGET_MS - 100 && r.err === ''; i += 1) r = runScript(TRACK, input, env);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '', 'the tracker never prints to stdout');
  return r;
};
const edit = (cwd, filePath, extra = {}) => ({
  session_id: 's1',
  transcript_path: join(scratch, 't.jsonl'),
  cwd,
  hook_event_name: 'PostToolUse',
  tool_name: 'Edit',
  tool_input: { file_path: filePath, old_string: 'a', new_string: 'b' },
  tool_response: { filePath, success: true },
  ...extra,
});
const listed = (dir, sid = 's1') => {
  const p = listPath(dir, sid);
  return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : null;
};
const noLists = (dir) => assert.ok(!existsSync(join(dir, ...LIST_DIR.split('/'))), 'no list folder');

describe('records this session\'s edits', () => {
  it('an Edit: the file\'s absolute path, once, however often it is edited', () => {
    const dir = project();
    const f = join(dir, 'a.txt');
    track(edit(dir, f));
    track(edit(dir, f));
    assert.deepEqual(listed(dir), [f]);
  });
  it('Write, MultiEdit and NotebookEdit (notebook_path), each on its own session\'s list', () => {
    const dir = project();
    write(join(dir, 'n.ipynb'), '{}\n');
    track(edit(dir, join(dir, 'new.md'), { tool_name: 'Write', tool_input: { file_path: join(dir, 'new.md'), content: 'x' } }));
    track(edit(dir, join(dir, 'm.md'), { tool_name: 'MultiEdit' }));
    track(edit(dir, '', { tool_name: 'NotebookEdit', tool_input: { notebook_path: join(dir, 'n.ipynb'), new_source: 'x' } }));
    track(edit(dir, join(dir, 'a.txt'), { session_id: 'abc-123' }));
    assert.deepEqual(listed(dir), [join(dir, 'new.md'), join(dir, 'm.md'), join(dir, 'n.ipynb')]);
    assert.deepEqual(listed(dir, 'abc-123'), [join(dir, 'a.txt')]);
  });
  it('a relative path, against the hook\'s cwd', () => {
    const dir = project();
    mkdirSync(join(dir, 'sub'));
    track(edit(join(dir, 'sub'), 'b.md'));
    assert.deepEqual(listed(dir), [join(dir, 'sub', 'b.md')]);
  });
  it('a file in the nested private/ repo goes on the outer project\'s list, also from inside it', () => {
    const dir = project();
    const priv = join(dir, 'private');
    mkdirSync(priv);
    git(priv, ['init', '-q', '-b', 'main']);
    track(edit(priv, join(priv, 'items.md')));
    assert.deepEqual(listed(dir), [join(priv, 'items.md')]);
    assert.ok(!existsSync(listPath(priv, 's1')));
  });
  it('CLAUDE_PROJECT_DIR decides the project, as for the gate', () => {
    const dir = project();
    const other = project();
    track(edit(other, join(dir, 'a.txt')), { CLAUDE_PROJECT_DIR: dir });
    assert.deepEqual(listed(dir), [join(dir, 'a.txt')]);
    noLists(other);
  });
  it('through a symlinked project folder: the real path, as the gate compares', () => {
    const dir = project();
    const link = join(scratch, `link-${(count += 1)}`);
    symlinkSync(dir, link);
    track(edit(link, join(link, 'a.txt')));
    assert.deepEqual(listed(dir), [join(dir, 'a.txt')]);
  });
  it('a symlinked file: the link and its target, which git status shows (review F3)', () => {
    const dir = project();
    write(join(dir, 'docs', 'real.md'), 'r\n');
    symlinkSync(join('docs', 'real.md'), join(dir, 'link.md'));
    track(edit(dir, join(dir, 'link.md')));
    track(edit(dir, join(dir, 'link.md')));
    assert.deepEqual(listed(dir), [join(dir, 'link.md'), join(dir, 'docs', 'real.md')]);
  });
  it('a symlinked file whose target is outside the project, or missing: only the link', () => {
    const dir = project();
    const other = project();
    symlinkSync(join(other, 'a.txt'), join(dir, 'out.md'));
    symlinkSync(join(dir, 'gone.md'), join(dir, 'dangling.md'));
    track(edit(dir, join(dir, 'out.md')));
    track(edit(dir, join(dir, 'dangling.md')));
    assert.deepEqual(listed(dir), [join(dir, 'out.md'), join(dir, 'dangling.md')]);
    noLists(other);
  });
});

describe('records nothing, exit 0, no output', () => {
  // A rule skipped it, not the error fallback.
  const skip = (input, env) => assert.equal(track(input, env).err, '');
  it('another tool (Bash, Read)', () => {
    const dir = project();
    skip(edit(dir, join(dir, 'a.txt'), { tool_name: 'Bash', tool_input: { command: 'echo > a.txt' } }));
    skip(edit(dir, join(dir, 'a.txt'), { tool_name: 'Read' }));
    noLists(dir);
  });
  it('a session_id that could leave the list folder, or none', () => {
    const dir = project();
    for (const session_id of ['../../x', 's1/', 'a b', '', 5, null]) skip(edit(dir, join(dir, 'a.txt'), { session_id }));
    skip(edit(dir, join(dir, 'a.txt'), { session_id: undefined }));
    noLists(dir);
    assert.deepEqual(readdirSync(dir).sort(), ['.agent-runs', '.git', '.gitignore', 'a.txt']);
  });
  it('no path, or a path with a line break', () => {
    const dir = project();
    skip(edit(dir, ''));
    skip(edit(dir, join(dir, 'x\ny.md')));
    skip(edit(dir, join(dir, 'a.txt'), { tool_input: 'not an object' }));
    skip(edit(dir, join(dir, 'a.txt'), { tool_input: undefined }));
    noLists(dir);
  });
  it('a file outside the project', () => {
    const dir = project();
    const other = project();
    skip(edit(dir, join(other, 'a.txt')));
    skip(edit(dir, dir));
    noLists(dir);
    noLists(other);
  });
  it('outside a git repo', () => {
    const plain = join(scratch, `plain-${(count += 1)}`);
    mkdirSync(plain);
    skip(edit(plain, join(plain, 'x.md')));
    assert.deepEqual(readdirSync(plain), []);
  });
  it('a project whose list path is not git-ignored (not set up): its git status stays clean', () => {
    const dir = project({ ignore: 'build/\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'hand-off tracked']);
    skip(edit(dir, join(dir, 'a.txt')));
    noLists(dir);
    assert.equal(git(dir, ['status', '--porcelain']), '');
  });
});

describe('a broken tracker never gets in the way (exit 0, no output, within about 1 s)', () => {
  const errs = (r) => assert.match(r.err, /^stop-gate-track: skipped after an error: /);
  it('bad JSON, or JSON that is not an object', () => {
    errs(track('{not json'));
    errs(track('null'));
    errs(track('5'));
  });
  it('git missing from PATH', () => {
    const dir = project();
    const empty = join(scratch, `empty-bin-${(count += 1)}`);
    mkdirSync(empty);
    errs(track(edit(dir, join(dir, 'a.txt')), { PATH: empty }));
    noLists(dir);
  });
  it('git that hangs: gives up at its cap', () => {
    const dir = project();
    const bin = join(scratch, `slow-bin-${(count += 1)}`);
    mkdirSync(bin);
    write(join(bin, 'git'), '#!/bin/sh\nsleep 20\n');
    chmodSync(join(bin, 'git'), 0o755);
    const r = runScript(TRACK, edit(dir, join(dir, 'a.txt')), { PATH: `${bin}:/usr/bin:/bin` });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.ok(r.ms < 4000, `took ${r.ms} ms`);
    noLists(dir);
  });
  it('beside no stop-gate.mjs, or an older one without the W117 exports (review F1)', () => {
    const dir = project();
    const src = readFileSync(TRACK, 'utf8');
    const names = /export (const (?:LIST_DIR|SESSION_ID|listPath)\b|function (?:canonical|makeGit|projectRoot)\b)/g;
    const old = readFileSync(GATE, 'utf8');
    assert.equal(old.match(names).length, 6, 'the six exports the tracker needs');
    for (const gateSrc of [null, old.replace(names, '$1')]) {
      const bin = join(scratch, `old-${(count += 1)}`);
      mkdirSync(bin);
      writeFileSync(join(bin, 'stop-gate-track.mjs'), src);
      if (gateSrc !== null) writeFileSync(join(bin, 'stop-gate.mjs'), gateSrc);
      const r = runScript(join(bin, 'stop-gate-track.mjs'), edit(dir, join(dir, 'a.txt')));
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, '');
      assert.match(r.err, /^stop-gate-track: skipped after an error: /);
      noLists(dir);
    }
  });
  it('a list that cannot be written (a folder in its place)', () => {
    const dir = project();
    mkdirSync(listPath(dir, 's1'), { recursive: true });
    errs(track(edit(dir, join(dir, 'a.txt'))));
  });
  it('stdin that never closes', async () => {
    const start = Date.now();
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [TRACK], { env: process.env });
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
    assert.ok(Date.now() - start < 4000, `took ${Date.now() - start} ms`);
  });
});

// The two hooks together, as wired: the tracker's list is what the gate reads.
describe('with the gate', () => {
  const gate = (cwd, sid = 's1', env = {}) => {
    let r = runScript(GATE, { session_id: sid, cwd, stop_hook_active: false }, env);
    for (let i = 1; i < 5 && r.out === '' && r.ms >= 1700; i += 1) r = runScript(GATE, { session_id: sid, cwd, stop_hook_active: false }, env);
    assert.equal(r.code, 0, r.err);
    return r.out ? JSON.parse(r.out) : null;
  };
  it('a file this session edited after the hand-off stops it once; another session\'s does not', () => {
    const dir = project();
    write(join(dir, 'a.txt'), 'changed\n', T_NEW);
    write(join(dir, 'notes', 'n.md'), 'n\n', T_NEW);
    assert.equal(gate(dir), null, 'nothing tracked yet');
    track(edit(dir, join(dir, 'a.txt'), { session_id: 'other' }));
    assert.equal(gate(dir), null, 'only another session edited it');
    track(edit(dir, join(dir, 'notes', 'n.md'), { tool_name: 'Write' }));
    const out = gate(dir);
    assert.equal(out.decision, 'block');
    assert.equal(out.reason, 'Routine check: files changed since the hand-off (notes/n.md); update it (and run /wrap if the task is done).');
    // A rewritten hand-off lets the next stop through.
    write(join(dir, HANDOFF), 'state\n');
    assert.equal(gate(dir), null);
  });
  it('an Edit through a tracked symlink: the target git shows counts', () => {
    const dir = project();
    write(join(dir, 'docs', 'real.md'), 'r\n', T_OLD);
    symlinkSync(join('docs', 'real.md'), join(dir, 'link.md'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'link']);
    utimesSync(join(dir, '.git', 'logs', 'HEAD'), T_OLD, T_OLD);
    write(join(dir, 'docs', 'real.md'), 'changed\n', T_NEW);
    track(edit(dir, join(dir, 'link.md')));
    assert.match(gate(dir).reason, /\(docs\/real\.md\)/);
  });
  it('an edit in a nested private/ repo, made from inside it', () => {
    const dir = project();
    const priv = join(dir, 'private');
    mkdirSync(priv);
    git(priv, ['init', '-q', '-b', 'main']);
    write(join(priv, 'items.md'), 'i\n', T_NEW);
    track(edit(priv, join(priv, 'items.md'), { tool_name: 'Write' }));
    assert.match(gate(priv).reason, /\(private\/items\.md\)/);
  });
});
