#!/usr/bin/env node
// E2E verdict: judges a Playwright JSON report (written by `--reporter=json`, the shape of
// Playwright 1.58) against the spec files that had to pass. Called by launch.mjs with --expect;
// also runnable alone:
//   node e2e/verdict.mjs <report.json> <expected files...>
// Prints one line and exits 0 only for `e2e verdict: ok (<files> files, <n> passed)`: every expected
// file is in the report with at least one test, and each of its tests passed as expected (none
// skipped, fixme, flaky, failed or marked to fail), and no test anywhere in the report failed or was
// flaky. Anything else is `e2e verdict: FAIL <why>`, exit 1: no expected files; a missing, empty or
// unreadable report; a shape this script does not know; top-level errors (global setup, webServer);
// no tests; an expected file absent (`FAIL not run: <file>`); a runner exit other than 0 (from the
// launcher); a config without `forbidOnly: true` (a `test.only` drops the other tests from the
// report, so a failing test would leave no trace). An unknown shape never reads as ok.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fail = (why) => ({ ok: false, line: `e2e verdict: FAIL ${why}` });
const oneLine = (s) => String(s ?? '').split('\n')[0].slice(0, 160);

// Every test in a suite tree, with its absolute file (a spec's own `file`, else its suite's).
function collect(suite, rootDir, fileOf, out) {
  const file = typeof suite.file === 'string' && suite.file !== '' ? suite.file : fileOf;
  if (!Array.isArray(suite.specs ?? []) || !Array.isArray(suite.suites ?? [])) return false;
  for (const spec of suite.specs ?? []) {
    if (!spec || !Array.isArray(spec.tests)) return false;
    const specFile = typeof spec.file === 'string' && spec.file !== '' ? spec.file : file;
    if (typeof specFile !== 'string') return false;
    for (const test of spec.tests) {
      if (!test || typeof test.status !== 'string' || typeof test.expectedStatus !== 'string') return false;
      out.push({ file: resolve(rootDir, specFile), title: String(spec.title ?? ''), test });
    }
  }
  for (const child of suite.suites ?? []) if (!collect(child, rootDir, file, out)) return false;
  return true;
}

// Why one test does not count as passed, or null.
function notPassed({ test }) {
  const kinds = new Set((test.annotations ?? []).map((a) => a?.type));
  if (test.expectedStatus !== 'passed') {
    if (kinds.has('fixme')) return 'fixme';
    return test.expectedStatus === 'skipped' ? 'skipped' : `marked to ${test.expectedStatus === 'failed' ? 'fail' : test.expectedStatus}`;
  }
  if (test.status !== 'expected') return test.status; // skipped, unexpected, flaky
  const last = Array.isArray(test.results) ? test.results.at(-1) : undefined;
  if (last?.status !== 'passed') return `last result ${last?.status ?? 'missing'}`;
  return null;
}

/**
 * `text`: the report's content (null when it could not be read). `expected`: spec files, relative
 * to `cwd` or absolute. `runnerExit`: the runner's exit code, when the launcher ran it.
 */
export function verdict(text, expected, { cwd = process.cwd(), runnerExit, reportPath = 'the report' } = {}) {
  if (!expected?.length) return fail('no expected files');
  if (text === null || text === undefined) return fail(`no report: ${reportPath}`);
  if (text.trim() === '') return fail(`empty report: ${reportPath}`);
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return fail(`unreadable report: ${reportPath}`);
  }
  const rootDir = report?.config?.rootDir;
  if (typeof rootDir !== 'string' || !Array.isArray(report.suites)) return fail('unknown report shape');
  if (report.config.forbidOnly !== true) return fail('forbidOnly not set in the config');
  if (report.errors !== undefined && !Array.isArray(report.errors)) return fail('unknown report shape');
  if (report.errors?.length) return fail(`run errors: ${oneLine(report.errors[0]?.message ?? report.errors[0])}`);
  const tests = [];
  for (const suite of report.suites) if (!collect(suite, rootDir, undefined, tests)) return fail('unknown report shape');
  if (tests.length === 0) return fail('no tests in the report');
  for (const t of tests) {
    if (t.test.status === 'unexpected' || t.test.status === 'flaky') {
      return fail(`${t.test.status}: ${t.file} > ${t.title}`);
    }
  }
  let passed = 0;
  const files = new Map(expected.map((file) => [resolve(cwd, file), file]));
  for (const [abs, file] of files) {
    const mine = tests.filter((t) => t.file === abs);
    if (mine.length === 0) return fail(`not run: ${file}`);
    for (const t of mine) {
      const why = notPassed(t);
      if (why) return fail(`${why}: ${file} > ${t.title}`);
    }
    passed += mine.length;
  }
  if (runnerExit !== undefined && runnerExit !== 0) return fail(`runner exit ${runnerExit}`);
  return { ok: true, line: `e2e verdict: ok (${files.size} files, ${passed} passed)` };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [reportPath, ...files] = process.argv.slice(2);
  let text = null;
  try {
    text = reportPath ? readFileSync(reportPath, 'utf8') : null;
  } catch {
    text = null;
  }
  const result = verdict(text, files, { reportPath: reportPath ?? 'none given' });
  process.stdout.write(`${result.line}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
