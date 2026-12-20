#!/usr/bin/env bash
# GitHub CI's verdict on one commit of this repo, as one word (docs/setup.md "Updates"):
#
#   ops/ci-status.sh <full 40-character commit sha>
#   ops/ci-status.sh --process <sha>   two words: CI's, then the process job's (below)
#
#   success   the CI job's run (named exactly `check`, from main's own run of ci.yml) concluded
#             success, and every counted run completed and concluded success, neutral or skipped
#   failure   a completed counted run concluded anything else (failure, cancelled, timed out, ...)
#   pending   a counted run is not completed yet, or no `check` run concluded success: none yet, CI
#             renamed or removed, or `check` skipped or neutral, which means CI did not test the
#             commit, or a green `check` but no run of main's own ci.yml that ended in success
#             (the 24-hour alert says so)
#   unknown   no answer to trust: the remote is not github.com, the sha is not a full sha, curl
#             failed, GitHub answered an error (a rate limit too) or something unreadable
#
# Counted: every check run except the process job, dropped by its exact name in the code below, so
# it can never stand in for CI nor turn CI's word red (docs/ci.md, "Process check"). The name stays
# on one line of this file: the server check before that job lands counts the lines holding it.
#
# Any workflow on any branch can name a job `check`, and GitHub lists it on the commit all the same.
# So a success is confirmed by a second request: the workflow runs of a push to main on this commit.
# Only a check run of such a run of ci.yml counts as CI's success, and only one of process.yml as the
# process job's, and only once that run itself ended in success: a check can be posted by the API into
# another run's suite; a run's own result cannot, as far as we know (not tried). Without one the word is `pending` (CI) or `missing`
# (process). The other words need no confirming, whatever the origin: a running one holds the update,
# a red one ends it for this commit (update-server.sh alerts and waits for a newer push).
#
# With --process, a second word judges only the runs with that exact name, from the same answer:
#   success   every such run concluded success
#   failure   one concluded anything but success, skipped or neutral (failure, cancelled, ...)
#   pending   one is not completed yet
#   missing   none, or some skipped or neutral and none failed or running: no run judged it all
#   unknown   CI's word is unknown, or more runs than the page shows and none of them failed
#
# The update script (ops/update-server.sh --auto) installs a commit only on `success` (and, where
# the repo runs the process job, on `success success`); anything else never counts as green.
# Check runs (GitHub Actions) are the signal; the older commit status API is not read. No token:
# the repo is public (60 calls an hour per address unauthenticated; one call, two for a commit that
# looks green). It never prints GitHub's answer, only the words; it always exits 0.
set -uo pipefail

both=0
if [ "${1:-}" = --process ]; then
  both=1
  shift
fi

say() {
  if [ "$both" = 1 ]; then echo "$1 ${2:-unknown}"; else echo "$1"; fi
  exit 0
}

sha="${1:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || say unknown

cd "$(dirname "${BASH_SOURCE[0]}")/.." || say unknown
url="$(git remote get-url origin 2>/dev/null)" || say unknown
# git@github.com:o/r(.git), ssh://git@github.com[:22]/o/r(.git), https://[user@]github.com/o/r(.git)
re='^(git@github\.com:|ssh://git@github\.com(:22)?/|https://([^/@]+@)?github\.com/)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/?$'
[[ "$url" =~ $re ]] || say unknown
owner="${BASH_REMATCH[4]}"
repo="${BASH_REMATCH[5]%.git}"
# Not "." or ".." (curl would resolve them out of the path).
[[ "$owner" =~ ^\.*$ || "$repo" =~ ^\.*$ ]] && say unknown

body="$(mktemp)" || say unknown
trap 'rm -f "$body" "${main_runs:-}"' EXIT
main_runs="$(mktemp)" || say unknown
# ask <path and query> <file>: GitHub's answer into the file. A renamed repo answers with a
# redirect: followed (https only, at most 3); the code checked is the final answer's.
ask() {
  local code
  code="$(curl -s -m 20 -L --max-redirs 3 --proto-redir =https -o "$2" -w '%{http_code}' \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    "https://api.github.com/repos/$owner/$repo/$1" 2>/dev/null)" || return 1
  [ "$code" = 200 ]
}
ask "commits/$sha/check-runs?per_page=100" "$body" || say unknown

# Reads the answer with node (the server has no jq). Order matters: one failed run is a failure
# even while others still run; runs beyond the 100 on this page leave the verdict unknown unless
# a visible one failed. The page checks use every run; only the verdict drops the process job, and
# only on an exact match (a run with no name, or any other name, is counted).
# Given a second file, the workflow runs of a push to main on this commit, it also confirms the
# green words: a check run and the workflow run it belongs to share one check suite, and that run
# itself ended in success. The fields are checked here too, not only asked for in the query; a path
# may carry the ref after an @. A list it cannot read, or one longer than its page, is unknown.
verdict() {
  node -e '
    const fs = require("node:fs");
    const PROCESS_JOB = "process-check";
    const CI_JOB = "check";
    let out = "unknown";
    let proc = "unknown";
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const runs = j && j.check_runs;
      const total = j && j.total_count;
      if (Array.isArray(runs) && Number.isInteger(total) && total >= runs.length) {
        const ok = new Set(["success", "neutral", "skipped"]);
        const valid = runs.every((r) => r && typeof r === "object" && typeof r.status === "string");
        if (valid) {
          const counted = runs.filter((r) => r.name !== PROCESS_JOB);
          const tested = counted.some((r) => r.name === CI_JOB && r.conclusion === "success");
          if (counted.some((r) => r.status === "completed" && !ok.has(r.conclusion))) out = "failure";
          else if (counted.some((r) => r.status !== "completed")) out = "pending";
          else if (total > runs.length) out = "unknown";
          else if (!tested) out = "pending";
          else out = "success";
          // The process job alone, by the same exact name. Skipped or neutral is not a pass here.
          const own = runs.filter((r) => r.name === PROCESS_JOB);
          if (own.some((r) => r.status === "completed" && !ok.has(r.conclusion))) proc = "failure";
          else if (own.some((r) => r.status !== "completed")) proc = "pending";
          else if (total > runs.length) proc = "unknown";
          else if (own.length > 0 && own.every((r) => r.conclusion === "success")) proc = "success";
          else proc = "missing";
          if (process.argv[2] && out === "success") {
            const m = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
            if (m.total_count !== m.workflow_runs.length) throw new Error("not the whole list");
            const ofMain = (job, workflow) => {
              const suites = m.workflow_runs
                .filter((w) => w.event === "push" && w.head_branch === "main")
                .filter((w) => w.status === "completed" && w.conclusion === "success")
                .filter((w) => w.head_sha === process.argv[3] && Number.isInteger(w.check_suite_id))
                .filter((w) => String(w.path).split("@")[0] === ".github/workflows/" + workflow)
                .map((w) => w.check_suite_id);
              return runs.some(
                (r) => r.name === job && r.conclusion === "success" && suites.includes(r.check_suite?.id),
              );
            };
            if (!ofMain(CI_JOB, "ci.yml")) out = "pending";
            if (proc === "success" && !ofMain(PROCESS_JOB, "process.yml")) proc = "missing";
          }
        }
      }
    } catch {
      out = "unknown";
      proc = "unknown";
    }
    console.log(out + " " + proc);
  ' "$@" 2>/dev/null
}
# judge [<file>]: sets the two words.
judge() {
  local words re_words='^(success|failure|pending|unknown) (success|failure|pending|missing|unknown)$'
  words="$(verdict "$body" "$@")"
  [[ "$words" =~ $re_words ]] || say unknown unknown
  word="${BASH_REMATCH[1]}"
  proc="${BASH_REMATCH[2]}"
  # An unknown CI word leaves nothing to trust in the process word either.
  [ "$word" != unknown ] || say unknown unknown
}

judge
if [ "$word" = success ]; then
  ask "actions/runs?event=push&branch=main&head_sha=$sha&per_page=100" "$main_runs" || say unknown unknown
  judge "$main_runs" "$sha"
fi
say "$word" "$proc"
