#!/usr/bin/env node
// Process check: do the commits of a push carry the trailers their changed files require?
// It catches a forgotten review, not a false claim. Changed files are counted as `/build` section 1
// counts them, per commit. Rules, reasons and limits: docs/ci.md, "Process check". No dependencies:
// CI runs it from a bare checkout.
//
//   node ops/process-check.mjs <before> [<after>]   check before..after (after: HEAD by default)
//   node ops/process-check.mjs --audit [<after>] [--reviewed <file>]
//                                                   boundary..after: tasks never closed, commits
//                                                   that failed with no task to close, those of
//                                                   them not listed in the file, counts
//
// Exit 0: pass, or an audit. Exit 1: a rule failed, or the range cannot be trusted. Exit 2: usage.
//
// It prints shas, fixed texts, validated slugs and keys, config names and plain paths, never commit
// text or another path: free text, and CI logs read some lines as commands.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG_PATH = 'ops/process-check.json';
export const WORKFLOW_PATH = '.github/workflows/process.yml';

const GITLINK_MODE = '160000';
const ABSENT_MODE = '000000';
const SLUG = /^[a-z0-9-]+$/;
const ALL_ZEROS = /^(0{40}|0{64})$/;
// A path is printed only in this form: it is free text, and CI logs read some lines as commands.
const shown = (path) => (/^[A-Za-z0-9._/-]+$/.test(path) ? path : '(path not shown)');
// Trailers that ask to be checked, on a commit of any floor. Ship-Owner is handled apart.
const TASK_TRAILERS = ['Ship-Task', 'Ship-Tier', 'Ship-Tier-Why', 'Ship-Reviews', 'Ship-From'];
const UNREAD_HINT = [
  'By hand: check the submodule out (or git refuses to open it: safe.directory) and run again.',
  'In CI: list it in notFetched in the config (docs/ci.md, "Process check").',
];
// A relative path with no empty, `.` or `..` segment.
const tidyPath = (path) => path.split('/').every((segment) => !['', '.', '..'].includes(segment));

/**
 * Patterns are anchored at the repo root. `*` and `?` stay inside one folder, a `**` segment spans
 * any number of folders, and a trailing `/` means everything under that folder. Anything else that
 * looks like glob syntax is refused: it would otherwise silently match nothing.
 */
export function globToRegExp(pattern) {
  if (typeof pattern !== 'string' || pattern === '' || /^(\/|\.\/)|[[\]{}!\\]/.test(pattern)) {
    throw new Error(`bad pattern: ${pattern}`);
  }
  const full = pattern.endsWith('/') ? `${pattern}**` : pattern;
  if (full.split('/').some((segment) => segment.includes('**') && segment !== '**')) {
    throw new Error(`bad pattern: ${pattern}`);
  }
  let out = '';
  for (let i = 0; i < full.length;) {
    if (full.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
    } else if (full.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (full[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (full[i] === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += full[i].replace(/[.^$+()|]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${out}$`, 's');
}

const isList = (value) => Array.isArray(value) && value.every((s) => typeof s === 'string');
// A tier2 entry naming one file (no `*`, `?` or trailing `/`) beats tier0: deleting a test that
// guards the check itself (ops/process-check.test.mjs) is never Tier 0 by its name.
const isExactFile = (pattern) => !/[*?]/.test(pattern) && !pattern.endsWith('/');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Reads ops/process-check.json. Throws on anything it cannot use: never a partial config. */
export function parseConfig(text) {
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error('not JSON');
  }
  if (!isObject(config)) throw new Error('not an object');
  for (const key of ['tier2', 'tier2New', 'tier0']) {
    if (!isList(config[key])) throw new Error(`${key} must be a list of patterns`);
  }
  for (const tier of ['0', '1', '2', '3']) {
    const names = isObject(config.reviews) ? config.reviews[tier] : undefined;
    if (!isList(names) || !names.every((name) => SLUG.test(name))) {
      throw new Error(`reviews.${tier} must be a list of reviewer names`);
    }
  }
  if (!isObject(config.profileBullets)) throw new Error('profileBullets must be an object');
  // Submodules CI cannot fetch, path to reason. Exact paths, never patterns: a key that matches
  // nothing leaves the real path unlisted, which fails loudly. Absent: none listed; null throws.
  const notFetched = config.notFetched === undefined ? {} : config.notFetched;
  const plainPath = (path) => !/[*?[\]{}!\\]/.test(path) && tidyPath(path);
  if (
    !isObject(notFetched) ||
    !Object.entries(notFetched).every(
      ([path, reason]) => plainPath(path) && typeof reason === 'string' && reason.trim() !== '',
    )
  ) {
    throw new Error('notFetched must map submodule paths to reasons');
  }
  return {
    ...config,
    notFetched,
    matchers: {
      tier2: config.tier2.map(globToRegExp),
      tier2Exact: config.tier2.filter(isExactFile).map(globToRegExp),
      tier2New: config.tier2New.map(globToRegExp),
      tier0: config.tier0.map(globToRegExp),
    },
  };
}

// A line meant as one of this check's trailers: `Ship-` or `Doc-`, letters and dashes, a colon,
// at the very start of the line (an indented or `>` quoted line is shown, not meant). Blanks may
// precede the colon, as git allows in a trailer.
const TRAILER_LIKE = /^((?:Ship|Doc)-[A-Za-z-]+)[ \t]*:/;
// The line `git cherry-pick -x` adds; git reads a trailer paragraph that holds it.
const CHERRY_PICKED = /^\(cherry picked from commit [0-9a-f]{40}(?:[0-9a-f]{24})?\)$/;

// The message's lines outside the trailer paragraph (all of them when it is rejected), and the
// entries of that paragraph.
function splitMessage(message) {
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  const none = { body: lines, entries: [] };
  const lastBlank = lines.findLastIndex((line) => line.trim() === '');
  if (lastBlank === -1) return none;
  const entries = [];
  let picked = false;
  for (const line of lines.slice(lastBlank + 1)) {
    // As git reads one: blanks may sit between the key and its colon (`Ship-Tier : 2`).
    const match = /^([A-Za-z0-9][A-Za-z0-9-]*)[ \t]*:\s*(.*)$/.exec(line);
    if (match) {
      entries.push({ key: match[1], value: match[2].trim() });
      picked = false;
    } else if (CHERRY_PICKED.test(line)) picked = true;
    // A whitespace-led line after the cherry-pick line continues that line, no trailer: git
    // drops it, so it never joins the trailer before (W54, review round 1).
    else if (/^\s/.test(line) && picked) continue;
    else if (/^\s/.test(line) && entries.length > 0) {
      entries.at(-1).value = `${entries.at(-1).value} ${line.trim()}`.trim();
    } else return none;
  }
  return { body: lines.slice(0, lastBlank), entries };
}

/**
 * Only the last paragraph is read, and only when every line of it is a trailer (or a continuation
 * of one) and it is not the subject. A trailer in a body paragraph is therefore missing, and fails
 * loudly. Empty values count as absent. Keys are exact: `ship-tier` is not read, and git's own
 * `(cherry picked from commit <sha>)` line may sit in the paragraph, as git allows.
 */
export function parseTrailers(message) {
  const trailers = new Map();
  for (const { key, value } of splitMessage(message).entries) {
    if (value !== '') trailers.set(key, [...(trailers.get(key) ?? []), value]);
  }
  return trailers;
}

/** Keys of `Ship-` and `Doc-` lines outside the trailer paragraph, once each, in order. */
export function strayTrailers(message) {
  const keys = splitMessage(message).body.map((line) => TRAILER_LIKE.exec(line)?.[1]);
  return [...new Set(keys.filter(Boolean))];
}

// Ship-From is public once pushed, so only an id passes: an item id (W51, B12, C-79), a global
// item's as `global <id>` (`global A39`: the project's own A39 is another item),
// `request <YYYY-MM-DD>` or `escape <slug>` (the slug as Ship-Task's). Never free text.
const fromOk = (value) =>
  /^(global )?[A-Z]{1,2}-?[0-9]+$/.test(value) ||
  /^request \d{4}-\d{2}-\d{2}$/.test(value) ||
  (value.startsWith('escape ') && SLUG.test(value.slice('escape '.length)));

/** A gitlink on one side, a gitlink or nothing on the other. A file replaced by one is a file. */
function isGitlink(file) {
  const gitlinkOrAbsent = (mode) => mode === GITLINK_MODE || mode === ABSENT_MODE;
  return (
    gitlinkOrAbsent(file.oldMode) &&
    gitlinkOrAbsent(file.newMode) &&
    (file.oldMode === GITLINK_MODE || file.newMode === GITLINK_MODE)
  );
}

const matchesAny = (matchers, path) => matchers.some((re) => re.test(path));

// What Claude Code loads into a session (W87): anything under a `.claude/` folder (settings, hooks,
// commands, skills, rules, agents), every `.mcp.json` and every CLAUDE.md or CLAUDE.local.md, at any
// depth (a session started in a subfolder of a monorepo loads that folder's own), and a `.claude`
// that is itself one file (a symlinked folder). tier0 never covers
// these, whatever the config says (`**/*.md` and the test globs would): such a file floors at 1 at
// least, and at 2 where tier2 names it.
const SESSION = /(?:^|\/)(?:\.claude(?:\/|$)|\.mcp\.json$|CLAUDE(?:\.local)?\.md$)/;

/**
 * The lowest tier the paths allow. Gitlinks are left out: `readCommit` has replaced each by its
 * submodule's files, or listed it as unseen. 2: a file is named exactly by a tier2 entry, matches
 * tier2 and not tier0, or is added and matches tier2New. 0: every file matches tier0 (an empty
 * commit too). Otherwise 1. A file Claude Code loads (SESSION) never matches tier0.
 */
export function floorOf(files, matchers) {
  const judged = files.filter((file) => !isGitlink(file));
  const tier0 = (path) => !SESSION.test(path) && matchesAny(matchers.tier0, path);
  const isTrust = (file) =>
    matchesAny(matchers.tier2Exact, file.path) ||
    (matchesAny(matchers.tier2, file.path) && !tier0(file.path)) ||
    (file.status === 'A' && matchesAny(matchers.tier2New, file.path));
  if (judged.some(isTrust)) return 2;
  return judged.every((file) => tier0(file.path)) ? 0 : 1;
}

/**
 * Judges commits, oldest first. Each commit with floor 1 or more needs Ship-Task and a Ship-Tier at
 * or above the floor; a lower claim needs Ship-Tier-Why. A commit of floor 0 needs nothing, but any
 * trailer it carries is checked. Ship-Owner passes with a notice and joins no task. At any floor,
 * owner commits too, a `Ship-` or `Doc-` line outside the trailer paragraph fails, and so does a
 * Ship-From that is not an id.
 */
export function judgeCommits(commits, config, { ci = false } = {}) {
  const failures = [];
  const notices = [];
  const counts = { checked: 0, gitlink: 0, tier0: 0, owner: 0, why: 0, notFetched: 0 };
  const tasks = new Map();

  for (const commit of commits) {
    const short = commit.sha.slice(0, 12);
    const values = (key) => commit.trailers.get(key) ?? [];
    // Any floor, owner commits too: a trailer git cannot read was meant, and is missing; and a
    // Ship-From that is not an id would publish free text.
    for (const key of commit.stray) failures.push(`${short} ${key} outside the trailer paragraph`);
    if (!values('Ship-From').every(fromOk)) failures.push(`${short} bad Ship-From`);
    if (values('Ship-Tier-Why').length > 0) counts.why += 1;

    if (values('Ship-Owner').length > 0) {
      counts.owner += 1;
      notices.push(`notice ${short} Ship-Owner: no review check on this commit`);
      continue;
    }

    // A submodule whose files were not read could hold a trust path. Only in CI does a path the
    // config lists as one CI cannot fetch pass, with a notice that never prints the config's
    // reason. By hand it fails, listed or not: there it can be checked out.
    for (const { path, why } of commit.unseen) {
      counts.notFetched += 1;
      if (ci && why === 'not fetched' && Object.hasOwn(config.notFetched, path)) {
        notices.push(`notice ${short} ${shown(path)}: submodule not fetched, files not counted`);
      } else failures.push(`${short} submodule ${why}: ${shown(path)}`);
    }

    const floor = floorOf(commit.files, config.matchers);
    if (floor === 0 && !TASK_TRAILERS.some((key) => values(key).length > 0)) {
      const gitlinkOnly = commit.files.length === 0 && commit.unseen.length > 0;
      counts[gitlinkOnly ? 'gitlink' : 'tier0'] += 1;
      continue;
    }
    counts.checked += 1;

    const prefix = floor === 2 ? 'trust path: ' : floor === 1 ? 'floor 1: ' : '';
    for (const key of ['Ship-Task', 'Ship-Tier', 'Ship-Reviews', 'Ship-From']) {
      if (values(key).length > 1) failures.push(`${short} more than one ${key}`);
    }

    const [tierText] = values('Ship-Tier');
    let tier = null;
    if (tierText === undefined) {
      if (floor > 0) failures.push(`${short} ${prefix}no Ship-Tier`);
    } else if (!/^[0-3]$/.test(tierText)) {
      failures.push(`${short} bad Ship-Tier`);
    } else {
      tier = Number(tierText);
      if (tier < floor) {
        if (values('Ship-Tier-Why').length > 0) {
          notices.push(`notice ${short} tier ${tier} below floor ${floor}: Ship-Tier-Why given`);
        } else {
          failures.push(`${short} tier ${tier} below floor ${floor}`);
        }
      }
    }

    const [slug] = values('Ship-Task');
    if (slug === undefined) {
      failures.push(`${short} ${prefix}no Ship-Task`);
    } else if (!SLUG.test(slug)) {
      failures.push(`${short} bad Ship-Task`);
    } else {
      const task = tasks.get(slug) ?? { slug, tier: 0 };
      if (tier !== null) task.tier = Math.max(task.tier, tier);
      const [reviews] = values('Ship-Reviews');
      task.reviews = reviews === undefined ? null : reviews.split(/[\s,]+/).filter(Boolean);
      tasks.set(slug, task);
    }
  }
  return { failures, notices, counts, tasks: [...tasks.values()] };
}

/**
 * What keeps a task open: its highest tier decides the reviewers, and its last commit must list
 * them all. No list at all reads `open`, an incomplete one names who is missing.
 */
export function taskProblems(task, config) {
  const required = config.reviews[String(task.tier)];
  if (required.length === 0) return [];
  if (task.reviews === null) return [`task ${task.slug} open`];
  return required
    .filter((name) => !task.reviews.includes(name))
    .map((name) => `task ${task.slug} missing ${name}`);
}

const normalize = (text) => text.replace(/\s+/g, ' ').trim();

/** The bullets of the profile's trust-territory Paths list, joined and whitespace normalized. */
export function profilePathBullets(profile) {
  const lines = profile.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^##\s+Trust territory/.test(line));
  if (heading === -1) return [];
  let i = heading + 1;
  while (i < lines.length && !/^##\s/.test(lines[i]) && !/^Paths\b/.test(lines[i])) i += 1;
  if (i === lines.length || !/^Paths\b/.test(lines[i])) return [];
  const bullets = [];
  for (i += 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^##\s/.test(line)) break;
    if (/^[-*]\s/.test(line)) bullets.push(line.slice(2));
    else if (bullets.length === 0) continue;
    else if (line.trim() === '' || !/^\s/.test(line)) break;
    else bullets[bullets.length - 1] += ` ${line}`;
  }
  return bullets.map(normalize);
}

/**
 * Config against profile, both ways. Every bullet has an entry naming patterns or a reason, so a
 * bullet with no backticks is covered and a reworded bullet forces a look. Every entry is still a
 * bullet. Every tier2 and tier2New pattern belongs to a bullet, and every pattern a bullet names is
 * enforced. Run by the process job's tests, not on every commit.
 */
export function agreementProblems(config, profile) {
  const problems = [];
  const bullets = profilePathBullets(profile);
  if (bullets.length === 0) problems.push('no trust-territory Paths list in the profile');
  const entries = new Map(
    Object.entries(config.profileBullets).map(([bullet, entry]) => [normalize(bullet), entry]),
  );
  for (const bullet of bullets) {
    if (!entries.has(bullet)) problems.push(`bullet with no profileBullets entry: ${bullet}`);
  }
  const named = new Set();
  for (const [bullet, entry] of entries) {
    if (!bullets.includes(bullet)) problems.push(`entry that is no longer a bullet: ${bullet}`);
    const patterns = isObject(entry) && isList(entry.patterns) ? entry.patterns : [];
    const reason = isObject(entry) && typeof entry.reason === 'string' ? entry.reason.trim() : '';
    if (patterns.length === 0 && reason === '') {
      problems.push(`entry with neither patterns nor a reason: ${bullet}`);
    }
    for (const pattern of patterns) named.add(pattern);
  }
  const enforced = new Set([...config.tier2, ...config.tier2New]);
  for (const pattern of enforced) {
    if (!named.has(pattern)) problems.push(`pattern that belongs to no bullet: ${pattern}`);
  }
  for (const pattern of named) {
    if (!enforced.has(pattern)) problems.push(`bullet pattern not enforced: ${pattern}`);
  }
  return problems;
}

function makeGit(cwd, { env, pre = [] } = {}) {
  const options = { cwd, env, encoding: 'utf8', maxBuffer: 2 ** 28 };
  return (args, { allowFail = false } = {}) => {
    const result = spawnSync('git', [...pre, ...args], options);
    if (result.error) throw new Error(`git ${args[0]} could not run`);
    if (result.status !== 0) {
      if (allowFail) return null;
      throw new Error(`git ${args[0]} failed`);
    }
    return result.stdout;
  };
}

function resolveCommit(git, rev) {
  const out = git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true });
  return out === null ? null : out.trim();
}

const existsAt = (git, commit, path) =>
  git(['cat-file', '-e', `${commit}:${path}`], { allowFail: true }) !== null;

/**
 * The check starts at the oldest commit that added the config, so re-adding it later cannot move
 * the start forward. Limited to that one path, a rename into it also reads as an add.
 */
function findBoundary(git, after) {
  const adds = git([
    'log',
    '--full-history',
    '--topo-order',
    '--reverse',
    '--diff-filter=A',
    '--format=%H',
    after,
    '--',
    CONFIG_PATH,
  ]);
  return adds.split('\n')[0] || null;
}

const revList = (git, args) =>
  git(['rev-list', '--topo-order', '--reverse', ...args])
    .split('\n')
    .filter(Boolean);

/** Raw `-z` diff-tree output, one entry per path: with no rename detection, a move is two. */
function parseRaw(raw) {
  const parts = raw.split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) (\S+) (\S+) ([A-Z])/.exec(parts[i]);
    if (!match) throw new Error('git diff-tree gave an unreadable answer');
    const [, oldMode, newMode, oldId, newId, status] = match;
    files.push({ oldMode, newMode, oldId, newId, status, path: parts[i + 1] });
  }
  return files;
}

/** The names `.gitmodules` gives the submodule at `path` at any of `revs`, and each one's paths. */
function submoduleNames(git, revs, path) {
  const entries = [];
  for (const rev of revs) {
    const args = ['config', '-z', '--blob', `${rev}:.gitmodules`, '--get-regexp'];
    const out = git([...args, '^submodule\\..*\\.path$'], { allowFail: true }) ?? '';
    for (const entry of out.split('\0')) {
      const [, name, value] = /^submodule\.(.+)\.path\n(.*)$/s.exec(entry) ?? [];
      // Git refuses a `..` segment too: it would reach outside the modules folder.
      const safe = name && !name.startsWith('/') && !name.split(/[/\\]/).includes('..');
      if (safe && tidyPath(value)) entries.push({ name, value });
    }
  }
  const names = new Set(entries.filter(({ value }) => value === path).map(({ name }) => name));
  // Moved: its folder can be at the other path its name has (git mv of one with its own .git).
  const paths = new Set([path, ...entries.filter((e) => names.has(e.name)).map((e) => e.value)]);
  return { names: [...names], paths: [...paths] };
}

/**
 * Reads a gitlink change as its submodule's own changed files, prefixed with its path. Commit ids
 * are content addressed, so any repo holding both ids gives the same diff; the first found wins.
 * No repo: `not fetched`. A repo, but none with the ids: `ids not found`.
 */
function submoduleReader(git) {
  // As git does entering a submodule: drop what points a command at one repo (a hook's GIT_DIR).
  const local = new Set(git(['rev-parse', '--local-env-vars']).split('\n'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !local.has(key)));
  // A partial clone never fetches a missing id (git 2.45.1, 2.43.4 and other May 2024 maintenance
  // releases, or distro backports).
  env.GIT_NO_LAZY_FETCH = '1';
  const top = git(['rev-parse', '--show-toplevel']).trim();
  const commonDir = resolve(top, git(['rev-parse', '--git-common-dir']).trim());
  const worktrees = git(['worktree', 'list', '--porcelain', '-z'], { allowFail: true }) ?? '';
  const main = /^worktree (.+)$/s.exec(worktrees.split('\0')[0])?.[1] ?? null;
  // A folder that is its own repo's top: in an empty, uninitialized one git finds the parent.
  const checkout = (dir) => {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
    const sub = makeGit(dir, { env });
    const found = sub(['rev-parse', '--show-toplevel'], { allowFail: true });
    return found !== null && found.trim() === realpathSync(dir) ? sub : null;
  };
  // A git dir alone. A removed submodule's config names a work tree that is gone.
  const store = (dir) => {
    if (!existsSync(dir)) return null;
    const sub = makeGit(top, { env, pre: [`--git-dir=${dir}`, `--work-tree=${dir}`] });
    return sub(['rev-parse', '--git-dir'], { allowFail: true }) === null ? null : sub;
  };
  return (sha, file) => {
    const unread = (why) => ({ files: [], unseen: [{ path: file.path, why }] });
    const { names, paths } = submoduleNames(git, [sha, `${sha}^`], file.path);
    const repos = [
      ...paths.map((path) => checkout(join(top, path))),
      ...names.flatMap((name) => [
        store(resolve(top, git(['rev-parse', '--git-path', `modules/${name}`]).trim())),
        store(join(commonDir, 'modules', name)),
      ]),
      // From a linked worktree: the main checkout's folder, for a submodule with its own .git.
      ...paths.map((path) => (main === null ? null : checkout(join(main, path)))),
    ].filter((repo) => repo !== null);
    if (repos.length === 0) return unread('not fetched');
    // A side that is not a gitlink (a file replaced by a submodule) has no commit: the empty tree.
    const ids = [
      file.oldMode === GITLINK_MODE ? file.oldId : null,
      file.newMode === GITLINK_MODE ? file.newId : null,
    ];
    const has = (repo, id) => repo(['cat-file', '-e', `${id}^{commit}`], { allowFail: true });
    const sub = repos.find((repo) => ids.every((id) => id === null || has(repo, id) !== null));
    if (sub === undefined) return unread('ids not found');
    const empty = sub(['hash-object', '-t', 'tree', '/dev/null']).trim();
    const [from, to] = ids.map((id) => id ?? empty);
    const files = [];
    const unseen = [];
    // Never hidden by a `submodule.<name>.ignore` setting, which diff-tree honors.
    const args = ['diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '-z', from, to];
    for (const entry of parseRaw(sub(args))) {
      const path = `${file.path}/${entry.path}`;
      // Not read in turn: a submodule inside a submodule counts as not fetched, at its full path.
      if (entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE) {
        unseen.push({ path, why: 'not fetched' });
      }
      if (!isGitlink(entry)) files.push({ ...entry, path });
    }
    return { files, unseen };
  };
}

function readCommit(git, sha, readSubmodule) {
  const raw = git([
    'diff-tree',
    '-r',
    '--no-renames',
    '--root',
    '--ignore-submodules=none',
    '--no-commit-id',
    '--raw',
    '-z',
    sha,
  ]);
  const files = [];
  const unseen = [];
  for (const file of parseRaw(raw)) {
    if (file.oldMode !== GITLINK_MODE && file.newMode !== GITLINK_MODE) {
      files.push(file);
      continue;
    }
    // A typechange: the file side is judged as a file, the gitlink side by its submodule's files.
    if (!isGitlink(file)) files.push(file);
    const sub = readSubmodule(sha, file);
    files.push(...sub.files);
    unseen.push(...sub.unseen);
  }
  const message = git(['show', '-s', '--format=%B', sha]);
  return { sha, files, unseen, trailers: parseTrailers(message), stray: strayTrailers(message) };
}

// Read from the commit, not the working tree, so a dirty tree cannot change the verdict.
function loadConfig(git, commit, label = CONFIG_PATH) {
  try {
    return parseConfig(git(['show', `${commit}:${CONFIG_PATH}`]));
  } catch (error) {
    throw new Error(`${label}: ${error.message}`);
  }
}

/**
 * The rules from before this push, when there were any and the push changed them. A push must not
 * be judged only by the rules it brings, or emptying a reviewer list would pass in the same push.
 */
function earlierConfig(git, before, after) {
  if (before === null || !existsAt(git, before, CONFIG_PATH)) return null;
  const [was, now] = [before, after].map((commit) => git(['show', `${commit}:${CONFIG_PATH}`]));
  return was === now ? null : loadConfig(git, before, `${CONFIG_PATH} before this push`);
}

function isShallow(git) {
  return git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
}

const fail = (reason) => ({ status: 1, lines: [`fail: ${reason}`] });

function runCheck(git, beforeArg, afterArg, { ci }) {
  const after = resolveCommit(git, afterArg);
  if (after === null) return fail('range unknown: after not found');
  if (isShallow(git)) return fail('range unknown: shallow clone (needs fetch-depth: 0)');

  if (!existsAt(git, after, CONFIG_PATH)) {
    return existsAt(git, after, WORKFLOW_PATH)
      ? fail(`${CONFIG_PATH} is gone but ${WORKFLOW_PATH} is still there`)
      : { status: 0, lines: ['pass: checked 0, no config and no workflow at this commit'] };
  }

  // Zeros: the first push of a repo, so the whole history up to the boundary is older.
  const exclude = [];
  let before = null;
  if (!ALL_ZEROS.test(beforeArg)) {
    before = resolveCommit(git, beforeArg);
    if (before === null) return fail('range unknown: before not found');
    const ancestor = git(['merge-base', '--is-ancestor', before, after], { allowFail: true });
    if (ancestor === null) return fail('range unknown: before is not an ancestor of after');
    exclude.push(`^${before}`);
  }

  const config = loadConfig(git, after);
  const earlier = earlierConfig(git, before, after);
  const boundary = findBoundary(git, after);
  if (boundary === null) return fail('range unknown: no commit added the config');

  const all = revList(git, [after, ...exclude]);
  const scope = [after, ...exclude, `^${boundary}`];
  const inScope = revList(git, scope);
  const readSubmodule = submoduleReader(git);
  const commits = revList(git, ['--no-merges', ...scope]).map((sha) =>
    readCommit(git, sha, readSubmodule),
  );

  const { failures, notices, counts, tasks } = judgeCommits(commits, config, { ci });
  const problems = [...failures, ...tasks.flatMap((task) => taskProblems(task, config))];
  if (earlier !== null) {
    notices.push('notice this push changes the config: judged by both, a failure of either fails');
    const old = judgeCommits(commits, earlier, { ci });
    const oldProblems = [...old.failures, ...old.tasks.flatMap((t) => taskProblems(t, earlier))];
    for (const line of oldProblems) {
      if (!problems.includes(line)) problems.push(`${line} (by the config before this push)`);
    }
  }
  const summary = [
    `checked ${counts.checked}`,
    `older ${all.length - inScope.length}`,
    `exempt ${counts.gitlink} (gitlink)`,
    `exempt ${counts.tier0} (tier 0)`,
    `owner ${counts.owner}`,
    `merges ${inScope.length - commits.length} not checked`,
    `not fetched ${counts.notFetched}`,
  ].join(', ');
  if (problems.length === 0) return { status: 0, lines: [...notices, `pass: ${summary}`] };
  const unread = (why) => problems.some((line) => line.includes(` submodule ${why}: `));
  const hints = unread('not fetched') ? 2 : unread('ids not found') ? 1 : 0;
  return {
    status: 1,
    lines: [
      ...notices,
      ...problems,
      `fail: ${summary}`,
      ...UNREAD_HINT.slice(0, hints),
      'To fix: run the missing review, then commit under the same Ship-Task with Ship-Reviews.',
      'A commit with no Ship-Task has no task to close, and only a history rewrite could add',
      'one: review it and log it; --audit lists it as unclaimed (docs/ci.md, "Process check",',
      'also for what a red run does to the server).',
    ],
  };
}

/**
 * The commits a session has looked at: one sha per line, any length from 7. A missing file lists
 * nothing, so every unclaimed commit counts. A line that is not a sha is never skipped: a file that
 * cannot be trusted fails the audit, rather than quietly leaving a commit out or in.
 */
function readReviewed(path) {
  if (path === null) return [];
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`${path}: could not be read`);
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  lines.forEach((line, i) => {
    if (line !== '' && !/^[0-9a-f]{7,40}$/.test(line)) {
      throw new Error(`${path}: line ${i + 1} is not a sha`);
    }
  });
  return lines.filter((line) => line !== '');
}

function runAudit(git, afterArg, reviewedPath, { ci }) {
  const reviewed = readReviewed(reviewedPath);
  const after = resolveCommit(git, afterArg);
  if (after === null) return fail('range unknown: after not found');
  if (isShallow(git)) return fail('range unknown: shallow clone (needs fetch-depth: 0)');
  if (!existsAt(git, after, CONFIG_PATH)) {
    return { status: 0, lines: ['audit: no config at this commit, nothing to read'] };
  }
  const config = loadConfig(git, after);
  const boundary = findBoundary(git, after);
  if (boundary === null) return fail('range unknown: no commit added the config');
  const readSubmodule = submoduleReader(git);
  const commits = revList(git, ['--no-merges', after, `^${boundary}`]).map((sha) =>
    readCommit(git, sha, readSubmodule),
  );
  const { failures, counts, tasks } = judgeCommits(commits, config, { ci });
  const problems = tasks.map((task) => taskProblems(task, config));
  const open = problems.filter((list) => list.length > 0).length;
  // Every failure line starts with its commit's short sha. These join no task, so without this line
  // a trust commit with no trailers would be invisible here after its one red run.
  const unclaimed = [...new Set(failures.map((line) => line.split(' ')[0]))];
  // Shas, not a count: a count cannot tell a new commit from an old one that stopped failing.
  const unreviewed = unclaimed.filter(
    (sha) => !reviewed.some((seen) => seen.startsWith(sha) || sha.startsWith(seen)),
  );
  const listing = (name, shas) =>
    shas.length > 0 ? [`${name} ${shas.length}: ${shas.join(' ')}`] : [];
  return {
    status: 0,
    lines: [
      ...problems.flat(),
      ...listing('unclaimed', unclaimed),
      ...listing('unreviewed', unreviewed),
      `audit: tasks ${tasks.length}, open ${open}, unclaimed ${unclaimed.length}, ` +
        `unreviewed ${unreviewed.length}, why ${counts.why}, owner ${counts.owner}, ` +
        `not fetched ${counts.notFetched}`,
    ],
  };
}

function main(argv) {
  const audit = argv[0] === '--audit';
  const args = audit ? argv.slice(1) : [...argv];
  const flag = args.indexOf('--reviewed');
  const reviewedPath = flag === -1 ? null : (args[flag + 1] ?? '');
  if (flag !== -1) args.splice(flag, 2);
  if (
    reviewedPath === '' ||
    (!audit && flag !== -1) ||
    (audit && args.length > 1) ||
    (!audit && (args.length < 1 || args.length > 2))
  ) {
    console.error(
      'usage: process-check.mjs <before> [<after>] | --audit [<after>] [--reviewed <file>]',
    );
    return 2;
  }
  // Read once: GitHub Actions sets it on every run, and only there is notFetched honored.
  const ci = process.env.GITHUB_ACTIONS === 'true';
  let result;
  try {
    const top = makeGit(process.cwd())(['rev-parse', '--show-toplevel']).trim();
    const git = makeGit(top);
    result = audit
      ? runAudit(git, args[0] ?? 'HEAD', reviewedPath, { ci })
      : runCheck(git, args[0], args[1] ?? 'HEAD', { ci });
  } catch (error) {
    // Never a pass: a config it cannot use, or a git that does not answer, is a failure.
    result = fail(error.message);
  }
  for (const line of result.lines) console.log(line);
  return result.status;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
