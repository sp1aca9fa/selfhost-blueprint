// Tests for templates/ops/cloud/{stub.sh,setup.sh,cloud-claude.md} (A79 plan 1.5): a Claude cloud session gets the
// blueprint's agents, commands and rules, and a setup that failed is the first thing it says. A local repo stands in
// for GitHub's.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const ROOT = join(OPS, '../..');
const CLOUD = join(OPS, 'cloud');
const MARK = '<!-- selfhost-blueprint cloud setup -->';
let T, H, D, SRC, BIN;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const status = () => read(join(H, '.claude/cloud-setup-status')).trimEnd().split('\n');
const env = () => ({ PATH: `${BIN}:${process.env.PATH}`, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(T, 'gitconfig'), CLOUD_HOME: H, CLOUD_DIR: D });
const sh = (f, ...a) => { const p = spawnSync('bash', [f, ...a], { encoding: 'utf8', env: env(), timeout: 60000 }); return { code: p.status, out: p.stdout + p.stderr }; };
const git = (...a) => { const p = spawnSync('git', ['-C', SRC, '-c', 'user.name=x', '-c', 'user.email=x@example.com', ...a], { encoding: 'utf8', env: env() }); assert.equal(p.status, 0, p.stderr); return p.stdout.trim(); };
const github = (url) => fs.writeFileSync(join(T, 'gitconfig'), `[url "${url}"]\n\tinsteadOf = https://github.com/sp1aca9fa/selfhost-blueprint\n`);
const mds = (d) => fs.readdirSync(join(ROOT, 'claude', d)).filter((f) => f.endsWith('.md')).length;

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'cloud-setup-'));
  H = join(T, 'root'); D = join(T, 'opt/selfhost-blueprint'); SRC = join(T, 'src'); BIN = join(T, 'bin');
  for (const d of [H, SRC, BIN, join(T, 'opt')]) fs.mkdirSync(d);
  for (const d of ['claude/agents', 'claude/commands', 'templates/ops/cloud']) fs.cpSync(join(ROOT, d), join(SRC, d), { recursive: true });
  github(`file://${SRC}`);
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'one');
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

test('the pasted script: agents, commands and rules in place, OK and the commit on the first two lines; twice in a row', () => {
  for (let i = 0; i < 2; i++) {
    const a = sh(join(CLOUD, 'stub.sh'));
    assert.equal(a.code, 0, a.out);
    const s = status();
    assert.equal(s[0], 'cloud setup: OK');
    assert.equal(s[1], `blueprint: ${git('log', '-1', '--format=%H of %cs')}`);
    assert.equal(s[2], `installed: agents ${mds('agents')}, commands ${mds('commands')}, CLAUDE.md`);
    assert.match(s[3], /^installed at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(s.length, 4);
  }
  // build.md finds the tools beside its commands through the link
  assert.equal(fs.realpathSync(join(H, '.claude/commands')), fs.realpathSync(join(D, 'claude/commands')));
  assert.equal(read(join(H, '.claude/agents/builder.md')), read(join(ROOT, 'claude/agents/builder.md')));
  assert.equal(read(join(H, '.claude/CLAUDE.md')), read(join(CLOUD, 'cloud-claude.md')));
  // a newer main arrives with the next machine
  fs.appendFileSync(join(SRC, 'claude/agents/builder.md'), 'new\n'); git('commit', '-qam', 'two');
  sh(join(CLOUD, 'stub.sh'));
  assert.match(read(join(H, '.claude/agents/builder.md')), /new\n$/);
  assert.equal(status()[1], `blueprint: ${git('log', '-1', '--format=%H of %cs')}`);
});

test('the pasted script: no copy from GitHub, or a setup.sh that does not run: FAILED in the status and in the rules, exit 0', () => {
  const check = (re) => {
    const a = sh(join(CLOUD, 'stub.sh'));
    assert.equal(a.code, 0, a.out);
    assert.match(status()[0], re);
    const c = read(join(H, '.claude/CLAUDE.md'));
    assert.ok(c.startsWith(MARK));
    assert.match(c, /Say so first\. Push nothing\. Way out: raise the number in the first line of the setup script/);
  };
  fs.writeFileSync(join(SRC, 'templates/ops/cloud/setup.sh'), 'exit 3\n'); git('commit', '-qam', 'broken');
  check(/^cloud setup: FAILED: the blueprint's setup\.sh did not run$/);
  github(`file://${T}/none`);
  fs.writeFileSync(join(BIN, 'git'), `#!/bin/bash\necho x >>${T}/tries\nexit 128\n`, { mode: 0o755 });
  check(/^cloud setup: FAILED: no copy of the blueprint from GitHub$/);
  assert.equal(read(join(T, 'tries')), 'x\nx\nx\n');
  // the next good run replaces both
  fs.rmSync(join(BIN, 'git')); github(`file://${SRC}`); git('revert', '--no-edit', 'HEAD');
  sh(join(CLOUD, 'stub.sh'));
  assert.equal(status()[0], 'cloud setup: OK');
  assert.equal(read(join(H, '.claude/CLAUDE.md')), read(join(CLOUD, 'cloud-claude.md')));
});

test('setup.sh: what is already there and not ours is left alone and named FAILED, the other steps still run', () => {
  const run = () => { const a = sh(join(SRC, 'templates/ops/cloud/setup.sh'), H); assert.equal(a.code, 0, a.out); return status(); };
  fs.mkdirSync(join(H, '.claude'));
  fs.writeFileSync(join(H, '.claude/CLAUDE.md'), 'mine\n');
  let s = run();
  assert.equal(s[0], 'cloud setup: FAILED: CLAUDE.md: another one is already there');
  assert.equal(s[2], `installed: agents ${mds('agents')}, commands ${mds('commands')}`);
  assert.equal(read(join(H, '.claude/CLAUDE.md')), 'mine\n');
  fs.rmSync(join(H, '.claude'), { recursive: true });
  fs.mkdirSync(join(H, '.claude/agents'), { recursive: true });
  fs.writeFileSync(join(H, '.claude/agents/own.md'), 'own\n');
  s = run();
  assert.equal(s[0], 'cloud setup: FAILED: agents: a folder of that name is already there');
  assert.equal(s[2], `installed: agents 0, commands ${mds('commands')}, CLAUDE.md`);
  assert.deepEqual(fs.readdirSync(join(H, '.claude/agents')), ['own.md']);
  fs.rmSync(join(H, '.claude'), { recursive: true });
  fs.rmSync(join(SRC, '.git'), { recursive: true });
  assert.deepEqual(run().slice(0, 2), ['cloud setup: FAILED: blueprint: its commit cannot be read', 'blueprint: unknown']);
});

test('setup.sh killed half way: the status says NOT FINISHED, never the OK of before', () => {
  sh(join(SRC, 'templates/ops/cloud/setup.sh'), H);
  assert.equal(status()[0], 'cloud setup: OK');
  fs.writeFileSync(join(BIN, 'cp'), '#!/bin/bash\nkill -9 $PPID\n', { mode: 0o755 });
  assert.notEqual(sh(join(SRC, 'templates/ops/cloud/setup.sh'), H).code, 0);
  assert.deepEqual(status(), ['cloud setup: NOT FINISHED']);
});

test('the texts: each rule is there, the first line of the pasted script is the number, nothing private is named', () => {
  const c = read(join(CLOUD, 'cloud-claude.md')).replace(/\s+/g, ' '), s = read(join(CLOUD, 'stub.sh'));
  for (const re of [
    /begin your first reply with its first two lines/, /not `cloud setup: OK`: say "cloud setup failed", do no work and push nothing/,
    /raise the number in the first line of the environment's setup script/, /git ls-remote https:\/\/github\.com\/sp1aca9fa\/selfhost-blueprint refs\/heads\/main/,
    /Push only your own `claude\/<task>` branch/, /Never push `main`, another branch or a tag/, /Never open or merge a pull request/, /never write `Ship-Reviews:`/,
    /never change settings, rules, keys, webhooks or repos/, /never look for another way/, /public at once, and for good/, /Push only when the owner's ask names the push/,
    /private names .*`\.env` files, keys and real data/, /Never quote or retell the owner's prompt/, /full commit id, read back with `git ls-remote origin <branch>`/,
    /A tool of a connector other than GitHub's that reaches mail, files, a calendar, documents or chats is available here: say so, do no work, push nothing\./,
    /Say "unknown", never 0/, /Commit often/, /named in the report as not done/,
    /An idea goes in the report, in full\*\*, never in `docs\/backlog\.md` or another file/,
  ]) assert.match(c, re);
  assert.match(s, /^# setup version \d+\n/);
  assert.match(s, /\nexit 0\n$/);
  const all = ['stub.sh', 'setup.sh', 'cloud-claude.md', 'cloud-rehearse.sh'].map((f) => read(join(CLOUD, f))).join('\n');
  assert.doesNotMatch(all, /kanri|\/private\/|actions\.md|rupsxu|192\.168|@gmail/i);
});
