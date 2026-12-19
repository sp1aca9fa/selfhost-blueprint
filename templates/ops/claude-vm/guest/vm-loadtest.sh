#!/usr/bin/env bash
# vm-loadtest [<copies>...]: the VM's part of `claude-vm loadtest` (A75 plan section 9, W40), as root, run by
# the host over ssh. Throwaway copies of saku and tora-v2 in ~claude/loadtest: clones of the VM's checkouts
# at what they last fetched of main (origin/main), so no data, no .env and no private submodule; one
# `pnpm install --frozen-lockfile` per copy (one store, the first copy fills it). Then per phase N (default
# 1 2 4 8; at most 8) N lanes at once, each Saku's `pnpm test` then Tora's `pnpm typecheck`, as claude in a
# transient unit as the session units run (home hidden but the copies and node, no new privileges, CI=1).
# Each second /proc/meminfo, /proc/pressure and the oom_kill count are sampled.
# Prints "vm-loadtest: phase N start" and "... end" as each phase starts and ends (the host stamps them with
# its own clock for its Tora page samples), then after all phases one line per phase:
#   vm-loadtest: result n=N runs=R failed=F saku_s=S tora_s=T used_mb=U total_mb=M mem_pct=P oom=O
#                psi_mem=X psi_cpu=Y psi_io=Z
# (times of the slowest lane; memory, pressure: the peak; oom: kills during the phase; - when unknown), and
# before them "vm-loadtest: claude_mb=<MB|unknown>", the largest Claude Code process running now (a Remote
# Control server or a session): the host's estimate of one more session. A failed run is counted, never
# timed as a pass. Ends "vm-loadtest: OK" or "vm-loadtest: FAIL: ...". The copies go at the end, whatever
# happened (they hold nothing else).
set -euo pipefail
export LC_ALL=C
NAME=vm-loadtest
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
usage() { echo "usage: vm-loadtest [<copies 1-8>...] (default 1 2 4 8; run by claude-vm loadtest)" >&2; exit 2; }
PH=("$@")
[ $# -gt 0 ] || PH=(1 2 4 8)
[ "${#PH[@]}" -le 8 ] || usage
for p in "${PH[@]}"; do [[ "$p" =~ ^[1-8]$ ]] || usage; done
[ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "run as root"
MAXN="$(printf '%s\n' "${PH[@]}" | sort -n | tail -1)"
read_repos
SRCD=()
for want in saku tora-v2; do
  d=""
  for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$want" ] || d="$(repo_dir "$i")"; done
  [ -n "$d" ] && [ -d "$d/.git" ] || fail "$want is not cloned in the VM (claude-vm setup-repos)"
  SRCD+=("$d")
done
LT="$H/loadtest" T="$R/run/claude-vm-loadtest"
[ ! -L "$LT" ] || fail "$LT is a link: nothing run"
[ ! -e "$T" ] || fail "$T is there: another load test is running (or a stopped one left it: remove it)"
mkdir -p "$T"
chmod 700 "$T"
SP=""
cleanup() {
  [ -z "$SP" ] || kill "$SP" 2>/dev/null || true
  systemctl stop 'claude-vm-loadtest@*' >/dev/null 2>&1 || true
  [ -L "$LT" ] || asc /usr/bin/rm -rf "$LT" || echo "$NAME: could not remove $LT"
  rm -rf "$T" "$GTM"
}
trap cleanup EXIT
[ -L "$LT" ] || asc /usr/bin/rm -rf "$LT"
asc /usr/bin/mkdir -p "$LT/home" "$LT/store"
# A84: not group-writable (claude's umask 002 made them 775): Next's SWC refuses a cache whose parent another
# user may write, so tora's typecheck failed in every run of load test 5.
asc /usr/bin/chmod 755 "$LT" "$LT/home"

# The copies, as claude: each at its source's origin/main, detached. Objects are copied over git's own
# transport, never shared or hard-linked (fix 3 item 3): a session can rewrite the checkout's object files, and
# the transfer recomputes each object's name from its content.
for k in 0 1; do
  nm=(saku tora)
  tip="$(gitc "${SRCD[$k]}" -C "${SRCD[$k]}" rev-parse -q --verify 'refs/remotes/origin/main^{commit}')" || fail "${nm[$k]}: no origin/main in the VM (claude-vm sync)"
  for ((c = 1; c <= MAXN; c++)); do
    GT=1800 gitc "${SRCD[$k]}" clone -q --no-local --no-checkout "${SRCD[$k]}" "$LT/${nm[$k]}-$c" && gitc "$LT/${nm[$k]}-$c" -C "$LT/${nm[$k]}-$c" checkout -q --detach "$tip" ||
      fail "cannot make the copy ${nm[$k]}-$c"
  done
done

# unit <name> <folder> <command...>: as claude, as the session units run, at most 30 minutes; output to the log.
# A84: the command by its full path in the node folder (systemd-run looks a bare name up in root's PATH, not
# the unit's, so a bare pnpm was "Failed to find executable").
# A84: in the capped slice (claude-work.slice; a full VM froze the guard stream), named as the slice's template
# so the guard stream names the unit.
# why <name>: a failed run's last lines, printable characters only (A84: the logs go with the run, and a
# failure at one copy was not readable after it).
why() {
  echo "$NAME: $1 failed: $(tail -5 "$T/$1.log" 2>/dev/null | tr -c '[:print:]' ' ' | cut -c1-400)"
}
# G52 hole 9 fix C3: with SIGNIN_PROXY on (guest-common.sh's SIGNIN_HP) the runs' fetches go through the box's
# proxy, as root's own web calls as claude do (proxy_env); off adds nothing.
PXE=()
[ "$SIGNIN_HP" = off ] || for v in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY; do PXE+=(-E "$v=http://$SIGNIN_HP"); done
[ "$SIGNIN_HP" = off ] || PXE+=(-E "no_proxy=localhost,127.0.0.1,::1" -E "NO_PROXY=localhost,127.0.0.1,::1")
unit() {
  local n="$1" d="$2" c="$3"
  shift 3
  case "$c" in */*) ;; *) c="$NODEDIR/bin/$c" ;; esac
  timeout 1860 systemd-run --quiet --wait --pipe --collect "--unit=claude-vm-loadtest@$n" --slice='system-claude\x2dvm\x2dloadtest.slice' -p User=claude -p Group=claude \
    -p "WorkingDirectory=$d" -p RuntimeMaxSec=1800 -p ProtectHome=tmpfs -p "BindPaths=$LT" -p "BindReadOnlyPaths=$H/.nvm" \
    -p PrivateTmp=yes -p NoNewPrivileges=yes -p InaccessiblePaths=-/etc/claude-vm -p InaccessiblePaths=-/run/claude-tmux -p InaccessiblePaths=-/run/claude-term \
    -E "HOME=$LT/home" -E COREPACK_HOME=/opt/claude-vm/corepack -E "PATH=$NODEDIR/bin:/usr/local/bin:/usr/bin:/bin" -E LANG=C.UTF-8 -E CI=1 \
    -E "npm_config_store_dir=$LT/store" -E GIT_CONFIG_COUNT=2 -E GIT_CONFIG_KEY_0=core.hooksPath -E GIT_CONFIG_VALUE_0=/etc/claude-vm/no-hooks \
    -E GIT_CONFIG_KEY_1=core.fsmonitor -E GIT_CONFIG_VALUE_1=false ${PXE[@]+"${PXE[@]}"} "$c" "$@" </dev/null >>"$T/$n.log" 2>&1
}
for k in saku tora; do
  for ((c = 1; c <= MAXN; c++)); do
    o=(--offline)
    [ "$c" != 1 ] || o=()
    unit "install-$k-$c" "$LT/$k-$c" pnpm install --frozen-lockfile "${o[@]}" ||
      fail "pnpm install in the $k copy $c failed: $(tail -3 "$T/install-$k-$c.log" | tr '\n' ' ')"
  done
done

# One sample a second: time, MemTotal and MemAvailable (kB), oom_kill (logged only), then "some avg10" of memory, cpu, io.
sample() {
  local m p x
  while :; do
    m="$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { if (t != "" && a != "") print t, a; else print "- -" }' "$R/proc/meminfo" 2>/dev/null)" || m="- -"
    o="$(awk '$1 == "oom_kill" { print $2 }' "$R/proc/vmstat" 2>/dev/null)" || o=""
    p=""
    for x in memory cpu io; do
      v="$(sed -n 's/^some avg10=\([0-9.]*\) .*/\1/p' "$R/proc/pressure/$x" 2>/dev/null)" || v=""
      p+=" ${v:--}"
    done
    echo "$(date +%s) $m ${o:--}$p"
    sleep 1
  done
}
sample >>"$T/samples" &
SP=$!

# oomk: the kernel's oom_kill count now, or "" when unknown (read at each phase's start and end, so a kill
# just after the start is never missed between samples).
oomk() { local v; v="$(awk '$1 == "oom_kill" { print $2 }' "$R/proc/vmstat" 2>/dev/null)" || v=""; [[ "$v" =~ ^[0-9]+$ ]] && echo "$v" || true; }

# A session's memory now: the largest claude process of claude's (RSS, MB); none running is unknown.
cm="$(ps -u claude -o rss=,args= 2>/dev/null | awk '{ n = split($2, a, "/"); if (a[n] == "claude" && $1 > m) m = $1 } END { if (m > 0) print int(m / 1024) }')" || cm=""
echo "$NAME: claude_mb=${cm:-unknown}"

RES=()
for n in "${PH[@]}"; do
  s="$(date +%s)" k0="$(oomk)"
  echo "$NAME: phase $n start"
  pids=()
  for ((c = 1; c <= n; c++)); do
    (
      t0="$(date +%s.%N)"
      unit "p$n-saku-$c" "$LT/saku-$c" pnpm test && a=0 || { a=1; why "p$n-saku-$c"; }
      t1="$(date +%s.%N)"
      unit "p$n-tora-$c" "$LT/tora-$c" pnpm typecheck && b=0 || { b=1; why "p$n-tora-$c"; }
      t2="$(date +%s.%N)"
      echo "$a $b $t0 $t1 $t2" >"$T/lane-$n-$c"
    ) &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p" || true; done
  e="$(date +%s)" k1="$(oomk)"
  echo "$NAME: phase $n end"
  # The lanes: failures counted; the slowest lane's times, from passing runs only (a failed one is not timed).
  l="$(cat "$T"/lane-"$n"-* 2>/dev/null | awk -v n="$n" '{ k++; f += $1 + $2; if (!$1 && $4 - $3 > s) s = $4 - $3; if (!$2 && $5 - $4 > t) t = $5 - $4 }
    END { if (k != n) { print "-"; exit } printf "runs=%d failed=%d saku_s=%s tora_s=%s", 2 * n, f + 2 * (n - k), (s ? sprintf("%.1f", s) : "-"), (t ? sprintf("%.1f", t) : "-") }')"
  [ "$l" != - ] || l="runs=$((2 * n)) failed=$((2 * n)) saku_s=- tora_s=-"
  # oom: kills between the phase's start and end; unknown when either count is.
  oo=-
  [ -z "$k0" ] || [ -z "$k1" ] || oo=$((k1 - k0))
  # The samples in the phase: peak memory and pressure (a value unknown in any sample makes it unknown).
  m="$(awk -v s="$s" -v e="$e" -v oo="$oo" '$1 >= s && $1 <= e { k++
      if ($2 == "-" || $3 == "-") mu = 1; else { u = $2 - $3; if (u > U) U = u; T = $2 }
      for (i = 5; i <= 7; i++) if ($i == "-") pu[i] = 1; else if ($i + 0 > P[i]) P[i] = $i + 0 }
    END { if (!k) mu = pu[5] = pu[6] = pu[7] = 1
      printf "used_mb=%s total_mb=%s mem_pct=%s oom=%s", (mu ? "-" : int(U / 1024)), (mu ? "-" : int(T / 1024)), (mu ? "-" : int(U * 100 / T)), oo
      printf " psi_mem=%s psi_cpu=%s psi_io=%s\n", (pu[5] ? "-" : P[5] + 0), (pu[6] ? "-" : P[6] + 0), (pu[7] ? "-" : P[7] + 0) }' "$T/samples")"
  RES+=("$NAME: result n=$n $l $m")
done
printf '%s\n' "${RES[@]}"
echo "$NAME: OK"
