#!/usr/bin/env bash
# run-pushed install (docs/sandbox.md, "Commands that must run outside the sandbox"). The owner runs
# it in a WSL terminal, from a fresh clone of the blueprint's GitHub main, with every Claude session
# closed. A session cannot run it usefully: the sandbox lets it write neither the area nor ~/.claude.
#   run-pushed-install.sh --project <name> <url> <checkout> [--env <file>] ...   (O1, repeatable)
#       installs the wrapper in ~/.local/share/run-pushed (the area), adds the projects (with the
#       --env file, the only one the wrapper will link into an env entry's run), and adds to
#       ~/.claude/settings.json what is missing: the area's protections, each project's exact
#       status and entry commands, and the write protection of each --env file
#   run-pushed-install.sh --task <project>    (O4) points the Windows task <project>-backup-copy at
#       the wrapper, checks it, then adds the entry commands and lifts the write protection of the
#       copy-backups entry's files and ~/.local/state/<project>
#   run-pushed-install.sh --uninstall         re-adds the write protections --task lifted, then for
#       each task restores its previous action only while the checkout's entry files equal main's
#       and its state folder holds no link (else removes the task and prints the old action), and
#       checks it (stops there on a difference); then removes the settings entries it added for the
#       area and the commands (keeping the --env files' write protection) and deletes the area
# Every run that changes the settings first keeps a dated backup next to them, and records what it
# changed in the area's settings-manifest.json. Exit codes: 0 done or nothing to do, 1 the settings
# cannot be read or written, or a Windows call failed, 2 usage or a bad argument, 6 the entry
# copy-backups is missing or refused on main, 7 a Windows task did not read back as set (nothing
# else changed).
# This file stays ASCII-only.
set -euo pipefail
umask 077

POWERSHELL=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
URL_RE='^https://github\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'
NAME_RE='^[a-z0-9][a-z0-9-]{0,31}$'
CO_RE='^/[A-Za-z0-9._/-]+$'
FILE_RE='^[A-Za-z0-9_-][A-Za-z0-9._/-]*$'
DISTRO_RE='^[A-Za-z0-9._-]+$'

usage() {
  cat >&2 <<'EOF'
usage: run-pushed-install.sh --project <name> <url> <checkout> [--env <file>] [--project ...]
       run-pushed-install.sh --task <project>
       run-pushed-install.sh --uninstall
EOF
  exit 2
}
fail() {
  echo "run-pushed-install: $*" >&2
  exit 2
}
case $HOME in /*) ;; *) fail "HOME is not absolute: $HOME" ;; esac
[[ $HOME =~ $CO_RE ]] && [[ $HOME != *..* ]] || fail "HOME is not a plain absolute path: $HOME"
HOME=${HOME%/}
AREA=$HOME/.local/share/run-pushed
SETTINGS=$HOME/.claude/settings.json
MANIFEST=$AREA/settings-manifest.json
HERE=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
UNDO="undo: rerun this line with --uninstall in place of its arguments (close every Claude session first)"

# The settings edits, in node: never string-built JSON. Lines on stdin say what to do:
#   add<TAB><key><TAB><value>   add the value unless an equal one is there
#   lift<TAB><absolute path>    remove the path's write protections (denyWrite, Edit and Write rules)
# Keys: denyRead, denyWrite and excludedCommands (under sandbox), allow and deny (under permissions).
# Equal means: a sandbox path ~/x equals $HOME/x; a Read/Edit/Write rule's ~/x equals //$HOME/x; a
# rule's single-slash /x (relative to the settings folder) equals nothing absolute. Everything this
# file writes uses ~/ (or // outside the home folder), never a single slash.
JS=$(
  cat <<'EOF'
const fs = require('fs');
const [op, ...a] = process.argv.slice(1);
const die = (code, m) => { console.error('run-pushed-install: ' + m); process.exit(code); };
const PLACES = {
  denyRead: ['sandbox', 'filesystem', 'denyRead'],
  denyWrite: ['sandbox', 'filesystem', 'denyWrite'],
  excludedCommands: ['sandbox', 'excludedCommands'],
  allow: ['permissions', 'allow'],
  deny: ['permissions', 'deny'],
};
function readSettings(f) {
  let s;
  try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { die(1, f + ' cannot be read as JSON (' + e.message + '); nothing changed'); }
  if (!s || typeof s !== 'object' || Array.isArray(s)) die(1, f + ' is not a JSON object; nothing changed');
  for (const p of Object.values(PLACES)) {
    let o = s;
    for (let i = 0; i < p.length; i++) {
      const v = o[p[i]];
      if (v === undefined) break;
      const last = i === p.length - 1;
      const good = last
        ? Array.isArray(v) && v.every((x) => typeof x === 'string')
        : v !== null && typeof v === 'object' && !Array.isArray(v);
      if (!good) die(1, f + ': ' + p.slice(0, i + 1).join('.') + ' has an unexpected shape; nothing changed');
      o = v;
    }
  }
  return s;
}
function list(s, k) {
  let o = s;
  const p = PLACES[k];
  for (const x of p.slice(0, -1)) o = o[x] ??= {};
  return (o[p[p.length - 1]] ??= []);
}
const peek = (s, k) => PLACES[k].reduce((o, x) => o?.[x], s) ?? [];
function readManifest(f) {
  if (!fs.existsSync(f)) return { added: [], lifted: [], tasks: {} };
  try {
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { added: m.added ?? [], lifted: m.lifted ?? [], tasks: m.tasks ?? {} };
  } catch (e) { die(1, f + ' cannot be read as JSON (' + e.message + ')'); }
}
function writeAtomic(f, text, mode) {
  const t = f + '.run-pushed-tmp';
  fs.writeFileSync(t, text, { mode });
  fs.chmodSync(t, mode);
  fs.renameSync(t, f);
}
function equalTo(home) {
  const sb = (v) => (v === '~' ? home : v.startsWith('~/') ? home + v.slice(1) : v).replace(/(.)\/+$/, '$1');
  const rule = (v) => {
    const m = /^([A-Za-z]+)\((.*)\)$/s.exec(v);
    if (!m) return 'raw:' + v;
    if (!['Read', 'Edit', 'Write'].includes(m[1])) return m[1] + ':' + m[2];
    const p = m[2];
    const n = p.startsWith('~/') ? home + p.slice(1) : p.startsWith('//') ? p.slice(1) : 'settings-relative:' + p;
    return m[1] + ':' + n;
  };
  const norm = { denyRead: sb, denyWrite: sb, excludedCommands: (v) => v, allow: rule, deny: rule };
  return (k, x, y) => norm[k](x) === norm[k](y);
}
function backupName(f) {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  const base = `${f}.before-run-pushed-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
  let b = base;
  for (let i = 1; fs.existsSync(b); i++) b = `${base}-${i}`;
  return b;
}
// save: a dated backup of the settings, then the new settings in place (through a link, if any).
function save(f, s) {
  const real = fs.realpathSync(f);
  const b = backupName(f);
  fs.copyFileSync(real, b);
  fs.chmodSync(b, 0o600);
  writeAtomic(real, JSON.stringify(s, null, 2) + '\n', fs.statSync(real).mode & 0o777);
  return b;
}
const saveManifest = (mf, m) => writeAtomic(mf, JSON.stringify(m, null, 2) + '\n', 0o600);
const shown = (home, v) => (v.startsWith(home + '/') ? '~' + v.slice(home.length) : v);
const read0 = () => fs.readFileSync(0, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));

if (op === 'check') {
  readSettings(a[0]);
} else if (op === 'apply') {
  const [f, mf, home] = a;
  const s = readSettings(f);
  const m = readManifest(mf);
  const eq = equalTo(home);
  const added = [];
  const lifted = [];
  const liftedPaths = [];
  let lifting = false;
  for (const [kind, k, v] of read0()) {
    if (kind === 'add') {
      if (!PLACES[k] || !v) die(1, 'internal: bad add line');
      const l = list(s, k);
      if (l.some((x) => eq(k, x, v))) continue;
      l.push(v);
      added.push([k, v]);
    } else if (kind === 'lift') {
      lifting = true;
      const p = k;
      if (!p.startsWith('/')) die(1, 'internal: bad lift line');
      for (const [key, tool] of [['denyWrite', null], ['deny', 'Edit'], ['deny', 'Write']]) {
        const l = peek(s, key);
        for (let i = l.length - 1; i >= 0; i--) {
          const hit = tool
            ? [p, p + '/**'].some((q) => eq(key, l[i], `${tool}(/${q})`))
            : eq(key, l[i], p);
          if (hit) {
            lifted.push([key, l[i]]);
            l.splice(i, 1);
            if (!liftedPaths.includes(p)) liftedPaths.push(p);
          }
        }
      }
    } else die(1, 'internal: bad line');
  }
  for (const [k, v] of added) console.log(`  added ${k}: ${v}`);
  for (const [k, v] of lifted) console.log(`  lifted ${k}: ${v}`);
  if (!added.length && !lifted.length) {
    console.log('settings: nothing to change');
    process.exit(0);
  }
  for (const e of added) if (!m.added.some(([k, v]) => k === e[0] && v === e[1])) m.added.push(e);
  for (const e of lifted) if (!m.lifted.some(([k, v]) => k === e[0] && v === e[1])) m.lifted.push(e);
  const b = save(f, s);
  saveManifest(mf, m);
  if (lifting) {
    const names = liftedPaths.map((p) => shown(home, p));
    console.log(`settings: added ${added.length}, lifted ${names.length ? names.join(', ') : 'nothing'}; backup ${shown(home, b)}`);
  } else {
    console.log(`settings: ${added.length} entries added; backup ${shown(home, b)}`);
  }
} else if (op === 'task-record') {
  const [mf, p, name, kind, ex, args] = a;
  const m = readManifest(mf);
  if (m.tasks[p]) {
    console.log(`(the manifest already holds ${p}'s previous action; kept)`);
    process.exit(0);
  }
  m.tasks[p] = { name, previous: kind === 'some' ? { execute: ex, arguments: args } : null };
  saveManifest(mf, m);
} else if (op === 'tasks') {
  const m = readManifest(a[0]);
  const ok = (v) => typeof v === 'string' && /^[\x20-\x7e]*$/.test(v);
  for (const [p, t] of Object.entries(m.tasks)) {
    if (!ok(p) || !ok(t.name)) die(1, 'the manifest holds a bad task name');
    if (t.previous === null) console.log([p, t.name, 'none', '', ''].join('\t'));
    else if (ok(t.previous?.execute) && ok(t.previous?.arguments)) console.log([p, t.name, 'some', t.previous.execute, t.previous.arguments].join('\t'));
    else die(1, `the manifest holds a bad previous action for ${p}`);
  }
} else if (op === 'relift') {
  // Puts back every write protection --task lifted (the manifest keeps them for a rerun).
  const [f, mf, home] = a;
  const s = readSettings(f);
  const m = readManifest(mf);
  const eq = equalTo(home);
  let r = 0;
  for (const [k, v] of m.lifted) {
    if (!PLACES[k]) continue;
    const l = list(s, k);
    if (l.some((x) => eq(k, x, v))) continue;
    l.push(v);
    r++;
    console.log(`  re-added ${k}: ${v}`);
  }
  if (r) console.log(`settings: ${r} write protections re-added; backup ${shown(home, save(f, s))}`);
} else if (op === 'unadd') {
  // Removes exactly the entries the manifest says were added for the area and its commands, nothing
  // else. An --env file's write protection stays: the file still holds secrets a session must not
  // redirect, run-pushed or not.
  const [f, mf, home] = a;
  const s = readSettings(f);
  const m = readManifest(mf);
  let n = 0;
  for (const [k, v] of m.added) {
    if (!PLACES[k]) continue;
    if (!v.includes('/.local/share/run-pushed')) {
      if (peek(s, k).includes(v)) console.log(`  kept ${k}: ${v} (an env file's write protection)`);
      continue;
    }
    const l = peek(s, k);
    const i = l.indexOf(v);
    if (i < 0) continue;
    l.splice(i, 1);
    n++;
    console.log(`  removed ${k}: ${v}`);
  }
  if (n) console.log(`settings: ${n} entries removed; backup ${shown(home, save(f, s))}`);
  else console.log('settings: nothing to remove');
} else die(1, 'internal: unknown op ' + op);
EOF
)
js() { node -e "$JS" "$@"; }

# The home-relative forms the settings use.
sandbox_path() { case $1 in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }
rule_path() { case $1 in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '/%s' "$1" ;; esac; }

# ps <script>: runs a PowerShell script (stopping at its first error) through -EncodedCommand, so no
# shell quoting is involved. ps_quote makes a PowerShell single-quoted string.
ps() {
  local enc
  enc=$(printf '%s' "\$ErrorActionPreference='Stop'"$'\n'"$1" | iconv -f UTF-8 -t UTF-16LE | base64 -w0)
  timeout 120 "$POWERSHELL" -NoProfile -NonInteractive -EncodedCommand "$enc" </dev/null
}
ps_quote() { printf "'%s'" "${1//\'/\'\'}"; }
# task_action <task>: prints "none", or "some<TAB><execute><TAB><arguments>". Fails on more than one
# action or on a value that is not printable ASCII.
task_action() {
  local out ex= args= n= line
  out=$(ps "\$t = Get-ScheduledTask -TaskName $(ps_quote "$1") -ErrorAction SilentlyContinue
if (\$t) { Write-Output ('ACTIONS=' + @(\$t.Actions).Count); Write-Output ('EXECUTE=' + \$t.Actions[0].Execute); Write-Output ('ARGUMENTS=' + \$t.Actions[0].Arguments) } else { Write-Output 'NONE' }") ||
    { echo "run-pushed-install: PowerShell could not read the task $1" >&2; return 1; }
  out=${out//$'\r'/}
  while IFS= read -r line; do
    case $line in
      NONE) n=0 ;;
      ACTIONS=*) n=${line#ACTIONS=} ;;
      EXECUTE=*) ex=${line#EXECUTE=} ;;
      ARGUMENTS=*) args=${line#ARGUMENTS=} ;;
    esac
  done <<<"$out"
  if [ "$n" = 0 ]; then
    echo none
    return 0
  fi
  [ "$n" = 1 ] || { echo "run-pushed-install: task $1 has ${n:-an unknown number of} actions, not 1" >&2; return 1; }
  if ! [[ $ex =~ ^[\ -~]*$ ]] || ! [[ $args =~ ^[\ -~]*$ ]]; then
    echo "run-pushed-install: task $1's action is not printable ASCII" >&2
    return 1
  fi
  printf 'some\t%s\t%s\n' "$ex" "$args"
}
show_action() {
  local kind ex args
  IFS=$'\t' read -r kind ex args <<<"$1"
  if [ "$kind" = none ]; then echo none; else echo "$ex${args:+ $args}"; fi
}
need_settings() {
  [ -f "$SETTINGS" ] || { echo "run-pushed-install: no $SETTINGS; set up the user settings first (docs/sandbox.md)" >&2; exit 1; }
  js check "$SETTINGS"
}
# status_of <project>: the installed wrapper's status (it fetches main); sets STATUS and STATUS_RC.
status_of() {
  STATUS_RC=0
  STATUS=$(env -i PATH=/usr/bin:/bin "$AREA/run-pushed.sh" "$1" status 2>&1 </dev/null) || STATUS_RC=$?
}
entries_of() { sed -n 's/^run-pushed: entry \([a-z0-9-]*\): .*/\1/p' <<<"$1" | sort -u; }
blueprint_sha() {
  git --git-dir="$HERE/../.git" rev-parse --short=7 HEAD 2>/dev/null || echo unknown
}

[ $# -ge 1 ] || usage
case $1 in
  --project)
    names=()
    lines=()
    envs=()
    while [ $# -gt 0 ]; do
      case $1 in
        --project)
          [ $# -ge 4 ] || usage
          p=$2 url=$3 co=${4%/}
          shift 4
          [[ $p =~ $NAME_RE ]] || fail "bad project name: $p"
          [[ $url =~ $URL_RE ]] && [[ $url != *..* ]] || fail "$p's URL is not a GitHub https URL: $url"
          [[ $co =~ $CO_RE ]] && [[ $co != *..* ]] || fail "$p's checkout is not a plain absolute path: $co"
          [ -d "$co" ] && [ ! -L "$co" ] || fail "$p's checkout is not a folder: $co"
          for x in "${names[@]}"; do [ "$x" != "$p" ] || fail "project $p named twice"; done
          names+=("$p")
          lines+=("$p $url $co")
          ;;
        --env)
          [ $# -ge 2 ] && [ ${#names[@]} -gt 0 ] || usage
          e=$2
          shift 2
          [[ $e =~ $CO_RE ]] && [[ $e != *..* ]] || fail "the env file is not a plain absolute path: $e"
          [ -f "$e" ] && [ ! -L "$e" ] || fail "the env file is missing, a link or not a file: $e (a protection on a missing file is not known to hold)"
          case $e in "$co"/*) ;; *) fail "the env file $e is not in the checkout of ${names[-1]} ($co)" ;; esac
          i=$((${#lines[@]} - 1))
          [ "${lines[$i]}" = "${names[-1]} $url $co" ] || fail "a second --env for ${names[-1]}: one env file per project"
          # The 4th field of the project's line: the only file the wrapper links into an env entry.
          lines[$i]="${lines[$i]} $e"
          envs+=("$e")
          ;;
        *) usage ;;
      esac
    done
    need_settings
    [ -f "$HERE/run-pushed.sh" ] || { echo "run-pushed-install: no run-pushed.sh beside this script" >&2; exit 1; }

    # The area: owner-only, the wrapper read-only, projects.conf merged by name.
    mkdir -p -- "$HOME/.local/share"
    [ ! -L "$AREA" ] || { echo "run-pushed-install: $AREA is a link; nothing changed" >&2; exit 1; }
    mkdir -p -- "$AREA"
    chmod 700 -- "$AREA"
    for d in clones locks log state; do
      [ ! -L "$AREA/$d" ] || { echo "run-pushed-install: $AREA/$d is a link" >&2; exit 1; }
      mkdir -p -- "$AREA/$d"
      chmod 700 -- "$AREA/$d"
    done
    cp -- "$HERE/run-pushed.sh" "$AREA/.run-pushed.sh.tmp"
    chmod 555 -- "$AREA/.run-pushed.sh.tmp"
    mv -f -- "$AREA/.run-pushed.sh.tmp" "$AREA/run-pushed.sh"
    # A project named again gets its new line in its old place; new projects go at the end.
    {
      echo "# run-pushed projects (written by tools/run-pushed-install.sh): name url checkout [envfile]"
      used=()
      if [ -f "$AREA/projects.conf" ]; then
        while IFS= read -r l; do
          case $l in '' | '#'*) continue ;; esac
          out=$l
          for i in "${!names[@]}"; do
            if [ "${l%% *}" = "${names[$i]}" ]; then
              out=${lines[$i]}
              used+=("$i")
            fi
          done
          printf '%s\n' "$out"
        done <"$AREA/projects.conf"
      fi
      for i in "${!names[@]}"; do
        case " ${used[*]:-} " in *" $i "*) ;; *) printf '%s\n' "${lines[$i]}" ;; esac
      done
    } >"$AREA/.projects.conf.tmp"
    chmod 400 -- "$AREA/.projects.conf.tmp"
    mv -f -- "$AREA/.projects.conf.tmp" "$AREA/projects.conf"
    echo "run-pushed: installed (blueprint main $(blueprint_sha))"
    echo "projects: $(sed -n 's/^\([a-z0-9-]*\) .*/\1/p' "$AREA/projects.conf" | tr '\n' ' ' | sed 's/ $//')"

    {
      a=$(sandbox_path "$AREA")
      r=$(rule_path "$AREA")
      printf 'add\tdenyRead\t%s\n' "$a"
      printf 'add\tdenyWrite\t%s\n' "$a"
      for t in Read Edit Write; do printf 'add\tdeny\t%s(%s/**)\n' "$t" "$r"; done
      for p in "${names[@]}"; do
        status_of "$p"
        ents=$(entries_of "$STATUS")
        if [ -z "$ents" ]; then echo "$p: no entries on main yet (status exit $STATUS_RC)" >&2; fi
        for x in status $ents; do
          c="$AREA/run-pushed.sh $p $x"
          printf 'add\texcludedCommands\t%s\n' "$c"
          printf 'add\tallow\tBash(%s)\n' "$c"
        done
      done
      for e in "${envs[@]}"; do
        printf 'add\tdenyWrite\t%s\n' "$(sandbox_path "$e")"
        printf 'add\tdeny\tEdit(%s)\n' "$(rule_path "$e")"
        printf 'add\tdeny\tWrite(%s)\n' "$(rule_path "$e")"
      done
    } | js apply "$SETTINGS" "$MANIFEST" "$HOME"
    echo "$UNDO"
    ;;

  --task)
    [ $# -eq 2 ] || usage
    P=$2
    [[ $P =~ $NAME_RE ]] || fail "bad project name: $P"
    [ -x "$AREA/run-pushed.sh" ] && [ -f "$AREA/projects.conf" ] && [ -f "$MANIFEST" ] ||
      fail "run-pushed is not installed; run O1 (--project) first"
    CO=$(sed -n "s|^$P [^ ]* \(/[^ ]*\)\( /[^ ]*\)\{0,1\}\$|\1|p" "$AREA/projects.conf")
    [ -n "$CO" ] || fail "no project $P in $AREA/projects.conf; add it with --project first"
    DISTRO=${WSL_DISTRO_NAME:-}
    [[ $DISTRO =~ $DISTRO_RE ]] || fail "run this from a WSL terminal (WSL_DISTRO_NAME is '${DISTRO}')"
    need_settings
    status_of "$P"
    # Only an entry the wrapper would run: same, or differs or cannot read in the checkout (a --main
    # run ignores the checkout). Missing, or refused (a link, a folder or a missing file on main, an
    # env entry with no --env file): nothing changes.
    if [ "$STATUS_RC" != 0 ] ||
      ! grep -qE '^run-pushed: entry copy-backups: (same|differs \(.*\)|cannot read \(.*\))$' <<<"$STATUS"; then
      printf '%s\n' "$STATUS" >&2
      echo "run-pushed-install: no runnable entry copy-backups on $P's main (status exit $STATUS_RC); nothing changed" >&2
      exit 6
    fi
    sed -n '1p' <<<"$STATUS"
    files=$(sed -n 's/^run-pushed: files copy-backups: //p' <<<"$STATUS")
    if env -u WSL_INTEROP timeout 30 "$POWERSHELL" -NoProfile -NonInteractive -Command 'Write-Output ok' </dev/null 2>/dev/null | grep -q ok; then
      echo "interop without WSL_INTEROP: works"
    else
      echo "interop without WSL_INTEROP: fails"
    fi

    TASK=$P-backup-copy
    EXE='C:\Windows\System32\conhost.exe'
    ARG="--headless wsl.exe -d $DISTRO --exec $AREA/run-pushed.sh $P copy-backups --main"
    old=$(task_action "$TASK") || exit 1
    echo "previous action: $(show_action "$old")"
    IFS=$'\t' read -r k ex args <<<"$old"
    js task-record "$MANIFEST" "$P" "$TASK" "$k" "${ex:-}" "${args:-}"
    echo "new action: $EXE $ARG"
    ps "\$action = New-ScheduledTaskAction -Execute $(ps_quote "$EXE") -Argument $(ps_quote "$ARG")
\$logon = New-ScheduledTaskTrigger -AtLogOn -User \$env:USERNAME
\$logon.Delay = 'PT10M'
\$every = New-ScheduledTaskTrigger -Once -At 00:30 -RepetitionInterval (New-TimeSpan -Hours 6)
\$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
\$principal = New-ScheduledTaskPrincipal -UserId \$env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $(ps_quote "$TASK") -Description $(ps_quote "$P: copies the server backups to this PC (WSL, through run-pushed)") -Action \$action -Trigger \$logon,\$every -Settings \$settings -Principal \$principal -Force | Out-Null" ||
      echo "run-pushed-install: PowerShell reported an error while registering $TASK" >&2
    want=$(printf 'some\t%s\t%s' "$EXE" "$ARG")
    got=$(task_action "$TASK") || got="unreadable"
    if [ "$got" != "$want" ]; then
      echo "read back: differs"
      echo "  expected: $EXE $ARG"
      echo "  found:    $(show_action "$got")"
      echo "run-pushed-install: nothing was lifted and the settings are unchanged" >&2
      exit 7
    fi
    echo "read back: matches"
    if ps "Start-ScheduledTask -TaskName $(ps_quote "$TASK")" >/dev/null; then
      echo "task started"
    else
      echo "run-pushed-install: the task is set but could not be started; it runs at the next trigger" >&2
    fi

    {
      for x in $(entries_of "$STATUS"); do
        c="$AREA/run-pushed.sh $P $x"
        printf 'add\texcludedCommands\t%s\n' "$c"
        printf 'add\tallow\tBash(%s)\n' "$c"
      done
      set -f
      for f in $files; do
        # Only plain project files are lifted: never a hidden path (.git, .claude, .env, ...).
        if [[ $f =~ $FILE_RE ]] && [[ $f != *..* ]] && [[ $f != */.* ]]; then
          printf 'lift\t%s\n' "$CO/$f"
        else
          echo "kept the protection of $f (a hidden or unusual path)" >&2
        fi
      done
      set +f
      printf 'lift\t%s\n' "$HOME/.local/state/$P"
    } | js apply "$SETTINGS" "$MANIFEST" "$HOME"
    echo "$UNDO"
    ;;

  --uninstall)
    [ $# -eq 1 ] || usage
    if [ ! -f "$MANIFEST" ]; then
      echo "run-pushed: nothing installed (no $MANIFEST)"
      exit 0
    fi
    need_settings
    tasks=$(js tasks "$MANIFEST")
    # Order: the lifted write protections come back first (only adds protection; the tasks still run
    # the wrapper), then each task's previous action, checked; only then the entries and the area go.
    # A previous action runs the checkout's script unsandboxed, writing into ~/.local/state/<p>, both
    # session-writable since --task. It comes back only while the wrapper says the checkout's entry
    # files equal main's and that folder holds no link; else the task is removed and its old action
    # printed, for the owner to set again after a look.
    js relift "$SETTINGS" "$MANIFEST" "$HOME"
    done_tasks=
    while IFS=$'\t' read -r p name kind ex args; do
      [ -n "$p" ] || continue
      why=
      if [ "$kind" = some ]; then
        status_of "$p"
        if [ "$STATUS_RC" != 0 ]; then
          why="the wrapper's status exited $STATUS_RC"
        elif ! grep -qx 'run-pushed: entry copy-backups: same' <<<"$STATUS"; then
          why=$(sed -n 's/^run-pushed: \(entry copy-backups: .*\)$/\1/p' <<<"$STATUS" | head -n 1)
          [ -n "$why" ] || why="no entry copy-backups on main"
        else
          st=$HOME/.local/state/$p
          if [ -e "$st" ] || [ -L "$st" ]; then
            lnk=$(find "$st" -type l -print -quit 2>/dev/null) || lnk="$st (it could not be searched)"
            [ -z "$lnk" ] || why="a link in its state folder: $lnk"
          fi
        fi
      fi
      if [ "$kind" = none ] || [ -n "$why" ]; then
        if [ "$kind" = none ]; then
          echo "task $name: removing (there was none before)"
        else
          echo "task $name: removing instead of restoring ($why); its previous action was: $ex${args:+ $args}"
        fi
        ps "Unregister-ScheduledTask -TaskName $(ps_quote "$name") -Confirm:\$false" || true
        want=none
      else
        echo "task $name: restoring $ex${args:+ $args}"
        a=
        [ -z "$args" ] || a=" -Argument $(ps_quote "$args")"
        ps "Set-ScheduledTask -TaskName $(ps_quote "$name") -Action (New-ScheduledTaskAction -Execute $(ps_quote "$ex")$a) | Out-Null" || true
        want=$(printf 'some\t%s\t%s' "$ex" "$args")
      fi
      got=$(task_action "$name") || got=unreadable
      if [ "$got" != "$want" ]; then
        echo "read back: differs for $name"
        echo "  expected: $(show_action "$want")"
        echo "  found:    $(show_action "$got")"
        echo "run-pushed-install: stopped; the run-pushed entries and the area are unchanged${done_tasks:+ (already restored:$done_tasks)}" >&2
        exit 7
      fi
      echo "read back: matches"
      done_tasks="$done_tasks $name"
    done <<<"$tasks"
    js unadd "$SETTINGS" "$MANIFEST" "$HOME"
    [ ! -L "$AREA" ] || { echo "run-pushed-install: $AREA is a link; not deleted" >&2; exit 1; }
    rm -rf -- "$AREA"
    echo "run-pushed: area deleted"
    ;;
  *) usage ;;
esac
