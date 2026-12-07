import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { judge } from './agent-slug-gate.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent-slug-gate.mjs');
const run = input => spawnSync(process.execPath, [tool], { input, encoding: 'utf8' });
const call = (description, tool_name = 'Agent') => ({ tool_name, tool_input: { description, prompt: 'x' } });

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

test('CLI: exit 2 with the message on stderr, exit 0 otherwise', () => {
  const bad = run(JSON.stringify(call('Review it')));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /W103/);
  assert.equal(bad.stdout, '');
  assert.equal(run(JSON.stringify(call('w103: ok'))).status, 0);
  assert.equal(run('not json').status, 0);
  assert.equal(run('').status, 0);
});
