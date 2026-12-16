// W146: claude-vm verify's guard drills count the record's matching lines from the drill's start, so a
// rotation between the count before and the count after (record.jsonl becomes .1, the old .1 is dropped)
// never hides the drill's line. The helper is taken from claude-vm.sh and run as verify runs it (set -euo pipefail).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SRC = fs.readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'claude-vm', 'claude-vm.sh'), 'utf8');
const FN = SRC.match(/^ *gcount\(\) \{.*\}$/m)[0] + '\n' + SRC.match(/^ *gtrips\(\) \{.*\}$/m)[0];
let T, GREC;
beforeEach(() => { T = fs.mkdtempSync(join(tmpdir(), 'gcount-')); GREC = join(T, 'record.jsonl'); });
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const PAT = '"drill":\\["trip"';
const line = (t, kind = 'drill', what = 'trip') => JSON.stringify({ time: t, [kind]: [what, 'x'] }) + '\n';
const count = (args) => {
  const p = spawnSync('bash', ['-c', `set -euo pipefail\n${FN}\n${args}`], { env: { ...process.env, GREC }, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  return Number(p.stdout.trim());
};

test('W146 gcount: only lines at or after the epoch, across both files', () => {
  fs.writeFileSync(GREC + '.1', line(1000.5) + line(1999.9));
  fs.writeFileSync(GREC, line(2000.25) + line(2001, 'drill', 'alert') + line(2002) + '{"now":2003,"drill":["trip","x"]}\n');
  assert.equal(count(`gcount '${PAT}' 2000`), 2);
  assert.equal(count(`gcount '${PAT}' 0`), 4);
  assert.equal(count(`gtrips drill 2000`), 2);
  assert.equal(count(`gtrips test 0`), 0);
});

test('W146 gcount: no record file and no match print 0 under set -euo pipefail', () => {
  assert.equal(count(`gcount '${PAT}' 0`), 0);
  fs.writeFileSync(GREC, line(5, 'test'));
  assert.equal(count(`n="$(gcount '${PAT}' 0)"; echo "$n"`), 0);
});

test('W146 gcount: a rotation between n0 and n still shows the drill line (a total across files did not)', () => {
  // before: old trips in .1 and the current file; the drill starts at 3000
  fs.writeFileSync(GREC + '.1', line(100) + line(200) + line(300));
  fs.writeFileSync(GREC, line(2990) + line(3000.1));
  const n0 = count(`gcount '${PAT}' 3000`);
  const total0 = count(`gcount '${PAT}' 0`);
  // the drill's ~4000 lines push record.jsonl past its limit: it becomes .1, the old .1 is dropped
  fs.renameSync(GREC, GREC + '.1');
  fs.writeFileSync(GREC, line(3001.5));
  const n = count(`gcount '${PAT}' 3000`);
  const total = count(`gcount '${PAT}' 0`);
  assert.ok(n > n0, `${n} > ${n0}`);
  assert.ok(!(total > total0), 'the old count would have read no trip');
});
