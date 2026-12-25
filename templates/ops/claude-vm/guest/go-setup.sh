#!/usr/bin/env bash
# go-setup.sh: Go and the pinned module files in Claude's VM (docs/claude-vm.md), as root. go-step.sh on the box runs
# it over ssh; the VM itself downloads nothing. Go lies in /opt/claude-vm/go/<version folder>/{go,proxy}; `current`
# there names the one in use, /usr/local/bin/go and gofmt lead through it, /var/lib/claude-vm/go.sha holds its list's sha256.
#   (none)         takes a tar on stdin (go-files.txt and files/<address without https://>), checks it against the list,
#                  test-builds with it as claude, then switches. Last line "go-setup: PASS go<version> <list sha256>".
#   --check <sha>  exit 0: that list is in use and answers; 10: its files are needed; else "go-setup: FAIL: ..."
#   --remove       takes away the two links, the marker and /opt/claude-vm/go
#   --unpack <dir> internal, inside its own unit
# Sessions run as claude at the same time, so nothing here uses a folder they can write: root runs no `go` and reads
# nothing of claude's; the build has a private /tmp, no /home (so not the sessions' caches) and no network.
# Every unit has a hard write limit (io.max, whatever the disk scheduler) and a memory limit, which also bounds its
# unwritten pages: a busy disk must not hold up the guard stream's beat (15 s).
set -Eeuo pipefail
export LC_ALL=C
umask 022
NAME=go-setup
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
trap 'echo "$NAME: FAIL: unexpected error (line $LINENO)"; exit 1' ERR
G="$OPT/go" MARK="$R/var/lib/claude-vm/go.sha" BIN="$R/usr/local/bin" B=/tmp/go-test
D="" CUR="" SWITCHED=0

# versions <list>: GOV, Go's version, and SQLV, modernc.org/sqlite's (for the test build). go-step.sh parsed the list strictly.
versions() {
  GOV="$(sed -nE 's|^.* https://go\.dev/dl/go(.*)\.linux-amd64\.tar\.gz$|\1|p' "$1")"
  SQLV="$(sed -nE 's|^.* https://proxy\.golang\.org/modernc\.org/sqlite/@v/(.*)\.zip$|\1|p' "$1")"
  [[ "$GOV" =~ ^1\.[0-9.]+$ && "$SQLV" =~ ^v[0-9A-Za-z.+-]+$ ]]
}

unpack() {
  local bad
  # systemd only warns when it cannot set a write limit: read what the kernel holds for this unit.
  grep -Eqs 'wbps=[0-9]+ .*wiops=[0-9]+' "$R/sys/fs/cgroup$(sed -n 's/^0:://p' "$R/proc/self/cgroup")/io.max" ||
    fail "this unit has no write limit (io.max): nothing unpacked"
  cd "$1"
  tar -xf - --no-same-owner --no-same-permissions || fail "the files did not arrive whole"
  [ -f go-files.txt ] && [ ! -L go-files.txt ] || fail "no list came with the files"
  versions go-files.txt || fail "the list is odd"
  sed -E 's|^([0-9a-f]{64}) [0-9]+ https://|\1  files/|' go-files.txt >"$GTM/sums"
  [ "$(find . -mindepth 1 ! -type d ! -path ./go-files.txt -printf '%y  %P\n' | sort)" = "$(sed -E 's|^[0-9a-f]{64}|f|' "$GTM/sums" | sort)" ] ||
    fail "the files received are not exactly the list's"
  sha256sum -c --quiet --strict "$GTM/sums" || fail "a file is not the one the list pins"
  tar -xzf "files/go.dev/dl/go$GOV.linux-amd64.tar.gz" --no-same-owner --no-same-permissions go || fail "Go's archive did not unpack"
  mv files/proxy.golang.org proxy && rm -rf files && chmod -R a+rX,go-w proxy go-files.txt
  bad="$(find . \( ! -type f ! -type d -o ! -uid "$EUID" -o -perm /7022 \) -print -quit)"
  [ -z "$bad" ] || fail "$bad is a link, not root's or writable by others"
  sync -f . # the writing itself happens here, under this unit's limit
}

# unit <name> <seconds> <systemd-run options and command...>. 9 is closed in every child and subshell that waits, here
# and below: what outlives a killed run holds no lock.
unit() {
  local n="$1" s="$2"
  shift 2
  timeout -k 10 "$((s + 30))" systemd-run --quiet --wait --pipe --collect "--unit=claude-vm-go-$n" -p "RuntimeMaxSec=$s" \
    -p "IOWriteBandwidthMax=$OPT 20M" -p "IOWriteIOPSMax=$OPT 1000" -p CPUWeight=20 -p OOMScoreAdjust=1000 -p LimitCORE=0 \
    -p PrivateNetwork=yes -p PrivateTmp=yes -p ProtectHome=yes -p ProtectSystem=strict -p NoNewPrivileges=yes "$@" 9>&-
}
# In the sessions' own capped slice (claude-work.slice): beside it the VM's memory could run full and freeze the guard stream.
ASU=(-p 'Slice=system-claude\x2drc.slice' -p User=claude -p Group=claude -p CPUQuota=200% -p MemoryMax=1536M -p TasksMax=512 -p InaccessiblePaths=-/etc/claude-vm
  -p InaccessiblePaths=-/run/claude-tmux -p InaccessiblePaths=-/run/claude-term /usr/bin/env -i "HOME=$B" GOENV=off LANG=C.UTF-8)
# look: what a session gets, with the settings' real values: `go version` and `go env` only, never a build. The
# caches are each repo's own (its phone file): here the unit's /tmp.
look() {
  local o
  o="$(exec 9>&-; unit look 60 "${ASU[@]}" "PATH=$BIN:/usr/bin:/bin" "GOPROXY=${V[0]}" "GOSUMDB=${V[1]}" "GOTOOLCHAIN=${V[2]}" "GOMODCACHE=$B/mod" "GOCACHE=$B/cache" \
    /bin/sh -c 'go version && go env GOPROXY GOSUMDB GOTOOLCHAIN && command -v gofmt' 2>"$GTM/err")" &&
    [ "$o" = "$(printf '%s\n' "go version go$GOV linux/amd64" "${V[@]}" "$BIN/gofmt")" ]
}
point() { rm -f "$2.new" && ln -s "$1" "$2.new" && mv -Tf "$2.new" "$2"; } # <target> <link>: in one step
ours() { [ "$(readlink "$BIN/$1")" = "$G/current/go/bin/$1" ]; }
on_exit() {
  local rc=$?
  trap '' TERM INT HUP
  trap - ERR
  set +e
  if [ "$SWITCHED" = 1 ]; then
    if [ -n "$CUR" ]; then point "$CUR" "$G/current"; else rm -f "$G/current" "$BIN/go" "$BIN/gofmt"; fi
  fi
  [ -z "$D" ] || rm -rf -- "$D"
  rm -rf -- "$GTM"
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 1' TERM INT HUP

[ -n "$R" ] || [ "$EUID" = 0 ] || fail "run as root"
case "$#:${1:-}" in 0: | 1:--remove) ;; 2:--check) [[ "$2" =~ ^[0-9a-f]{64}$ ]] || fail "--check needs a sha256" ;;
  2:--unpack) unpack "$2"; exit 0 ;; *) fail "usage: go-setup.sh [--check <sha256> | --remove]" ;; esac
exec 3<&0 </dev/null 9>"$R/run/claude-vm-go.lock"
flock -w "$([ -n "$R" ] && echo 1 || echo 120)" 9 || fail "another run of this step is still at work in the VM"
# What a killed run left: its units, then every folder but the one in use.
systemctl stop claude-vm-go-unpack.service claude-vm-go-test.service claude-vm-go-look.service >/dev/null 2>&1 9>&- || true
if [ "${1:-}" = --remove ]; then
  rm -f "$MARK"
  for b in go gofmt; do ! ours "$b" || rm -f "$BIN/$b"; done
  rm -rf -- "$G"
  echo "$NAME: removed"
  exit 0
fi

V="$(/usr/bin/python3 -I - "$CC/managed-settings.json" 2>&1 <<'PY'
import json, re, sys
try:
    env = json.load(open(sys.argv[1], encoding='utf-8')).get('env', {})
except (OSError, ValueError, AttributeError) as e:
    sys.exit(f'cannot read it: {e}')
for k in ('GOPROXY', 'GOSUMDB', 'GOTOOLCHAIN'):
    if not re.fullmatch(r'[A-Za-z0-9:/._+-]+', str(env.get(k, ''))):
        sys.exit(f'{k} is missing or odd in env')
    print(env[k])
PY
)" || fail "Claude's settings (${CC#"$R"}/managed-settings.json) have no Go part yet (run the install): ${V##*$'\n'}"
mapfile -t V <<<"$V"
[ "${V[0]}" = "file://${G#"$R"}/current/proxy" ] || fail "GOPROXY in Claude's settings is ${V[0]}, not file://${G#"$R"}/current/proxy"
for b in go gofmt; do [ ! -e "$BIN/$b" ] && [ ! -L "$BIN/$b" ] || ours "$b" || fail "$BIN/$b is there and not from this step: remove it first"; done
[ ! -L "$G" ] && install -d -m 755 "$OPT" "$G" "$(dirname "$MARK")" || fail "cannot make $G"
CUR="$(readlink "$G/current")" || CUR=""

if [ "${1:-}" = --check ]; then
  if [ "$(cat "$MARK" 2>/dev/null)" = "$2" ] && [ "$(sha256sum 2>/dev/null <"$G/current/go-files.txt")" = "$2  -" ] &&
    versions "$G/current/go-files.txt" && look; then echo "$NAME: there go$GOV"; exit 0; fi
  [ "$(df --output=avail -BM "$OPT" | tail -n 1 | tr -dc 0-9)" -ge 2048 ] || fail "under 2 GB free on the VM's disk"
  echo "$NAME: needs the files"
  exit 10
fi

find "$G" -mindepth 1 -maxdepth 1 ! -name current ! -name "${CUR:-current}" -exec rm -rf -- {} +
D="$G/$(date +%s).$$"
mkdir "$D"
unit unpack 600 -p CPUQuota=100% -p MemoryMax=256M -p "ReadWritePaths=$G" "$(readlink -f "$0")" --unpack "$D" <&3 || fail "the files were not taken (above: why)"
versions "$D/go-files.txt" || fail "the list is odd"
SHA="$(sha256sum <"$D/go-files.txt")" SHA="${SHA%% *}"
OUT="$(exec 9>&-; unit test 600 "${ASU[@]}" PATH=/usr/bin:/bin "TMPDIR=$B/tmp" "GOPATH=$B/path" "GOMODCACHE=$B/mod" "GOCACHE=$B/cache" \
  "GOPROXY=file://$D/proxy" "GOSUMDB=${V[1]}" "GOTOOLCHAIN=${V[2]}" /bin/sh -c \
  'mkdir -p "$TMPDIR" && cd "$HOME" && cat >main.go && printf "module gotest\n\ngo %s\n\nrequire modernc.org/sqlite %s\n" "$2" "$3" >go.mod && exec "$1/go/bin/go" run -mod=mod .' \
  _ "$D" "$GOV" "$SQLV" 2>"$GTM/err" <<'GO'
package main

import (
	"database/sql"
	"fmt"
	"log"

	_ "modernc.org/sqlite"
)

func main() {
	var n int
	db, err := sql.Open("sqlite", ":memory:")
	if err == nil {
		err = db.QueryRow("select 6 * 7").Scan(&n)
	}
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("go-test ok", n)
}
GO
)" && [ "$OUT" = "go-test ok 42" ] || { tail -n 5 "$GTM/err"; fail "the test build did not pass"; }

SWITCHED=1
point "${D##*/}" "$G/current"
for b in go gofmt; do point "$G/current/go/bin/$b" "$BIN/$b"; done
look || { tail -n 5 "$GTM/err"; fail "go does not answer as Claude's settings say"; }
echo "$SHA" >"$MARK.new" && mv -f "$MARK.new" "$MARK"
SWITCHED=0 NEW="${D##*/}" D=""
find "$G" -mindepth 1 -maxdepth 1 ! -name current ! -name "$NEW" -exec rm -rf -- {} + || echo "$NAME: an older version was not removed (the next run does)"
echo "$NAME: PASS go$GOV $SHA"
