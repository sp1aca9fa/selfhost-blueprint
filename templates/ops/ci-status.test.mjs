// Tests of the update gate (ops/ci-status.sh): the real script with a fake curl and a fake git.
// In a project they belong in the normal suite, so a broken gate fails the job the server waits on.
// By hand: node --test ops/ci-status.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'ci-status.sh');
const ROOT = join(import.meta.dirname, '..');
const SHA = 'a'.repeat(40);
const API = 'https://api.github.com/repos/example-org/example-app';
const CHECK_RUNS_URL = `${API}/commits/${SHA}/check-runs?per_page=100`;
const MAIN_RUNS_URL = `${API}/actions/runs?event=push&branch=main&head_sha=${SHA}&per_page=100`;

// Fake git: answers `remote get-url origin` with the file "remote" (fails when it is missing).
const FAKE_GIT = `#!/usr/bin/env bash
[ "$*" = "remote get-url origin" ] && [ -e "$FAKE_DIR/remote" ] && { cat "$FAKE_DIR/remote"; exit 0; }
exit 1
`;

// Fake curl: records its arguments (and one line per call), writes the file "body" ("main-runs" for
// the workflow runs) to -o and prints the file "code" ("main-code"; default 200) for -w; exits with
// the file "curl-exit" ("main-exit") when it exists, printing nothing.
const FAKE_CURL = `#!/usr/bin/env bash
body=body code=code exit=curl-exit args=curl-args
case "$*" in *"/actions/runs?"*) body=main-runs code=main-code exit=main-exit args=main-args ;; esac
printf '%s\\n' "$@" >"$FAKE_DIR/$args"
echo call >>"$FAKE_DIR/curl-calls"
[ -e "$FAKE_DIR/$exit" ] && exit "$(cat "$FAKE_DIR/$exit")"
out=""
while [ $# -gt 0 ]; do
  [ "$1" = "-o" ] && out="$2"
  shift
done
cat "$FAKE_DIR/$body" >"$out"
if [ -e "$FAKE_DIR/$code" ]; then cat "$FAKE_DIR/$code"; else printf 200; fi
`;

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ci-status-'));
  mkdirSync(join(dir, 'bin'));
  for (const [name, body] of [
    ['git', FAKE_GIT],
    ['curl', FAKE_CURL],
  ]) {
    writeFileSync(join(dir, 'bin', name), body);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  writeFileSync(join(dir, 'remote'), 'git@github.com:example-org/example-app.git\n');
  mainRuns([mainRun(), mainRun({ path: '.github/workflows/process.yml', check_suite_id: 12 })]);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args = [SHA]) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_DIR: dir, HOME: dir, TMPDIR: dir },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const curlArgs = () => readFileSync(join(dir, 'curl-args'), 'utf8').trim().split('\n');
// Every check run belongs to main's own run of its workflow, unless a test says otherwise.
const suiteOf = (name) => ({ id: name === 'process-check' ? 12 : 11 });
const runOf = (status, conclusion = null, name = 'check') => ({
  id: 1,
  name,
  status,
  conclusion,
  check_suite: suiteOf(name),
});
const mainRun = (changes = {}) => ({
  path: '.github/workflows/ci.yml',
  event: 'push',
  head_branch: 'main',
  head_sha: SHA,
  check_suite_id: 11,
  status: 'completed',
  conclusion: 'success',
  ...changes,
});
function mainRuns(runs, total = runs.length) {
  writeFileSync(join(dir, 'main-runs'), JSON.stringify({ total_count: total, workflow_runs: runs }));
}
const processRun = (status, conclusion = null) => runOf(status, conclusion, 'process-check');
const otherRun = (status, conclusion = null) => runOf(status, conclusion, 'other-job');
function answer(runs, total = runs.length) {
  writeFileSync(join(dir, 'body'), JSON.stringify({ total_count: total, check_runs: runs }));
}

/** The script's whole output must be the one word (and nothing on stderr). */
function expectWord(word, args) {
  assert.deepEqual(run(args), { status: 0, out: `${word}\n`, err: '' });
}

describe('ops/ci-status.sh', () => {
  it('success: every run completed as success, neutral or skipped', () => {
    answer([
      runOf('completed', 'success'),
      runOf('completed', 'skipped'),
      runOf('completed', 'neutral'),
    ]);
    expectWord('success');
  });

  it('asks the check runs of that commit, with the JSON Accept header, a 20 s limit and no token', () => {
    answer([runOf('completed', 'success')]);
    run();
    const args = curlArgs();
    assert.ok(args.includes(CHECK_RUNS_URL));
    assert.ok(args.includes('Accept: application/vnd.github+json'));
    assert.ok(args.join(' ').includes('-m 20'));
    // A renamed repo answers 301: followed (https only, a few hops); the final answer counts.
    assert.ok(args.join(' ').includes('-L --max-redirs 3 --proto-redir =https'));
    assert.ok(!args.join(' ').toLowerCase().includes('authorization'));
  });

  it('reads the owner and repo from ssh and https remotes', () => {
    answer([runOf('completed', 'success')]);
    for (const remote of [
      'git@github.com:example-org/example-app.git',
      'git@github.com:example-org/example-app',
      'ssh://git@github.com/example-org/example-app.git',
      'ssh://git@github.com:22/example-org/example-app',
      'https://github.com/example-org/example-app.git',
      'https://github.com/example-org/example-app/',
      'https://someone@github.com/example-org/example-app.git',
    ]) {
      writeFileSync(join(dir, 'remote'), `${remote}\n`);
      rmSync(join(dir, 'curl-args'), { force: true });
      expectWord('success');
      assert.ok(curlArgs().includes(CHECK_RUNS_URL));
    }
  });

  it('failure: a completed run with any other conclusion, even while others still run', () => {
    for (const conclusion of [
      'failure',
      'cancelled',
      'timed_out',
      'action_required',
      'stale',
      null,
    ]) {
      answer([runOf('completed', 'success'), runOf('completed', conclusion), runOf('in_progress')]);
      expectWord('failure');
    }
  });

  it('pending: a run not completed yet, or no runs at all', () => {
    for (const status of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) {
      answer([runOf('completed', 'success'), runOf(status)]);
      expectWord('pending');
    }
    answer([]);
    expectWord('pending');
  });

  it('unknown: curl fails (no network, timeout)', () => {
    answer([runOf('completed', 'success')]);
    // 47: too many redirects.
    for (const code of ['6', '28', '47']) {
      writeFileSync(join(dir, 'curl-exit'), code);
      expectWord('unknown');
    }
  });

  it('unknown: an HTTP error or rate limit, without printing the answer', () => {
    for (const code of ['403', '429', '404', '500', '000', '301']) {
      writeFileSync(
        join(dir, 'body'),
        JSON.stringify({
          message: 'API rate limit exceeded for 203.0.113.9',
          total_count: 1,
          check_runs: [runOf('completed', 'success')],
        }),
      );
      writeFileSync(join(dir, 'code'), code);
      expectWord('unknown');
    }
  });

  it('unknown: an answer it cannot read', () => {
    for (const body of [
      'not json',
      '',
      'null',
      '[]',
      '{"total_count":1}',
      '{"check_runs":[]}',
      '{"total_count":"1","check_runs":[]}',
      '{"total_count":1,"check_runs":[null]}',
      '{"total_count":1,"check_runs":[{"conclusion":"success"}]}',
    ]) {
      writeFileSync(join(dir, 'body'), body);
      expectWord('unknown');
    }
  });

  it('unknown: more runs than the page shows, unless a visible one failed', () => {
    answer([runOf('completed', 'success')], 101);
    expectWord('unknown');
    answer([runOf('completed', 'failure')], 101);
    expectWord('failure');
  });

  it('unknown without calling GitHub: a remote that is not github.com, or none', () => {
    answer([runOf('completed', 'success')]);
    for (const remote of [
      'git@gitlab.example:example-org/example-app.git',
      'https://github.com.example/example-org/example-app.git',
      'https://example.com/@github.com/example-org/example-app.git',
      'https://github.com/example-org/example-app/extra',
      'https://github.com/../example-app',
      'https://github.com/example-org/..',
      '/srv/git/example-app.git',
    ]) {
      writeFileSync(join(dir, 'remote'), `${remote}\n`);
      expectWord('unknown');
    }
    rmSync(join(dir, 'remote'));
    expectWord('unknown');
    assert.equal(existsSync(join(dir, 'curl-args')), false);
  });

  it('unknown without calling GitHub: not a full lowercase sha', () => {
    answer([runOf('completed', 'success')]);
    for (const sha of [
      '',
      'abc1234',
      'A'.repeat(40),
      `${SHA}0`,
      'g'.repeat(40),
      `$(touch x)${SHA}`,
    ]) {
      expectWord('unknown', [sha]);
    }
    expectWord('unknown', []);
    assert.equal(existsSync(join(dir, 'curl-args')), false);
  });

  it('unknown when node gives something other than a verdict', () => {
    answer([runOf('completed', 'success')]);
    writeFileSync(join(dir, 'bin', 'node'), '#!/usr/bin/env bash\necho "success extra"\n');
    chmodSync(join(dir, 'bin', 'node'), 0o755);
    expectWord('unknown');
    writeFileSync(join(dir, 'bin', 'node'), '#!/usr/bin/env bash\nexit 1\n');
    expectWord('unknown');
  });
});

// --process: the update script's second gate (docs/ci.md, "Process check"). The first word is the
// one-word verdict; the second judges only the runs named exactly like the process job.
describe('ops/ci-status.sh --process', () => {
  const GREEN = runOf('completed', 'success');
  const PROCESS = ['--process', SHA];
  const rows = [
    ['check green, process green', [GREEN, processRun('completed', 'success')], 'success success'],
    ['check green, process red', [GREEN, processRun('completed', 'failure')], 'success failure'],
    ['process cancelled', [GREEN, processRun('completed', 'cancelled')], 'success failure'],
    ['process timed out', [GREEN, processRun('completed', 'timed_out')], 'success failure'],
    ['process completed with no conclusion', [GREEN, processRun('completed')], 'success failure'],
    ['process running', [GREEN, processRun('in_progress')], 'success pending'],
    ['process queued', [GREEN, processRun('queued')], 'success pending'],
    ['no process run', [GREEN], 'success missing'],
    // Skipped or neutral: no run judged the commit, unlike the rule for other runs.
    ['process skipped', [GREEN, processRun('completed', 'skipped')], 'success missing'],
    ['process neutral', [GREEN, processRun('completed', 'neutral')], 'success missing'],
    [
      'process green and process skipped',
      [GREEN, processRun('completed', 'success'), processRun('completed', 'skipped')],
      'success missing',
    ],
    [
      'process green and process red',
      [GREEN, processRun('completed', 'success'), processRun('completed', 'failure')],
      'success failure',
    ],
    [
      'process red while another process run still runs',
      [GREEN, processRun('in_progress'), processRun('completed', 'failure')],
      'success failure',
    ],
    // Only the exact name: a near name counts for CI, never as the process run.
    [
      'a near name failed',
      [GREEN, runOf('completed', 'failure', 'process-check (push)')],
      'failure missing',
    ],
    [
      'a near name green',
      [GREEN, runOf('completed', 'success', 'Process-check')],
      'success missing',
    ],
    [
      'a nameless run failed',
      [GREEN, processRun('completed', 'success'), { id: 2, status: 'completed', conclusion: 'failure' }],
      'failure success',
    ],
    ['check running, process red', [runOf('in_progress'), processRun('completed', 'failure')], 'pending failure'],
    ['check red, process green', [runOf('completed', 'failure'), processRun('completed', 'success')], 'failure success'],
    ['no runs', [], 'pending missing'],
  ];
  for (const [title, runs, words] of rows) {
    it(`${title}: ${words}`, () => {
      answer(runs);
      expectWord(words, PROCESS);
      // The first word is the one-word verdict on the same answer.
      expectWord(words.split(' ')[0]);
    });
  }

  it('more runs than the page shows: unknown, unless a visible run failed', () => {
    answer(Array.from({ length: 100 }, () => GREEN), 101);
    expectWord('unknown unknown', PROCESS);
    answer([GREEN, processRun('completed', 'success')], 101);
    expectWord('unknown unknown', PROCESS);
    answer([runOf('completed', 'failure'), processRun('completed', 'success')], 101);
    expectWord('failure unknown', PROCESS);
    answer([runOf('completed', 'failure'), processRun('completed', 'failure')], 101);
    expectWord('failure failure', PROCESS);
    // CI's word unknown: nothing in the process word is trusted either.
    answer([GREEN, processRun('completed', 'failure')], 101);
    expectWord('unknown unknown', PROCESS);
  });

  it('unknown unknown on every answer it cannot use, never one word', () => {
    answer([GREEN, processRun('completed', 'success')]);
    writeFileSync(join(dir, 'curl-exit'), '28');
    expectWord('unknown unknown', PROCESS);
    rmSync(join(dir, 'curl-exit'));
    writeFileSync(join(dir, 'code'), '403');
    expectWord('unknown unknown', PROCESS);
    rmSync(join(dir, 'code'));
    writeFileSync(join(dir, 'body'), 'not json');
    expectWord('unknown unknown', PROCESS);
    answer([GREEN, { id: 2, name: 'process-check', conclusion: 'failure' }]);
    expectWord('unknown unknown', PROCESS);
    answer([GREEN, processRun('completed', 'success')]);
    expectWord('unknown unknown', ['--process', 'abc1234']);
    expectWord('unknown unknown', ['--process']);
    writeFileSync(join(dir, 'remote'), '/srv/git/example-app.git\n');
    expectWord('unknown unknown', PROCESS);
  });

  it('unknown unknown when node gives something other than two verdicts', () => {
    answer([GREEN, processRun('completed', 'success')]);
    for (const out of ['success', 'success success extra', 'success done', 'done success', '']) {
      writeFileSync(join(dir, 'bin', 'node'), `#!/usr/bin/env bash\necho "${out}"\n`);
      chmodSync(join(dir, 'bin', 'node'), 0o755);
      expectWord('unknown unknown', PROCESS);
      expectWord('unknown');
    }
  });

  it('asks GitHub the same requests as the one-word verdict: one, two when CI looks green', () => {
    // The body's temporary file differs from run to run.
    const args = (file) =>
      readFileSync(join(dir, file), 'utf8').split('\n').map((arg) => (arg.startsWith(dir) ? '<tmp>' : arg));
    const calls = () => {
      const n = readFileSync(join(dir, 'curl-calls'), 'utf8').split('\n').length - 1;
      rmSync(join(dir, 'curl-calls'));
      return n;
    };
    answer([GREEN, processRun('completed', 'success')]);
    run();
    const one = [args('curl-args'), args('main-args')];
    assert.ok(one[1].includes(MAIN_RUNS_URL));
    assert.equal(calls(), 2);
    run(PROCESS);
    assert.deepEqual([args('curl-args'), args('main-args')], one);
    assert.equal(calls(), 2);
    for (const status of [runOf('in_progress'), runOf('completed', 'failure')]) {
      answer([status, processRun('completed', 'success')]);
      run(PROCESS);
      assert.equal(calls(), 1);
    }
  });
});

// W180: a job named `check` (or like the process job) in a workflow pushed on another branch shows
// on the commit like main's own. It never makes the words green.
describe('ops/ci-status.sh: green only from a push to main', () => {
  const PROCESS = ['--process', SHA];
  const GREEN = runOf('completed', 'success');
  const CI = mainRun();
  const PROCESS_MAIN = mainRun({ path: '.github/workflows/process.yml', check_suite_id: 12 });
  const foreign = (name) => ({ ...runOf('completed', 'success', name), check_suite: { id: 99 } });

  it('both words green when both runs are main\'s own, the path with its ref too', () => {
    answer([GREEN, processRun('completed', 'success')]);
    expectWord('success success', PROCESS);
    mainRuns([{ ...CI, path: `${CI.path}@refs/heads/main` }, { ...PROCESS_MAIN, path: `${PROCESS_MAIN.path}@main` }]);
    expectWord('success success', PROCESS);
    // Another branch's green run beside main's own changes nothing.
    answer([foreign('check'), GREEN, processRun('completed', 'success')]);
    expectWord('success success', PROCESS);
  });

  it('pending: the green check is not of a ci.yml run of a push to main on this commit', () => {
    answer([GREEN]);
    for (const runs of [
      [],
      [PROCESS_MAIN],
      [{ ...CI, head_branch: 'claude/x' }],
      [{ ...CI, event: 'pull_request' }],
      [{ ...CI, event: 'workflow_dispatch' }],
      [{ ...CI, head_sha: 'b'.repeat(40) }],
      [{ ...CI, path: '.github/workflows/other.yml' }],
      [{ ...CI, path: 'x/.github/workflows/ci.yml' }],
      [{ ...CI, path: undefined }],
      [{ ...CI, check_suite_id: 98 }],
    ]) {
      mainRuns(runs);
      expectWord('pending');
      expectWord('pending missing', PROCESS);
    }
    // Main's own run exists, but its check is not there yet, or was skipped: only the foreign one
    // is green.
    mainRuns([CI]);
    answer([foreign('check')]);
    expectWord('pending');
    answer([runOf('completed', 'skipped'), foreign('check')]);
    expectWord('pending');
    // Neither side names a suite: two missing values are not a match.
    mainRuns([{ ...CI, check_suite_id: undefined }]);
    answer([{ ...GREEN, check_suite: undefined }]);
    expectWord('pending');
  });

  it('missing: the green process run is not of a process.yml run of a push to main', () => {
    answer([GREEN, foreign('process-check')]);
    expectWord('success missing', PROCESS);
    answer([GREEN, processRun('completed', 'success')]);
    mainRuns([CI]);
    expectWord('success missing', PROCESS);
    mainRuns([CI, { ...PROCESS_MAIN, head_branch: 'claude/x' }]);
    expectWord('success missing', PROCESS);
  });

  // A workflow with the right to write checks can post a green one by the API: GitHub files it in
  // another run's suite, main's own included, and lists it instead of the older one of that name.
  it('a green check in the suite of main\'s own run counts only once that run itself is green', () => {
    answer([GREEN, processRun('completed', 'success')]);
    for (const own of [
      { status: 'queued', conclusion: null },
      { status: 'in_progress', conclusion: null },
      { status: 'in_progress', conclusion: 'success' },
      { conclusion: 'failure' },
      { conclusion: 'cancelled' },
      { conclusion: 'startup_failure' },
      { conclusion: 'skipped' },
      { status: undefined, conclusion: undefined },
    ]) {
      mainRuns([{ ...CI, ...own }, PROCESS_MAIN]);
      expectWord('pending');
      expectWord('pending success', PROCESS);
      mainRuns([CI, { ...PROCESS_MAIN, ...own }]);
      expectWord('success missing', PROCESS);
    }
  });

  it('a red or running run of any origin still holds the words', () => {
    answer([GREEN, { ...foreign('check'), conclusion: 'failure' }]);
    expectWord('failure');
    answer([GREEN, { ...foreign('check'), status: 'in_progress', conclusion: null }]);
    expectWord('pending');
  });

  it('unknown: the workflow runs cannot be read, or are more than the page', () => {
    answer([GREEN, processRun('completed', 'success')]);
    const both = () => {
      expectWord('unknown');
      expectWord('unknown unknown', PROCESS);
    };
    for (const body of ['not json', '', 'null', '[]', '{"total_count":1}', '{"workflow_runs":[]}',
      '{"total_count":1,"workflow_runs":[null]}']) {
      writeFileSync(join(dir, 'main-runs'), body);
      both();
    }
    mainRuns([CI, PROCESS_MAIN], 101);
    both();
    mainRuns([CI, PROCESS_MAIN]);
    for (const code of ['403', '404', '500']) {
      writeFileSync(join(dir, 'main-code'), code);
      both();
    }
    rmSync(join(dir, 'main-code'));
    writeFileSync(join(dir, 'main-exit'), '28');
    both();
  });
});

describe('ops/ci-status.sh and the process job', () => {
  const CHECK_GREEN = runOf('completed', 'success');
  const NAMELESS_FAILED = { id: 2, status: 'completed', conclusion: 'failure' };
  const rows = [
    ['check green, process red', [CHECK_GREEN, processRun('completed', 'failure')], 'success'],
    ['no check yet, process green', [processRun('completed', 'success')], 'pending'],
    ['no check yet, process red', [processRun('completed', 'failure')], 'pending'],
    ['no check yet, another job green', [otherRun('completed', 'success')], 'pending'],
    [
      'no check yet, process red, another job green',
      [processRun('completed', 'failure'), otherRun('completed', 'success')],
      'pending',
    ],
    [
      'check running, process green',
      [runOf('in_progress'), processRun('completed', 'success')],
      'pending',
    ],
    [
      'check running, process red',
      [runOf('in_progress'), processRun('completed', 'failure')],
      'pending',
    ],
    [
      'check red, process green',
      [runOf('completed', 'failure'), processRun('completed', 'success')],
      'failure',
    ],
    ['check green, process running', [CHECK_GREEN, processRun('in_progress')], 'success'],
    [
      'check green, process green, a nameless run failed',
      [CHECK_GREEN, processRun('completed', 'success'), NAMELESS_FAILED],
      'failure',
    ],
    // `check` skipped or neutral: CI did not test the commit, whatever else is green.
    ['check skipped', [runOf('completed', 'skipped')], 'pending'],
    ['check neutral', [runOf('completed', 'neutral')], 'pending'],
    [
      'check skipped, process green',
      [runOf('completed', 'skipped'), processRun('completed', 'success')],
      'pending',
    ],
    [
      'check skipped, process red',
      [runOf('completed', 'skipped'), processRun('completed', 'failure')],
      'pending',
    ],
    [
      'check neutral, process red',
      [runOf('completed', 'neutral'), processRun('completed', 'failure')],
      'pending',
    ],
    [
      'check skipped, another job green',
      [runOf('completed', 'skipped'), otherRun('completed', 'success')],
      'pending',
    ],
    // Other runs keep their rule: skipped and neutral count as passed.
    [
      'check green, another job skipped',
      [CHECK_GREEN, otherRun('completed', 'skipped')],
      'success',
    ],
    [
      'check green, another job neutral',
      [CHECK_GREEN, otherRun('completed', 'neutral')],
      'success',
    ],
    ['check green, process skipped', [CHECK_GREEN, processRun('completed', 'skipped')], 'success'],
    ['check cancelled', [runOf('completed', 'cancelled')], 'failure'],
    // Two runs named check (two workflows): one that really ran is enough, none is not.
    ['one check green, one check skipped', [CHECK_GREEN, runOf('completed', 'skipped')], 'success'],
    [
      'one check skipped, one check neutral',
      [runOf('completed', 'skipped'), runOf('completed', 'neutral')],
      'pending',
    ],
  ];
  for (const [title, runs, word] of rows) {
    it(`${title}: ${word}`, () => {
      answer(runs);
      expectWord(word);
    });
  }

  it('100 of 101 shown, all green: unknown', () => {
    answer(
      Array.from({ length: 100 }, () => CHECK_GREEN),
      101,
    );
    expectWord('unknown');
  });

  it('the page guard uses the unfiltered counts: process runs do not hide the missing run', () => {
    answer([CHECK_GREEN, processRun('completed', 'failure')], 3);
    expectWord('unknown');
  });

  it('only the exact name is dropped: any other name that failed is a failure', () => {
    for (const name of [
      'Process-Check',
      'process-check ',
      ' process-check',
      'process-check-2',
      'process',
      '',
      null,
      7,
      ['process-check'],
    ]) {
      answer([CHECK_GREEN, { id: 2, name, status: 'completed', conclusion: 'failure' }]);
      expectWord('failure');
    }
  });

  it('a run with a non-string name that is still running keeps the verdict pending', () => {
    answer([CHECK_GREEN, { id: 2, name: 7, status: 'in_progress', conclusion: null }]);
    expectWord('pending');
  });

  it('only a run named exactly check stands for CI', () => {
    for (const name of ['Check', 'check ', 'checks', 'check-all', '']) {
      answer([runOf('completed', 'success', name)]);
      expectWord('pending');
    }
    answer([{ id: 1, status: 'completed', conclusion: 'success' }]);
    expectWord('pending');
  });

  it('skipped next to a green run of another name does not stand for CI', () => {
    for (const name of ['Check', 'check ', 'checks']) {
      answer([runOf('completed', 'skipped'), runOf('completed', 'success', name)]);
      expectWord('pending');
    }
  });

  it('more runs than the page shows beat a skipped check: unknown, never pending or success', () => {
    answer([runOf('completed', 'skipped')], 2);
    expectWord('unknown');
  });

  it('a process run it cannot read leaves the verdict unknown', () => {
    answer([CHECK_GREEN, { id: 2, name: 'process-check', conclusion: 'failure' }]);
    expectWord('unknown');
  });

  it('the name of the process job is on exactly one line: the server check before it lands', () => {
    const lines = readFileSync(SCRIPT, 'utf8').split('\n');
    assert.equal(lines.filter((line) => line.includes('process-check')).length, 1);
  });

  // Job ids and job-level keys of a workflow, read by indent: no YAML parser here. A form this cannot
  // read gives no jobs, which the test below refuses.
  function readJobs(yaml) {
    const lines = yaml.split('\n');
    const jobs = new Map();
    const start = lines.indexOf('jobs:');
    if (start === -1) return jobs;
    let id = null;
    for (const line of lines.slice(start + 1)) {
      if (/^[^\s#]/.test(line)) break;
      const job = /^ {2}['"]?([^\s'":#]+)['"]?\s*:/.exec(line);
      if (job) {
        id = job[1];
        jobs.set(id, []);
        continue;
      }
      const key = /^ {4}([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (key && id !== null) jobs.get(id).push({ key: key[1], value: key[2].trim() });
    }
    return jobs;
  }
  const WORKFLOWS = join(ROOT, '.github/workflows');
  const workflowFiles = () => readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file));

  it('the CI workflow runs on every push, main included, with no branch or path left out', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ci, /^on:\n {2}push:\n {2}pull_request:\n\n/m);
  });

  it('the CI workflow has a job check, and nothing named like the process job', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ci, /^jobs:\n {2}check:$/m);
    assert.ok(!/^ {2}process-check:/m.test(ci));
    assert.ok(!/^\s+name:\s*process-check\s*$/m.test(ci));
    // A job-level `if:` could conclude skipped, which the gate reads as CI not testing the commit.
    assert.ok(!/^ {4}if:/m.test(ci));
  });

  it('nothing renames the check run: no job-level name or strategy in that job', () => {
    const jobs = readJobs(readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8'));
    const keys = jobs.get('check').map(({ key }) => key);
    // Either would rename the run, so every commit would wait. A step's `name:` is deeper, and fine.
    assert.ok(!keys.includes('name'), 'job-level name');
    assert.ok(!keys.includes('strategy'), 'job-level strategy');
    assert.ok(keys.includes('steps'), 'the job-level keys were read');
  });

  it('nothing renames the process run: no job-level name or strategy in its job', () => {
    // Renamed, the gate would count a red process run as CI and hold every update.
    const jobs = readJobs(readFileSync(join(WORKFLOWS, 'process.yml'), 'utf8'));
    const keys = jobs.get('process-check').map(({ key }) => key);
    assert.ok(!keys.includes('name'), 'job-level name');
    assert.ok(!keys.includes('strategy'), 'job-level strategy');
    assert.ok(keys.includes('steps'), 'the job-level keys were read');
  });

  // The steps of one job: each `- ` item's keys at the step's indent, read like readJobs. A step
  // written another way (flow style, a block run) reads as keys this test then does not accept.
  function readSteps(yaml, jobId) {
    const lines = yaml.split('\n');
    const start = lines.findIndex((line) => new RegExp(`^ {2}${jobId}\\s*:`).test(line));
    const steps = [];
    let inSteps = false;
    for (const line of lines.slice(start + 1)) {
      if (/^ {0,2}[^\s#]/.test(line)) break;
      if (/^ {4}[^\s#]/.test(line)) inSteps = /^ {4}steps\s*:\s*$/.test(line);
      if (!inSteps) continue;
      const item = /^ {6}- ([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      const key = /^ {8}([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (item) steps.push(new Map([[item[1], item[2].trim()]]));
      else if (/^ {6}-/.test(line)) steps.push(new Map([['(unread)', line.trim()]]));
      else if (key && steps.length) steps.at(-1).set(key[1], key[2].trim());
    }
    return steps;
  }

  it('check runs check:all and build, and no step can turn a failure green', () => {
    const ci = readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8');
    const steps = readSteps(ci, 'check');
    const runs = steps.map((step) => step.get('run'));
    // Exactly these commands: `pnpm check:all || true` would pass on a failure.
    assert.ok(runs.includes('pnpm check:all'), 'a step runs pnpm check:all');
    assert.ok(runs.includes('pnpm build'), 'a step runs pnpm build');
    for (const step of steps) {
      assert.ok(!step.has('(unread)'), `a step this test cannot read: ${step.get('(unread)')}`);
      // A step-level if: skips the step, continue-on-error lets the job pass its failure.
      assert.ok(!step.has('if'), `a step with if: (${[...step.keys()]})`);
      assert.ok(!step.has('continue-on-error'), `a step with continue-on-error (${[...step.keys()]})`);
    }
    const keys = readJobs(ci).get('check').map(({ key }) => key);
    assert.ok(!keys.includes('continue-on-error'), 'job-level continue-on-error');
  });

  it('workflow files use no YAML anchors, aliases or merge keys, which readJobs cannot see', () => {
    // `<<: *base` could carry a job-level if: or name: past every test above.
    for (const file of workflowFiles()) {
      readFileSync(join(WORKFLOWS, file), 'utf8')
        .split('\n')
        .forEach((raw, i) => {
          const line = raw.replace(/(^|\s)#.*$/, '');
          assert.ok(!/(^|[\s{,])<<\s*:/.test(line), `${file}:${i + 1}: a merge key`);
          assert.ok(!/(^|[:\-[{,])\s*[&*][A-Za-z0-9_.-]/.test(line), `${file}:${i + 1}: an anchor or alias`);
        });
    }
  });

  it('only ci.yml has a job check, and no other job takes either name', () => {
    const files = workflowFiles();
    assert.ok(files.includes('ci.yml'));
    for (const file of files) {
      const jobs = readJobs(readFileSync(join(WORKFLOWS, file), 'utf8'));
      assert.ok(jobs.size > 0, `${file}: no jobs read`);
      // Any other job the gate would read as CI: a new workflow must not stand for a tested commit.
      assert.equal(jobs.has('check'), file === 'ci.yml', `${file}: job id check`);
      if (file !== 'process.yml') assert.ok(!jobs.has('process-check'), `${file}: process job`);
      for (const [id, keys] of jobs) {
        for (const { key, value } of keys) {
          const named = key === 'name' ? value.replace(/^['"]|['"]$/g, '') : null;
          assert.ok(named !== 'check' && named !== 'process-check', `${file}: job ${id} is named`);
        }
      }
    }
  });
});
