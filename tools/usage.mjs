#!/usr/bin/env node
// Claude usage (the 5-hour and weekly windows) as the status line saved it, for the owner and for
// /build's throttle (section 5, "Usage"). No dependencies, no model calls.
//
//   node tools/usage.mjs [--json]
//
// Only tools/usage-statusline.mjs writes the file, from the `rate_limits` Claude Code gives a
// status line: subscription only, after a session's first reply, and only in sessions with a
// terminal status line (not `claude -p`). Rules (W32; plan in the usage-file run, reviewed):
// - Unknown stays unknown: a window missing, malformed, out of range (now < resets_at <= now + 2 x
//   its length: room for clock lag; milliseconds fail) or past its reset is null, never 0. A
//   percent over 100 is kept as given: it is over every threshold.
// - `seen_at`, a reading's data time: its transcript's mtime (the session's last activity; stat
//   only, never read or printed), at most now; now with no path or a failed stat. An idle
//   session's status line resends its old values every minute.
// - The newer reading wins (W67): a reading replaces the stored one unless its `seen_at` is older
//   (a stored `seen_at` missing or in the future is the oldest), within one window too, so a lower
//   percent shows (a plan change or a server correction keeps the reset). Readings with resets at
//   most SAME_RESET_S apart are one window: on an equal `seen_at` the higher percent is kept. A bad
//   stored value lasts until the next live reading; an idle session cannot undo a busy one's.
// - A window the input lacks keeps the stored one; a stored window past its reset is dropped; an
//   input with no valid window writes nothing. `read_at` and `session_id` are the newest write's.
// - The write is atomic: a temp file in the same folder, then a rename.
// - Stale: no file, an unreadable one, a read over 10 minutes old (spec) or in the future, or a
//   stored window past its reset; the summary (the loop's log line) then ends in " stale" (spec
//   acceptance 3). A valid window is still given when stale: /build decides.
// - Every time in the file is epoch seconds. The path is resolved at call time, never at import.

import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

// A status line input's data time (`seen_at`, rules above), in seconds.
export function dataTime(transcriptPath, nowS) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return nowS;
  try {
    return Math.min(nowS, statSync(transcriptPath).mtimeMs / 1000);
  } catch {
    return nowS;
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

// `{data}`, or `{why}`: 'no file' or 'unreadable file' (bad JSON, another version, no read time).
export function readUsage(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { why: err?.code === 'ENOENT' ? 'no file' : 'unreadable file' };
  }
  const ok = data && typeof data === 'object' && data.version === VERSION && isNumber(data.read_at);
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

// The status line: `5h 23% (resets 15:00) | 7d 41%`, an unknown window as `5h ?`.
export function statusText(record, nowS, timeZone) {
  const [five, seven] = WINDOWS.map((spec) => record[spec.key] ?? null);
  const left = five ? `5h ${Math.round(five.used_percentage)}% (resets ${clock(five.resets_at, nowS, timeZone)})` : '5h ?';
  return `${left} | ${seven ? `7d ${Math.round(seven.used_percentage)}%` : '7d ?'}`;
}

// The status line's work: checks the input's windows, merges them into the file, returns the line.
export function recordStatus(input, { file, nowS, timeZone }) {
  requireFile(file);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { line: 'usage ?', saved: false };
  if (input.rate_limits == null) return { line: 'usage: not reported yet', saved: false };
  const limits = typeof input.rate_limits === 'object' ? input.rate_limits : {};
  const seenS = Math.floor(dataTime(input.transcript_path, nowS));
  const incoming = {};
  for (const spec of WINDOWS) {
    const window = checkWindow(limits[spec.key], spec, nowS).window;
    incoming[spec.key] = window ? { ...window, seen_at: seenS } : null;
  }
  if (WINDOWS.every((spec) => !incoming[spec.key])) return { line: statusText(incoming, nowS, timeZone), saved: false };
  const stored = readUsage(file).data ?? {};
  const id = input.session_id;
  const record = { version: VERSION, read_at: Math.floor(nowS), session_id: typeof id === 'string' && SESSION_ID.test(id) ? id : null };
  for (const spec of WINDOWS) {
    const merged = mergeWindow(checkWindow(stored[spec.key], spec, nowS).window ?? null, incoming[spec.key]);
    if (merged) record[spec.key] = merged;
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

function inspect(file, nowS) {
  requireFile(file);
  const read = readUsage(file);
  if (!read.data) return { why: read.why };
  const age = Math.floor(nowS - read.data.read_at);
  const checks = WINDOWS.map((spec) => ({ spec, ...checkWindow(read.data[spec.key], spec, nowS) }));
  const stale = age > STALE_AFTER_S || age < 0 || checks.some((c) => c.why === 'reset passed');
  return { data: read.data, age, checks, stale };
}

// The machine form for /build: {fiveHour, sevenDay, ageSeconds, stale, summary}.
export function assess(file, nowS) {
  const seen = inspect(file, nowS);
  const result = { fiveHour: null, sevenDay: null, ageSeconds: null, stale: true, summary: `unknown (${seen.why})` };
  if (seen.data) {
    for (const { spec, window } of seen.checks) {
      if (window) result[spec.name] = { pct: window.used_percentage, resetsAt: new Date(window.resets_at * 1000).toISOString() };
    }
    result.ageSeconds = seen.age;
    result.stale = seen.stale;
    const parts = seen.checks.map(({ spec, window, why }) => `${spec.short} ${window ? `${window.used_percentage}%` : `unknown (${why})`}`);
    result.summary = `${parts.join(' ')} age ${shortAge(seen.age)}`;
  }
  if (result.stale) result.summary += ' stale';
  return result;
}

export function describeUsage(file, nowS, timeZone) {
  const home = homedir();
  const shown = file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
  const seen = inspect(file, nowS);
  if (seen.why === 'no file') return [`No usage file at ${shown}: usage unknown (stale).`];
  if (!seen.data) return [`${shown} is unreadable: usage unknown (stale).`];
  const { age, checks, stale } = seen;
  const id = typeof seen.data.session_id === 'string' && SESSION_ID.test(seen.data.session_id) ? seen.data.session_id : null;
  let head = `${shown}, read ${age < 0 ? 'in the future' : `${longAge(age)} ago`}${id ? ` (session ${id.slice(0, 8)})` : ''}`;
  if (age < 0) head += ': stale (read time in the future)';
  else if (age > STALE_AFTER_S) head += `: stale (no session has reported for ${longAge(age)})`;
  else if (stale) head += ': stale (a reset has passed)';
  const lines = [head];
  for (const { spec, window, why, resetsAt } of checks) {
    if (window) lines.push(`${spec.label}: ${window.used_percentage}% used, resets ${clock(window.resets_at, nowS, timeZone)}`);
    else if (why === 'reset passed') lines.push(`${spec.label}: unknown (reset at ${clock(resetsAt, nowS, timeZone)} passed)`);
    else lines.push(`${spec.label}: unknown (${why})`);
  }
  return lines;
}

// realpath: run through a symlinked folder, argv[1] is the link and import.meta.url the target.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--json')) {
    console.error('usage: node tools/usage.mjs [--json]');
    process.exit(2);
  }
  const json = args.includes('--json');
  try {
    const [file, nowS] = [usageFile(), Date.now() / 1000];
    console.log(json ? JSON.stringify(assess(file, nowS)) : describeUsage(file, nowS).join('\n'));
  } catch (err) {
    // The message goes to stderr only: the summary is log text and never holds the word "limit".
    console.error(String(err?.message ?? err));
    const unknown = { fiveHour: null, sevenDay: null, ageSeconds: null, stale: true, summary: 'unknown (error) stale' };
    console.log(json ? JSON.stringify(unknown) : 'usage unknown (error)');
  }
}
