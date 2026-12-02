// Tests of the backup copy (ops/copy-backups.sh): the real script with a fake ssh, rsync, sqlite3
// and powershell.exe, on temp folders. Covers the host check, the removed install mode, and the
// link and part-file guards (second layer behind a write-protected analysis folder).
// By hand: node --test ops/copy-backups.test.mjs.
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
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'copy-backups.sh');
const DB = 'SQLite format 3\0 synthetic test copy\n';

// Fakes: each records that it ran. ssh prints the server's backup count; rsync copies the fake
// server folder into its last argument; sqlite3 says ok; powershell.exe must never run.
const FAKES = {
  ssh: `#!/usr/bin/env bash\necho "$*" >>"$FAKE_DIR/ssh-calls"\necho 3\n`,
  rsync: `#!/usr/bin/env bash\necho "$*" >>"$FAKE_DIR/rsync-calls"\nfor a; do dest=$a; done\ncp "$FAKE_DIR"/server/myapp-*.db.gz "$dest"\n`,
  sqlite3: `#!/usr/bin/env bash\necho ok\n`,
  'powershell.exe': `#!/usr/bin/env bash\ntouch "$FAKE_DIR/powershell-ran"\n`,
};

describe('copy-backups.sh', () => {
  let dir;
  let env;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'copy-backups-test-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(FAKES)) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    mkdirSync(join(dir, 'server'));
    writeFileSync(join(dir, 'server/myapp-2026-12-01.db.gz'), gzipSync(Buffer.from(DB)));
    env = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: join(dir, 'home'),
      FAKE_DIR: dir,
      MYAPP_DATA_DIR: join(dir, 'data'),
      MYAPP_STATE_DIR: join(dir, 'state'),
      MYAPP_COPY_DIR: join(dir, 'copies'),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8' });
    return { ...r, out: r.stdout + r.stderr };
  };
  const analysis = () => join(dir, 'data/analysis/myapp.db');
  const log = () => (existsSync(join(dir, 'state/copy-backups.log')) ? readFileSync(join(dir, 'state/copy-backups.log'), 'utf8') : '');

  it('copies and refreshes the analysis copy through a fresh part file (mode 600), leaving no part file', () => {
    const r = run('host1');
    assert.equal(r.status, 0, r.out + log());
    assert.equal(readFileSync(analysis(), 'utf8'), DB);
    assert.equal((statSync(analysis()).mode & 0o777).toString(8), '600');
    assert.deepEqual(readdirSync(join(dir, 'data/analysis')), ['myapp.db']);
    assert.match(log(), /analysis copy refreshed/);
  });

  it('T21 refuses a host that is not a plain name (an ssh option), before any ssh or rsync call', () => {
    for (const host of ['-oProxyCommand=touch x', '-oProxyCommand=x', '.hidden', 'a b', 'a;b', 'user@host']) {
      const r = run(host);
      assert.equal(r.status, 2, `${host}: ${r.out}`);
      assert.match(r.stderr, /the ssh host must be a name/);
    }
    assert.equal(existsSync(join(dir, 'ssh-calls')), false);
    assert.equal(existsSync(join(dir, 'rsync-calls')), false);
  });

  it('T21 has no install mode: it points to the run-pushed install and registers nothing', () => {
    const r = run('install', 'host1');
    assert.equal(r.status, 2, r.out);
    assert.match(r.stderr, /tools\/run-pushed-install\.sh --task/);
    assert.equal(existsSync(join(dir, 'powershell-ran')), false);
    assert.equal(existsSync(join(dir, 'ssh-calls')), false);
  });

  it('T21 a link planted at the old fixed part-file name is never written through', () => {
    mkdirSync(join(dir, 'data/analysis'), { recursive: true });
    writeFileSync(join(dir, 'target'), 'untouched\n');
    symlinkSync(join(dir, 'target'), analysis() + '.part');
    const r = run('host1');
    assert.equal(r.status, 0, r.out + log());
    assert.equal(readFileSync(join(dir, 'target'), 'utf8'), 'untouched\n');
    assert.equal(readFileSync(analysis(), 'utf8'), DB);
  });

  it('T21 refuses a linked log, state folder or analysis folder, writing nothing through it', () => {
    writeFileSync(join(dir, 'target'), 'untouched\n');
    mkdirSync(join(dir, 'state'));
    symlinkSync(join(dir, 'target'), join(dir, 'state/copy-backups.log'));
    const r1 = run('host1');
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /the log is a link/);
    assert.equal(readFileSync(join(dir, 'target'), 'utf8'), 'untouched\n');
    assert.equal(existsSync(join(dir, 'ssh-calls')), false);

    rmSync(join(dir, 'state'), { recursive: true });
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'state'));
    const r2 = run('host1');
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /the state folder is a link/);
    assert.deepEqual(readdirSync(join(dir, 'elsewhere')), []);

    rmSync(join(dir, 'state'));
    mkdirSync(join(dir, 'data'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'data/analysis'));
    const r3 = run('host1');
    assert.notEqual(r3.status, 0);
    assert.match(log(), /the analysis folder is a link/);
    assert.deepEqual(readdirSync(join(dir, 'elsewhere')), []);
  });
});
