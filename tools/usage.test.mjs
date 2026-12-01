import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// No test may reach the real usage file: home, config folder and override point at scratch before
// any test runs (each test file is its own process), and every call below passes its own file. The
// own session id is fixed too, so the running session's never decides a test.
const scratch = mkdtempSync(join(tmpdir(), 'usage-test-'));
Object.assign(process.env, { HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, 'config'), CLAUDE_USAGE_FILE: join(scratch, 'env-usage.json'), TZ: 'UTC', CLAUDE_CODE_SESSION_ID: 'aaaa1111' });
after(() => rmSync(scratch, { recursive: true, force: true }));

const { STALE_AFTER_S, TAIL_BYTES, WINDOWS, WRITE_WAIT_MS, assess, assessWaiting, checkWindow, dataTime, describeUsage, otherAgents, recordStatus, statusText, usageFile } =
  await import('./usage.mjs');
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
// Transcript lines as Claude Code writes them (only `type`, `timestamp` and `message.model` count).
const iso = (s) => new Date(s * 1000).toISOString();
const reply = (s, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', timestamp: iso(s), message: { role: 'assistant', model } });
const META = JSON.stringify({ type: 'summary', summary: 'a title' });
const transcriptOf = (lines, end = '\n') => {
  const path = join(scratch, `transcript-${(count += 1)}.jsonl`);
  writeFileSync(path, lines.join('\n') + end);
  utimesSync(path, NOW, NOW); // the mtime never counts
  return path;
};
// A transcript whose last real reply is at replyS, a metadata line after it.
const transcript = (replyS) => transcriptOf([reply(replyS - 50), reply(replyS), META]);
// A filler line of exactly `bytes` bytes, its line end not included.
const filler = (bytes) => `{"type":"user","p":"${'x'.repeat(bytes - 22)}"}`;
const freshFile = () => {
  const dir = join(scratch, `case-${(count += 1)}`);
  mkdirSync(dir);
  return join(dir, 'usage.json');
};
const stored = (file) => JSON.parse(readFileSync(file, 'utf8'));
const record = (file, nowS, input) => recordStatus(input, { file, nowS, timeZone: 'UTC' });
// A stored reading dated `s` (read_at and each window's seen_at).
const dated = (s, windows) => ({ read_at: s, ...Object.fromEntries(Object.entries(windows).map(([k, w]) => [k, { ...w, seen_at: s }])) });
const fileWith = (data) => {
  const file = freshFile();
  writeFileSync(file, JSON.stringify({ version: 1, session_id: 'aaaa1111', read_from: 'reply', ...data }));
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
    assert.deepEqual(out, { line: '5h 23% (resets 21:26) | 7d 41% (resets Tue 19:26)', saved: true });
    const expected = { version: 1, read_at: NOW - 30, read_from: 'reply', session_id: 'aaaa1111', five_hour: win(23.4, NOW + 2 * H, NOW - 30) };
    record(file, NOW + 0.7, status(win(23.4, NOW + 2 * H), win(41, NOW + 3 * D), 'aaaa1111', transcript(NOW - 30)));
    assert.deepEqual(stored(file), { ...expected, seven_day: win(41, NOW + 3 * D, NOW - 30) });
  });

  it('the status line gives the weekly reset with its weekday (W63), and its date when its local date is 7 days on', () => {
    const weekly = (resetS) => record(freshFile(), NOW, status(win(23.4, NOW + 2 * H), win(41, resetS))).line.split(' | ')[1];
    assert.equal(weekly(NOW + 6 * D), '7d 41% (resets Fri 19:26)');
    assert.equal(weekly(NOW + 6 * D + 4 * H + 33 * 60), '7d 41% (resets Fri 23:59)');
    assert.equal(weekly(NOW + 6 * D + 4 * H + 34 * 60), '7d 41% (resets Sat 5 Dec 00:00)');
    assert.equal(weekly(NOW + 6 * D + 8 * H), '7d 41% (resets Sat 5 Dec 03:26)');
    // Local calendar dates across a DST change (fix 2 A6): 5 d 23 h 45 min to next Monday's 00:15
    // (spring, an hour lost) is still 7 dates on; 7 d 40 min to Sunday (autumn) is 6 dates on.
    const berlin = (nowS, resetS) => statusText({ seven_day: win(41, resetS) }, nowS, 'Europe/Berlin').split(' | ')[1];
    const utc = (...a) => Date.UTC(...a) / 1000;
    assert.equal(berlin(utc(2027, 2, 22, 22, 30), utc(2027, 2, 28, 22, 15)), '7d 41% (resets Mon 29 Mar 00:15)');
    assert.equal(berlin(utc(2027, 9, 24, 22, 10), utc(2027, 9, 31, 22, 50)), '7d 41% (resets Sun 23:50)');
  });

  it('a window missing from the input is not written', () => {
    const file = freshFile();
    assert.equal(record(file, NOW, status(null, win(41, NOW + 3 * D))).line, '5h ? | 7d 41% (resets Tue 19:26)');
    assert.equal('five_hour' in stored(file), false);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /"used_percentage":0/);
  });

  it("an idle session cannot lower the same window and keeps a busy one's reply time and session id", () => {
    const file = freshFile();
    record(file, NOW, status(win(85, NOW + 2 * H), win(60, NOW + 3 * D), 'busy', transcript(NOW - 20)));
    const idle = record(file, NOW + 60, status(win(40, NOW + 2 * H + 30), win(20, NOW + 3 * D), 'idle', transcript(NOW - H)));
    assert.equal(idle.line.slice(0, 7), '5h 85% ');
    const windows = { five_hour: win(85, NOW + 2 * H, NOW - 20), seven_day: win(60, NOW + 3 * D, NOW - 20) };
    assert.deepEqual(stored(file), { version: 1, read_at: NOW - 20, read_from: 'reply', session_id: 'busy', ...windows });
    record(file, NOW + 120, status(win(87, NOW + 2 * H), null, 'busy', transcript(NOW + 100)));
    assert.equal(stored(file).five_hour.used_percentage, 87);
  });

  it('a reading with no reply time counts as the oldest: it never replaces a dated one (W67 limit 2)', () => {
    const file = freshFile();
    record(file, NOW, status(win(45, NOW + 2 * H), win(60, NOW + 3 * D), 'busy', transcript(NOW - 600)));
    for (const path of [undefined, join(scratch, 'gone.jsonl')]) {
      assert.equal(record(file, NOW + 60, status(win(10, NOW + 2 * H), win(5, NOW + 4 * D), 'nopath', path)).line.slice(0, 7), '5h 45% ');
    }
    assert.deepEqual(stored(file), { version: 1, read_at: NOW - 600, read_from: 'reply', session_id: 'busy', five_hour: win(45, NOW + 2 * H, NOW - 600), seven_day: win(60, NOW + 3 * D, NOW - 600) });
    // With nothing dated stored, it is written undated (a seen_at in the input is not taken), with no
    // read time: never the write time (A1).
    const none = freshFile();
    record(none, NOW + 0.4, status(win(10, NOW + 2 * H, NOW), null, 'nopath'));
    assert.deepEqual(stored(none), { version: 1, read_from: 'refresh', session_id: 'nopath', five_hour: win(10, NOW + 2 * H) });
    // No read time and an undated window: the unknown age shows on the window line (fix 3 A4).
    const [noneHead, noneFive] = describeUsage(none, NOW, 'UTC');
    assert.match(noneHead, /, no reply time \(session nopath\): stale \(a window has no reply time\)$/);
    assert.equal(noneFive, '5-hour: 10% used, resets 21:26 (age unknown)');
  });

  it('one fresh window never makes an old one look fresh: each window has its own age (A1)', () => {
    const file = freshFile();
    record(file, NOW - 2 * H, status(win(20, NOW + H), win(30, NOW + 3 * D), 'idle', transcript(NOW - 2 * H)));
    record(file, NOW, status(null, win(31, NOW + 3 * D), 'busy', transcript(NOW - 5)));
    const out = assess(file, NOW);
    assert.deepEqual([out.fiveHour.ageSeconds, out.sevenDay.ageSeconds, out.ageSeconds, out.stale], [2 * H, 5, 2 * H, true]);
    assert.equal(out.summary, '5h 20% 7d 31% age 2h stale');
    const [head, ...windows] = describeUsage(file, NOW, 'UTC');
    assert.match(head, /, last reply 5 s ago \(session busy\): stale \(a window is 2 h old\)$/);
    // A window as old as the head's reply time leaves its age out (fix 3 A4).
    assert.deepEqual(windows, ['5-hour: 20% used, resets 20:26 (2 h old)', 'Weekly: 31% used, resets Tue 19:26']);
  });

  it('an undated write never dates the file: the stored read time stays and the age is unknown (A1)', () => {
    const file = freshFile();
    record(file, NOW, status(win(20, NOW + H), null, 'old', transcript(NOW - 2 * H)));
    record(file, NOW, status(null, win(30, NOW + 3 * D), 'nopath'));
    assert.deepEqual(stored(file), { version: 1, read_at: NOW - 2 * H, read_from: 'reply', session_id: 'old', five_hour: win(20, NOW + H, NOW - 2 * H), seven_day: win(30, NOW + 3 * D) });
    const out = assess(file, NOW);
    assert.deepEqual([out.fiveHour.ageSeconds, out.sevenDay.ageSeconds, out.ageSeconds, out.stale], [2 * H, null, null, true]);
    assert.equal(out.summary, '5h 20% 7d 30% age unknown stale');
    assert.match(describeUsage(file, NOW, 'UTC')[0], /, last reply 2 h ago \(session old\): stale \(a window has no reply time\)$/);
    assert.equal(describeUsage(file, NOW, 'UTC')[2], 'Weekly: 30% used, resets Tue 19:26 (age unknown)');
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
    assert.equal(record(file, NOW, status(null, win(90, NOW + 2 * D), 'aaaa1111', transcript(NOW - 5))).line, '5h ? | 7d 90% (resets Mon 19:26)');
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
    for (const minute of [1, 2, 3]) assert.equal(record(file, NOW + 60 * minute, idle).line, '5h ? | 7d 90% (resets Tue 21:26)');
    assert.deepEqual(stored(file).seven_day, win(90, NOW + 3 * D + 2 * H, NOW - 30));
    record(file, NOW + 240, status(null, win(40, NOW + 3 * D), 'idle', transcript(NOW + 200)));
    assert.deepEqual(stored(file).seven_day, win(40, NOW + 3 * D, NOW + 200));
  });

  it('a window the input lacks keeps the stored one', () => {
    const file = fileWith({ read_at: NOW - 60, five_hour: win(50, NOW + H) });
    record(file, NOW, status(null, win(41, NOW + 3 * D)));
    assert.deepEqual(stored(file).five_hour, win(50, NOW + H));
  });

  it("an idle session's fresh writes keep the age of its last reply: 600 s counts, 601 s is stale", () => {
    const file = freshFile();
    const idle = status(win(23.4, NOW + 2 * H), win(41, NOW + 3 * D), 'idle', transcript(NOW - 601));
    for (const at of [NOW, NOW + 60, NOW + 120]) record(file, at, idle);
    const out = assess(file, NOW + 120);
    assert.deepEqual([out.ageSeconds, out.ageFrom, out.stale, out.summary], [721, 'reply', true, '5h 23.4% 7d 41% age 12m stale']);
    assert.equal(assess(file, NOW - 1).stale, false);
  });

  it('a file from before D2 reads as refresh until a newer reply', () => {
    const file = fileWith({ read_from: undefined, read_at: NOW - 5, five_hour: win(23.4, NOW + 2 * H, NOW - 5) });
    assert.equal(assess(file, NOW).summary, '5h 23.4% 7d unknown (not reported) age 5s (refresh)');
    record(file, NOW, status(win(23.4, NOW + 2 * H), null, 'aaaa1111', transcript(NOW - 10)));
    assert.deepEqual([stored(file).read_at, stored(file).read_from], [NOW - 5, 'refresh']);
    record(file, NOW, status(win(23.4, NOW + 2 * H), null, 'aaaa1111', transcript(NOW - 1)));
    assert.deepEqual([stored(file).read_at, stored(file).read_from], [NOW - 1, 'reply']);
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
      assert.deepEqual(stored(file).five_hour, win(5, NOW + H));
    }
  });

  it('throws without a file, so no default path is ever written by a test', () => {
    assert.throws(() => recordStatus(status(win(5, NOW + H), null), { nowS: NOW }), /path required/);
    assert.throws(() => assess(undefined, NOW), /path required/);
  });
});

describe("a reading's data time (G30 D2)", () => {
  it('the last of several replies counts; a local command, metadata, a request blob or a synthetic reply after it does not', () => {
    const path = transcriptOf([
      reply(NOW - 300),
      reply(NOW - 100),
      JSON.stringify({ type: 'system', subtype: 'local_command', timestamp: iso(NOW - 5), content: 'assistant' }),
      JSON.stringify({ type: 'user', timestamp: iso(NOW - 4), message: { role: 'user', content: 'x' } }),
      META,
      JSON.stringify({ type: 'api-request-blob', message: { model: 'claude-opus-5-5', messages: [{ role: 'assistant' }] } }),
      reply(NOW - 2, '<synthetic>'),
    ]);
    assert.equal(dataTime(path, NOW), NOW - 100);
  });

  it('no transcript time: unknown (null), never now or a guess', () => {
    const folder = join(scratch, 'a-folder');
    mkdirSync(folder);
    const noTime = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } });
    const at = (ts) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { model: 'claude-opus-5-5' } });
    const paths = [undefined, '', 42, join(scratch, 'no-transcript.jsonl'), join(transcript(NOW - H), 'x'), folder];
    paths.push(transcriptOf([META, JSON.stringify({ type: 'user', timestamp: iso(NOW - 4) })]), transcriptOf([noTime]));
    paths.push(transcriptOf([at('5')]), transcriptOf([at('2026-11-28T19:00:00.000+09:00')]), transcriptOf([at(NOW)]));
    // A reply after now, after an older valid one: the newest decides, nothing further back.
    paths.push(transcriptOf([reply(NOW - 60), reply(NOW + 60)]));
    for (const path of paths) assert.equal(dataTime(path, NOW), null, String(path));
  });

  it('an unreadable transcript is unknown', { skip: process.getuid?.() === 0 }, () => {
    const locked = transcript(NOW - H);
    chmodSync(locked, 0);
    assert.equal(dataTime(locked, NOW), null);
  });

  it('reads only the last 1 MiB: a reply before it is not found, one at its end is', () => {
    const far = [reply(NOW - 500), filler(TAIL_BYTES + 10), META];
    assert.equal(dataTime(transcriptOf(far), NOW), null);
    assert.equal(dataTime(transcriptOf([...far, reply(NOW - 7)]), NOW), NOW - 7);
  });

  it('a tail that starts inside a line does not read that line', () => {
    // The cut line parses on its own (leading spaces), so only dropping it gives null.
    assert.equal(dataTime(transcriptOf([' '.repeat(2000) + reply(NOW - 50), filler(TAIL_BYTES - 1000)]), NOW), null);
  });

  it('a file under 1 MiB keeps its first line', () => {
    assert.equal(dataTime(transcriptOf([reply(NOW - 50), filler(TAIL_BYTES - 1000)]), NOW), NOW - 50);
  });

  it('a reply starting exactly 1 MiB before the end is read', () => {
    const line = reply(NOW - 50);
    const path = transcriptOf([META, line, filler(TAIL_BYTES - line.length - 2)]);
    assert.equal(statSync(path).size - readFileSync(path, 'utf8').indexOf(line), TAIL_BYTES);
    assert.equal(dataTime(path, NOW), NOW - 50);
  });

  it('a half-written last line is skipped, not the end of the search', () => {
    assert.equal(dataTime(transcriptOf([reply(NOW - 50), '{"type":"assistant","timestamp":"20'], ''), NOW), NOW - 50);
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
    assert.deepEqual(assess(fileWith(dated(NOW - 120, both)), NOW), {
      fiveHour: { pct: 23.4, resetsAt: '2026-11-28T21:26:40.000Z', ageSeconds: 120 },
      sevenDay: { pct: 41, resetsAt: '2026-12-01T19:26:40.000Z', ageSeconds: 120 },
      ageSeconds: 120,
      ageFrom: 'reply',
      stale: false,
      summary: '5h 23.4% 7d 41% age 2m',
    });
  });

  it('no transcript: the age is unknown and the summary says refresh', () => {
    const file = freshFile();
    record(file, NOW - 30, status(win(23.4, NOW + 2 * H), win(41, NOW + 3 * D)));
    const out = assess(file, NOW);
    assert.deepEqual([out.ageFrom, out.ageSeconds, out.stale, out.summary], ['refresh', null, true, '5h 23.4% 7d 41% age unknown (refresh) stale']);
  });

  it(`${STALE_AFTER_S} s is not stale, one more is, and the windows are still given`, () => {
    const fresh = assess(fileWith(dated(NOW - 600, both)), NOW);
    assert.deepEqual([fresh.stale, fresh.summary], [false, '5h 23.4% 7d 41% age 10m']);
    const old = assess(fileWith(dated(NOW - 601, both)), NOW);
    assert.deepEqual([old.stale, old.summary], [true, '5h 23.4% 7d 41% age 10m stale']);
    assert.equal(old.fiveHour.pct, 23.4);
    const future = assess(fileWith(dated(NOW + 5, both)), NOW);
    assert.deepEqual([future.stale, future.summary], [true, '5h 23.4% 7d 41% age unknown stale']);
    assert.deepEqual([assess(fileWith({ read_at: NOW + 5 }), NOW).summary], ['5h unknown (not reported) 7d unknown (not reported) age in the future stale']);
  });

  it('a passed reset is null and stale, never 0', () => {
    const out = assess(fileWith(dated(NOW - 60, { five_hour: win(97, NOW - 60), seven_day: both.seven_day })), NOW);
    assert.equal(out.fiveHour, null);
    assert.equal(out.stale, true);
    assert.equal(out.summary, '5h unknown (reset passed) 7d 41% age 1m stale');
  });

  it('a missing window is null, never 0, and not stale by itself', () => {
    const out = assess(fileWith(dated(NOW - 60, { five_hour: both.five_hour })), NOW);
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
      assert.deepEqual(assess(file, NOW), { fiveHour: null, sevenDay: null, ageSeconds: null, ageFrom: null, stale: true, summary: `unknown (${why}) stale` });
    }
  });

  it('prints the path, the age and each window for the owner', () => {
    const file = fileWith(dated(NOW - 840, { five_hour: win(97, NOW - 60), seven_day: both.seven_day }));
    assert.deepEqual(describeUsage(file, NOW, 'UTC'), [
      `${file.replace(scratch, '~')}, last reply 14 min ago (session aaaa1111): stale (no reply for 14 min)`,
      '5-hour: unknown (reset at 19:25 passed)',
      'Weekly: 41% used, resets Tue 19:26',
    ]);
    assert.deepEqual(describeUsage(join(scratch, 'none.json'), NOW, 'UTC'), ['No usage file at ~/none.json: usage unknown (stale).']);
    const refresh = fileWith({ read_from: 'refresh', ...dated(NOW - 840, { seven_day: both.seven_day }) });
    assert.match(describeUsage(refresh, NOW, 'UTC')[0], /, read 14 min ago, no reply time \(session aaaa1111\): stale \(no session has reported for 14 min\)$/);
  });
});

describe('a fresh reading at the check (plan 1b)', () => {
  const both = { five_hour: win(23.4, NOW + 2 * H), seven_day: win(41, NOW + 3 * D) };
  // A fake clock: each pause moves it on by the pause and may run a step.
  const clock = (onPause = () => {}) => {
    let ms = NOW * 1000;
    let pauses = 0;
    return { now: () => ms / 1000, pause: (wait) => ((ms += wait), (pauses += 1), onPause(pauses)), pauses: () => pauses };
  };

  it("always waits for the reply's own write, a fresh own reading too (fix 2 A1)", () => {
    // Nothing writes: this session's 1 s old reading waits the full 2 s and is assessed at its new age.
    const c = clock();
    const out = assessWaiting(fileWith(dated(NOW - 1, both)), c);
    assert.deepEqual([c.pauses(), out.stale, out.ageSeconds], [20, false, 3]);
    // This session's reading 20 s old; the reply's own write lands on the 3rd pause and is the one
    // assessed, with what agents spent since (ADV1).
    const file = fileWith(dated(NOW - 20, both));
    const newer = { version: 1, session_id: 'aaaa1111', read_from: 'reply', ...dated(NOW, { ...both, five_hour: win(24.4, NOW + 2 * H) }) };
    const d = clock((n) => n === 3 && writeFileSync(file, JSON.stringify(newer)));
    const fresh = assessWaiting(file, d);
    assert.deepEqual([fresh.fiveHour.pct, fresh.ageSeconds, d.pauses()], [24.4, 0, 3]);
  });

  it('a session_id change alone ends the wait', () => {
    // Another session's reading; this session writes the same read time on the 2nd pause.
    const file = fileWith({ session_id: 'other', ...dated(NOW - 5, both) });
    const c = clock((n) => n === 2 && writeFileSync(file, JSON.stringify({ version: 1, session_id: 'aaaa1111', read_from: 'reply', ...dated(NOW - 5, both) })));
    assessWaiting(file, c);
    assert.equal(c.pauses(), 2);
  });

  it('no wait without a readable file', () => {
    const bad = freshFile();
    writeFileSync(bad, 'not json');
    for (const file of [join(scratch, 'none', 'usage.json'), bad]) {
      const c = clock();
      const out = assessWaiting(file, c);
      assert.deepEqual([c.pauses(), out.stale, out.fiveHour], [0, true, null], file);
    }
  });

  it('the command waits for the status line to date the reply', { timeout: 10000 }, async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const file = fileWith(dated(nowS - 900, { five_hour: win(23.4, nowS + 2 * H) }));
    const started = Date.now();
    const child = spawn(process.execPath, [SCRIPT, '--json'], { env: { ...process.env, CLAUDE_USAGE_FILE: file } });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const closed = new Promise((resolve) => child.on('close', resolve));
    // The status line's write raises the pct, so the reading assessed is shown to be the new one.
    const fresh = () => ({ version: 1, read_from: 'reply', session_id: 'aaaa1111', ...dated(Math.floor(Date.now() / 1000), { five_hour: win(30, nowS + 2 * H) }) });
    // Written and renamed as the status line does, so the child never reads a half-written file.
    setTimeout(() => (writeFileSync(`${file}.new`, JSON.stringify(fresh())), renameSync(`${file}.new`, file)), 1000);
    await closed;
    const result = JSON.parse(out);
    assert.deepEqual([result.stale, result.fiveHour.pct], [false, 30]);
    // A child that takes over 1 s to start reads the new file first and waits its full 2 s: the bound
    // allows that plus 2 s, and still fails a wait far past its 2 s.
    assert.ok(Date.now() - started < 1000 + WRITE_WAIT_MS + 2000, `${Date.now() - started} ms`);
  });
});

describe("other sessions' agents (plan 1c2)", () => {
  // A config folder with subagent transcripts at the given mtimes: [session, name, mtime].
  const config = (files) => {
    const dir = join(scratch, `config-${(count += 1)}`);
    for (const [session, name, mtimeS] of files) {
      const folder = name.startsWith('agent-') ? join(dir, 'projects', '-p', session, 'subagents') : join(dir, 'projects', '-p');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, name), '{}\n');
      utimesSync(join(folder, name), mtimeS, mtimeS);
    }
    mkdirSync(join(dir, 'projects'), { recursive: true });
    return dir;
  };

  it('agentsOther counts subagent transcripts written in the last 120 s', () => {
    const files = [['s1', 'agent-a.jsonl', NOW - 10], ['s1', 'agent-b.jsonl', NOW - 120], ['s2', 'agent-c.jsonl', NOW - 121]];
    files.push(['s2', 'agent-d.jsonl', NOW + 60], ['s2', 'agent-e.meta.json', NOW - 1], ['s3', 's3.jsonl', NOW - 1]);
    assert.equal(otherAgents(config(files), 'own', NOW), 2);
  });

  it('agentsOther is null without a projects folder, a session id or with a bad one; 0 with an empty folder', () => {
    const dir = config([['s1', 'agent-a.jsonl', NOW - 10]]);
    for (const id of [undefined, '', '../x', 'a/b', 42]) assert.equal(otherAgents(dir, id, NOW), null, String(id));
    assert.equal(otherAgents(join(scratch, 'no-config'), 'own', NOW), null);
    assert.equal(otherAgents(config([]), 'own', NOW), 0);
    const run = (args, env) => JSON.parse(spawnSync(process.execPath, [SCRIPT, '--json', ...args], { encoding: 'utf8', env }).stdout).agentsOther;
    const { CLAUDE_CODE_SESSION_ID: _, ...noId } = process.env;
    assert.equal(run([], { ...noId, CLAUDE_CONFIG_DIR: dir }), null);
  });

  it("agentsOther skips this session's own subagents", () => {
    const dir = config([['own-1', 'agent-a.jsonl', NOW - 5], ['other-2', 'agent-b.jsonl', NOW - 5]]);
    assert.equal(otherAgents(dir, 'own-1', NOW), 1);
    const nowS = Math.floor(Date.now() / 1000);
    const live = config([['own-1', 'agent-a.jsonl', nowS - 5], ['other-2', 'agent-b.jsonl', nowS - 5]]);
    const env = { ...process.env, CLAUDE_CONFIG_DIR: live, CLAUDE_CODE_SESSION_ID: 'own-1' };
    const out = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', env });
    assert.equal(JSON.parse(out.stdout).agentsOther, 1);
    assert.match(spawnSync(process.execPath, [SCRIPT, '--session', 'other-2'], { encoding: 'utf8', env }).stdout, /\nother sessions' agents \(2 min\): 1$/m);
  });

  it('agentsOther opens no file: a mode 000 subagent transcript still counts', { skip: process.getuid?.() === 0 }, () => {
    const dir = config([['s1', 'agent-a.jsonl', NOW - 5]]);
    chmodSync(join(dir, 'projects', '-p', 's1', 'subagents', 'agent-a.jsonl'), 0);
    assert.equal(otherAgents(dir, 'own', NOW), 1);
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
    const unknown = { fiveHour: null, sevenDay: null, ageSeconds: null, ageFrom: null, stale: true, summary: 'unknown (no file) stale' };
    assert.deepEqual(JSON.parse(none.stdout), { ...unknown, agentsOther: null });
    const nowS = Math.floor(Date.now() / 1000);
    writeFileSync(process.env.CLAUDE_USAGE_FILE, JSON.stringify({ version: 1, session_id: 'aaaa1111', ...dated(nowS, { five_hour: win(12, nowS + H) }) }));
    // This session's fresh reading (CLAUDE_CODE_SESSION_ID) still waits 2 s for a newer write (A1).
    const started = Date.now();
    const out = JSON.parse(run('--json').stdout);
    assert.ok(Date.now() - started >= 1900, `${Date.now() - started} ms`);
    assert.equal(out.fiveHour.pct, 12);
    assert.equal(out.sevenDay, null);
    assert.equal(out.stale, false);
    rmSync(process.env.CLAUDE_USAGE_FILE);
  });

  it('an unknown argument exits 2', () => {
    assert.equal(run('--bogus').status, 2);
    assert.equal(run('--json', 'x').status, 2);
    assert.equal(run('--json', '--session').status, 2);
    assert.equal(run('--session', '--json').status, 2);
  });

  it('runs through a symlinked folder', () => {
    const linked = join(scratch, 'linked-tools');
    symlinkSync(dirname(SCRIPT), linked);
    const out = spawnSync(process.execPath, [join(linked, 'usage.mjs'), '--json'], { encoding: 'utf8' });
    assert.equal(out.status, 0);
    assert.equal(JSON.parse(out.stdout).summary, 'unknown (no file) stale');
  });
});
