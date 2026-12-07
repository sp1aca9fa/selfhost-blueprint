# Agent profile

Read by the shared agents (see the blueprint's `claude/README.md`) and by the orchestrator. The
loop is the shared `/build` (`~/.claude/commands/build.md`); this file holds only what differs here.
Keep it short: the agents read it on every run. It points to rules (`/build`, the requirements)
and never restates their procedure.

## The app

<One paragraph: what the app does, for whom, and the worst failure (the mistake that hurts most).>

## Rules files

- Public: `CLAUDE.md`.
- Private: `private/ops/claude-rules.md` (read it if it exists; it is not in the public repo).

## Risk class

<A, B or C (the blueprint's `claude/README.md`), and one line on why.>

## Trust territory (Tier 2)

Areas: <where a mistake is silent or lasting: data collection and parsing, calculations, money,
alerts, auth and access checks, migrations, backups and restore, imports, deletes, server
scripts>.

Paths (a changed file here makes the change Tier 2; Tier 3 triggers are in `/build`):
- <`packages/core/`, `packages/db/`, ...>
- <single files: `ops/update-server.sh`, ...>
- `ops/ci-status.sh`, `ops/process-check.mjs`, `ops/process-check.json`,
  `ops/process-check.test.mjs`, `ops/ci-status.test.mjs`, `ops/update-server.test.mjs`,
  `.github/workflows/`
- What limits a Claude session: everything under every `.claude/` folder (settings, hooks, commands,
  skills, rules and agents, the reviewers' among them), every `.mcp.json`, every `CLAUDE.md` and
  `CLAUDE.local.md`, and the rules file they name, `private/ops/claude-rules.md`

## Security paths

The security reviewer (`/build` section 5, step 6) reviews a Tier 2 or 3 change with a changed file
under these paths; `Mode: audit` reviews every entry point below. A file here counts as trust
territory (`/build` section 1); list each path under Trust territory's Paths too, since the process
check reads only that list.
- Paths: <auth, access checks, tokens, setup and invite links, server-side handlers (API routes,
  server actions, loaders; not render-only pages), MCP or SQL tools, seed, demo and fixture data,
  default config, migrations that create tables, dependency manifests and lockfiles:
  `apps/web/src/routes/api/`, `packages/auth/`, `package.json`, `pnpm-lock.yaml`, ...>.
- Entry points, each with its file and who may reach it: <`POST /login`
  (`apps/web/src/routes/login.ts`): anyone; MCP tool `sql_query` (`packages/mcp/sql.ts`): the
  owner's local agent, read-only, no sign-in tables>.

## Assets

Sensitive tables, secrets and tokens: <`users`, `sessions`, `totp_secrets`, `setup_links`,
`feed_tokens`; the `.env` values; the backup key>.

## Domain checklist

Item 1 of the Tier 2 review and the builder-heavy's extra rules:
- <for example: unknown values stay unknown, never 0 or a guess>
- <for example: money always carries its currency>
- <for example: no look-ahead: a value is read only from the day it was known>

## Owner decides

Only what `/build` section 4's rule leaves to the owner and this project adds: its own wants (which
numbers, signals, features or targets a page offers), facts only the owner knows, what needs their
identity or hands. Never a judgment call (a formula, a threshold, how a number is formatted):
Claude decides and logs those (section 4). Monthly cost cap: <amount and currency; none: 0, every
cost goes to the owner>. <For example: which markets the app covers; the tax cases the owner's
taxes follow. Where something settles an entry (the owner's cases), name it in the entry: doc
review then follows it (`/build` section 9).>

## Doc levels

Doc review (`/build` section 9) levels each changed doc hunk by its content; this section only
raises a level.
- Docs: <the paths that hold docs, for example `CLAUDE.md`, `README.md`, `docs/`, the glossary in
  `packages/content/en.json`>, read as git glob pathspecs (`*` within one folder, `**/` at any
  depth, the top included). Excluded: <generated files, reviewed through their sources, for example
  `REQUIREMENTS.md`; a license text>.
- Floor: <1, 2 or 3>, the lowest level of any doc hunk not at level 0.
- Section units: <what one section is in a doc without headings (default for JSON files under
  "Texts and time": their top-level keys); or none>.
- Paths that raise: <for example `docs/requirements/` at least 2>.
- Reference tool: <the outside tool whose results this project matches, and where its docs are; or
  none>.

## Doc review focus

What the doc reviewers check first here (the agents are generic; this is the project's part):
- <for example: every date rule says which day's value it reads>
- <for example: every amount names its currency, and the rounding where money is split>
- <for example: what each rule does with a missing or unknown input>

## Standing rules

Questions the owner settled once, applied without asking again (dated):
- <2026-01-01: cosmetic reviewer asks: take the recommended option.>

## Directions

The blueprint's every-app directions (`docs/directions.md` in the blueprint), one line each:
`EA<n>: adopted` (or a filed step that makes it so), `EA<n>: not applicable: <the false condition>`,
or `EA<n>: departs: <decisions-log entry with the owner's OK>`. Checked by the blueprint's
`tools/directions-check.mjs`; answered at project start, at each stage start, and when a direction is added.
- EA1: <answer>

## Texts and time

- User-facing text: <where it lives, e.g. `packages/content/en.json`; other languages may be
  partial>.
- Time zone for dates and day boundaries: <the install's zone, or a fixed one for market dates>.

## CHECKS

`pnpm check:all`

## Models and efforts

The orchestrator passes these values as `model` and `effort` when it starts each agent.

| Role | Model | Effort | Note |
|---|---|---|---|
| builder | sonnet | medium | |
| builder-heavy | opus | high | |
| code-reviewer-light | sonnet | medium | |
| code-reviewer | opus | high | |
| Tier 3: builder-heavy | opus | high | plan, build |
| Tier 3: code-reviewer | opus | xhigh | plan, normal and adversarial review |
| ux-reviewer | sonnet | medium | visible changes |
| trust-reviewer | - | - | <used or not, and why> |
| acceptance-tester | sonnet | high | visible changes, with `docs/acceptance.md` |
| security-reviewer | opus | high | Tier 2 and 3 on Security paths; `Mode: audit` on request |
| triage | - | - | <used when two or more reviewers ran, or not; doc review at level 2-3 always runs two or more> |
| challenger | opus | high | direction only, on request, at a stage's start or for a new design in Tier 3 |
| summarizer | haiku | low | |
| doc-reviewer-consistency | opus | high | doc level 1-3 |
| doc-reviewer-clarity | sonnet | high | doc level 2; a different model on purpose |
| doc-reviewer-source | opus | high | doc level 3; web tools, as the on-trial derive has |
| doc-reviewer-examples | opus | xhigh | doc level 3 |
| doc-reviewer-adversarial | opus | xhigh | doc level 3 |

## Reviews used

- Tier 0: none. Tier 1: none per task (the weekly system review, `/build` section 10). Tier 2:
  code-reviewer (+ ux-reviewer, trust-reviewer, acceptance-tester if visible; + security-reviewer
  on Security paths).
- Doc review (`/build` section 9), in any tier, Tier 0 included: doc level 1 consistency; level 2
  consistency and clarity; level 3 consistency and adversarial, examples and source as `/build` section 9 says; triage
  (`Mode: docs`) when two or more ran.
- Tier 3: code-reviewer on the plan, then code-reviewer normal; adversarial and triage only as `/build` section 2, step 5 says
  (+ ux-reviewer, trust-reviewer, acceptance-tester if visible; + security-reviewer on Security
  paths).
- Owner's actions file: code-reviewer-light with `Mode: actions`, once per task, when items with
  commands changed.
- Page crawler for screenshots (`/build` step 5): <command, or "not yet">. An app with pages names
  the fit check (`docs/design.md`): `node scripts/shoot.mjs .agent-runs/<run>/shots <changed pages>`;
  its output goes in the run folder, and a `FAIL` fails the step-5 gate like a CHECKS failure.

## Paths

- Spec template: `docs/spec-template.md`.
- Run logs: `.agent-runs/<date>-<slug>/` (git-ignored).
- Ledgers: `private/ops/agent-ledger.csv` (one row per reviewer run) and
  `private/ops/run-ledger.csv` (one row per task); reviewed docs in `private/ops/doc-reviews.csv`.
- Owner's actions: `private/ops/actions.md` (done items in `actions-done.md`).
- Assumptions: `assumptions.md` beside the actions file (`private/ops/assumptions.md`), never a
  path in a public repo (Claude's calls with their reasons, newest first; `/build` section 4).
- Build records: `private/builds/<date>-<slug>.md` (one per task; format: the blueprint's
  `docs/claude-setup.md`, "The owner's files").
- Acceptance: `docs/acceptance.md` (the acceptance tester's setup; template: the blueprint's
  `templates/docs/acceptance.md`), or `none yet` until the app has pages and a guarded seed.
- Owner's source copies: <`sources/` in the private repo (for example `collectors/sources/`;
  saved and committed only by the owner, `/build` section 9, Sources), or none>.

## Setup changes

Changes from the setup review (`/build` section 7), dated, with the reason and the numbers:
- <none yet>
