#!/usr/bin/env node
// Agent slug gate (W103) and usage brake (W101, A154): a Claude Code PreToolUse hook on agent starts,
// and a PostToolUse hook that says once when a usage line is reached.
// 1. It refuses an agent start whose description does not begin `<slug>: ` (`/build` section 5
//    step 4), so tools/spend-view.mjs can count spend per task.
// 2. It then refuses a start by the usage, the numbers of the global "Usage" rule, in code so no
//    session reads them differently. A start is an Agent or Workflow call, or a SendMessage that
//    resumes a finished agent of this session; a message to an agent that wrote in the last
//    30 minutes and has not ended, to a name or to another session is never judged.
//    - 5-hour window at USAGE_LINE (95) or more: none (the owner's "say 95%", W101).
//    - Weekly at WEEK_STOP (98) or more: none. From USAGE_LINE, or from STALE_LINE (90) when the
//      reading is over 10 minutes old: only while at most MAX_AGENTS (2) then run on the machine,
//      all sessions together (the owner, 2026-12-24); no Workflow, which starts many.
//    - Pacing, from PACING_FROM: weekly under min(85, 15 + 100 x the share of its 7 days gone), no
//      line in its last 24 hours. A `Weekly line: owner says past, "<their words>"` line in the
//      task's log.md lifts this one only.
// 3. Last, it refuses a `builder` or `builder-heavy` while the task's log.md has no `Challenger:`
//    line (V11, 2026-12-22): was a second opinion on the direction needed, and what did it say.
// 4. After any tool call (PostToolUse), the session or agent that made it gets one line of context
//    the first time it is seen past 95% of the 5-hour window, or 95% or 98% of the week.
// Wired once per machine in ~/.claude/settings.json (hooks.PreToolUse, matcher
// `Agent|Task|SendMessage|Workflow`, and hooks.PostToolUse, no matcher; command
// `node <blueprint>/tools/agent-slug-gate.mjs`); docs/claude-setup.md "Agent slug gate". One file,
// since Claude's VM pins this file and usage.mjs (its own matcher is `Agent|Task` only).
//
// Input: the hook JSON on stdin (tool_name, tool_input.description, ...).
// Output: exit 0 lets the call through, with no output; exit 2 with a message on stderr refuses
// it, and Claude Code hands the message to Claude. PostToolUse: exit 0, a note as JSON on stdout.
// It writes only small marker files in ~/.local/state/usage-brake (CLAUDE_USAGE_STATE_DIR), and only
// past a weekly or 5-hour line.
//
// Rules:
// - Any other tool: allow. The slug comes first (Agent and Task only); a slug refusal never reads usage.
// - A description matching SLUG (the same pattern build.md names) passes the slug rule.
// - A fork (subagent_type `fork`) is judged like any other agent: its runs count too.
// - Usage (W101 spec AC1-2): the reading is usage.mjs's `assess` of the status line's file (the
//   sibling usage.mjs, imported in-process; never `assessWaiting`, which sleeps up to 2 s). A
//   window counts only with a number `pct` and a `resetsAt` strictly after now (at or before now
//   the reset has passed, as usage.mjs's `reset <= nowS`). An old reading counts as given (the real
//   value can only be higher before the reset). A null or malformed window is unknown, and unknown
//   never refuses. A weekly reading over OLD_WEEK_S, or with no age, stops nothing, since after a
//   free reset nothing may correct it; from STALE_LINE it still holds starts to MAX_AGENTS, whose
//   replies bring a new reading.
// - Running agents are counted from their transcripts (<config>/projects/*/*/subagents/): changed in
//   the last RUNNING_MS and not ended by the last entry (`isEnd`). An allowed start leaves a marker
//   that counts for START_MS, until its transcript is there, so starts in one message or in two
//   sessions see each other; the count and the marker are made under a lock. A continued session
//   links its agents' files into its own folder, so each agent id counts once.
// - Challenger (V11): the slug's newest `.agent-runs/<YYYY-MM-DD>-<slug>/`, in the first folder from
//   the input's `cwd` upward that has one. No folder, no log.md, or one that is not a regular file
//   or is over MAX_LOG_BYTES: allow. Only whether the line is there is judged, not whether it is right.
// - Any error, bad input, no reading, a usage file that is not a regular file or is over 64 KiB, a
//   read past READ_BUDGET_MS, or a run past CAP_MS: allow. A broken gate must never stop work.

import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SLUG = /^[a-z0-9][a-z0-9-]*: /;
export const USAGE_LINE = 95;
export const WEEK_STOP = 98;
export const STALE_LINE = 90;
export const STALE_S = 600; // usage.mjs's STALE_AFTER_S
export const OLD_WEEK_S = 6 * 3600;
export const MAX_AGENTS = 2;
export const PACING_FROM = Date.parse('2026-12-28T03:00:00+09:00');
export const RUNNING_MS = 30 * 60_000;
export const START_MS = 60_000;
export const READ_BUDGET_MS = 2000;
export const CAP_MS = 3000;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
const BUILDERS = new Set(['builder', 'builder-heavy']);
// The four forms `/build` section 8 names, after an optional list marker, time or bold; a bracket may stand for the comma.
export const CHALLENGED = /^[ \t]*(?:[-*][ \t]+)?(?:\d{1,2}:\d\d[ \t]+)?\**challenger\**:\**[ \t]*(?:blind done\b|(?:ran|not needed|not challenged)(?:,[ \t]*|[ \t]+\()[^\s<)])/im;
// The owner's word to go past the pacing line for this task, same shape as CHALLENGED.
export const PAST_LINE = /^[ \t]*(?:[-*][ \t]+)?(?:\d{1,2}:\d\d[ \t]+)?\**weekly line\**:\**[ \t]*owner says past,[ \t]*["\u201c][^"<\s]/im;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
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

// A window that counts, as {pct, resetMs, ageSeconds, text}, or null when unknown or past its reset.
function known(reading, key, label, nowMs) {
  const w = reading && typeof reading === 'object' ? reading[key] : null;
  if (!w || typeof w !== 'object') return null;
  const resetMs = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : NaN;
  if (typeof w.pct !== 'number' || !Number.isFinite(w.pct) || !Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  return { pct: w.pct, resetMs, ageSeconds: w.ageSeconds, text: `${label} ${w.pct}% (resets ${w.resetsAt}, in ${span((resetMs - nowMs) / 1000)})` };
}
const fiveHour = (reading, nowMs) => known(reading, 'fiveHour', '5-hour', nowMs);
const anyWeek = (reading, nowMs) => known(reading, 'sevenDay', 'weekly', nowMs);
// The weekly window, when read lately enough to stop work on.
const week = (reading, nowMs) => {
  const w = anyWeek(reading, nowMs);
  return typeof w?.ageSeconds === 'number' && w.ageSeconds <= OLD_WEEK_S ? w : null;
};

// The lines past which nothing starts.
export function judgeUsage(reading, nowMs) {
  const five = fiveHour(reading, nowMs), seven = week(reading, nowMs);
  const over = [five?.pct >= USAGE_LINE && five.text, seven?.pct >= WEEK_STOP && seven.text].filter(Boolean);
  if (!over.length) return null;
  return `agent-slug-gate (W101): usage ${over.join(', ')}: no new agents; work alone `
    + '(build, specs, filing, self-review) until the reset; never end the run, unless the global Usage rule says wait.';
}

// Whether the end of the week is near enough to count the running agents.
export function mustCount(reading, nowMs) {
  const w = anyWeek(reading, nowMs);
  if (!w) return null;
  const old = typeof w.ageSeconds !== 'number' || w.ageSeconds > STALE_S;
  return w.pct >= USAGE_LINE || (old && w.pct >= STALE_LINE) ? w : null;
}

// The pacing line at nowMs for a weekly reset, or null when there is none.
export function pacingLine(resetMs, nowMs) {
  const left = resetMs - nowMs;
  if (nowMs < PACING_FROM || left <= DAY) return null;
  return Math.min(85, 15 + 100 * Math.max(0, 1 - left / (7 * DAY)));
}

export function judgePacing(reading, nowMs, isPast = () => false, slug = undefined) {
  const w = week(reading, nowMs);
  const line = w && pacingLine(w.resetMs, nowMs);
  if (!w || line === null || w.pct < line || isPast()) return null;
  return `agent-slug-gate (W101): usage ${w.text} is at or over the weekly pacing line (${line.toFixed(1)}% now): start no agent and no long `
    + 'or unattended work until the line has risen past it. If the owner said to go past it for this task, '
    + (slug ? 'write' : 'start agents under the task\'s slug instead (this call names no task), with')
    + ' `Weekly line: owner says past, "<their words>"` in .agent-runs/<date>-<slug>/log.md; never on your own judgment.';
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

// The task's log.md as text; null: no folder, no log, not a regular file or too big.
function logText(cwd, slug) {
  try {
    const log = slug ? runLog(cwd, slug) : null;
    if (!log) return null;
    const st = statSync(log);
    return st.isFile() && st.size <= MAX_LOG_BYTES ? { log, text: readFileSync(log, 'utf8') } : null;
  } catch {
    return null;
  }
}
const slugOf = (description) => (typeof description === 'string' ? SLUG.exec(description)?.[0].slice(0, -2) : undefined);

export function judgeChallenger(input) {
  try {
    if (!isAgentCall(input) || !BUILDERS.has(input.tool_input?.subagent_type)) return null;
    const found = logText(input.cwd, slugOf(input.tool_input.description));
    if (!found || CHALLENGED.test(found.text)) return null;
    return `agent-slug-gate (V11): ${found.log} has no "Challenger:" line. If this direction is wrong, would we find out late `
      + 'or have to redo much work? Yes or unsure: run `challenger` first (/build section 8). Then write one line in that log: '
      + '"Challenger: blind done", "Challenger: ran, <verdict>", "Challenger: not needed, <reason>" or '
      + '"Challenger: not challenged, <usage or error>", and retry.';
  } catch {
    return null;
  }
}

const configDir = (env) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const stateDir = (env) => env.CLAUDE_USAGE_STATE_DIR || join(homedir(), '.local/state/usage-brake');
const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };

function readPart(file, fromEnd, bytes = 65536) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    const buf = Buffer.alloc(Math.min(size, bytes));
    const got = readSync(fd, buf, 0, buf.length, fromEnd ? size - buf.length : 0);
    return buf.subarray(0, got).toString('utf8').trim().split('\n');
  } finally {
    closeSync(fd);
  }
}

// Whether a transcript entry ends the agent's run: its report handed in, a last answer, an API error
// (a usage stop too) or an interrupt.
export function isEnd(e) {
  if (e?.type === 'assistant') {
    return e.isApiErrorMessage === true || ['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(e.message?.stop_reason);
  }
  if (e?.type !== 'user') return false;
  if (e.toolEndsTurn === true) return true;
  const c = e.message?.content;
  const text = Array.isArray(c) ? c.find((x) => x?.type === 'text')?.text : c;
  return typeof text === 'string' && text.startsWith('[Request interrupted');
}

// Changed lately enough to be running.
const isRecent = (file, nowMs) => nowMs - statSync(file).mtimeMs <= RUNNING_MS;

// Running: the last entry that says anything about the run is no end. Entries of other types
// (attachments, records) are passed over; a last line cut or unknown counts as running.
export function isRunning(file) {
  const lines = readPart(file, true);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const e = parse(lines[i]);
    if (!e) return true;
    if (e.type === 'user' || e.type === 'assistant' || String(e.type).startsWith('api-request')) return !isEnd(e);
  }
  return true;
}

// The agents running on this machine, every session: {id, session, project, startMs}.
export function runningAgents(config, nowMs) {
  const list = (dir) => { try { return readdirSync(dir); } catch { return []; } };
  const projects = join(config, 'projects');
  const out = new Map();
  for (const project of list(projects)) {
    for (const session of list(join(projects, project))) {
      if (session.includes('.')) continue; // a transcript, not a session's folder
      const folder = join(projects, project, session, 'subagents');
      let names = [];
      // The tree: a workflow's agents have a folder below.
      try { names = readdirSync(folder, { recursive: true }); } catch { /* none */ }
      for (const name of names) {
        const id = /^agent-(.+)\.jsonl$/.exec(basename(name))?.[1];
        if (!id || out.has(id)) continue;
        try {
          const file = join(folder, name);
          if (!isRecent(file, nowMs) || !isRunning(file)) continue;
          // Its prompt's time: an entry before it can be a queued message, older than the start.
          const prompt = readPart(file, false).map(parse).find((e) => e?.type === 'user');
          out.set(id, { id, session, project, startMs: Date.parse(prompt?.timestamp) || 0 });
        } catch { /* gone between list and read */ }
      }
    }
  }
  return [...out.values()];
}

// Takes the lock, or goes on without it after a second: a broken lock must never stop work.
async function locked(dir, work) {
  const lock = join(dir, 'lock');
  let mine = false;
  for (let i = 0; i < 40 && !mine; i += 1) {
    try {
      mkdirSync(lock);
      mine = true;
    } catch {
      try { if (Math.abs(Date.now() - statSync(lock).mtimeMs) > 5000) rmSync(lock, { recursive: true, force: true }); } catch { /* just freed */ }
      await new Promise((done) => { setTimeout(done, 25); });
    }
  }
  try { return work(); } finally { if (mine) rmSync(lock, { recursive: true, force: true }); }
}

// Weekly 95 to 98%: the refusal, or null with a marker left for the start (`resumed`: its agent id).
async function judgeCount(w, nowMs, resumed, env) {
  const dir = stateDir(env);
  mkdirSync(dir, { recursive: true });
  return locked(dir, () => {
    const starts = [];
    for (const name of readdirSync(dir)) {
      const m = /^start-(\d+)-[0-9a-f]+(?:-(.+))?$/.exec(name);
      if (!m) continue;
      if (Math.abs(nowMs - Number(m[1])) > START_MS) rmSync(join(dir, name), { force: true });
      else starts.push({ ms: Number(m[1]), id: m[2] });
    }
    const first = Math.min(...starts.map((s) => s.ms));
    // An agent begun after the oldest live marker is that marker's or a later one's, never both.
    const all = runningAgents(configDir(env), nowMs).filter((a) => !starts.some((s) => s.id === a.id));
    const running = all.filter((a) => a.startMs < first);
    const fresh = Math.max(starts.length, all.length - running.length);
    const count = running.length + fresh;
    if (count >= MAX_AGENTS) {
      const where = running.map((a) => `${a.project.split('-').slice(-2).join('-')} ${a.session.slice(0, 8)}`);
      return `agent-slug-gate (W101): usage ${w.text}: near the end of the week at most ${MAX_AGENTS} agents run on this machine, all sessions `
        + `together, and ${count} do (${[...where, ...(fresh ? [`${fresh} just started`] : [])].join('; ')}). `
        + 'Work alone and retry when one is back.';
    }
    writeFileSync(join(dir, `start-${nowMs}-${randomBytes(4).toString('hex')}${resumed ? `-${resumed}` : ''}`), '');
    return null;
  });
}

// What a call starts: null (nothing), or {slug, workflow, resumed}.
function startOf(input, nowMs) {
  if (isAgentCall(input)) return { slug: slugOf(input.tool_input?.description) };
  if (input?.tool_name === 'Workflow') return { workflow: true };
  if (input?.tool_name !== 'SendMessage') return null;
  const to = input.tool_input?.to, main = input.transcript_path;
  if (typeof to !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(to) || typeof main !== 'string') return null;
  const file = join(dirname(main), basename(main, '.jsonl'), 'subagents', `agent-${to}`);
  try {
    if (isRecent(`${file}.jsonl`, nowMs) && isRunning(`${file}.jsonl`)) return null;
  } catch {
    return null; // a name, another session, "main"
  }
  let meta = null;
  try { meta = parse(readFileSync(`${file}.meta.json`, 'utf8')); } catch { /* no slug known */ }
  return { slug: slugOf(meta?.description), resumed: to };
}

export async function decide(input, { read = readUsageReading, now = Date.now, budgetMs = READ_BUDGET_MS, env = process.env } = {}) {
  const slug = judge(input);
  if (slug) return slug;
  const start = startOf(input, now());
  if (!start) return null;
  let timer, reading = null;
  try {
    const late = new Promise((done) => { timer = setTimeout(() => done(null), budgetMs); timer.unref?.(); });
    reading = await Promise.race([Promise.resolve().then(() => read(now())), late]);
  } catch { /* unknown */ } finally {
    clearTimeout(timer);
  }
  const isPast = () => PAST_LINE.test(logText(input.cwd, start.slug)?.text ?? '');
  const refusal = judgeUsage(reading, now()) ?? judgePacing(reading, now(), isPast, start.slug) ?? judgeChallenger(input);
  if (refusal) return refusal;
  const w = mustCount(reading, now());
  if (!w) return null;
  if (start.workflow) return `agent-slug-gate (W101): usage ${w.text}: no Workflow near the end of the week, it starts many agents.`;
  try {
    return await judgeCount(w, now(), start.resumed, env);
  } catch {
    return null;
  }
}

// The lines past, each with its text for the session and for an agent.
function notes(reading, nowMs) {
  const five = fiveHour(reading, nowMs), seven = week(reading, nowMs);
  const cut = 'You may be cut off before you finish: put the findings you have so far in your next reply. No early stop, no extra files.';
  const handIn = 'Finish the step you are on, start no other, and hand in now: what you found or did, what is left, which files hold partial edits.';
  // Past 98% the pacing line (at most 85%) holds too, until the week's last day.
  const alone = seven && pacingLine(seven.resetMs, nowMs) !== null
    ? 'then no long or unattended work until the last 24 hours before the reset (the pacing line).' : 'then work alone to 100%.';
  const out = [];
  if (five?.pct >= USAGE_LINE) {
    out.push({ level: 'five95', w: five, agent: handIn,
      main: 'Start and resume no agent; the running ones were told to hand in what they have. Name them in the hand-off, do light work until they are back, then work alone and go on after the reset.' });
  }
  if (seven?.pct >= WEEK_STOP) {
    out.push({ level: 'week98', w: seven, agent: handIn,
      main: 'Start and resume no agent; the running ones were told to hand in what they have. Commit, update the hand-off, book a wake for just after the reset, ' + alone });
  } else if (seven?.pct >= USAGE_LINE) {
    out.push({ level: 'week95', w: seven, agent: cut,
      main: `Commit what is finished and update the hand-off now. A new agent only while at most ${MAX_AGENTS} then run on this machine, all sessions together (this hook counts).` });
  }
  return out;
}

export async function note(input, { read = readUsageReading, now = Date.now, env = process.env } = {}) {
  const who = input?.agent_id ?? input?.session_id;
  if (typeof who !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(who)) return null;
  const reading = await read(now());
  const due = notes(reading, now());
  const dir = stateDir(env);
  // One marker per window: its reset rounded to the hour, as readings differ by seconds. Well under
  // the line again with the same reset (a free reset): the marker goes, so the next time is said.
  const marker = (level, w) => join(dir, `note-${level}-${Math.round(w.resetMs / HOUR)}-${who}`);
  for (const [w, levels] of [[fiveHour(reading, now()), ['five95']], [week(reading, now()), ['week95', 'week98']]]) {
    if (w && w.pct < STALE_LINE) for (const level of levels) rmSync(marker(level, w), { force: true });
  }
  if (!due.length) return null;
  mkdirSync(dir, { recursive: true });
  const said = [];
  for (const { level, w, agent, main } of due) {
    try { writeFileSync(marker(level, w), '', { flag: 'wx' }); } catch { continue; }
    said.push(`Usage (agent-slug-gate, W101): ${w.text}. ${input.agent_id ? agent : main}`);
  }
  if (!said.length) return null;
  for (const name of readdirSync(dir)) {
    const hour = Number(/^note-[a-z0-9]+-(\d+)-/.exec(name)?.[1]);
    if (hour * HOUR < now() - DAY) rmSync(join(dir, name), { force: true });
  }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: said.join('\n') } });
}

async function main() {
  // Stdin that never closes or a hung import: allow before the hook's 5 s timeout.
  const cap = setTimeout(() => process.exit(0), CAP_MS);
  let code = 0;
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw);
    if (input?.hook_event_name === 'PostToolUse') {
      const text = await note(input);
      if (text) await new Promise((done) => { process.stdout.write(text, done); });
      clearTimeout(cap);
      return 0;
    }
    const refusal = await decide(input);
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
