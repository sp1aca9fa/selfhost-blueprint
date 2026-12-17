// Tests for templates/ops/run-log.sh (W158): a copy runs in a fake blueprint under a temp folder, never the real
// run-logs/. A link planted at the log's name, or a run-logs/ that is not a real folder, is refused (exit 2), nothing run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const T = fs.mkdtempSync(join(tmpdir(), 'run-log-test-'));
after(() => fs.rmSync(T, { recursive: true, force: true }));
// run-log checks for `script` (util-linux) after run-logs/: without it only that refusal can be tested here.
const NO_SCRIPT = spawnSync('sh', ['-c', 'command -v script']).status === 0 ? false : 'no script command (util-linux)';
const stamp = (ms) => { const i = new Date(ms).toISOString(); return `${i.slice(0, 10)}-${i.slice(11, 19).replace(/:/g, '')}`; };
const CMD = ['sh', '-c', 'echo out; echo ran > "$0"; exit 3']; // the logged command; its last argument is ran/
function run(logs, plant = () => {}, cmd = CMD, env = {}) { // run-logs/: a folder, a link to one (other/), a file or missing; then plant(t)
  const bp = fs.mkdtempSync(join(T, 'bp')), sh = join(bp, 'templates/ops/run-log.sh'), t = { dir: join(bp, 'run-logs'), other: join(bp, 'other'), ran: join(bp, 'ran') };
  fs.mkdirSync(dirname(sh), { recursive: true }); fs.mkdirSync(t.other); fs.copyFileSync(join(import.meta.dirname, 'run-log.sh'), sh);
  if (logs === 'dir') fs.mkdirSync(t.dir); else if (logs === 'link') fs.symlinkSync(t.other, t.dir); else if (logs === 'file') fs.writeFileSync(t.dir, '');
  plant(t); t.r = spawnSync('bash', [sh, 'm', ...cmd, t.ran, t.dir, join(t.other, 'target')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TZ: 'UTC', ...(typeof env === 'function' ? env(t) : env) } });
  return t;
}

test('a normal run writes one log and returns the command\'s exit code', { skip: NO_SCRIPT }, () => {
  const { r, dir, ran } = run('dir'), logs = fs.readdirSync(dir);
  assert.equal(r.status, 3, r.stderr); assert.equal(fs.readFileSync(ran, 'utf8'), 'ran\n');
  assert.equal(logs.length, 1); assert.match(logs[0], /^m-\d{4}-\d\d-\d\d-\d{6}\.log$/);
  assert.match(fs.readFileSync(join(dir, logs[0]), 'utf8'), /^run-log: m\nstarted: .+\ncommand: sh -c .+\n\nout\n+exit: 3\nended: .+\n$/);
  assert.match(r.stderr, new RegExp(`^run-log: saved .*/run-logs/${logs[0]} \\(exit 3\\)\\n$`));
});
test('a link planted at the log name (this second and the next 30; to a file, dangling, to a device) is refused, nothing run', { skip: NO_SCRIPT }, () => {
  for (const to of ['file', 'dangling', '/dev/null']) {
    const t = run('dir', ({ dir, other }) => { const now = Date.now(), target = to[0] === '/' ? to : join(other, 'target');
      if (to === 'file') fs.writeFileSync(target, 'keep\n');
      for (let s = -1; s < 30; s++) fs.symlinkSync(target, join(dir, `m-${stamp(now + s * 1000)}.log`)); });
    assert.equal(t.r.status, 2, `${to}: ${t.r.stderr}`); assert.match(t.r.stderr, /already exists or is a link: nothing run\n$/);
    assert.equal(fs.existsSync(t.ran), false, to); assert.ok(fs.readdirSync(t.dir).every((f) => fs.lstatSync(join(t.dir, f)).isSymbolicLink()), to);
    assert.deepEqual(fs.readdirSync(t.other).map((f) => fs.readFileSync(join(t.other, f), 'utf8')), to === 'file' ? ['keep\n'] : [], to);
  }
});
test('a run-logs/ that is a link, a file or missing is refused (exit 2), nothing run or written', () => {
  for (const logs of ['link', 'file', 'missing']) {
    const t = run(logs);
    assert.equal(t.r.status, 2, `${logs}: ${t.r.stderr}`); assert.match(t.r.stderr, /run-logs is missing, a link or not a folder: nothing run/);
    assert.equal(fs.existsSync(t.ran), false, logs); assert.deepEqual(fs.readdirSync(t.other), [], logs);
  }
});
test('the log stays the file opened first when the command moves it and plants a link at its name', { skip: NO_SCRIPT }, () => {
  const t = run('dir', ({ other }) => fs.writeFileSync(join(other, 'target'), 'keep\n'),
    ['sh', '-c', 'f=$(ls "$1"/m-*.log); mv "$f" "$f.moved"; ln -s "$2" "$f"; echo ran > "$0"; exit 3']);
  assert.equal(t.r.status, 3, t.r.stderr); assert.equal(fs.readFileSync(join(t.other, 'target'), 'utf8'), 'keep\n');
  const moved = fs.readdirSync(t.dir).filter((f) => f.endsWith('.moved'));
  assert.equal(moved.length, 1); assert.match(fs.readFileSync(join(t.dir, moved[0]), 'utf8'), /\nexit: 3\nended: .+\n$/);
});
test('the logged command does not have Ctrl-C (SIGINT) ignored', { skip: NO_SCRIPT }, () => {
  const t = run('dir', () => {}, ['sh', '-c', 'grep ^SigIgn: /proc/self/status > "$0"']);
  assert.equal(t.r.status, 0, t.r.stderr); const m = fs.readFileSync(t.ran, 'utf8').match(/^SigIgn:\s+([0-9a-f]+)/);
  assert.ok(m, 'no SigIgn line'); assert.equal(BigInt('0x' + m[1]) & 2n, 0n, `SIGINT ignored: ${m[1]}`);
});
test('run-logs/ swapped for a link after the check (by a date run between the check and the open) cannot move the log', { skip: NO_SCRIPT }, () => {
  // run-log.sh's first date call comes after fd 4 pins run-logs/ and before the log is opened through it.
  const t = run('dir', ({ dir, other }) => {
    const bin = join(dirname(dir), 'bin'), real = spawnSync('sh', ['-c', 'command -v date'], { encoding: 'utf8' }).stdout.trim();
    fs.mkdirSync(bin); fs.writeFileSync(join(bin, 'date'), `#!/bin/sh\n[ -e "${bin}/done" ] || { : > "${bin}/done"; mv "${dir}" "${dir}.x"; ln -s "${other}" "${dir}"; }\nexec ${real} "$@"\n`);
    fs.chmodSync(join(bin, 'date'), 0o755);
  }, CMD, ({ dir }) => ({ PATH: `${join(dirname(dir), 'bin')}:${process.env.PATH}` }));
  assert.equal(t.r.status, 3, t.r.stderr); assert.ok(fs.lstatSync(t.dir).isSymbolicLink(), 'the shim did not swap');
  assert.deepEqual(fs.readdirSync(t.other), [], 'the log went through the link');
  const logs = fs.readdirSync(`${t.dir}.x`);
  assert.equal(logs.length, 1); assert.match(fs.readFileSync(join(`${t.dir}.x`, logs[0]), 'utf8'), /\nexit: 3\nended: .+\n$/);
});
