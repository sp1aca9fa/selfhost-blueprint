#!/usr/bin/env node
// Agent slug gate (W103): a Claude Code PreToolUse hook on the Agent tool that refuses an agent
// start whose description does not begin `<slug>: ` (`/build` section 5 step 4), so
// tools/spend-view.mjs can count spend per task. Wired once per machine in ~/.claude/settings.json
// (hooks.PreToolUse, matcher `Agent|Task`, command `node <blueprint>/tools/agent-slug-gate.mjs`);
// docs/claude-setup.md "Agent slug gate" says how.
//
// Input: the hook JSON on stdin (tool_name, tool_input.description, ...).
// Output: exit 0 lets the call through; exit 2 with a message on stderr refuses it, and Claude Code
// hands the message to Claude, which retries with a prefix.
//
// Rules:
// - Only tool_name `Agent` or `Task` is judged; any other tool: allow.
// - A description matching SLUG (the same pattern build.md names) passes.
// - A fork (subagent_type `fork`) is judged like any other agent: its runs count too.
// - Any error or bad input: allow. This gate counts spend; it is no security guard, and a broken
//   gate must never stop work.

import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const SLUG = /^[a-z0-9][a-z0-9-]*: /;

export function judge(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.tool_name !== 'Agent' && input.tool_name !== 'Task') return null;
  const d = input.tool_input && input.tool_input.description;
  if (typeof d !== 'string') return null;
  if (SLUG.test(d)) return null;
  return `agent-slug-gate (W103): the description must start "<slug>: " (lowercase letters, digits and '-', then ': '), `
    + `the task's slug, or a short topic slug outside /build, e.g. "w103: review the hook". Got: ${JSON.stringify(d.slice(0, 80))}. `
    + 'Retry with the prefix.';
}

async function main() {
  let raw = '';
  try {
    for await (const chunk of process.stdin) raw += chunk;
    const refusal = judge(JSON.parse(raw));
    if (refusal) { process.stderr.write(refusal + '\n'); return 2; }
  } catch { /* allow */ }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, () => { process.exitCode = 0; });
}
