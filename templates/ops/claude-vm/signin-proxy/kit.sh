#!/usr/bin/env bash
# The sign-in proxy test kit (G52 part 5; plan .agent-runs/2026-12-07-g52-part5/plan.md sections 3, 6 and 8). On the box:
#   sudo kit.sh run      about 80 minutes; asks for a setup-token (hidden), one browser sign-in and one phone message
#   sudo kit.sh cleanup  undoes a run (run's own trap does too); idempotent; same lock.   kit.sh verdict DIR: from a run's files
# Nothing in the VM, its units, the guard or the install changes. Real values are read only by proxy.py from root-only
# files; none passes an argv, the screen or a log. The fake side is the system user sp-fake under `env -i` with an
# allowlist (finding 6); an nft table rejects and logs its packets off loopback (F2). The trap is set after the prechecks (F20).
set -euo pipefail
NAME=signin-proxy-kit
SRC="$(dirname "$(readlink -f "$0")")"
R="${BOX_ROOT:-}"
if [ -n "$R" ] && [ ! -e "$R/.box-test-root" ]; then echo "$NAME: FAIL: BOX_ROOT is set but $R/.box-test-root is missing"; exit 1; fi
K="$R/var/lib/signin-proxy-kit" FH="$R/var/lib/signin-proxy-kit-fake" LOCK="$R/run/signin-proxy-kit.lock" FU=sp-fake
REAL="$K/real" CA="$K/ca" RH="$K/real-home" W="$K/work" TBL="inet signin_proxy_kit"
LOG="$W/log.jsonl" PROMPT='Reply with the single word pong' MOUNTS=("$R/" "$R/tmp" "$R/var/tmp" "$R/dev/shm" "$R/run")
SYSPATH=/usr/local/bin:/usr/bin:/bin
[ -z "$R" ] || SYSPATH="$PATH" # tests: the fakes' PATH (BOX_ROOT needs the marker above)
PY=(python3 -I -B "$SRC/proxy.py") # run and cleanup switch to root's copy in $K (review fix 7)
PORT="" P="" RCPID="" RES=""
CLIENT_ID=9d1c250a-e61b-44d9-88ed-5944d1962f5e # Claude Code's OAuth client id (claude binary 2.1.346): the refresh pin (W107 X2)

die() { echo "$NAME: FAIL: $*"; exit 1; }
say() { echo "$*"; [ ! -d "$W" ] || echo "$*" >>"$W/kit-out.txt"; }
last() { grep -v '^[[:space:]]*$' "$1" 2>/dev/null | tail -1 | tr -d '\t\r' | cut -c1-200; }
nlog() { if [ -f "$LOG" ]; then wc -l <"$LOG"; else echo 0; fi; }
# Read-only (adversarial r2 fix 2): a child that inherits fd 9 cannot write the lock file.
lock() { mkdir -p "$(dirname "$LOCK")"; : >>"$LOCK"; exec 9<"$LOCK"; flock -n 9 || { echo "$NAME: another kit run or cleanup is live; nothing done"; exit 1; }; }
owner() {
  OWNER="${SUDO_USER:-}"
  [[ "$OWNER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER" != root ] || return 1
  OUID="$(id -u "$OWNER")" OHOME="$R$(getent passwd "$OWNER" | cut -d: -f6)" && RES="$OHOME/signin-proxy-kit-result.txt"
}
# The real side: the root-owned copy of Claude Code, its own HOME, nothing inherited, no proxy (it talks to Anthropic).
real() { env -i HOME="$RH" PATH="$SYSPATH" LANG=C.UTF-8 TERM="${TERM:-xterm-256color}" DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 "$@"; }
# As sp-fake without the proxy: only for the installer, before the nft table exists.
# Every sp-fake process starts without root's fds 7-9 (the FIFO, the RC FIFO, the lock: adversarial r2 fix 2).
asf() { runuser -u "$FU" -- env -i HOME="$FH" PATH="$SYSPATH" LANG=C.UTF-8 TMPDIR="$FH/tmp" "$@" 7>&- 8>&- 9>&-; }
# The fake side's whole environment (finding 6, K6): both cases of each proxy variable, no ALL_PROXY, the kit CA,
# the fake setup-token in the token cases only, and the VM units' three switches.
fenv() {
  FENV=(runuser -u "$FU" -- env -i HOME="$FH" PATH="$FH/.local/bin:$SYSPATH" LANG=C.UTF-8 TERM=xterm-256color TMPDIR="$FH/tmp"
    HTTPS_PROXY="$P" https_proxy="$P" HTTP_PROXY="$P" http_proxy="$P" NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
    NODE_EXTRA_CA_CERTS="$FH/kit-ca.pem" DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1)
  [ "$1" != token ] || FENV+=("CLAUDE_CODE_OAUTH_TOKEN=$(cat "$W/fake-token")")
}
# Root never writes through a path in $FH or the owner's home that its user could have replaced (review fix 4): install
# -o (lchown, a new file) for files it hands over, runuser for edits in place.
handover() { install -o "$1" -g "$(id -gn "$1")" -m "$2" "$3" "$4"; }
# Into a directory sp-fake owns (it could be a symlink by then): sp-fake writes, root opens only the source
# (adversarial r2 fix 1).
fwrite() { runuser -u "$FU" -- bash -c 'umask 077; rm -f "$1"; cat >"$1"' _ "$1" <"$2" 7>&- 8>&- 9>&-; }
# A pid from proxy.pid is ours only while its command line is the kit's serve (r2 fix 4: after a reboot it is any process).
ourproxy() { [ -n "$1" ] && tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null | grep -qF "proxy.py serve --state-dir $REAL "; }
start_proxy() {
  # The subshell undoes cleanup's ignored INT, TERM and HUP, so the kill below still stops it.
  (trap - INT TERM HUP; exec "${PY[@]}" serve --state-dir "$REAL" --ca-dir "$CA" --log "$LOG" --fake-lifetime 600 --pass-revoke) >"$W/proxy.out" 2>&1 9>&- &
  echo $! >"$K/proxy.pid"
  local i pid=$!
  for i in $(seq 300); do
    PORT="$(sed -nE 's/^listening 127\.0\.0\.1:([0-9]+)$/\1/p' "$W/proxy.out")"
    [ -z "$PORT" ] && kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  [ -n "$PORT" ] || { echo "$NAME: the proxy did not start: $(last "$W/proxy.out")"; return 1; }
  P="http://127.0.0.1:$PORT"
  # Only root and sp-fake reach the port (review fix 8): no other box account can use the real sign-in through it.
  [ -z "${1:-}" ] || ! nft list table $TBL >/dev/null 2>&1 || nft add rule $TBL out meta skuid != { 0, "$1" } oifname lo tcp dport "$PORT" reject ||
    { echo "$NAME: the nft rule for port $PORT failed"; return 1; }
}
# A case's record for the verdict: name, the log's line count at its start and end, the kit's own result, why.
rec() { printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$(nlog)" "$3" "$(echo "$4" | tr -d '\t\n' | cut -c1-200)" >>"$W/cases.tsv"; say "  $1: $3 $4"; }
# The fake login's expiry (any numeric key matching /expir/i, its unit kept) set a minute in the past, in place (owner
# and mode kept), so the next claude must refresh through the proxy (F7; spec 1b "forced or waited for"). Prints nothing.
expire() {
  runuser -u "$FU" -- python3 -I -c 'import json, sys, time
p = sys.argv[1]; j = json.load(open(p)); n = []
def walk(o):
    for k, v in (o.items() if isinstance(o, dict) else enumerate(o) if isinstance(o, list) else ()):
        if isinstance(v, (dict, list)): walk(v)
        elif isinstance(k, str) and "expir" in k.lower() and type(v) in (int, float): o[k] = int((time.time() - 60) * (1000 if v > 1e11 else 1)); n.append(k)
walk(j)
with open(p, "r+") as f: f.seek(0); f.write(json.dumps(j)); f.truncate()
sys.exit(0 if n else 1)' "$1" 7>&- 8>&- 9>&-
}
# Remote Control's questions as measured in the session (2.1.337), each answered once: trust the work dir, enable it,
# and the spawn mode (Enter: the default, same-dir; --spawn should skip it). Claude's call, in place of the owner's y.
answer() {
  local q k
  for q in 'Trust .*\[y/N\]:y' 'Enable Remote Control\? \(y/n\):y' 'Choose \[1/2\]:'; do
    k="${q%:*}"; [[ "$asked" != *"|$k"* ]] && screen | grep -E "$k" >/dev/null && { printf '%s\r' "${q##*:}" >&8; asked+="|$k"; }
  done; return 0
}
screen() { sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' "$W/rc.typescript" 2>/dev/null | tr '\r' '\n'; }
# The owner's message in a transcript written since Remote Control started, and an assistant reply after it (F15).
served() {
  # -type f and a time limit: a FIFO or a device sp-fake names *.jsonl never hangs root's awk (adversarial r2 fix 5).
  timeout 20 find "$FH/.claude/projects" -type f -name '*.jsonl' -newer "$W/rc.start" -exec awk -v p="$PROMPT" \
    'index($0, p) && /"type":"user"/ { u = 1 } u && /"type":"assistant"/ && tolower($0) ~ /pong/ { f = 1 } END { exit !f }' {} \; -print 2>/dev/null | grep . >/dev/null
}

run() {
  lock
  [ "$(id -u)" = 0 ] || die "run as root (sudo)"
  owner || die "run it with sudo from your own account"
  local t m
  for t in python3 openssl nft curl script runuser useradd userdel shred journalctl; do command -v "$t" >/dev/null || die "$t is missing"; done
  for m in "$R/etc/claude-code/managed-settings.json" "$R/etc/claude-code/managed-settings.d"; do
    [ ! -e "$m" ] || die "$m exists: its settings would override the kit's environment (F13); nothing done"
  done
  if [ -e "$K" ] || [ -e "$FH" ] || id -u "$FU" >/dev/null 2>&1 || nft list table $TBL >/dev/null 2>&1; then
    die "an earlier run left its state, the user $FU or the nft table: run \`sudo kit.sh cleanup\` first"
  fi
  trap 'trap - EXIT; cleanup_body' EXIT
  trap 'exit 130' INT TERM HUP
  umask 077
  mkdir -p "$K" "$REAL" "$CA" "$RH" "$W" "$K/bin" && chmod 700 "$K" "$REAL" && : >"$W/kit-out.txt"
  install -o root -m 700 "$SRC/proxy.py" "$K/proxy.py" && PY=(python3 -I -B "$K/proxy.py")
  local T0 FUID VER s i pid ok why
  T0="$(date +%s)"
  say "$NAME: setup (a few minutes): user $FU, Claude Code for it, the kit CA, the nft table"
  useradd --system --create-home --home-dir "$FH" --shell /usr/sbin/nologin "$FU"
  FUID="$(id -u "$FU")"
  [[ "$FUID" =~ ^[1-9][0-9]*$ ]] && [ "$FUID" != "$OUID" ] || die "$FU has uid $FUID"
  # Cleanup deletes every file of this uid: refuse a uid that already owns files (review fix 5). fake.uid, which
  # cleanup's deletion needs, is written only after this check.
  t="$(find "${MOUNTS[@]}" -xdev -ignore_readdir_race -path "$FH" -prune -o -uid "$FUID" -print -quit 2>/dev/null || true)"    # only the path decides (r2 fix 5)
  [ -z "$t" ] || die "uid $FUID of the new user $FU already owns files ($t); nothing of them is touched"
  echo "$FUID" >"$K/fake.uid"
  mkdir -p "$FH/tmp" "$FH/work" "$FH/.claude"
  chown -R "$FU:" "$FH"
  "${PY[@]}" ca "$CA" || die "proxy.py ca failed"
  install -o root -m 644 "$CA/ca.pem" "$FH/kit-ca.pem" # before any $FU process runs
  asf curl -fsSL --proto '=https' -o "$FH/.claude-install.sh" https://claude.ai/install.sh || die "cannot download the Claude Code installer"
  asf bash "$FH/.claude-install.sh" >"$W/install.out" 2>&1 || die "the Claude Code installer failed: $(last "$W/install.out")"
  # Nothing the installer left running can swap the binary the real side copies next (adversarial r2 fix 2, A6).
  # The real side trusts what the installer wrote: the plan's chosen trust (plan section 6).
  pkill -KILL -U "$FUID" || true
  t="$(readlink -f "$FH/.local/bin/claude")" && [ -x "$t" ] || die "no claude in $FH/.local/bin after the installer"
  install -m 755 "$t" "$K/bin/claude"
  VER="$(real "$K/bin/claude" --version 2>/dev/null | head -1)"
  printf 'version=%s\n' "$VER" >"$W/meta"
  printf 'table %s { chain out { type filter hook output priority 0; policy accept;\n meta skuid %s oifname != "lo" counter log prefix "spkit-reject " reject; }; }\n' \
    "$TBL" "$FUID" | nft -f -
  say "1/3 the setup-token: on the PC run 'claude setup-token' and paste the token here (hidden; never shown or stored outside this kit)"
  if [ -t 0 ]; then read -rsp 'token: ' t; echo; else IFS= read -r t || t=""; fi
  [[ "$t" =~ ^sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}$ ]] || die "that is not a claude setup-token token (sk-ant-...)"
  printf '%s\n' "$t" >"$REAL/token.in" && t=""
  say "2/3 the test sign-in (a new one, apart from the VM's): open the URL below on the PC, sign in, paste the code here"
  real "$K/bin/claude" auth login || true
  [ -f "$RH/.claude/.credentials.json" ] || { shred -u "$REAL/token.in"; die "the sign-in did not finish (no .credentials.json)"; }
  # the pinned scope: the scopes this sign-in was granted, as recorded in its .credentials.json (W107 X2; never from the client)
  SCOPE="$(python3 -I -B -c 'import json, re, sys
s = json.load(open(sys.argv[1]))["claudeAiOauth"]["scopes"]
print(" ".join(w for w in s if isinstance(w, str) and re.fullmatch(r"[a-z_]+:[a-z_:]+", w)))' "$RH/.claude/.credentials.json" 2>/dev/null)" || SCOPE=""
  [ -n "$SCOPE" ] || { shred -u "$RH/.claude/.credentials.json" "$REAL/token.in"; die "the sign-in holds no scopes (.credentials.json)"; }
  i=0
  "${PY[@]}" init --state-dir "$REAL" --login "$RH/.claude/.credentials.json" --fake-login "$W/fake-creds.json" \
    --token "$REAL/token.in" --fake-token "$W/fake-token" --client-id "$CLIENT_ID" --scope "$SCOPE" --fresh || i=$?
  shred -u "$RH/.claude/.credentials.json" "$REAL/token.in" # from here state.json holds the only copy (finding 4)
  [ "$i" = 0 ] || die "proxy.py init failed"
  if [ -f "$RH/.claude.json" ]; then # account metadata Remote Control needs; copied only if it holds no real value
    "${PY[@]}" scan --state-dir "$REAL" --uid 0 --extra "$RH/.claude.json" >"$W/meta-scan.txt" 2>&1 || die ".claude.json not copied: $(last "$W/meta-scan.txt")"
    handover "$FU" 600 "$RH/.claude.json" "$FH/.claude.json"
  fi
  : >"$LOG" && chmod 640 "$LOG" && chgrp "$(id -gn "$OWNER")" "$LOG" # the owner reads it after the run
  start_proxy "$FUID" || exit 1
  cd "$FH/work"
  say "token/intercept: claude -p, then one process answering at 0, 30 and 60 minutes (unattended)"
  fenv token
  s="$(nlog)"
  if timeout 300 "${FENV[@]}" claude -p "$PROMPT" >"$W/token-p.out" 2>&1 7>&- 8>&- 9>&- && grep -qi pong "$W/token-p.out"; then rec token-p "$s" PASS pong
  else rec token-p "$s" FAIL "claude: $(last "$W/token-p.out")"; fi
  mkfifo -m 600 "$W/in.fifo" # in root's work dir, opened by root only (review fix 3)
  exec 7<>"$W/in.fifo"
  s="$(nlog)"
  "${FENV[@]}" claude -p --input-format stream-json --output-format stream-json --verbose <"$W/in.fifo" >"$W/token-1h.out" 2>&1 7>&- 8>&- 9>&- &
  pid=$! ok=PASS why="replies at 0, 30, 60 min, one process"
  for i in 1 2 3; do
    [ "$i" = 1 ] || sleep 1800
    kill -0 "$pid" 2>/dev/null || { ok=FAIL why="the process ended before prompt $i: $(last "$W/token-1h.out")"; break; }
    printf '{"type":"user","message":{"role":"user","content":"%s"}}\n' "$PROMPT" >&7
    for t in $(seq 150); do [ "$(grep -c '"type":"result"' "$W/token-1h.out")" -lt "$i" ] || break; sleep 2; done
    grep '"type":"result"' "$W/token-1h.out" | sed -n "${i}p" | grep -i pong >/dev/null || { ok=FAIL why="no pong to prompt $i: $(last "$W/token-1h.out")"; break; }
  done
  [ "$ok" = FAIL ] || [ "$(grep '"type":"result"' "$W/token-1h.out" | grep -o '"session_id":"[^"]*"' | sort -u | wc -l)" = 1 ] ||
    { ok=FAIL why="the replies came from more than one session"; }
  rec token-1h "$s" "$ok" "$why"
  exec 7>&-
  sleep 5 && kill "$pid" 2>/dev/null || true
  fwrite "$FH/.claude/.credentials.json" "$W/fake-creds.json"
  fenv login
  say "login/intercept: Remote Control as $FU (the kit answers its trust and enable questions)"
  mkfifo -m 600 "$W/rc.fifo" && exec 8<>"$W/rc.fifo" && : >"$W/rc.start"
  printf -v t '%q ' "${FENV[@]}" claude remote-control --name sp-kit-test --spawn same-dir
  s="$(nlog)"
  script -qfec "$t" "$W/rc.typescript" <"$W/rc.fifo" >/dev/null 2>&1 7>&- 8>&- 9>&- &
  RCPID=$!
  local asked=""
  say "3/3 on the phone: Claude app, Code, the session sp-kit-test; send: $PROMPT   (waiting up to 20 minutes)"
  for i in $(seq 600); do served && break; kill -0 "$RCPID" 2>/dev/null || break; answer; sleep 2; done
  if served; then rec login-rc "$s" PASS "session up, prompt served (pong)"
  else rec login-rc "$s" FAIL "no reply to the phone prompt; Remote Control: $(screen | grep -v '^[[:space:]]*$' | tail -1 | cut -c1-160)"; fi
  say "login/intercept refresh: two claude -p runs, each after the fake login's expiry is set past (about 12 minutes, unattended)"
  for i in 1 2; do
    [ "$i" = 1 ] || sleep 600
    expire "$FH/.claude/.credentials.json" || { rec "login-p$i" "$(nlog)" FAIL "no expiry field in the fake login"; continue; }
    s="$(nlog)"
    if timeout 300 "${FENV[@]}" claude -p "$PROMPT" >"$W/login-p$i.out" 2>&1 7>&- 8>&- 9>&- && grep -qi pong "$W/login-p$i.out"; then rec "login-p$i" "$s" PASS pong
    else rec "login-p$i" "$s" FAIL "claude: $(last "$W/login-p$i.out")"; fi
  done
  { nft list chain $TBL out 2>/dev/null | grep -o 'packets [0-9]*' || echo "packets unknown"
    journalctl -k -o cat --since "@$T0" 2>/dev/null | grep 'spkit-reject' | sed -nE 's/.*DST=([^ ]+).*DPT=([0-9]+).*/\1:\2/p' | sort | uniq -c || true; } >"$W/nft.txt"
  say "leak scan: files of $FU on ${MOUNTS[*]}, its processes, the kit's files (a few minutes)"
  local args=(scan --state-dir "$REAL" --uid "$FUID" --secret-file "$CA/ca.key" --secret-file "$CA/leaf.key" --root "$FH" --sk-ant-skip "$FH/.local/share/claude/versions")
  : >"$W/scan.txt"
  # Stopped, sp-fake's processes cannot swap a file between the scan's check and its read (adversarial r2 fix 5);
  # their /proc entries stay readable for --procs, and cleanup kills them.
  pkill -STOP -U "$FUID" || true
  if pgrep -u "$FUID" >/dev/null; then args+=(--procs); else echo "procs: none alive" >"$W/scan.txt"; fi
  for m in "${MOUNTS[@]}"; do [ ! -d "$m" ] || args+=(--root "$m"); done
  while IFS= read -r m; do args+=(--extra "$m"); done < <(find "$W" -maxdepth 1 -type f)
  "${PY[@]}" "${args[@]}" >>"$W/scan.txt" 2>&1 || true
  verdict "$W" >"$W/verdict.txt" 2>&1 || true
  if ! grep -q '^verdict: login mode works' "$W/verdict.txt"; then { echo "--- proxy log ---"; cat "$LOG"; } >>"$W/verdict.txt"; fi
  "${PY[@]}" scan --state-dir "$REAL" --uid 0 --extra "$W/verdict.txt" >/dev/null 2>&1 || echo "verdict: not kept, it held a real value" >"$W/verdict.txt"
  handover "$OWNER" 644 "$W/verdict.txt" "$RES"
  sed '/^--- proxy log ---$/,$d' "$W/verdict.txt"
}

cleanup_body() {
  trap '' INT TERM HUP # a second Ctrl-C never leaves the box half undone (review fix 9)
  set +e; cd /
  local fuid="" rv="" s left=() m f n note="" lo=""
  owner || true
  [ ! -f "$K/proxy.py" ] || PY=(python3 -I -B "$K/proxy.py")
  fuid="$(cat "$K/fake.uid" 2>/dev/null)"
  # r2 fix 8: an earlier cleanup removed $K (and fake.uid) but not the user. With $K still there and no fake.uid, the
  # run refused the uid (it owned files before): never act on it.
  [ -n "$fuid" ] || [ -d "$K" ] || fuid="$(id -u "$FU" 2>/dev/null)"
  [[ "$fuid" =~ ^[1-9][0-9]*$ ]] && [ "$fuid" != "${OUID:-}" ] || fuid=""
  # Act on the uid only while it is still sp-fake's or free (review fix 5): a later package may have taken it.
  n="$([ -z "$fuid" ] || getent passwd "$fuid" | cut -d: -f1)"
  if [ -n "$n" ] && [ "$n" != "$FU" ]; then note="uid $fuid now belongs to $n: not touched; "; echo "$note"; fuid=""; fi
  # A proxy left by an interrupted run (no PORT here): stopped before a new one starts for the logout.
  if [ -z "$PORT" ] && [ -f "$K/proxy.pid" ]; then s="$(cat "$K/proxy.pid")"; ! ourproxy "$s" || { kill "$s"; for f in $(seq 50); do kill -0 "$s" 2>/dev/null || break; sleep 0.1; done; }; fi
  # W107: the leak scan paused Remote Control's root helpers (pkill -STOP); resumed before the kill, so none stays stopped
  # when the kit is its own session leader (setsid, systemd-run).
  [ -z "$RCPID" ] || { pkill -CONT -P "$RCPID"; kill -CONT "$RCPID"; } 2>/dev/null
  [ -z "$RCPID" ] || kill "$RCPID" 2>/dev/null
  [ -z "$fuid" ] || pkill -KILL -U "$fuid"
  # The test grant: revoked by the fake side's logout through the proxy, which swaps in the current real refresh
  # token (plan section 6; rehearsal B: POST platform.claude.com/v1/oauth/token/revoke). Never a spent one.
  if [ -f "$REAL/state.json" ] && [ -f "$W/fake-creds.json" ] && [ -x "$FH/.local/bin/claude" ] && id -u "$FU" >/dev/null 2>&1; then
    [ -n "$PORT" ] && kill -0 "$(cat "$K/proxy.pid")" 2>/dev/null || start_proxy "$fuid"
    if [ -n "$PORT" ]; then
      runuser -u "$FU" -- test -f "$FH/.claude/.credentials.json" || fwrite "$FH/.claude/.credentials.json" "$W/fake-creds.json"
      s="$(nlog)"
      fenv login
      (cd "$FH" && timeout -k 10 120 "${FENV[@]}" claude auth logout >"$W/logout.out" 2>&1 7>&- 8>&- 9>&-) || lo="logout exit $?: $(last "$W/logout.out"); "
      # Only the swapped revoke POST itself, read from the JSON (adversarial r2 fix 3): never a token-path event
      # or a path that merely holds "revoke".
      rv="$(tail -n +"$((s + 1))" "$LOG" | python3 -I -c 'import json, sys
st = ""
for l in sys.stdin:
    try: x = json.loads(l)
    except ValueError: continue
    if (isinstance(x, dict) and x.get("host") == "platform.claude.com" and x.get("method") == "POST" and x.get("path") == "/v1/oauth/token/revoke"
            and x.get("swapped") == ["body"] and not x.get("local") and isinstance(x.get("status"), int)): st = str(x["status"])
print(st)')"
    else lo="logout not run: the proxy did not start; "; fi
    # Only a 2xx revoke ends the test grant (review fix 11).
    rv="revoke via fake-side logout: $lo$([ -n "$rv" ] && echo "upstream $rv" || echo "no revoke request seen"); "
    [[ "$rv" == *"upstream 2"[0-9][0-9]";"* ]] || rv+="WARN grant not revoked (it ends at its own end date); "
  elif [ -e "$K" ]; then rv="no revoke (no test sign-in in the proxy's state; it ends at its own end date); "
  fi
  # Its last write done; KILL after 10 s.
  [ ! -f "$K/proxy.pid" ] || { s="$(cat "$K/proxy.pid")"; ourproxy "$s" && kill "$s" && for f in $(seq 100); do kill -0 "$s" || break; sleep 0.1; done
    ! ourproxy "$s" || kill -KILL "$s"; wait "$s"; } 2>/dev/null
  [ -z "$fuid" ] || pkill -KILL -U "$fuid"
  [ -z "$fuid" ] || for m in "${MOUNTS[@]}"; do [ ! -d "$m" ] || find "$m" -xdev -user "$fuid" -delete 2>/dev/null; done
  ! id -u "$FU" >/dev/null 2>&1 || userdel -r "$FU" 2>/dev/null
  rm -rf "$FH"
  [ ! -d "$K" ] || find "$K" -type f -exec shred -u {} + 2>/dev/null
  rm -rf "$K"
  ! nft list table $TBL >/dev/null 2>&1 || nft delete table $TBL
  # The listing check (F16): nothing of the run is left.
  [ ! -e "$K" ] || left+=("$K")
  [ ! -e "$FH" ] || left+=("$FH")
  ! id -u "$FU" >/dev/null 2>&1 || left+=("user $FU")
  ! nft list table $TBL >/dev/null 2>&1 || left+=("nft table $TBL")
  ! pgrep -f "proxy.py serve --state-dir $REAL" >/dev/null || left+=("a proxy.py serve process")
  [ -z "$fuid" ] || for m in "${MOUNTS[@]}"; do
    f="$([ ! -d "$m" ] || find "$m" -xdev -uid "$fuid" -print -quit 2>/dev/null)" && [ -z "$f" ] || left+=("$f"); done
  if [ ${#left[@]} -gt 0 ]; then f="cleanup: FAIL left: ${left[*]}"
  elif [ -n "$fuid$rv" ]; then f="cleanup: OK (${note}${rv}real files, CA, $FU and its files, nft table removed)"
  else f="cleanup: OK (nothing left)"; fi
  echo "$f"
  [ -z "$RES" ] || [ ! -f "$RES" ] || printf '%s\n' "$f" | runuser -u "$OWNER" -- bash -c 'cat >>"$1"' _ "$RES"
  [ ${#left[@]} = 0 ]
}

# The verdict (plan section 8) from a run's work files. Each case: the kit's own result, and the proxy saw at least
# one request in its window (F19), and what the log must show (F7, F15). Any foreign credential, real value from the
# client, or REAL REFRESH line fails all (F1). upstream-issued is not a FAIL (F18). A REHEARSAL log never reads as a box result.
verdict() {
  python3 -I - "$1" <<'EOF'
import collections, json, os, sys
d = sys.argv[1]
rd = lambda n: open(os.path.join(d, n)).read() if os.path.exists(os.path.join(d, n)) else ''
L = [json.loads(x) for x in rd('log.jsonl').splitlines() if x.strip()]
cases = {}
for ln in rd('cases.tsv').splitlines():
    n, s, e, st, why = (ln.split('\t') + [''] * 5)[:5]
    cases[n] = (int(s), int(e), st, why)
meta = dict(x.split('=', 1) for x in rd('meta').splitlines() if '=' in x)
reh = bool(L) and L[0].get('mode') == 'REHEARSAL'
ev = lambda x: x.get('events') or []
creds = lambda x: list(x['creds'].values()) if isinstance(x.get('creds'), dict) else []
msg = lambda x: x.get('path', '').startswith('/v1/messages') and x.get('swapped') == ['authorization'] and 200 <= (x.get('status') or 0) < 300
rot = lambda x: any(e.startswith('refresh rotated') for e in ev(x))
def case(n, need):
    if n not in cases: return 'FAIL not run'
    s, e, st, why = cases[n]
    w = [x for x in L[s:e] if 'method' in x]
    if st != 'PASS': return 'FAIL ' + why
    if not w:
        c = collections.Counter(e.split(' ')[0] for x in L[s:e] for e in ev(x))
        return 'FAIL proxy saw no request; events: ' + (', '.join(f'{k} {n}' for k, n in sorted(c.items())) or 'none')
    return need(w, L[s:e])
def tok_p(w, a):
    un = sorted({e.split()[1].split(':')[0] for x in a for e in ev(x) if e.startswith('unswapped ')})
    n = sum(map(msg, w))
    return f'PASS pong; proxy saw {len(w)}; swapped {n}; unswapped hosts: {", ".join(un) or "none"}' if n else 'FAIL no swapped 2xx /v1/messages'
def rc(w, a):
    up = [x for x in w if any(c.startswith('upstream-issued') for c in creds(x))]
    where = ', '.join(sorted({x['host'] + x.get('path', '') for x in up})[:5]) or 'none'
    return f'PASS {cases["login-rc"][3]}; upstream-issued passed: {len(up)} on {where}' if any(map(msg, w)) else 'FAIL no swapped 2xx /v1/messages in its window'
def p(w, a):
    i = next((k for k, x in enumerate(w) if rot(x)), None)
    if i is None: return 'FAIL no refresh rotated in its window'
    return 'PASS' if any(map(msg, w[i + 1:])) else 'FAIL no swapped 2xx /v1/messages after the refresh'
r = {'tp': case('token-p', tok_p), 'th': case('token-1h', lambda w, a: 'PASS ' + cases['token-1h'][3] if sum(map(msg, w)) >= 3 else 'FAIL fewer than 3 swapped 2xx /v1/messages'),
     'rc': case('login-rc', rc), 'p1': case('login-p1', p), 'p2': case('login-p2', p)}
inside = set()
for n in ('login-p1', 'login-p2'):
    if n in cases: inside |= set(range(cases[n][0], cases[n][1]))
own = sum(1 for k, x in enumerate(L) if rot(x) and k not in inside)
ref = 'PASS 2 forwarded by the kit\'s -p runs (rotated, stored, 2xx after each)' if r['p1'] == r['p2'] == 'PASS' else f'FAIL run 1: {r["p1"]}; run 2: {r["p2"]}'
sc = rd('scan.txt').strip().splitlines()
leak = ('PASS ' if sc and sc[-1].startswith('scan: OK') else 'FAIL ') + ('; '.join(sc[-6:]) if sc else 'no scan output')
ns = collections.Counter(x['host'] for x in L if x.get('not_scanned'))
bad = collections.Counter(e for x in L for e in ev(x) if e.startswith(('foreign', 'REAL ', 'real-in-reply not', 'real-in-reply-head', 'fake-unknown', 'log-cap',
    'fake-in-body', 'fake-refresh-in-auth', 'bad-request-shape', 'host-mismatch', 'refresh-refused', 'refused refresh', 'real-in-stream',
    'client-tls', 'oauth-path-refused', 'credential-key-unknown', 'upgrade-refused', 'conn-cap', 'client-refused')))    # W107 R3: each new alarm (C5: conn-cap, client-refused)    # adversarial r2 fix 4: the proxy's own refusals
print(f'signin-proxy-kit: claude {meta.get("version", "unknown")}, upstream {"stub, REHEARSAL" if reh else "real"}, fakes plain')
print(f'token/intercept  -p:  {r["tp"]}\ntoken/intercept  1h:  {r["th"]}\nlogin/intercept  rc:  {r["rc"]}')
print(f'login/intercept  refresh: {ref}; Remote Control\'s own: {own}\nleak scan:            {leak}')
for e, c in sorted(bad.items()):
    host = next((x.get('host') for x in L if e in ev(x)), '?')
    print(f'FAIL:                 {e} x{c} ({ns[host]} replies on {host} not scanned)')
hosts = collections.defaultdict(lambda: [0, set()])
for x in L:
    if 'method' in x:
        c = 'swapped' if x.get('swapped') else next((v.split(':')[0] for v in creds(x)), x.get('creds') or '-')
        h = hosts[(x['host'], c)]; h[0] += 1; h[1].add(x.get('path', ''))
    for e in ev(x):
        if e.startswith('unswapped '): h = hosts[(e.split()[1].split(':')[0], 'unswapped')]; h[0] += 1
for (h, c), (n, ps) in sorted(hosts.items()): print(f'hosts:                {h} {c} {n} {" ".join(sorted(ps)[:6])}'.rstrip())
fe = collections.Counter(e[len('fake-elsewhere '):] for x in L for e in ev(x) if e.startswith('fake-elsewhere '))
for k, c in sorted(fe.items()) or [('none', '')]: print(f'fake-elsewhere:       {k} {c}'.rstrip())
for x in L:
    if x.get('keys'): print(f'credential keys seen: {x["host"]} {x.get("path", "")} {" ".join(x["keys"])}')
print('not scanned:          ' + (', '.join(f'{h} {c}' for h, c in sorted(ns.items())) or 'none'))
print('nft rejected:         ' + ('; '.join(l.strip() for l in rd('nft.txt').splitlines() if l.strip()) or 'unknown'))
ok = leak.startswith('PASS') and not bad
login, token = ok and r['rc'].startswith('PASS') and ref.startswith('PASS'), ok and r['tp'].startswith('PASS') and r['th'].startswith('PASS')
v = 'login mode works through the intercepting proxy' if login else 'token mode only' if token else 'neither'
print(('verdict: REHEARSAL, not a box result: ' if reh else 'verdict: ') + v)
print('chunk 2 would build: ' + {'neither': 'nothing; parts 1-4 stay the guard (Claude reads the log first)',
      'token mode only': 'the proxy for the tmux units in token mode; Remote Control given up (an owner want, asked then)'}.get(v,
      'claude-signin-proxy.service on the box, the VM through it with fakes only, sign-in on the box (plan section 10)'))
EOF
}

case "${1:-}" in
  run) run ;;
  cleanup) lock; [ "$(id -u)" = 0 ] || die "run as root (sudo)"; cleanup_body ;;
  verdict) [ -d "${2:-}" ] || die "usage: kit.sh verdict DIR"; verdict "$2" ;;
  *) echo "usage: sudo kit.sh run | sudo kit.sh cleanup | kit.sh verdict DIR" >&2; exit 2 ;;
esac
