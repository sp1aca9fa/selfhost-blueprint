import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CACHE_DIRS, narrowed, narrowFile } from './narrow-cache.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'narrow-cache.mjs');
const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'narrow-cache-'));

test('narrowed: the wide entry becomes the listed folders in its place; nothing else moves', () => {
  assert.equal(narrowed(['~/.npm']), null);
  assert.equal(narrowed(undefined), null);
  assert.deepEqual(narrowed(['~/.cache', '~/.npm']), [...CACHE_DIRS, '~/.npm']);
  assert.deepEqual(narrowed(['~/.npm', '~/.cache/', '~/.cache/pnpm']), ['~/.npm', ...CACHE_DIRS]);
  for (const d of ['~/.cache/ms-playwright', '~/.cache/puppeteer', '~/.cache/go-build', '~/.cache/pipx',
    '~/.cache/selenium', '~/.cache/huggingface', '~/.cache/heroku']) assert.ok(!CACHE_DIRS.includes(d), d);
});

test('narrowFile: narrows, keeps a backup and the formatting, creates the folders; refuses a second run', () => {
  const dir = tmp(), home = path.join(dir, 'home'), file = path.join(dir, 'settings.json');
  const s = { permissions: { deny: ['Read(~/.ssh/**)'] }, sandbox: { filesystem: { allowWrite: ['~/.cache', '~/.npm'], denyWrite: ['~/.cache/oh-my-zsh'] } } };
  const text = `${JSON.stringify(s, null, 2)}\n`;
  fs.writeFileSync(file, text);
  assert.match(narrowFile(file, { dryRun: true, home }), /^would narrow/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(narrowFile(file, { home }), 'narrowed');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.sandbox.filesystem.allowWrite, [...CACHE_DIRS, '~/.npm']);
  assert.deepEqual(after.sandbox.filesystem.denyWrite, ['~/.cache/oh-my-zsh']);
  assert.deepEqual(after.permissions, s.permissions);
  assert.equal(fs.readFileSync(`${file}.before-W86`, 'utf8'), text);
  for (const d of CACHE_DIRS) assert.ok(fs.statSync(d.replace(/^~/, home)).isDirectory(), d);
  assert.equal(narrowFile(file, { home }), 'nothing to change');
  fs.writeFileSync(file, text);
  assert.match(narrowFile(file, { home }), /^REFUSED settings\.json\.before-W86 already there/);
  fs.writeFileSync(file, '{ "a": 1, }');
  assert.equal(narrowFile(file, { home }), 'REFUSED not JSON');
  assert.equal(narrowFile(path.join(dir, 'none.json'), { home }), 'REFUSED no such file');
});

test('cli: exit 0, 1 on a refusal, 2 on usage', () => {
  const dir = tmp(), ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, '{}\n');
  const run = (...a) => spawnSync(process.execPath, [tool, ...a], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
  assert.equal(run('--dry-run', ok).status, 0);
  assert.equal(run(ok, path.join(dir, 'missing.json')).status, 1);
  assert.equal(run().status, 2);
  assert.equal(run('--x', ok).status, 2);
});

test('the template settings and the user-settings doc carry the narrow list, never all of ~/.cache', async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const f of ['templates/.claude/settings.json', 'docs/user-settings-sandbox.json']) {
    const list = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')).sandbox.filesystem.allowWrite;
    assert.equal(narrowed(list), null, f);
    for (const d of CACHE_DIRS) assert.ok(list.includes(d), `${f} ${d}`);
  }
});
