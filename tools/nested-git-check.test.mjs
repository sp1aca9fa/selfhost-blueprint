import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUDGET_MS, HEAD_OFF, INCOMPLETE, OFF, STATE_DIR, VM_DIR, protectedPaths, reason, scan, vmList, vmLoad, vmPolicy } from './nested-git-check.mjs';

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

// W140: VM mode, the git wrapper's list ("<inode> TAB git|tree TAB <path>") instead of the settings.
describe('VM mode (W140)', () => {
  const ino = (p) => String(lstatSync(p, { bigint: true }).ino);
  // A recorded repo R (its .git and .claude as record_gitdirs writes them) and the list file.
  const vmSetup = () => {
    const R = join(H, 'code', 'r'); repo(R); mk(join(R, '.claude'));
    return R;
  };
  const record = (lines) => { const f = join(H, 'gitdirs'); mk(f, lines.map((l) => `${l}\n`).join('')); return f; };
  const git = (p, i = ino(p)) => `${i}\tgit\t${p}`;
  const tree = (p) => `${ino(p)}\ttree\t${p}`;
  const vmScan = (lines) => scan(vmPolicy(readFileSync(record(lines), 'utf8')));
  const base = (R) => [git(join(R, '.git')), tree(join(R, '.claude'))];

  it('passes the recorded repos, a nested one too; the settings are not read', () => {
    const R = vmSetup(); const P = join(R, 'private'); repo(P);
    settings([]); // nothing protected on the PC's terms
    assert.deepEqual(vmScan([...base(R), git(join(P, '.git'))]), []);
  });
  it('a repo the settings protect but the list does not record is not scanned', () => {
    const R = vmSetup(); settings([join(R, '.git', 'commondir')]); mk(join(R, 'x', '.git'));
    assert.deepEqual(vmScan([]), []);
  });
  it('refuses a planted .git folder and a bare-shaped folder in a recorded repo', () => {
    const R = vmSetup();
    mk(join(R, 'a', 'b', '.git'));
    for (const d of ['b.git', 'c']) { mk(join(R, d, 'HEAD'), 'ref: refs/heads/main\n'); mk(join(R, d, 'objects')); mk(join(R, d, 'refs')); }
    assert.deepEqual(vmScan(base(R)), [join(R, 'a', 'b', '.git'), join(R, 'b.git'), join(R, 'c')]);
  });
  it('an unrecorded nested repo is flagged like any planted .git', () => {
    const R = vmSetup(); repo(join(R, 'other'));
    assert.deepEqual(vmScan(base(R)), [join(R, 'other', '.git')]);
  });
  it('refuses a recorded .git folder whose inode differs (replaced), top-level or nested, once each', () => {
    const R = vmSetup(); const P = join(R, 'private'); repo(P);
    const old = ino(join(P, '.git'));
    renameSync(join(P, '.git'), join(H, 'moved')); repo(P);
    assert.notEqual(ino(join(P, '.git')), old);
    assert.deepEqual(vmScan([...base(R), git(join(P, '.git'), old)]), [join(P, '.git')]);
    // the top-level one: flagged itself, and its tree is still scanned (review finding 2)
    assert.deepEqual(vmScan([git(join(R, '.git'), '1'), git(join(P, '.git'))]), [join(R, '.git')]);
    mk(join(R, 'x', '.git'));
    assert.deepEqual(vmScan([git(join(R, '.git'), '1'), git(join(P, '.git'))]), [join(R, '.git'), join(R, 'x', '.git')]);
  });
  it('a recorded .git that is now a link, a file or gone is flagged; a gone one\'s tree is still scanned', () => {
    const R = vmSetup(); const S = join(H, 's'); repo(S); const G = join(H, 'g'); repo(G);
    const sIno = ino(join(S, '.git'));
    rmSync(join(S, '.git'), { recursive: true }); symlinkSync(join(G, '.git'), join(S, '.git'));
    const F = join(H, 'f'); mk(join(F, '.git'), 'gitdir: /x\n');
    const gone = join(H, 'gone', '.git');
    const L = [...base(R), git(join(S, '.git'), sIno), git(join(F, '.git'), '5'), git(gone, '6')];
    assert.deepEqual(vmScan(L), [join(F, '.git'), gone, join(S, '.git')]);
    mk(join(H, 'gone', 'y', '.git')); // review finding 1: planted in the repo whose .git was moved away
    assert.deepEqual(vmScan(L), [join(F, '.git'), gone, join(H, 'gone', 'y', '.git'), join(S, '.git')]);
    mk(join(H, 'gone', 'z', '.git'), 'gitdir: /evil\n'); // re-review N1: a .git file there is flagged, no throw
    assert.deepEqual(vmScan(L), [join(F, '.git'), gone, join(H, 'gone', 'y', '.git'), join(H, 'gone', 'z', '.git'), join(S, '.git')]);
  });
  it('passes a recorded submodule .git file; an unrecorded, replaced or linked-around module is flagged', () => {
    const R = vmSetup(); const S = join(R, 'collectors', '.git'); const M = join(R, '.git', 'modules', 'collectors');
    mk(S, 'gitdir: ../.git/modules/collectors\n'); mk(join(M, 'config'), '[core]\n\tbare = false\n\tworktree = ../../../collectors\n');
    assert.deepEqual(vmScan([...base(R), git(M)]), []);
    // review finding 5: a .git file elsewhere naming the module is flagged; so is a module with no worktree
    const E = join(R, 'evil', '.git'); mk(E, 'gitdir: ../.git/modules/collectors\n');
    assert.deepEqual(vmScan([...base(R), git(M)]), [E]);
    rmSync(join(R, 'evil'), { recursive: true });
    mk(join(M, 'config'), '[core]\n\tbare = false\n');
    assert.deepEqual(vmScan([...base(R), git(M)]), [S]);
    mk(join(M, 'config'), '[core]\n\tworktree = ../../../collectors\n');
    assert.deepEqual(vmScan([...base(R), git(M, '1')]), [S]);
    assert.deepEqual(vmScan(base(R)), [S]);
    // a recorded module of another repo is not this one's
    const O = join(H, 'code', 'o'); repo(O); const OM = join(O, '.git', 'modules', 'c'); mk(OM);
    mk(S, `gitdir: ${OM}\n`);
    assert.deepEqual(vmScan([...base(R), git(join(O, '.git')), git(OM)]), [S]);
    // `l/..` through a link goes where the OS goes, not where the text reads
    mk(join(H, 'elsewhere', 'x')); mk(join(H, 'elsewhere', '.git', 'modules', 'collectors'));
    symlinkSync(join(H, 'elsewhere', 'x'), join(R, 'l'));
    mk(S, 'gitdir: ../l/../.git/modules/collectors\n');
    assert.deepEqual(vmScan([...base(R), git(M)]), [S, join(R, 'l')]); // the outward link too
  });
  it('passes a linked worktree in git\'s shape; a broken one is flagged', () => {
    const R = vmSetup();
    const f = join(R, '.claude', 'worktrees', 'n', '.git'); const gd = join(R, '.git', 'worktrees', 'n');
    mk(f, `gitdir: ${gd}\n`); mk(join(gd, 'gitdir'), `${f}\n`); mk(join(gd, 'commondir'), '../..\n');
    assert.deepEqual(vmScan(base(R)), []);
    mk(join(gd, 'commondir'), '/evil\n');
    assert.deepEqual(vmScan(base(R)), [f]);
  });
  it('skips tree and malformed lines; an empty list protects nothing', () => {
    const R = vmSetup(); mk(join(R, 'x', '.git'));
    assert.deepEqual(vmScan([tree(join(R, '.claude')), `x\tgit\t${join(R, '.git')}`, `${ino(join(R, '.git'))}\tgit\trelative/.git`, '']), []);
    assert.deepEqual(vmPolicy(''), { repos: [], mods: new Set(), bad: [], trees: [] });
  });
  it('vmLoad: a missing list or one that is not a plain file throws', () => {
    assert.throws(() => vmLoad(join(H, 'none')), /ENOENT/);
    mk(join(H, 'dir'));
    assert.throws(() => vmLoad(join(H, 'dir')), /not a plain file/);
    symlinkSync(record([]), join(H, 'link'));
    assert.throws(() => vmLoad(join(H, 'link')), /not a plain file/);
  });

  // Criterion 1: chosen only by an explicit --vm argument or by the dispatcher's variable with root's VM_DIR.
  it('vmList: never chosen without the dispatcher\'s environment and a root folder; --vm and --vm=<list> choose it', () => {
    const strict = { CLAUDE_VM_HOOK_GIT: 'strict' };
    const root = lstatSync('/usr').uid; // 0, or the id a sandbox's user namespace shows for root
    assert.equal(vmList([], {}, '/usr', root), null);
    assert.equal(vmList(['--list'], { CLAUDE_VM_HOOK_GIT: 'yes' }, '/usr', root), null);
    assert.equal(vmList([], strict, '/usr', root), '/usr/gitdirs'); // root's real folder, not group or other writable
    assert.equal(vmList([], strict, join(H, 'missing'), root), null);
    if (process.getuid() !== root) { mk(join(H, 'mine')); assert.equal(vmList([], strict, join(H, 'mine'), root), null); }
    mk(join(H, 'open')); chmodSync(join(H, 'open'), 0o777);
    assert.equal(vmList([], strict, join(H, 'open'), process.getuid()), null); // writable by others
    symlinkSync('/usr', join(H, 'usr-link'));
    assert.equal(vmList([], strict, join(H, 'usr-link'), root), null);
    assert.equal(vmList(['--vm'], {}), join(VM_DIR, 'gitdirs'));
    assert.equal(vmList(['--vm=/x/list', '--list'], {}), '/x/list');
  });
  it('on this machine the variable alone keeps PC mode: a planted .git in a settings-protected repo still refuses', { skip: existsSync(VM_DIR) }, () => {
    const R = join(H, 'code', 'r'); repo(R); settings([join(R, '.git', 'commondir')]); mk(join(R, 'x', '.git'), 'gitdir: /evil\n');
    const r = spawnSync(process.execPath, [SCRIPT], { input: '{}', encoding: 'utf8', env: { ...process.env, HOME: H, CLAUDE_VM_HOOK_GIT: 'strict' } });
    assert.equal(JSON.parse(r.stdout).decision, 'block');
    assert.ok(JSON.parse(r.stdout).reason.includes(join(R, 'x', '.git')));
  });

  it('hook: refuses naming the path and the --vm commands; the state is kept as in PC mode', () => {
    const R = vmSetup(); mk(join(R, 'x', '.git')); const L = record(base(R));
    const r = run([`--vm=${L}`], '{"session_id":"v1"}');
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.ok(out.reason.includes(join(R, 'x', '.git')));
    assert.match(out.reason, /nested-git-check\.mjs --vm --disable/);
    assert.ok(readFileSync(join(H, STATE_DIR, 'v1.json'), 'utf8').includes(join(R, 'x', '.git')));
    assert.equal(run([`--vm=${L}`], '{"session_id":"v1","stop_hook_active":true}').stdout, '');
  });
  it('hook: a missing or unreadable list allows, with a stderr line', () => {
    let r = run([`--vm=${join(H, 'none')}`], '{"session_id":"v2"}');
    assert.deepEqual([r.status, r.stdout], [0, '']);
    assert.match(r.stderr, /^nested-git-check: allowed after an error: ENOENT.*none/);
    mk(join(H, 'd'));
    r = run([`--vm=${join(H, 'd')}`]);
    assert.deepEqual([r.status, r.stdout], [0, '']);
    assert.match(r.stderr, /allowed after an error: .*not a plain file/);
  });
  it('--vm=<list> --list and --disable work on the list\'s repos; bad --vm arguments exit 2', () => {
    const R = vmSetup(); mk(join(R, 'x', '.git')); const L = record(base(R));
    let r = run([`--vm=${L}`, '--list']); assert.equal(r.status, 1); assert.equal(r.stdout, `${join(R, 'x', '.git')}\n`);
    r = run(['--disable', `--vm=${L}`]); assert.equal(r.status, 1); assert.ok(existsSync(join(R, 'x', OFF)));
    r = run([`--vm=${L}`, '--list']); assert.deepEqual([r.status, r.stdout], [0, 'none\n']);
    assert.equal(run([`--vm=${join(H, 'none')}`, '--list']).status, 2);
    for (const a of [['--vm='], ['--vm', `--vm=${L}`], [`--vm=${L}`, '--list', '--disable']]) assert.equal(run(a).status, 2, a.join(' '));
  });
});
