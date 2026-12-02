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
    // It prints `ready` after its first read and the writers start only then, so `reads > 0` never
    // depends on how fast it starts under load (W72).
    const reader = spawn(process.execPath, [
      '-e',
      `const fs = require('fs'); let reads = 0, bad = 0; const end = Date.now() + 30000;
       const read = () => {
         reads += 1;
         try { const d = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); if (!d.five_hour || !d.seven_day) bad += 1; } catch { bad += 1; }
       };
       read();
       fs.writeSync(1, 'ready\\n');
       while (!fs.existsSync(process.argv[2]) && Date.now() < end) read();
       console.log(JSON.stringify({ reads, bad }));`,
      file,
      stop,
    ]);
    children.add(reader);
    let counts = '';
    reader.stdout.on('data', (chunk) => (counts += chunk));
    const readerDone = new Promise((resolve) => reader.on('close', resolve));
    const readerReady = new Promise((resolve) => {
      reader.stdout.on('data', () => counts.startsWith('ready\n') && resolve());
      reader.on('close', resolve);
    });
    try {
      await readerReady;
      assert.ok(counts.startsWith('ready\n'), `the reader stopped before its first read: ${counts}`);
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
    const { reads, bad } = JSON.parse(counts.slice('ready\n'.length));
    assert.ok(reads > 0);
    assert.equal(bad, 0, `${bad} of ${reads} reads saw an empty or partial file`);
    // No transcript, so neither reading is dated (`seen_at` absent): equal data times, and in one
    // window the higher percent stays whatever the clock reads between the two runs. Code that
    // dated an undated input by the clock's whole second (main at 48f8e3d) let the later 30 win
    // whenever the two runs straddled a second (W72); the `seen_at` check makes that fail every time.
    const line = /^5h 40% \(resets \d\d:\d\d\) \| 7d 41% \(resets [A-Z][a-z]{2} \d\d:\d\d\)\n$/;
    for (const [pct, session] of [[40, 'busy'], [30, 'idle']]) {
      const result = run(input(pct, reset, session), file);
      assert.equal(result.status, 0, session);
      assert.match(result.stdout, line, session);
    }
    const last = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(last.five_hour.seen_at, undefined);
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
  // The line for a session in `dir`: its id `session` (null: none), its 5-hour pct, or `limits` in
  // place of the usual rate_limits.
  const line = (dir, { where = 'project_dir', pct = 23.4, session = 'aaaa1111', limits } = {}) => {
    const base = JSON.parse(input(pct, nowS() + 2 * H, session));
    if (session === null) delete base.session_id;
    if (limits !== undefined) base.rate_limits = limits;
    const at = where === 'project_dir' ? { workspace: { project_dir: dir } } : { cwd: dir };
    const result = run(JSON.stringify({ ...base, ...at }), freshFile());
    assert.equal(result.status, 0);
    return result.stdout;
  };
  const name = (dir) => dir.split('/').at(-1);
  // TZ is UTC for every child (top of the file), so the clock text is the UTC one. A fixed far
  // finish keeps the text the same whatever day the tests run (review 1, item 9).
  const FAR = '2099-01-02T03:04:00Z';
  const FAR_SHOWN = '~03:04 02/01';
  const eta = (task, finish, more = {}) => ({ task, stage: 'review 1', finish, paused: null, done: false, updated: new Date().toISOString(), ...more });
  // The text for a finish relative to now, worked out at assert time from the clock before and
  // after the run (either passes), so a run crossing 00:00 UTC cannot fail (review 1, item 9).
  const pad = (n) => String(n).padStart(2, '0');
  const shownAt = (finishMs, nowMs) => {
    const f = new Date(finishMs);
    const today = f.toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
    return `~${pad(f.getUTCHours())}:${pad(f.getUTCMinutes())}${today ? '' : ` ${pad(f.getUTCDate())}/${pad(f.getUTCMonth() + 1)}`}${finishMs < nowMs ? ' late' : ''}`;
  };
  const relative = (task, offsetMs) => {
    const finishMs = Math.floor((Date.now() + offsetMs) / 60000) * 60000;
    const dir = project([['2026-12-01-t', eta(task, new Date(finishMs).toISOString())]]);
    const before = Date.now();
    const out = line(dir);
    const after = Date.now();
    const shown = [shownAt(finishMs, before), shownAt(finishMs, after)];
    assert.ok(shown.some((s) => out.startsWith(`${name(dir)} | ${task} ${s} | 5h 23%`)), `${shown}: ${out}`);
    return out;
  };

  it('shows the task and its finish after the project name; the date only when not today', () => {
    assert.doesNotMatch(relative('w62-eta', 2 * 60 * 1000), / late /);
    const later = project([['2026-12-01-w62-eta', eta('w62-eta', FAR.replace('Z', '+00:00'))]]);
    assert.ok(line(later, { where: 'cwd' }).startsWith(`${name(later)} | w62-eta ${FAR_SHOWN} | 5h 23%`), line(later, { where: 'cwd' }));
    const offset = project([['2026-12-01-w62-eta', eta('w62-eta', '2099-12-01T14:00:00+09:00')]]);
    assert.match(line(offset), /\| w62-eta ~05:00 01\/12 \| 5h 23%/);
  });

  it('a finish that has passed says late (review 1, item 4)', () => {
    assert.match(relative('t', -2 * 3600 * 1000), / late \| 5h/);
    assert.match(relative('t', -61 * 1000), / late \| 5h/);
    const past = project([['2026-12-01-t', eta('t', '2026-12-01T14:00:00+09:00')]]);
    assert.match(line(past), /\| t ~05:00( 01\/12)? late \| 5h 23%/);
  });

  it('paused, or no readable finish: says so, never a made-up time', () => {
    const cases = [
      [eta('t', FAR, { paused: 'usage 5h until 15:20' }), 't paused'],
      [eta('t', '2000-01-01T00:00:00Z', { paused: 'owner' }), 't paused'],
      [eta('t', null), 't ~?'],
      [eta('t', 'soon'), 't ~?'],
      [eta('t', 1767225600), 't ~?'],
      [{ task: 't' }, 't ~?'],
      [eta('t\u001b[31m', FAR), `t?[31m ${FAR_SHOWN}`],
      [eta('x'.repeat(60), FAR), `${'x'.repeat(40)} ${FAR_SHOWN}`],
    ];
    for (const [file, shown] of cases) {
      const dir = project([['2026-12-01-t', file]]);
      assert.ok(line(dir).startsWith(`${name(dir)} | ${shown} | 5h 23%`), `${JSON.stringify(file)}: ${line(dir)}`);
    }
  });

  it('a window at 100% shows paused; an unknown or reset one does not (review 1, item 3)', () => {
    const dir = project([['2026-12-01-t', eta('t', FAR)]]);
    assert.ok(line(dir, { pct: 100 }).startsWith(`${name(dir)} | t paused | 5h 100%`), line(dir, { pct: 100 }));
    assert.ok(line(dir, { pct: 130 }).startsWith(`${name(dir)} | t paused | `), line(dir, { pct: 130 }));
    const weekly = { five_hour: { used_percentage: 10, resets_at: nowS() + H }, seven_day: { used_percentage: 100, resets_at: nowS() + 86400 } };
    assert.ok(line(dir, { limits: weekly }).startsWith(`${name(dir)} | t paused | 5h 10%`), line(dir, { limits: weekly }));
    assert.ok(line(dir, { pct: 99.9 }).startsWith(`${name(dir)} | t ${FAR_SHOWN} | `), line(dir, { pct: 99.9 }));
    const unknown = [
      { five_hour: { used_percentage: 100, resets_at: nowS() - 60 } },
      { five_hour: { used_percentage: 100 } },
      { five_hour: { used_percentage: '100', resets_at: nowS() + H } },
      { five_hour: { used_percentage: 100, resets_at: nowS() + 30 * 86400 } },
      'x',
      null,
    ];
    for (const limits of unknown) assert.ok(line(dir, { limits }).startsWith(`${name(dir)} | t ${FAR_SHOWN} | `), `${JSON.stringify(limits)}: ${line(dir, { limits })}`);
    const done = project([['2026-12-01-t', eta('t', FAR, { done: true })]]);
    assert.ok(line(done, { pct: 100 }).startsWith(`${name(done)} | 5h 100%`), line(done, { pct: 100 }));
  });

  it('the newest readable file by time decides; half-written, stale and taskless ones are skipped', () => {
    const dir = project([
      ['2026-12-01-b-half-written', '{"task":"half', 20],
      ['2026-12-01-c-no-task', eta(42, FAR), 30],
      ['2026-11-01-d-old-name-new-file', eta('picked', FAR), 40],
      ['2026-12-01-e-older', eta('older', FAR), 50],
      ['2026-12-01-f-array', '[]', 5],
    ]);
    assert.ok(line(dir).startsWith(`${name(dir)} | picked ${FAR_SHOWN} | 5h`), line(dir));
    const stale = project([['2026-12-01-stale', eta('stale', FAR), 25 * H]]);
    assert.ok(line(stale).startsWith(`${name(stale)} | 5h 23%`), line(stale));
  });

  it('a newest file that is done shows no task, never an older unfinished one (review 1, item 1)', () => {
    const dir = project([
      ['2026-12-01-a-newest-done', eta('done-one', FAR, { done: true }), 10],
      ['2026-12-01-b-half-written', '{"task":"half', 5],
      ['2026-11-30-old-crashed', eta('old-crashed', '2026-12-01T14:00:00+09:00'), 3 * H],
    ]);
    assert.ok(line(dir).startsWith(`${name(dir)} | 5h 23%`), line(dir));
  });

  it("this session's newest file decides, else the newest one (review 1, item 2)", () => {
    const mine = 'aaaa1111';
    const other = 'bbbb2222';
    const dir = project([
      ['2026-12-01-other', eta('other', FAR, { session: other }), 10],
      ['2026-12-01-mine', eta('mine', FAR, { session: mine }), 20],
      ['2026-12-01-mine-older', eta('mine-older', FAR, { session: mine }), 30],
    ]);
    assert.ok(line(dir, { session: mine }).startsWith(`${name(dir)} | mine ${FAR_SHOWN} | `), line(dir, { session: mine }));
    assert.ok(line(dir, { session: other }).startsWith(`${name(dir)} | other ${FAR_SHOWN} | `), line(dir, { session: other }));
    assert.ok(line(dir, { session: 'cccc3333' }).startsWith(`${name(dir)} | other ${FAR_SHOWN} | `), line(dir, { session: 'cccc3333' }));
    assert.ok(line(dir, { session: null }).startsWith(`${name(dir)} | other ${FAR_SHOWN} | `), line(dir, { session: null }));
    const finished = project([
      ['2026-12-01-other', eta('other', FAR, { session: other }), 10],
      ['2026-12-01-mine', eta('mine', FAR, { session: mine, done: true }), 20],
    ]);
    assert.ok(line(finished, { session: mine }).startsWith(`${name(finished)} | 5h 23%`), line(finished, { session: mine }));
    const odd = project([['2026-12-01-odd', eta('odd', FAR, { session: 42 }), 10]]);
    assert.ok(line(odd, { session: mine }).startsWith(`${name(odd)} | odd ${FAR_SHOWN} | `), line(odd, { session: mine }));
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
    const huge = project([['2026-12-01-huge', JSON.stringify({ ...eta('huge', FAR), pad: 'x'.repeat(5000) })]]);
    for (const dir of [none, asFile, odd, huge, join(scratch, 'no-such-project')]) {
      assert.ok(line(dir).startsWith(`${name(dir)} | 5h 23% (resets `), line(dir));
    }
    const saku = project([['2026-12-01-t', eta('t', FAR)]]);
    assert.equal(run(JSON.stringify({ session_id: 'x', cwd: saku }), freshFile()).stdout, `${name(saku)} | t ${FAR_SHOWN} | usage: not reported yet\n`);
  });

  it('reads only the 64 last run folders by name', () => {
    const runs = Array.from({ length: 64 }, (_, i) => [`2026-12-${String((i % 28) + 1).padStart(2, '0')}-r${String(i).padStart(2, '0')}`, '{}']);
    const dir = project([['2026-01-01-first', eta('first', FAR)], ...runs]);
    assert.ok(line(dir).startsWith(`${name(dir)} | 5h 23%`), line(dir));
    const fewer = project([['2026-01-01-first', eta('first', FAR)], ...runs.slice(1)]);
    assert.ok(line(fewer).startsWith(`${name(fewer)} | first ${FAR_SHOWN} | 5h 23%`), line(fewer));
  });
});
