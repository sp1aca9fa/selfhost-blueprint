#!/usr/bin/env bash
# push-keys: your git push to the public repos over one GitHub deploy key per repo (A79). GitHub's rule
# cloud-only-claude-branches lets nothing but a repo's deploy keys past claude/ branches, so your account's own
# key (which Claude's cloud sessions borrow) cannot move main. Run by you, never by a session; safe to run again.
#   pc [<folder> ...]      ~/.ssh/push-<repo>; then `git push` in that folder uses it (fetch stays as it is).
#                          Default: selfhost-blueprint, saku and tora-v2 beside this checkout.
#   box <owner/repo> ...   ~/.ssh/github-push-<repo>, the key box-push takes for that repo
# A key is made when missing, shown for you to add on GitHub, and proven: GitHub must greet it as the repo (not as
# you) and offer it a push. Nothing is set for a repo before that proof. Undo: docs/cloud-sessions.md.
set -euo pipefail
export LC_ALL=C
umask 077
NAME=push-keys
SRC="$(dirname "$(readlink -f "$0")")"
. "$SRC/claude-vm-git.sh"
fail() { echo "$NAME: FAIL: $*"; exit 1; }
usage() { sed -n '5,8s/^# \{0,1\}//p' "$0" >&2; exit 2; }
bad() { echo "$NAME: FAIL: $repo: $*"; }
MODE="${1:-}" SLUG='^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'
case "$MODE" in pc | box) shift ;; *) usage ;; esac
CONF="${PUSH_KEYS_CONF:-/etc/selfhost-box/claude-vm.conf}" # the variable is for the tests
[ "$(id -u)" != 0 ] || fail "run as yourself, not root or sudo: the keys are yours"
if [ "$MODE" = box ]; then
  [ $# -gt 0 ] || usage
  for s in "$@"; do [[ "$s" =~ $SLUG ]] || usage; done
elif [ $# = 0 ]; then
  W="$(dirname "$(readlink -f "$SRC/../../..")")"
  set -- "$W/selfhost-blueprint" "$W/saku" "$W/tora-v2"
fi
CFG="$(readlink -f "$HOME/.ssh/config")" HEAD="# cloud push keys: begin" END="# cloud push keys: end"
mkdir -p "$HOME/.ssh"
[ -e "$CFG" ] || [ "$MODE" = box ] || : >"$CFG"
if [ "$MODE" = pc ]; then
  marks="$(grep -nxF -e "$HEAD" -e "$END" "$CFG" | cut -d: -f2- || true)"
  [ -z "$marks" ] || [ "$marks" = "$HEAD"$'\n'"$END" ] || fail "the \"cloud push keys\" lines in ~/.ssh/config are not one whole block: nothing changed, show Claude"
fi
T="$(mktemp -d)"
S=""
drop() { [ -z "$S" ] || $S -O exit git@github.com >/dev/null 2>&1 || true; S=""; }
trap 'drop; rm -rf "$T"' EXIT
printf 'github.com %s\n' "$GH_HOSTKEY" >"$T/known"

# prove <key> <slug>: WHY is empty when GitHub takes the key as a writing deploy key of that repo, "unknown" when
# it knows no such key, else the reason. One connection for both questions, so one passphrase.
prove() {
  local hi
  S="$(ghssh "$1" "$T/known") -o ControlMaster=auto -o ControlPath=$T/cm -o ControlPersist=60"
  $S -T git@github.com </dev/null >"$T/hi" 2>&1 || true
  hi="$(sed -n 's/^Hi \([A-Za-z0-9._/-]*\)!.*/\1/p' "$T/hi" | head -n 1)"
  WHY=""
  if [ "$hi" = "$2" ]; then
    printf 0000 | $S git@github.com "git-receive-pack '$2.git'" >"$T/o" 2>"$T/e" || true
    if ! head -c 200 "$T/o" | head -n 1 | tr -d '\0' | grep -qE '^[0-9a-f]{44} (HEAD|refs/|capabilities\^\{\})'; then
      if grep -q 'read only' "$T/e"; then WHY="the key can only read: delete it at https://github.com/$2/settings/keys and add it again with \"Allow write access\" ticked"
      else WHY="GitHub offered no push ($(tail -n 1 "$T/e" | tr -cd '[:print:]')): nothing changed for $repo"; fi
    fi
  elif [[ "$hi" = */* ]]; then WHY="GitHub knows this key as a deploy key of $hi, not of $2: each repo needs its own key, show Claude"
  elif [ -n "$hi" ]; then WHY="GitHub knows this key as your account (Hi $hi), not as the repo: remove it at https://github.com/settings/keys and add it at https://github.com/$2/settings/keys/new"
  elif grep -q 'Permission denied' "$T/hi"; then
    # ssh says the same after three wrong passphrases
    echo "$NAME: $repo: GitHub refused the key. Its passphrase once more, to tell a typing mistake from a key not added yet:"
    if ssh-keygen -y -f "$1" >/dev/null 2>&1; then WHY=unknown; else WHY="the passphrase of ~/.ssh/$(basename "$1") was typed wrong: nothing changed for $repo, run this again (the key on GitHub is fine)"; fi
  else WHY="no answer from GitHub ($(tail -n 1 "$T/hi" | tr -cd '[:print:]')): nothing changed for $repo"; fi
  drop
}

# sshblock <name>: our block at the top of ~/.ssh/config, its hosts plus this one. Its last line is `Match all`, so
# options you have before your first Host go on applying to every host. Called where set -e is off: the new file goes
# in only when it holds every byte of yours and the whole block (a full disk cuts it short).
own() { sed "/^$HEAD\$/,/^$END\$/d" "$1"; }
sshblock() {
  local h
  own "$CFG" >"$T/own" || return 1
  { sed -n "/^$HEAD\$/,/^$END\$/s/^Host //p" "$CFG"; echo "$1"; } | awk '!seen[$0]++' >"$T/hosts" || return 1
  {
    echo "$HEAD"
    while read -r h; do
      printf 'Host %s\n  HostName github.com\n  User git\n  IdentityFile %s\n  IdentitiesOnly yes\n  IdentityAgent none\n' "$h" "$HOME/.ssh/$h"
      printf '  AddKeysToAgent no\n  HostKeyAlias github.com\n  ControlMaster no\n  ControlPath none\n'
    done <"$T/hosts"
    printf 'Match all\n%s\n' "$END"
    cat "$T/own"
  } >"$T/config"
  own "$T/config" >"$T/own2" && cmp "$T/own" "$T/own2" && grep -qxF "$END" "$T/config" && grep -qxF "Host $1" "$T/config" ||
    { echo "$NAME: ~/.ssh/config left as it was: the new one came out cut short (is ${TMPDIR:-/tmp} full?)"; return 1; }
  ! cmp -s "$T/config" "$CFG" || return 0
  cp -p "$CFG" "$CFG.push-keys" && cat "$T/config" >"$CFG.push-keys" && mv -f "$CFG.push-keys" "$CFG"
}

one() {
  local slug="$1" dir="" url old key what
  repo="$(basename "$1")"
  if [ "$MODE" = pc ]; then
    dir="$1"
    url="$(git -C "$dir" config --get remote.origin.url 2>/dev/null)" || { bad "no git repo with a remote named origin at $dir"; return 1; }
    slug="$(sed -nE 's#^(git@github\.com:|ssh://git@github\.com/|https://github\.com/)([^/]+/[^/]+)$#\2#p' <<<"$url")" slug="${slug%.git}"
    [[ "$slug" =~ $SLUG ]] || { bad "its origin ($url) is not a github.com address"; return 1; }
    repo="${slug#*/}"
    old="$(git -C "$dir" config --get-all remote.origin.pushurl || true)"
    [ -z "$old" ] || [ "$old" = "git@push-$repo:$slug.git" ] || { bad "it already pushes to $old: nothing changed for $repo, show Claude"; return 1; }
    key="push-$repo" what="git push uses"
  else
    # box-push takes its key's name from PUSH_KEY: another one there, and the key made here would never be used
    if [ -e "$CONF" ]; then
      pk="$(sed -nE 's/^PUSH_KEY=//p' "$CONF" | tail -n 1 | tr -d "\"'")" || { bad "cannot read $CONF: nothing done"; return 1; }
    fi
    [ "${pk:-.ssh/github-push}" = .ssh/github-push ] || { bad "PUSH_KEY in $CONF is $pk, not .ssh/github-push: nothing done, show Claude"; return 1; }
    key="github-push-$repo" what="box-push pushes with"
  fi
  if [ -e "$HOME/.ssh/$key" ]; then prove "$HOME/.ssh/$key" "$slug"; else
    echo "$NAME: $repo: making the key ~/.ssh/$key (it asks for a new passphrase, twice)"
    ssh-keygen -q -t ed25519 -C "$key" -f "$HOME/.ssh/$key" || { bad "ssh-keygen made no key"; return 1; }
    WHY=unknown
  fi
  if [ "$WHY" = unknown ]; then
    [ -r "$HOME/.ssh/$key.pub" ] || { bad "no ~/.ssh/$key.pub beside the key"; return 1; }
    printf '\n%s: %s: add this key at https://github.com/%s/settings/keys/new , title %s, "Allow write access" ticked:\n' "$NAME" "$repo" "$slug" "$key"
    cat "$HOME/.ssh/$key.pub"
    printf 'Then press Enter here: '
    read -r _ || true
    echo
    prove "$HOME/.ssh/$key" "$slug"
    [ "$WHY" != unknown ] || WHY="GitHub does not know this key yet: nothing changed for $repo, run this again after adding it"
  fi
  [ -z "$WHY" ] || { bad "$WHY"; return 1; }
  if [ "$MODE" = pc ]; then
    sshblock "$key" && git -C "$dir" config remote.origin.pushurl "git@$key:$slug.git" && git -C "$dir" config remote.origin.tagOpt --no-tags ||
      { bad "the key works, but a setting could not be written (above): run this again"; return 1; }
  fi
  echo "$NAME: OK: $repo: $what ~/.ssh/$key, a deploy key of $slug that can write"
}
n=0
for r in "$@"; do ! one "$r" || n=$((n + 1)); done
[ "$n" = $# ] || fail "$(($# - n)) of $# repos (the FAIL lines above say why)"
echo "$NAME: OK: $n of $# repos"
