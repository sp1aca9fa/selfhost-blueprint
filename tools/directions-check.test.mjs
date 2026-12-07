import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, directionIds } from './directions-check.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'directions-check.mjs');
const D = '| Id | Direction |\n|---|---|\n| EA1 | a |\n| EA2 | b |\n| EA3 | c |\n';
const prof = body => `# P\n\n## Directions\n\n${body}\n## Texts and time\n- EA9: adopted\n`;

test('ids come from table rows only', () => {
  assert.deepEqual(directionIds(D + 'EA4 in text\n'), ['EA1', 'EA2', 'EA3']);
});

test('all three answer kinds pass', () => {
  assert.deepEqual(check(D, prof('- EA1: adopted\n- EA2: not applicable: no pages\n- EA3: departs: decisions 2026-12-07')), []);
});

test('adopted may name the step that makes it so', () => {
  assert.deepEqual(check(D, prof('- EA1: adopted (step S10)\n- EA2: adopted\n- EA3: adopted')), []);
});

test('missing section, unanswered, empty reason, placeholder, unknown, doubled', () => {
  assert.deepEqual(check(D, '# P\n- EA1: adopted\n'), ['no "## Directions" section']);
  const p = check(D, prof('- EA1: not applicable:\n- EA2: <answer>\n- EA2: adopted\n- EA4: adopted\n- EA3: maybe'));
  assert.deepEqual(p, [
    'EA1: not applicable without a reason',
    'EA2: placeholder left',
    'EA2: answered twice',
    'EA4: not a direction',
    'EA3: answer must be adopted, not applicable: <reason> or departs: <reference>',
  ]);
  assert.deepEqual(check(D, prof('- EA1: departs: ')), ['EA1: departs without a decisions-log reference', 'EA2: unanswered', 'EA3: unanswered']);
});

test('adopted must stand alone; a reason may hold angle brackets', () => {
  assert.deepEqual(check(D, prof('- EA1: adopted-not\n- EA2: adopted: no\n- EA3: not applicable: a < b and c > d')), [
    'EA1: answer must be adopted, not applicable: <reason> or departs: <reference>',
    'EA2: answer must be adopted, not applicable: <reason> or departs: <reference>',
  ]);
  assert.deepEqual(check(D, prof('- EA1: departs: <reference>\n- EA2: adopted\n- EA3: adopted')), ['EA1: placeholder left']);
});

test('lines after the next section do not count', () => {
  assert.deepEqual(check(D, prof('- EA1: adopted\n- EA2: adopted')), ['EA3: unanswered']);
});

test('the template answers nothing yet, so it fails', () => {
  const tpl = fs.readFileSync(path.join(path.dirname(tool), '..', 'templates', 'docs', 'agents.md'), 'utf8');
  const real = fs.readFileSync(path.join(path.dirname(tool), '..', 'docs', 'directions.md'), 'utf8');
  assert.ok(directionIds(real).length >= 13);
  assert.ok(check(real, tpl).length > 0);
});

test('CLI: exit status and root scan', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dir-check-'));
  try {
    fs.mkdirSync(path.join(root, 'a', 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'notaproject'));
    fs.writeFileSync(path.join(root, 'a', 'docs', 'agents.md'), '# P\n');
    const r = spawnSync(process.execPath, [tool, '--root', root], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^a: no "## Directions" section$/m);
    assert.match(r.stdout, /1 project\(s\), 1 failing/);
    const u = spawnSync(process.execPath, [tool, '--bogus'], { encoding: 'utf8' });
    assert.equal(u.status, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
