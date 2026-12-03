import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { leftovers, report, quote } from './stand-ins.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stand-ins.mjs');
const DAY = 24 * 3600;

function repo() {
  const r = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'stand-ins-'));
  for (const d of ['.git', '.claude', 'src']) fs.mkdirSync(path.join(r, d));
  const put = (rel, { text = '', mode = 0o444, ageDays = 3 } = {}) => {
    const p = path.join(r, rel);
    fs.writeFileSync(p, text);
    fs.chmodSync(p, mode);
    const t = Date.now() / 1000 - ageDays * DAY;
    fs.utimesSync(p, t, t);
  };
  return { r, put };
}

test('leftovers: old empty read-only files in root, .claude and .git, and empty .git locks; nothing else', () => {
  const { r, put } = repo();
  put('.bashrc');
  put('.claude/settings.local.json');
  put('.git/config.lock');
  put('.git/gc.log.lock', { mode: 0o644 }); // a stale lock, writable: still listed
  put('.zshrc', { ageDays: 0 }); // a running command's own stand-in
  put('.mcp.json', { text: '{}' }); // a real file, read-only
  put('notes.txt', { mode: 0o644 }); // empty but writable, not a lock
  put('src/.profile'); // deeper than the scanned folders
  fs.symlinkSync('/dev/null', path.join(r, '.gitconfig'));
  const got = leftovers(r).map((f) => path.relative(r, f.path)).sort();
  assert.deepEqual(got, ['.bashrc', '.claude/settings.local.json', '.git/config.lock', '.git/gc.log.lock']);
  assert.deepEqual(leftovers(r, { ageHours: 24 * 5 }), []);
});

test('report: none, or each path then a quoted rm line', () => {
  assert.deepEqual(report([], 4, 24), ['stand-ins: none older than 24 h in 4 repos']);
  const lines = report([{ path: "/a/it's/.bashrc", mtime: new Date('2026-10-24T12:32:00Z') }], 1, 24);
  assert.equal(lines[0], "stand-in: /a/it's/.bashrc (2026-10-24 12:32 UTC)");
  assert.equal(lines.at(-1), `rm -f -- ${quote("/a/it's/.bashrc")}`);
  assert.equal(quote("it's"), `'it'\\''s'`);
});

test('cli: exit 1 with the rm line when found, 0 when clean, 2 on a bad option', () => {
  const { r, put } = repo();
  const run = (...a) => spawnSync(process.execPath, [tool, ...a], { encoding: 'utf8' });
  let res = run(r);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /^stand-ins: none older than 24 h in 1 repos$/m);
  put('.bashrc');
  res = run(r);
  assert.equal(res.status, 1);
  assert.match(res.stdout.trim().split('\n').at(-1), /^rm -f -- '.*\/\.bashrc'$/);
  assert.equal(run('--age=1', r).status, 2);
});
