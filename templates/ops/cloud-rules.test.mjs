// Tests for GitHub's rule on the public repos and its daily watch (docs/claude-vm.md): cloud-rule.json against a
// trimmed copy of GitHub's own schema (cloud-rules.schema.json), check-rules.py with GitHub's answers given by
// the test (DRIVER replaces urllib's urlopen, so the script itself has no address to override), and
// cloud-rules-check.sh on a fake root with a fake clock, runuser and curl. Nothing here reaches GitHub.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const json = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const RULE = json(join(VM, 'cloud-rule.json'));
const SCHEMA = json(join(OPS, 'cloud-rules.schema.json'));
const REPOS = ['sp1aca9fa/selfhost-blueprint', 'sp1aca9fa/saku', 'sp1aca9fa/tora-v2'];
const [BP, SAKU, TORA] = REPOS;
const LIMIT = 'disconnect GitHub at claude.ai/customize/connectors';
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- cloud-rule.json ---
// The few JSON Schema words GitHub's copy uses. A property the schema does not name is an error: GitHub would
// drop a misspelled one without a word.
function errors(s, x, at = '$') {
  if (s.$ref) return errors(s.$ref.slice(2).split('/').reduce((o, k) => o[k], SCHEMA), x, at);
  if (x === null) return s.nullable ? [] : [`${at}: null`];
  if (s.oneOf) return s.oneOf.filter((o) => !errors(o, x, at).length).length === 1 ? [] : [`${at}: not one of the rules`];
  const kind = Array.isArray(x) ? 'array' : Number.isInteger(x) ? 'integer' : typeof x;
  if (s.type && s.type !== kind) return [`${at}: ${kind}, not ${s.type}`];
  const out = s.enum && !s.enum.includes(x) ? [`${at}: ${x} is not allowed`] : [];
  if (kind === 'array') x.forEach((v, i) => out.push(...errors(s.items, v, `${at}[${i}]`)));
  if (kind === 'object') {
    for (const k of s.required ?? []) if (!(k in x)) out.push(`${at}.${k}: missing`);
    for (const [k, v] of Object.entries(x)) out.push(...(s.properties?.[k] ? errors(s.properties[k], v, `${at}.${k}`) : [`${at}.${k}: unknown`]));
  }
  return out;
}
const BYPASS = [{ actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' }];
// What is wrong with a rule file: the schema, then what this rule must be (plan of A79, 1.1).
function wrong(rule) {
  const out = errors(SCHEMA, rule);
  const same = (a, b) => { try { assert.deepEqual(a, b); return true; } catch { return false; } };
  if (!same(rule.bypass_actors, BYPASS)) out.push('bypass');
  if (rule.target !== 'branch' || rule.enforcement !== 'active') out.push('target or enforcement');
  if (!same(rule.conditions, { ref_name: { include: ['~ALL'], exclude: ['refs/heads/claude/**/*'] } })) out.push('branches');
  if (!same(rule.rules, [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }])) out.push('rules');
  return out;
}

test('cloud-rule.json: fits GitHub\'s schema, covers every branch but claude/, and only deploy keys pass it', () => {
  assert.deepEqual(wrong(RULE), []);
  const cases = [
    [(x) => { x.bypass_actors = [{ actor_id: 1, actor_type: 'User', bypass_mode: 'always' }]; }, 'bypass'],
    [(x) => { x.bypass_actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; }, 'bypass'],
    [(x) => { x.bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }, 'bypass'],
    [(x) => { delete x.bypass_actors; }, 'bypass'],
    [(x) => { x.bypass_actors[0].actor_type = 'Admin'; }, '$.bypass_actors[0].actor_type: Admin is not allowed'],
    [(x) => { x.bypass_actor = x.bypass_actors; }, '$.bypass_actor: unknown'],
    [(x) => { x.rules[1].parameters = {}; }, '$.rules[1]: not one of the rules'],
    [(x) => { delete x.enforcement; }, '$.enforcement: missing'],
    [(x) => { x.conditions.ref_name.exclude.push('refs/heads/pc/**/*'); }, 'branches'],
    [(x) => { x.rules.pop(); }, 'rules'],
  ];
  for (const [change, want] of cases) {
    const x = clone(RULE);
    change(x);
    assert.ok(wrong(x).includes(want), `${want}: ${wrong(x)}`);
  }
});

// --- check-rules.py ---
// GitHub's answers: { path: [status, body, headers] }, a body given as text is sent as it is; 'timeout', 'down' and 'cut' raise.
const DRIVER = `import email.message, http.client, io, json, os, sys, urllib.error, urllib.request
ans = json.load(open(os.environ['FAKE'] + '/answers.json'))
class Answer(io.BytesIO):
    status = 200
def urlopen(req, data=None, timeout=None, **kw):
    req = urllib.request.Request(req) if isinstance(req, str) else req
    with open(os.environ['FAKE'] + '/asked', 'a') as f:
        f.write(json.dumps([req.get_method(), req.full_url, sorted(k.lower() for k in req.headers), bool(timeout)]) + '\\n')
    host = 'https://api.github.com/'
    assert req.full_url.startswith(host), req.full_url
    a = ans.get(req.full_url[len(host):].split('?')[0], [404, {'message': 'Not Found'}])
    if a == 'timeout': raise TimeoutError('timed out')
    if a == 'down': raise urllib.error.URLError('no route')
    if a == 'cut': raise http.client.IncompleteRead(b'[')
    if a == 'crash': raise RuntimeError('a bug')
    body = (a[1] if isinstance(a[1], str) else json.dumps(a[1])).encode()
    if a[0] == 200: return Answer(body)
    h = email.message.Message()
    for k, v in (a[2] if len(a) > 2 else {}).items(): h[k] = v
    raise urllib.error.HTTPError(req.full_url, a[0], 'x', h, io.BytesIO(body))
urllib.request.urlopen = urlopen
script = sys.argv[1]
sys.argv = sys.argv[1:]
import runpy
runpy.run_path(script, run_name='__main__')
`;
const WHEN = '2026-12-21T10:00:00Z', WHEN2 = '2026-12-25T03:04:05Z';
const held = (id) => ['creation', 'update', 'deletion'].map((type) => ({ type, ruleset_source_type: 'Repository', ruleset_source: 'x', ruleset_id: id }));
// One repo as GitHub shows it without a login when the rule is on: no bypass list.
function healthy(slug, when = WHEN) {
  const { bypass_actors, ...shown } = clone(RULE);
  const set = { id: 42, source_type: 'Repository', source: slug, ...shown, created_at: when, updated_at: when };
  const p = `repos/${slug}`;
  return {
    [p]: [200, { full_name: slug, default_branch: 'main' }],
    [`${p}/rulesets`]: [200, [{ id: 42, name: set.name, target: 'branch', enforcement: 'active' }, { id: 7, name: 'another', enforcement: 'active' }]],
    [`${p}/rulesets/42`]: [200, set],
    [`${p}/rules/branches/main`]: [200, held(42)],
    [`${p}/rules/branches/other/probe`]: [200, held(42)],
    [`${p}/rules/branches/claude/probe/x`]: [200, []],
  };
}

let T, ROOT, FAKE, BIN;
const f = (p) => join(FAKE, p), st = (p) => join(ROOT, 'var/lib/selfhost-box', p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const sent = () => read(f('sent'));
const T0 = Date.parse('2026-12-21T12:45:00Z') / 1000;
const now = () => Number(read(f('clock')));
const tick = (h) => w(f('clock'), `${now() + h * 3600}\n`);
// The three repos' answers, then one change.
function github(change = () => {}, when = {}) {
  const a = Object.assign({}, ...REPOS.map((s) => healthy(s, when[s])));
  change(a);
  w(f('answers.json'), JSON.stringify(a));
}
const FAKES = {
  id: 'echo "${FAKE_UID:-0}"',
  date: 'for a; do case "$a" in -d*) exec /usr/bin/date "$@" ;; esac; done; exec /usr/bin/date -d "@$(cat "$FAKE/clock")" "$@"',
  // Runs the real script under DRIVER as whoever runs the test: the last argument is its path.
  runuser: `echo "runuser $*" >>"$FAKE/runuser"; [ ! -f "$FAKE/runuser-fail" ] || { echo "runuser: user nobody does not exist" >&2; exit 1; }
exec /usr/bin/python3 -I -B "$FAKE/driver.py" "\${@: -1}"`,
  curl: 'echo "curl $*" >>"$FAKE/curl.log"; [ ! -f "$FAKE/curl-fail" ] || exit 22; case "$*" in *http_code*) cat "$FAKE/curl-code" 2>/dev/null || printf 200 ;; esac; for a; do case "$a" in @*) cat "${a#@}" >>"$FAKE/sent" ;; esac; done',
};
beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'cloud-rules-'));
  [ROOT, FAKE, BIN] = ['root', 'fake', 'bin'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) { w(join(BIN, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(BIN, n), 0o755); }
  for (const c of 'bash env cat sed mkdir rm mv readlink dirname grep tr timeout mktemp ls'.split(' ')) fs.symlinkSync(which(c), join(BIN, c));
  w(join(ROOT, '.box-test-root'));
  w(join(ROOT, 'etc/selfhost-box/box.conf'), 'BOX_HC_UPDATES_URL=https://hc.example/ping/x\n');
  w(f('clock'), `${T0}\n`);
  w(f('driver.py'), DRIVER);
  conf(RULES_URL);
  github();
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const ENV = (extra) => ({ PATH: BIN, BOX_ROOT: ROOT, FAKE, TZ: 'UTC', LC_ALL: 'C', HOME: '/nonexistent', TMPDIR: T, ...extra });
const spawned = (p) => ({ code: p.status, out: p.stdout + p.stderr, last: p.stdout.trimEnd().split('\n').at(-1) });
const rules = (...args) => spawned(spawnSync('/usr/bin/python3', ['-I', '-B', f('driver.py'), join(VM, 'check-rules.py'), ...args], { encoding: 'utf8', env: ENV(), timeout: 60000 }));
const daily = (args = [], env = {}) => spawned(spawnSync(join(BIN, 'bash'), [join(VM, 'cloud-rules-check.sh'), ...args], { encoding: 'utf8', env: ENV(env), timeout: 60000 }));
const P = `repos/${SAKU}`;

test('check-rules: the rule on in all three: OK text, who may bypass never called OK, 6 calls per repo, no login sent', () => {
  const a = rules();
  assert.equal(a.code, 0, a.out);
  assert.equal(a.out, REPOS.map((s) => `${s}: rule: OK (main and every branch but claude/...; last changed ${WHEN})
${s}: who may bypass: NOT CHECKED here (the test push with the account key shows it)\n`).join('') +
    'check-rules: the rule is on in 3 of 3 repos; who may bypass was NOT checked\n');
  const asked = read(f('asked')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(asked.length, 18);
  for (const [method, url, headers, timeout] of asked) {
    assert.deepEqual([method, timeout], ['GET', true], url);
    assert.ok(!headers.some((h) => /auth|cookie|token/.test(h)), `${url}: ${headers}`);
  }
  assert.ok(asked.some(([, u]) => u === `https://api.github.com/${P}/rulesets?per_page=100`), 'a list longer than one page');
});

test('check-rules: named repos only; the date in any time zone; a bad name is refused before any call', () => {
  github((a) => { a[`${P}/rulesets/42`][1].updated_at = '2026-12-21T19:00:00.123+09:00'; });
  const a = rules(SAKU);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, new RegExp(`^${SAKU}: rule: OK \\(.*last changed ${WHEN}\\)$`, 'm'));
  assert.equal(a.last, 'check-rules: the rule is on in 1 of 1 repos; who may bypass was NOT checked');
  fs.rmSync(f('asked'));
  for (const bad of ['saku', '../x', 'a/b/c', 'a/b?c', '--off', '', 'a/..']) {
    const b = rules(bad);
    assert.equal(b.code, 2, `${bad}: ${b.out}`);
    assert.match(b.out, /usage/);
  }
  assert.equal(read(f('asked')), '');
});

test('check-rules: a rule missing, double, disabled or loosened fails, and says which repo and what', () => {
  const set = (fn) => (a) => fn(a[`${P}/rulesets/42`][1], a);
  const cases = [
    [(a) => { a[`${P}/rulesets`][1] = []; }, 'no such rule'],
    [(a) => { a[`${P}/rulesets`][1].shift(); }, 'no such rule'],
    [(a) => { a[`${P}/rulesets/42`] = [404, {}]; }, 'the rule is gone \\(404\\)'],
    [(a) => { a[`${P}/rulesets`][1].push({ id: 43, name: RULE.name, enforcement: 'active' }); }, '2 rules of this name'],
    [set((s) => { s.enforcement = 'disabled'; }), 'it is disabled'],
    [set((s) => { s.enforcement = 'evaluate'; }), 'it is evaluate'],
    [set((s) => { s.target = 'tag'; }), 'target is "tag", not "branch"'],
    [set((s) => { s.conditions.ref_name.include = ['~DEFAULT_BRANCH']; }), 'include is \\["~DEFAULT_BRANCH"\\], not \\["~ALL"\\]'],
    [set((s) => { s.conditions.ref_name.exclude.push('refs/heads/main'); }), 'exclude is \\["refs/heads/claude/\\*\\*/\\*", "refs/heads/main"\\], not \\["refs/heads/claude/\\*\\*/\\*"\\]'],
    [set((s) => { s.conditions.ref_name.exclude = ['refs/heads/**/*']; }), 'exclude is '],
    [set((s) => { s.conditions = null; }), 'include is \\[\\], not \\["~ALL"\\]; exclude is '], // GitHub's null: no branches named
    [set((s) => { s.rules = s.rules.filter((x) => x.type !== 'update'); }), 'rules is \\["creation", "deletion"\\], not \\["creation", "deletion", "update"\\]'],
    [set((s) => { s.rules[1].parameters = { update_allows_fetch_and_merge: true }; }), 'update_allows_fetch_and_merge is on'],
    [(a) => { a[`${P}/rules/branches/main`][1].pop(); }, 'main is held by \\["creation", "update"\\], not \\["creation", "deletion", "update"\\]'],
    [(a) => { a[`${P}/rules/branches/other/probe`][1] = []; }, 'other/probe is held by \\[\\], not '],
    [(a) => { a[`${P}/rules/branches/main`][1] = held(7); }, 'main is held by \\[\\], not '], // another rule's hold, with its own bypass list
    [(a) => { a[`${P}/rules/branches/claude/probe/x`][1] = held(42).slice(0, 1); }, 'claude/probe/x is held by \\["creation"\\], not \\[\\]'],
    [(a) => { a[P] = [404, {}]; }, 'the repo is gone \\(404\\)'],
    [(a) => { a[P][1].default_branch = 'claude/x'; }, 'default branch is "claude/x", not "main"'],
    [(a) => { a[P][1].full_name = 'someone/else'; }, 'name is "someone/else", not "sp1aca9fa/saku"'], // renamed: GitHub sends the old address on
  ];
  for (const [change, want] of cases) {
    github(change);
    const a = rules();
    assert.equal(a.code, 1, `${want}: ${a.out}`);
    assert.match(a.out, new RegExp(`^${SAKU}: FAIL: (.*; )?${want}`, 'm'));
    assert.equal(a.out.match(/: rule: OK /g).length, 2, a.out);
    assert.equal(a.last, `check-rules: FAIL in 1 of 3 repos: ${LIMIT} until it is back`);
  }
  // the same rule in another order, and a parameter that is off, are fine
  github(set((s) => { s.rules.reverse(); s.rules[1].parameters = { update_allows_fetch_and_merge: false }; }));
  assert.equal(rules().code, 0);
});

test('check-rules: no answer is never an OK and never a FAIL: the limit, 5xx, timeout, network, cut or odd JSON', () => {
  const at = (k, v) => (a) => { a[k] = v; };
  const cases = [
    [at(P, [403, {}, { 'x-ratelimit-remaining': '0' }]), "HTTP 403, GitHub's hourly limit"],
    [at(P, [429, {}, { 'x-ratelimit-remaining': '0' }]), "HTTP 429, GitHub's hourly limit"],
    [at(P, [403, {}]), 'HTTP 403$'],
    [at(`${P}/rulesets`, [500, {}]), 'HTTP 500'],
    [at(`${P}/rules/branches/main`, [502, 'x']), 'HTTP 502'],
    [at(P, 'timeout'), 'timeout'],
    [at(P, 'down'), 'no connection'],
    [at(P, 'cut'), 'no connection'],
    [at(P, [200, '{"default_branch": "ma']), 'unreadable answer'],
    [at(P, [200, []]), 'unreadable answer'],
    [at(P, [200, 'null']), 'unreadable answer'], // not a 404
    [at(`${P}/rulesets`, [200, {}]), 'unreadable answer'], // an empty object is not "no such rule"
    [at(`${P}/rulesets`, [200, ['x']]), 'unreadable answer'],
    [(a) => { a[`${P}/rulesets/42`][1].rules = null; }, 'unreadable answer'],
    [(a) => { delete a[`${P}/rulesets/42`][1].updated_at; }, 'unreadable answer'], // the only sign of an edited bypass list
    [(a) => { a[`${P}/rulesets/42`][1].updated_at = 'yesterday'; }, 'unreadable answer'],
    [(a) => { a[`${P}/rulesets/42`][1].updated_at = '2026-12-21T10:00:00'; }, 'unreadable answer'],
  ];
  for (const [change, want] of cases) {
    github(change);
    const a = rules();
    assert.equal(a.code, 3, `${want}: ${a.out}`);
    assert.match(a.out, new RegExp(`^${SAKU}: NO ANSWER: ${want}`, 'm'));
    assert.equal(a.out.match(/: rule: OK /g).length, 2, a.out);
    assert.equal(a.last, 'check-rules: NO ANSWER for 1 of 3 repos: nothing is known about them now');
  }
});

test('check-rules: a FAIL wins over no answer, in another repo and later in the same one', () => {
  github((a) => { a[`repos/${BP}`] = 'timeout'; a[`${P}/rulesets`][1] = []; });
  let a = rules();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, new RegExp(`^${BP}: NO ANSWER: timeout$`, 'm'));
  assert.equal(a.last, `check-rules: FAIL in 1 of 3 repos: ${LIMIT} until it is back`);
  github((x) => { x[`${P}/rulesets/42`][1].enforcement = 'disabled'; x[`${P}/rules/branches/main`] = 'timeout'; });
  a = rules(SAKU);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, new RegExp(`^${SAKU}: FAIL: it is disabled; no answer to the rest: timeout$`, 'm'));
});

// --- cloud-rules-check.sh ---
const watching = () => { const a = daily(['--known']); assert.equal(a.last, 'cloud-rules-check: OK, watching', a.out); tick(24); };
const disabled = (a) => { a[`${P}/rulesets/42`][1].enforcement = 'disabled'; };
const RULES_URL = 'https://hc.example/ping/rules';
const STOP = `${LIMIT} (the phone works) and look at each repo's Deploy keys, then tell Claude`;
const conf = (url) => w(join(ROOT, 'etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^RULES_HC_URL=.*$/m, `RULES_HC_URL=${url}`));
const known = () => (fs.existsSync(st('.')) ? fs.readdirSync(st('.')) : []).filter((n) => n.startsWith('cloud-rules-check.known'));
const curls = () => read(f('curl.log'));

test('cloud-rules-check: not set up (no address of its own): nobody is alerted, and --known refuses', () => {
  conf('');
  for (const change of [disabled, (a) => { a[P] = 'timeout'; }, undefined]) {
    github(change);
    const a = daily();
    assert.deepEqual([a.code, a.last], [0, 'cloud-rules-check: not set up yet (RULES_HC_URL is empty): nobody is alerted'], a.out);
    assert.equal(read(st('cloud-rules-check.last')), `${now()}\n`);
    tick(24);
  }
  const a = daily(['--known']);
  assert.deepEqual([a.code, curls()], [1, ''], a.out);
  assert.match(a.last, /FAIL: RULES_HC_URL in \S+ is empty or not read: nothing changed$/);
});

test('cloud-rules-check: alerts and the success ping go to its own check, whatever waits in the box\'s queue', () => {
  w(st('alerts-pending/1'), 'an old alert of the box\n');
  watching();
  assert.equal(daily().last, 'cloud-rules-check: OK, watching');
  github(disabled);
  assert.equal(daily().code, 1);
  assert.match(sent(), /it is disabled/);
  const l = curls().trim().split('\n');
  assert.ok(l.length >= 4 && l.every((x) => x.includes(RULES_URL)), curls());
  assert.equal(l.filter((x) => x.endsWith(RULES_URL)).length, 3, `--known, the good day and the one before the alert:\n${curls()}`);
  assert.equal(read(st('alerts-pending/1')), 'an old alert of the box\n');
  assert.match(read(f('runuser')), /^runuser -u nobody -- \/usr\/bin\/python3 -I -B \S+\/check-rules\.py$/m);
});

test('cloud-rules-check: an alert healthchecks did not take is sent the next day, before any success ping', () => {
  watching();
  github(disabled);
  w(f('curl-fail'));
  daily();
  assert.equal(sent(), '');
  fs.rmSync(f('curl-fail'));
  tick(24);
  github();
  assert.equal(daily().last, 'cloud-rules-check: OK, watching');
  assert.match(sent(), /it is disabled/);
});

test('cloud-rules-check: its address lost after the set-up: the alerts go to the box\'s check, and it says so', () => {
  watching();
  conf('');
  github(disabled);
  const a = daily();
  assert.match(a.out, /^cloud-rules-check: RULES_HC_URL is empty: alerts go to the box's own check$/m);
  assert.equal(a.code, 1);
  assert.match(sent(), /it is disabled/);
  assert.match(curls().trim().split('\n').pop(), /hc\.example\/ping\/x\/fail$/);
  const n = curls();
  github();
  tick(24);
  assert.equal(daily().last, 'cloud-rules-check: OK, watching');
  fs.appendFileSync(join(ROOT, 'etc/selfhost-box/claude-vm.conf'), 'RC_CAPACITY=zz\n');
  const bad = daily();
  assert.match(bad.out, /alerts go to the box's own check/);
  assert.equal(bad.code, 0, bad.out);
  assert.equal(curls(), n, 'a good day never turns the box\'s shared check green');
});

test('cloud-rules-check: a run sends one alert with every reason, and takes its check up first; a second run the same day sends nothing', () => {
  const ends = () => curls().trim().split('\n').filter((x) => !x.endsWith('/log')).map((x) => x.slice(x.lastIndexOf('/') + 1));
  watching();
  fs.rmSync(f('curl.log'));
  github(undefined, { [SAKU]: WHEN2, [TORA]: WHEN2 });
  daily();
  assert.deepEqual(ends(), ['rules', 'fail'], curls());
  for (const r of [SAKU, TORA]) assert.ok(sent().includes(`the rule in ${r} was changed`), sent());
  daily();
  assert.equal(ends().length, 2);
  tick(48);
  fs.rmSync(f('curl.log'));
  github(disabled, { [TORA]: WHEN2 });
  daily();
  assert.deepEqual(ends(), ['rules', 'fail'], curls());
  assert.match(sent(), /it is disabled/);
});

// healthchecks ignores a 6th ping within a minute and still answers 200: the alert would be lost and the check left green.
test('cloud-rules-check: the rule changed in all three repos: one ping and one alert that names all three', () => {
  watching();
  fs.rmSync(f('curl.log'));
  github(undefined, { [REPOS[0]]: WHEN2, [SAKU]: WHEN2, [TORA]: WHEN2 });
  assert.equal(daily().code, 1);
  assert.deepEqual(curls().trim().split('\n').map((x) => x.slice(x.lastIndexOf('/') + 1)), ['rules', 'fail'], curls());
  for (const r of REPOS) assert.ok(sent().includes(`the rule in ${r} was changed`), sent());
});

test('cloud-rules-check: a FAIL alerts once a day, with what to do, until it is back', () => {
  watching();
  github((a) => { disabled(a); a[`repos/${TORA}`] = [404, {}]; });
  const want = `cloud-rules-check: ${SAKU}: FAIL: it is disabled; ${TORA}: FAIL: the repo is gone (404): ${STOP}\n`;
  let a = daily();
  assert.deepEqual([a.code, a.last, sent()], [1, 'cloud-rules-check: FAIL', want], a.out);
  assert.equal(read(st('cloud-rules-check.last')), `${now()}\n`);
  tick(1);
  a = daily();
  assert.deepEqual([a.code, a.last, sent()], [1, 'cloud-rules-check: FAIL', want], a.out);
  tick(23);
  daily();
  assert.equal(sent(), want + want);
  tick(24);
  github();
  a = daily();
  assert.deepEqual([a.code, a.last, sent()], [0, 'cloud-rules-check: OK, watching', want + want], a.out);
});

test('cloud-rules-check: no answer is quiet at 24 h and at 47 h, and alerts on the second missed day, once a day', () => {
  watching();
  github((a) => { a[P] = 'timeout'; });
  let a = daily(); // 24 h after the last full answer
  assert.deepEqual([a.code, a.last, sent()], [3, 'cloud-rules-check: NO ANSWER (last full answer 24 h ago)', ''], a.out);
  tick(23);
  assert.equal(daily().last, 'cloud-rules-check: NO ANSWER (last full answer 47 h ago)');
  assert.equal(sent(), '');
  tick(1);
  a = daily();
  assert.deepEqual([a.code, a.last], [3, 'cloud-rules-check: NO ANSWER (last full answer 48 h ago)'], a.out);
  const want = 'cloud-rules-check: GitHub gave no full answer since 2026-12-21 12:45: the rule is unchecked\n';
  assert.equal(sent(), want);
  daily();
  assert.equal(sent(), want);
  github();
  watching(); // a full answer starts the count again
  github((x) => { x[P] = 'timeout'; });
  daily();
  assert.equal(sent(), want);
});

test('cloud-rules-check: a crash or a run that never started is no answer, not a FAIL of the rule; an unknown last answer alerts', () => {
  watching();
  github((a) => { a[P] = 'crash'; }); // python ends 1, as a FAIL does
  let a = daily();
  assert.deepEqual([a.code, a.last, sent()], [3, 'cloud-rules-check: NO ANSWER (last full answer 24 h ago)', ''], a.out);
  w(f('runuser-fail'));
  a = daily();
  assert.deepEqual([a.code, a.last, sent()], [3, 'cloud-rules-check: NO ANSWER (last full answer 24 h ago)', ''], a.out);
  for (const bad of ['', 'x\n', `${now() + 3600}\n`]) { // lost, damaged, from the future
    w(st('cloud-rules-check.full'), bad);
    fs.rmSync(st('alerted'), { force: true });
    fs.rmSync(f('sent'), { force: true });
    a = daily();
    assert.equal(a.last, 'cloud-rules-check: NO ANSWER (last full answer: unknown)', a.out);
    assert.equal(sent(), 'cloud-rules-check: GitHub gave no full answer since an unknown date: the rule is unchecked\n');
  }
});

test('cloud-rules-check: a FAIL in one repo does not hide that another has had no answer for two days', () => {
  watching();
  github((a) => { disabled(a); a[`repos/${BP}`] = 'timeout'; });
  daily();
  assert.doesNotMatch(sent(), /no full answer/);
  tick(24);
  assert.equal(daily().last, 'cloud-rules-check: FAIL');
  assert.match(sent(), /GitHub gave no full answer since 2026-12-21 12:45/);
});

test('cloud-rules-check: a changed date alerts every day until --known, which takes it only when the rule is whole', () => {
  watching();
  github(undefined, { [SAKU]: WHEN2 });
  const want = (d) => `cloud-rules-check: the rule in ${SAKU} was changed on ${d} and you have not confirmed it: if that was not you, ${STOP}; if it was, see that the rule's page shows only Deploy keys in its bypass list, run cloud-rehearse.sh real on the PC, then sudo cloud-rules-check --known\n`;
  for (let day = 1; day <= 5; day++) {
    for (let again = 0; again < 2; again++) {
      const a = daily();
      assert.deepEqual([a.code, a.last, sent()], [1, 'cloud-rules-check: FAIL', want(WHEN2).repeat(day)], a.out);
    }
    tick(24);
  }
  for (const change of [disabled, (x) => { x[P] = 'timeout'; }]) {
    github(change, { [SAKU]: WHEN2 });
    const a = daily(['--known']);
    assert.equal(a.code, 1);
    assert.match(a.last, /FAIL: the rule is not on in every repo, or GitHub gave no full answer \(above\): nothing changed$/);
  }
  github(undefined, { [SAKU]: WHEN2 });
  assert.equal(daily().code, 1, 'the refused --known took no date');
  fs.rmSync(f('sent'));
  watching();
  assert.deepEqual([daily().last, sent()], ['cloud-rules-check: OK, watching', '']);
});

test('cloud-rules-check: --known keeps nothing when healthchecks does not answer; lost dates are told, never taken as known', () => {
  w(f('curl-fail'));
  let a = daily(['--known']);
  assert.deepEqual([a.code, a.last], [1, 'cloud-rules-check: nothing changed'], a.out);
  assert.equal(known().length, 0);
  fs.rmSync(f('curl-fail'));
  w(f('curl-code'), '404');
  a = daily(['--known']);
  assert.match(a.out, /healthchecks answered HTTP 404 at \S+\/rules\/log: check the URL in \S*\/claude-vm\.conf$/m);
  assert.deepEqual([a.code, known().length], [1, 0], a.out);
  fs.rmSync(f('curl-code'));
  assert.doesNotMatch(daily(['--known']).out, /you had confirmed/, 'the first one replaces nothing');
  github(undefined, { [SAKU]: WHEN2, [TORA]: WHEN2 });
  a = daily(['--known']);
  assert.deepEqual(a.out.match(/^\S+: changed on .*, you had confirmed .*$/gm)?.map((x) => x.split(':')[0]), [SAKU, TORA], a.out);
  assert.match(a.out, new RegExp(`^${SAKU}: changed on ${WHEN2}, you had confirmed \\S+$`, 'm'));
  github();
  watching();
  assert.equal(known().length, 3);
  for (const n of known()) fs.rmSync(st(n));
  a = daily();
  assert.equal(a.code, 1);
  assert.equal(sent().match(/was changed on/g).length, 3, 'one per repo');
});

test('cloud-rules-check: --off is quiet while the rule is off, tells when it is on again, and a change made meanwhile is never taken', () => {
  watching();
  let a = daily(['--off']);
  assert.deepEqual([a.code, a.out], [0, 'cloud-rules-check: off: no alerts while the rule is off\n']);
  assert.equal(daily(['--off']).code, 0, 'twice is fine');
  github((x) => { x[`${P}/rulesets`][1] = []; });
  a = daily();
  assert.deepEqual([a.code, a.last, sent()], [0, 'cloud-rules-check: off (sudo cloud-rules-check --known once the rule is on again)', ''], a.out);
  tick(24);
  github(undefined, { [SAKU]: WHEN2 });
  a = daily();
  assert.equal(a.code, 1);
  assert.equal(sent(), 'cloud-rules-check: the rule is on in every repo, but this check was switched off: see that each rule\'s page shows only Deploy keys in its bypass list, run cloud-rehearse.sh real on the PC, then sudo cloud-rules-check --known\n');
  watching();
  github((x) => { x[`${P}/rulesets`][1] = []; }, { [SAKU]: WHEN2 });
  assert.equal(daily().code, 1, '--known ends the off');
});

test('cloud-rules-check: not root, another argument or no alert address stops it', () => {
  assert.match(daily([], { FAKE_UID: '1000' }).out, /run as root/);
  assert.match(daily(['--off'], { FAKE_UID: '1000' }).out, /run as root/);
  assert.equal(daily(['x']).code, 2);
  assert.equal(daily(['--off', 'x']).code, 2);
  w(join(ROOT, 'etc/selfhost-box/box.conf'), '');
  const a = daily();
  assert.equal(a.code, 1);
  assert.match(a.out, /BOX_HC_UPDATES_URL is empty/);
  assert.equal(read(f('runuser')), '');
});

test('the units: daily at 12:45, also after a missed time; an alert or no answer is not a failed unit', () => {
  const t = read(join(VM, 'cloud-rules-check.timer')), s = read(join(VM, 'cloud-rules-check.service'));
  assert.match(t, /^OnCalendar=\*-\*-\* 12:45:00$/m);
  assert.match(t, /^Persistent=true$/m);
  assert.match(s, /^ExecStart=\/usr\/local\/sbin\/cloud-rules-check$/m);
  assert.match(s, /^SuccessExitStatus=1 3$/m);
  assert.match(s, /^ReadWritePaths=\/var\/lib\/selfhost-box$/m);
});
