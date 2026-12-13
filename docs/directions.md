# Every-app directions

Directions the owner set for every app (asked one by one, 2026-12-07, W100). Every project, new or
existing, answers each one in its `docs/agents.md`, section "Directions" (template:
`templates/docs/agents.md`), and `tools/directions-check.mjs` fails while one is unanswered. Its default scan sees the projects that
have a profile (`<root>/*/docs/agents.md`, the `/build` projects); a project without one is not
checked until `docs/new-project.md` step 3 gives it one.

## How a project answers

One line per direction in the project's "Directions" section: `EA<n>: adopted`, `EA<n>: not
applicable: <reason>`, or `EA<n>: departs: <decisions-log reference>`.
- **adopted**: the project follows it, or has a filed step that makes it follow it (name the step).
- **not applicable**: the condition in "Applies to" is false for this project (for example no pages).
  Claude may judge this; the reason is the condition that is false.
- **departs**: only with the owner's OK, logged in the project's decisions log with the owner's words.
  A departure is never a Claude judgment call: a choice that differs from one the owner made in
  another project is the owner's (the G46 narrowing the owner adopted, 2026-12-07).

When to answer: at project start (`docs/new-project.md` steps 1 and 3), at each stage start, and when this
file gains a direction (the setup review runs the check across projects).

Adding or changing a direction: only from the owner's words or an owner-approved proposal, with its
source; a new id each time (ids are never reused).

## The directions

| Id | Direction | Applies to | Source | Detail |
|---|---|---|---|---|
| EA1 | Sign-in: username and password; a required authenticator (TOTP) set up before first use; 8 backup codes; at most 2 devices per account (a third refused until one is revoked); sessions that last while used; accounts made from the CLI, no sign-up; one message for every refusal; lockout (5 per IP per 15 min, 10 per username per hour, 50 per hour overall). | every app with sign-in | owner, W100 (2026-12-07); first chosen in Tora and Saku | the first app that built it |
| EA2 | Design base: 6 Levels components; the project picks its level (the hub: Friendly). | every app with pages | owner, G7 and G28; W100 | `templates/docs/design.md` |
| EA3 | Two install languages (primary plus optional secondary), English the base file, no user-facing text written into the code. | every app | owner, W100 | `templates/docs/agents.md`, "Texts and time" |
| EA4 | Public repo anyone can run (agnostic core, nothing personal) plus a private submodule for the owner's setup and data. | every app | owner, W100 | `docs/pattern.md`, "An agnostic core", "Public and private" |
| EA5 | Backups: daily checked snapshot, 30 days plus monthly for 12, a copy off the machine, restore only into an empty database. | every app that stores data | owner, W100 | `docs/home-server.md` section 6 |
| EA6 | Updates reach the box only after a passing CI run. | every app | owner, W100 | `docs/home-server.md` section 7, `docs/ci.md` |
| EA7 | Alerts: a heartbeat per app and per daily job; silence sends an alert. | every app on the box | owner, W100 | `docs/home-server.md` section 5 |
| EA8 | Reach: tailnet only (Tailscale Serve); internet exposure (Funnel) only with the owner's OK. | every app | owner, W100 | `docs/home-server.md` section 4 |
| EA9 | Clean stop: the app stops cleanly under `box-stop` and joins `selfhost-apps.target`. | every app on the box | owner, global rules | `docs/home-server.md` section 8 |
| EA10 | Data: import only raw data and compute the rest; raw data never silently overwritten; unknown stays unknown (never 0 or a guess); money carries its currency. | every app, where it holds such data | owner, W100 | `docs/pattern.md`, "Bring your own data" |
| EA11 | Requirements first: requirements in the repo (vision, stages with only the current one detailed, a decisions log) before code. | every app | owner, W100 | `docs/pattern.md`, "Requirements first"; `templates/docs/requirements/` |
| EA12 | Page reviews: a UX review from screenshots at phone, half and desktop; a trust review for pages showing numbers, money, signals or risk. Both guides in `docs/`. | every app with pages (trust review: where such pages exist) | owner, W100 | `templates/docs/ux-review.md`; the trust-reviewer agent |
| EA13 | Layout: designed for a full HD window, phone, half and desktop layouts; the desktop main view fits without vertical scrolling; uncluttered at any size. | every app with pages | owner, G28 and global rules | the global rules |

## Proposed specs (W116, not yet owner-reviewed)

Written 2026-12-14 from what the apps already agree on, plus Claude's calls on security baselines
(G46), in the form of `templates/docs/direction-spec.md`. They are not directions yet: no project
answers them and `tools/directions-check.mjs` does not check them until the owner approves them
(global G59, Q32); then each becomes a row above (or the Detail of its existing row) and each
project's gaps are filed in its actions file. More specs (sign-in, sessions, plug-ins, pages, data
and others) wait on the owner's answers in G59.

(A list, not a table: `tools/directions-check.mjs` reads every `| EA<n> |` table row as a direction.)

Other numbers the specs cite (EA14 to EA19, EA21, EA27, EA29) are specs planned in W116's
classification (`private/reports/2026-12-10-app-specs/classification.md`), not written yet.

- EA6: [Updates after CI](directions/EA6.md) (deepens EA6)
- EA20: [Web security baseline](directions/EA20.md)
- EA22: [Claude's fence](directions/EA22.md)
- EA23: [Logs, status and health](directions/EA23.md)
- EA24: [Names, ports, paths, env vars, exit codes, command verbs](directions/EA24.md)
- EA25: [Repo and docs layout](directions/EA25.md)
- EA26: [Checks and CI](directions/EA26.md)
- EA28: [Database and migrations](directions/EA28.md)
