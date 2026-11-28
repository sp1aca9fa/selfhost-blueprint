# Acceptance setup

Not ready (2026-11-28): reviews found ways for this seed guard to write to a database that is not
the seed's (the blueprint's global actions, the acceptance guard item). No project fills this file
or points its Acceptance line here until that item is built and this line is gone; until then the
profile's Acceptance line says `none yet` and nothing here runs.

Read by the acceptance tester and the main session (`/build` section 5, steps 5-7): the tester uses
the dev app on seeded data only.

- Database: `<.e2e/seed.db>`, a local file or a database on `localhost`, named by the e2e env file
  (`<.env.e2e>`): the only one the seed writes, the dev command reads and the E2E tests open.
- Seed command: `<pnpm seed:e2e>`. Dev command: `<pnpm dev:e2e>` (e2e mode), serving
  `<http://localhost:3100>` (host `localhost` or `127.0.0.1` only). Both load only the e2e env file
  and, before any write or migration, check the target read-only: they refuse (exit `<3>`, `refused:
  not an e2e database`) unless it is local and empty or holds the table `<e2e_seed_marker>`, which
  only the seed creates. A missing SQLite file counts as empty and is neither opened nor created; an
  error in the check is a refusal. In e2e mode both also refuse (exit `<3>`, `refused: outbound
  credential set`) when any of `<SMTP_URL, DISCORD_WEBHOOK_URL, PUSH_TOKEN>` is set, from any env
  file; sends, live fetches and server caches are off.
- The seed resets in place (rows deleted and reinserted in one transaction, never the file deleted
  or the database dropped), writes a new seed-run id to the marker table and prints `seed run: <id>`
  after the commit. The dev command serves `GET <URL>/__e2e/target`: `seed run: <id>; outbound:
  off`, the id read from the database on each request.
- Seed guard test: `<packages/db/seed-guard.test.ts>`, part of CHECKS, run alone with `<pnpm vitest
  run packages/db/seed-guard.test.ts>`. It runs each command in a fresh temp folder with a copy of
  the e2e env file and its own `.env` (never the repo's), planting in both: a non-empty database
  with no marker that opens (a file in the temp folder or a throwaway database), and one outbound
  credential (a URL under `.invalid`). Each test asserts that refusal's exit and message and the
  planted database unchanged: `<4>` tests (a run alone reports that many passed).
- Fixture facts: `<e2e/fixture-facts.md>`: the seeded records a test may expect (names, values with
  units and currency), the frozen date, and how the dev command and the browser are set to it.
- Synthetic user: `<e2e-user@example.test>`, created by the seed (never a real account).
- E2E folder: `<e2e/>`, with the project's Playwright config and its guard (a non-local base URL or
  database fails before any test runs).
- Read-only helper: `<e2e/helpers/seed-db.ts>`: opens the database above read-only, refuses one
  without the marker table.
- Run one script: `<ACCEPTANCE_DIR=<folder> pnpm exec playwright test <file>>`: its global setup
  runs the seed, then fails unless `<URL>/__e2e/target` shows the seed run id just printed; then the
  script runs with the project's config and guard, also from outside the E2E folder.
- E2E command: `<pnpm test:e2e>`; joins `/build` step 5's gates for visible changes.
- Crawler gate: <yes: every route on seeded data, failing on a non-200, a console error, or "NaN",
  "undefined", "[object Object]" in the page text; or "not supported">.
