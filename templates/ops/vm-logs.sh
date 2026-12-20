#!/bin/bash
# vm-logs [hours]: collects what Claude needs when a phone session hangs or the VM misbehaves (default: the last 2 hours)
# into one log, run-logs/vm-logs-<time>.log. Reads only; changes nothing. ssh passphrase once, the box's sudo password once.
# Sign-in texts (sk-ant-...) are blanked. Linked as ~/.local/bin/vm-logs, to the base copy.
set -u
box_part() { cat <<'BOX'
set -u
h="$1" o="${SUDO_USER:?run with sudo}"; home="$(getent passwd "$o" | cut -d: -f6)"
ip="$(sed -n 's/^VM_SUBNET=//p' /etc/selfhost-box/claude-vm.conf | tr -d '"').10"
hide() { sed -uE 's/sk-ant-[A-Za-z0-9_.-]+/sk-ant-(hidden)/g; s/(eyJ[A-Za-z0-9_-]{8})[A-Za-z0-9_.-]+/\1(hidden)/g' | tr -c '\11\12\15\40-\176' '?'; }
vm() { sudo -u "$o" ssh -F /dev/null -i "$home/.ssh/claude-vm" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$home/.ssh/claude-vm.known_hosts" \
  -o BatchMode=yes -o ConnectTimeout=10 "vmadmin@$ip" "$@" </dev/null 2>&1; }
part() { printf '\n##### %s\n' "$*"; }
{
part "claude-vm status"; claude-vm status
part "sign-in proxy: its service"; journalctl -u claude-signin-proxy --since "-${h}h" --no-pager -o short-iso | tail -n 60
part "sign-in proxy: requests of the last $h h (count, status, method, path), then each one refused, failed or odd"
python3 -I - "$h" <<'PY'
import collections, json, re, sys, time
since, n, odd = time.time() - float(sys.argv[1]) * 3600, collections.Counter(), []
for f in ('/var/log/claude-signin/proxy.jsonl.1', '/var/log/claude-signin/proxy.jsonl'):
    try: fh = open(f, errors='replace')
    except OSError: continue
    with fh:
        for l in fh:
            try: r = json.loads(l)
            except ValueError: continue
            if not isinstance(r, dict) or not isinstance(r.get('t'), (int, float)) or r['t'] < since: continue
            p = re.sub(r'[0-9a-f]{8}-[0-9a-f-]{27}|(?:session|cse|env|work)_\w+', '<id>', str(r.get('path', '-')).split('?')[0])
            n[(str(r.get('status', '-')), str(r.get('method', '-')), p)] += 1
            s = r.get('status')
            if r.get('events') and 'account/settings' not in l or isinstance(s, int) and s >= 400 and not r.get('local') or r.get('not_scanned'): odd.append(l.strip()[:500])
for k, c in n.most_common(60): print(c, *k)
print('--- odd:', len(odd)); print('\n'.join(odd[-120:]))
PY
part "VM: Remote Control (its spinner lines left out)"
vm "sudo -n journalctl -u 'claude-rc@*' --since=-${h}h --no-pager -o short-iso" | grep -av 'blob data\|Reconnecting\|QR code' | tail -n 250
part "VM: Claude's programs"; vm "ps -u claude -o pid,ppid,etimes,stat,rss,args --sort=start_time | cut -c1-220"
part "VM: memory, disk"; vm "free -m; df -h / /home 2>/dev/null"
part "VM: worktrees"; vm "sudo -n ls -lt --time-style=long-iso /home/claude/code/*/.claude/worktrees 2>/dev/null | head -60"
part "VM: newest session records (time, size, file; then each one's last lines: kind and error only)"
vm "sudo -n find /home/claude/.claude/projects -name '*.jsonl' -mmin -$((h * 60)) -printf '%TY-%Tm-%Td %TH:%TM %s %p\n' | sort -r | head -12"
vm "sudo -n find /home/claude/.claude/projects -name '*.jsonl' -mmin -$((h * 60)) -printf '%T@ %p\n' | sort -rn | head -4 | cut -d' ' -f2- | while IFS= read -r f; do echo \"== \$f\"; sudo -n tail -n 12 \"\$f\" | grep -aoE '\"(type|subtype|timestamp|error|isApiErrorMessage)\":(\"[^\"]{0,200}\"|true)' | tail -n 40; done"
part "VM: errors in the journal"; vm "sudo -n journalctl -p warning --since=-${h}h --no-pager -o short-iso" | tail -n 80
} 2>&1 | hide
BOX
}
main() {
  local self h="${1:-2}" q
  [[ "$h" =~ ^[1-9][0-9]?$ ]] || { echo "usage: vm-logs [hours, 1 to 99]" >&2; exit 2; }
  self="$(readlink -f "$0")"
  if [ -z "${VM_LOGS_LOGGED:-}" ]; then exec run-log vm-logs env VM_LOGS_LOGGED=1 "$(dirname "$self")/ssh-unlock.sh" "$self" "$h"; fi
  q="$(box_part)"; q="${q//\'/\'\\\'\'}"
  ssh -o ServerAliveInterval=30 -t box "sudo bash -c '$q' vm-logs $h" && echo 'vm-logs: done; tell Claude "check vm-logs"'
}
main "$@"; exit
