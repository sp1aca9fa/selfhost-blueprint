import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CACHE_DIRS, narrowed, narrowFile, normalise, sessionEnv } from './narrow-cache.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'narrow-cache.mjs');
const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'narrow-cache-'));
const H = '/home/u';

test('the roots are the two session-only folders; the browsers stay off the list', () => {
  assert.deepEqual(CACHE_DIRS, ['~/.cache/claude-session', '~/.cache/claude-go']);
  assert.deepEqual(sessionEnv(H), {
    XDG_CACHE_HOME: '/home/u/.cache/claude-session/xdg',
    npm_config_cache: '/home/u/.cache/claude-session/npm',
    pnpm_config_cache_dir: '/home/u/.cache/claude-session/pnpm-cache',
    PLAYWRIGHT_BROWSERS_PATH: '/home/u/.cache/ms-playwright',
    COREPACK_HOME: '/home/u/.cache/node/corepack',
  });
});

test('normalise: expands ~, $HOME and ${HOME}, collapses //, drops a trailing / and /**', () => {
  for (const [e, want] of [['~', H], ['~/', H], ['~/.cache/**', `${H}/.cache`], ['${HOME}/.cache', `${H}/.cache`],
    ['$HOME/.cache/', `${H}/.cache`], ['//home/u/.cache', `${H}/.cache`], ['/home/u//.npm/**/', `${H}/.npm`],
    ['/', '/'], ['$HOMEX/a', '$HOMEX/a'], ['./x', './x'], ['~/.npm/../.cache', `${H}/.cache`],
    ['~/.cache/claude-session/..', `${H}/.cache`], ['~/./.npm', `${H}/.npm`]]) assert.equal(normalise(e, H), want, e);
});

test('narrowed: the wide entries and the first round\'s folders become the two roots, nothing of them kept', () => {
  assert.deepEqual(narrowed(['~/.cache', '~/.npm', '~/.local/share/pnpm'], H), CACHE_DIRS);
  for (const wide of ['~/.cache/**', '${HOME}/.cache', '$HOME/.cache/', '//home/u/.cache', '/home/u/.cache', '~/.npm/',
    '$HOME/.local/share/pnpm/**', '~/.npm/../.cache', '~/.cache/claude-session/..']) {
    assert.deepEqual(narrowed([wide], H), CACHE_DIRS, wide);
  }
  const first = ['~/.cache/pnpm', '~/.cache/typescript', '~/.cache/node-gyp', '~/.cache/fontconfig',
    '~/.cache/mesa_shader_cache', '~/.cache/claude-go', '~/.cache/gh', '~/.local/share/pnpm', '~/.npm'];
  assert.deepEqual(narrowed(first, H), CACHE_DIRS);
  // Order: the roots take the first replaced entry's place; others keep theirs.
  assert.deepEqual(narrowed(['/srv/x', '~/.npm', '~/work', '~/.cache'], H), ['/srv/x', ...CACHE_DIRS, '~/work']);
  // A root written another way becomes the plain form; a folder inside a root stays.
  assert.deepEqual(narrowed(['~/.cache/claude-session/**', '~/.cache/claude-go/mod'], H),
    ['~/.cache/claude-session', '~/.cache/claude-go/mod']);
});

test('narrowed: nothing to change when only the roots, their insides and unrelated entries are there', () => {
  assert.equal(narrowed(undefined, H), null);
  assert.equal(narrowed([], H), null);
  assert.equal(narrowed([...CACHE_DIRS], H), null);
  assert.equal(narrowed(['~/.cache/claude-go/*', '~/work', '.', '/srv/data/**'], H), null);
});

test('narrowed: refuses the home folder, an ancestor of ~/.cache, a glob reaching it, another folder in it', () => {
  for (const e of ['~', '~/', '/home/u', '/home/u/', '${HOME}', '/home', '/', '//', '~/.local', '~/.local/share']) {
    assert.throws(() => narrowed([e], H), /ancestor of ~\/\.cache/, e);
  }
  for (const e of ['~/*', '~/.c*', '/home/*/.cache', '~/.cache/*', '~/.cache/[a-z]*', '/*', '~/.cache/{a,b}']) {
    assert.throws(() => narrowed(['~/.npm', e], H), /a glob reaching ~\/\.cache/, e);
  }
  for (const e of ['~/.cache/ms-playwright', '~/.cache/puppeteer/**', '~/.cache/go-build', '$HOME/.cache/node/corepack',
    '~/.cache/claude-session-x', '~/.local/share/pnpm/store', '~/.npm/_npx']) {
    assert.throws(() => narrowed([e], H), /a folder under ~\/\.cache, ~\/\.npm or ~\/\.local\/share\/pnpm other than/, e);
  }
  assert.throws(() => narrowed(['~/.npm/*'], H), /a glob reaching/);
  for (const e of ['../../../.cache', './../../.npm', 'a/../../x', '~other/.cache']) {
    assert.throws(() => narrowed([e], H), /a relative path that climbs out/, e);
  }
  for (const e of ['$XDG_CACHE_HOME', '${XDG_CACHE_HOME}/x', '/srv/$USER']) {
    assert.throws(() => narrowed([e], H), /a variable other than HOME/, e);
  }
});

const SETTINGS = { permissions: { deny: ['Read(~/.ssh/**)'] }, env: { FOO: '1' },
  sandbox: { filesystem: { allowWrite: ['~/.cache', '~/.npm', '~/.local/share/pnpm'], denyWrite: ['~/.cache/oh-my-zsh'] } } };
const place = (dir, s = SETTINGS) => {
  const file = path.join(dir, 'settings.json'), text = `${JSON.stringify(s, null, 2)}\n`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return { file, text };
};
// The user settings: <home>/.claude/settings.json, the only file that gets the env.
const placeUser = (home, s = SETTINGS) => place(path.join(home, '.claude'), s);

test('narrowFile: narrows, adds the env, keeps a backup, creates the roots owner-only; a second run changes nothing', () => {
  const dir = tmp(), home = path.join(dir, 'home');
  const { file, text } = placeUser(home);
  assert.match(narrowFile(file, { dryRun: true, home }), /^would narrow: .* -> ~\/\.cache\/claude-session, ~\/\.cache\/claude-go; env XDG_CACHE_HOME/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.existsSync(path.join(home, '.cache')), false);
  assert.equal(narrowFile(file, { home }), 'narrowed');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.sandbox.filesystem.allowWrite, CACHE_DIRS);
  assert.deepEqual(after.env, { FOO: '1', ...sessionEnv(home) });
  assert.deepEqual(after.sandbox.filesystem.denyWrite, ['~/.cache/oh-my-zsh']);
  assert.deepEqual(after.permissions, SETTINGS.permissions);
  assert.equal(fs.readFileSync(`${file}.before-W86`, 'utf8'), text);
  for (const d of CACHE_DIRS) {
    const st = fs.lstatSync(d.replace(/^~/, home));
    assert.ok(st.isDirectory(), d);
    assert.equal(st.mode & 0o777, 0o700, d);
  }
  assert.equal(narrowFile(file, { home }), 'nothing to change');
  fs.writeFileSync(file, text);
  assert.match(narrowFile(file, { home }), /^REFUSED settings\.json\.before-W86 already there/);
  fs.writeFileSync(file, '{ "a": 1, }');
  assert.equal(narrowFile(file, { home }), 'REFUSED not JSON');
  assert.equal(narrowFile(path.join(dir, 'none.json'), { home }), 'REFUSED no such file');
});

test('narrowFile: permissions.additionalDirectories holding a cache folder is refused, untouched', () => {
  const dir = tmp(), home = path.join(dir, 'home');
  const { file, text } = placeUser(home, { permissions: { additionalDirectories: ['~/work', '~/.cache'] }, sandbox: { filesystem: { allowWrite: ['~/.npm'] } } });
  assert.match(narrowFile(file, { home }), /^REFUSED permissions\.additionalDirectories holds ~\/work, ~\/\.cache/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  const two = placeUser(path.join(dir, 'h2'), { permissions: { additionalDirectories: ['$HOME'] } });
  assert.match(narrowFile(two.file, { home: path.join(dir, 'h2') }), /^REFUSED \$HOME: the home folder/);
});

test('the template gives each project its own pnpm store, git-ignored', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.match(fs.readFileSync(path.join(root, 'templates/.npmrc'), 'utf8'), /^store-dir=\.pnpm-store$/m);
  assert.match(fs.readFileSync(path.join(root, 'templates/.gitignore'), 'utf8'), /^\.pnpm-store\/$/m);
  assert.equal('pnpm_config_store_dir' in sessionEnv(H), false);
});

test('narrowFile: a project file gets the allowWrite change alone, never the env (no account name in a repo)', () => {
  const dir = tmp(), home = path.join(dir, 'home');
  const { file } = place(path.join(dir, 'proj', '.claude'));
  assert.match(narrowFile(file, { dryRun: true, home }), /; env: user settings only$/);
  assert.equal(narrowFile(file, { home }), 'narrowed');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.sandbox.filesystem.allowWrite, CACHE_DIRS);
  assert.deepEqual(after.env, SETTINGS.env);
  // A different env value in a project file is not the tool's business there.
  const other = place(path.join(dir, 'p2', '.claude'), { env: { XDG_CACHE_HOME: '/elsewhere' }, sandbox: { filesystem: { allowWrite: ['~/.cache'] } } });
  assert.equal(narrowFile(other.file, { home }), 'narrowed');
});

test('narrowFile: a refusal leaves the file untouched, writes no backup and creates no folder', () => {
  const cases = [
    [{ sandbox: { filesystem: { allowWrite: ['~/.npm', '~'] } } }, /^REFUSED ~: the home folder or an ancestor/],
    [{ sandbox: { filesystem: { allowWrite: ['~/.cache/**', '~/.cache/ms-playwright'] } } }, /^REFUSED ~\/\.cache\/ms-playwright: a folder under/],
    [{ env: { XDG_CACHE_HOME: '/elsewhere' }, sandbox: { filesystem: { allowWrite: ['~/.cache'] } } }, /^REFUSED env XDG_CACHE_HOME is "\/elsewhere", not /],
    [{ env: ['x'], sandbox: { filesystem: { allowWrite: ['~/.cache'] } } }, /^REFUSED env is not an object/],
  ];
  for (const [s, want] of cases) {
    const dir = tmp(), home = path.join(dir, 'home');
    const { file, text } = placeUser(home, s);
    assert.match(narrowFile(file, { home }), want);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.existsSync(`${file}.before-W86`), false);
    assert.equal(fs.existsSync(path.join(home, '.cache')), false);
  }
});

test('narrowFile: an env value already equal is kept, not refused', () => {
  const dir = tmp(), home = path.join(dir, 'home');
  const { file } = placeUser(home, { env: { npm_config_cache: `${home}/.cache/claude-session/npm` }, sandbox: { filesystem: { allowWrite: ['~/.npm'] } } });
  assert.equal(narrowFile(file, { home }), 'narrowed');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).env, sessionEnv(home));
});

test('narrowFile: refuses a root planted as a link or a file, writing nothing', () => {
  for (const plant of ['link', 'file']) {
    const dir = tmp(), home = path.join(dir, 'home'), target = path.join(dir, 'target');
    fs.mkdirSync(path.join(home, '.cache'), { recursive: true });
    fs.mkdirSync(target);
    const root = path.join(home, '.cache/claude-session');
    if (plant === 'link') fs.symlinkSync(target, root); else fs.writeFileSync(root, 'x');
    const { file, text } = place(dir);
    assert.equal(narrowFile(file, { home }), `REFUSED ${root} is ${plant === 'link' ? 'a link' : 'not a folder'}`);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.existsSync(`${file}.before-W86`), false);
    assert.notEqual(fs.statSync(target).mode & 0o777, 0o700, 'the link target was not chmodded');
    assert.deepEqual(fs.readdirSync(target), []);
  }
});

test('narrowFile: a file git tracks says to commit it; an untracked one does not', () => {
  const repo = tmp(), home = path.join(repo, 'home');
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: repo, stdio: 'ignore' }).status, 0, a.join(' '));
  git('init', '-q');
  fs.mkdirSync(path.join(repo, '.claude'));
  const { file } = place(path.join(repo, '.claude'));
  git('add', '.claude/settings.json');
  const loose = path.join(repo, '.claude/settings.local.json');
  fs.writeFileSync(loose, fs.readFileSync(file));
  assert.match(narrowFile(file, { dryRun: true, home }), /; tracked: commit it in that repo$/);
  assert.equal(narrowFile(file, { home }), 'narrowed; tracked: commit it in that repo');
  assert.equal(narrowFile(loose, { home }), 'narrowed');
  const outside = tmp();
  assert.equal(narrowFile(place(outside).file, { home }), 'narrowed');
  // A linked worktree's copy: remove the worktree or commit on the main branch, never on its branch.
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  const wt = path.join(tmp(), 'wt');
  git('worktree', 'add', '-q', wt);
  const wf = path.join(wt, '.claude/settings.json');
  assert.equal(narrowFile(wf, { home }), 'narrowed; a worktree: remove it, or commit on the main branch');
});

test('cli: exit 0, 1 on a refusal, 2 on usage', () => {
  const dir = tmp(), ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, '{}\n');
  const run = (...a) => spawnSync(process.execPath, [tool, ...a], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
  assert.equal(run('--dry-run', ok).status, 0);
  assert.equal(run(ok, path.join(dir, 'missing.json')).status, 1);
  const wide = path.join(dir, 'wide.json');
  fs.writeFileSync(wide, '{"sandbox":{"filesystem":{"allowWrite":["~/"]}}}\n');
  const r = run(wide);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /wide\.json: REFUSED ~\/: the home folder/);
  assert.equal(run().status, 2);
  assert.equal(run('--x', ok).status, 2);
});

// The template and the user-settings block: every ~/ write is a session root. Only the user block
// carries the env (/home/<user> filled in by the merge); the committed project template has none.
test('the template settings and the user-settings doc write only the roots; only the user block carries the env', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const f of ['templates/.claude/settings.json', 'docs/user-settings-sandbox.json']) {
    const s = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
    const list = s.sandbox.filesystem.allowWrite;
    assert.deepEqual(list.filter((e) => e.startsWith('~') || e.startsWith('/') || e.startsWith('$')), CACHE_DIRS, f);
    assert.equal(narrowed(list, '/home/<user>'), null, f);
    if (f.startsWith('docs/')) assert.deepEqual(s.env, sessionEnv('/home/<user>'), f);
    else assert.equal(s.env, undefined, f);
  }
});
