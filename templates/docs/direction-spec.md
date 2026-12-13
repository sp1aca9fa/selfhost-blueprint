# EA<n>: <direction name>

One file per every-app direction that needs more than a line (`docs/directions.md` is the index and
links each). One or two pages. Written in the blueprint, adopted by each project in its
`docs/agents.md` "Directions" section. A rule here changes only from the owner's words, an
owner-approved proposal, or a judgment call Claude logged under G46 with its reason, each with its
source; a change that departs from a direction is the owner's (W100).

Depth: <spec | spec plus conformance tests | shared package> (why: <the W116 class test that put it here>)

## Applies to
<the condition, as in the index's "Applies to" column; an app where it is false answers
"not applicable: <the false condition>">

## Source
<the owner's words with their date and where they were said; owner-approved proposals by id; the
app that first built it>

## Rules
1. <one "must" per line, every number, limit and unit written out ("at most 2 devices per account",
   "idle limit 30 days"); no "should">

## User-facing texts
<every text the user sees, as a language key and its English base text; the apps' language files carry
these keys (other languages translate them)>

| Key | English |
|---|---|
| `<area.key>` | <text> |

## What each app may choose
<variation points: what an app decides for itself, and the bounds ("the device name format; it must
include the browser and the system")>

## Not covered
<what this spec leaves out on purpose, and where it is handled if anywhere>

## Conformance checks
<test cases every adopting app passes, as given, when, then; with "spec plus conformance tests" they
are the acceptance-tester's scripts, written once and pointed at each app>
- C1. Given <state>, when <action>, then <result, with the exact text key or value>.

## Reference implementation
<app, files and lines that do it today; "none yet">

## Known departures
<each app that does it differently today: what it does, and the step filed in its actions file, or
the owner's decision allowing it (decisions-log reference)>
