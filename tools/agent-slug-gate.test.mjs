import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { judge, judgeChallenger, judgeUsage, decide, readUsageReading, runLog, MAX_FILE_BYTES } from './agent-slug-gate.mjs';

// First: a forgotten injection reads no file, never the live ~/.claude/usage.json.
const TMP = mkdtempSync(path.join(os.tmpdir(), 'slug-gate-'));
process.env.CLAUDE_USAGE_FILE = path.join(TMP, 'never-written.json');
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

test('usage: the weekly window never refuses, at any value (C56 "no weekly line", W125)', () => {
  for (const p of [94, 95, 100, 103]) assert.equal(judgeUsage(reading(win(10), win(p, 3 * 86400)), NOW), null, String(p));
  assert.equal(judgeUsage(reading(null, win(99, 86400)), NOW), null);
});

test('usage: the message names the 5-hour window only, with the fixed instruction', () => {
  const m = judgeUsage(reading(win(96, 2400), win(103, 86400)), NOW);
  assert.match(m, /^agent-slug-gate \(W101\): usage 5-hour 96% \(resets [^)]+, in 40 min\): /);
  assert.doesNotMatch(m, /weekly/);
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

// Writes a usage file through usage.mjs's own status-line path, from Claude Code's rate_limits.
const H = 3600;
function writeUsage(file, five, seven, nowS = Date.now() / 1000) {
  const rate_limits = {};
  if (five !== null) rate_limits.five_hour = { used_percentage: five, resets_at: Math.floor(nowS) + H };
  if (seven !== null) rate_limits.seven_day = { used_percentage: seven, resets_at: Math.floor(nowS) + 3 * 24 * H };
  rmSync(file, { force: true });
  assert.equal(usage.recordStatus({ rate_limits }, { file, nowS }).saved, true);
  return file;
}
let fileCount = 0;
const freshFile = () => path.join(TMP, `usage-${fileCount += 1}.json`);

test('contract: the real usage.mjs reading refuses at 95 and allows at 94 on the 5-hour window; weekly never', async () => {
  const ok = call('w101: x');
  const through = (file, now = Date.now) => decide(ok, { now, read: (n) => readUsageReading(n, { load: () => usage, env: { CLAUDE_USAGE_FILE: file } }) });
  assert.equal(await through(writeUsage(freshFile(), 94, 94)), null);
  assert.match(await through(writeUsage(freshFile(), 95, 10)) ?? '', /5-hour 95%/);
  assert.equal(await through(writeUsage(freshFile(), 10, 95)), null);
  assert.equal(await through(writeUsage(freshFile(), null, 97)), null);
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
