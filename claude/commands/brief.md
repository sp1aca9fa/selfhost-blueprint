---
description: Use first for any request that is not a quick lookup - write the brief (goal, what the owner is really after, done, limits, files, route) from what you already know, show it in two lines, then act
argument-hint: [the request, if it is not the owner's last message]
---

Request: $ARGUMENTS (empty: the owner's latest message).

Write the brief before acting. A casual request leaves out what you already hold: the project, its
rules, the actions files, memory, the files involved. The owner should not have to type it, and an
agent you start knows none of it, so the brief is also what you hand it.

The brief, in this order:
- Goal: what the request asks for, in one line.
- What the owner is really after: the need behind it, as far as the files and memory show.
- Done looks like: what the owner will see or what will pass, so you know when to stop.
- Limits: what must not change, the rules that apply (the project's, the global ones, cost and
  usage), and what is the owner's to decide.
- Files that matter: read them before acting.
- Route: who does it, from the table.

| The owner says (any wording) | Route |
|---|---|
| "challenge this", "poke holes" | `challenger` (`/build` section 8): `Step: blind` with the brief's goal and limits only (no files, no current design), then `Step: compare` with the design and the brief's files; never the owner's words alone |
| "is this right", "review this", "look it over" | `code-reviewer` for a change in a trust territory; the doc reviewers for a doc (`/build` section 9); else read it yourself and say what you checked |
| "check the docs", "are these consistent" | the doc reviewers for the doc's level (`/build` section 9) |
| "build X", "add X", "fix X" | `/build X` where `/build` runs (a project with `docs/agents.md`, or the blueprint itself, as `/build`'s first lines say); elsewhere do it yourself, same care |
| "wrap up", "I'm stopping" | `/wrap` |
| "sharpen this prompt" | `/sharpen` |
| "is this the best way"; "should we" or a choice of direction, when the global Second opinion rule says yes | `challenger` (as in the first row), then answer |
| a question | answer directly, no agent |

A route starts an agent only when the owner's words ask for what it does, except the challenger, by
the global Second opinion rule; the brief never adds a
review the loop's tiers would not.

Show it. Start the reply with two lines, then go on in the same reply, without waiting:

    I read this as: <goal and what they are after, one line>.
    Route: <where it goes>; assumed: <what you took for granted, or none>.

The two lines are how the owner catches a misreading at once. Ask a question first only when the
answer is needed now: two readings would lead to different work that costs a lot or cannot be
undone. Otherwise take the conservative reading and mark it "assumed". A quick lookup (one fact, one
file, one command) gets the answer and no brief.
A slash command the owner typed is its own route: no brief, no two lines.
