// Tests of the e2e verdict: node --test templates/e2e/verdict.test.mjs. The fixtures follow the
// JSON reporter of Playwright 1.58 (lib/reporters/json.js: file suites with `file` relative to
// config.rootDir, nested `suites`, specs with `tests[]` holding `expectedStatus`, `status` (the
// outcome: expected, unexpected, flaky, skipped), `annotations` and `results`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verdict } from './verdict.mjs';

const ROOT = '/repo/e2e';
const CWD = '/repo';
const passed = (title = 'works') => ({
  title,
  file: 'acceptance/01-a.spec.ts',
  tests: [{ expectedStatus: 'passed', status: 'expected', annotations: [], results: [{ status: 'passed' }] }],
});
const fileSuite = (file, specs, suites) => ({ title: file, file, line: 0, column: 0, specs, ...(suites ? { suites } : {}) });
const report = (suites, extra = {}) => JSON.stringify({ config: { rootDir: ROOT, forbidOnly: true }, suites, errors: [], stats: {}, ...extra });
const judge = (text, files = ['e2e/acceptance/01-a.spec.ts'], opts = {}) => verdict(text, files, { cwd: CWD, ...opts });
const A = 'acceptance/01-a.spec.ts';
const B = 'acceptance/02-b.spec.ts';

test('V1: every test passed: ok, with files and tests counted', () => {
  const r = judge(report([fileSuite(A, [passed('one'), passed('two')])]));
  assert.deepEqual(r, { ok: true, line: 'e2e verdict: ok (1 files, 2 passed)' });
});

test('V2-V5: skipped, fixme, flaky and test.fail each fail', () => {
  const t = (over, ann = []) => ({ ...passed(), tests: [{ ...passed().tests[0], ...over, annotations: ann }] });
  const cases = [
    [t({ expectedStatus: 'skipped', status: 'skipped', results: [] }, [{ type: 'skip' }]), 'e2e verdict: FAIL skipped: e2e/acceptance/01-a.spec.ts > works'],
    [t({ expectedStatus: 'skipped', status: 'skipped', results: [] }, [{ type: 'fixme' }]), 'e2e verdict: FAIL fixme: e2e/acceptance/01-a.spec.ts > works'],
    [t({ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }), 'e2e verdict: FAIL flaky: /repo/e2e/acceptance/01-a.spec.ts > works'],
    [t({ expectedStatus: 'failed', status: 'expected', results: [{ status: 'failed' }] }, [{ type: 'fail' }]), 'e2e verdict: FAIL marked to fail: e2e/acceptance/01-a.spec.ts > works'],
    [t({ status: 'skipped', results: [{ status: 'skipped' }] }), 'e2e verdict: FAIL skipped: e2e/acceptance/01-a.spec.ts > works'],
    [t({ status: 'expected', results: [] }), 'e2e verdict: FAIL last result missing: e2e/acceptance/01-a.spec.ts > works'],
  ];
  for (const [spec, line] of cases) {
    const r = judge(report([fileSuite(A, [passed('first'), spec])]));
    assert.equal(r.line, line);
    assert.equal(r.ok, false);
  }
});

test('V6: an expected file with 0 tests, or a report with none, fails', () => {
  assert.equal(judge(report([fileSuite(B, [{ ...passed(), file: B }])]), ['e2e/acceptance/01-a.spec.ts', 'e2e/acceptance/02-b.spec.ts']).line,
    'e2e verdict: FAIL not run: e2e/acceptance/01-a.spec.ts');
  assert.equal(judge(report([])).line, 'e2e verdict: FAIL no tests in the report');
});

test('V7: a missing, empty or unreadable report, or an unknown shape, fails', () => {
  assert.equal(judge(null, undefined, { reportPath: '/repo/.e2e/report.json' }).line, 'e2e verdict: FAIL no report: /repo/.e2e/report.json');
  assert.equal(judge('  \n').ok, false);
  assert.equal(judge('{"config":').line, 'e2e verdict: FAIL unreadable report: the report');
  for (const shape of ['{}', '{"config":{"rootDir":"/r"}}', '{"config":{"rootDir":"/r"},"suites":{}}',
    '{"config":{"rootDir":"/r","forbidOnly":true},"suites":[{"specs":[{"tests":[{"status":"expected"}]}]}]}',
    '{"config":{"rootDir":"/r","forbidOnly":true},"suites":[],"errors":"x"}', '[]', 'null']) {
    assert.equal(judge(shape).line, 'e2e verdict: FAIL unknown report shape', shape);
  }
});

test('V8: top-level errors (global setup, webServer) fail even with passing tests', () => {
  const r = judge(report([fileSuite(A, [passed()])], { errors: [{ message: 'Error: refused: not the e2e database: no marker row\n    at x' }] }));
  assert.equal(r.line, 'e2e verdict: FAIL run errors: Error: refused: not the e2e database: no marker row');
});

test('V9: tests in nested describes are counted and judged', () => {
  const inner = fileSuite(A, [passed('deep')]);
  inner.title = 'group';
  const ok = judge(report([fileSuite(A, [], [inner])]));
  assert.equal(ok.line, 'e2e verdict: ok (1 files, 1 passed)');
  const bad = { ...passed('deep'), tests: [{ ...passed().tests[0], status: 'skipped', expectedStatus: 'skipped', results: [] }] };
  const inner2 = { ...fileSuite(A, [bad]), title: 'group' };
  assert.equal(judge(report([fileSuite(A, [passed()], [inner2])])).ok, false);
});

test('V10: an expected file absent: FAIL not run; no expected files: FAIL; failures elsewhere fail', () => {
  const r = judge(report([fileSuite(A, [passed()])]), ['e2e/acceptance/01-a.spec.ts', 'e2e/acceptance/03-c.spec.ts']);
  assert.equal(r.line, 'e2e verdict: FAIL not run: e2e/acceptance/03-c.spec.ts');
  assert.equal(judge(report([fileSuite(A, [passed()])]), []).line, 'e2e verdict: FAIL no expected files');
  const other = { ...passed('old'), file: B, tests: [{ ...passed().tests[0], status: 'unexpected', results: [{ status: 'failed' }] }] };
  assert.equal(judge(report([fileSuite(A, [passed()]), fileSuite(B, [other])])).line,
    'e2e verdict: FAIL unexpected: /repo/e2e/acceptance/02-b.spec.ts > old');
  assert.equal(judge(report([fileSuite(A, [passed()])]), undefined, { runnerExit: 1 }).line, 'e2e verdict: FAIL runner exit 1');
  assert.equal(judge(report([fileSuite(A, [passed()])]), ['/repo/e2e/acceptance/01-a.spec.ts', 'e2e/acceptance/01-a.spec.ts']).line,
    'e2e verdict: ok (1 files, 1 passed)', 'one file named twice counts once');
});

test('V11: a config without forbidOnly: true fails (a test.only would drop the other tests unseen)', () => {
  const suites = [fileSuite(A, [passed()])];
  for (const config of [{ rootDir: ROOT }, { rootDir: ROOT, forbidOnly: false }, { rootDir: ROOT, forbidOnly: 'true' }]) {
    assert.deepEqual(judge(report(suites, { config })), { ok: false, line: 'e2e verdict: FAIL forbidOnly not set in the config' }, JSON.stringify(config));
  }
});

test('the command line: prints the line, exit 0 only for ok', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-verdict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'report.json');
  writeFileSync(file, JSON.stringify({ config: { rootDir: dir, forbidOnly: true }, suites: [fileSuite('a.spec.ts', [{ ...passed(), file: 'a.spec.ts' }])], errors: [] }));
  const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'verdict.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
  const ok = run(file, 'a.spec.ts');
  assert.equal(ok.stdout, 'e2e verdict: ok (1 files, 1 passed)\n');
  assert.equal(ok.status, 0);
  const none = run(join(dir, 'missing.json'), 'a.spec.ts');
  assert.equal(none.stdout, `e2e verdict: FAIL no report: ${join(dir, 'missing.json')}\n`);
  assert.equal(none.status, 1);
  assert.equal(run().status, 1);
});
