// vm-parity gap 2 (T11, F-10): Claude's VM reads the owner's global rules from root's copy of
// private/claude-global/global-rules.md at its pin; the PC's ~/.claude/CLAUDE.md is the source. This test fails on any
// byte of drift between the two, so a rules change on the PC that was not copied, committed and pushed is caught at
// the next CHECKS run. Paths: CLAUDE_VM_RULES_PC and CLAUDE_VM_RULES_COPY override them (tests below use temp files).
// Either file absent or unreadable (a cloud task, CI, a clone without private/): skipped with the reason, never a pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DRIFT = 'global rules drift: ~/.claude/CLAUDE.md and private/claude-global/global-rules.md differ; the PC\'s file is the source: copy it over, commit private, push';

// { skip: <reason> } when a file cannot be read, else { same: bool, at: first differing byte or -1 }
function compare(pc, copy) {
  const got = [];
  for (const p of [pc, copy]) {
    try {
      got.push(fs.readFileSync(p));
    } catch (e) {
      return { skip: `${p}: ${e.code || e.message}` };
    }
  }
  const [a, b] = got;
  if (a.equals(b)) return { same: true, at: -1 };
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return { same: false, at: i };
}

test('global rules (vm-parity T11): the PC\'s ~/.claude/CLAUDE.md and private/claude-global/global-rules.md are byte-equal', (t) => {
  const pc = process.env.CLAUDE_VM_RULES_PC || join(homedir(), '.claude', 'CLAUDE.md');
  const copy = process.env.CLAUDE_VM_RULES_COPY || join(REPO, 'private', 'claude-global', 'global-rules.md');
  const r = compare(pc, copy);
  if (r.skip) return t.skip(`not compared: ${r.skip}`);
  assert.ok(r.same, `${DRIFT} (first difference at byte ${r.at})`);
});

test('global rules (vm-parity T11): one changed byte, a missing byte or an unreadable file is caught, never a pass', () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'claude-vm-rules-'));
  try {
    const a = join(d, 'a'), b = join(d, 'b');
    fs.writeFileSync(a, '- Minimize token usage\n- Avoid emoji\n');
    fs.writeFileSync(b, '- Minimize token usage\n- Avoid emoji\n');
    assert.deepEqual(compare(a, b), { same: true, at: -1 });
    fs.writeFileSync(b, '- Minimize token usage\n- Avoid emojI\n');
    assert.deepEqual(compare(a, b), { same: false, at: 35 });
    fs.writeFileSync(b, '- Minimize token usage\n- Avoid emoji');
    assert.deepEqual(compare(a, b), { same: false, at: 36 });
    fs.writeFileSync(b, '');
    assert.equal(compare(a, b).same, false);
    assert.match(compare(a, join(d, 'gone')).skip, /gone: ENOENT$/);
    assert.match(compare(d, b).skip, /: EISDIR$/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
