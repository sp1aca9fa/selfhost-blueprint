// Tests of the update script's gates (ops/update-server.sh): the real script and the real
// ops/ci-status.sh in a synthetic clone of a local bare repo, with a fake curl (GitHub's answer), a
// fake pnpm (records the app's commands) and git's remote URL answered as github.com. In a project
// they belong in the normal suite, like ops/ci-status.test.mjs. By hand: node --test
// ops/update-server.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';

const OPS = import.meta.dirname;
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const WORKFLOW = '.github/workflows/process.yml';

// Fake git: `remote get-url origin` answers a github.com address (ci-status.sh reads it); every
// other command is the real git, so fetch and merge work on the local bare repo.
const FAKE_GIT = `#!/usr/bin/env bash
[ "$*" = "remote get-url origin" ] && { echo https://github.com/example-org/example-app.git; exit 0; }
exec "$REAL_GIT" "$@"
`;

// Fake curl: one line per call, the file "body" to -o, 200 for -w. Asked for the workflow runs of a
// push to main (ci-status.sh confirms a green answer with them), it names main's own run of both
// workflows on the sha asked about (check suites 11 and 12); none when the file "not-main" exists.
const FAKE_CURL = `#!/usr/bin/env bash
echo call >>"$FAKE_DIR/curl-calls"
out=""
while [ $# -gt 0 ]; do
  [ "$1" = "-o" ] && out="$2"
  url="$1"
  shift
done
case "$url" in
  *"/actions/runs?"*)
    sha="\${url#*head_sha=}"
    run='{"event":"push","head_branch":"main","head_sha":"'"\${sha%%&*}"'","status":"completed","conclusion":"success","path":".github/workflows/'
    if [ -e "$FAKE_DIR/not-main" ]; then
      echo '{"total_count":0,"workflow_runs":[]}' >"$out"
    else
      echo '{"total_count":2,"workflow_runs":['"$run"'ci.yml","check_suite_id":11},'"$run"'process.yml","check_suite_id":12}]}' >"$out"
    fi
    ;;
  *) cat "$FAKE_DIR/body" >"$out" ;;
esac
printf 200
`;

// Fake pnpm: records each command; an alert exits with the file "alert-exit" when it exists (every
// admin channel failed). Like the project's alert command, update-waiting knows the statuses
// pending and unknown only: any other exits 1, as a failed alert.
const FAKE_PNPM = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE_DIR/pnpm-calls"
case "$*" in
  *"alert "*) [ -e "$FAKE_DIR/alert-exit" ] && exit "$(cat "$FAKE_DIR/alert-exit")" ;;
esac
case "$*" in
  *"alert update-waiting "*) printf '%s\\n' "$*" | grep -qE -- '--status (pending|unknown)( |$)' || exit 1 ;;
esac
exit 0
`;

const run = (name, status, conclusion = null) => ({
  id: 1,
  name,
  status,
  conclusion,
  check_suite: { id: name === 'process-check' ? 12 : 11 },
});
const CHECK_GREEN = run('check', 'completed', 'success');
const CHECK_RED = run('check', 'completed', 'failure');
const PROCESS_GREEN = run('process-check', 'completed', 'success');
const PROCESS_RED = run('process-check', 'completed', 'failure');
const PROCESS_RUNNING = run('process-check', 'in_progress');

/**
 * A bare origin, a work clone that pushes, and the server's clone running the real scripts.
 * `workflow`: the first commit holds the process workflow. `ciStatus`: a stand-in for
 * ops/ci-status.sh in that commit (an older script, say).
 */
function setup(t, { workflow = true, ciStatus = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'update-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of [
    ['git', FAKE_GIT],
    ['curl', FAKE_CURL],
    ['pnpm', FAKE_PNPM],
  ]) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const state = join(dir, 'state');
  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
    HOME: dir,
    TMPDIR: dir,
    FAKE_DIR: dir,
    REAL_GIT,
    MYAPP_STATE_DIR: state,
    NVM_DIR: join(dir, 'no-nvm'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.org',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.org',
  };
  const git = (cwd, args) => {
    const r = spawnSync(REAL_GIT, args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const work = join(dir, 'work');
  const server = join(dir, 'server');
  git(dir, ['init', '-q', '--bare', '-b', 'main', 'origin.git']);
  git(dir, ['init', '-q', '-b', 'main', 'work']);
  mkdirSync(join(work, 'ops'));
  copyFileSync(join(OPS, 'update-server.sh'), join(work, 'ops/update-server.sh'));
  if (ciStatus === null) copyFileSync(join(OPS, 'ci-status.sh'), join(work, 'ops/ci-status.sh'));
  else writeFileSync(join(work, 'ops/ci-status.sh'), ciStatus);
  if (workflow) {
    mkdirSync(join(work, '.github/workflows'), { recursive: true });
    writeFileSync(join(work, WORKFLOW), 'name: Process\n');
  }
  writeFileSync(join(work, 'a.txt'), '0\n');
  git(work, ['add', '.']);
  git(work, ['commit', '-q', '-m', 'Start']);
  git(work, ['remote', 'add', 'origin', join(dir, 'origin.git')]);
  git(work, ['push', '-q', 'origin', 'main']);
  git(dir, ['clone', '-q', join(dir, 'origin.git'), 'server']);

  let n = 0;
  const read = (path, fallback = '') => (existsSync(path) ? readFileSync(path, 'utf8') : fallback);
  return {
    dir,
    state,
    /** Pushes a commit: a change, plus the workflow added or deleted when asked. Returns its sha. */
    push({ addWorkflow = false, deleteWorkflow = false, sub = false } = {}) {
      writeFileSync(join(work, 'a.txt'), `${++n}\n`);
      git(work, ['add', 'a.txt', ...(sub ? ['private'] : [])]);
      if (addWorkflow) {
        mkdirSync(join(work, '.github/workflows'), { recursive: true });
        writeFileSync(join(work, WORKFLOW), 'name: Process\n');
        git(work, ['add', WORKFLOW]);
      }
      if (deleteWorkflow) git(work, ['rm', '-q', WORKFLOW]);
      git(work, ['commit', '-q', '-m', `Change ${n}`]);
      git(work, ['push', '-q', 'origin', 'main']);
      return git(work, ['rev-parse', 'HEAD']);
    },
    answer(runs) {
      writeFileSync(join(dir, 'body'), JSON.stringify({ total_count: runs.length, check_runs: runs }));
    },
    tick(args = ['--auto'], extraEnv = {}) {
      const r = spawnSync('bash', [join(server, 'ops/update-server.sh'), ...args], {
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      });
      return { status: r.status, out: r.stdout + r.stderr };
    },
    branch(name, gone = null) {
      if (gone) git(work, ['push', '-q', 'origin', '--delete', gone]);
      git(work, ['push', '-q', 'origin', `main:refs/heads/${name}`]);
    },
    /** A plain fetch of every branch, as an older script did. */
    fetchAll: () => git(server, ['fetch', '-q', '--no-recurse-submodules', 'origin']),
    /** The server's checkout moved to another branch of origin. */
    follow(name) {
      git(server, ['fetch', '-q', 'origin']);
      git(server, ['switch', '-q', '-c', name, '--track', `origin/${name}`]);
    },
    /** The server's checkout on main, following no branch. */
    unfollow: () => git(server, ['branch', '--unset-upstream']),
    /** A command line as a message gives it, run in the server's checkout. */
    git(line) {
      assert.match(line, /^git [a-z]+( [\w/-]+)+$/);
      return git(server, line.split(' ').slice(1));
    },
    /** A private submodule in the work clone, committed and pushed on its next push({ sub: true }). */
    submodule() {
      writeFileSync(join(dir, '.gitconfig'), '[protocol "file"]\n\tallow = always\n');
      const bare = join(dir, 'private.git');
      const inner = join(work, 'private');
      const commit = () => {
        writeFileSync(join(inner, 'p.txt'), `${++n}\n`);
        git(inner, ['add', 'p.txt']);
        git(inner, ['commit', '-q', '-m', `Private ${n}`]);
        git(inner, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
        return git(inner, ['rev-parse', 'HEAD']);
      };
      git(dir, ['init', '-q', '--bare', '-b', 'main', 'private.git']);
      git(dir, ['clone', '-q', bare, 'seed']);
      git(join(dir, 'seed'), ['commit', '-q', '--allow-empty', '-m', 'Start']);
      git(join(dir, 'seed'), ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
      git(work, ['submodule', '--quiet', 'add', bare, 'private']);
      git(work, ['commit', '-q', '-m', 'Add the submodule']);
      git(work, ['push', '-q', 'origin', 'main']);
      return {
        push: commit,
        branch(name, gone = null) {
          if (gone) git(inner, ['push', '-q', 'origin', '--delete', gone]);
          git(inner, ['push', '-q', 'origin', `HEAD:refs/heads/${name}`]);
        },
        fetchAll: () => git(join(server, 'private'), ['fetch', '-q', 'origin']),
        head: () => git(join(server, 'private'), ['rev-parse', 'HEAD']),
      };
    },
    head: () => git(server, ['rev-parse', 'HEAD']),
    short: (sha) => git(server, ['rev-parse', '--short', sha]),
    log: () => read(join(state, 'update.log')),
    pnpm: () => read(join(dir, 'pnpm-calls')).split('\n').filter(Boolean),
    curlCalls: () => read(join(dir, 'curl-calls')).split('\n').filter(Boolean).length,
    failed: () => read(join(state, 'update-failed'), null),
    ciState: () => read(join(state, 'update-ci')).trim().split(' '),
  };
}

const alerts = (s) => s.pnpm().filter((line) => line.startsWith('--silent alert '));
const activity = (s) => s.pnpm().filter((line) => line.startsWith('--silent update:log '));

describe('ops/update-server.sh --auto: the process check gate', () => {
  test('CI and the process check green: updates to that commit', (t) => {
    const s = setup(t);
    const target = s.push();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    s.tick();
    assert.equal(s.head(), target);
    assert.match(s.log(), /MyApp is up: /);
    assert.equal(s.failed(), null);
    assert.equal(s.curlCalls(), 2);
  });

  test('green checks that are not of a push to main do not update (W180)', (t) => {
    const s = setup(t);
    const here = s.head();
    writeFileSync(join(s.dir, 'not-main'), '');
    s.push();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    s.tick();
    assert.equal(s.head(), here);
    assert.equal(s.failed(), null);
    rmSync(join(s.dir, 'not-main'));
    s.tick();
    assert.notEqual(s.head(), here);
  });

  test('two branches whose names clash do not stop the updates, by the timer or by hand', (t) => {
    const s = setup(t);
    s.branch('claude/a');
    s.fetchAll();
    s.branch('claude/a/b', 'claude/a');
    assert.throws(() => s.fetchAll(), /claude\/a/, 'a fetch of every branch fails here');
    let target = s.push();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    s.tick();
    assert.equal(s.head(), target);
    target = s.push();
    const a = s.tick([]);
    assert.equal(a.status, 0, a.out);
    assert.equal(s.head(), target);
  });

  test('names that clash in the private submodule stop no update either, by the timer or by hand', (t) => {
    const s = setup(t);
    const sub = s.submodule();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    s.tick([]);
    sub.branch('claude/a');
    sub.fetchAll();
    sub.branch('claude/a/b', 'claude/a');
    assert.throws(() => sub.fetchAll(), /claude\/a/, 'a fetch of every branch fails here');
    for (const args of [['--auto'], []]) {
      const inner = sub.push();
      const target = s.push({ sub: true });
      const a = s.tick(args);
      assert.equal(a.status, 0, a.out + s.log());
      assert.equal(s.head(), target);
      assert.equal(sub.head(), inner);
    }
  });

  test('a checkout that follows another branch is not updated, and says so, by the timer and by hand', (t) => {
    const s = setup(t);
    s.branch('prod');
    s.follow('prod');
    const here = s.head();
    s.push();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    assert.equal(s.tick().status, 1);
    assert.match(s.log(), /This checkout follows origin\/prod, not origin\/main: not updating/);
    const a = s.tick([]);
    assert.equal(a.status, 1);
    assert.match(a.out, /This checkout follows origin\/prod, not origin\/main: not updating/);
    assert.equal(s.head(), here);
    assert.equal(s.curlCalls(), 0);
  });

  test('a main that follows nothing: the line names the two commands, and they make it update again', (t) => {
    const s = setup(t);
    s.unfollow();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    const target = s.push();
    const a = s.tick([]);
    assert.equal(a.status, 1);
    const cure = /follows no branch, not origin\/main: not updating \((.*), then (.*)\)\./.exec(a.out);
    assert.ok(cure, a.out);
    for (const line of cure.slice(1)) s.git(line);
    assert.equal(s.tick([]).status, 0);
    assert.equal(s.head(), target);
  });

  test('a red process run: holds, records the commit, logs and alerts with step process, once', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const target = s.push();
    const short = s.short(target);
    s.answer([CHECK_GREEN, PROCESS_RED]);
    s.tick();
    assert.notEqual(s.head(), target);
    assert.equal(s.failed(), `${target}\n`);
    assert.match(s.log(), new RegExp(`the process check failed on ${short}: not updating`));
    assert.deepEqual(activity(s), [`--silent update:log --from ${here} --to ${short} --failed process`]);
    assert.deepEqual(alerts(s), [
      `--silent alert update-failed --from ${here} --to ${short} --step process`,
    ]);
    // Not asked about again until a newer push, and told once.
    s.tick();
    s.tick();
    assert.notEqual(s.head(), target);
    assert.equal(s.curlCalls(), 2);
    assert.equal(alerts(s).length, 1);
    assert.equal(activity(s).length, 1);
  });

  test('a red process run whose alert no channel took: retried with step process, one activity entry', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const short = s.short(s.push());
    s.answer([CHECK_GREEN, PROCESS_RED]);
    writeFileSync(join(s.dir, 'alert-exit'), '1');
    s.tick();
    s.tick();
    const want = `--silent alert update-failed --from ${here} --to ${short} --step process`;
    assert.deepEqual(alerts(s), [want, want]);
    rmSync(join(s.dir, 'alert-exit'));
    s.tick();
    s.tick();
    assert.deepEqual(alerts(s), [want, want, want]);
    assert.equal(activity(s).length, 1);
    assert.equal(s.curlCalls(), 2);
    assert.match(s.log(), /the admins are told: the process check failed on/);
  });

  test('process running or missing: waits without an alert, logging each status once', (t) => {
    const s = setup(t);
    const target = s.push();
    const short = s.short(target);
    s.answer([CHECK_GREEN, PROCESS_RUNNING]);
    s.tick();
    s.tick();
    s.answer([CHECK_GREEN]);
    s.tick();
    s.tick();
    assert.notEqual(s.head(), target);
    assert.equal(s.failed(), null);
    assert.deepEqual(alerts(s), []);
    const waits = s.log().split('\n').filter((line) => line.includes('waiting:'));
    assert.equal(waits.length, 2);
    assert.match(waits[0], new RegExp(`new commit ${short}, waiting: the process check is pending$`));
    assert.match(waits[1], new RegExp(`new commit ${short}, waiting: the process check is missing$`));
    assert.equal(s.ciState()[2], 'process-missing');
    // Then green: updates.
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    s.tick();
    assert.equal(s.head(), target);
  });

  test('24 hours without an update while the process check waits: told once, with its gate', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const target = s.push();
    const short = s.short(target);
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, 'update-ci'), `${here} ${target} process-missing ${since} 0 1\n`);
    s.answer([CHECK_GREEN]);
    s.tick();
    s.tick();
    assert.deepEqual(alerts(s), [
      `--silent alert update-waiting --from ${here} --to ${short} --status unknown --gate process`,
    ]);
    assert.match(s.log(), new RegExp(`no update for 24 h; ${short} waits for the process check \\(missing\\)`));
    assert.equal(s.ciState()[2], 'process-missing');
  });

  test('the 24 h alert on the process check sends only statuses the alert command knows', (t) => {
    const s = setup(t, { ciStatus: '#!/usr/bin/env bash\ncat "$FAKE_DIR/ci-words"\n' });
    const here = s.short(s.head());
    const target = s.push();
    const short = s.short(target);
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    for (const [word, told] of [
      ['pending', 'pending'],
      ['missing', 'unknown'],
      ['unknown', 'unknown'],
    ]) {
      rmSync(join(s.dir, 'pnpm-calls'), { force: true });
      rmSync(join(s.state, 'update.log'), { force: true });
      writeFileSync(join(s.state, 'update-ci'), `${here} ${target} process-${word} ${since} 0 1\n`);
      writeFileSync(join(s.dir, 'ci-words'), `success ${word}\n`);
      s.tick();
      s.tick();
      assert.deepEqual(
        alerts(s),
        [`--silent alert update-waiting --from ${here} --to ${short} --status ${told} --gate process`],
        word,
      );
      assert.doesNotMatch(s.log(), /could not tell/, word);
      assert.equal(s.ciState()[2], `process-${word}`, word);
    }
  });

  test('a wait that moves from CI to a process check that will not pass: told once more', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const target = s.push();
    const short = s.short(target);
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    // Told 24 h ago that CI was pending; now CI is green and no process run judged the commit.
    writeFileSync(join(s.state, 'update-ci'), `${here} ${target} pending ${since} 1 1\n`);
    s.answer([CHECK_GREEN]);
    s.tick();
    s.tick();
    assert.deepEqual(alerts(s), [
      `--silent alert update-waiting --from ${here} --to ${short} --status unknown --gate process`,
    ]);
    assert.equal(Number(s.ciState()[3]), since);
  });

  test('a wait that moves from CI to a process run still going: not told again', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const target = s.push();
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, 'update-ci'), `${here} ${target} pending ${since} 1 1\n`);
    s.answer([CHECK_GREEN, PROCESS_RUNNING]);
    s.tick();
    s.tick();
    assert.deepEqual(alerts(s), []);
    assert.equal(s.ciState()[2], 'process-pending');
  });

  test('GitHub blips between the CI wait and the process wait: still told once more, only once', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const target = s.push();
    const short = s.short(target);
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, 'update-ci'), `${here} ${target} unknown ${since} 1 1\n`);
    // Four rounds: an unreadable answer (CI unknown), then CI green with no process run.
    for (let round = 0; round < 4; round++) {
      writeFileSync(join(s.dir, 'body'), 'not json');
      s.tick();
      s.answer([CHECK_GREEN]);
      s.tick();
    }
    assert.deepEqual(alerts(s), [
      `--silent alert update-waiting --from ${here} --to ${short} --status unknown --gate process`,
    ]);
  });

  test('a process run still going, then a newer push with none: told once more', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const first = s.push();
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, 'update-ci'), `${here} ${first} pending ${since} 1 1\n`);
    s.answer([CHECK_GREEN, PROCESS_RUNNING]);
    s.tick();
    const short = s.short(s.push());
    s.answer([CHECK_GREEN]);
    for (let i = 0; i < 4; i++) s.tick();
    assert.deepEqual(alerts(s), [
      `--silent alert update-waiting --from ${here} --to ${short} --status unknown --gate process`,
    ]);
  });

  test('24 hours without an update while CI runs: told once, with status pending and no gate', (t) => {
    const s = setup(t);
    const here = s.short(s.head());
    const target = s.push();
    const short = s.short(target);
    const since = Math.floor(Date.now() / 1000) - 86400 - 60;
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, 'update-ci'), `${here} ${target} pending ${since} 0 1\n`);
    s.answer([run('check', 'in_progress')]);
    s.tick();
    s.tick();
    assert.deepEqual(alerts(s), [`--silent alert update-waiting --from ${here} --to ${short} --status pending`]);
  });

  test('after a reported failure, the wait for a newer push starts its own 24 h clock', (t) => {
    for (const failure of ['process-failure', 'failure']) {
      const s = setup(t);
      const here = s.short(s.head());
      const failed = s.push();
      // The failure was reported more than 24 h ago.
      const since = Math.floor(Date.now() / 1000) - 86400 - 60;
      mkdirSync(s.state, { recursive: true });
      writeFileSync(join(s.state, 'update-ci'), `${here} ${failed} ${failure} ${since} 1 1\n`);
      writeFileSync(join(s.state, 'update-failed'), `${failed}\n`);
      s.push();
      s.answer([CHECK_GREEN, PROCESS_RUNNING]);
      s.tick();
      assert.deepEqual(alerts(s), [], failure);
      assert.notEqual(Number(s.ciState()[3]), since, failure);
    }
  });

  test('a CI failure comes first: step ci, whatever the process run says', (t) => {
    const s = setup(t);
    s.push();
    s.answer([CHECK_RED, PROCESS_RED]);
    s.tick();
    assert.match(alerts(s)[0], / --step ci$/);
    assert.match(s.log(), /CI failed on /);
    assert.equal(s.ciState()[2], 'failure');
  });

  test('a repo without the process workflow: the process word is not read', (t) => {
    const s = setup(t, { workflow: false });
    const target = s.push();
    s.answer([CHECK_GREEN]);
    s.tick();
    assert.equal(s.head(), target);
  });

  test('a push that deletes the workflow waits like a commit with no process run', (t) => {
    const s = setup(t);
    const target = s.push({ deleteWorkflow: true });
    s.answer([CHECK_GREEN]);
    s.tick();
    assert.notEqual(s.head(), target);
    assert.match(s.log(), /waiting: the process check is missing$/m);
  });

  test('a push that adds the workflow is gated by its first run', (t) => {
    const s = setup(t, { workflow: false });
    const target = s.push({ addWorkflow: true });
    s.answer([CHECK_GREEN, PROCESS_RED]);
    s.tick();
    assert.notEqual(s.head(), target);
    assert.match(alerts(s)[0], / --step process$/);
  });

  test('after a red process run, a newer push with a green one updates', (t) => {
    const s = setup(t);
    s.push();
    s.answer([CHECK_GREEN, PROCESS_RED]);
    s.tick();
    const fix = s.push();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    s.tick();
    assert.equal(s.head(), fix);
    assert.equal(s.failed(), null);
  });

  test('one word, or anything but two verdicts, from ci-status.sh is never green', (t) => {
    // An older ci-status.sh answers one word to the new call: the server waits, never updates.
    const s = setup(t, { ciStatus: '#!/usr/bin/env bash\ncat "$FAKE_DIR/ci-words"\n' });
    const target = s.push();
    for (const words of ['success', 'success success extra', 'success  success', 'success skipped', '']) {
      writeFileSync(join(s.dir, 'ci-words'), `${words}\n`);
      rmSync(join(s.state, 'update-ci'), { force: true });
      s.tick();
      assert.notEqual(s.head(), target, words);
      assert.equal(s.ciState()[2], 'unknown', words);
    }
    writeFileSync(join(s.dir, 'ci-words'), 'success success\n');
    s.tick();
    assert.equal(s.head(), target);
  });

  test('a repo without the process workflow asks for one word: an older ci-status.sh still works', (t) => {
    // An older script reads its first argument as the sha: `--process` there answers unknown.
    const older = '#!/usr/bin/env bash\n[[ "$1" =~ ^[0-9a-f]{40}$ ]] && echo success || echo unknown\n';
    const s = setup(t, { workflow: false, ciStatus: older });
    const target = s.push();
    s.tick();
    assert.equal(s.head(), target);
  });

  test('a repo without the process workflow: anything but one verdict word is never green', (t) => {
    const s = setup(t, { workflow: false, ciStatus: '#!/usr/bin/env bash\ncat "$FAKE_DIR/ci-words"\n' });
    const target = s.push();
    for (const words of ['success success', 'success ', 'successful', '']) {
      writeFileSync(join(s.dir, 'ci-words'), `${words}\n`);
      rmSync(join(s.state, 'update-ci'), { force: true });
      s.tick();
      assert.notEqual(s.head(), target, words);
      assert.equal(s.ciState()[2], 'unknown', words);
    }
    writeFileSync(join(s.dir, 'ci-words'), 'success\n');
    s.tick();
    assert.equal(s.head(), target);
  });

  test('MYAPP_UPDATE_REQUIRE_CI=0 turns both gates off, without asking GitHub', (t) => {
    const s = setup(t);
    const target = s.push();
    s.answer([CHECK_RED, PROCESS_RED]);
    s.tick(['--auto'], { MYAPP_UPDATE_REQUIRE_CI: '0' });
    assert.equal(s.head(), target);
    assert.equal(s.curlCalls(), 0);
  });
});

describe('ops/update-server.sh by hand: warns and updates anyway', () => {
  test('a red process run: a warning, then the update', (t) => {
    const s = setup(t);
    const target = s.push();
    s.answer([CHECK_GREEN, PROCESS_RED]);
    const { out } = s.tick([]);
    assert.match(out, /CI passed on /);
    assert.match(
      out,
      new RegExp(`Warning: the process check on ${s.short(target)} is failure \\(not passed\\); updating anyway, by hand\\.`),
    );
    assert.equal(s.head(), target);
  });

  test('a green process run, or none in a repo without the workflow: no process warning', (t) => {
    const s = setup(t);
    s.push();
    s.answer([CHECK_GREEN, PROCESS_GREEN]);
    assert.doesNotMatch(s.tick([]).out, /process check/);
    const bare = setup(t, { workflow: false });
    bare.push();
    bare.answer([CHECK_GREEN]);
    assert.doesNotMatch(bare.tick([]).out, /process check/);
  });
});
