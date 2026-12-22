// Tests for the user-settings sandbox wiring in docs/sandbox.md ("Every session"): the owner's two
// documented lines (sed extracts the fenced script from the doc, node runs it) on synthetic settings
// files in a temp folder, and docs/new-project.md's write-protect line the same way. SETTINGS and
// HOME point into the temp folder, so ~/.claude is never touched.
//   node --test tools/user-settings-wire.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CACHE_DIRS, sessionEnv } from './narrow-cache.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOC = readFileSync(join(REPO, 'docs/sandbox.md'), 'utf8');
const BLOCK = JSON.parse(readFileSync(join(REPO, 'docs/user-settings-sandbox.json'), 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'wire-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

// The documented command lines, taken from the doc itself so the test runs what the owner pastes.
const line = (verb) => {
  const l = DOC.split('\n').find((x) => x.startsWith('sed ') && x.includes(`| node - ${verb}`));
  assert.ok(l, `docs/sandbox.md has the ${verb} line`);
  return l.replace(/\s+#.*$/, '');
};
const LINES = { merge: line('merge'), undo: line('undo') };

// A fake blueprint folder: the real doc and block, with or without a private/ and a tools/ folder.
let n = 0;
function setup(settingsText, { withPrivate = true, withTools = false } = {}) {
  const bp = join(scratch, `bp${++n}`);
  mkdirSync(join(bp, 'docs'), { recursive: true });
  copyFileSync(join(REPO, 'docs/sandbox.md'), join(bp, 'docs/sandbox.md'));
  copyFileSync(join(REPO, 'docs/user-settings-sandbox.json'), join(bp, 'docs/user-settings-sandbox.json'));
  if (withPrivate) mkdirSync(join(bp, 'private'));
  if (withTools) mkdirSync(join(bp, 'tools'));
  const home = join(bp, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const f = join(home, '.claude/settings.json');
  writeFileSync(f, settingsText);
  const run = (verb) => {
    const r = spawnSync('sh', ['-c', LINES[verb]], { cwd: bp, encoding: 'utf8', env: { ...process.env, HOME: home, SETTINGS: f } });
    return { code: r.status, out: (r.stdout + r.stderr).trim() };
  };
  return { bp, home, f, bak: `${f}.before-sandbox`, run, read: () => readFileSync(f, 'utf8'), json: () => JSON.parse(readFileSync(f, 'utf8')) };
}

// Escaped unicode, nested objects and arrays the block does not name: all must survive as values.
const REAL_LIKE = '{\n  "model": "opus",\n  "autoMode": { "environment": ["a \\u2014 b", "c"] },\n'
  + '  "statusLine": { "type": "command", "command": "node x.mjs" },\n  "cleanupPeriodDays": 365\n}\n';
const OVERLAP = '{\n  "permissions": { "allow": ["Bash(ls:*)"], "deny": ["Bash(rm:*)", "Read(~/.ssh/**)"] },\n'
  + '  "sandbox": { "excludedCommands": ["docker"], "network": { "allowedDomains": ["example.org", "github.com"] } }\n}\n';

describe('merge', () => {
  it('adds the block and the private folder, keeps a byte-exact backup and every other key', () => {
    const s = setup(REAL_LIKE);
    const r = s.run('merge');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^merged; backup /);
    assert.equal(readFileSync(s.bak, 'utf8'), REAL_LIKE);
    const got = s.json(), was = JSON.parse(REAL_LIKE);
    for (const k of Object.keys(was)) assert.deepEqual(got[k], was[k], k);
    assert.equal(got.sandbox.enabled, true);
    assert.equal(got.sandbox.failIfUnavailable, true);
    assert.equal(got.sandbox.allowUnsandboxedCommands, false);
    assert.deepEqual(got.sandbox.filesystem.denyRead, BLOCK.sandbox.filesystem.denyRead);
    assert.deepEqual(got.permissions.deny, BLOCK.permissions.deny);
    assert.deepEqual(got.sandbox.filesystem.allowWrite, [...BLOCK.sandbox.filesystem.allowWrite, realpathSync(join(s.bp, 'private'))]);
    assert.equal('additionalDirectories' in got.permissions, false);
    // The env's /home/<user> becomes the home folder; each ~/ write root exists, owner-only (W86).
    assert.deepEqual(got.env, sessionEnv(s.home));
    for (const d of CACHE_DIRS) {
      const st = lstatSync(s.home + d.slice(1));
      assert.ok(st.isDirectory() && !st.isSymbolicLink(), d);
      assert.equal(st.mode & 0o777, 0o700, d);
    }
  });

  it('refuses a write root planted as a link or a file, writing nothing', () => {
    for (const plant of ['link', 'file']) {
      const s = setup(REAL_LIKE);
      const target = join(s.bp, 'target'), root = join(s.home, '.cache/claude-session');
      mkdirSync(target);
      mkdirSync(join(s.home, '.cache'));
      if (plant === 'link') symlinkSync(target, root); else writeFileSync(root, 'x');
      const r = s.run('merge');
      assert.equal(r.code, 1);
      assert.equal(r.out, `refused: ${root} is ${plant === 'link' ? 'a link' : 'not a folder'}; nothing written`);
      assert.equal(s.read(), REAL_LIKE);
      assert.equal(existsSync(s.bak), false);
      assert.deepEqual(readdirSync(target), []);
    }
  });

  it('refuses an env key already holding another value, writing nothing', () => {
    const text = '{\n  "env": { "XDG_CACHE_HOME": "/elsewhere" }\n}\n';
    const s = setup(text);
    const r = s.run('merge');
    assert.equal(r.code, 1);
    assert.equal(r.out, 'refused: env XDG_CACHE_HOME is already "/elsewhere"; nothing written');
    assert.equal(s.read(), text);
    assert.equal(existsSync(s.bak), false);
  });

  it('is idempotent: a second merge writes nothing', () => {
    const s = setup(REAL_LIKE);
    s.run('merge');
    const before = s.read();
    const r = s.run('merge');
    assert.equal(r.code, 0);
    assert.equal(r.out, 'already merged: nothing written');
    assert.equal(s.read(), before);
  });

  it('joins arrays without duplicates, existing entries first', () => {
    const s = setup(OVERLAP);
    s.run('merge');
    const got = s.json();
    assert.deepEqual(got.permissions.deny, ['Bash(rm:*)', ...BLOCK.permissions.deny]);
    assert.deepEqual(got.sandbox.network.allowedDomains, ['example.org', 'github.com', 'registry.npmjs.org', '*.github.com',
      '*.githubusercontent.com']);
    assert.deepEqual(got.sandbox.excludedCommands, ['docker']);
    assert.deepEqual(got.permissions.allow, ['Bash(ls:*)']);
  });

  it('denies sessions the tools/ folder (shell writes and the Edit tool), and undo removes it', () => {
    const s = setup(REAL_LIKE, { withTools: true });
    s.run('merge');
    const t = realpathSync(join(s.bp, 'tools'));
    const got = s.json();
    assert.deepEqual(got.sandbox.filesystem.denyWrite, [t]);
    assert.deepEqual(got.permissions.deny, [...BLOCK.permissions.deny, `Edit(/${t}/**)`]);
    assert.equal(s.run('merge').out, 'already merged: nothing written');
    assert.equal(s.run('undo').out, 'restored the backup byte for byte');
    assert.equal(s.read(), REAL_LIKE);
  });

  it('denies sessions run-log.sh (a file: no /**) and claude-vm/pc/ too (W158); undo removes them', () => {
    const s = setup(REAL_LIKE, { withTools: true });
    mkdirSync(join(s.bp, 'templates/ops/claude-vm/pc'), { recursive: true });
    writeFileSync(join(s.bp, 'templates/ops/run-log.sh'), '');
    s.run('merge');
    const [t, r, p] = ['tools', 'templates/ops/run-log.sh', 'templates/ops/claude-vm/pc'].map((x) => realpathSync(join(s.bp, x)));
    const got = s.json();
    assert.deepEqual(got.sandbox.filesystem.denyWrite, [t, r, p]);
    assert.deepEqual(got.permissions.deny, [...BLOCK.permissions.deny, `Edit(/${t}/**)`, `Edit(/${r})`, `Edit(/${p}/**)`]);
    assert.equal(s.run('merge').out, 'already merged: nothing written');
    assert.equal(s.run('undo').out, 'restored the backup byte for byte');
    assert.equal(s.read(), REAL_LIKE);
  });

  it('adds no tools/ deny when the folder has none', () => {
    const s = setup(REAL_LIKE);
    s.run('merge');
    assert.equal('denyWrite' in s.json().sandbox.filesystem, false);
  });

  // Every session gets these: a language's own hosts and env (Go's) belong in its project's
  // settings (docs/sandbox.md, "Per project"); the block holds only the write root Go's caches
  // use, ~/.cache/claude-go, so the merge creates it owner-only (W86).
  it('the block writes only the two session roots beyond the project', () => {
    assert.deepEqual(BLOCK.sandbox.filesystem.allowWrite, CACHE_DIRS);
  });

  it('adds no private/ write path when the folder has none', () => {
    const s = setup(REAL_LIKE, { withPrivate: false });
    s.run('merge');
    assert.deepEqual(s.json().sandbox.filesystem.allowWrite, BLOCK.sandbox.filesystem.allowWrite);
  });

  it('refuses while a backup from an earlier merge exists, writing nothing', () => {
    const s = setup(OVERLAP);
    writeFileSync(s.bak, '{}\n');
    const r = s.run('merge');
    assert.equal(r.code, 1);
    assert.match(r.out, /^refused: /);
    assert.equal(s.read(), OVERLAP);
    assert.equal(readFileSync(s.bak, 'utf8'), '{}\n');
  });

  it('stops on a settings file that is not JSON, writing nothing', () => {
    const s = setup('{ "model": ');
    assert.notEqual(s.run('merge').code, 0);
    assert.equal(s.read(), '{ "model": ');
    assert.equal(existsSync(s.bak), false);
  });
});

describe('settings merged before W86', () => {
  const OLD = '{\n  "sandbox": { "filesystem": { "allowWrite": ["~/.cache", "~/.npm", "$HOME/.local/share/pnpm/**", "~/.cache/claude-go"] } }\n}\n';
  it('merge refuses while the file still writes ~/.cache, ~/.npm or pnpm, writing nothing', () => {
    const s = setup(OLD);
    const r = s.run('merge');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^refused: .* still writes ~\/\.cache, ~\/\.npm, \$HOME\/\.local\/share\/pnpm\/\*\*: run node tools\/narrow-cache\.mjs .* first; nothing written$/);
    assert.equal(s.read(), OLD);
    assert.equal(existsSync(s.bak), false);
  });
  it('undo after the file changed keeps the old wide writes and says to narrow them', () => {
    const s = setup(OLD);
    writeFileSync(s.bak, OLD);
    const merged = JSON.parse(OLD);
    merged.model = 'opus';
    merged.sandbox.filesystem.allowWrite.push('~/.cache/claude-session');
    writeFileSync(s.f, JSON.stringify(merged));
    const r = s.run('undo');
    assert.match(r.out, /\nnote: .* still writes ~\/\.cache, ~\/\.npm, \$HOME\/\.local\/share\/pnpm\/\*\*: run node tools\/narrow-cache\.mjs/);
    assert.equal(s.run('merge').code, 1);
  });
});

describe('undo', () => {
  for (const [name, text] of [['plain settings', REAL_LIKE], ['settings overlapping the block', OVERLAP]]) {
    it(`restores ${name} byte for byte and removes the backup`, () => {
      const s = setup(text);
      s.run('merge');
      const r = s.run('undo');
      assert.equal(r.out, 'restored the backup byte for byte');
      assert.equal(s.read(), text);
      assert.equal(existsSync(s.bak), false);
    });
  }

  it('with no backup does nothing', () => {
    const s = setup(REAL_LIKE);
    assert.equal(s.run('undo').out, 'no backup: nothing to undo');
    assert.equal(s.read(), REAL_LIKE);
  });

  it('keeps an edit made after the merge and removes only the block', () => {
    const s = setup(OVERLAP);
    s.run('merge');
    const edited = s.json();
    edited.model = 'sonnet';
    edited.sandbox.excludedCommands.push('podman');
    writeFileSync(s.f, `${JSON.stringify(edited, null, 2)}\n`);
    assert.equal(s.run('undo').out, 'removed the block; later edits kept');
    const want = JSON.parse(OVERLAP);
    want.model = 'sonnet';
    want.sandbox.excludedCommands.push('podman');
    assert.deepEqual(s.json(), want);
    assert.equal(existsSync(s.bak), false);
  });
});


// docs/new-project.md, Repos: the owner's line that write-protects a new repo's two commondir files
// and its submodule's .git file, taken from the doc with its placeholders filled in.
describe('new-project write-protect line', () => {
  const NP = readFileSync(join(REPO, 'docs/new-project.md'), 'utf8');
  const found = NP.split('\n').filter((x) => x.startsWith("node -e '") && x.includes('write-protected: '));
  const PATHS = ['.git/commondir', '.git/modules/private/commondir', 'private/.git', '.git/modules/private/config',
    '.git/modules/private/hooks'].map((x) => `~/code/grp/app/${x}`);
  const EDIT = (p) => `Edit(${p}${p.endsWith('/hooks') ? '/**' : ''})`;
  const protect = (settingsText) => {
    const home = join(scratch, `np${++n}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    const f = join(home, '.claude/settings.json');
    if (settingsText !== null) writeFileSync(f, settingsText);
    const run = () => {
      const cmd = found[0].replaceAll('<<GROUP>>', 'grp').replaceAll('<<APP>>', 'app');
      const r = spawnSync('sh', ['-c', cmd], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home } });
      return { code: r.status, out: (r.stdout + r.stderr).trim() };
    };
    return { f, bak: `${f}.before-app`, run, json: () => JSON.parse(readFileSync(f, 'utf8')) };
  };

  it('is in the doc once', () => assert.equal(found.length, 1));

  it('adds the five paths to denyWrite and as Edit(~/...) deny rules (hooks as hooks/**), with a backup', () => {
    const s = protect('{}\n');
    assert.deepEqual(s.run(), { code: 0, out: 'write-protected: 5 paths' });
    assert.deepEqual(s.json(), { sandbox: { filesystem: { denyWrite: PATHS } }, permissions: { deny: PATHS.map(EDIT) } });
    assert.equal(readFileSync(s.bak, 'utf8'), '{}\n');
  });

  it('keeps entries already there, doubles none, and keeps the first backup on a second run', () => {
    const was = JSON.parse(REAL_LIKE);
    was.sandbox = { enabled: true, filesystem: { denyWrite: ['~/.ssh', PATHS[0]] } };
    was.permissions = { deny: [`Edit(${PATHS[0]})`, 'Bash(rm:*)'] };
    const text = `${JSON.stringify(was, null, 2)}\n`;
    const s = protect(text);
    assert.equal(s.run().code, 0);
    assert.equal(s.run().code, 0);
    const got = s.json();
    assert.deepEqual(got.sandbox.filesystem.denyWrite, ['~/.ssh', ...PATHS]);
    assert.deepEqual(got.permissions.deny, [`Edit(${PATHS[0]})`, 'Bash(rm:*)', ...PATHS.slice(1).map(EDIT)]);
    for (const k of ['model', 'autoMode', 'statusLine', 'cleanupPeriodDays']) assert.deepEqual(got[k], was[k], k);
    assert.equal(got.sandbox.enabled, true);
    assert.equal(readFileSync(s.bak, 'utf8'), text);
  });

  it('stops on a settings file that is not JSON or is missing, writing nothing', () => {
    const s = protect('{ "model": ');
    assert.notEqual(s.run().code, 0);
    assert.equal(readFileSync(s.f, 'utf8'), '{ "model": ');
    assert.equal(existsSync(s.bak), false);
    const m = protect(null);
    assert.notEqual(m.run().code, 0);
    assert.equal(existsSync(m.f), false);
    assert.equal(existsSync(m.bak), false);
  });
});

// A Go project's own settings, as docs/sandbox.md ("Per project") gives them: nothing a session
// writes may run outside one later, so Go's caches are the sessions' own and no toolchain is fetched.
describe('a Go project\'s settings (docs/sandbox.md, "Per project")', () => {
  const goSettings = () => {
    const lines = DOC.split('\n');
    const at = lines.findIndex((l) => l.startsWith('- A Go project'));
    const open = lines.findIndex((l, i) => at >= 0 && i > at && l.trim() === '```json');
    const close = lines.findIndex((l, i) => open >= 0 && i > open && l.trim() === '```');
    assert.ok(at >= 0 && open > at && close > open, 'the Go bullet has one JSON block');
    return JSON.parse(lines.slice(open + 1, close).join('\n'));
  };

  it('sets GOTOOLCHAIN=local: a session builds with the owner\'s Go', () => {
    assert.equal(goSettings().env.GOTOOLCHAIN, 'local');
  });

  it('puts the module and build caches in absolute folders of their own under ~/.cache', () => {
    const { GOMODCACHE, GOCACHE } = goSettings().env;
    for (const dir of [GOMODCACHE, GOCACHE]) {
      assert.match(dir ?? '', /^\/[^~]*\/\.cache\/[^/]+\/[^/]+$/, String(dir));
      // Not Go's defaults, which the owner's own Go uses outside a session.
      assert.doesNotMatch(dir, /\/go\/|\/go-build$/, dir);
    }
    assert.notEqual(GOMODCACHE, GOCACHE);
  });

  it('adds only the module proxy and checksum database: no write, no excluded command', () => {
    const go = goSettings();
    assert.deepEqual(Object.keys(go).sort(), ['env', 'sandbox']);
    assert.deepEqual(Object.keys(go.sandbox), ['network']);
    assert.deepEqual(go.sandbox.network, { allowedDomains: ['proxy.golang.org', 'sum.golang.org'] });
  });
});
