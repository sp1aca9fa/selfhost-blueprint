import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isEnd, judge, judgeChallenger, judgePacing, judgeUsage, decide, mustCount, note, pacingLine, readUsageReading, runLog, runningAgents, MAX_FILE_BYTES, PACING_FROM } from './agent-slug-gate.mjs';

// First: a forgotten injection reads no file, never the live ~/.claude/usage.json.
const TMP = mkdtempSync(path.join(os.tmpdir(), 'slug-gate-'));
process.env.CLAUDE_USAGE_FILE = path.join(TMP, 'never-written.json');
process.env.CLAUDE_USAGE_STATE_DIR = path.join(TMP, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, 'config');
test.after(() => rmSync(TMP, { recursive: true, force: true }));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tool = path.join(HERE, 'agent-slug-gate.mjs');
const run = input => spawnSync(process.execPath, [tool], { input, encoding: 'utf8', env: process.env });
const call = (description, tool_name = 'Agent') => ({ tool_name, tool_input: { description, prompt: 'x' } });

// The real usage.mjs: the sibling in tools/, else the repo's tools/ above the draft folder.
function findUsage() {
  if (existsSync(path.join(HERE, 'usage.mjs'))) return path.join(HERE, 'usage.mjs');
  for (let dir = path.dirname(HERE); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'tools', 'usage.mjs'))) return path.join(dir, 'tools', 'usage.mjs');
  }
  throw new Error('tools/usage.mjs not found');
}
const USAGE_MJS = findUsage();
const usage = await import(pathToFileURL(USAGE_MJS).href);

test('a slug prefix passes, for Agent and Task', () => {
  assert.equal(judge(call('w103: review the hook')), null);
  assert.equal(judge(call('g52-part5: test', 'Task')), null);
  assert.equal(judge(call('9x: a')), null);
});

test('no prefix, wrong case, no space, leading dash or space: refused', () => {
  for (const d of ['Review the hook', 'W103: review', 'w103:review', '-w: x', ' w103: x', 'w_1: x', '']) {
    assert.match(judge(call(d)) ?? '', /must start "<slug>: "/, d);
  }
});

test('other tools and bad input: allowed', () => {
  assert.equal(judge(call('no prefix', 'Bash')), null);
  assert.equal(judge(null), null);
  assert.equal(judge({ tool_name: 'Agent' }), null);
  assert.equal(judge({ tool_name: 'Agent', tool_input: { description: 5 } }), null);
});

test('CLI in place: exit 2 with the message on stderr, exit 0 otherwise', () => {
  const bad = run(JSON.stringify(call('Review it')));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /W103/);
  assert.equal(bad.stdout, '');
  assert.equal(run(JSON.stringify(call('w103: ok'))).status, 0);
  assert.equal(run('not json').status, 0);
  assert.equal(run('').status, 0);
});

// Usage readings as usage.mjs's assess gives them, at a fixed clock.
const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const at = (s) => new Date(NOW + s * 1000).toISOString();
const win = (pct, inS = 3600) => ({ pct, resetsAt: at(inS), ageSeconds: 4 });
const reading = (five, seven, extra = {}) => ({ fiveHour: five, sevenDay: seven, ageSeconds: 4, stale: false, ...extra });

test('usage: both windows under 95 allow', () => {
  assert.equal(judgeUsage(reading(win(94), win(94.9, 86400)), NOW), null);
  assert.equal(judgeUsage(reading(win(0), win(50, 86400)), NOW), null);
});

test('usage: 94 allows and 95 refuses, 5-hour window', () => {
  assert.equal(judgeUsage(reading(win(94), win(10, 86400)), NOW), null);
  const m = judgeUsage(reading(win(95), win(10, 86400)), NOW);
  assert.match(m ?? '', /^agent-slug-gate \(W101\): usage 5-hour 95% \(resets 2026-12-11T13:00:00\.000Z, in 1 h\)/);
  assert.doesNotMatch(m, /weekly/);
});

test('usage: weekly refuses from 98, with or without the 5-hour window', () => {
  for (const p of [10, 95, 97.9]) assert.equal(judgeUsage(reading(win(10), win(p, 3 * 86400)), NOW), null, String(p));
  for (const p of [98, 100, 103]) assert.match(judgeUsage(reading(null, win(p, 3600)), NOW) ?? '', /^agent-slug-gate \(W101\): usage weekly/, String(p));
});

test('usage: the message names each window over its line, with the fixed instruction', () => {
  const m = judgeUsage(reading(win(96, 2400), win(103, 86400)), NOW);
  assert.match(m, /^agent-slug-gate \(W101\): usage 5-hour 96% \(resets [^)]+, in 40 min\), weekly 103% \(resets [^)]+, in 1 d\): /);
  assert.ok(m.endsWith('no new agents; work alone (build, specs, filing, self-review) until the reset; never end the run, unless the global Usage rule says wait.'));
});

test('usage: a reset at or before now has passed; one second later still counts', () => {
  assert.equal(judgeUsage(reading(win(100, -1), null), NOW), null);
  assert.equal(judgeUsage(reading(win(100, 0), null), NOW), null);
  assert.match(judgeUsage(reading(win(100, 1), null), NOW) ?? '', /5-hour 100%/);
  assert.match(judgeUsage(reading(win(10), win(99, 0)), NOW) ?? 'allowed', /allowed/);
});

test('usage: a null window counts the other only; malformed readings and windows allow', () => {
  assert.match(judgeUsage(reading(win(96), null), NOW) ?? '', /5-hour 96%/);
  assert.equal(judgeUsage(reading(null, win(96, 86400)), NOW), null);
  assert.equal(judgeUsage(reading(null, null), NOW), null);
  for (const bad of [null, undefined, 'x', 5, [], {}]) assert.equal(judgeUsage(bad, NOW), null, String(bad));
  const broken = [{ pct: '99', resetsAt: at(60) }, { resetsAt: at(60) }, { pct: 99 }, { pct: 99, resetsAt: 'soon' },
    { pct: 99, resetsAt: 1797000000 }, { pct: NaN, resetsAt: at(60) }, { percent: 99, resetsAt: at(60) }, 'x'];
  for (const w of broken) assert.equal(judgeUsage(reading(w, w), NOW), null, JSON.stringify(w));
});

test('usage: an old reading still counts', () => {
  assert.match(judgeUsage(reading(win(96), null, { stale: true, ageSeconds: 5000 }), NOW) ?? '', /5-hour 96%/);
  assert.match(judgeUsage(reading({ ...win(96), ageSeconds: null }, null, { stale: true, ageSeconds: null }), NOW) ?? '', /96%/);
});

const counting = (value) => {
  const read = (n) => { read.calls += 1; return value; };
  read.calls = 0;
  return read;
};

test('order: the slug refusal comes first and reads no usage; other tools read none', async () => {
  const read = counting(reading(win(99), null));
  assert.match(await decide(call('Review it'), { read, now: () => NOW }), /W103/);
  assert.equal(await decide(call('no prefix', 'Bash'), { read, now: () => NOW }), null);
  assert.equal(await decide(null, { read, now: () => NOW }), null);
  assert.equal(read.calls, 0);
  assert.match(await decide(call('w101: x', 'Task'), { read, now: () => NOW }), /W101\): usage 5-hour 99%/);
  assert.equal(read.calls, 1);
});

test('fail open: a reader that throws, rejects, gives nothing or never answers allows', async () => {
  const ok = call('w101: x');
  const readers = [() => { throw new Error('x'); }, async () => { throw new Error('x'); }, () => null, async () => undefined];
  for (const read of readers) assert.equal(await decide(ok, { read, now: () => NOW }), null);
  const started = performance.now(); // monotonic: the WSL wall clock can jump
  const hung = decide(ok, { read: () => new Promise(() => {}), now: () => NOW, budgetMs: 50 });
  const result = await Promise.race([hung, new Promise((done) => setTimeout(() => done('hung'), 1500))]);
  assert.equal(result, null);
  assert.ok(performance.now() - started < 1500);
});

test('fail open: a missing usage module, a missing export or a missing file allows', async () => {
  const ok = call('w101: x');
  const via = (load, env = { CLAUDE_USAGE_FILE: path.join(TMP, 'absent.json') }) => (n) => readUsageReading(n, { load, env });
  assert.equal(await decide(ok, { read: via(() => import('./no-such-usage.mjs')) }), null);
  assert.equal(await decide(ok, { read: via(() => ({})) }), null);
  assert.equal(await decide(ok, { read: via(() => ({ usageFile: usage.usageFile })) }), null);
  assert.equal(await decide(ok, { read: via(() => usage) }), null);
});

// Writes a usage file through usage.mjs's own status-line path, from Claude Code's rate_limits and
// a transcript whose last reply is a second old (it dates the reading).
const H = 3600;
function writeUsage(file, five, seven, nowS = Date.now() / 1000) {
  const rate_limits = {};
  if (five !== null) rate_limits.five_hour = { used_percentage: five, resets_at: Math.floor(nowS) + H };
  if (seven !== null) rate_limits.seven_day = { used_percentage: seven, resets_at: Math.floor(nowS) + 3 * 24 * H };
  rmSync(file, { force: true });
  const transcript_path = path.join(TMP, 'dated.jsonl');
  writeFileSync(transcript_path, JSON.stringify({ type: 'assistant', timestamp: new Date((nowS - 1) * 1000).toISOString(), message: { model: 'claude' } }) + '\n');
  assert.equal(usage.recordStatus({ rate_limits, transcript_path }, { file, nowS }).saved, true);
  assert.match(readFileSync(file, 'utf8'), /"seen_at"/);
  return file;
}
let fileCount = 0;
const freshFile = () => path.join(TMP, `usage-${fileCount += 1}.json`);

test('contract: the real usage.mjs reading refuses at 95 and allows at 94 on the 5-hour window; weekly at 98', async () => {
  const ok = call('w101: x');
  const through = (file, now = Date.now) => decide(ok, { now, env: machine().env, read: (n) => readUsageReading(n, { load: () => usage, env: { CLAUDE_USAGE_FILE: file } }) });
  assert.equal(await through(writeUsage(freshFile(), 94, 94)), null);
  assert.match(await through(writeUsage(freshFile(), 95, 10)) ?? '', /5-hour 95%/);
  assert.equal(await through(writeUsage(freshFile(), 10, 95)), null);
  assert.match(await through(writeUsage(freshFile(), null, 98)) ?? '', /weekly 98% .*no new agents/);
  const passed = writeUsage(freshFile(), 99, null);
  assert.equal(await through(passed, () => Date.now() + 2 * H * 1000), null);
});

// CLI layouts in temp folders: bare/ (the gate alone) and paired/ (gate and usage.mjs side by side,
// as in tools/).
const BARE = path.join(TMP, 'bare');
const PAIRED = path.join(TMP, 'paired');
for (const dir of [BARE, PAIRED]) { mkdirSync(dir); copyFileSync(tool, path.join(dir, 'agent-slug-gate.mjs')); }
copyFileSync(USAGE_MJS, path.join(PAIRED, 'usage.mjs'));
const LINKED = path.join(TMP, 'linked'); symlinkSync(PAIRED, LINKED);
// A usage.mjs whose import never ends and leaves a timer running.
const HUNG = path.join(TMP, 'hung');
mkdirSync(HUNG); copyFileSync(tool, path.join(HUNG, 'agent-slug-gate.mjs'));
writeFileSync(path.join(HUNG, 'usage.mjs'), 'setInterval(() => {}, 1000); await new Promise(() => {});\n');
const cli = (dir, file, input = JSON.stringify(call('w101: x'))) => spawnSync(process.execPath, [path.join(dir, 'agent-slug-gate.mjs')],
  { input, encoding: 'utf8', timeout: 4000, env: { ...process.env, CLAUDE_USAGE_FILE: file } });

test('CLI paired: 96% refuses with exit 2, 50% allows with no output, nothing written', () => {
  const folder = mkdtempSync(path.join(TMP, 'w-'));
  const high = writeUsage(path.join(folder, 'high.json'), 96, 10);
  const low = writeUsage(path.join(folder, 'low.json'), 50, 50);
  const snap = () => JSON.stringify([readdirSync(folder).sort(), ...[high, low].map((f) => [readFileSync(f, 'utf8'), statSync(f).mtimeMs])]);
  const before = snap();
  const refused = cli(PAIRED, high);
  assert.equal(refused.signal, null);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^agent-slug-gate \(W101\): usage 5-hour 96%/);
  assert.equal(cli(LINKED, high).status, 2);
  assert.equal(refused.stdout, '');
  const allowed = cli(PAIRED, low);
  assert.deepEqual([allowed.status, allowed.stdout, allowed.stderr], [0, '', '']);
  assert.equal(cli(PAIRED, high, JSON.stringify(call('no slug'))).stderr.includes('W103'), true);
  assert.equal(snap(), before);
});

test('CLI paired: a FIFO, a file over 64 KiB or a directory at the path allows', { skip: spawnSync('mkfifo', ['--version']).error ? 'no mkfifo' : false }, () => {
  const fifo = path.join(TMP, 'usage.fifo');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const r = cli(PAIRED, fifo);
  assert.deepEqual([r.signal, r.status], [null, 0]);
  const big = writeUsage(freshFile(), 99, null);
  appendFileSync(big, ' '.repeat(MAX_FILE_BYTES + 10));
  assert.deepEqual([cli(PAIRED, big).signal, cli(PAIRED, big).status], [null, 0]);
  const dir = mkdtempSync(path.join(TMP, 'd-'));
  assert.deepEqual([cli(PAIRED, dir).signal, cli(PAIRED, dir).status], [null, 0]);
});

test('CLI paired: stdin that never ends allows within 4.5 s', async () => {
  const started = performance.now(); // monotonic: the WSL wall clock can jump
  const child = spawn(process.execPath, [path.join(PAIRED, 'agent-slug-gate.mjs')], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const kill = setTimeout(() => child.kill(), 4500);
  const [code, signal] = await new Promise((done) => child.on('exit', (c, s) => done([c, s])));
  clearTimeout(kill);
  assert.deepEqual([code, signal], [0, null]);
  assert.ok(performance.now() - started < 4500);
});

test('CLI hung usage.mjs: a hung import with an open timer still allows', () => {
  const r = cli(HUNG, writeUsage(freshFile(), 96, null));
  assert.deepEqual([r.signal, r.status], [null, 0]);
});

test('CLI bare: without usage.mjs, usage allows and the slug still refuses', () => {
  const high = writeUsage(freshFile(), 99, 99);
  assert.deepEqual([cli(BARE, high).status, cli(BARE, high).stderr], [0, '']);
  const bad = cli(BARE, high, JSON.stringify(call('Review it')));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /W103/);
});

// V11: a builder start needs the task's Challenger line. A project folder with run folders and logs.
let projects = 0;
const project = (logs) => {
  const root = path.join(TMP, `project-${projects += 1}`);
  mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
  for (const [dir, text] of Object.entries(logs)) {
    mkdirSync(path.join(root, '.agent-runs', dir), { recursive: true });
    if (text !== null) writeFileSync(path.join(root, '.agent-runs', dir, 'log.md'), text);
  }
  return root;
};
const start = (cwd, slug = 'v11-x', subagent_type = 'builder') => ({ cwd, tool_name: 'Agent', tool_input: { description: `${slug}: part 1`, subagent_type } });

test('challenger: no line refuses builder and builder-heavy, naming the log; other agents pass', () => {
  const root = project({ '2026-12-22-v11-x': 'tier 2\nThe challenger: later\n' });
  const log = path.join(root, '.agent-runs', '2026-12-22-v11-x', 'log.md');
  for (const type of ['builder', 'builder-heavy']) {
    const m = judgeChallenger(start(path.join(root, 'sub', 'deep'), 'v11-x', type)) ?? '';
    assert.ok(m.startsWith(`agent-slug-gate (V11): ${log} has no "Challenger:" line.`), m);
  }
  for (const type of ['challenger', 'code-reviewer', 'fork', null]) assert.equal(judgeChallenger(start(root, 'v11-x', type)), null);
});

test('challenger: each accepted form passes; an empty, unfilled or other answer does not', () => {
  const verdict = (line) => judgeChallenger(start(project({ '2026-12-22-v11-x': `tier 2\n${line}\nnext\n` })));
  for (const line of ['Challenger: blind done', 'Challenger: ran, stay the course', '- challenger: not needed, a small fix',
    '**Challenger:** not challenged, 5-hour window at 96%', '**Challenger**: not needed, x', '- 13:05 Challenger: ran, x',
    'Challenger: not needed (small fix)']) assert.equal(verdict(line), null, line);
  for (const line of ['Challenger:', 'Challenger: none', 'Challenger: ran', 'Challenger: not needed,', 'Challenger: ran, <verdict>', 'Challenger: not needed ()',
    'no Challenger: ran, x']) assert.match(verdict(line) ?? '', /V11/, line);
});

test('challenger: the newest folder of exactly this slug counts', () => {
  const ok = 'Challenger: blind done\n';
  assert.match(judgeChallenger(start(project({ '2026-12-01-v11-x': ok, '2026-12-22-v11-x': 'tier 2\n' }))) ?? '', /2026-12-22-v11-x/);
  assert.equal(judgeChallenger(start(project({ '2026-12-01-v11-x': 'tier 2\n', '2026-12-22-v11-x': ok }))), null);
  assert.equal(judgeChallenger(start(project({ '2026-12-22-v11-x-more': 'tier 2\n', '2026-12-22-a-v11-x': 'tier 2\n' }))), null);
});

test('challenger: no folder, no log, a folder as log, no cwd or a relative one: allowed', () => {
  assert.equal(judgeChallenger(start(project({}))), null);
  const root = project({ '2026-12-22-v11-x': null });
  assert.equal(judgeChallenger(start(root)), null);
  mkdirSync(path.join(root, '.agent-runs', '2026-12-22-v11-x', 'log.md'));
  assert.equal(judgeChallenger(start(root)), null);
  for (const cwd of [undefined, 5, '', 'sub']) assert.equal(judgeChallenger(start(cwd)), null, String(cwd));
  assert.equal(runLog('/', 'v11-no-such-slug'), null);
});

test('challenger: usage is said first; with usage unknown or failing the line is still asked for', async () => {
  const input = start(project({ '2026-12-22-v11-x': 'tier 2\n' }));
  const via = (read) => decide(input, { read, now: () => NOW });
  assert.match(await via(() => reading(win(99), null)), /W101/);
  assert.match(await via(() => reading(win(10), null)), /V11/);
  assert.match(await via(() => null), /V11/);
  assert.match(await via(() => { throw new Error('x'); }), /V11/);
});

test('challenger, CLI: exit 2 with the V11 message, exit 0 once the line is written', () => {
  const root = project({ '2026-12-22-v11-x': 'tier 2\n' });
  const low = writeUsage(freshFile(), 50, 50);
  const refused = cli(PAIRED, low, JSON.stringify(start(root)));
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^agent-slug-gate \(V11\)/);
  appendFileSync(path.join(root, '.agent-runs', '2026-12-22-v11-x', 'log.md'), 'Challenger: not needed, a fix\n');
  assert.deepEqual([cli(PAIRED, low, JSON.stringify(start(root))).status], [0]);
});

// The usage brake (A154): agents on the machine, starts at one moment, resumes, pacing, notes.
let machines = 0;
const machine = () => {
  const root = path.join(TMP, `machine-${machines += 1}`);
  const env = { CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CLAUDE_USAGE_STATE_DIR: path.join(root, 'state') };
  const transcript = (session, project = '-home-u-code-saku') => path.join(env.CLAUDE_CONFIG_DIR, 'projects', project, `${session}.jsonl`);
  const agent = (id, last, { session = 'aaaaaaaa-1', ageS = 5, startS = 600, description, project } = {}) => {
    const dir = path.join(transcript(session, project).replace(/\.jsonl$/, ''), 'subagents');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `agent-${id}.jsonl`);
    writeFileSync(file, [{ type: 'user', timestamp: at(-startS), message: { content: 'go' } }, ...last].map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
    utimesSync(file, NOW / 1000 - ageS, NOW / 1000 - ageS);
    if (description) writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ description }));
  };
  const ask = (input, seven, now = NOW, five = win(10)) => decide(input, { env, now: () => now, read: () => reading(five, seven) });
  return { root, env, agent, ask, transcript, running: () => runningAgents(env.CLAUDE_CONFIG_DIR, NOW).map((a) => a.id).sort() };
};
const BUSY = [{ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] } }];
const DONE = [...BUSY, { type: 'user', toolEndsTurn: true, message: { content: [{ type: 'tool_result' }] } }];
const LATE = win(96, 20 * 3600);

test('brake: which last entry ends an agent', () => {
  const m = machine();
  m.agent('busy', BUSY);
  m.agent('result', [...BUSY, { type: 'user', message: { content: [{ type: 'tool_result' }] } }]);
  m.agent('asking', [...DONE, { type: 'api-request' }]);
  m.agent('cutline', [...BUSY, '{"type":"assi']);
  m.agent('done', DONE);
  m.agent('noted', [...DONE, { type: 'attachment' }]);
  m.agent('answered', [{ type: 'assistant', message: { stop_reason: 'end_turn', content: [] } }]);
  m.agent('limit', [{ type: 'assistant', isApiErrorMessage: true, message: { stop_reason: null, content: [] } }]);
  m.agent('stopped', [{ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }]);
  m.agent('silent', BUSY, { ageS: 31 * 60 });
  m.agent('quiet', BUSY, { ageS: 29 * 60 });
  m.agent('other', BUSY, { session: 'bbbbbbbb-2', project: '-home-u-code-kanri' });
  assert.deepEqual(m.running(), ['asking', 'busy', 'cutline', 'other', 'quiet', 'result']);
  assert.equal(isEnd(null), false);
  assert.deepEqual(runningAgents(path.join(m.root, 'none'), NOW), []);
});

test('brake: from 95% weekly the third agent on the machine is refused, naming where the others run', async () => {
  const m = machine();
  m.agent('one', BUSY);
  assert.equal(await m.ask(call('w1: x'), LATE), null);
  const n = machine();
  n.agent('one', BUSY);
  n.agent('two', BUSY, { session: 'bbbbbbbb-2', project: '-home-u-code-kanri' });
  n.agent('old', DONE);
  const text = await n.ask(call('w1: x'), LATE);
  assert.match(text, /^agent-slug-gate \(W101\): usage weekly 96% .* and 2 do \(/);
  assert.match(text, /code-saku aaaaaaaa/);
  assert.match(text, /code-kanri bbbbbbbb/);
  assert.equal(await n.ask(call('w1: x'), win(94.9, 20 * 3600)), null);
  assert.equal(existsSync(m.env.CLAUDE_USAGE_STATE_DIR), true);
});

test('brake: four starts at one moment give two; the marker gives way to its transcript', async () => {
  const m = machine();
  const got = await Promise.all([1, 2, 3, 4].map((i) => m.ask(call(`w1: ${i}`), LATE)));
  assert.equal(got.filter((x) => x === null).length, 2);
  assert.match(got.find((x) => x !== null), /2 just started/);
  // Both now have transcripts: still two, not four; once one is back and the minute is over, one more.
  m.agent('one', BUSY, { startS: -1 });
  m.agent('two', DONE, { startS: -1 });
  assert.match(await m.ask(call('w1: 5'), LATE, NOW + 30_000), /and 2 do/);
  assert.equal(await m.ask(call('w1: 5'), LATE, NOW + 61_000), null);
  assert.match(await m.ask(call('w1: 6'), LATE, NOW + 62_000), /and 2 do/);
});

test('brake: separate processes see each other through the lock', async () => {
  const m = machine();
  const file = writeUsage(freshFile(), 10, 96);
  const env = { ...process.env, ...m.env, CLAUDE_USAGE_FILE: file };
  const codes = await Promise.all([1, 2, 3, 4].map((i) => new Promise((done) => {
    const child = spawn(process.execPath, [path.join(PAIRED, 'agent-slug-gate.mjs')], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('exit', done);
    child.stdin.end(JSON.stringify(call(`w1: ${i}`)));
  })));
  assert.deepEqual(codes.sort(), [0, 0, 2, 2]);
});

test('brake: a lock left by a crash is taken over; a state folder that cannot be made allows', async () => {
  const m = machine();
  const lock = path.join(m.env.CLAUDE_USAGE_STATE_DIR, 'lock');
  mkdirSync(lock, { recursive: true });
  utimesSync(lock, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  assert.equal(await m.ask(call('w1: x'), LATE), null);
  assert.equal(existsSync(lock), false);
  const n = machine();
  mkdirSync(n.root, { recursive: true });
  writeFileSync(n.env.CLAUDE_USAGE_STATE_DIR, 'a file');
  assert.equal(await n.ask(call('w1: x'), LATE), null);
});

test('brake: an old weekly reading counts from 90%', () => {
  const old = (pct, ageSeconds) => mustCount(reading(null, { ...win(pct, 20 * 3600), ageSeconds }), NOW);
  assert.equal(old(94, 600), null);
  assert.equal(old(89.9, 5000), null);
  assert.ok(old(90, 601));
  assert.ok(old(90, null));
  assert.equal(mustCount(reading(null, win(97, -1)), NOW), null);
});

test('brake: a resume of a finished agent is a start; a message to a running one, a name or a session is not', async () => {
  const m = machine();
  m.agent('a1', BUSY); m.agent('a2', BUSY); m.agent('a3', DONE, { description: 'w1: review' });
  const send = (to) => ({ tool_name: 'SendMessage', transcript_path: m.transcript('aaaaaaaa-1'), tool_input: { to, message: 'x' } });
  assert.match(await m.ask(send('a3'), LATE) ?? '', /and 2 do/);
  assert.match(await m.ask(send('a3'), win(98, 3600)) ?? '', /weekly 98%/);
  assert.match(await m.ask(send('a3'), win(10, 3600), NOW, win(95)) ?? '', /5-hour 95%/);
  for (const to of ['a1', 'main', 'reviewer', 'uds:/run/x.sock', '../a3', 'worker [3fa9c1]', undefined]) {
    assert.equal(await m.ask(send(to), win(99, 3600), NOW, win(99)), null, String(to));
  }
  // The resumed agent and its marker are one, not two.
  const n = machine();
  n.agent('a3', DONE);
  const again = { ...send('a3'), transcript_path: n.transcript('aaaaaaaa-1') };
  assert.equal(await n.ask(again, LATE), null);
  n.agent('a3', BUSY);
  assert.equal(await n.ask(call('w1: x'), LATE, NOW + 1000), null);
});

test('brake: a Workflow is refused from 95% weekly and by every line, and passes under them', async () => {
  const m = machine(), flow = { tool_name: 'Workflow', tool_input: { script: 'x' } };
  assert.equal(await m.ask(flow, win(94, 20 * 3600)), null);
  assert.match(await m.ask(flow, LATE), /no Workflow/);
  assert.match(await m.ask(flow, win(98, 3600)), /weekly 98%/);
  assert.match(await m.ask(flow, null, NOW, win(95)), /5-hour 95%/);
});

test('pacing: 15% plus the share of the week, at most 85, none before its start and in the last 24 hours', () => {
  const D = 86400_000, reset = PACING_FROM + 7 * D;
  assert.equal(pacingLine(reset, PACING_FROM - 1), null);
  assert.equal(pacingLine(reset, PACING_FROM), 15);
  assert.equal(pacingLine(reset, PACING_FROM + 2 * D).toFixed(1), '43.6');
  assert.equal(pacingLine(reset, PACING_FROM + 5 * D), 85);
  assert.equal(pacingLine(reset, reset - D - 1), 85);
  assert.equal(pacingLine(reset, reset - D), null);
  const seen = (pct) => judgePacing({ sevenDay: { pct, resetsAt: new Date(reset).toISOString(), ageSeconds: 4 } }, PACING_FROM + 2 * D);
  assert.equal(seen(43), null);
  assert.match(seen(44), /^agent-slug-gate \(W101\): usage weekly 44% .* pacing line \(43\.6% now\)/);
  assert.equal(judgePacing(null, PACING_FROM), null);
});

test("pacing: the owner's word in the task's log lifts this line only", async () => {
  const m = machine(), now = PACING_FROM + 2 * 86400_000;
  const week = (pct, days) => ({ pct, resetsAt: new Date(now + days * 86400_000).toISOString(), ageSeconds: 4 });
  const go = (text, seven, five = null) => m.ask({ ...start(project({ '2026-12-30-w1': text })), tool_input: { description: 'w1: x' } }, seven, now, five);
  assert.match(await go('tier 2\n', week(60, 5)), /pacing line/);
  for (const line of ['Weekly line: owner says past, "go on"', '- 13:05 weekly line: owner says past, "yes, go"']) assert.equal(await go(`${line}\n`, week(60, 5)), null, line);
  for (const line of ['Weekly line: past, so no agent until Tue 14:00', 'Weekly line: owner says past', 'Weekly line: owner says past, "<their words>"',
    'Weekly line: owner says past, ""', 'Weekly line: past, "go"', 'Weekly line: past, waiting for the owner', 'Weekly line: held']) assert.match(await go(`${line}\n`, week(60, 5)), /pacing line/, line);
  assert.match(await go('Weekly line: owner says past, "go"\n', week(98, 5)), /weekly 98%/);
  assert.match(await go('Weekly line: owner says past, "go"\n', week(60, 5), { pct: 95, resetsAt: new Date(now + 60_000).toISOString() }), /5-hour 95%/);
});

test('note: once per session or agent, per line and week; its own text for an agent', async () => {
  const m = machine();
  const say = (input, five, seven, now = NOW) => note({ hook_event_name: 'PostToolUse', ...input }, { env: m.env, now: () => now, read: () => reading(five, seven) });
  const text = (out) => JSON.parse(out).hookSpecificOutput.additionalContext;
  assert.equal(await say({ session_id: 's1' }, win(94), win(94, 7200)), null);
  assert.equal(existsSync(m.env.CLAUDE_USAGE_STATE_DIR), false);
  assert.match(text(await say({ session_id: 's1' }, win(10), win(95, 7200))), /weekly 95% .*Commit what is finished/);
  assert.equal(await say({ session_id: 's1' }, win(10), win(97, 7203)), null);
  assert.match(text(await say({ session_id: 's1', agent_id: 'a1' }, win(10), win(97, 7200))), /You may be cut off/);
  assert.match(text(await say({ session_id: 's1' }, win(10), win(98, 7200))), /weekly 98% .*book a wake/);
  assert.match(text(await say({ session_id: 's1', agent_id: 'a1' }, win(10), win(98, 7200))), /hand in now/);
  assert.match(text(await say({ session_id: 's1' }, win(95), win(98, 7200))), /5-hour 95%/);
  assert.match(text(await say({ session_id: 's1' }, win(10), win(95, 7 * 86400))), /weekly 95%/);
  assert.equal(await say({ session_id: '../x' }, win(99), null), null);
  // Markers of a window over a day past go.
  await say({ session_id: 's2' }, win(10), win(95, 9 * 86400), NOW + 2 * 86400_000);
  assert.equal(readdirSync(m.env.CLAUDE_USAGE_STATE_DIR).filter((n) => n.startsWith('note-week98')).length, 0);
});

test('note, CLI: exit 0 with the context as JSON, then silence; nothing under the lines or on an error', () => {
  const m = machine();
  const post = (file, input = { hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: 's1' }) => {
    const r = spawnSync(process.execPath, [path.join(PAIRED, 'agent-slug-gate.mjs')], { input: JSON.stringify(input), encoding: 'utf8', timeout: 4000, env: { ...process.env, ...m.env, CLAUDE_USAGE_FILE: file } });
    return [r.status, r.stdout, r.stderr];
  };
  const high = writeUsage(freshFile(), 10, 98);
  const [code, out] = post(high);
  assert.equal(code, 0);
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /weekly 98%/);
  assert.deepEqual(post(high), [0, '', '']);
  assert.deepEqual(post(writeUsage(freshFile(), 50, 50)), [0, '', '']);
  assert.deepEqual(post(path.join(m.root, 'none.json')), [0, '', '']);
});

test('pacing: a resume takes its task from the agent, a Workflow has none', async () => {
  const m = machine(), now = PACING_FROM + 2 * 86400_000;
  const seven = { pct: 60, resetsAt: new Date(now + 5 * 86400_000).toISOString(), ageSeconds: 4 };
  const cwd = project({ '2026-12-30-w1': 'Weekly line: owner says past, "go"\n', '2026-12-30-w2': 'tier 2\n' });
  m.agent('a1', DONE, { description: 'w1: review' }); m.agent('a2', DONE, { description: 'w2: review' }); m.agent('a3', DONE);
  const send = (to) => m.ask({ cwd, tool_name: 'SendMessage', transcript_path: m.transcript('aaaaaaaa-1'), tool_input: { to, message: 'x' } }, seven, now, null);
  assert.equal(await send('a1'), null);
  assert.match(await send('a2'), /pacing line .*, write `Weekly line: owner says past/);
  for (const text of [await send('a3'), await m.ask({ cwd, tool_name: 'Workflow', tool_input: {} }, seven, now, null)]) {
    assert.match(text, /pacing line .*start agents under the task's slug instead/);
  }
});

test('brake: a transcript that opens with an older queued message is one start with its marker', async () => {
  const m = machine();
  assert.equal(await m.ask(call('w1: 1'), LATE), null);
  m.agent('one', [{ type: 'user', timestamp: at(1), message: { content: 'go' } }, ...BUSY], { startS: 900 });
  const file = path.join(m.transcript('aaaaaaaa-1').replace(/\.jsonl$/, ''), 'subagents', 'agent-one.jsonl');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"type":"user"', '"type":"attachment"'));
  utimesSync(file, NOW / 1000, NOW / 1000);
  assert.equal(await m.ask(call('w1: 2'), LATE, NOW + 5000), null);
  assert.match(await m.ask(call('w1: 3'), LATE, NOW + 6000), /and 2 do/);
});

test('brake: an agent linked into a continued session counts once; one of a workflow, in a folder below, counts', async () => {
  const m = machine();
  m.agent('one', BUSY);
  const from = path.join(m.transcript('aaaaaaaa-1').replace(/\.jsonl$/, ''), 'subagents');
  const to = path.join(m.transcript('cccccccc-3').replace(/\.jsonl$/, ''), 'subagents');
  mkdirSync(to, { recursive: true });
  symlinkSync(path.join(from, 'agent-one.jsonl'), path.join(to, 'agent-one.jsonl'));
  assert.deepEqual(m.running(), ['one']);
  mkdirSync(path.join(from, 'workflows', 'wf_1'), { recursive: true });
  copyFileSync(path.join(from, 'agent-one.jsonl'), path.join(from, 'workflows', 'wf_1', 'agent-two.jsonl'));
  utimesSync(path.join(from, 'workflows', 'wf_1', 'agent-two.jsonl'), NOW / 1000, NOW / 1000);
  assert.deepEqual(m.running(), ['one', 'two']);
});

test('brake: resuming an agent cut by a crash is a start', async () => {
  const m = machine();
  m.agent('a1', BUSY, { ageS: 5 * 3600 });
  const send = { tool_name: 'SendMessage', transcript_path: m.transcript('aaaaaaaa-1'), tool_input: { to: 'a1', message: 'x' } };
  assert.match(await m.ask(send, win(99, 3600)) ?? '', /weekly 99%/);
});

test('brake: agents begun with no marker after an older marker still count', async () => {
  const m = machine();
  assert.equal(await m.ask(call('w1: 1'), LATE), null);
  for (const id of ['x', 'y', 'z']) m.agent(id, BUSY, { startS: -2 });
  assert.match(await m.ask(call('w1: 2'), LATE, NOW + 5000), /and 3 do/);
});

test('usage: a weekly reading over 6 hours old or undated only holds starts to 2 agents; the 5-hour one still stops', async () => {
  const m = machine();
  const aged = (pct, ageSeconds) => ({ ...win(pct, 20 * 3600), ageSeconds });
  assert.match(await m.ask(call('w1: x'), aged(99, 6 * 3600)), /weekly 99%/);
  for (const age of [6 * 3600 + 1, null]) {
    const old = machine();
    assert.equal(await old.ask(call('w1: 1'), aged(89, age)), null);
    assert.equal(await old.ask(call('w1: 1'), aged(99, age)), null);
    assert.equal(await old.ask(call('w1: 2'), aged(99, age)), null);
    assert.match(await old.ask(call('w1: 3'), aged(99, age)), /at most 2 agents .*and 2 do/);
  }
  const now = PACING_FROM + 86400_000, seven = { pct: 60, resetsAt: new Date(now + 6 * 86400_000).toISOString() };
  assert.match(await m.ask(call('w1: x'), { ...seven, ageSeconds: 60 }, now, null), /pacing line/);
  assert.equal(await m.ask(call('w1: x'), { ...seven, ageSeconds: 7 * 3600 }, now, null), null);
  assert.match(await m.ask(call('w1: x'), null, NOW, { ...win(96), ageSeconds: 7 * 3600 }), /5-hour 96%/);
});

test('note: said again after a free reset; past 98% the pacing line decides what the session does alone', async () => {
  const m = machine();
  const say = (seven, now = NOW) => note({ session_id: 's1' }, { env: m.env, now: () => now, read: () => reading(win(10), seven) });
  assert.match(await say(win(98, 7200)), /work alone to 100%/);
  assert.equal(await say(win(98, 7200)), null);
  assert.equal(await say(win(5, 7200)), null);
  assert.match(await say(win(98, 7200)), /weekly 98%/);
  const now = PACING_FROM + 3 * 86400_000;
  const text = await say({ pct: 98, resetsAt: new Date(now + 4 * 86400_000).toISOString(), ageSeconds: 4 }, now);
  assert.match(text, /no long or unattended work until the last 24 hours/);
  assert.doesNotMatch(text, /alone to 100%/);
});
