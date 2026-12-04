// The shared commands and agents never split a code span across lines (W82): a command pasted from
// one line must be the whole command. Outside ``` fences, every line has an even number of backticks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function splitSpans(text) {
  const out = [];
  let fence = false;
  text.split("\n").forEach((line, i) => {
    if (/^\s*```/.test(line)) { fence = !fence; return; }
    if (!fence && (line.match(/`/g) || []).length % 2 === 1) out.push(i + 1);
  });
  return out;
}

test("splitSpans: finds a span left open at the end of a line, ignores fences", () => {
  assert.deepEqual(splitSpans("a `b` c\nd `e\nf` g"), [2, 3]);
  assert.deepEqual(splitSpans("```\nx `y\n```\nz"), []);
});

test("claude/commands and claude/agents: no code span crosses a line", () => {
  const bad = [];
  for (const dir of ["claude/commands", "claude/agents"]) {
    for (const f of fs.readdirSync(path.join(root, dir)).filter((n) => n.endsWith(".md"))) {
      const rel = `${dir}/${f}`;
      for (const n of splitSpans(fs.readFileSync(path.join(root, rel), "utf8"))) bad.push(`${rel}:${n}`);
    }
  }
  assert.deepEqual(bad, [], "rewrap so each code span sits on one line");
});
