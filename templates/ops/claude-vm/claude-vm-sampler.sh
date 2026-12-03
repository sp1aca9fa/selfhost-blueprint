#!/usr/bin/env bash
# claude-vm-sampler <file> <url>: the host's side of `claude-vm loadtest` (A75 plan section 9), started by it
# and stopped by it. Each second one line is added to <file>:
#   <epoch> <slice bytes> <slice oom_kill> <psi memory> <psi cpu> <psi io> <http code> <seconds>
# machine.slice's memory.current and memory.events oom_kill (the VM's whole cost on the box), the host's
# /proc/pressure "some avg10", and one request to <url> (an app's page on the box, 5 s at most). A value it
# cannot read is "-" (never 0); a request with no answer is code 000.
set -euo pipefail
export LC_ALL=C
[ $# = 2 ] && [[ "$2" =~ ^http://127\.0\.0\.1:[0-9]{1,5}(/[A-Za-z0-9._/-]*)?$ ]] ||
  { echo "usage: claude-vm-sampler <file> <http://127.0.0.1:port/path> (run by claude-vm loadtest)" >&2; exit 2; }
R="${BOX_ROOT:-}"
[ -z "$R" ] || [ -e "$R/.box-test-root" ] || { echo "claude-vm-sampler: BOX_ROOT is set but $R/.box-test-root is missing" >&2; exit 1; }
F="$1" URL="$2" CG="$R/sys/fs/cgroup/machine.slice"
while :; do
  t="$(date +%s)"
  m="$(head -c 30 "$CG/memory.current" 2>/dev/null)" || m=""
  [[ "$m" =~ ^[0-9]+$ ]] || m=-
  o="$(awk '$1 == "oom_kill" { print $2 }' "$CG/memory.events" 2>/dev/null)" || o=""
  [[ "$o" =~ ^[0-9]+$ ]] || o=-
  p=""
  for x in memory cpu io; do
    v="$(sed -n 's/^some avg10=\([0-9.]*\) .*/\1/p' "$R/proc/pressure/$x" 2>/dev/null)" || v=""
    [[ "$v" =~ ^[0-9]+(\.[0-9]+)?$ ]] || v=-
    p+=" $v"
  done
  c="$(curl -s -o /dev/null -m 5 -w '%{http_code} %{time_total}' "$URL" 2>/dev/null)" || true
  [[ "$c" =~ ^[0-9]{3}\ [0-9]+(\.[0-9]+)?$ ]] || c="000 -"
  echo "$t $m $o$p $c" >>"$F"
  sleep 1
done
