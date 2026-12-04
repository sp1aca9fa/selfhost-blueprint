// Tests for tools/settings-tighten.mjs: per table row one planted loosening (exit 1, path named) and
// one tightening control (exit 0); both directions exit 1 for the unknown rows. Fixtures are the
// template's settings with one change each, so the table is also checked against the template (L10).
//   node --test tools/settings-tighten.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare } from './settings-tighten.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TPL = readFileSync(join(REPO, 'templates/.claude/settings.json'), 'utf8');
const W52 = readFileSync(join(REPO, 'docs/user-settings-sandbox.json'), 'utf8');
const mod = (f, from = TPL) => { const s = JSON.parse(from); f(s); return JSON.stringify(s); };
const P = (s) => s.permissions, S = (s) => s.sandbox, N = (s) => s.sandbox.network;
const ASK = mod((s) => { P(s).ask = ['Bash(rm:*)']; P(s).allow = ['Bash(npm test)', 'Read(./x)']; P(s).defaultMode = 'acceptEdits'; });
const LOOSE = mod((s) => Object.assign(S(s), { enabled: false, failIfUnavailable: false, allowUnsandboxedCommands: true, excludedCommands: ['docker'] }));
const MORE = mod((s) => { N(s).deniedDomains = ['evil.example.com']; s.hooks = { Stop: [] }; s.model = 'opus'; });
const NOENV = mod((s) => { delete s.env; });
// A project file that has an env of its own (the template has none since W86's user-only env).
const WITHENV = mod((s) => { s.env = { pnpm_config_store_dir: '/home/<user>/.cache/claude-session/pnpm-store' }; });

// [name, change, exit code, a line the output holds, the old file (default: the template)]
const CASES = [
  ['deny removed', (s) => P(s).deny.shift(), 1, 'loosens permissions.deny removed "Bash(git push:*)"'],
  ['deny added', (s) => P(s).deny.push('Bash(curl:*)'), 0, 'tightens permissions.deny added "Bash(curl:*)"'],
  ['deny key removed', (s) => delete P(s).deny, 1, 'loosens permissions.deny removed "Read(**/.env)"'],
  ['L1 deny reworded', (s) => { P(s).deny[0] = 'Bash(git  push:*)'; }, 1, 'loosens permissions.deny removed "Bash(git push:*)"'],
  ['L1 deny moved to ask', (s) => { P(s).ask = [P(s).deny.shift()]; }, 1, 'loosens permissions.deny removed "Bash(git push:*)"'],
  ['ask added', (s) => P(s).ask.push('Read(./y)'), 0, 'tightens permissions.ask added "Read(./y)"', ASK],
  ['ask removed', (s) => { P(s).ask = []; }, 1, 'loosens permissions.ask removed "Bash(rm:*)"', ASK],
  ['allow added', (s) => P(s).allow.push('Bash(curl:*)'), 1, 'loosens permissions.allow added "Bash(curl:*)"', ASK],
  ['allow removed', (s) => P(s).allow.pop(), 0, 'tightens permissions.allow removed "Read(./x)"', ASK],
  ['allow key removed', (s) => delete P(s).allow, 0, 'settings-tighten: only tightens, 2 changes', ASK],
  ['defaultMode changed', (s) => { P(s).defaultMode = 'plan'; }, 1, 'unknown permissions.defaultMode changed "acceptEdits" -> "plan"', ASK],
  ['defaultMode removed', (s) => delete P(s).defaultMode, 1, 'unknown permissions.defaultMode removed "acceptEdits"', ASK],
  ['enabled off', (s) => { S(s).enabled = false; }, 1, 'unknown sandbox.enabled changed true -> false'],
  ['enabled on (unverified)', (s) => { S(s).enabled = true; }, 1, 'unknown sandbox.enabled changed false -> true', LOOSE],
  ['excludedCommands added', (s) => S(s).excludedCommands.push('docker'), 1, 'unknown sandbox.excludedCommands changed [] -> ["docker"]'],
  ['excludedCommands removed (unverified)', (s) => { S(s).excludedCommands = []; }, 1, 'unknown sandbox.excludedCommands changed', LOOSE],
  ['failIfUnavailable off', (s) => { S(s).failIfUnavailable = false; }, 1, 'loosens sandbox.failIfUnavailable changed true -> false'],
  ['failIfUnavailable removed', (s) => delete S(s).failIfUnavailable, 1, 'loosens sandbox.failIfUnavailable removed true'],
  ['failIfUnavailable on', (s) => { S(s).failIfUnavailable = true; }, 0, 'tightens sandbox.failIfUnavailable changed false -> true', LOOSE],
  ['L2 failIfUnavailable "true"', (s) => { S(s).failIfUnavailable = 'true'; }, 1, 'unknown sandbox.failIfUnavailable changed false -> "true"', LOOSE],
  ['allowUnsandboxed on', (s) => { S(s).allowUnsandboxedCommands = true; }, 1, 'loosens sandbox.allowUnsandboxedCommands changed false -> true'],
  ['allowUnsandboxed removed', (s) => delete S(s).allowUnsandboxedCommands, 1, 'loosens sandbox.allowUnsandboxedCommands removed false'],
  ['allowUnsandboxed off', (s) => { S(s).allowUnsandboxedCommands = false; }, 0, 'tightens sandbox.allowUnsandboxedCommands changed true -> false', LOOSE],
  ['L2 allowUnsandboxed 0', (s) => { S(s).allowUnsandboxedCommands = 0; }, 1, 'unknown sandbox.allowUnsandboxedCommands changed true -> 0', LOOSE],
  ['failIfUnavailable from "yes" (the old file may have been skipped)', (s) => { S(s).failIfUnavailable = true; }, 1, 'unknown sandbox.failIfUnavailable changed "yes" -> true', mod((s) => { S(s).failIfUnavailable = 'yes'; })],
  ['allowedDomains removed', (s) => N(s).allowedDomains.splice(1, 1), 0, 'tightens sandbox.network.allowedDomains removed "github.com"'],
  ['allowedDomains added', (s) => N(s).allowedDomains.push('api.example.com'), 1, 'loosens sandbox.network.allowedDomains added "api.example.com"'],
  ['L5 allowedDomains narrower', (s) => { N(s).allowedDomains[2] = 'api.github.com'; }, 1, 'loosens sandbox.network.allowedDomains added "api.github.com"'],
  ['allowedDomains emptied', (s) => { N(s).allowedDomains = []; }, 1, 'unknown sandbox.network.allowedDomains emptied'],
  ['allowedDomains key removed', (s) => delete N(s).allowedDomains, 1, 'unknown sandbox.network.allowedDomains removed (key)'],
  ['deniedDomains added', (s) => N(s).deniedDomains.push('*.evil.example.com'), 0, 'tightens sandbox.network.deniedDomains added "*.evil.example.com"'],
  ['deniedDomains malformed', (s) => N(s).deniedDomains.push('http://evil.example.com'), 1, 'unknown sandbox.network.deniedDomains added "http://evil.example.com"'],
  ['deniedDomains removed', (s) => { N(s).deniedDomains = []; }, 1, 'loosens sandbox.network.deniedDomains removed "evil.example.com"', MORE],
  ['allowWrite removed', (s) => S(s).filesystem.allowWrite.pop(), 0, 'tightens sandbox.filesystem.allowWrite removed "~/.cache/claude-go"'],
  ['allowWrite added', (s) => S(s).filesystem.allowWrite.push('~'), 1, 'loosens sandbox.filesystem.allowWrite added "~"'],
  ['hooks added', (s) => { s.hooks = { Stop: [] }; }, 1, 'unknown hooks added {"Stop":[]}'],
  ['hooks changed', (s) => { s.hooks.Stop.push({ hooks: [] }); }, 1, 'unknown hooks changed', MORE],
  ['hooks removed', (s) => delete s.hooks, 1, 'unknown hooks removed', MORE],
  ['L4 unknown key added', (s) => { s.env = { HTTPS_PROXY: 'x' }; }, 1, 'unknown env added {"HTTPS_PROXY":"x"}', NOENV],
  // The template's cache env (W86): a value moved back to a cache the owner runs is never tighten-only.
  ['env key added', (s) => { s.env.HTTPS_PROXY = 'x'; }, 1, 'unknown env.HTTPS_PROXY added "x"', WITHENV],
  ['env cache moved', (s) => { s.env.pnpm_config_store_dir = '/home/<user>/.local/share/pnpm/store'; }, 1, 'unknown env.pnpm_config_store_dir changed', WITHENV],
  ['L4 unknown nested key', (s) => { S(s).autoAllowBashIfSandboxed = false; }, 1, 'unknown sandbox.autoAllowBashIfSandboxed added false'],
  ['L4 misspelt key', (s) => { P(s).denny = ['Bash(curl:*)']; }, 1, 'unknown permissions.denny added ["Bash(curl:*)"]'],
  ['unchanged unknown key ignored', (s) => P(s).deny.push('Bash(curl:*)'), 0, 'settings-tighten: only tightens, 1 changes', MORE],
  ['L11 dotted key', (s) => { s['permissions.deny'] = ['Bash(curl:*)']; }, 1, 'unknown ["permissions.deny"] added ["Bash(curl:*)"]'],
  ['list changes type', (s) => { P(s).deny = 'Bash(curl:*)'; }, 1, 'unknown permissions.deny changed'],
  ['container changes type', (s) => { s.sandbox = []; }, 1, 'unknown sandbox changed'],
  ['non-string entry', (s) => P(s).deny.push(5), 1, 'unknown permissions.deny added 5'],
  ...['Bash(rm:*', 'Bash(rm:*)\n', 'Fetch(x)', 'Bash(()', 'Bash()', ' Read(x)'].map((r) => [`malformed rule ${JSON.stringify(r)}`, (s) => P(s).deny.push(r), 1, `unknown permissions.deny added ${JSON.stringify(r)}`]),
  // G40 Q2: a deny or ask naming a review tool or the rules it reads is unknown, any case.
  ...['Read(./CLAUDE.md)', 'Read(**/agents/**)', 'Edit(docs/agents.md)', 'Read(~/.claude/commands/**)', 'Bash(node tools/drill.mjs:*)',
    'Read(private/global-actions.md)', 'Write(.agent-runs/**)', 'Bash(node templates/ops/process-check.mjs:*)', 'Read(./Claude.MD)', 'Read(claude/**)']
    .map((r) => [`G40 Q2 review-tool deny ${JSON.stringify(r)}`, (s) => P(s).deny.push(r), 1, `unknown permissions.deny added ${JSON.stringify(r)}`]),
  ['G40 Q2 review-tool ask', (s) => P(s).ask.push('Read(./CLAUDE.local.md)'), 1, 'unknown permissions.ask added "Read(./CLAUDE.local.md)"', ASK],
  ['G40 Q2 a plain deny beside one still tightens', (s) => { P(s).deny.push('Bash(curl:*)', 'Read(tools/**)'); }, 1, 'tightens permissions.deny added "Bash(curl:*)"'],
  ['G40 Q2 counts only the review-tool line', (s) => { P(s).deny.push('Bash(curl:*)', 'Read(tools/**)'); }, 1, 'settings-tighten: not tighten-only, 1 lines'],
  ['order and duplicates ignored', (s) => { P(s).deny.reverse(); P(s).deny.push(P(s).deny[0]); }, 0, 'settings-tighten: no setting changed'],
  ['mixed counts only the bad lines', (s) => { P(s).deny.push('Bash(curl:*)'); P(s).allow = ['Bash(curl:*)']; }, 1, 'settings-tighten: not tighten-only, 1 lines'],
];

describe('settings-tighten: the key-direction table', () => {
  for (const [name, f, code, line, from = TPL] of CASES) {
    it(name, () => {
      const r = compare(from, mod(f, from));
      assert.equal(r.code, code, r.text);
      assert.ok(r.text.split('\n').includes(line) || r.text.split('\n').some((l) => l.startsWith(line)), r.text);
    });
  }
});

describe('settings-tighten: files and parsing', () => {
  const bad = (name, oldT, newT, line) => it(name, () => {
    const r = compare(oldT, newT);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.text.includes(line), r.text);
  });
  it('L10 the template and the W52 file against themselves', () => {
    for (const t of [TPL, W52]) assert.deepEqual(compare(t, t), { code: 0, text: 'settings-tighten: no setting changed' });
  });
  bad('L7 file added', null, TPL, 'unknown file added\nsettings-tighten: not tighten-only, 1 lines');
  bad('L7 file removed', TPL, null, 'unknown file removed');
  bad('both none', null, null, 'error: both sides are none');
  bad('L3 duplicate key at the top', TPL, '{"permissions":{"deny":[]},"permissions":{"deny":["Bash(x)"]}}', 'duplicate key "permissions"');
  bad('L3 duplicate key, escaped, at depth', TPL, '{"permissions":{"deny":[],"d\\u0065ny":["Bash(x)"]}}', 'duplicate key "deny"');
  bad('__proto__ as a key', TPL, TPL.replace('{', '{"__proto__": {"permissions": {"allow": ["Bash(*)"]}},'), 'unknown __proto__ added');
  bad('a comment', TPL, `// x\n${TPL}`, 'new: not JSON');
  bad('a BOM', `﻿${TPL}`, TPL, 'old: starts with a BOM');
  bad('a trailing comma', TPL, TPL.replace('"Write(./.claude/**)"', '"Write(./.claude/**)",'), 'new: not JSON');
  bad('top level not an object', TPL, '[]', 'the top level is not an object');
  bad('a file over 256 KiB', TPL, mod((s) => P(s).deny.push(...Array.from({ length: 9000 }, (_, i) => `Bash(never-${i}-${'x'.repeat(20)}:*)`))), 'new: over 256 KiB');
});

describe('settings-tighten: the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tighten-test-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const f = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const old = f('old.json', TPL), tight = f('tight.json', mod((s) => P(s).deny.push('Bash(curl:*)')));
  const loose = f('loose.json', mod((s) => P(s).deny.shift()));
  const cli = (...args) => spawnSync(process.execPath, [join(REPO, 'tools/settings-tighten.mjs'), ...args], { encoding: 'utf8' });
  it('exit 0 only on a tightening; exit 1 on a loosening', () => {
    assert.equal(cli('--old', old, '--new', tight).status, 0);
    const r = cli('--old', old, '--new', loose);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^loosens permissions\.deny removed "Bash\(git push:\*\)"$/m);
  });
  it('none on one side is a file added', () => {
    const r = cli('--old', 'none', '--new', tight);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^unknown file added$/m);
  });
  it('usage errors: none on both sides, a missing flag, an unknown flag, a repeated flag', () => {
    for (const args of [['--old', 'none', '--new', 'none'], ['--old', old], ['--old', old, '--neu', tight], ['--old', old, '--old', tight]]) {
      const r = cli(...args);
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /^usage:/);
    }
  });
  it('a missing path exits 1', () => {
    const r = cli('--old', old, '--new', join(dir, 'nope.json'));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /settings-tighten: error: .*ENOENT/);
  });
});
