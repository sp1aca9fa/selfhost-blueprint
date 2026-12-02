# Acceptance setup

Read by the acceptance tester and the main session (`/build` section 5, steps 5-7): the tester uses
the dev app on seeded data only. Covered: one SQLite file, its path fixed in code, takes every write
of an e2e run; a database server needs its own Tier 3 task first.

- Launcher: `e2e/launch.mjs` and `e2e/verdict.mjs`, from the blueprint's `templates/e2e/` (their
  headers list the checks), copies kept identical (`/build` steps 5-7 compare them); every e2e
  command runs through it, inside the sandbox, never excluded. `e2e/e2e.env`, committed, no
  secrets: `<APP>_E2E=1` (e2e mode; every `*_E2E` name is 1 and in `env.example`) and every
  `env.example` name, empty or local; a name like the pattern below holds an `e2e-` value, `true`,
  `false` or a number, and a URL's user and password under it, and a URL query value named like
  it, an `e2e-` value or nothing. CHECKS: `node e2e/launch.mjs --check`, and a test that
  `env.example` names every variable the code reads (dynamic reads listed by hand).
- Database: in e2e mode the one resolver (`<packages/db/src/env.ts>`) returns `<repo
  root>/.e2e/seed.db`, reads no database variable and no env file, and puts data, state, backup and
  cache folders under `.e2e/`; every default under the home folder refuses when `HOME` is unset. It
  and the client factory (`<packages/db/src/client.ts>`) refuse (exit 3, stderr `refused: not the
  e2e database: <why>`) a symlinked `.e2e` or `seed.db` or `nlink` above 1; the factory also a
  missing file (the seed alone creates it), an open file other than that path (`PRAGMA
  database_list`, after `realpath`) or no marker row, before the first query, then re-checks by path
  before every call (no link, `nlink` 1, same device and inode). Marker: table `e2e_seed_marker`,
  one row (`id = 1`) holding `seed_run`, never in the schema. Outside e2e mode the factory refuses a
  `file:` database holding it (`refused: e2e seed database outside e2e mode`); a hosted URL gets no
  extra query. E2e mode with `NODE_ENV=production` refuses to start (`refused: not the e2e target:
  <why>`). Nothing deletes a refused file. Every refusal line of the app's guard (factory, resolver,
  seed, helper, dev command, global setup) starts `refused: not the e2e` or `refused: e2e seed
  database`: the tester matches only these and the launcher's. The driver's open call is only in the
  factory and `<the read-only scripts>` (a source test).
- Seed: `<pnpm seed:e2e>` runs only in e2e mode and takes only a missing, empty or marked file (else
  refused, nothing written); writes the marker first, resets in place in one transaction, writes a
  new `seed_run`, prints `seed run: <id>` and reads no file outside the repo.
- Dev command: `<pnpm dev:e2e>`: sends, live fetches and server caches off; its own build folder
  (Next: `distDir: '.next-e2e'`). Only in e2e mode (404 otherwise) `GET <URL>/e2e-target` answers
  `seed run: <id>; outbound: off` (id read per request): `off` only with `E2E_BLANKED` set, its
  names empty, and no other variable outside `E2E_SET` holding a non-local URL or named like
  `KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|DSN|WEBHOOK` (any case), and every `E2E_SET` name like it
  holding empty, `e2e-...`, `true`, `false`, digits, `file:...`, a local URL, or any value when it
  is a path name (ending `_DIR`, `_PATH`, `_DB` or `_HOME`); else `outbound: set <names>` (or
  `unknown`).
- Seed guard test: `<packages/db/seed-guard.test.ts>`, in CHECKS, alone: `<command>`. Each case runs
  the command's own entry point from its real folder in a temp tree (the launcher through its
  `run()` with `sandbox: async () => null`, so CHECKS pass on a CI runner), never the repo's files,
  and asserts the exit, the stderr line and every planted file unchanged (hash, inode). The 22
  cases: at the e2e path an unmarked file, a symlink, `.e2e` a symlink, a hard link, no file, a swap
  after the first query; an outside `DATABASE_URL` (with and without a seeded e2e file), a
  `.invalid` URL, secret names (environment, both `.env` files) and an `E2E_SET` secret name with
  another value; no `e2e.env`; `.env` unreadable; a spec writing through the factory; the home
  default (under `.e2e/home`; `HOME` unset: refused); the target outside e2e mode; production;
  normal mode on a marked file; a second run; the config; two seeds; beside a normal dev server; a
  hosted URL; the source test; the seed outside e2e mode (`DATABASE_URL` naming a missing file, an
  unmarked database: refused, nothing created or changed). It ends `seed guard: passed <k> of 22`,
  valid only with exit 0.
- E2E folder: `<e2e/>`. Config: `use.baseURL` = `webServer.url` = `<http://localhost:3100>`
  (`localhost` or `127.0.0.1`), `webServer.command` = seed then dev command, `reuseExistingServer:
  false`, `forbidOnly: true`, no `grep`, `grepInvert` or `shard`. Global setup: the helper's
  seed-run id must match the target's, with `outbound: off`; it prints `e2e target: seed run <id>;
  outbound: off`, else fails the run before any test with `refused: not the e2e target: <why>`.
- Read-only helper: `<e2e/helpers/seed-db.ts>`: the fixed file, read-only, through the same checks.
- Run one script: `node e2e/launch.mjs --expect <file> -- <node
  node_modules/@playwright/test/cli.js> test --reporter=line,json <file>` (it reseeds), counted only
  when its last line is `e2e verdict: ok`. With `--expect` the command holds no flag but `-c`,
  `--config`, `--reporter`, `-j`, `--workers`, `--trace` and `--output`, and no `<file>:<line>`
  (else `not run`). E2E command: the same with `--expect <e2e/acceptance/*.spec.ts>` (every spec in
  the E2E folder, by a shell glob, never a list) and no file after `json`; it joins `/build` step
  5's gates for visible changes.
- Fixture facts: `<e2e/fixture-facts.md>`: the seeded records a test may expect (names, values with
  units and currency), the frozen date, and how the dev command and the browser are set to it.
- Synthetic user: `<e2e-user@example.test>`, created by the seed (never a real account).
- Crawler gate: <yes: <e2e/acceptance/crawl.spec.ts>, a spec in the E2E folder run by the E2E
  command: every route on seeded data, failing on a non-200, a console error, or "NaN",
  "undefined", "[object Object]" in the page text; or "not supported">.
