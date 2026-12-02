#!/usr/bin/env node
// Claude usage (the 5-hour and weekly windows) as the status line saved it, for the owner and for
// /build's start check (section 5, "Usage"). No dependencies, no model calls.
//
//   node tools/usage.mjs [--json] [--session <id>]
//
// Only tools/usage-statusline.mjs writes the file, from the `rate_limits` Claude Code gives a
// status line: subscription only, after a session's first reply, and only in sessions with a
// terminal status line (not `claude -p`). Rules (W32; plan in the usage-file run, reviewed):
// - Unknown stays unknown: a window missing, malformed, out of range (now < resets_at <= now + 2 x
//   its length: room for clock lag; milliseconds fail) or past its reset is null, never 0. A
//   percent over 100 is kept as given.
// - `seen_at`, a reading's data time (G30 D2): the `timestamp` of the session's last real reply
//   in its transcript (the last `assistant` entry whose model is not `<synthetic>`, within the last
//   TAIL_BYTES), at most now. Not the mtime: local commands and metadata move it with no new API
//   response (W67 limit 1). Only the time is kept; nothing of the transcript is printed or stored.
//   No reply time (no path, unreadable, no real reply, a bad or future time): `seen_at` is left
//   out, so the reading counts as the oldest (W67 limit 2). An idle session's status line resends
//   its old values every minute.
// - The newer reading wins (W67): a reading replaces the stored one unless its `seen_at` is older
//   (a stored `seen_at` missing or in the future is the oldest), within one window too, so a lower
//   percent shows (a plan change or a server correction keeps the reset). Readings with resets at
//   most SAME_RESET_S apart are one window: on an equal `seen_at` the higher percent is kept. A bad
//   stored value lasts until the next live reading; an idle session cannot undo a busy one's.
// - A window the input lacks keeps the stored one; a stored window past its reset is dropped; an
//   input with no valid window writes nothing. `read_at` is the newest `seen_at` written (an
//   undated window never sets it: with none dated the stored one stays, else none), `read_from`
//   its source (`reply` or `refresh`), `session_id` the session that dated it.
// - Each window's age counts from its own `seen_at` (none: unknown); the reading's age is its
//   oldest window's, so a fresh window never makes an old one look fresh.
// - The write is atomic: a temp file in the same folder, then a rename.
// - Stale: no file, an unreadable one, an age over 10 minutes (spec), unknown or in the future,
//   or a stored window past its reset; the summary (the loop's log line) then ends in " stale" (spec
//   acceptance 3). A valid window is still given when stale: /build decides.
// - Every time in the file is epoch seconds. The path is resolved at call time, never at import.

import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = 1;
export const STALE_AFTER_S = 600;
// Readings of one window share its reset; an hour covers a reset rounded to the hour.
export const SAME_RESET_S = 3600;
export const WINDOWS = [
  { key: 'five_hour', name: 'fiveHour', label: '5-hour', short: '5h', lengthS: 5 * 3600 },
  { key: 'seven_day', name: 'sevenDay', label: 'Weekly', short: '7d', lengthS: 7 * 86400 },
];
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function usageFile(env = process.env) {
  if (env.CLAUDE_USAGE_FILE) return resolve(env.CLAUDE_USAGE_FILE);
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'usage.json');
}

const requireFile = (file) => {
  if (typeof file !== 'string' || file === '') throw new Error('usage file path required');
};
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

// `{window}` as stored ({used_percentage, resets_at}), or `{why}` it is unknown.
export function checkWindow(raw, spec, nowS) {
  if (raw === undefined || raw === null) return { why: 'not reported' };
  const { used_percentage: pct, resets_at: reset } = raw;
  if (!isNumber(pct) || pct < 0 || !isNumber(reset)) return { why: 'malformed' };
  if (reset <= nowS) return { why: 'reset passed', resetsAt: reset };
  if (reset > nowS + 2 * spec.lengthS) return { why: 'out of range' };
  const window = { used_percentage: pct, resets_at: reset };
  if (isNumber(raw.seen_at) && raw.seen_at <= nowS) window.seen_at = raw.seen_at;
  return { window };
}

export const TAIL_BYTES = 1024 * 1024;
const REPLY_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;

// The time of the transcript's last real reply in seconds (`seen_at`, rules above), or null. The
// open never blocks (a FIFO path), and only a regular file is read.
export function dataTime(transcriptPath, nowS) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return null;
  let fd;
  try {
    fd = openSync(transcriptPath, constants.O_RDONLY | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile()) return null;
    const { size } = file;
    // One byte back, so a line starting exactly TAIL_BYTES before the end is seen whole.
    const start = Math.max(0, size - TAIL_BYTES - 1);
    const buf = Buffer.alloc(size - start);
    const got = readSync(fd, buf, 0, buf.length, start);
    const lines = buf.subarray(0, got).toString('utf8').split('\n');
    if (start > 0) lines.shift(); // cut by the tail, or empty
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].includes('"assistant"')) continue;
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue; // a half-written line is skipped, not the end of the search
      }
      const model = entry?.message?.model;
      if (entry?.type !== 'assistant' || typeof model !== 'string' || model === '<synthetic>') continue;
      // The newest real reply decides; a bad or future time is unknown, never a guess.
      const at = REPLY_TIME.test(entry.timestamp) ? Date.parse(entry.timestamp) / 1000 : NaN;
      return Number.isFinite(at) && at <= nowS ? at : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const seenOf = (w) => (isNumber(w.seen_at) ? w.seen_at : -Infinity);
export function mergeWindow(stored, incoming) {
  if (!incoming) return stored ?? null;
  if (!stored) return incoming;
  const si = seenOf(incoming);
  const ss = seenOf(stored);
  if (si !== ss) return si > ss ? incoming : stored;
  const sameWindow = Math.abs(incoming.resets_at - stored.resets_at) <= SAME_RESET_S;
  return sameWindow && stored.used_percentage > incoming.used_percentage ? stored : incoming;
}

// `{data}`, or `{why}`: 'no file' or 'unreadable file' (bad JSON, another version, a bad read time).
export function readUsage(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { why: err?.code === 'ENOENT' ? 'no file' : 'unreadable file' };
  }
  const ok = data && typeof data === 'object' && data.version === VERSION && (data.read_at === undefined || isNumber(data.read_at));
  return ok ? { data } : { why: 'unreadable file' };
}

export function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

const clock = (epochS, nowS, timeZone) => {
  const near = Math.abs(epochS - nowS) < 86400;
  const options = near
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }
    : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone };
  return new Intl.DateTimeFormat('en-GB', options).format(new Date(epochS * 1000)).replace(',', '');
};

// A day number for the local calendar date of epochS in timeZone.
const localDay = (epochS, timeZone) => {
  const format = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone });
  const part = Object.fromEntries(format.formatToParts(new Date(epochS * 1000)).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(part.year, part.month - 1, part.day) / 86400000;
};
// The weekly reset with its weekday, as it can be days away (W63); with its date when its local date
// is 7 or more days after today's, so it never reads as today. Local calendar dates, not seconds:
// a DST change moves the local time by an hour (fix 2 A6).
const weekly = (epochS, nowS, timeZone) =>
  localDay(epochS, timeZone) - localDay(nowS, timeZone) > 6
    ? clock(epochS, nowS, timeZone)
    : new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(new Date(epochS * 1000));
// The status line: `5h 23% (resets 15:00) | 7d 41% (resets Fri 03:00)`, an unknown window as `5h ?`.
export function statusText(record, nowS, timeZone) {
  const [five, seven] = WINDOWS.map((spec) => record[spec.key] ?? null);
  const left = five ? `5h ${Math.round(five.used_percentage)}% (resets ${clock(five.resets_at, nowS, timeZone)})` : '5h ?';
  return `${left} | ${seven ? `7d ${Math.round(seven.used_percentage)}% (resets ${weekly(seven.resets_at, nowS, timeZone)})` : '7d ?'}`;
}

// The status line's work: checks the input's windows, merges them into the file, returns the line.
export function recordStatus(input, { file, nowS, timeZone }) {
  requireFile(file);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { line: 'usage ?', saved: false };
  if (input.rate_limits == null) return { line: 'usage: not reported yet', saved: false };
  const limits = typeof input.rate_limits === 'object' ? input.rate_limits : {};
  const replyAt = dataTime(input.transcript_path, nowS);
  const seenS = replyAt === null ? null : Math.floor(replyAt);
  const incoming = {};
  for (const spec of WINDOWS) {
    const window = checkWindow(limits[spec.key], spec, nowS).window;
    const plain = window && { used_percentage: window.used_percentage, resets_at: window.resets_at };
    incoming[spec.key] = plain ? { ...plain, ...(seenS !== null && { seen_at: seenS }) } : null;
  }
  if (WINDOWS.every((spec) => !incoming[spec.key])) return { line: statusText(incoming, nowS, timeZone), saved: false };
  const stored = readUsage(file).data ?? {};
  const plainId = (id) => (typeof id === 'string' && SESSION_ID.test(id) ? id : null);
  const record = { version: VERSION };
  for (const spec of WINDOWS) {
    const merged = mergeWindow(checkWindow(stored[spec.key], spec, nowS).window ?? null, incoming[spec.key]);
    if (merged) record[spec.key] = merged;
  }
  const times = WINDOWS.map((spec) => record[spec.key]?.seen_at).filter(isNumber);
  if (!times.length) {
    // Nothing dated: an undated window never dates the file, so the stored read time stays, or none.
    const keep = isNumber(stored.read_at);
    record.read_from = keep && stored.read_from === 'reply' ? 'reply' : 'refresh';
    if (keep) record.read_at = stored.read_at;
    record.session_id = plainId(keep ? stored.session_id : input.session_id);
  } else {
    const readAt = Math.max(...times);
    const fromStored = readAt === stored.read_at && stored.read_from === 'reply';
    const own = readAt === seenS;
    record.read_at = readAt;
    record.read_from = own || fromStored ? 'reply' : 'refresh';
    // The session that dated it, never one session's reply time with another's id.
    record.session_id = own ? plainId(input.session_id) : plainId(stored.session_id);
  }
  try {
    writeAtomic(file, `${JSON.stringify(record)}\n`);
  } catch {
    return { line: `${statusText(incoming, nowS, timeZone)} (not saved)`, saved: false };
  }
  return { line: statusText(record, nowS, timeZone), saved: true };
}

const shortAge = (s) =>
  s < 0 ? 'in the future' : s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
const longAge = (s) =>
  s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;

function inspect(file, nowS, read = readUsage(file)) {
  requireFile(file);
  if (!read.data) return { why: read.why };
  const { data } = read;
  const readAge = isNumber(data.read_at) ? Math.floor(nowS - data.read_at) : null;
  // A file without `read_from` (from before D2) is `refresh`.
  const from = data.read_from === 'reply' ? 'reply' : 'refresh';
  const checks = WINDOWS.map((spec) => {
    const check = checkWindow(data[spec.key], spec, nowS);
    return { spec, ...check, age: isNumber(check.window?.seen_at) ? Math.floor(nowS - check.window.seen_at) : null };
  });
  // The oldest given window's age (unknown if one is undated); with no window, the read time's.
  const given = checks.filter((c) => c.window);
  const age = !given.length ? readAge : given.some((c) => c.age === null) ? null : Math.max(...given.map((c) => c.age));
  const stale = age === null || age > STALE_AFTER_S || age < 0 || checks.some((c) => c.why === 'reset passed');
  return { data, age, readAge, from, checks, stale };
}

// The machine form for /build: {fiveHour, sevenDay, ageSeconds, ageFrom, stale, summary}; each
// window {pct, resetsAt, ageSeconds}.
export function assess(file, nowS, read = undefined) {
  const seen = inspect(file, nowS, read);
  const result = { fiveHour: null, sevenDay: null, ageSeconds: null, ageFrom: null, stale: true, summary: `unknown (${seen.why})` };
  if (seen.data) {
    for (const { spec, window, age } of seen.checks) {
      if (window) result[spec.name] = { pct: window.used_percentage, resetsAt: new Date(window.resets_at * 1000).toISOString(), ageSeconds: age };
    }
    result.ageSeconds = seen.age;
    result.ageFrom = seen.from;
    result.stale = seen.stale;
    const parts = seen.checks.map(({ spec, window, why }) => `${spec.short} ${window ? `${window.used_percentage}%` : `unknown (${why})`}`);
    result.summary = `${parts.join(' ')} age ${seen.age === null ? 'unknown' : shortAge(seen.age)}${seen.from === 'refresh' ? ' (refresh)' : ''}`;
  }
  if (result.stale) result.summary += ' stale';
  return result;
}

// The check's fresh reading (plan 1b; fix 2 A1): the check runs in a reply whose own status line
// write lands only after it starts (a debounce and a node start), so any stored reading, this
// session's newest included, can miss what agents spent since. It always waits up to waitMs (2 s
// in all) for a write that changes `read_at` or `session_id`, then is assessed again. No readable
// file: no wait. One read decides both the no-wait case and the mark (A3).
export const WRITE_WAIT_MS = 2000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function assessWaiting(file, { now = () => Date.now() / 1000, pause = sleep, waitMs = WRITE_WAIT_MS } = {}) {
  requireFile(file);
  const read = readUsage(file);
  if (!read.data) return assess(file, now(), read);
  const mark = (d) => d && `${d.read_at}|${d.session_id}`;
  const was = mark(read.data);
  for (let waited = 0; waited < waitMs; waited += 100) {
    pause(100);
    if (mark(readUsage(file).data) !== was) break;
  }
  return assess(file, now());
}

// Other sessions' running agents (plan 1c2): subagent transcripts (`agent-*.jsonl` in
// <config>/projects/*/<session>/subagents/) written in the last AGENTS_WITHIN_S, this session's
// own skipped. Stat only: no transcript is opened. Null (unknown, never 0) with no projects folder
// or no plain own id, since own agents could not be told apart. A folder that cannot be read, or a
// file gone between list and stat, is skipped.
export const AGENTS_WITHIN_S = 120;
export function otherAgents(configDir, ownId, nowS) {
  if (typeof ownId !== 'string' || !SESSION_ID.test(ownId)) return null;
  const dirs = (path) => {
    try {
      return readdirSync(path, { withFileTypes: true });
    } catch {
      return null;
    }
  };
  const projects = dirs(join(configDir, 'projects'));
  if (!projects) return null;
  let count = 0;
  for (const project of projects.filter((d) => d.isDirectory())) {
    for (const session of dirs(join(configDir, 'projects', project.name)) ?? []) {
      if (!session.isDirectory() || session.name === ownId) continue;
      const folder = join(configDir, 'projects', project.name, session.name, 'subagents');
      for (const entry of dirs(folder) ?? []) {
        if (!/^agent-.*\.jsonl$/.test(entry.name)) continue;
        try {
          const ageS = nowS - statSync(join(folder, entry.name)).mtimeMs / 1000;
          if (ageS <= AGENTS_WITHIN_S && ageS >= -5) count += 1; // 5 s of clock skew
        } catch {
          // gone between list and stat
        }
      }
    }
  }
  return count;
}

export function describeUsage(file, nowS, timeZone) {
  const home = homedir();
  const shown = file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
  const seen = inspect(file, nowS);
  if (seen.why === 'no file') return [`No usage file at ${shown}: usage unknown (stale).`];
  if (!seen.data) return [`${shown} is unreadable: usage unknown (stale).`];
  const { age, readAge, from, checks, stale } = seen;
  const id = typeof seen.data.session_id === 'string' && SESSION_ID.test(seen.data.session_id) ? seen.data.session_id : null;
  const when = readAge === null ? null : readAge < 0 ? 'in the future' : `${longAge(readAge)} ago`;
  const last = when === null ? 'no reply time' : from === 'reply' ? `last reply ${when}` : `read ${when}, no reply time`;
  let head = `${shown}, ${last}${id ? ` (session ${id.slice(0, 8)})` : ''}`;
  if (readAge < 0) head += ': stale (read time in the future)';
  else if (age === null) head += checks.some((c) => c.window) ? ': stale (a window has no reply time)' : ': stale';
  else if (age > STALE_AFTER_S && age !== readAge) head += `: stale (a window is ${longAge(age)} old)`;
  else if (age > STALE_AFTER_S) head += `: stale (${from === 'reply' ? 'no reply' : 'no session has reported'} for ${longAge(age)})`;
  else if (stale) head += ': stale (a reset has passed)';
  const lines = [head];
  // Each window with its own age (fix 2 A5): the head's reply time is only the newest window's, so a
  // window as old as it leaves its age out (fix 3 A4); an unknown age always shows.
  const old = (s) => (s !== null && s === readAge ? '' : ` (${s === null ? 'age unknown' : `${longAge(s)} old`})`);
  for (const { spec, window, why, resetsAt, age: windowAge } of checks) {
    const at = spec.key === 'seven_day' ? weekly : clock;
    if (window) lines.push(`${spec.label}: ${window.used_percentage}% used, resets ${at(window.resets_at, nowS, timeZone)}${old(windowAge)}`);
    else if (why === 'reset passed') lines.push(`${spec.label}: unknown (reset at ${clock(resetsAt, nowS, timeZone)} passed)`);
    else lines.push(`${spec.label}: unknown (${why})`);
  }
  return lines;
}

// realpath: run through a symlinked folder, argv[1] is the link and import.meta.url the target.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--session');
  // The own session id (agentsOther), by default the one Claude Code's Bash tool sets.
  const ownId = at === -1 ? process.env.CLAUDE_CODE_SESSION_ID : args[at + 1];
  const rest = at === -1 ? args : args.filter((_, i) => i !== at && i !== at + 1);
  if (rest.some((arg) => arg !== '--json') || (at !== -1 && (ownId === undefined || ownId.startsWith('--')))) {
    console.error('usage: node tools/usage.mjs [--json] [--session <id>]');
    process.exit(2);
  }
  const json = rest.includes('--json');
  try {
    const file = usageFile();
    const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    if (json) {
      const result = assessWaiting(file);
      console.log(JSON.stringify({ ...result, agentsOther: otherAgents(configDir, ownId, Date.now() / 1000) }));
    } else {
      const nowS = Date.now() / 1000;
      const agents = otherAgents(configDir, ownId, nowS);
      console.log([...describeUsage(file, nowS), `other sessions' agents (2 min): ${agents ?? 'unknown'}`].join('\n'));
    }
  } catch (err) {
    // The message goes to stderr only: the summary is log text and never holds the word "limit".
    console.error(String(err?.message ?? err));
    const unknown = { fiveHour: null, sevenDay: null, ageSeconds: null, ageFrom: null, stale: true, summary: 'unknown (error) stale', agentsOther: null };
    console.log(json ? JSON.stringify(unknown) : 'usage unknown (error)');
  }
}
