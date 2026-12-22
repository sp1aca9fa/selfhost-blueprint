#!/usr/bin/env node
// Agent slug gate (W103) and usage line (W101): a Claude Code PreToolUse hook on the Agent tool.
// 1. It refuses an agent start whose description does not begin `<slug>: ` (`/build` section 5
//    step 4), so tools/spend-view.mjs can count spend per task.
// 2. It then refuses a new agent while the 5-hour usage is at USAGE_LINE (95) or more: the
//    owner's "say 95%" (W101, 2026-12-07), the same line as the global "Usage" rule, so no session
//    reads it differently. The weekly window is not judged here (C56, W125): the weekly line of the
//    owner's 2026-12-22 rule is text only.
// 3. Last, it refuses a `builder` or `builder-heavy` while the task's log.md has no `Challenger:`
//    line (V11, 2026-12-22): was a second opinion on the direction needed, and what did it say.
// Wired once per machine in ~/.claude/settings.json (hooks.PreToolUse, matcher `Agent|Task`,
// command `node <blueprint>/tools/agent-slug-gate.mjs`); docs/claude-setup.md "Agent slug gate".
//
// Input: the hook JSON on stdin (tool_name, tool_input.description, ...).
// Output: exit 0 lets the call through, with no output; exit 2 with a message on stderr refuses
// it, and Claude Code hands the message to Claude. The hook writes nothing anywhere.
//
// Rules:
// - Only tool_name `Agent` or `Task` is judged; any other tool: allow. The slug comes first; a slug
//   refusal never reads usage.
// - A description matching SLUG (the same pattern build.md names) passes the slug rule.
// - A fork (subagent_type `fork`) is judged like any other agent: its runs count too.
// - Usage (W101 spec AC1-2): the reading is usage.mjs's `assess` of the status line's file (the
//   sibling usage.mjs, imported in-process; never `assessWaiting`, which sleeps up to 2 s). A
//   window counts only with a number `pct` and a `resetsAt` strictly after now (at or before now
//   the reset has passed, as usage.mjs's `reset <= nowS`). A counted window at pct >= 95 (over 100
//   too) refuses. An old reading counts as given (the real value can only be higher before the
//   reset), so `stale` and `ageSeconds` are not read. A null or malformed window is unknown, and
//   unknown never refuses.
// - Challenger (V11): the slug's newest `.agent-runs/<YYYY-MM-DD>-<slug>/`, in the first folder from
//   the input's `cwd` upward that has one. No folder, no log.md, or one that is not a regular file
//   or is over MAX_LOG_BYTES: allow. Only whether the line is there is judged, not whether it is right.
// - Any error, bad input, no reading, a usage file that is not a regular file or is over 64 KiB, a
//   read past READ_BUDGET_MS, or a run past CAP_MS: allow. A broken gate must never stop work.
//   No session id or transcript is read: usage is account-wide.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SLUG = /^[a-z0-9][a-z0-9-]*: /;
export const USAGE_LINE = 95;
export const READ_BUDGET_MS = 2000;
export const CAP_MS = 3000;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
const BUILDERS = new Set(['builder', 'builder-heavy']);
// The four forms `/build` section 8 names, after an optional list marker, time or bold; a bracket may stand for the comma.
export const CHALLENGED = /^[ \t]*(?:[-*][ \t]+)?(?:\d{1,2}:\d\d[ \t]+)?\**challenger\**:\**[ \t]*(?:blind done\b|(?:ran|not needed|not challenged)(?:,[ \t]*|[ \t]+\()[^\s<)])/im;
const WINDOWS = [['fiveHour', '5-hour']]; // weekly (sevenDay) not judged: C56, W125
const isAgentCall = (i) => !!i && typeof i === 'object' && (i.tool_name === 'Agent' || i.tool_name === 'Task');

export function judge(input) {
  if (!isAgentCall(input)) return null;
  const d = input.tool_input && input.tool_input.description;
  if (typeof d !== 'string') return null;
  if (SLUG.test(d)) return null;
  return `agent-slug-gate (W103): the description must start "<slug>: " (lowercase letters, digits and '-', then ': '), `
    + `the task's slug, or a short topic slug outside /build, e.g. "w103: review the hook". Got: ${JSON.stringify(d.slice(0, 80))}. `
    + 'Retry with the prefix.';
}

const span = (s) => {
  const m = Math.max(1, Math.ceil(s / 60));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
  return [d && `${d} d`, h && `${h} h`, min && `${min} min`].filter(Boolean).join(' ');
};

export function judgeUsage(reading, nowMs) {
  if (!reading || typeof reading !== 'object') return null;
  const over = [];
  for (const [key, label] of WINDOWS) {
    const w = reading[key];
    if (!w || typeof w !== 'object') continue;
    const resetMs = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : NaN;
    if (typeof w.pct !== 'number' || !Number.isFinite(w.pct) || !Number.isFinite(resetMs)) continue;
    if (resetMs <= nowMs || w.pct < USAGE_LINE) continue;
    over.push(`${label} ${w.pct}% (resets ${w.resetsAt}, in ${span((resetMs - nowMs) / 1000)})`);
  }
  if (!over.length) return null;
  return `agent-slug-gate (W101): usage ${over.join(', ')}: no new agents; work alone `
    + '(build, specs, filing, self-review) until the reset; never end the run, unless the global Usage rule says wait.';
}

export async function readUsageReading(nowMs, { load = () => import(new URL('./usage.mjs', import.meta.url)), env = process.env } = {}) {
  const { usageFile, assess } = await load();
  const file = usageFile(env);
  // A FIFO or a huge file would block the synchronous read past any timer: unknown instead.
  const st = statSync(file);
  if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
  return assess(file, nowMs / 1000);
}

// The log.md of the slug's newest run folder, or null.
export function runLog(cwd, slug) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
  for (let dir = cwd; ; dir = dirname(dir)) {
    let names = [];
    try { names = readdirSync(join(dir, '.agent-runs')); } catch { /* none here */ }
    const mine = names.filter((n) => /^\d{4}-\d{2}-\d{2}-/.test(n) && n.slice(11) === slug).sort();
    if (mine.length) return join(dir, '.agent-runs', mine.at(-1), 'log.md');
    if (dir === dirname(dir)) return null;
  }
}

export function judgeChallenger(input) {
  try {
    if (!isAgentCall(input) || !BUILDERS.has(input.tool_input?.subagent_type)) return null;
    const slug = SLUG.exec(input.tool_input.description)?.[0].slice(0, -2);
    const log = slug ? runLog(input.cwd, slug) : null;
    if (!log) return null;
    const st = statSync(log);
    if (!st.isFile() || st.size > MAX_LOG_BYTES || CHALLENGED.test(readFileSync(log, 'utf8'))) return null;
    return `agent-slug-gate (V11): ${log} has no "Challenger:" line. If this direction is wrong, would we find out late `
      + 'or have to redo much work? Yes or unsure: run `challenger` first (/build section 8). Then write one line in that log: '
      + '"Challenger: blind done", "Challenger: ran, <verdict>", "Challenger: not needed, <reason>" or '
      + '"Challenger: not challenged, <usage or error>", and retry.';
  } catch {
    return null;
  }
}

export async function decide(input, { read = readUsageReading, now = Date.now, budgetMs = READ_BUDGET_MS } = {}) {
  const slug = judge(input);
  if (slug) return slug;
  if (!isAgentCall(input)) return null;
  let timer;
  try {
    const late = new Promise((done) => { timer = setTimeout(() => done(null), budgetMs); timer.unref?.(); });
    const reading = await Promise.race([Promise.resolve().then(() => read(now())), late]);
    return judgeUsage(reading, now()) ?? judgeChallenger(input);
  } catch {
    return judgeChallenger(input);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  // Stdin that never closes or a hung import: allow before the hook's 5 s timeout.
  const cap = setTimeout(() => process.exit(0), CAP_MS);
  let code = 0;
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const refusal = await decide(JSON.parse(raw));
    if (refusal) { process.stderr.write(refusal + '\n'); code = 2; }
  } catch { /* allow */ }
  clearTimeout(cap);
  return code;
}

// realpath: run through a symlinked folder, argv[1] is the link and import.meta.url the target.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // exit at once: a handle left open (a hung import's timer) must not hold the verdict past the hook's timeout.
  main().then(code => process.exit(code), () => process.exit(0));
}
