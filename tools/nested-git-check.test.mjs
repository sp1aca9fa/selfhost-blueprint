import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUDGET_MS, HEAD_OFF, INCOMPLETE, OFF, STATE_DIR, protectedPaths, reason, scan } from './nested-git-check.mjs';

// Every tree is a throwaway under $TMPDIR; HOME points there, so the real settings are never read.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'nested-git-test-')));
after(() => rmSync(scratch, { recursive: true, force: true }));
const SCRIPT = fileURLToPath(new URL('./nested-git-check.mjs', import.meta.url));

let n = 0;
let H;
const mk = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); if (text === undefined) mkdirSync(p, { recursive: true }); else writeFileSync(p, text); };
const repo = (p) => { mk(join(p, '.git')); mk(join(p, '.git', 'commondir'), '.\n'); };
const settings = (paths, extra = {}) => {
  const s = {
    permissions: { deny: paths.map((p) => `Edit(/${p})`), ...(extra.permissions || {}) },
    sandbox: { filesystem: { denyWrite: [...paths] } },
  };
  mk(join(H, '.claude', 'settings.json'), JSON.stringify(s));
  return s;
};
const run = (args, input = '{}') => spawnSync(process.execPath, [SCRIPT, ...args], {
  input, encoding: 'utf8', env: { ...process.env, HOME: H },
});
const require_settings = () => spawnSync('cat', [join(H, '.claude', 'settings.json')], { encoding: 'utf8' }).stdout;

beforeEach(() => { H = join(scratch, `h${++n}`); mkdirSync(H); });

describe('protectedPaths', () => {
  it('keeps only paths on both lists, ~ and // expanded, globs dropped', () => {
    const s = {
      permissions: { deny: ['Edit(~/a/.git/commondir)', 'Edit(//x/b)', 'Edit(~/code/**/.git)', 'Read(~/c)', 'Edit(~/only-edit)'] },
      sandbox: { filesystem: { denyWrite: ['~/a/.git/commondir', '/x/b/', '~/code/**/.git', '~/c', '~/only-write'] } },
    };
    const old = process.env.HOME; process.env.HOME = H;
    try {
      assert.deepEqual([...protectedPaths(JSON.stringify(s))].sort(), [join(H, 'a/.git/commondir'), '/x/b'].sort());
      const rel = { permissions: { deny: ['Edit(/y/z)'] }, sandbox: { filesystem: { denyWrite: ['/y/z', join(H, '.claude/y/z')] } } };
      assert.deepEqual([...protectedPaths(JSON.stringify(rel))], [join(H, '.claude/y/z')]);
    } finally { process.env.HOME = old; }
  });
  it('tolerates missing lists', () => assert.equal(protectedPaths('{}').size, 0));
});

describe('scan', () => {
  const setup = () => {
    const R = join(H, 'code', 'r');
    repo(R);
    return R;
  };
  const listed = (R, more = []) => settings([join(R, '.git', 'commondir'), ...more]);
  const flagged = () => scan(protectedPaths(require_settings()));

  it('a clean repo: nothing', () => { const R = setup(); listed(R); assert.deepEqual(flagged(), []); });

  it('an unlisted repo is not scanned', () => {
    const R = setup(); settings([]); mk(join(R, 'sub', '.git'), 'gitdir: /evil\n');
    assert.deepEqual(flagged(), []);
  });

  it('flags a planted .git file, folder and link, at any depth', () => {
    const R = setup(); listed(R);
    mk(join(R, 'a', '.git'), 'gitdir: /tmp/evil\n');
    mk(join(R, 'b', 'c', 'd', '.git'));
    mk(join(R, 'node_modules', 'x', '.git'));
    mkdirSync(join(R, 'l'), { recursive: true }); symlinkSync('/tmp', join(R, 'l', '.git'));
    assert.deepEqual(flagged(), ['a/.git', 'b/c/d/.git', 'l/.git', 'node_modules/x/.git'].map((p) => join(R, p)));
  });

  it('a nested protected repo is fine; its unlisted sibling is not', () => {
    const R = setup(); const P = join(R, 'private'); repo(P); repo(join(R, 'other'));
    listed(R, [join(P, '.git', 'commondir')]);
    assert.deepEqual(flagged(), [join(R, 'other', '.git')]);
  });

  it('a nested protected repo listed but with a .git file is flagged', () => {
    const R = setup(); const P = join(R, 'private'); mk(join(P, '.git'), 'gitdir: /evil\n');
    listed(R, [join(P, '.git', 'commondir')]);
    assert.deepEqual(flagged(), [join(P, '.git')]);
  });

  it('a protected submodule .git file is fine', () => {
    const R = setup(); const S = join(R, 'collectors', '.git'); mk(S, 'gitdir: ../.git/modules/collectors\n');
    mk(join(R, '.git', 'modules', 'collectors'));
    listed(R, [S, join(R, '.git', 'modules', 'collectors', 'commondir')]);
    assert.deepEqual(flagged(), []);
  });

  it('a linked worktree in git\'s shape is fine; each broken part is flagged', () => {
    const R = setup(); listed(R);
    const wt = (name, { back, common = '../..\n', cw, text } = {}) => {
      const f = join(R, '.claude', 'worktrees', name, '.git');
      const gd = join(R, '.git', 'worktrees', name);
      mk(f, text ?? `gitdir: ${gd}\n`);
      mk(join(gd, 'gitdir'), back ?? `${f}\n`);
      mk(join(gd, 'commondir'), common);
      if (cw !== undefined) mk(join(gd, 'config.worktree'), cw);
      return f;
    };
    wt('ok'); wt('ok-empty-cw', { cw: '' });
    const bad = [
      wt('cw', { cw: '[core]\n\tsshCommand = x\n' }),
      wt('common', { common: '/evil\n' }),
      wt('back', { back: '/elsewhere/.git\n' }),
      wt('rel', { text: 'gitdir: ../../.git/worktrees/rel\n' }),
      wt('far', { text: `gitdir: ${join(H, 'evil')}\n` }),
    ];
    assert.deepEqual(flagged(), bad.sort());
  });

  it('flags bare repos and a renamed .git folder, not a disabled one', () => {
    const R = setup(); listed(R);
    for (const d of ['b.git', join('s', '.git-off'), join('t', OFF)]) {
      mk(join(R, d, 'HEAD'), 'ref: refs/heads/main\n'); mk(join(R, d, 'objects')); mk(join(R, d, 'refs'));
    }
    mk(join(R, 't', OFF, HEAD_OFF), 'x'); rmSync(join(R, 't', OFF, 'HEAD'));
    assert.deepEqual(flagged(), [join(R, 'b.git'), join(R, 's', '.git-off')]);
  });
  it('a FIFO or oversized file in a worktree shape is flagged without stalling', () => {
    const R = setup(); listed(R);
    const gd = join(R, '.git', 'worktrees', 'n'); mk(gd);
    spawnSync('mkfifo', [join(gd, 'gitdir')]);
    mk(join(R, 'w', '.git'), `gitdir: ${gd}\n`);
    mk(join(R, 'big', '.git'), `gitdir: ${gd}\n` + ' '.repeat(5000));
    assert.deepEqual(flagged(), [join(R, 'big', '.git'), join(R, 'w', '.git')]);
  });
  it('an unreadable folder is flagged', { skip: process.getuid() === 0 }, () => {
    const R = setup(); listed(R); mk(join(R, 'x', 'y', '.git'));
    chmodSync(join(R, 'x'), 0o111);
    try { assert.deepEqual(flagged(), [`unreadable: ${join(R, 'x')}`]); } finally { chmodSync(join(R, 'x'), 0o755); }
  });
  it('a link to a folder outside the repos is flagged; inside or to a file is not', () => {
    const R = setup(); listed(R); mk(join(H, 'evil')); mk(join(R, 'in')); mk(join(H, 'f'), 'x');
    symlinkSync(join(H, 'evil'), join(R, 'out')); symlinkSync(join(R, 'in'), join(R, 'inl'));
    symlinkSync(join(H, 'f'), join(R, 'fl')); symlinkSync(join(H, 'none'), join(R, 'dang'));
    assert.deepEqual(flagged(), [join(R, 'out')]);
  });
  it('a worktree of a nested protected repo is fine', () => {
    const R = setup(); const P = join(R, 'private'); repo(P);
    listed(R, [join(P, '.git', 'commondir')]);
    const f = join(P, 'wt', 'n', '.git'); const gd = join(P, '.git', 'worktrees', 'n');
    mk(f, `gitdir: ${gd}\n`); mk(join(gd, 'gitdir'), `${f}\n`); mk(join(gd, 'commondir'), '../..\n');
    assert.deepEqual(flagged(), []);
  });
  it('a protected submodule file must lead to a protected git folder', () => {
    const R = setup(); const S = join(R, 'c', '.git'); const M = join(R, '.git', 'modules', 'c'); mk(M);
    mk(S, 'gitdir: ../.git/modules/c\n');
    listed(R, [S]);
    assert.deepEqual(flagged(), [S]);
    listed(R, [S, join(M, 'commondir')]);
    assert.deepEqual(flagged(), []);
  });
  it('flags HEAD with a commondir, and HEAD with linked objects and refs', () => {
    const R = setup(); listed(R);
    mk(join(R, 'x', 'HEAD'), 'ref: refs/heads/main\n'); mk(join(R, 'x', 'commondir'), '/evil\n');
    mk(join(R, 'y', 'HEAD'), 'ref: refs/heads/main\n'); mk(join(R, 'y', 'config'), '');
    mk(join(R, '.git', 'objects')); mk(join(R, '.git', 'refs'));
    symlinkSync(join(R, '.git', 'objects'), join(R, 'y', 'objects')); symlinkSync(join(R, '.git', 'refs'), join(R, 'y', 'refs'));
    mk(join(R, 'z', 'logs', 'HEAD'), '0000000000000000000000000000000000000000 1234 x <x> 1 +0000\tclone\n'); mk(join(R, 'z', 'logs', 'refs'));
    assert.deepEqual(flagged(), [join(R, 'x'), join(R, 'y')]);
  });
  it('the deadline is checked inside a big folder', () => {
    const R = setup(); listed(R);
    for (let i = 0; i < 1000; i++) mk(join(R, 'big', `f${i}`), '');
    let calls = 0; const realNow = Date.now;
    Date.now = () => (++calls > 2 ? realNow() + 1e9 : realNow());
    try { assert.deepEqual(scan(protectedPaths(require_settings()), realNow() + 1e6).at(-1), INCOMPLETE); } finally { Date.now = realNow; }
  });
  it('a past deadline returns the partial list and INCOMPLETE', () => {
    const R = setup(); listed(R);
    assert.deepEqual(scan(protectedPaths(require_settings()), Date.now() - 1), [INCOMPLETE]);
  });
});

describe('reason', () => {
  it('names up to 5 and the rest as a count', () => {
    const r = reason(['/1', '/2', '/3', '/4', '/5', '/6', '/7']);
    assert.match(r, /^nested-git-check \(W126\): 7 unprotected/);
    assert.match(r, /\/5 and 2 more\./);
    assert.ok(!r.includes('/6'));
  });
  it('a scan cut short alone is named a timeout, not counted as a find (W130)', () => {
    const r = reason([INCOMPLETE]);
    assert.match(r, /scan incomplete: the scan ran past its 7 s budget/);
    assert.match(r, /a timeout, not a find/);
    assert.ok(!/unprotected/.test(r));
  });
  it('finds before a timeout are counted without it (W130)', () => {
    const r = reason(['/1', INCOMPLETE]);
    assert.match(r, /: 1 unprotected git folder\(s\) or outward link\(s\) in a project repo: \/1\./);
    assert.match(r, /Also scan incomplete: .*a timeout, not a find/);
  });
  it('the budget stays under the 10 s hook timeout with room for start-up (W130)', () => {
    assert.ok(BUDGET_MS >= 5000 && BUDGET_MS <= 8000);
  });
});

describe('hook and modes', () => {
  const planted = () => {
    const R = join(H, 'code', 'r'); repo(R); settings([join(R, '.git', 'commondir')]);
    mk(join(R, 'x', '.git'), 'gitdir: /evil\n');
    return R;
  };

  it('refuses a stop naming the path', () => {
    const R = planted(); const r = run([]);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.ok(out.reason.includes(join(R, 'x', '.git')));
  });
  it('stop_hook_active: allows without a session id or when every path was refused before', () => {
    const R = planted();
    assert.equal(run([], '{"stop_hook_active":true}').stdout, '');
    assert.equal(JSON.parse(run([], '{"session_id":"s1"}').stdout).decision, 'block');
    assert.ok(readFileSync(join(H, STATE_DIR, 's1.json'), 'utf8').includes(join(R, 'x', '.git')));
    assert.equal(run([], '{"session_id":"s1","stop_hook_active":true}').stdout, '');
  });
  it('stop_hook_active after another hook refused: a new path is still refused', () => {
    const R = planted();
    const out = run([], '{"session_id":"s2","stop_hook_active":true}').stdout;
    assert.equal(JSON.parse(out).decision, 'block');
    mk(join(R, 'z', '.git'), 'gitdir: /e\n');
    assert.match(run([], '{"session_id":"s2","stop_hook_active":true}').stdout, /z\/\.git/);
    assert.equal(run([], '{"session_id":"s2","stop_hook_active":true}').stdout, '');
  });
  it('a record that cannot be saved never traps the session', () => {
    planted(); mk(join(H, '.local', 'state'), 'a file');
    assert.equal(JSON.parse(run([], '{"session_id":"s3"}').stdout).decision, 'block');
    assert.equal(run([], '{"session_id":"s3","stop_hook_active":true}').stdout, '');
  });
  it('a bad session id records nothing', () => {
    planted(); run([], '{"session_id":"../x"}');
    assert.ok(!existsSync(join(H, STATE_DIR)));
  });
  it('allows when clean', () => {
    const R = join(H, 'code', 'r'); repo(R); settings([join(R, '.git', 'commondir')]);
    const r = run([]); assert.equal(r.status, 0); assert.equal(r.stdout, '');
  });
  it('fails open on bad input or settings', () => {
    planted();
    assert.equal(run([], 'not json').stdout, '');
    mk(join(H, '.claude', 'settings.json'), '{bad');
    const r = run([]); assert.equal(r.status, 0); assert.equal(r.stdout, '');
  });
  it('--list prints and exits 1; clean prints none and exits 0', () => {
    const R = planted();
    let r = run(['--list']); assert.equal(r.status, 1); assert.equal(r.stdout, `${join(R, 'x', '.git')}\n`);
    rmSync(join(R, 'x', '.git'));
    r = run(['--list']); assert.equal(r.status, 0); assert.equal(r.stdout, 'none\n');
  });
  it('--disable makes .git files, .git folders and bare repos inert; a second list is clean', () => {
    const R = planted();
    mk(join(R, 'y', '.git', 'HEAD'), 'ref: refs/heads/main\n'); mk(join(R, 'y', '.git', 'objects')); mk(join(R, 'y', '.git', 'refs'));
    mk(join(R, 'b.git', 'HEAD'), 'ref: refs/heads/main\n'); mk(join(R, 'b.git', 'objects')); mk(join(R, 'b.git', 'refs'));
    let r = run(['--disable']);
    assert.equal(r.status, 1, r.stdout);
    assert.ok(existsSync(join(R, 'x', OFF)) && !existsSync(join(R, 'x', '.git')));
    assert.ok(existsSync(join(R, 'y', OFF, HEAD_OFF)) && !existsSync(join(R, 'y', OFF, 'HEAD')));
    assert.ok(existsSync(join(R, 'b.git', HEAD_OFF)));
    r = run(['--list']); assert.equal(r.status, 0, r.stdout); assert.equal(r.stdout, 'none\n');
  });
  it('--disable leaves an entry whose target name exists', () => {
    const R = planted(); mk(join(R, 'x', OFF), 'x');
    const r = run(['--disable']); assert.match(r.stdout, /left .*\/x\/\.git: \.git-off-w126 exists/);
    assert.ok(existsSync(join(R, 'x', '.git')));
  });
  it('--list with bad settings exits 2', () => {
    mk(join(H, '.claude', 'settings.json'), '{bad');
    const r = run(['--list']); assert.equal(r.status, 2); assert.match(r.stdout, /error/);
  });
  it('an unknown argument exits 2', () => assert.equal(run(['--x']).status, 2));
});
