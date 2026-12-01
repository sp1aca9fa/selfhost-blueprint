import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// No test may reach the real usage file: every spawn inherits this scratch home, config folder and
// override (each test file is its own process), and each case also passes its own file.
const scratch = mkdtempSync(join(tmpdir(), 'usage-statusline-test-'));
Object.assign(process.env, { HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, 'config'), CLAUDE_USAGE_FILE: join(scratch, 'env-usage.json'), TZ: 'UTC' });
// Every child is killed at the end, so a failing test cannot leave one running (node --test would
// then never exit).
const children = new Set();
after(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(scratch, { recursive: true, force: true });
});

const SCRIPT = fileURLToPath(new URL('./usage-statusline.mjs', import.meta.url));
const H = 3600;
let count = 0;
const freshFile = () => {
  const dir = join(scratch, `case-${(count += 1)}`);
  mkdirSync(dir);
  return join(dir, 'usage.json');
};
const nowS = () => Math.floor(Date.now() / 1000);
const input = (pct, reset, session = 'aaaa1111', transcript = undefined) =>
  JSON.stringify({
    session_id: session,
    transcript_path: transcript,
    rate_limits: { five_hour: { used_percentage: pct, resets_at: reset }, seven_day: { used_percentage: 41, resets_at: reset + 3 * 86400 } },
  });
const run = (text, file, script = SCRIPT) =>
  spawnSync(process.execPath, [script], { input: text, encoding: 'utf8', env: { ...process.env, CLAUDE_USAGE_FILE: file } });

function runAsync(text, file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, CLAUDE_USAGE_FILE: file } });
    children.add(child);
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      children.delete(child);
      resolve({ code, out });
    });
    if (text !== null) child.stdin.end(text);
  });
}

describe('the status line command', () => {
  it('prints one line and writes the file', () => {
    const file = freshFile();
    const result = run(input(23.4, nowS() + 2 * H), file);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^5h 23% \(resets \d\d:\d\d\) \| 7d 41% \(resets [A-Z][a-z]{2} \d\d:\d\d\)\n$/);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).five_hour.used_percentage, 23.4);
  });

  it("dates the reading by its transcript's last reply; none leaves it undated, flagged; exit 0", () => {
    const reset = nowS() + 2 * H;
    const replyAt = reset - 4 * H;
    const old = join(scratch, 'old.jsonl');
    const reply = { type: 'assistant', timestamp: new Date(replyAt * 1000).toISOString(), message: { model: 'claude-opus-5-5' } };
    writeFileSync(old, `${JSON.stringify(reply)}\n{"type":"summary"}\n`);
    for (const [path, seenAt, from] of [[old, replyAt, 'reply'], [join(scratch, 'missing.jsonl'), undefined, 'refresh']]) {
      const file = freshFile();
      const result = run(input(23.4, reset, 'aaaa1111', path), file);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /^5h 23% \(resets \d\d:\d\d\) \| 7d 41% \(resets [A-Z][a-z]{2} \d\d:\d\d\)\n$/);
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual([saved.five_hour.seen_at, saved.read_from], [seenAt, from], String(path));
    }
  });

  it('a FIFO transcript path: a line within 3 s, exit 0', { skip: spawnSync('mkfifo', ['--help']).error !== undefined }, () => {
    const fifo = join(scratch, 'fifo.jsonl');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    const result = spawnSync(process.execPath, [SCRIPT], { input: input(23.4, nowS() + 2 * H, 'aaaa1111', fifo), encoding: 'utf8', timeout: 3000, env: { ...process.env, CLAUDE_USAGE_FILE: freshFile() } });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^5h 23% /);
  });

  it('puts the project folder first, a worktree name after it (W63)', () => {
    const reset = nowS() + 2 * H;
    const at = (where) => run(JSON.stringify({ ...JSON.parse(input(23.4, reset)), ...where }), freshFile()).stdout;
    const cases = [
      [{ workspace: { project_dir: '/home/u/code/selfhost-blueprint' }, cwd: '/home/u/code/other' }, 'selfhost-blueprint | 5h 23%'],
      [{ cwd: '/home/u/code/Tora/' }, 'Tora | 5h 23%'],
      [{ workspace: { project_dir: '/home/u/code/selfhost-blueprint/.claude/worktrees/g33-base' } }, 'selfhost-blueprint wt:g33-base | 5h 23%'],
      // A session that moves into a worktree, or back out of one, mid-way.
      [{ workspace: { project_dir: '/home/u/p', current_dir: '/home/u/p/.claude/worktrees/w37/tools' } }, 'p wt:w37 | 5h 23%'],
      [{ workspace: { project_dir: '/home/u/p' }, cwd: '/home/u/p/.claude/worktrees/x' }, 'p wt:x | 5h 23%'],
      [{ workspace: { project_dir: '/home/u/p/.claude/worktrees/g33', current_dir: '/home/u/p' } }, 'p | 5h 23%'],
      [{ workspace: { project_dir: '/home/u/p/.claude/worktrees/g33', current_dir: '/tmp' } }, 'p wt:g33 | 5h 23%'],
      // A worktree's own .claude folder deeper in the path is not the project's (fix 2 A7).
      [{ workspace: { project_dir: '/home/u/p/.claude/worktrees/g33/.claude/skills' } }, 'p wt:g33 | 5h 23%'],
      [{ cwd: '/home/u/p/.claude/worktrees/g33/.claude' }, 'p wt:g33 | 5h 23%'],
      [{ cwd: '/home/u/x\u001b[31m' }, 'x?[31m | 5h 23%'],
      [{ workspace: { project_dir: 42 } }, '5h 23%'],
    ];
    for (const [where, start] of cases) assert.ok(at(where).startsWith(`${start} (resets `), `${JSON.stringify(where)}: ${at(where)}`);
    assert.equal(run(JSON.stringify({ session_id: 'x', cwd: '/home/u/Saku' }), freshFile()).stdout, 'Saku | usage: not reported yet\n');
  });

  it('bad input: exit 0, a short line, no file', () => {
    const cases = [['{', 'usage ?'], ['', 'usage ?'], ['null', 'usage ?'], ['[]', 'usage ?'], ['{"rate_limits":"x"}', '5h ? | 7d ?']];
    for (const [text, line] of [...cases, ['{"session_id":"x"}', 'usage: not reported yet']]) {
      const file = freshFile();
      const result = run(text, file);
      assert.equal(result.status, 0, text);
      assert.equal(result.stdout, `${line}\n`, text);
      assert.equal(existsSync(file), false, text);
    }
  });

  it('a folder that cannot be written still gives a line, exit 0', () => {
    const result = run(input(23.4, nowS() + 2 * H), join(scratch, 'no-such-folder', 'usage.json'));
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^5h 23% \(resets \d\d:\d\d\) \| 7d 41% \(resets [A-Z][a-z]{2} \d\d:\d\d\) \(not saved\)\n$/);
  });

  it('beside a broken usage.mjs: usage ?, exit 0', () => {
    const dir = join(scratch, 'broken');
    mkdirSync(dir);
    copyFileSync(SCRIPT, join(dir, 'usage-statusline.mjs'));
    writeFileSync(join(dir, 'usage.mjs'), 'export const broken = ;\n');
    const result = run(input(23.4, nowS() + 2 * H), freshFile(), join(dir, 'usage-statusline.mjs'));
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'usage ?\n');
  });

  it('a stdin left open: usage ? after the wait, exit 0', { timeout: 20000 }, async () => {
    const started = Date.now();
    const result = await runAsync(null, freshFile());
    assert.deepEqual(result, { code: 0, out: 'usage ?\n' });
    assert.ok(Date.now() - started < 5000);
  });

  it('two writers: no reader sees a partial file, and the higher reading stays', { timeout: 20000 }, async () => {
    const file = freshFile();
    const reset = nowS() + 2 * H;
    assert.equal(run(input(1, reset), file).status, 0);
    const stop = `${file}.stop`;
    // A separate process, so its reads interleave with the writers' renames; its own deadline too.
    const reader = spawn(process.execPath, [
      '-e',
      `const fs = require('fs'); let reads = 0, bad = 0; const end = Date.now() + 30000;
       while (!fs.existsSync(process.argv[2]) && Date.now() < end) {
         reads += 1;
         try { const d = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); if (!d.five_hour || !d.seven_day) bad += 1; } catch { bad += 1; }
       }
       console.log(JSON.stringify({ reads, bad }));`,
      file,
      stop,
    ]);
    children.add(reader);
    let counts = '';
    reader.stdout.on('data', (chunk) => (counts += chunk));
    const readerDone = new Promise((resolve) => reader.on('close', resolve));
    try {
      for (let round = 0; round < 20; round += 1) {
        const results = await Promise.all([runAsync(input(30, reset, 'idle'), file), runAsync(input(40, reset, 'busy'), file)]);
        for (const result of results) assert.equal(result.code, 0);
      }
      writeFileSync(stop, '');
      await readerDone;
    } finally {
      writeFileSync(stop, '');
      reader.kill('SIGKILL');
    }
    const { reads, bad } = JSON.parse(counts);
    assert.ok(reads > 0);
    assert.equal(bad, 0, `${bad} of ${reads} reads saw an empty or partial file`);
    run(input(40, reset, 'busy'), file);
    run(input(30, reset, 'idle'), file);
    const last = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(last.five_hour.used_percentage, 40);
    assert.equal(last.session_id, 'idle');
  });
});

describe("the status line's task ETA (W62)", () => {
  let projects = 0;
  // A project folder with run folders; each run is [folder, eta (object or raw text), age in s].
  const project = (runs) => {
    const dir = join(scratch, `project-${(projects += 1)}`);
    mkdirSync(join(dir, '.agent-runs'), { recursive: true });
    for (const [name, eta, ageS = 0] of runs) {
      mkdirSync(join(dir, '.agent-runs', name), { recursive: true });
      const file = join(dir, '.agent-runs', name, 'eta.json');
      writeFileSync(file, typeof eta === 'string' ? eta : JSON.stringify(eta));
      const at = Date.now() / 1000 - ageS;
      utimesSync(file, at, at);
    }
    return dir;
  };
  const line = (dir, where = 'project_dir') => {
    const base = JSON.parse(input(23.4, nowS() + 2 * H));
    const at = where === 'project_dir' ? { workspace: { project_dir: dir } } : { cwd: dir };
    const result = run(JSON.stringify({ ...base, ...at }), freshFile());
    assert.equal(result.status, 0);
    return result.stdout;
  };
  const name = (dir) => dir.split('/').at(-1);
  // TZ is UTC for every child (top of the file), so the clock text is the UTC one.
  const today = new Date();
  today.setUTCHours(23, 59, 0, 0);
  const tomorrow = new Date(today.getTime() + 3 * H * 1000 + 4 * 60 * 1000);
  const dm = `${String(tomorrow.getUTCDate()).padStart(2, '0')}/${String(tomorrow.getUTCMonth() + 1).padStart(2, '0')}`;
  const eta = (task, finish, more = {}) => ({ task, stage: 'review 1', finish, paused: null, done: false, updated: new Date().toISOString(), ...more });

  it('shows the task and its finish after the project name; the date only when not today', () => {
    const dir = project([['2026-12-01-w62-eta', eta('w62-eta', today.toISOString())]]);
    assert.ok(line(dir).startsWith(`${name(dir)} | w62-eta ~23:59 | 5h 23% (resets `), line(dir));
    const later = project([['2026-12-01-w62-eta', eta('w62-eta', tomorrow.toISOString().replace('Z', '+00:00'))]]);
    assert.ok(line(later, 'cwd').startsWith(`${name(later)} | w62-eta ~03:03 ${dm} | 5h 23%`), line(later, 'cwd'));
    const offset = project([['2026-12-01-w62-eta', eta('w62-eta', '2026-12-01T14:00:00+09:00')]]);
    assert.match(line(offset), /\| w62-eta ~05:00( 01\/12)? \| 5h 23%/);
  });

  it('paused, or no readable finish: says so, never a made-up time', () => {
    const cases = [
      [eta('t', today.toISOString(), { paused: 'usage 5h until 15:20' }), 't paused'],
      [eta('t', null), 't ~?'],
      [eta('t', 'soon'), 't ~?'],
      [eta('t', 1767225600), 't ~?'],
      [{ task: 't' }, 't ~?'],
      [eta('t\u001b[31m', today.toISOString()), 't?[31m ~23:59'],
      [eta('x'.repeat(60), today.toISOString()), `${'x'.repeat(40)} ~23:59`],
    ];
    for (const [file, shown] of cases) {
      const dir = project([['2026-12-01-t', file]]);
      assert.ok(line(dir).startsWith(`${name(dir)} | ${shown} | 5h 23%`), `${JSON.stringify(file)}: ${line(dir)}`);
    }
  });

  it('the newest unfinished file by time wins; done, stale, unparsable and taskless ones are skipped', () => {
    const dir = project([
      ['2026-12-01-a-newest-done', eta('done-one', today.toISOString(), { done: true }), 10],
      ['2026-12-01-b-half-written', '{"task":"half', 20],
      ['2026-12-01-c-no-task', eta(42, today.toISOString()), 30],
      ['2026-11-01-d-old-name-new-file', eta('picked', today.toISOString()), 40],
      ['2026-12-01-e-older', eta('older', today.toISOString()), 50],
      ['2026-12-01-f-array', '[]', 5],
    ]);
    assert.ok(line(dir).startsWith(`${name(dir)} | picked ~23:59 | 5h`), line(dir));
    const stale = project([['2026-12-01-stale', eta('stale', today.toISOString()), 25 * H]]);
    assert.ok(line(stale).startsWith(`${name(stale)} | 5h 23%`), line(stale));
  });

  it('no run folders, odd entries or a huge file: no task, the line as before, exit 0', () => {
    const none = join(scratch, `project-${(projects += 1)}`);
    mkdirSync(none);
    const asFile = join(scratch, `project-${(projects += 1)}`);
    mkdirSync(asFile);
    writeFileSync(join(asFile, '.agent-runs'), 'not a folder');
    const odd = project([]);
    mkdirSync(join(odd, '.agent-runs', 'x', 'eta.json'), { recursive: true });
    writeFileSync(join(odd, '.agent-runs', 'handoff.md'), 'x');
    const huge = project([['2026-12-01-huge', JSON.stringify({ ...eta('huge', today.toISOString()), pad: 'x'.repeat(5000) })]]);
    for (const dir of [none, asFile, odd, huge, join(scratch, 'no-such-project')]) {
      assert.ok(line(dir).startsWith(`${name(dir)} | 5h 23% (resets `), line(dir));
    }
    const saku = project([['2026-12-01-t', eta('t', today.toISOString())]]);
    assert.equal(run(JSON.stringify({ session_id: 'x', cwd: saku }), freshFile()).stdout, `${name(saku)} | t ~23:59 | usage: not reported yet\n`);
  });

  it('reads only the 64 last run folders by name', () => {
    const runs = Array.from({ length: 64 }, (_, i) => [`2026-12-${String((i % 28) + 1).padStart(2, '0')}-r${String(i).padStart(2, '0')}`, '{}']);
    const dir = project([['2026-01-01-first', eta('first', today.toISOString())], ...runs]);
    assert.ok(line(dir).startsWith(`${name(dir)} | 5h 23%`), line(dir));
    const fewer = project([['2026-01-01-first', eta('first', today.toISOString())], ...runs.slice(1)]);
    assert.ok(line(fewer).startsWith(`${name(fewer)} | first ~23:59 | 5h 23%`), line(fewer));
  });
});
