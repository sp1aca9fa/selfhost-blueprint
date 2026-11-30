import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// No test may reach the real usage file: home, config folder and override point at scratch before
// any test runs (each test file is its own process), and every call below passes its own file.
const scratch = mkdtempSync(join(tmpdir(), 'usage-test-'));
Object.assign(process.env, { HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, 'config'), CLAUDE_USAGE_FILE: join(scratch, 'env-usage.json'), TZ: 'UTC' });
after(() => rmSync(scratch, { recursive: true, force: true }));

const { STALE_AFTER_S, WINDOWS, assess, checkWindow, dataTime, describeUsage, recordStatus, usageFile } = await import('./usage.mjs');
const SCRIPT = fileURLToPath(new URL('./usage.mjs', import.meta.url));

const [H, D] = [3600, 86400];
const NOW = 1_795_894_000; // 2026-11-28 19:26:40 UTC
const [FIVE, SEVEN] = WINDOWS;
const win = (pct, resetsAt, seen) => ({ used_percentage: pct, resets_at: resetsAt, ...(seen !== undefined && { seen_at: seen }) });
const status = (five, seven, session = 'aaaa1111', transcript = undefined) => ({
  session_id: session,
  ...(transcript && { transcript_path: transcript }),
  rate_limits: { ...(five && { five_hour: five }), ...(seven && { seven_day: seven }) },
});
let count = 0;
// A transcript file whose mtime is the session's last activity.
const transcript = (mtimeS) => {
  const path = join(scratch, `transcript-${(count += 1)}.jsonl`);
  writeFileSync(path, '{}\n');
  utimesSync(path, mtimeS, mtimeS);
  return path;
};
const freshFile = () => {
  const dir = join(scratch, `case-${(count += 1)}`);
  mkdirSync(dir);
  return join(dir, 'usage.json');
};
const stored = (file) => JSON.parse(readFileSync(file, 'utf8'));
const record = (file, nowS, input) => recordStatus(input, { file, nowS, timeZone: 'UTC' });
const fileWith = (data) => {
  const file = freshFile();
  writeFileSync(file, JSON.stringify({ version: 1, session_id: 'aaaa1111', ...data }));
  return file;
};

describe('checking a window', () => {
  it('keeps a valid window as given, a percent over 100 included', () => {
    assert.deepEqual(checkWindow(win(23.4, NOW + 2 * H), FIVE, NOW), { window: win(23.4, NOW + 2 * H) });
    assert.deepEqual(checkWindow(win(100.5, NOW + H), FIVE, NOW).window, win(100.5, NOW + H));
  });

  it('gives a reason, never a value, for a missing or malformed window', () => {
    assert.equal(checkWindow(undefined, FIVE, NOW).why, 'not reported');
    assert.equal(checkWindow(null, FIVE, NOW).why, 'not reported');
    for (const raw of [win('50', NOW + H), win(-1, NOW + H), win(NaN, NOW + H), win(Infinity, NOW + H), win(5, `${NOW + H}`), [], 5, 'x', {}]) {
      assert.equal(checkWindow(raw, FIVE, NOW).why, 'malformed', JSON.stringify(raw));
    }
  });

  it('a reset at or before now has passed', () => {
    assert.equal(checkWindow(win(20, NOW), FIVE, NOW).why, 'reset passed');
    assert.equal(checkWindow(win(20, NOW - 60), SEVEN, NOW).why, 'reset passed');
  });

  it('a reset in milliseconds is out of range; up to twice the length is in range', () => {
    assert.equal(checkWindow(win(20, NOW * 1000), SEVEN, NOW).why, 'out of range');
    assert.equal(checkWindow(win(20, NOW + 10 * H + 1), FIVE, NOW).why, 'out of range');
    assert.ok(checkWindow(win(20, NOW + 10 * H), FIVE, NOW).window);
    assert.ok(checkWindow(win(20, NOW + 14 * D), SEVEN, NOW).window);
  });
});

describe('recording a status line', () => {
  it('writes both windows as given, the read time and the session id', () => {
    const file = freshFile();
    const out = record(file, NOW + 0.7, status(win(23.4, NOW + 2 * H), win(41, NOW + 3 * D)));
    assert.deepEqual(out, { line: '5h 23% (resets 21:26) | 7d 41%', saved: true });
    const expected = { version: 1, read_at: NOW, session_id: 'aaaa1111', five_hour: win(23.4, NOW + 2 * H, NOW) };
    assert.deepEqual(stored(file), { ...expected, seven_day: win(41, NOW + 3 * D, NOW) });
  });

  it('a window missing from the input is not written', () => {
    const file = freshFile();
    assert.equal(record(file, NOW, status(null, win(41, NOW + 3 * D))).line, '5h ? | 7d 41%');
    assert.equal('five_hour' in stored(file), false);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /"used_percentage":0/);
  });

  it('an idle session cannot lower the same window; a higher reading raises it', () => {
    const file = freshFile();
    record(file, NOW, status(win(85, NOW + 2 * H), win(60, NOW + 3 * D), 'busy'));
    const idle = record(file, NOW + 60, status(win(40, NOW + 2 * H + 30), win(20, NOW + 3 * D), 'idle', transcript(NOW - H)));
    assert.equal(idle.line.slice(0, 7), '5h 85% ');
    const windows = { five_hour: win(85, NOW + 2 * H, NOW), seven_day: win(60, NOW + 3 * D, NOW) };
    assert.deepEqual(stored(file), { version: 1, read_at: NOW + 60, session_id: 'idle', ...windows });
    record(file, NOW + 120, status(win(87, NOW + 2 * H), null, 'busy'));
    assert.equal(stored(file).five_hour.used_percentage, 87);
  });

  it('a newer lower reading of the same window replaces a higher one (W67: plan change)', () => {
    const file = freshFile();
    record(file, NOW, status(win(30, NOW + 2 * H), win(26, NOW + 3 * D), 'old', transcript(NOW - 60)));
    record(file, NOW + 60, status(win(4, NOW + 2 * H), win(0, NOW + 3 * D + 60), 'new', transcript(NOW + 30)));
    assert.deepEqual(stored(file).seven_day, win(0, NOW + 3 * D + 60, NOW + 30));
    assert.equal(stored(file).five_hour.used_percentage, 4);
    // The older session's resent reading does not bring the old high back; an equal time keeps the higher.
    record(file, NOW + 120, status(win(30, NOW + 2 * H), win(26, NOW + 3 * D), 'old', transcript(NOW - 60)));
    assert.equal(stored(file).seven_day.used_percentage, 0);
    record(file, NOW + 180, status(null, win(5, NOW + 3 * D), 'tie', transcript(NOW + 30)));
    assert.equal(stored(file).seven_day.used_percentage, 5);
    record(file, NOW + 240, status(null, win(2, NOW + 3 * D), 'tie', transcript(NOW + 30)));
    assert.equal(stored(file).seven_day.used_percentage, 5);
  });

  it('a newer reading of another instance takes the input, a leaked window included', () => {
    const file = fileWith({ read_at: NOW - 60, seven_day: win(10, NOW + 6.9 * D, NOW - 60) });
    assert.equal(record(file, NOW, status(null, win(90, NOW + 2 * D), 'aaaa1111', transcript(NOW - 5))).line, '5h ? | 7d 90%');
    assert.deepEqual(stored(file).seven_day, win(90, NOW + 2 * D, NOW - 5));
    for (const seen of [undefined, NOW + 500]) {
      // No seen_at, or one in the future: the oldest, so even a day-old transcript replaces it.
      const leaked = fileWith({ read_at: NOW - 60, five_hour: win(99, NOW + 4.5 * H, seen) });
      record(leaked, NOW, status(win(20, NOW + 2 * H), null, 'aaaa1111', transcript(NOW - D)));
      assert.deepEqual(stored(leaked).five_hour, win(20, NOW + 2 * H, NOW - D));
    }
  });

  it("an idle session's older reading of another instance does not replace a newer one", () => {
    const file = freshFile();
    record(file, NOW, status(null, win(90, NOW + 3 * D + 2 * H), 'busy', transcript(NOW - 30)));
    const idle = status(null, win(40, NOW + 3 * D), 'idle', transcript(NOW - H));
    for (const minute of [1, 2, 3]) assert.equal(record(file, NOW + 60 * minute, idle).line, '5h ? | 7d 90%');
    assert.deepEqual(stored(file).seven_day, win(90, NOW + 3 * D + 2 * H, NOW - 30));
    record(file, NOW + 240, status(null, win(40, NOW + 3 * D), 'idle', transcript(NOW + 200)));
    assert.deepEqual(stored(file).seven_day, win(40, NOW + 3 * D, NOW + 200));
  });

  it('a window the input lacks keeps the stored one', () => {
    const file = fileWith({ read_at: NOW - 60, five_hour: win(50, NOW + H) });
    record(file, NOW, status(null, win(41, NOW + 3 * D)));
    assert.deepEqual(stored(file).five_hour, win(50, NOW + H));
  });

  it('dates a reading by its transcript mtime, at most now; now with no path or a failed stat', () => {
    assert.equal(dataTime(transcript(NOW - H), NOW), NOW - H);
    assert.equal(dataTime(transcript(NOW + H), NOW), NOW);
    for (const path of [undefined, '', 42, join(scratch, 'no-transcript.jsonl'), join(transcript(NOW - H), 'x')]) {
      assert.equal(dataTime(path, NOW), NOW, String(path));
    }
    const locked = transcript(NOW - H);
    chmodSync(locked, 0); // stat only: a transcript that cannot be read still gives its mtime
    assert.equal(dataTime(locked, NOW), NOW - H);
  });

  it('a stored window past its reset is dropped, and so is an input window past its reset', () => {
    const file = fileWith({ read_at: NOW - 2 * H, five_hour: win(97, NOW - 60) });
    record(file, NOW, status(win(30, NOW - 1), win(41, NOW + 3 * D)));
    assert.equal('five_hour' in stored(file), false);
  });

  it('no valid input window writes nothing', () => {
    const file = fileWith({ read_at: NOW - 60, five_hour: win(50, NOW + H) });
    const before = readFileSync(file, 'utf8');
    assert.deepEqual(record(file, NOW, status(win('x', NOW + H), win(41, NOW * 1000))), { line: '5h ? | 7d ?', saved: false });
    assert.deepEqual(record(file, NOW, { session_id: 'x' }), { line: 'usage: not reported yet', saved: false });
    assert.deepEqual(record(file, NOW, { rate_limits: 'x' }), { line: '5h ? | 7d ?', saved: false });
    for (const input of [null, [], 'text', 5]) assert.deepEqual(record(file, NOW, input), { line: 'usage ?', saved: false });
    assert.equal(readFileSync(file, 'utf8'), before);
    const none = freshFile();
    record(none, NOW, { session_id: 'x' });
    assert.equal(existsSync(none), false);
  });

  it('a session id that is not a plain id is written as null', () => {
    for (const id of [42, 'has space', 'x'.repeat(129), '\u001b[31m']) {
      const file = freshFile();
      record(file, NOW, status(win(5, NOW + H), null, id));
      assert.equal(stored(file).session_id, null);
    }
  });

  it('an unreadable or other-version file is replaced', () => {
    for (const text of ['{', JSON.stringify({ version: 2, read_at: NOW, five_hour: win(99, NOW + H) })]) {
      const file = freshFile();
      writeFileSync(file, text);
      record(file, NOW, status(win(5, NOW + H), null));
      assert.deepEqual(stored(file).five_hour, win(5, NOW + H, NOW));
    }
  });

  it('throws without a file, so no default path is ever written by a test', () => {
    assert.throws(() => recordStatus(status(win(5, NOW + H), null), { nowS: NOW }), /path required/);
    assert.throws(() => assess(undefined, NOW), /path required/);
  });
});

describe('writing atomically', () => {
  it('replaces the file by rename (new inode) and leaves no temp file', () => {
    const file = fileWith({ read_at: NOW - 60, five_hour: win(5, NOW + H) });
    const before = statSync(file).ino;
    record(file, NOW, status(win(6, NOW + H), null));
    assert.notEqual(statSync(file).ino, before);
    assert.deepEqual(readdirSync(join(file, '..')), ['usage.json']);
  });

  it('an unwritable folder leaves the old file unchanged and says not saved', { skip: process.getuid?.() === 0 }, () => {
    const file = fileWith({ read_at: NOW - 60, five_hour: win(5, NOW + H) });
    const before = readFileSync(file, 'utf8');
    chmodSync(join(file, '..'), 0o500);
    try {
      assert.deepEqual(record(file, NOW, status(win(6, NOW + H), null)), { line: '5h 6% (resets 20:26) | 7d ? (not saved)', saved: false });
    } finally {
      chmodSync(join(file, '..'), 0o700);
    }
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.deepEqual(readdirSync(join(file, '..')), ['usage.json']);
  });
});

describe('reading the file', () => {
  const both = { five_hour: win(23.4, NOW + 2 * H), seven_day: win(41, NOW + 3 * D) };

  it('gives both windows, the age and a summary', () => {
    assert.deepEqual(assess(fileWith({ read_at: NOW - 120, ...both }), NOW), {
      fiveHour: { pct: 23.4, resetsAt: '2026-11-28T21:26:40.000Z' },
      sevenDay: { pct: 41, resetsAt: '2026-12-01T19:26:40.000Z' },
      ageSeconds: 120,
      stale: false,
      summary: '5h 23.4% 7d 41% age 2m',
    });
  });

  it(`${STALE_AFTER_S} s is not stale, one more is, and the windows are still given`, () => {
    const fresh = assess(fileWith({ read_at: NOW - 600, ...both }), NOW);
    assert.deepEqual([fresh.stale, fresh.summary], [false, '5h 23.4% 7d 41% age 10m']);
    const old = assess(fileWith({ read_at: NOW - 601, ...both }), NOW);
    assert.deepEqual([old.stale, old.summary], [true, '5h 23.4% 7d 41% age 10m stale']);
    assert.equal(old.fiveHour.pct, 23.4);
    const future = assess(fileWith({ read_at: NOW + 5, ...both }), NOW);
    assert.deepEqual([future.stale, future.summary], [true, '5h 23.4% 7d 41% age in the future stale']);
  });

  it('a passed reset is null and stale, never 0', () => {
    const out = assess(fileWith({ read_at: NOW - 60, five_hour: win(97, NOW - 60), seven_day: both.seven_day }), NOW);
    assert.equal(out.fiveHour, null);
    assert.equal(out.stale, true);
    assert.equal(out.summary, '5h unknown (reset passed) 7d 41% age 1m stale');
  });

  it('a missing window is null, never 0, and not stale by itself', () => {
    const out = assess(fileWith({ read_at: NOW - 60, five_hour: both.five_hour }), NOW);
    assert.equal(out.sevenDay, null);
    assert.equal(out.stale, false);
    assert.doesNotMatch(JSON.stringify(out), /"pct":0/);
  });

  it('no file, an unreadable one or another version: all unknown and stale', () => {
    const missing = join(scratch, 'none', 'usage.json');
    const bad = freshFile();
    writeFileSync(bad, 'not json');
    const cases = [
      [missing, 'no file'],
      [bad, 'unreadable file'],
      [fileWith({ version: 2, read_at: NOW, ...both }), 'unreadable file'],
      [fileWith({ read_at: 'soon', ...both }), 'unreadable file'],
    ];
    for (const [file, why] of cases) {
      assert.deepEqual(assess(file, NOW), { fiveHour: null, sevenDay: null, ageSeconds: null, stale: true, summary: `unknown (${why}) stale` });
    }
  });

  it('prints the path, the age and each window for the owner', () => {
    const file = fileWith({ read_at: NOW - 840, five_hour: win(97, NOW - 60), seven_day: both.seven_day });
    assert.deepEqual(describeUsage(file, NOW, 'UTC'), [
      `${file.replace(scratch, '~')}, read 14 min ago (session aaaa1111): stale (no session has reported for 14 min)`,
      '5-hour: unknown (reset at 19:25 passed)',
      'Weekly: 41% used, resets Tue 1 Dec 19:26',
    ]);
    assert.deepEqual(describeUsage(join(scratch, 'none.json'), NOW, 'UTC'), ['No usage file at ~/none.json: usage unknown (stale).']);
  });
});

describe('the command', () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  it('resolves its path inside scratch here: override, then config folder, then home', () => {
    assert.equal(usageFile(), join(scratch, 'env-usage.json'));
    assert.equal(usageFile({ CLAUDE_CONFIG_DIR: join(scratch, 'c') }), join(scratch, 'c', 'usage.json'));
    assert.equal(usageFile({}), join(scratch, '.claude', 'usage.json'));
    assert.match(run().stdout, /^No usage file at ~\/env-usage\.json/);
  });

  it('--json prints the assessment; no file still exits 0', () => {
    const none = run('--json');
    assert.equal(none.status, 0);
    assert.deepEqual(JSON.parse(none.stdout), { fiveHour: null, sevenDay: null, ageSeconds: null, stale: true, summary: 'unknown (no file) stale' });
    const nowS = Math.floor(Date.now() / 1000);
    writeFileSync(process.env.CLAUDE_USAGE_FILE, JSON.stringify({ version: 1, read_at: nowS, five_hour: win(12, nowS + H) }));
    const out = JSON.parse(run('--json').stdout);
    assert.equal(out.fiveHour.pct, 12);
    assert.equal(out.sevenDay, null);
    assert.equal(out.stale, false);
    rmSync(process.env.CLAUDE_USAGE_FILE);
  });

  it('an unknown argument exits 2', () => {
    assert.equal(run('--bogus').status, 2);
    assert.equal(run('--json', 'x').status, 2);
  });

  it('runs through a symlinked folder', () => {
    const linked = join(scratch, 'linked-tools');
    symlinkSync(dirname(SCRIPT), linked);
    const out = spawnSync(process.execPath, [join(linked, 'usage.mjs'), '--json'], { encoding: 'utf8' });
    assert.equal(out.status, 0);
    assert.equal(JSON.parse(out.stdout).summary, 'unknown (no file) stale');
  });
});
