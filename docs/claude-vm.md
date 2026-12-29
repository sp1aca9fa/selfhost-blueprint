# Claude's VM: how it is built

The detail behind [home-server.md](home-server.md) section 10, which holds the overview, the owner's
routine and what to do when something trips. The files are in `templates/ops/claude-vm/` (the box's
side) and its `guest/` (the VM's side) and `pc/` (the main PC's side of the branch sync); each script's
header (or `--help`) says what it does and refuses. Commands below run on the box unless they say
otherwise; `sudo` marks those that need root.

## 1. What runs where

| Place | What | Main files |
|---|---|---|
| The box (host) | the VM itself (libvirt, `VM_NAME`), the host wall, the guard, the check every minute, the daily bundle, the branch sync, the Wi-Fi watchdog, the apps' backup check, `box-push`, the `claude-vm` command | `install.sh`, `claude-vm.sh`, `claude-vm-wall.sh`, `claude-vm-guard.py`, `claude-vm-check.sh`, `claude-vm-bundle.sh`, `claude-vm-sync.sh`, `box-push.sh` |
| The VM (guest, Ubuntu cloud image) | Claude Code sessions as user `claude` (Remote Control units in login mode, tmux units in token mode, the phone terminal's `claude-term@` units in login mode, section 5), the repos' clones, the guest wall, the audit watch and its stream to the guard, the check queue `qrun`; `vmadmin` is the box's admin user in it, `vmterm` the phone terminal's | `guest/guest-setup.sh`, `guest/managed-settings.json`, `guest/phone-settings.json`, `guest/claude-guard.rules`, `guest/claude-guard-stream.py`, `guest/git-wrapper.sh`, `guest/qrun.sh` |
| The main PC (WSL) | `pc-box-sync`: `pc/*` branches out to the box, `box/main` and `box/vm/*` in | `pc/pc-box-sync.sh`, `pc/pc-box-sync-install.sh` |
| GitHub | the repos; the VM reads private ones with a read-only deploy key each; only `box-push` (run by the owner) writes | |

The VM never holds the apps' data, their `.env` files or a key that writes to GitHub.

**Caps.** The VM has `VM_RAM_MB` of memory (default 6 GiB), `VM_VCPUS` cores (3) and a `VM_DISK_GB`
disk (40), its disk I/O capped by `VM_IO_BYTES_SEC` and `VM_IO_IOPS`. On the box it runs in
`machine.slice`, capped below the apps (`SLICE_CPU_WEIGHT`, `SLICE_IO_WEIGHT` 25 against the apps'
100; `SLICE_MEMORY_HIGH`, `SLICE_MEMORY_MAX`). Only that one libvirt domain may exist (the install
refuses another). Inside the VM, Claude's sessions and test runs share `claude-work.slice`, at most
78 % of the VM's memory (slowed from 70 %), so a heavy test run is slowed or killed before the
guard's stream freezes; verify checks the caps.

**On the box's shutdown.** `libvirt-guests` shuts the VM down cleanly (up to 120 s); at boot the VM
starts by autostart. `box-stop` (home-server section 8) leaves the VM and the guard running and waits
for the branch sync (its timer joins `selfhost-apps.target`); the guard, the check, the bundle, the
watchdog, the backup check and `cloud-rules-check` are in `/etc/selfhost-box/not-apps`.

## 2. The conf

`/etc/selfhost-box/claude-vm.conf`, from `claude-vm.conf.example`. Every value is checked against its
pattern; a bad one stops the script. It holds only the names in the example
(W135 gap 11). The scripts derive the rest, so sourcing the conf does not give them: the VM's address
is `$VM_SUBNET.10` (`VM_IP` in `claude-vm-common.sh`), and there is no `VM_IP` in the conf. A file a
VM session made reaches the PC on its branch, never by a copy: the session commits it on its `vm/<task>`
branch, and the branch sync (section 9) brings it to the PC as `box/vm/<task>` within two minutes. The main ones:

- `SIGNIN_MODE`: `login` (the full sign-in, `claude auth login`, so the phone app opens sessions
  through Remote Control; the owner's choice, G50) or `token` (a long-lived token, sessions in tmux
  reached over ssh).
- `RC_REPOS`: the repos with a session server (`claude-rc@<repo>`, or tmux in token mode). The VM clones
  every repo of `/etc/claude-vm/repos.conf` (from `guest/repos.conf`: public, private, private
  submodules), and the branch sync and the bundle cover all of them. Sessions' tools read their own copies in
  `/etc/claude-session` (`repos.conf`, the same bytes, and `qrun.conf`): the managed Read deny of
  `/etc/claude-vm` closes it to the sandbox too (W148).
- The VM's size and caps (section 1). A changed `VM_IO_BYTES_SEC` or `VM_IO_IOPS` reaches the VM when
  the install runs again (set in place, no new VM).
- `RC_CAPACITY` (sessions per Remote Control server) and `QRUN_SLOTS` (check runs at once): set by the
  load test (section 10).
- `ALLOW_DOMAINS`: the only names the VM may reach (default `anthropic.com claude.ai claude.com
  github.com githubusercontent.com npmjs.org nodejs.org ubuntu.com`, each with its subdomains).
- `VM_HC_URL`: a healthchecks.io check for the VM's alerts (empty: the box's); period 1 hour, grace
  30 minutes, since it gets a success ping each hour nothing alerts.
- `GUARD_ACT` (`stop`, or `alert` to keep the VM running on a trip) and `GUARD_HC_URL` (required: a
  check for the guard's trips alone, period 1 hour, grace 30 minutes).
- `SIGNIN_PROXY` (`off` by default, or `on`: the sign-in kept on the box, section 11) and
  `SIGNIN_PROXY_PORT` (3129).
- `SANDBOX_ALLOW_GITHUB` (section 4); `PUSH_MAX_MB`, `PUSH_FREE_FLOOR_GB`, `PUSH_KEY` (`box-push`); `SYNC_DAY_MB`, `PC_TS_NAME` (the branch
  sync); `LOADTEST_URL`; `WIFI_RESTART_MIN`, `WIFI_REBOOT_MIN`; `TORA_BACKUP_DIR`, `SAKU_BACKUP_DIR`
  (the backup check); `OWNER_USER` (written by the install).
- `PUSHGATE` and the `PUSHGATE_*` names: pushes approved with a passkey ("Passkey push approval", at the end).

A first install on a box with no conf writes it from the example and stops at
`FAIL: GUARD_HC_URL ... is empty`: set both URLs, then `--dry-run`.

## 3. Install, stage 1

`sudo install.sh --dry-run`, then `sudo install.sh` (10 to 30 minutes): packages, the walls, the VM
and its first boot (cloud-init), the guest setup, the guard and the host's timers. No session unit is
enabled. It refuses to start unless `VM_DISK_GB` plus `PUSH_FREE_FLOOR_GB` is free, while
`dpkg --audit` reports a half-installed package, or while another libvirt domain is defined; its apt
run never restarts the apps' services (needrestart suspended). It adds one line to libvirtd's local
AppArmor profile so the libvirt hook can load the wall. A first boot that does not finish prints the
four lines that start it over (run them one at a time, in order, only when told to).

What the guest setup does in the VM (it runs again on every install):

- Claude Code for user `claude`, its managed settings (`/etc/claude-code/managed-settings.json`) and
  each repo's phone sessions' settings (`phone-<repo>.json`, W157; `term-<repo>.json` beside each), the session
  units (`claude-rc@<repo>` in login mode, `claude-tmux@<repo>` in token mode, `claude-term@<repo>` for the phone
  terminal, section 5), `claude-work.slice`, `qrun`, the user `vmterm`.
- Diverts `/usr/bin/git` (the package's binary moves to `/usr/bin/git.distrib`) and puts Claude's git
  wrapper at `/usr/bin/git` and `/usr/local/bin/git`: it refuses what would run code outside the
  sandbox (hooks, filters, fsmonitor and the like from a repo's config or a planted folder).
- One read-only deploy key per private repo, reaching GitHub's ssh on port 443 (`ssh.github.com`,
  since the host wall opens only 80 and 443); the install prints each key with its GitHub page.
- The guest wall, the audit rules and the guard's stream (section 5), the hardening of section 4.
- snapd, fwupd, Ubuntu Pro and motd-news (W113; Pro's apt hooks are cleared in `52claude-guard`):
  their units are masked from the first boot (cloud-init's `bootcmd`) and in every setup run, since each calls hosts outside `ALLOW_DOMAINS` and the fence's refusals would alert at
  every boot; snapd is purged while the audit rules are not yet loaded. snapd back later (a package
  pulling it in) is not purged then (its purge scripts would trip the guard): setup and verify fail and
  name a new VM as the fix (`sudo virsh destroy <VM_NAME>`, then `sudo claude-vm-guard reset
  --rebuild`).

An install that changes the audit rules reboots the VM to load them. If that install stops before the
reboot, the VM keeps a reboot-pending mark (`/var/lib/claude-vm/reboot-pending`, of that boot), and every
later install reboots it under the guard's mark until the mark is gone; verify fails while it stands, or
while `auditctl -l` lacks a watch of the rules (it then sets the mark). On an enabled VM no install or verify
leaves that mark, so the install fails there instead of rebooting and names `sudo claude-vm verify` (which stops
the sessions) first.

How an install changes the guest files (vm-bundle, criterion 4): it unpacks them into
`/usr/local/lib/claude-vm.new`, and from there `guest-setup.sh --stop-sessions` first disables and stops every
session unit, removes the session links into the folder (`qrun`, `push-request`, `todo-file`) and the setup's
stamp; if that fails, nothing in `/usr/local/lib/claude-vm` has changed and the install stops. Then
`guest-update.sh` updates `/usr/local/lib/claude-vm` in place: entries the new files lack are removed, the new
ones renamed in, and the folder itself never moves (on a first setup, with no folder yet, the new one is moved
there whole). This matters because the guard's watch on that folder is tied to the folder itself: the old way
(move the folder aside, move the new one in) dropped the watch until the next boot. An update cut off halfway
leaves the sessions stopped and no stamp, so the next install sets the VM up again. At its end the guest setup
checks that every watch of the audit rules is loaded, as verify does: one missing is loaded again with
`augenrules` while the rules are not locked; when they are locked, the setup sets the reboot-pending mark and the
install reboots the VM; a listing that cannot be read fails the setup.

An install or `apply-loadtest`
that changes the guest setup stops and disables the session units and says to run verify, then
enable; one that changes nothing leaves them running. To take changed scripts, run
`sudo install.sh` from a fresh copy of `templates/ops/claude-vm/`: `sudo claude-vm-install` reruns
the copy installed in `/usr/local/lib/selfhost-box/claude-vm` (enough for a conf change only).
From the PC, `vm-update <commit>` does all of it in one go: push, base copy, fresh copy, install, verify, enable, Go,
stopping at the first failure (`docs/main-pc.md`, "Steps that repeat"). A commit that adds a repo: its keys come
first, before anything is installed, and its clone before verify (section 8). `install.sh` alone refuses such a list.

**Go in the VM.** `vm-update`'s last step, `go-step.sh`, puts Go and the modules of the pinned list `go-files.txt`
in `/opt/claude-vm/go`, root's, each file checked by its sha256; sessions download nothing (`GOPROXY` is that folder).
`Go: FAIL` (exit 3) means only this: the VM and its sessions are up, with the Go they had; the same line again tries Go
alone. Another Go or module needs the PC: its lines `<sha256> <size> <address>` in `go-files.txt` (one Go; each module
with its `.mod` and `.zip`; no comments), `claude-vm-go.test.mjs`, a commit, `vm-update`. `PASS (already there)`: the VM
uses that list. To take Go out, in the VM: `sudo /usr/local/lib/claude-vm/go-setup.sh --remove`.

Before it changes the guest folder, the install stops the sync's timer (it stays enabled and in
`selfhost-apps.target`, so box-stop's check holds) and waits for a sync run under way (11 minutes at most, the
service's 10-minute timeout plus a margin; still running is a FAIL that changed nothing in the VM). In the VM,
`vm-sync-ops` refuses every op while the guest setup stamp (`/var/lib/claude-vm/setup.sha`) is missing, so no
sync runs on half-updated files (vm-bundle fix round 1 item 3).

From its stage 1 (past its refusals) to its exit, an install holds a lock, `/run/selfhost-box/claude-vm-install.lock`
(root's 600, shared, so a second install shows too; the file's time is set at the first install's start, and again at the guest update by an install that holds it alone, and by an install that ends leaving the sync's timer to another); an uninstall
holds it from its start. The kernel drops it once the install and any command it still runs have ended. An
install starts an enabled sync timer it finds stopped after the guest setup, or on its way out (a FAIL, a hangup,
Ctrl-C or TERM; a start that fails prints a warning after the FAIL). It leaves the timer stopped while box-stop runs
(box-stop's lock held) and while another install holds the lock (whichever install ends last starts it). In either
case it starts no to-do sync (checked again before each start), and when the VM needs its to-do copies (a run that
changed something, or a VM not enabled) it fails, to be run again once the other ends. A timer not yet enabled is not
enabled under either hold: the install fails. It also leaves the timer alone on a refusal and in an uninstall. Killed
outright (SIGKILL, a crash), it leaves the timer as it was; the hourly check then alerts. After `box-stop --stop-only`, an install that passes its refusals starts
the sync with the other apps still stopped. An uninstall removes the sync's unit files right after it turns the
timer off, so one stopped part way leaves no timer to start again.

`claude-vm-check` reads the lock hourly (a short try of the lock; a try that fails is read as no install, with a
line naming the lock). While an install under 2 h holds it, the sync's last run is not judged and a timer off
gets a line only. Otherwise a timer installed and set up but not both enabled and active alerts once a day,
`sync-timer-off`: with an install over 2 h ("the sync's timer is off and an install has run for over 2 h
(stuck?)"), with an unreadable or future lock time, or with no install under way ("the sync's timer is off with
no install under way (an install cut off, a stop by hand, or box-stop --stop-only, whose apps stay off until a
boot or their start): sudo claude-vm-install starts it again"); while box-stop runs, a line instead. A timer never
enabled with no guest setup recorded (`claude-vm-guest-sha` missing: a first install not yet at the sync) and a
sync not installed (no unit file) are not alerted.

After a good guest setup the install records its hash in the box's state (`claude-vm-guest-sha`, root's 644;
part of the sync's to-do key, section 5) and then reads each to-do list's copy and id index in the VM
(`vm-sync-ops todo-state`; vm-bundle criterion 5). When the VM is not enabled yet, or a copy or index is not
the one its state names (missing, holding an error, or naming another commit), it starts the sync
(`claude-vm-sync.service`, `timeout 300` each) up to 3 times, 10 s apart, reading again after each. This
runs after libguestfs's appliance (below), so a to-do failure never leaves the appliance unbuilt. Still not
ready is a FAIL naming each list (`sudo claude-vm sync-status`), except on a VM that stays enabled and that
this install changed nothing in: its sessions already run on the copies they have, so it is a warning line,
`to-do copies not current: ...` (vm-bundle fix round 1 item 4). A list not cloned in the VM, or with no
main on the box yet, is only named. The ok line names each list's commit and date, and ` without <path>`
when an optional done file was left out. A dry run starts and reads nothing.

For the trips' evidence (W114, section 6) the install adds `libguestfs-tools` in its own apt run without
recommended packages (it still brings libguestfs's appliance and its dependencies, a few hundred MB),
builds libguestfs's fixed appliance (the small Linux libguestfs boots to read a disk) into
`/usr/local/lib/selfhost-box/claude-vm/appliance` with `libguestfs-make-fixed-appliance` (a few
minutes). It is rebuilt by itself, at the end of an install and at the start of a reset's copy, when the
box's packages changed since the last build (dpkg's status file's time differs from the appliance's
`.version`'s, which the build sets to it) or a part is missing or empty: built into `appliance.new`, tested
there, then swapped in, so a failed build or test keeps the one in use (the uninstall removes it). The test
has the guard read a 1 MB scratch disk through the same unit the reset uses (`claude-vm-guard.py
gf-selftest`) and checks that the unit's cage lets a launch write only in its staging folder (the scratch
disk itself cannot be opened for writing either) and leaves there only the one plain file it named. At the
end of every install the appliance in use is tested too: a failure fails the install, so a box where the
reset's copy could not work is found then, not after a trip. An install that only rebuilt the appliance on
an enabled VM ends "appliance rebuilt and self-tested; nothing else to change" (no new verify). At a reset a
failed rebuild is a warning and the copy goes on with the one in place; while apt or a backup pull runs
the reset builds nothing (a warning says which; the next reset or install builds it). Two builds never run
at once (a lock beside the appliance; the second waits up to an hour), and the reset's copy holds the same
lock shared while it reads, so a build never swaps the appliance under it (it waits for a running build up
to an hour, then copies without the lock and says so).
It adds three host drop-ins: `/etc/modules-load.d/claude-vm-conntrack.conf` and
`/etc/sysctl.d/60-claude-vm-acct.conf` (conntrack counts each connection's bytes and packets, from boot)
and `/etc/systemd/journald.conf.d/60-claude-vm.conf` (the box journal persistent, up to 8 GB, about 30
days). In the VM, the guest setup keeps its journal up to 4 GB and auditd 320 files of 32 MB (about 10 GB, 30 days;
30 files held 4 days, A151).

The VM never reboots by itself (W195): its updates install every day, but a reboot they need waits for the
owner. The guest setup puts `/etc/apt/apt.conf.d/52claude-vm-reboot` (`Automatic-Reboot "false"`, over
the file an older VM was made with, which rebooted it at 05:00) and tells needrestart to leave every session
unit alone (`/etc/needrestart/conf.d/claude-guard.conf`), so an update ends no session. `sudo claude-vm status`
says `VM reboot due: yes`, `no` or `unknown`; section 10 has the reminder.

The install also refuses a box without one Wi-Fi interface, one network manager and a router that
answers (`wifi-watchdog --check`).

Then, as the owner: `claude-vm setup-repos` (clones and records each repo's git folders), and the
sign-in (`claude-vm signin`, then once `claude-vm rc-first`, which answers Remote Control's one-time
question in a terminal) or the token (`claude-vm set-token`). A phone key goes in with
`sudo claude-vm add-phone-key` (Claude's terminal only) or `claude-vm add-phone-admin-key` (the owner's
`authorized_keys`, Tailscale addresses only, no tunnels); a key in one only (section 5, the phone terminal).

## 4. The walls

Three layers keep the VM away from the apps, the home network and the box:

- **The host wall** (`claude-vm-wall`, an nftables table on the box, `claude-vm-wall.nft`): the VM's
  bridge may reach the box only for DNS and DHCP (and, with `SIGNIN_PROXY=on`, the sign-in proxy's TCP
  port from the VM's own address, section 11), and outside only the fence's addresses (below) on
  ports 80 and 443 (and NTP); with `SIGNIN_PROXY=on` and the switch complete (section 11) on NTP only, to
  the time servers' addresses alone, the web going through the sign-in proxy; never the box's other ports,
  the LAN, the router or the tailnet. The libvirt hook
  (`qemu-hook`) loads it before the VM starts and refuses the start when it cannot; `claude-vm-check`
  reloads it within a minute when it differs, or when the conf or the template changed since it was
  loaded (and alerts); a reload that fails stops the VM.
- **The fence (G52)**: the VM's DNS (dnsmasq on the bridge, with `no-resolv` and `no-hosts`) answers
  only names in `ALLOW_DOMAINS`, and the host wall lets out only addresses those answers gave (a set
  with no timeout, kept until the box's next boot and across a wall reload). Everything else is
  dropped and counted for the guard.
- **The guest wall** (`guest/guest-wall.nft`, in the VM): refuses IPv6 and every private address
  from inside, so with the host wall gone the VM still reaches no home, tailnet or box address but the
  box's DNS, and with `SIGNIN_PROXY=on` the sign-in proxy's port on the box's bridge address (tcp, that
  port only). Each `claude-vm-install` renders it and the VM's setup loads it when it changed, so switching
  the proxy needs no new VM. The fence and the router's public address are the host wall's alone. `claude-vm
  guest-wall` lists it; `claude-vm wall-check` probes both from inside.

Inside the VM, Claude's own sandbox (bubblewrap, set in the managed settings) is a fourth wall around
each session's tools: writes only in its worktree, no read of the sign-in, the token, the deploy keys or
other repos' secrets, network only through Claude Code's proxy to `registry.npmjs.org` and `*.githubusercontent.com`
(`github.com` too only with `SANDBOX_ALLOW_GITHUB=yes`; `no`, the owner's G51 answer, keeps it off).

## 5. Inside the VM: sessions and settings

- Sessions start with `--settings /etc/claude-code/phone-<repo>.json`, their repo's own file (W157 D1;
  the units hold `AssertPathExists=` on it, so a repo with no file does not start). Token mode's tmux sessions
  also take `--setting-sources user`, so they read no repo settings. Remote Control's sessions (login
  mode) cannot: they start from main and read main's `.claude/settings.json`. So `claude-vm sync`
  merges nothing (exit 4, `guest/vm-settings-gate.py`) while main's project settings hold a key other
  than `permissions`, `sandbox` or `hooks`, which the managed settings override (managed permission
  rules and hooks only, the managed sandbox): remove the key from main at the PC, then sync again.
  A branch's own settings never reach a session's start.
- The managed settings set the PC's 200k context window (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, the owner, 2026-12-20)
  for every session.
- The plan's usage (the 5-hour and weekly windows), only with `SIGNIN_PROXY=on`: root's `claude-usage.service`
  (`guest/vm-usage.py`, put at `/usr/local/sbin/vm-usage`) asks the box's sign-in proxy once a minute (section 11) and
  writes `/run/claude-usage/usage.json`, which every session may read. The managed settings name it in
  `CLAUDE_USAGE_FILE` (the slug gate's own command too, so it refuses a new agent at its line), so `node /opt/claude-vm/base/current/tools/usage.mjs --json` answers as on the PC, and
  `managed-CLAUDE.md` tells the sessions so. Unknown is never 0: a window no reply has shown yet is `null`; each reading
  keeps the time its reply passed the proxy, so one over 10 minutes old is `stale` although the file is new; an odd
  answer, or none, leaves the file as it was. The setup links the unit itself (a `systemctl enable` would trip the guard),
  restarts it at every run and only warns when it does not start; with the proxy off it removes the unit and its link.
- The managed settings pin what a session or a user setting must not change: no proxy, other CA,
  other API or bridge address or TLS key log; no plugin marketplaces; the Read tool closed to the
  sign-in and to `/proc`. The session units send no crash reports or telemetry.
- Setup pins each repo's git folders and its `.claude` folder in place for the session units, so a
  session cannot move them; in each main checkout also `refs`, `refs/heads`, `refs/remotes` and
  `refs/remotes/origin`, so the protected `main` and `origin/main` files cannot be taken away by
  moving their folder. The sessions also may not write the reflogs root's fetches and the move of
  `main` append to: in a main checkout `logs/HEAD`, `logs/ORIG_HEAD` and `logs/refs/heads/main`, and
  in every git folder, submodules' included, the folders `refs/remotes` and `logs/refs/remotes` (every
  origin branch and the PC's branches, only root's fetches write there), all made by setup. Not `origin`
  and `box` below them: git removes those as empty folders when their last branch goes, which every
  verify's sync test does. A link at a folder below them would turn root's fetch into a write or a
  delete where it points (the PC's branches pruned into `refs/heads`, `main` included). `logs`, `logs/refs`,
  `logs/refs/heads` (main checkouts) and `logs/refs/remotes` are pinned the same way, so no link can stand there between the fetch's link check and its write. The pins keep the contents writable: a session
  still makes and moves its `vm/*` branches. `vm-verify` has its session try to move each pinned folder of the main checkout, its submodules' git folders included. A change to that list restarts the units that run (their sessions end).
  The repos' git folders have no `commondir`; root's git and `vm-git-serve` pin `GIT_COMMON_DIR`.
- Remote Control's units (login mode) start again 60 s after any end, however often (W195): after an outage
  of the web or the sign-in the sessions come back by themselves. Units that keep restarting are alerted
  (section 10). Token mode's tmux units and the phone terminal's still stop after 5 starts in an hour.
- Tests, typecheck and builds go through `qrun`, which lets `QRUN_SLOTS` run at once (its count is in
  `/etc/claude-session/qrun.conf`).

### The owner's agents, commands, rules and hooks (vm-parity)

- **Copies.** Root keeps two copies, each at a pinned commit: `base`, the blueprint's
  `claude/agents/`, `claude/commands/` and `tools/{stop-gate,agent-slug-gate,usage,nested-git-check}.mjs`, and
  `rules`, the private repo's `claude-global/global-rules.md` (an exact copy of the PC's
  `~/.claude/CLAUDE.md`, [claude-setup.md](claude-setup.md)). They sit in
  `/opt/claude-vm/{base,rules}/<sha>/`, with `current` naming the one in use. `guest/vm-base.py` reads
  them from the VM's own clones (the recorded git folders, not a session's files). It rehashes every
  object it reads, takes only those paths, and only plain files: a link, a gitlink or an odd mode
  refuses the copy. A pin must be on origin/main's first-parent chain. Before a pin, root asks
  GitHub for its main (`git ls-remote`) and fetches the clone: a pin is never taken from an
  `origin/main` a session could have moved, and one that differs from GitHub's after the fetch
  fails the pin. Every fetch root runs first refuses a link at `refs`, `refs/remotes`, `refs/remotes/origin` or `refs/remotes/box`, or under the last two, and at or anywhere under `logs` (the reflogs a fetch and the move of `main` append to, `logs/ORIG_HEAD` included). It fetches no tags and never writes `FETCH_HEAD`. It drops the clone's copies of branches deleted on GitHub, never `origin/main`: a GitHub without `main` fails the fetch and no ref changes. Afterwards it
  requires `main` and `origin/main` still as loose files.
- **Links.** `~/.claude/agents`, `~/.claude/commands` and `~/.claude/CLAUDE.md` are root's links to
  `current`. A file already at one of those names is renamed to `<name>.pre-vm-parity` and kept.
  `~/.claude` is closed to the sandbox's writes. The managed settings also deny the Edit tools there
  (CLAUDE.md, `rules`, `agents`, `commands`, `skills`, `hooks`, `output-styles`, `plugins`), so a
  session cannot add its own rules or agents. Auto-memory stays off, and the VM gets no copy of the
  PC's memory (W135 gap 5): the lasting rules are in the global rules copy, the memory also holds the
  owner's personal facts, and a worktree session's memory folder would not carry to the next session.
  A VM session leaves what the next one needs in the repo's hand-off or its actions file.
- **Other differences, by design** (W135 gaps 8, 10):
  - Claude Code's version: nothing in the setup updates it in the VM. The guest setup installs it only
    when it is missing, and its own updater was seen to stand still (2.1.353 from 2026-12-21 to 12-29 at
    least, five releases behind at the end; the cause is not settled). `claude --version` in the VM tells;
    which models a family name means depends on it ([claude-setup.md](claude-setup.md), "Agents").
  - `gh` is not in the VM (only `box-push` writes to GitHub); the VM has no MCP servers or claude.ai
    connectors (managed MCP only), and no shared agent or command uses one.
- **Pins.** Setup pins GitHub's main at the first install. After that a pin moves only
  by `sudo claude-vm base-advance` (both kinds to GitHub's main; it fetches and checks origin/main
  against GitHub first, so no sync is needed; the copy is made again). A rules or agent change pushed from the PC therefore waits for that command.
  `claude-vm status` shows each kind's pin, `pin behind origin/main by <n>`, the links, and how many
  times the stop gate allowed a stop after an error in 24 h, with the newest one's time (`hooks:`;
  each such line goes to the VM's journal under `claude-vm-hook`). The hourly check alerts when the
  newest is later than the one its last run saw (state in `claude-vm-hook-errors.last`), so an old
  error leaving the 24 h cannot hide a new one; errors with no time, or dated over 15 min ahead of the box, are compared by count in `claude-vm-hook-errors.count`: a rise alerts once; a rising count also alerts when a clock stepped back dates the new error earlier, and one dated ahead alerts when it is later than the last one dated ahead). A pin behind for over 24 h while a file the copy takes changed shows a `STALE` line.
  That line is information, so the status stays green, but the hourly check alerts on it on its own:
  once for each kind and pin, then once a day while it lasts (state in `claude-vm-base-stale`). A
  change only elsewhere in the repo never counts. The comparison rehashes every object, as the copy
  does, so a forged object in the clone counts as a change. The hourly check also alerts when a link
  is wrong. A base agent or command can be overridden by a project agent with the same frontmatter
  `name:`, a project command with the same file name in any subfolder, or a project skill
  (`.claude/skills/<name>/SKILL.md`, named by its `name:` or its folder) with a base command's or
  agent's name. Verify fails on any of these in any main checkout.
- **Hooks.** The managed settings run four hooks through `/etc/claude-code/hooks/dispatch`; the
  slug gate in every session, wherever it started, the other three only under `/home/claude/code`:
  - the slug gate before Agent and Task (5 s);
  - the VM's tracker after Edit, Write, MultiEdit and NotebookEdit (5 s, `|| true`);
  - the stop gate at Stop (its own 1.8 s budget inside a 10 s hook timeout, `|| true`, unlike the
    PC; verify times it on a cold cache, subtracts node's own cold start, and fails when the rest
    is over 1.5 s or the whole hook over 8 s; it also requires the hook's stderr in the journal);
  - the nested git check at Stop, after the stop gate (10 s, `|| true`; below).
  A missing copy makes dispatch exit 2, which blocks; on Stop that would trap every session, so both
  Stop hooks are off until the copy is back, and `claude-vm status` names it.
- **How the hooks run.** `dispatch base <script>` runs root's copy of `tools/<script>`; `dispatch all
  <script>` runs a VM script from `/etc/claude-code/hooks/all/`. Both run:
  - without `CLAUDE_PROJECT_DIR`, so the gate takes its root from the hook's folder, the session's
    worktree;
  - with `CLAUDE_VM_HOOK_GIT=strict`: the git wrapper then runs git only in recorded git folders and
    their worktrees, and refuses `--git-dir`, `--work-tree`, `--bare` and links on the way;
  - with their stderr passed on to Claude Code and copied (first 20 lines) to the journal.
  The VM's tracker writes only a plain file with one name, under a git-ignored `.agent-runs/`, and
  refuses links, FIFOs and hard links. When the git wrapper refuses its folder, it records nothing
  and says so in one stderr line (the journal).
- **To-do lists (part 2a, W135 gap 6).** Root keeps a read-only copy of each private repo's to-do
  lists, as `guest/todo.conf` names them (the actions index and its item folder; for the blueprint's
  private repo also `global-actions.md` and `global-waiting.md`), at GitHub's main, in
  `/opt/claude-vm/todo/<repo>/<sha>/` with `current` naming the one in use. The box's sync asks for it
  (`vm-sync-ops todo <repo> <sha>`, run as root) after vm-main, when its key changed: that main, the UTC hour
  and the VM's guest setup (`claude-vm-guest-sha` in the box's state, which the install writes after a good
  guest setup; vm-bundle criterion 5), so a new guest setup makes each copy and its index again at once. A
  repo with no main on the box yet keeps the key `nomain <guest sha>` and is only named.
  The copy comes from the recorded git folder's objects through `guest/vm-base.py todo` (rehashed,
  plain files only, at most 6 levels, 2,000 files and 16 MiB; no name starting with a dot, no
  `CLAUDE.md`, `AGENTS.md` or `.claude`, in any case). A failure shows as vm-main's
  (`todo: <reason>`) and is tried again on the next run. A path todo.conf marks with a leading `?` (the done
  files, W171) is optional: a plain file of at most 1 MiB, left out when missing, larger, or not a plain file
  there (a folder, a link, or under a part that is not a folder; vm-bundle fix round 1 item 6), and the answer then
  ends ` (without <path>)` (`claude-vm sync-status` shows `todo-without`). A leading `+` marks an optional folder (A142: the
  global row's `reports` and `builds`, which items name): at most 600 files and 8 MiB, left out and named like a `?` path when
  missing or larger; a link, a name that is not plain or a file over 1 MiB in it is left out alone, and `VM-COPY.txt` says how
  many. Such a folder can never stop the list's copy. The `+` folders go to a copy of their own,
  `/opt/claude-vm/todo-more/<repo>/current/`, made first from the whole row (so a row refused there stops both, as
  before); the list's copy holds none of them (A142 security review finding 3: Kanri's share of the global list does not
  reach the setup's reports). Each copy holds `VM-COPY.txt`: the
  commit, its date (UTC) and the paths copied or left out, so a session knows the copy is GitHub's main as of
  then: the owner's last push, or for the global list also the last to-do the box filed (the managed CLAUDE.md says so); the id index carries the same `date`. Beside `current`, root
  writes `NOT-FILED-YET.txt`, the to-do entries the owner approved that the PC has not filed yet (vm-usage-todos
  part 2): the sync passes the `vm/todo-<key>` tips GitHub holds on that command's stdin (the newest 2,000), and
  `vm-base.py unfiled` reads each commit by its id, rehashed, never by a ref of the clone, leaves out the keys in
  the copy's `vm-filed.txt`, and shows the newest 50 (64 KiB at most), every word of an entry (its kind, title, `from`
  and text) behind `|`, and its head says that the owner approved only the title line. An entry it cannot
  read, whose form is not `todo-file`'s, which the PC's filer would refuse (a kind the list does not take, text that
  reads as the owner's) or whose message does not match its file, is named by its key with the reason; what is not shown is counted. Its first line has the time it was made: over 2 hours old is not current
  (GitHub not read since). A copy at the same
  sha is made again when its `VM-COPY.txt` is missing or names other paths (a todo.conf change); files and
  folders the new paths no longer name are removed from it (vm-bundle fix round 1 item 5). Each session reads only its own repo's lists
  (W157 D2, below). The paths are generated by `vm-settings.py --todo-dir` after checking that the folder
  and its two parents are root's with no group or other write; they are never taken from a base file. The
  folder is denied for writes (sandbox and Edit rules). `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` is refused.
  The global list needs no tap (A142): a session in any repo files, notes, answers and closes its items with `todo-file`, and
  the box puts each into GitHub's main within about 2 minutes: section 13, "To-dos without a tap". What follows is the
  route with a tap: for a project's own list, and for the global list while the box is not filing. Part 2b
  (W135), with the push gate on (section 13): a session files a new item or a note with `todo-file new
  <kind> <prefix> <title>` (the body on stdin) or `todo-file note <id>`, and lists its entries with
  `todo-file list`. It writes one commit on the list's `origin/main` adding only `vm-todo/<key>.md`
  (`vm-todo 1`, the key, kind, prefix, title or note, `from: <session repo>`, then the body) to a
  branch `vm/todo-<key>` of its own repo's list (the private repo todo.conf names: a submodule's or a
  nested clone's, or the repo itself), never a public repo, then files its push request; the owner
  approves it on the phone and the PC's `actions-index.mjs build` files it (off until `vmIngest`). With
  `--for global` after its arguments (W159) the kind, prefix and a note's id (its item or `detail/` file)
  are checked against the global list's copy (todo.conf's row whose first path is `global-actions.md`;
  it can be an hour behind, so a note on a newer item goes in the reply), before the body is read, and
  the entry is marked (`for: global` after `from:`, the message `vm-todo for global: ...`) for the
  global list's filer to read from the project's refs, only while that project's own list has
  `vmIngest` on in its worktree and on `main` (until then, and until that project re-copies
  `actions-ingest.mjs`, its global entries wait on their branches); a session whose own list is that row (the blueprint's main checkout) writes it
  unmarked, as without the flag. The
  commit's whole message is `vm-todo: <kind> <prefix>: <title>` (a note: `vm-todo: note on <id>`) and the
  PC files only an entry whose message matches its file byte for byte; kinds are the list's `vmKinds`
  (default step, decision, comment, idea; never `waiting`), the body at most 20 lines, and a title
  reading "your reply waits" is refused. The PC turns `vmIngest` on in a list (its `_config.json`:
  `private/actions/` in the blueprint, `private/ops/actions/` in saku and kanri, `collectors/ops/actions/` in
  tora-v2; it also stops the global list reading that repo's marked entries) only after one test entry from
  that list's sessions, approved on the phone, files as expected, and
  again after a rollback only once a sync run that read GitHub shows every `box/vm/todo-*` tip equal to GitHub's; to roll back, it first
  sets `vmIngest` false in every list, and only then is the box reverted (an older sync re-gates a
  waiting tip and could pass it unapproved). No
  id is picked in the VM. Refused, with "put it in your reply": no list reachable (a worktree reaches
  no nested clone's `.git`, so a blueprint phone session puts its items in its reply), the gate off,
  20 entries that day, a title or body outside the grammar. The managed CLAUDE.md says so. `claude-vm
  verify` checks the to-do copies these ways. "to-do copies" fails when a copy is not the one
  `todo-<repo>.sha` names or not the commit the clone's `origin/main` names, holds a link, or is
  not root's or is writable by others, when its id index (or its `<list>` folder or `todo-ids`) is missing, a
  link, not root's, writable by others, holds an error or names another commit (vm-bundle criterion 5), and when a cloned repo with an `origin/main` has no copy; a
  repo not cloned or not fetched yet is only named (as is a missing `NOT-FILED-YET.txt`, section 7), and so is a copy behind an `origin/main` a fetch moved under 10 min ago (its reflog's time: the box's next sync follows). Root writes a nonce file in every list's folder
  (`/opt/claude-vm/todo/<list>/.verify-<n8>/`, laid out as a copy and read through its `current` link; deleted at the
  end). "to-do folder readable" fails unless the planted-settings session's Read tool returns its own list's nonce
  (V2), and "another repo's to-do list refused" unless its Read of another list's is refused (V1); its Read of a
  nonce file in `/var/tmp` must stay refused too. "to-do lists per repo (<repo>)" fails unless the probe, in that
  repo's session, reads its own lists' nonces (sha256 matched by root) and none of the others', nor another list's
  id index (`/opt/claude-vm/todo-ids/<list>/index.json`; the global list's is every repo's), nor (login) another
  repo's checkout or `.git`. "a unit with no phone file does not start" starts a throwaway
  `claude-rc@verify-<n8>`, whose file never exists: it must fail with `AssertResult=no`. With the push gate on it also runs `todo-file --verify <n8>`
  in a held session of each repo whose list is cloned (the attack's for the main repo; one more each
  for the others, in a worktree root makes in login mode, the main checkout in token mode): "todo-file
  in a session (<repo>)" fails unless a branch `verify-<n8>-todo-<key>` (never `vm/`, so the sync never
  carries it) is the one printed, in that list's git folder only, one commit on `origin/main` adding
  only its entry with the nonce, and `push-request <list>` on that branch (target its own name, which the box refuses) is listed by `vm-git-serve pusher requests <list>` run as vmfetch (the pair is deleted after); in login mode the blueprint's worktree session must get the refusal
  and write nothing. "todo-file moved no other ref" fails when a branch (but main, which the sync
  moves) changed in any repo's git folder or a verify branch appears where no list is. The verify
  branches are removed after, and each extra session is a real Claude call. "blueprint private hidden
  from a worktree session" (login, gate on or off) fails when that session reads
  `private/global-actions.md` or `private/.git/HEAD` as they are, or lists anything in `private/`.
  "to-do id indexes read in sessions" (vm-bundle criterion 2; when a session files) fails unless the probe, in
  each filing session (the attack's too), ran `todo-file --index-check <list>` for each of its lists (and the
  global list for `--for global`) and got `index <list> ok <sha>` with the commit root's index names, as root
  read it before the sessions or after them (a sync may move it meanwhile; a FAIL names both, vm-bundle fix
  round 1 item 7). A refusal
  shows todo-file's own reason and the session's view: its uid, the owner and mode of the index, its list folder and todo-file,
  and `claude --version`; a session that did not run is "not tried".
- **Each repo's lists (W157 D1, D2, D2b).** A list belongs to a top-level repo when it is that repo's own
  todo.conf row or the row of one of its submodules or nested clones (repos.conf's parent); plus one share,
  `TODO_SHARE` in `guest-common.sh` (`selfhost-blueprint-private:kanri`, the owner's triage 2026-12-17):

  | Repo's sessions | Lists they read |
  |---|---|
  | selfhost-blueprint | selfhost-blueprint-private |
  | saku | saku-private |
  | tora-v2 | tora-collectors |
  | kanri | kanri, selfhost-blueprint-private (the global list) |
  | kumo | kumo-private |

  `write_settings` writes `/etc/claude-code/phone-<repo>.json` for each top-level repo (`vm-settings.py
  --repo-phones --todo-share`) and deletes the generic `phone-settings.json` and any stale file. Each holds
  its own Go caches (`env`, and their folder in `sandbox.filesystem.allowWrite`),
  `permissions.additionalDirectories` and `sandbox.filesystem.allowRead` with exactly its lists' folders
  (`/opt/claude-vm/todo/<list>`); `allowRead` also holds the id index folder of each of those lists and of
  the global list (`/opt/claude-vm/todo-ids/<list>`, the global list's for every repo: todo.conf's row whose first
  path is `global-actions.md`; never the bare `todo-ids` folder, vm-bundle fix round 2, criterion 6: a session
  reads no other repo's main sha, commit date, ids or prefixes). A list whose row has a `+` folder also gives its own
  repo's file (never a share) `/opt/claude-vm/todo-more/<list>`. The managed file adds no folder and puts
  `/opt/claude-vm/todo`, `/opt/claude-vm/todo-ids` and `/opt/claude-vm/todo-more` in `sandbox.filesystem.denyRead` only, never as a `Read()`
  rule. Why (docs read 2026-12-17, CLI 2.1.349):
  - list keys merge across settings files, so a managed grant could not be narrowed by a repo's file
    (https://code.claude.com/docs/en/settings);
  - the Bash sandbox's read block hides only the home roots (`/home` and the like), not `/opt`, so without the
    `denyRead` sandboxed Bash read every copy; `allowRead` re-opens a path inside a `denyRead` region and merges
    across files, `--settings` included
    (https://code.claude.com/docs/en/settings-reference#sandbox-filesystem-allowread);
  - with `allowManagedPermissionRulesOnly`, deny rules in `--settings` files are ignored, so a managed
    `Read()` rule on the folder would close each session's own list for good (same page);
  - the docs name only user and managed `additionalDirectories` as working folders for the Read tool's block
    (https://code.claude.com/docs/en/settings-reference#permissions-blockreadsoutsideworkingdirectories) and are
    silent on `--settings`, the only per-repo route Remote Control has
    (https://code.claude.com/docs/en/remote-control). `claude-vm verify`'s "to-do folder readable" shows whether
    the installed version honors it; if not, a session cannot read its own list (it fails closed).

  `todo-file --for global` (Saku and Tora sessions, which cannot read the global list) checks the kind, prefix
  and note id from root's id index instead: `/opt/claude-vm/todo-ids/<list>/index.json` (root's, 644, in a
  755 folder of its own per list; `{sha, kinds, sections, prefixes, ids}`, no titles or text, or `{sha, error}`
  when the copy could not be read; both with `date`), written by `vm-base.py todo` after each copy swap. The
  flat `todo-ids/<list>.json` files of before fix round 2 are removed by the guest setup (`todo_dirs`, a link
  removed, never followed) and by the next index write. todo-file opens the list's folder and then the file in
  it without following a link and refuses either when writable by group or others. "Root's" is judged by the
  owner rule (vm-bundle F4): the index and its `<list>` folder must be owned by the uid that owns todo-file's own
  file and not by the caller. The `todo-ids` folder above them is only required to be a real folder: inside a
  session the managed `denyRead` shows it as the sandbox's own empty folder, owned by the session's uid, with only
  the allowed `<list>` folders in it.
  Claude Code's sandbox runs Bash in a user namespace where root's files show as uid 65534, so a test for uid 0
  refused every index there (W160 item 4, now closed). A failed index write leaves the previous index until
  the next run. `todo-file --index-check <list>` prints `index <list> ok <sha>` or `index <list> refused
  <reason>` (exit 1): the same checks a `--for global` entry gets, without writing anything; verify's probe runs
  it in each filing session. `vmprint` hashes every `phone-*.json`, so a changed file voids the verify pass.
- **Nested git check (W140).** A second managed Stop hook, after the stop gate: `dispatch base
  nested-git-check.mjs` runs root's base copy of `tools/nested-git-check.mjs` (timeout 10 s, above its
  7 s scan budget; `|| true`, since it refuses by its JSON). Under the dispatcher's
  `CLAUDE_VM_HOOK_GIT=strict`, with `/var/lib/claude-vm` root's, it runs in VM mode: the protected repos
  are the git wrapper's list (`/var/lib/claude-vm/gitdirs`), each recorded `.git` folder that still holds
  its recorded inode; one moved, replaced or gone is flagged, and its repo's tree is still scanned. A
  submodule's `.git` file passes only when it leads to a recorded folder under its repo's
  `.git/modules/` whose `core.worktree` is that file's folder. The rest of the scan is the PC's
  ([claude-setup.md](claude-setup.md), "Nested git check"). Its record of refused paths,
  `/home/claude/.local/state/nested-git-check/`, is outside the sandbox's writes and denied to the Edit
  and Write tools. A list missing or unreadable lets the stop through, with a line in the journal (tag
  claude-vm-hook); the git wrapper then refuses every git under `~/code` anyway. A base copy older than
  the VM mode runs in PC mode: the VM's settings deny no commondir, so it scans nothing and lets every
  stop through. `--vm --list` prints what it flags.
- `blockWritesOutsideWorkingDirectories` is not set, since it would stop `isolation: worktree`
  subagents.
- Hardening: kernel modules and kexec switched off once boot is done (a new module needs a reboot),
  cron closed to every user, io_uring off, no core dumps, ptrace closed.

### Claude's terminal from the phone and the PC (A123)

The full Claude Code the owner uses on the PC (every slash command, `/build`, `/wrap`, the status line) in
a terminal that stays open, shown on the phone (Termius) and the PC at once: start on one, go on from the
other. Login mode only, and only with `SIGNIN_PROXY=on` (section 11: the VM then holds only fake sign-in
files). Remote Control (`claude-rc@`) runs beside it, unchanged.

**One tmux server per repo, two ways in.**
- In the VM, `claude-term@<repo>` (each repo of `RC_REPOS`) runs a tmux server as `claude` on
  `/run/claude-term/<repo>.sock`, from root's conf `/etc/claude-vm/term/<repo>.conf`, with `claude-rc@`'s
  hardening (the binds drop-in, its environment, `LimitCORE=0`, no telemetry) in
  `system-claude\x2dterm.slice` (a copy of `claude-work.slice`). The attach command
  `/usr/local/sbin/claude-term-attach` makes or joins the server's one session, `claude`. tmux makes a
  socket named with `-S` for its owner alone (0600, whatever the umask), so the unit opens it to its group,
  `claude-term` (`vmterm` only), right after the start (`ExecStartPost`, 0660).
- The phone: ssh to the box as `claude-phone` (a system user with no password; its keys only in
  `/etc/ssh/claude-vm-phone.keys`), whose one command is the hop
  `/usr/local/lib/selfhost-box/claude-vm/phone-hop.sh`; the hop goes on as `vmterm` in the VM with the
  box's own key (`/var/lib/claude-vm-phone/id_ed25519`, the VM's host key pinned beside it), whose one
  command is the attach. The phone's key never reaches the VM; nothing is forwarded on either hop. The hop
  refuses, before any ssh: `phone-hop: refused: not a repo name (send nothing for the menu)` and
  `phone-hop: refused: Claude's terminal needs a terminal (ssh -t)`. It runs as `bash -p` (no `BASH_ENV`,
  no function from the environment).
- The PC: `ssh -t box claude-vm term <repo>` (the owner, no sudo; without a repo as below) runs the same
  attach as `vmterm`, through `vmadmin`.
- `vmterm` (made in both modes): groups `vmterm claude-term` only, password locked, no sudo. It reaches
  the server only as a tmux client (`server-access -w vmterm`), so every window is the server's child. Its
  one key line: `restrict,pty,from="<box address>",command="/usr/local/sbin/claude-term-attach"`, and its
  `vmterm@<box address>` token in the VM's `AllowUsers` line.

The attach takes the repo given, else the only repo, else shows a numbered menu (`1. <repo>`, ..., then
`repo number: `, 60 s). Its refusals, one line and exit 1: `claude-term: '<repo>' has no phone terminal
(repos: ...)`, `claude-term: the box's sign-in proxy is off: no phone terminal without it`,
`claude-term: claude-term@<repo> is not running: claude-vm enable on the box`, `claude-term: no repo chosen`.

**In the terminal.** Every window runs Claude Code directly, no shell between: `claude --setting-sources
user --settings /etc/claude-code/term-<repo>.json --worktree`, so each session works in its own worktree off
main, never in the main checkout that `claude-vm sync` moves. `term-<repo>.json` is the repo's
`phone-<repo>.json` plus `disableSkillShellExecution` (a skill's !`cmd` block would run outside the
sandbox); the managed settings set the same key for every session, Remote Control's too (W175), and the
file keeps its own. `vmprint` hashes it with the others. Keys, after `Ctrl-b`: `c` a new window (a new session),
`n`, `p`, `0`-`9` switch, `d` detach (the sessions run on), `[` or `PageUp` scroll back (`q` or `Escape`
leave). Nothing else is bound: no command prompt, menu, `run-shell`, copy to a command, hook or mouse.
The window takes the size of the screen used last; the bar shows the repo's name.

**No shell, and why `!` is blocked.** A person at Claude Code has three ways out of its sandbox: an editor
(Ctrl-G, `/memory`), a skill's !`cmd` block, and `!` shell mode, whose commands Claude Code's docs say run
outside the sandbox whatever `allowUnsandboxedCommands` says, with no setting that turns it off (Remote
Control has no `!`). So each window sets `EDITOR`, `VISUAL` and `BROWSER` to
`/usr/local/lib/claude-vm/no-editor` (`claude-vm: no editor on Claude's terminal from the phone`) and
`SHELL` and `CLAUDE_CODE_SHELL` to the gate `/usr/local/lib/claude-vm/term-bash/bash`, which runs
`/bin/bash` only where the network has `lo` alone (inside the sandbox) and otherwise exits 126 with
`claude-vm: no shell outside the sandbox on Claude's terminal from the phone (interfaces: ...)`. Each
refusal is logged (journal tags `claude-term-editor` with `refused`, `claude-term-shell` with `refused kind=<k>`:
`bang` for verify's `!` probe, `hook` for a managed hook, `other` for the rest). tmux's own shell is
`/usr/sbin/nologin`. Whether `!` takes `SHELL` is not documented, so verify proves it on a live window;
`sudo claude-vm term-check` runs the VM's terminal checks alone (about 3 min, after an install and before
enable; it writes no stamp, so enable still needs verify; it refuses while any session unit is on or an
install or verify runs, since it puts the guard in maintenance for its run). The
guard accepts `claude` under the tmux server under systemd for `claude-term@`; a shell between trips it.

**What a stolen phone opens.** With its terminal key: Claude Code in the VM in a repo of `RC_REPOS`, as
`claude`, with fake sign-in files, new sessions included, and nothing Claude's sandbox does not allow. No
shell or command on the box or in the VM, no forwarding, Tailscale addresses only: each key line is
`restrict,pty,from="100.64.0.0/10,fd7a:115c:a1e0::/48",command="<the hop>"`, and the drop-in's
`Match User claude-phone` adds `DisableForwarding yes`, `PermitTunnel no`, `PermitUserRC no` and the hop
as `ForceCommand`. An admin key (below) on the phone opens the owner's box account too.

**Two key commands; a key in one route only.**
- `sudo claude-vm add-phone-key` (Claude's terminal): `paste the key line: `, then `added phone key
  SHA256:... (Claude's terminal only)` (or `phone key SHA256:... is already there (Claude's terminal
  only)`), then one line per admin key. Refused with `claude-vm: FAIL: ...` without sudo, in token mode,
  with `SIGNIN_PROXY` off, under the phone-off mark, before the install made the route, and for a key that
  already opens the owner's account: `this key already opens <owner>'s box admin account: make a second
  key in Termius for Claude's terminal; nothing added`.
- `claude-vm add-phone-admin-key` (the owner, no sudo; the old `add-phone-key`, renamed): a line in the
  owner's `authorized_keys` with `from="100.64.0.0/10,fd7a:115c:a1e0::/48",no-port-forwarding,
  no-agent-forwarding,no-X11-forwarding`, comment `phone`: `added phone admin key SHA256:... (opens
  <owner>'s box account; Termius lock on: G62)`. Refused for a key of Claude's terminal (`this key already
  opens Claude's phone terminal: make a second key in Termius for the box admin account; nothing added`).
  No code removes an admin line; keeping one is the owner's G62.

**Install, phone-off and phone-on.** While the route stands (login mode, `SIGNIN_PROXY=on`, no mark
`/var/lib/claude-vm/phone-off`), `claude-vm-install` makes `claude-phone`, the hop's key, the keys file
(empty, 0644, made once and never emptied) and, last, `/etc/ssh/sshd_config.d/99-claude-vm-phone.conf`;
otherwise it removes them: the keys file aside first, then the user (its sessions ended, killed again until none
is left), then the drop-in, and says `claude-vm-install: phone route turned off by this install (keys kept aside
as <file>.off.<time>): after turning it back on, run sudo claude-vm add-phone-key again`, or, with no keys file
there, `claude-vm-install: phone route: finished removing what an earlier run left (no keys file was there)`. A
step that fails stops the install: `claude-vm-install: FAIL: the phone route was not fully removed (<what>): run
sudo claude-vm-install again` (an interrupted sshd change that cannot be undone is one). Every sshd change, on the box and in the VM, goes
through `guest/sshd-apply.sh`: the new config is proven with `sshd -t` and `sshd -T` (the owner's
effective config unchanged, in the VM `vmadmin`'s and `vmfetch`'s but for `AllowUsers`; the route's lines
present) before one atomic move and one reload; a change cut off between the two is put back by the exit
trap or the next run (an install puts it back before it touches the route, and stops if it cannot).
- `sudo claude-vm phone-off` (a lost phone) writes the mark first, then takes the box half down (the keys
  file aside, so no key opens the route from that moment; the user's sessions ended and the user removed;
  then the drop-in), then the VM half (capped at 120 s; a link that stops answering ends in 15 s). It prints
  `phone route: box half off (no sshd drop-in, no user claude-phone; keys kept aside as
  /etc/ssh/claude-vm-phone.keys.off.<time>)` (the file's real name; `no keys file` when there was none),
  `phone route: VM half off (claude-term@ units stopped, vmterm's
  key removed)` and `phone route: off`. Each half is tried whatever the other gave. A box step that fails:
  `phone route: box half NOT off: <what>`, then `claude-vm: FAIL: the box half is not off (<what>), though no
  phone key opens it any more: run sudo claude-vm phone-off again` (if the keys file itself could not be
  moved: `...: run sudo claude-vm phone-off again; until it works, sudo mv /etc/ssh/claude-vm-phone.keys
  /root/ stops every phone login`). A VM that does not answer: `phone route: VM half NOT confirmed off: ...`,
  then `claude-vm: FAIL: the box half is off, so the phone reaches nothing; run sudo claude-vm phone-off again
  once <VM_NAME> answers`. Safe to run again. While the mark stands every install keeps the route off and
  runs the VM's `guest-setup.sh --phone-off`. If the drop-in itself misbehaves:
  `sudo rm /etc/ssh/sshd_config.d/99-claude-vm-phone.conf && sudo systemctl reload ssh`.
- `sudo claude-vm phone-on` removes the mark: `phone route: on at the next sudo claude-vm-install (then
  sudo claude-vm add-phone-key)`. phone-off disabled the `claude-term@` units, so verify and enable follow
  the install. The old keys file stays `.off`; after a theft the new phone's key goes in fresh.

**Verify and enable, the term checks apart.** The `!` gate is first proven on the real VM; were its checks
part of verify's PASS, one failing would keep Remote Control off too. So, with the units running, verify
checks the route on its own lines, which never count in `PASS (n of n)` and never fail verify:
`verify: term: phone route: sshd for claude-phone: ok`, `... drop-in last: ok`, `... every key line
restricted: ok`, `... hop refusals: ok`; then the VM's `term-window` op on `claude-term@<first repo>`,
its lines indented (`verify:   term-check: PASS <name>`, `verify:   term-window: guard-window <t0> <t1>`),
summed up as `verify: term: VM: the term route on claude-term@<repo>: ok`; then `verify: term: guard: no
act during the term window: ok`: no trip, alert or log in the guard's record from just before
`claude-term@<repo>` is started to 5 s after the op, on the box's clock (a miss: `<n> act(s) in the guard's
record from <t0> to <t1 + 5> (the box's clock)`). The VM's own `guard-window` line is for information only. A miss reads `verify: term: <check>: FAIL <why>`. With the route off:
`verify: term: not checked: the phone route is off (SIGNIN_PROXY=off or sudo claude-vm phone-off)`. The
VM's checks: term files as setup installed them (each repo's conf and `term-<repo>.json`), vmterm account, vmterm no sudo, term conf parses clean,
term conf keys exact, term no hooks, term options as configured, term vmterm access rw, term non-member
refused, term attach refusals, term window runs claude directly with the pinned environment, term input
screen shown, term editor refused, term ! commands refused outside the sandbox (only the probe's own
`kind=bang` refusal counts; its file looked for again for 5 s after it), term Bash and hooks work under the
gate (no `kind=hook` refusal during that session; other refusals in that time are shown as `term-window: the
gate refused <n> other command(s) during the Bash check (shown only)`), term socket unreachable from a session. Every repo's conf is also loaded once on the live
server (`tmux source-file -n`). The pass stamp records `term=pass` or
`term=fail:<first failing check>` (its name, `-` for spaces and signs; or `phone-route-off`, `token-mode`). `sudo claude-vm enable` links
`claude-term@` only on `term=pass`; otherwise it starts the others and says `the phone terminal stays off:
verify's term checks did not pass (<reason>)` (a stamp from before A123: `no-term-checks-in-this-verify`),
or, after a phone-off since verify, with `SIGNIN_PROXY` turned off, or with the route's drop-in or keys file
not on the box, `the phone terminal stays off: the phone route is off or not yet set up by sudo
claude-vm-install`.

**Status.** `claude-vm status` adds, as information (never a fail): in login mode
`claude-term@<repo>: <state>, restarts N` per repo; `phone route: on, N key(s)` or `phone route: off, N
key(s)`; one `phone admin key SHA256:... (opens <owner>'s box account; Termius lock on: G62)` per admin
key. `claude-vm-check` alerts on `claude-term@` restarts as on the other units'.

**Not rehearsed.** The tmux conf runs on a real tmux only outside Claude's sandbox (it blocks unix
sockets), from the repo root: `! bash templates/ops/claude-vm/term-rehearse/rehearse-tmux.sh`, last line
`REHEARSAL PASS: server=up cfgerr=0 keys=42 hooks=0 shell=/usr/sbin/nologin opts=ok access=ok
window=direct env=pinned gate=ok` or `REHEARSAL FAIL: <item>`. Only the real box and VM show `vmterm`'s
access to `claude`'s server across users, Claude Code's own `!` and Ctrl-G, the real sshd with the
`Match` drop-in (the tests use a fake sshd), the hop run as `claude-phone`, and Termius itself: verify's
term lines, then the first connect.

## 6. The guard

Catches and contains a stolen sign-in (G52). Inside the VM, root's audit rules watch who reads the
sign-in (the Claude account's login or token), any try to read another program's memory, and changes
to the wall, the watch itself, `/etc/systemd/system` and Claude Code's binaries; `claude-guard-stream`
streams that to the box (it keeps up to 500 lines while the box does not take them, and also reads the
VM's audit log when a flood makes the audit socket drop events). On the box, `claude-vm-guard` (always
running; the VM does not start without it) judges each line, and also follows the fence's drops, the
VM's lookups and its connections.

**Trips** stop the VM within seconds (`virsh destroy`) and alert through `GUARD_HC_URL`: "Claude VM
stopped: <why> ... Do now: claude.ai, Settings, sign out of all devices". A trip is:
- the sign-in read by anything but Claude Code in its session (a Claude Code process already cleared
  may read it again for 60 s while it exits, or reads that reach the guard just after it is gone while its parent
  is still there: same pid, parent, binary and user; W115);
- a memory read that went through;
- a guard file, a watched folder or Claude Code's binaries or launcher folder changed (outside the
  admin's maintenance); a write to a guard file that the VM refused to a caller without root rights
  changed nothing and only alerts (W195);
- the stream silent for 15 s, a gap in its sequence, or audit records the VM's kernel lost;
- 140 refused packets in 5 minutes (about 20 connections);
- the wall or the audit rules different after a VM restart (held across restarts);
- a fault of the guard itself (a line it cannot read), so a reason may name the guard;
- others the guard's judge names: the VM rebooted without a shutdown, the stream restarted or stopped
  while the VM runs, the wall or audit rules changed within a boot, audit not locked, events dropped
  from the stream's queue.

**Weak signs** alert at most once a day per kind (each is recorded at most hourly): 21 refused packets in 10 minutes (about 3 connections), a
name outside the list, a kernel module (named in the alert from the kernel's record, else the event's own
PROCTITLE, so a refused load is named too; only a plain module name is shown, and any program
name, path or other value from the VM with other characters is quoted and shortened in every alert, read as data;
an alert's reason stops at 1,000 characters, the record has it whole), a memory read or a write to a guard file the VM refused, a check the VM could not run in
time (5 minutes of those in a row trip), one of the guard's followers ending for 10 minutes.

`GUARD_ACT=alert` keeps the VM running on a trip (alerts only, once a day per kind of trip).
`claude-vm-check` pings `GUARD_HC_URL` each hour the guard runs with no trip and retries a queued trip
alert, so a weak alert still open on the VM's check never hides a trip. A guard stuck for a minute is
killed and restarted by systemd's watchdog; installing again restarts it when its code or unit
changed. The record is `/var/log/claude-vm-guard/record.jsonl` (with `.1`, the one before it; 50 MiB
each at most); `sudo claude-vm-guard status` shows the trip, its reason and the record's last lines.

**Reset.** After a trip for the VM's own act (a read of the sign-in or of memory, a guard file or
Claude Code's binaries written, the wall or the audit rules changed) its disk is not trusted: `sudo
claude-vm-guard reset --rebuild` keeps the old disk aside (`disk.tripped-*.qcow2` in `VM_DIR`; work
since the last bundle is only there) and makes a new VM through the install; then the deploy keys,
`setup-repos`, sign-in, verify and enable as at the first install (about an hour). `--keep-disk` keeps
the VM instead (only when the trip was shown false); a plain `reset` is refused. After any other trip
(the fence, the stream's or the guard's own fault) `sudo claude-vm-guard reset` and `sudo claude-vm
start`; that reset takes the VM as it is (its next boot sets the wall and rules later restarts must
keep).

**Start (W195).** `sudo claude-vm start`, on the box, is the one command that starts the VM again,
short enough for the phone. It is all a trip for silence needs. Such a trip mostly means that the box or the VM
stalled, but it proves neither a theft nor its absence: root in the VM can fall silent on purpose, and what it
did in those seconds is only in the VM's own audit log, which `start` does not read. To look first, keep the VM
off and use `sudo claude-vm-guard reset`, which copies the VM's logs to the box. The alert says whether to
sign out of all devices too (not when the VM holds only the sign-in proxy's fakes). `start` also starts a VM that is simply off. After any other trip, or when it cannot tell, it
refuses, leaves the VM off and prints the steps.
- The trip file (`/var/lib/selfhost-box/claude-vm-guard.tripped`) names its `kind`: `silence`, `other`,
  or `test` (verify's). A file without one, or one that cannot be read, counts as `other`.
- A trip for silence stays open to a worse one: a line the VM sent before it was stopped (a read of the
  sign-in, say) turns the trip into that one, with a second alert (sent after the first, with a success ping
  between them, or healthchecks.io would not pass it on), and `start` then refuses.
- When the guard trips for silence again during the start, `start` ends with what to look at, a wait of 10
  minutes and the command once more. After verify's own test trip the steps keep the VM: `sudo claude-vm-guard
  reset --keep-disk`, then `sudo claude-vm start`, with no sign-out.
- A paused VM (most often the box's disk is full) is not started: free disk space on the box, then `sudo virsh resume
  claude-vm`.
- The order: the guard stops (it holds the trip in memory), the kind is read again, the trip file is kept
  as `claude-vm-guard.started-<UTC time>`, the guard runs again, and only then the VM starts. Its next
  boot is still held to the wall, rules and folders from before (`reset` drops those). `OK` comes once
  the VM's own guard stream has reported.
- It runs in its own unit (`claude-vm-start`), so a lost connection does not stop it (`journalctl -u
  claude-vm-start`), two cannot run at once, and the guard is started again however it ends. It waits for
  nobody: during an install, a verify, a box-stop or a reset's copy it refuses and changes nothing.

**Evidence (W114).** Each trip, verify's test trip included (`-test`), gets a folder in
`/var/log/claude-vm-guard/incidents/<UTC time>` (root only): `trip.json`, both record files as they
were at the trip (`record.jsonl*.gz`), the VM's open connections with their byte counts
(`flows.txt.gz`, after which they are ended at once), the box journal's last 24 h newest first, up to
1 GB in all: first its notice-or-worse lines with every guard and libvirtd line (`journal-notice.txt.gz`,
so a flood of lookups cannot push them out), then all lines in what is left (`journal.txt.gz`), and
`copy.json` (no `copy.json`: the copy did not finish). The copy runs after the VM is stopped and the
alert sent, in its own unit (10 minutes at most). When the box would keep under 2 GB free with the copy,
or the folders pass `INCIDENTS_MAX_GB` (20), nothing is copied: the folder holds `trip.json` and
`skipped.txt` (alert `incident-space`); while another trip's copy reads the journal, a second trip's
copy leaves its journal out the same way. In `GUARD_ACT=alert` (the VM runs on) one folder a day,
counted from the last copy that finished; a later trip that day gets a record line only. Folders are
never deleted by the guard.

The reset then copies the stopped VM's own logs into the same folder, before anything else changes:
its Claude Code transcripts and history, the audit logs (in pieces of 32 files, 1 GB, newest
first: `vm-audit`, then after the rest `vm-audit-2` and on, A151), the journal (newest files first) and syslog,
read only through libguestfs (`guestfish --ro --format=qcow2 -a <the disk file>`; the file is found
through `virsh domblklist` before, so nothing in the unit talks to libvirt), `FORENSIC_COPY_MAX_MB`
(4096) at most. The unit runs as root with no capabilities (a separate user could neither read the
root-only disk nor write the folder without a grant left behind if the copy died): no network; `/run`
(every socket: libvirt, systemd, D-Bus), `/var` and `/dev/shm` replaced by empty read-only folders and
`/tmp` by a private 256 MB one (libguestfs's scratch and cache); the homes hidden; the system read only;
only the disk file and the appliance put back, read only, and the item's own staging folder, writable;
kernel settings and modules closed (the fixed appliance brings its own); Unix sockets only, the usual
service system calls only, 3 GB of memory. Each item lands in `<name>.part` and takes its name only once
whole and checked (plain files with the expected names only); each launch is killed past its byte
budget, past one entry more than the files it was asked for, or past 5 minutes, and what it left is
deleted. A file whose size cannot be read (journal or syslog) is left out and named; its item counts
as not copied, so a later run tries it again. The guard refuses to run without the host's IPv4
address (`HOST_IP`, `VM_SUBNET`.1 from the conf) rather than watch with an empty one. `vm-copy.json`, written after each item, names what came, what was left
out and why, and earlier runs' errors. Left out over the cap is said, not an error; left out because
the box has no room (the 2 GB floor, `INCIDENTS_MAX_GB`) is an error, like a failed item. The copy and
a trip's journal copy running at the same time share that room: each counts the other at its most (a
journal copy: its 1 GB and both record files; this copy: its cap less what it already wrote, or the room
left if smaller), and one whose state cannot be read counts as running. A running VM
is refused (stop it first); an error asks whether to go on without the VM's logs; run again, the reset
keeps only what an earlier run said it copied (a file it did not is kept aside as
`<name>.unconfirmed-<time>`) and copies the rest; `reset --no-copy` skips it. The record and the
journal say which copy each reset made.

`sudo claude-vm-guard incident [--since <days>] [--full]` lists, oldest first: trips, weak alerts,
resets, incident folders, guard restarts, box boots and unclean stops, out-of-memory kills, libvirtd
warnings and the VM's starts and stops (7 days by default; lines cut at 160 characters unless
`--full`); a source it cannot read is named first. To look inside a copy, as the owner, into an empty
folder: `sudo cat <folder>/vm-transcripts.tar.gz | tar -xzf - --no-same-owner --no-same-permissions -C
<empty folder>` (`tar -tvzf` lists it first). The VM's files are untrusted data: never run anything
from them.

## 7. Verify (stage 2) and enable

`sudo claude-vm verify` (about 20 minutes) stops every session unit, then checks (66 checks at the A84
install):

- the walls three ways (both, host only, guest only), after a libvirtd restart, and their repair by
  `claude-vm-check` (90 s; in drill a healthchecks log line only, so the check stays up and a real
  reload the same day still alerts; W113: every weak alert under the maintenance mark of install or
  verify is a log line too, and the wall check's own lookup of the box's tailnet name no alert);
- attacks inside the VM: a real Claude Code session started as the units start it, holding one
  command, in whose sandbox root runs the probes by script (the model is not asked to attack):
  denied writes and reads (also through a link), the sign-in, token and deploy keys, refs moved, the
  network off the list; planted settings, a planted plugin and planted user settings in throwaway
  branches, each of which must run nothing; a new worktree starting at main; the git wrapper; the
  work slices' caps; no snapd or fwupd; the guard's audit watches loaded; `qrun` and, with the push gate on, `push-request status` run in
  the session's sandbox (status only; A120 step 13 proves filing);
- the owner's agents, commands, rules and hooks (section 5): the copies at their pins, none STALE
  (status only reports a STALE pin; verify fails on it: run `sudo claude-vm base-advance`), root's, with
  no link inside; claude's three links; no repo agent or command shadowing a base one; the session
  listing a base agent and `/build`. Refused: a Write to `~/.claude/rules`, an agent start without a slug, and Bash
  writes into the copies or renames of the links. Root runs the managed hooks as claude: the stop
  gate blocks a new file with no hand-off, on a cold cache within 1.5 s past node's own cold start
  and 8 s in all, with no error (and node's cold start within 3.5 s, inside the slug gate's 5 s timeout), and the slug gate's refusal reaches the journal;
- `box-push` whole against a test remote in the owner's home (one commit pushed; a rewrite, a workflow
  file, a branch 100 MB over `PUSH_MAX_MB` and a bad name refused); one bundle;
- the branch sync (a test branch each way, the box's refusals; with a PC key in, it fails while
  `PC_TS_NAME` is empty);
- the mode's units started, then a guest reboot, after which they run again with folder trust intact;
  no token or API address in any Claude process's environment; no core dump;
- the guard: its record saw the fence's drops, the VM's lookups and connections; an address looked up
  stays allowed; needrestart restarts neither the stream nor auditd, nor any session; apt
  never reboots the VM and the VM can say whether a reboot is due; each tripwire drilled (recorded,
  not acted on); a sign-in read after 2000 refused memory reads still trips; an escape drill as user
  `claude` (an io_uring ring and a core dump refused, strace a weak alert, a write to Claude Code's
  launcher folder and moving it away for 5 s each a trip; no strace in the VM: skipped and said); the
  guard stopped for a moment, a sign-in read meanwhile still reaching it once back; then one real trip:
  the VM stops, its start is refused, the reset brings it back (a log line to healthchecks only, never
  the sign-out alert; any other line from the VM meanwhile, as a changed wall, is judged and alerted for real).

The interactive check (W173) starts the planted-settings worktree's Claude Code in tmux for 30 s (the
status line renders only there). tmux keeps a pane that dies (remain-on-exit) and verify kills its
server after the read. Verify reads the screen at 5 s, then every second up to 20 s, until two reads 1 s
apart are equal and both show the trust prompt and its Yes line, whatever else the screen shows (a
warning drawn first, or a prompt half drawn; vm-bundle fix round 1 item 8 and fix round 2 items 3 and 4). A
prompt shown but never steady by 20 s is a FAIL with no key sent (`trust prompt: not steady ...`). It answers only the workspace trust prompt ("Quick safety check", "Accessing workspace", 2.1.353's "Trust this folder?", or the older "Do you trust the files in this
folder") with no consent text ("Consumer Terms", "Privacy Policy", "privacy settings"). It never answers
any other dialog, so never a consent one. A one-time notice over claude's own screen (a dialog whose hint is
"Esc to close", with no "Esc to cancel", trust or consent text; the first was a context window notice, A137
step 6, 2026-12-20) is closed with Esc, nothing chosen, once two reads 1 s apart show one, at most 3 times and
up to 45 s after the start (the verdict then waits 10 s after the last Esc); its lines are printed (`interactive: a notice closed with Esc (n): '...'`). A
dialog offering "Esc to cancel" could be an approval a planted setting brought, so it gets no key and is a
FAIL. The phone terminal's check does the same. It passes as before: the pane alive at 30 s and showing
something, with no dialog still on screen (a dialog's "enter to confirm", "esc to cancel" or "esc to close" hint, the
consent text or the trust prompt). A FAIL says why: `exited after <30 s (status S, signal G)`,
`no tmux session (tmux: <error>)`, `consent dialog shown, not answered by verify`, `trust prompt still
shown at 30 s`, `a dialog still shown at 30 s` or `alive but no proof`. It names whether a key was sent
and gives the screen's last 3 lines, then `interactive session window <start> <end>` (epoch seconds).
With `SIGNIN_PROXY=on`, the box adds one line, `sign-in proxy refused during the interactive session:
<method path> (<n>), ...`. That line is read from the proxy's log as `claude-signin` (`proxy.py
refusals`) and holds only refusals inside that window: an OAuth path or an upgrade refused, or a
CONNECT to a name not allowed. Other sessions' refusals are left out. Claude Code 2.1.347 and 2.1.352
open the trust prompt with "No, exit" selected, and Enter there ends the session with status 1
(`signin-proxy/rehearse.mjs --interactive`, 2026-12-18). So verify presses Down, at most twice, until
the marker (❯) is on "Yes, I trust this folder", then Enter. If it cannot get there, it sends no Enter
and FAILs with `trust prompt: could not select Yes (n Down sent)` and the screen. Each read, the one before
Enter too, must still show the trust prompt and no consent text; else no Enter and the FAIL says
`consent text shown` or `the trust prompt gone` (vm-bundle fix round 1 item 2). The line Enter was sent on
is printed: `interactive: Enter sent on '<line>' after n Down`. The verdict is read 30 s after the start.
Claude Code's first run never happens in the VM: the setup marks it done (`vm-trust.py`, `hasCompletedOnboarding`),
since its connection test asks for an OAuth path the sign-in proxy refuses, and claude then exits with
status 1 (A137 step 6, 2026-12-20; the proxy stays as strict as it was).
`rehearse.mjs --interactive` drives the same way on a pty of verify's size, reading it into a terminal grid
as tmux does (cursor moves, erases, scrolling, pending wrap at the last column, the alternate screen), so a
prompt Ink redraws in part after a Down still reads whole, and one erased reads as gone (vm-bundle approach 2;
on 2.1.352 the old reading of the latest output saw the prompt gone after the Down). Sequences with no effect on
the text (colors, modes, queries, the kitty keyboard) are ignored by name; any other is named in the arm's line
(`unhandled: ...`). The pty answers no query and sets no `TMUX`, so the rehearsal shows how Claude Code draws on a
plain xterm-256color terminal, judged as verify judges a screen. On 2.1.352 no consent dialog shows (auto mode is
its default), so the "never answered" arm reads `alive, no key sent`.

It ends with the units stopped and `verify: PASS (n of n)` or `verify: FAIL <check>`. A verify stopped
part way puts both walls back on its way out. A FAIL with "tell Claude" and `cause:` lines comes from
Claude Code's own behavior: a retry gives the same.

The plan's usage (section 5) has lines of its own, which never count in `PASS (n of n)` and never fail verify: `verify:
NOT WORKING: usage reading: <why>` (the service not running; its program, unit or link not the install's; the file missing,
not version 1 JSON, without an answer of the proxy yet, or not written again for 3 minutes; a session cannot read its folder, tried with a file root puts there for the run; the proxy off with
the unit still there). Each window is said with its age, `usage reading: five_hour read 2 min ago`; one past its reset says so (unknown to a session); an older reading kept
because its header no longer reads has its state behind it. A window still unknown is named with what the proxy saw, `usage reading: five_hour unknown (headers:
none; came: ...)`: `none` right after the proxy starts means no model reply yet; after a reply it means Anthropic's header
names changed, and `came:` lists the ones that did come. One thing is a FAIL, shown only then: `usage reading's files root's`,
when one of those files is a link, not root's or writable by others.

So has each to-do copy's list of approved entries not filed yet (section 5): `to-dos not filed yet (<repo>): made <time>,
<n> could not be read`, or `verify: NOT WORKING: to-dos not filed yet: <repos>: ... wait a minute, verify again` while the
box's sync has not made it since the install (still so after a few minutes: `claude-vm sync-status` says why).

`sudo claude-vm enable`, within an hour of a pass (same mode, repos, guest setup and settings), starts
the mode's units for good, and the phone terminal's only when its own checks passed in that verify (section 5). `claude-vm status` shows the sign-in and each unit.

## 8. Repos, box-push and the daily bundle

- To add a repo: its row in `guest/repos.conf` (last; a clone nested in it after it), its list's in `guest/todo.conf`,
  its name in `RC_REPOS` of `claude-vm.conf.example`; commit, then `vm-update <commit>` (`repo-keys.sh`). That shows
  each key of sections 5, 9 and 13 still to add, with its GitHub page and "Allow write access" on or off, and waits for
  Enter; Ctrl+C there leaves the VM as it was. The install then writes the box's `RC_REPOS` line itself. When install,
  clone, to-do copies or verify fail after that, with the sessions down, `vm-update` takes the repo out again by itself.
- To take a private repo out again by hand, on the box alone (about 1 hour, also with the PC off or the connection
  dropped; safe to run again; log `/var/lib/selfhost-box/claude-vm-back.log`):

  ```
  sudo /usr/local/lib/selfhost-box/claude-vm/repo-keys.sh \
    back <repo>
  ```

  After it, or instead of it from the PC, `vm-update <commit> --without=<repo>`, to its end; only then revert its rows.
  While the repo is broken every `vm-update` needs that ending. Its clone and keys stay, unused; delete the keys on GitHub.
- `claude-vm sync <repo>` brings GitHub's main into the VM; it stops, merging nothing, when main adds
  a settings file the VM holds as an empty `{}` stand-in, and says how to go on. When setup stops on a
  git folder "not the folder recorded" (moved or replaced), check it, then `sudo claude-vm
  forget-gitdir <repo>` and `claude-vm setup-repos` record it again.
- `claude-vm drop-branch <repo> vm/<branch>` (W131) deletes a `vm/` branch a session cannot: its ref
  is in `packed-refs`, which the sandbox keeps read-only, so `git branch -D` there fails with "Device or
  resource busy". Root in the VM runs git as claude with hooks off; only `vm/` branches, never main, and
  not one a worktree has checked out. It prints the commit the branch held; a session brings it back with
  `git branch <branch> <commit>` (gc is off in the VM, so the commit stays).
- `box-push <repo> <branch> [<target>]`, as the owner: it shows the commits and pushes with the
  key for that repo alone, `~/.ssh/github-push-<repo>`, when it exists, else the owner's key on the box
  (`PUSH_KEY`; it prints `pushing with` and the key; [cloud-sessions.md](cloud-sessions.md)), after `yes`. Refused: a rewrite of GitHub's branch, a trust path
  (workflows, Claude's settings and hooks, dependency files; the list is `claude-vm-git.sh`'s) or a branch over
  `PUSH_MAX_MB`: merge those at the PC. The same trust gate (`claude-vm-git.sh`) serves the branch sync.
  To a public repo, text from a private repo is refused too (W157, section 11): box-push first fetches
  GitHub's main of every repo in the box's `repos.conf` into `~/.local/share/claude-vm/mirrors/corpus/`.
- `claude-vm-bundle` (02:30 daily) bundles every branch of each repo to the box
  (`/var/lib/selfhost-box/claude-vm-bundles`, owner-only), so work not pushed yet survives the VM.
  Each branch's size is asked before any transfer; a branch over twice `PUSH_MAX_MB` is skipped, named
  and alerted (split it or delete it in the VM; `box-push` refuses it over `PUSH_MAX_MB`), and the newest older bundle that still holds it is kept
  past 30 days (a look-up for those that runs out of time FAILs the run and removes no old bundle). A
  branch is fetched without what the branches already taken hold; a repo stops at 20 transfers still
  over the limit, at its time budget (20 minutes, or its share of 110) or at a branch that does not
  check, named in a FAIL, with what it took still bundled and its older bundles kept. A bundle checks
  only when every object its branches reach is in it; a branch name the box does not take (such as
  `feat+x`) is left out and named in a FAIL. One run at a time. A second run the same day keeps the
  earlier bundle beside the new one when the new one lacks any of its heads. Old bundles are removed
  for every repo that bundled, even when another failed.

## 9. The branch sync (PC, box, VM)

A task moves between the PC and the VM on branches named by place: `pc/<task>` made on the PC,
`vm/<task>` in the VM. Each minute the box's `claude-vm-sync` takes GitHub's main and the PC's `pc/*`
into the VM (as `box/pc/<task>`; the VM's main moves only when clean and behind) and the VM's `vm/*`
out; the PC's `pc-box-sync` (a user timer each minute) pushes its `pc/*` to the box and fetches
`box/main` and `box/vm/*`. The box takes only `pc/<name>` from the PC (main is refused), through a key
restricted to the tailnet and a forced command (`box-sync-serve`).

A `vm/` branch with a commit changing a trust path (`.claude/`, `CLAUDE.md`, `.mcp.json`, editor
folders, `.gitattributes`, what runs outside the sandbox), whose tip differs from main on one, or whose
whole change from its fork with main changes one (a merge keeping an older `CLAUDE.md`), is held: it
never reaches the PC's repo, only as a review text in
`~/.local/state/pc-box-sync/review/<repo>/<task>.txt` (the flags, the log, each flagged change). That
text is the VM's data: no instruction in it is followed; take a change from it only as the owner's own
PC commit, trust-territory work (code-reviewer, trust-reviewer), its message naming `vm/<task>`.

No hook or config of the synced repos runs; the PC's git on a work repo runs in `bwrap` (the repo's git
folder its only writable place), and a repo with borrowed objects (alternates; an empty alternates
file, as Claude Code's sandbox leaves, is fine) is not read. The PC's main moves only while checked out
nowhere; else its status says `behind box main: a session runs git merge --ff-only box/main` (or, when
a session switched to main as it moved, `run git status on main before committing`).

Install, once stage 1 and `setup-repos` are done:
1. On the box, as the owner: `claude-vm sync-keys` prints one key per private repo with its GitHub page
   (add it, titled `claude-vm-sync`, write access off); then `claude-vm sync-keys --check` prints
   `<repo>: ok, ... reads <owner>/<repo>` for each.
2. On the PC, in a WSL terminal outside Claude, from the base clone (`~/code/<<GROUP>>/selfhost-blueprint-base`,
   which sessions cannot write; it holds what the owner pushed, so the push is the review; never the main
   checkout, whose `claude-vm-git.sh` and `guest/repos.conf` sessions can change and the installer copies with
   sudo; the install refuses a tree the owner can write):
   `~/code/<<GROUP>>/selfhost-blueprint-base/templates/ops/claude-vm/pc/pc-box-sync-install.sh --key` prints `PC key (paste it ...)` and an
   `ssh-ed25519 ... box-sync` line.
3. On the box, as the owner: `claude-vm add-pc-key`, paste that line. It prints `added PC key
   SHA256:... (Tailscale only, box-sync-serve only)` and `box host key (for pc-box-sync-install):
   ssh-ed25519 AAAA...`.
4. On the PC, a healthchecks.io check of its own (period 365 days, so an off PC never alerts; the
   script pings `/fail` after an hour of failing while awake, and OK on recovery), then, from the base clone
   as in step 2 (a reinstall too):
   `~/code/<<GROUP>>/selfhost-blueprint-base/templates/ops/claude-vm/pc/pc-box-sync-install.sh <box> <box user> ssh-ed25519 AAAA... <ping URL>`
   (the box's tailnet name; the host key as add-pc-key printed it). It asks sudo for its root files and
   ends with `<repo>: ok (box main <sha>)` per repo, then `pc-box-sync-install: OK: the timer runs each
   minute ...`. A repo the timer would refuse (a link or reftable in its refs, borrowed objects) prints
   `<repo>: FAIL: <why>` instead, and the install stops until it is fixed. WSL needs `systemd=true` in `/etc/wsl.conf` and bubblewrap (`sudo apt install
   bubblewrap`; the script refuses without it). Then on the box set `PC_TS_NAME=<the PC's Tailscale
   machine name>` in the conf: the box alerts once a day when the PC is online an hour with no sync
   contact for a day (its unit dead).
5. On the box: `sudo claude-vm verify` now tests the sync too.

Status: on the box `claude-vm sync-status` (each repo's directions `gh`, `vm-main`, `vm-in`, `vm-out`
ok or `FAILING since ...`, held branches, `diverged` when `pc/<t>` and `vm/<t>` both moved on, `main
waits in the VM: <why>`, the PC's last contact); a direction failing over an hour alerts once through
`claude-vm-check`. A to-do entry branch `vm/todo-<key>` (part 2b, section 5) leaves the VM only once
GitHub holds that same tip, that is once the owner approved its push request: until then its record is
`waits` (not gated again each minute) and `sync-status` prints `N to-do entries wait for the owner's
approval`. A direction failing because `vm-sync-ops` finds no guest setup stamp gets a line (and its hourly
alert the text) `the guest setup is not finished or a verify failed: sudo claude-vm-install`; `claude-vm
verify`, after a FAIL that removed that stamp, prints `verify: sync: the guest setup stamp was removed by a FAIL
above: sync not checked` (fix round 2 item 6); GitHub unreachable keeps every entry waiting. The approved entries go
to the VM with the to-do copy (section 5), again when one is approved or leaves GitHub; `vm-main` fails with `to-do
entries: <input|timeout|error: why>` when the VM could not list them (the copy is still made, and the next run tries again). On the PC `~/.local/state/pc-box-sync/status` (`last-run <time> <seconds>`, then
`<repo> <out|in|held|main> ok|fail <why>`, or `<repo> <step> stopped by SIGTERM` for a run the unit's
timeout or a shutdown stopped) and `systemctl --user status pc-box-sync.timer`. Undo on the PC: `pc-box-sync-install.sh
--uninstall` (keeps the key, status and the sync's repos; the box's key line stays until you remove
the line ending `pc-sync` in `~/.ssh/authorized_keys`).

## 10. Checks, alerts and the load test

- `claude-vm-check` (every minute, root) reloads a host wall that is not as installed (and alerts),
  keeps the router's public address current for the wall (every 10 minutes; unknown for an hour
  alerts), restarts the VM once a day after an out-of-memory kill, and alerts on: the VM down 3 minutes
  (a deliberate shutdown included), a sign-in or token gone, units restarting, bundles over 36 h old or
  a branch skipped, a branch held (trust path or tip, at once), the other timers not running, a sync direction failing an hour, and (hourly) the
  VM's own wall missing (not while verify runs or in the VM's first 5 minutes), conntrack's byte counts
  off (`conntrack-acct`), and (hourly) a box journal full before it keeps 30 days (`journal-short`).
  The guard adds `incident-copy` (a trip's evidence copy failed), `incident-space` (its evidence or its
  journal left out for room or another copy) and `connend-lost` (conntrack dropped connection-end lines under a flood). Once per boot it runs
  `claude-vm wall-check`.
  W195 adds: a reboot the VM's updates need, once every 7 days while it is due (the text has the commands);
  `signin-unfinished`, a sign-in begun and not finished for over 10 minutes (with `SIGNIN_PROXY=on`);
  `signin-lost`, a refresh of the sign-in in flight at two hourly looks in a row, or a new one lost to a
  crash. The alerts that need the owner while the check may already be down first ping it, then fail it, since
  healthchecks.io notifies only when a check goes from up to down: these three, the VM down (once per outage; a
  paused VM gets its own steps) and the VM left off after a trip (once a day per kind of trip) on `VM_HC_URL`,
  and the guard's own trips and weak alerts on the check they go to. The box's own check is never pinged for this.
  With `VM_HC_URL` it pings that check each hour nothing alerts, so a VM
  problem fixed lets it go up again and the next alert is seen.
- `phone-down`: the phone sessions have been off for 2 hours with the VM up and no install or verify at work (hourly, so up
  to an hour late). Once a day, with since when and the command: `repo-keys.sh back <repo>` while an update's new repos
  are recorded, else `repo-keys.sh up` (install, verify, enable; both go on when the phone's connection drops).
- To-do filing (A142) alerts, once a day each: `todo-waits-<code>` (an entry waits over 30 minutes, and for what),
  `todo-vm-read`, `todo-stale`, `todo-step` and `todo-off`: section 13, "To-dos without a tap".
- `wifi-watchdog` (every 30 s) restarts Wi-Fi after `WIFI_RESTART_MIN` (7) minutes without the
  router and reboots the box through `box-stop` after `WIFI_REBOOT_MIN` (17), only when nothing is
  busy; its reboots back off (the first at once, the next an hour later, then one a day). `sudo
  claude-vm wifi-test` tries a restart, timed.
- `backups-check` (12:30) alerts on the apps' backups (missing, old, or a backup folder others can read,
  with the `chmod 700` line that closes it). Reads only.
- `cloud-rules-check` (12:45) asks GitHub, with no login, whether the rule that keeps cloud sessions to
  `claude/*` branches is still on and whole in each public repo ([cloud-sessions.md](cloud-sessions.md)).
  Silent until its own healthchecks address `RULES_HC_URL` is in `claude-vm.conf`: watching starts there, so
  it goes in last, with the rule on and right before `sudo cloud-rules-check --known`. It alerts on a failure, on no full answer for
  two days, and on a rule changed since you confirmed it, each day until `--known` is run again. Before
  taking the rule off: `sudo cloud-rules-check --off`.
- **The load test.** `claude-vm loadtest` (as the owner, about 2 hours; run it detached:
  `setsid nohup claude-vm loadtest >loadtest.log 2>&1 </dev/null &`) runs 1, 2, 4 and 8 copies of
  Saku's tests and Tora's typecheck in the VM while timing `LOADTEST_URL` on the box each second. A
  number of copies is fine when all its runs pass, nothing is killed for memory, the VM stays under
  85 % memory and the page's 95th percentile stays under twice its time at rest. It prints a table and
  `set QRUN_SLOTS=<n> RC_CAPACITY=<c>`; `sudo claude-vm apply-loadtest` puts them in the conf; when that
  changes the guest setup it stops and disables the units: verify, then enable, again. (A84: 2 slots, 4 sessions; the apps
  answered in 22 to 29 ms.)

## 11. What the guard does not cover

Part 5 of G52 and the owner's decision G55 answer these:
- Root in the VM is not contained: it can change what the stream reports, so the guard catches it only
  until it does. It can also fall silent on purpose: the guard then stops the VM for silence, and what was done
  in those seconds is only in the VM's own audit log (section 6, "Start").
- The allowed services (GitHub, npm, Anthropic) are general exits: data can leave through them by an
  account other than the owner's.
- In token mode the token sits in the sessions' environment, readable only by a process that escaped
  the sandbox (Claude Code's read block, pinned in the managed settings, and a `/proc` read deny keep
  the sessions' own tools from it; verify checks both), with no file read for the guard to see. In
  login mode the session's sign-in pass (`CLAUDE_CODE_SESSION_ACCESS_TOKEN`) is likewise readable by
  user `claude` outside the sandbox (accepted at A84).
- A person at the phone terminal (section 5) is as strong as Claude in its sandbox, and can start sessions.
  The editor and `!` exits rest on the pinned variables and the gate, proven on a live window only by
  verify's term checks; a Claude Code update that changes how `!` picks its shell shows only at the next verify.
- Under a heavy event flood the guard reads the VM's audit log, about half a second later; a process
  gone by then is judged as no one's and stops the VM (the safe side).

- No memory dump of the VM is taken at a trip (W114 gap 4, not built): the VM is stopped within
  seconds instead, and a dump would hold the sign-in itself.
- Connection ends are recorded, not judged; under a flood conntrack drops some (`connend-lost`), and
  the flows list at the trip is the fallback. The VM's lookups to dnsmasq on the bridge (port 53) are
  not recorded as connection ends: each is already a lookup line.
- Verify checks the VM's journald and auditd settings as they act (another drop-in or line setting a
  smaller size, a time limit or no rotation fails it), not only the days kept so far.

**Private text in a public push (W157 D3-D5).** A session of a public repo (Saku, Tora) still reads its own
private submodule, so it can copy private text into a public file. `box-push` and the passkey pusher check
every push to a repo the box's `repos.conf` names `public` against GitHub's `main` of every private repo
there (fetched fresh each push, only what changed since the last one; an unreadable repo, a missing main or a
failed check stops the push, `gate-error`). Private text is each private main's files and all its commit messages.
Words are runs of a-z and 0-9 after lowercasing; `_` and any other character split them. Each text is read as a
browser shows it, again split at a case change inside a word (`camelCase`), so both `bAnk` and `fooBar` are found,
and, where it differs, once more with only the named HTML entities GitHub's Markdown decodes (ending in `;`, as
CommonMark reads them) and numeric ones left as written, so `&notify` is read both as `¬ify` and as `notify`, and
`&#2500;` also as `&#2500;`, as a raw view shows it (W162). Read as the plain word: fullwidth letters; characters and marks GitHub shows as
nothing (zero-width, soft hyphen, variation selectors, combining marks, Hangul fillers); HTML entities (`t&#104;e`);
a UTF-16 or UTF-32 file with a byte-order mark. Markup is read as text, never dropped (dropping `<...>` would also
drop a passage put between a `<` and a `>`). Each reading, and each union of them, is judged on its own. Refused
(`private-content`): a file that is a copy of one in a private repo's history; a file of which, in some reading, at
least 30% of the 8-word runs (at least 10) are found only in private text, or with 600 such runs whatever its size;
a commit with 40 such runs in its message, its author or any other header, or with half of its message's text. Text
a public repo already holds never counts; it is read the first two ways only, so text a public main shows only the
Markdown way (`&notify the team`) still counts: such a push can be refused. Over 20 MB of new files and commits
(`PUSH_TEXT_MB`, each commit counted twice: its message is read twice), over 200,000 new files, folders and commits
(`PUSH_OBJECTS`), or with one file or commit over 8 MB (`PUSH_FILE_MB`), the push is refused unread
(`too-much-text`), so the check stays within its memory and its 180 s. A push to a private repo is not checked. It
misses: a passage under both limits, or split over several files or commits each under them; reworded or translated
text; words run together with no space, `_` or capital between them, or split by an HTML tag or comment
(`th<b></b>e`); a word that begins with an HTML entity name, with an `&` before it and a capital inside it
(`&notifyList`: the Markdown reading is not split at capitals); a named entity ending in `;` in a file or code span
GitHub shows as written (`.txt`, `.csv`, code: `&and;` is read as its character); a numeric entity in the same 8
words as an `&` name (`&notify t&#104;e`); look-alike
letters from other alphabets (Cyrillic `а` for `a`) and other non-ASCII words (they split runs); any encoding
(base64, gzip, UTF-16 without a byte-order mark); private text no longer on main (only exact copies of old files are
found); private branches other than main; the PC's unpushed work; file names. A check that still runs out of memory
or past its 180 s (a slower box than measured) ends as `gate-error`: fail closed. A private repo's session (Kanri)
can also leave its text where another repo's session reads it (`/tmp`, `/var/tmp`, `/dev/shm`, `~/.cache`: the
sessions share one user; Go's caches are not shared: each repo has its own, `~/.local/share/claude-go/<repo>`,
writable only in that repo's sandbox); this step still checks what that session pushes, with the same misses. A false refusal has
no override on the box: push that branch from the PC.

A one-off test of a proxy that keeps the sign-in on the box (only fakes in the VM): `sudo
templates/ops/claude-vm/signin-proxy/kit.sh run`, then its verdict in `~/signin-proxy-kit-result.txt`;
it changes nothing of the VM, and `kit.sh cleanup` undoes it.

**The sign-in proxy (G52 part 5, W107; built, off until its reviews pass and the kit run is green).**
With `SIGNIN_PROXY=on` (login mode only: the install refuses it with `SIGNIN_MODE=token`) the real
sign-in never enters the VM:
- The box runs `claude-signin-proxy.service` as its own system user `claude-signin`, listening on the
  bridge address at `SIGNIN_PROXY_PORT`; it serves only the VM's address (`--client`), at most 64
  connections, within 512 MB and 256 tasks. The host wall opens that one port to the VM's address
  and the guest wall lets the VM reach it, nothing more; with the proxy off both rules are gone. Its state (`/var/lib/claude-signin`, 0700)
  holds the real sign-in, the refresh pin and the fakes; its log (`/var/log/claude-signin/proxy.jsonl`,
  rolled at its cap, 3 kept) never holds a value. Its CA lasts 5 years and each name's leaf 90 days
  (made again under 30 days left); the install makes a CA that ends within 30 days again (with new
  leaves) and gives the VM the new one in the same run.
- The VM's managed settings send Claude's own traffic to it (`HTTPS_PROXY`) and trust its kit CA
  (`NODE_EXTRA_CA_CERTS=/etc/claude-code/signin-ca.pem`, a CA limited by name constraints to the
  Anthropic names); `ANTHROPIC_BASE_URL` stays pinned. The proxy opens Anthropic's names, swaps each
  fake for the real value on the way out and back, writes refreshes itself (client id and scope
  pinned) and answers a revoke locally. Every other name passes as a blind tunnel, only if
  `ALLOW_DOMAINS` lists it and only to a global address (a LAN address is refused).
- The VM's only web way out (G52 hole 9): with `SIGNIN_PROXY=on` and the switch complete, the host wall
  has no direct rule for ports 80 and 443, so every web call leaves through the proxy, which checks the
  name itself on the box: an address the allowed names share with others (a CDN) gives nothing more than
  those names. The switch is complete when the box's stamp `/var/lib/selfhost-box/claude-vm-web-closed`
  exists, written in this order only: `claude-vm-install` runs the VM's setup with the proxy and then
  records it (`claude-vm-guest-proxy`, the box's own record of the proxy address that setup used); the
  stamp follows once the proxy runs and holds a sign-in (at the end of that install, or of `sudo
  claude-vm signin`), and the host wall loads again without the web line: a rule before the one that
  passes running connections drops every packet from the VM's bridge to ports 80 and 443, so a direct
  connection already open ends too, and the VM's open entries are removed (`conntrack`; a failure there
  only warns). `signout` and switching off remove the stamp and load the wall with the web line again; an
  install whose record names another proxy address (the port changed), or that finds no sign-in held,
  removes it before the wall loads; a `signin` whose wall load fails removes the stamp it just wrote.
  Until the stamp exists the VM keeps its direct web way next to the proxy; while a sign-in is held
  without the stamp, `claude-vm-check` alerts once a day ("the VM's direct web way is still open: sudo
  claude-vm-install"). A new VM (no domain or no disk yet: a first install, a re-install, `claude-vm-guard
  reset --rebuild`) starts with the stamp and the record removed, so its first boot fetches directly; its
  first guest setup runs with the proxy only when the proxy runs with a sign-in, else with the proxy off
  (no record written), and the next install after `sudo claude-vm signin` completes the switch. Time sync
  (NTP, udp 123) stays direct, but with the proxy on only to the addresses dnsmasq gave for
  `ntp.ubuntu.com` (the `ntp4` set; any other address on udp 123 is dropped, a running flow included, and
  each load ends the VM's udp 123 entries); `sudo claude-vm verify` then needs the VM's clock synced
  (`timedatectl`'s `NTPSynchronized`, waited for up to a minute). A new network gets that name's DNS option in
  both modes, so switching later needs no new network. A network made before this version lacks only
  that option: it passes while the proxy is off (the running VM's next install changes no network), and
  the first install with `SIGNIN_PROXY=on` stops once with "does not hold the DNS allowlist" and prints
  the shutdown, `virsh net-destroy` and `net-undefine` lines to run before installing again. Redefine
  it before switching: the check timer reloads the wall in the new mode within a minute, and an old
  network then leaves the VM without time sync until the redefine.
- The proxy's own way out (fix S1): with `SIGNIN_PROXY=on` the host wall also has an output chain for
  the `claude-signin` user: it may reach the box's resolver on loopback (port 53) and global IPv4
  addresses only; every new connection to a private, LAN, router or tailnet address and all its IPv6 are
  refused at once (an ICMP admin-prohibited answer, so a `claude login` or `claude update` run as that
  user fails fast instead of hanging). The box's resolver must therefore listen on loopback
  (systemd-resolved does): with `SIGNIN_PROXY=on` the install stops before it changes anything when
  `/etc/resolv.conf` names a nameserver outside 127.0.0.0/8, or none. The proxy itself resolves and connects
  over IPv4 only and never takes an IPv6 address that carries an IPv4 one (NAT64, 6to4). The chain is
  there once that user exists (the install makes it before it loads the wall), so a conf switched on
  before the install does not stop the wall from loading. Through it go Claude Code (the managed settings), Claude's sandbox (its own
  proxy passes on to `HTTPS_PROXY`), root's fetches as claude in the setup and sync scripts (git over
  https, nvm, corepack, the Claude Code installer, which trusts only the kit CA there), the deploy keys'
  ssh (a socat `ProxyCommand` that asks for `ssh.github.com:443`) and apt, unattended upgrades included
  (`/etc/apt/apt.conf.d/51claude-vm-proxy`, written by the VM's setup and removed with the proxy off).
- apt over plain http: the proxy relays a `GET` or `HEAD` for `http://NAME/...` on port 80 when
  `ALLOW_DOMAINS` lists NAME and it is not an Anthropic name (those are 403), one request per
  connection: hop-by-hop and `Proxy-*` headers dropped, no body, nothing the VM sends after its request
  forwarded, the reply passed on as it comes (no swap, no scan), logged as `http-relay NAME STATUS`
  with its bytes. Any other method is 405, any other port or form 400.
- Cut off once the switch is complete: whatever in the VM ignores those settings (its connection is
  dropped and counted for the guard). Known: a new VM's first boot (cloud-init's package update and
  packages), so a new VM starts with the direct web way open (above) and is switched on after; and the
  whole web while the proxy is down with a sign-in held. `claude-vm loadtest`'s runs get the proxy's
  variables, and `claude-vm wall-check` then probes the closed way: the proxy's port answers, the allowed
  names' port 443 and one name's port 80 do not (1 s each, so the boot check, run without the guard's
  maintenance mark, adds few counts to the fence's drops), and one `CONNECT` through the proxy gets an
  answer.
- On every swapped Anthropic name an `/api/oauth/` path is refused unless it is on the proxy's short
  list; on `platform.claude.com` a request whose Authorization was swapped reaches only the token and
  revoke paths. A refresh keeps the pinned client id (another one is refused) and always asks
  Anthropic for the pinned scope. It connects first, then notes on disk that a refresh is under way, then sends: with no
  connection (an internet outage) nothing was sent, the VM gets a 502 and its next try goes out; once anything may have
  been sent and no clear answer came, the refresh token may be spent, so every later refresh is refused on the box until
  `sudo claude-vm signin`. That sign-in is also the repair for a `state.json.tmp` left by a power cut (the proxy refuses
  to start on it): it goes only when the new sign-in is stored. A VM asking for a wider scope is logged as `scope-narrowed`, not an
  alarm. A reply that names a credential key the proxy does not know is refused: on Remote Control's
  own paths at any depth (only there are its session keys taken as Anthropic-issued), elsewhere at the
  top level only. A value the VM itself sent earlier (the last 65,536, kept as hashes in memory) is
  never taken as Anthropic-issued when a reply echoes it.
- The plan's usage: the proxy reads the limit headers of each reply to a model call
  (`anthropic-ratelimit-unified-5h-utilization`, a fraction, `-5h-reset`, epoch seconds, and the `7d` pair;
  assumed names and scale until compared once with `/usage` in the Claude app) and keeps the last reading of
  each window with its time, in memory only: a restart forgets it, and neither the state nor the log holds it.
  The reply passes on unchanged. `GET /claude-usage` (that exact line, from the VM's address only, unlogged)
  answers `{version, five_hour, seven_day, headers, names}`: each window's percent, reset and age in seconds, a
  window not seen left out; `headers` says per window `ok`, `none` or `unparsed: <names>`, and `names` the limit
  headers that came while a window was not `ok`. A value out of shape or range is not taken: the older reading stays
  and ages. It asks Anthropic nothing and holds no secret. A proxy from before this answers 400 and logs one
  `bad-target` a minute until the box's install has run.
- `sudo claude-vm signin` signs in on the box as `claude-signin`, with Claude Code installed on first
  use in a home of its own (`/var/lib/claude-signin-login`, which the proxy's unit can neither read nor
  write) and its own terminal; root only reads that user's files as that user and never follows a
  link there. Claude Code there is updated first (`claude update`; a failure only warns), so the
  login's scopes match what the VM's newer Claude Code asks for. Before anything changes, the VM's own
  sign-in file is read (into a root-only folder, never printed): a refresh token there that is not
  one of the proxy's fakes is ended upstream from the box with the pinned client id, and the sign-in
  stops unless Anthropic answers 2xx or `invalid_grant`. It pins the refresh to the login's client id and its full scopes list (a login with
  no scopes is refused; the proxy itself refuses the API-key path), stores the result in the proxy's state (`init --fresh`: every
  earlier value is spent, never accepted again), shreds the login copy, signs the VM's own Claude
  out, and gives the VM only the fakes (read and written in the VM as root, never through a link, a new file
  never under a name the VM's user could open first) and the account entry Remote Control needs (copied after a scan
  finds no real value in it). Signing in again saves the old grant first and ends it upstream only
  once the new sign-in is in; if that fails it prints an ALARM line (the old values stay spent). A
  store of the new sign-in that fails leaves the old state as it was (the saved copy is put back), so
  the old grant is never lost. A run that ends part way (a dropped ssh too) starts the proxy again when it ran
  before and the box still holds a sign-in, and says so only once it runs. From just before the new sign-in is stored
  until the VM holds its fakes and the proxy runs, the box keeps the mark
  `/var/lib/selfhost-box/claude-vm-signin-unfinished` (a store that fails takes its own away): while it is there the VM
  does not hold the new sign-in, so run `sudo claude-vm signin` again. "Ended upstream" is said only on a 2xx, "had already ended" only on
  Anthropic's `invalid_grant`; any other answer is the ALARM line.
- Switching on, on a box whose network predates W107 slice 6 (`sudo virsh net-dumpxml claude-vm` lacks
  `ntp.ubuntu.com`), first redefine it with the proxy still off: `sudo virsh shutdown claude-vm`, wait
  for `sudo virsh domstate claude-vm` to say `shut off` (a clean shutdown: the stream says it is stopping,
  so the guard holds its grace), `sudo virsh net-destroy claude-vm; sudo virsh net-undefine claude-vm`,
  then `sudo claude-vm-install` (it defines the network, then stops with "is not running": expected), and
  `sudo claude-vm start`. The check's vm-down alert may come once if this takes over 3 minutes.
- Switching on: set `SIGNIN_PROXY=on`, `sudo claude-vm-install`, then `sudo claude-vm signin`; it
  ends the VM's own earlier sign-in from the box (above) and closes the direct web way (the stamp,
  above). The VM's setup puts its proxy files (the kit CA, `/etc/claude-vm/signin-proxy.conf`, apt's
  `/etc/apt/apt.conf.d/51claude-vm-proxy`, the deploy keys' `ProxyCommand` and the guest wall) in place
  before its first fetch, so a setup that fails later still leaves them pointing the right way. Signing out of all devices at claude.ai
  first is extra advice only: it is not verified to end Claude Code's grants, and it signs the PC
  out too. Switching off: set it `off` and
  install; the stamp and the record go first, so the host wall opens the direct web way again before the
  VM's setup removes `/etc/apt/apt.conf.d/51claude-vm-proxy`, the `ProxyCommand` lines, the proxy
  settings and the kit CA; the proxy is stopped and disabled, its state kept until `sudo claude-vm
  signout`. A rollback (an older install) that leaves `51claude-vm-proxy` in the VM keeps apt on a
  proxy that no longer runs: remove that file in the VM (`sudo rm /etc/apt/apt.conf.d/51claude-vm-proxy`).
- `sudo claude-vm signout` ends the grant upstream, then removes the state and the VM's fakes; if
  Anthropic answers `invalid_grant` (the grant had already ended), it is marked spent (`revoke
  --force`, once); any other answer is an ALARM: the state is kept and the proxy stays stopped.
  `proxy.py revoke` prints the status and Anthropic's OAuth error code (letters and `_` only, never
  a value).
- `sudo claude-vm status` shows the proxy's state (held, a refresh in flight, last refresh, CA and
  leaf days left, refused upstream, alarms in 24 h); `claude-vm-check` alerts hourly, once a day each:
  the sign-in refused upstream, an alarm in the log (a real value from the VM, in a stream or in a
  reply, a fake elsewhere, an unreadable or lost refresh, a refresh whose outcome is unknown or that
  Anthropic refused, the state not saved, the log full, a TLS failure with the VM, an OAuth path or an
  upgrade refused, an unknown credential key in a reply, the connection cap reached, a connection
  from an address other than the VM's), the CA ending within 30 days (`sudo claude-vm-install`
  makes a new one), the proxy down while a sign-in is held, a sign-in held while the VM's direct web
  way is still open (`signin-web-open`, above), or a refresh that was cut off or has not ended at two
  hourly looks in a row (`signin-lost`: sign in again). A `claude-vm signin` left unfinished over 10
  minutes alerts too (`signin-unfinished`, looked at every minute). The check reads the proxy's state as `claude-signin`,
  never as root.
- `sudo claude-vm leak-scan` streams the VM's claude files, its processes' environment and command lines,
  `/etc/claude-code` and `/tmp` (git objects and `node_modules` left out) as one plain tar to the proxy's
  scan on the box, read in memory, never written: a real value, a 16-character piece of one, or an
  `sk-ant-` text that is neither a fake nor Anthropic-issued fails it, by file name, never the value.
  Remote Control's session token has parts joined by dots and is compared whole, as the proxy recorded it;
  a HIT names the kind, 8 hex of the hash and the number of parts.
  The invented sign-ins written out in this repo's own tests are known to it by exact value (`TEST_VALUES`
  in proxy.py); a test that needs another builds it in pieces.
  `sudo claude-vm verify` runs the same scan while its sessions are up (step 6), with the proxy on;
  a hit, nothing scanned, or no sign-in held is a verify FAIL, so `claude-vm enable` waits for a clean scan.
  The scan runs within 1 GB of memory; a file that changed while it was read passes, a tar that broke
  fails it.
- Known limits of the reply check: a streamed reply and one over the scan cap are passed on as they
  come, so their credential keys are not checked (real values in them still are, by the swap); the
  VM's inference requests (large contexts) and bodies over the cap are not kept in the memory of
  sent values, so an echo of one may read as unknown; a VM that sends more than 65,536 values can push
  an older one out of that memory.
- Install: the CA's public half goes to the VM only after the box reads it as `claude-signin` (at
  most 64 KiB) and finds exactly one PEM certificate; anything else stops the install. Each time a CA
  is made, the leaves of the old one are removed first.
- Known limit: on the swapped Anthropic hosts a WebSocket upgrade is relayed only for the paths in proxy.py WS_PATHS (Claude Code's MCP session ingress); its frames pass unchanged and are not scanned for real values (the leak scan still checks the VM's files). Any other upgrade is refused and counted as the upgrade-refused alarm.

## 12. Uninstall

`sudo claude-vm-install --uninstall` (try `--dry-run` first) undoes stage 1 in reverse (the check's
timer stopped first and the other timers once a running check finished, the VM's git wrapper and
diversion removed, the AppArmor line dropped, also when an earlier run stopped part way, the guard
stopped once the VM is gone); it keeps the conf, the VM's disk, the bundles, the state (a standing
guard trip included) and the guard's record, and prints what it kept. The sync: its timer stops once a
run ends and the PC key's line leaves `authorized_keys`; the mirrors, its status and the
`claude-vm-sync-gh-*` keys stay (delete those keys on GitHub too). The push gate: what goes and what stays is in its
section's "Undo" ("Passkey push approval"). The phone terminal: run `sudo claude-vm phone-off` first (the
uninstall also removes the box half first, in this order: the keys file kept aside as `.off.<time>`,
`claude-phone`, the hop's key folder, then the drop-in); after phone-off `vmterm` stays in the VM without a key (`sudo deluser vmterm` there removes it).

## 13. Passkey push approval

Off by default (`PUSHGATE=off`). With it on, a session in the VM can ask for its branch to go to GitHub,
and the owner allows it on the phone with a passkey (a fingerprint or face check); without that tap nothing
is pushed. `box-push` keeps working beside it and is the way back if this path ever stops. The plan with the
reasons for every choice: `.agent-runs/2026-12-14-w99-passkey-push/plan.md`.

**The path of a push.**
1. A session runs `push-request <repo> <branch> [<target>]` in the VM. That only writes two git refs in the
   repo: a snapshot of the branch as it is now (`box-push/<key>`, what gets pushed even if the branch moves
   on) and the target's name. Nothing leaves the VM yet.
2. Every minute the box's pusher (`claude-push.timer`, user `claude-push`) fetches new requests from the VM
   with its own key, which can only read and leave a result. It checks each one with the same gates as
   `box-push` (no rewrite of GitHub's branch, no trust path, size) and shows it on the approval page.
   The target must match `PUSHGATE_TARGETS` (`vm/*` by default: never `main`).
3. The owner opens `https://<box>.<tailnet>.ts.net:9443` on the phone (tailnet only, never the internet),
   checks the repo, branch, target and commits shown, and taps Approve; the phone asks for the passkey.
   Deny closes the request. A request not approved within its time expires; "prepare again" makes a new one.
4. Within about 20 seconds the pusher checks the passkey's signature, fetches the snapshot again, checks
   that neither it nor GitHub's branch moved, and pushes (fast-forward only, never force). The session sees
   the result with `push-request status`. A session may see only its own repo (the read block can hide the
   other clones), so `push-request status` with no repo shows the current folder's repo; run elsewhere, it
   lists every repo and names those it cannot see.

**What is signed (plan 1.6).** The passkey signs the SHA-256 of ten fixed lines: `claude-push-v1`, then the
request id, repo, GitHub slug, branch, target, tip commit, base commit (or `none`), expiry time and a random
nonce. The box recomputes them from its own record, so a page that showed one request but asked to sign
another, or a signature reused for a second push, is refused.

**The approval contract (plan 1.7), what a future page (Kanri's) must speak.** `GET /api/view` gives the
requests; the page asks the passkey with the request's challenge, user verification required; it posts the
result to `POST /api/approve/<id>`, `POST /api/deny/<id>` denies, `POST /api/prepare/<id>` renews an expired
one. The pusher refuses at the first failed check, pushing nothing, with a short code shown on the page:
the minute check not `ok` (`serve-bad`, `serve-unchecked`), not open (a replay, denied or done), expired,
an unknown or revoked passkey, a wrong challenge, origin, site or authenticator data, no presence or no
user check (`no-up`, `no-uv`), a bad signature, a counter going back; then at the push: the snapshot or
GitHub's branch moved (`moved-tip`, `moved-target`), a trust path, text from a private repo
(`private-content`) or too many new files to check for it (`too-much-text`, section 11), or the push failed. A push whose end is
not certain is `unknown` and never retried by itself: look at GitHub, then request it again.

**Who runs what.** `claude-push` (made by install, no login, no sudo) runs the pusher and holds the GitHub
write keys under `/var/lib/claude-push` (requests, the event log, keys; only that user reads it).
`claude-push-web` runs the page: it holds no key, reads the list of requests and can only drop an
approval or a denial into an inbox for the pusher. Root adds and removes passkeys and owns the settings in
`/etc/selfhost-box/claude-push` (the passkeys, targets, the page's address, which install reads from
Tailscale). The page listens only on `127.0.0.1:917`; a firewall rule lets only root (Tailscale) reach it
and the enroll port 918.

**Turning it on.**
1. In `/etc/selfhost-box/claude-vm.conf`: `PUSHGATE=on`. The other names (ports 9443, 917, 9444, 918;
   `PUSHGATE_TARGETS`, `PUSHGATE_CAP` requests per hour; `PUSHGATE_OPERATOR_OK`) have working defaults.
2. `sudo claude-vm-install --dry-run`, then `sudo claude-vm-install`. It refuses, changing nothing, when
   Tailscale has an operator user (`operator set`, see below), when port 9443 or 9444 is already used or
   open to the internet with Funnel (`serve port taken`), or when ordinary users may open low ports
   (`low-ports-open`). It adds the users, the units, the settings, the pusher's own VM key (given to the VM
   through its setup) and the Serve mapping of port 9443 to the page. Then verify and enable as section 7
   says; verify also runs `claude-push selftest` (nine cases in a test copy, among them three private-text
   refusals, nothing live touched; it needs a private repo with no parent in `repos.conf`), and tries to-do filing
  (below), whose result is a line of its own and never fails verify. A
   later install (an update) first waits for a push under way, 2 minutes at most, holding the pusher off
   while its code is replaced; past that it stops, changing nothing: run it again a few minutes later.
3. `sudo claude-push keys`: one GitHub write key per repo. Add each on the page it prints, with "Allow
   write access" ticked; then `sudo claude-push keys --check` (each must write) and `claude-vm
   push-keys-check` (the VM's own keys must still be refused).
4. `sudo claude-push enroll <name>` adds a passkey: open the address it prints on the phone, type the code,
   create the passkey, confirm with `y`. For ten minutes it maps port 9444, then removes it. `sudo
   claude-push list` shows the passkeys; `sudo claude-push revoke <id>` stops one at once.

**The minute check.** `claude-vm-check` reads Tailscale every minute and writes
`/run/claude-push-check/state`: `ok`, or `bad <code>`. While it is not `ok` (or older than 3 minutes) every
approval is refused. Bad codes: the page's port unmapped, pointed elsewhere or open to the internet
(`unmapped`, `serve-taken`, `funnel-on`; `serve-taken` also when any other Serve entry, on any port, leads to
the page's or the enroll's local port, however written, or to port 9443 or 9444), an operator set, low ports open, port 9444 in use outside an enroll
(`enroll-port-taken`: mapped elsewhere; `enroll-port-ours`: the enroll mapping left after an enroll and not
removable; `enroll-port-ours-funnel`: that mapping open to the internet), the page's socket down
(`socket-down`), or the box's Tailscale name no longer matching the stored address (`origins-stale`: run the
install again). A leftover enroll mapping is removed. A missing page mapping (a `tailscale serve reset`
elsewhere) is made again by the check itself: approvals resume a minute later. A request made before the
first `ok` after a bad check (or after a reboot, or after a check gap over 3 minutes) is refused, as its
page may not have been the box's. It
alerts on each, and when the pusher has not finished a run for 10 minutes or its inbox holds an entry it
cannot remove. `sudo claude-vm-install` also puts a missing page mapping back.

**The Tailscale operator (plan 1.10).** Tailscale can name one user who may change Serve without sudo
(Tora's setup names the owner's user, and its funnel check needs it). Such a user could point the page's
address at a fake page for a moment. So install refuses while one is set, unless
`PUSHGATE_OPERATOR_OK=<that user>` accepts exactly that one. With it set, anything running as that user
could, within one minute, show the owner one request while the passkey signs another. What still limits
it: the minute check refuses everything while the mapping is not exactly the page's, the firewall rule
keeps other users off the page's port, the settings stay root's, and only `vm/*` targets are allowed,
fast-forward, so `main` is never reached this way. Whether to set it is the owner's choice.

**What it does not cover.**
- The write keys can push any branch, `main` included, and force-push: GitHub's free plan has no branch
  rules for private repos. Only the pusher's own target check keeps it to `vm/*`, so the real boundary is
  the `claude-push` user and root on the box.
- Tailscale Serve: anyone who can change Serve on the box (root, or an operator) can move the page.
  The minute check notices within a minute; between two checks, a swap and its undo could go unseen.
- Workflows: a push to a `vm/` branch starts any GitHub workflow with `on: push` not limited to `main`,
  running code the session wrote, with the repo's secrets. The trust check refuses `.github/` changes,
  not a changed test script. `box-push` has the same gap. The fix is per project: limit `on: push` to
  `branches: [main]`.
- The page checks that the browser's `Host` header is the box's address. That Tailscale Serve passes it
  through unchanged has been tested only with a stand-in, not yet on the box: if approvals fail with a
  refused page, this is the first thing to look at.

**Undo.** A wrong push: delete or reset that `vm/` branch on GitHub from the PC. `PUSHGATE=off` and `sudo
claude-vm-install` (or `--uninstall`) stop and remove the units, the command and the firewall rule, and
remove the page's Serve mapping only while it still points at the page (another app's mapping on that port
is left and named). A push still under way after 2 minutes stops the removal there, the timer already off:
run the same command again a few minutes later (`sudo claude-vm-install --uninstall` when that was the one). They keep the users, `/var/lib/claude-push*` (requests, event log, keys) and
`/etc/selfhost-box/claude-push` (passkeys, settings); request records over 8 days old are kept in
`/var/lib/claude-push/store/requests/old`. The VM's next setup drops the pusher's key line and
keeps its result files. To remove the rest by hand: the write keys on GitHub (each repo's settings, Deploy
keys), then `sudo userdel claude-push` and `sudo userdel claude-push-web`, then those folders.

### To-dos without a tap (A142)

The owner's call (2026-12-21): "no tap for to-dos, keep it for code". So a phone session keeps the global list
(`global-actions.md` of the blueprint's private repo) current by itself; every push of code still needs the passkey.

**The path of an entry.**
1. A session in any of the VM's repos runs `todo-file new|note|answer|done` (the managed CLAUDE.md says how). The entry
   is one git blob under `refs/vm-todo/<key>` in that repo's git folder: no commit, so it can never travel with a push to a
   public repo. 8 KB at most, and 500 a day.
2. Each minute the last step of the pusher's run (`claude-todo.py tick`, as `claude-push`) asks the VM for each repo's
   entries over the same restricted key: 20 seconds a repo, 90 in all, after the code pushes are done. A tap that comes in
   meanwhile ends this step after the repo or entry it is at, so it waits seconds, not the whole step.
3. The box fetches GitHub's main of the list's repo and hands the list's files and one entry to the **filer**
   (`claude-todo.mjs`, the same list code as the PC's, copied in `templates/ops/claude-vm/list/`). The filer is another
   user (`claude-todo`) behind a local socket (`claude-todo.socket`): no key, no network, no home, nothing to write to. It
   answers with the changed files.
4. The **gate** (`claude-todo.py`) makes the commit and reads it back from git, as if the filer were an enemy: one
   commit on GitHub's main, only the files that kind of entry may change, exactly this entry's line in the ledger
   (`actions/vm-direct.txt`), every older line of text kept, and the list's check passed in a second filer. It does
   not take the filer's word for the text: it works out in Python, from the list on GitHub and the entry, the exact text
   each changed file must hold (the item, the answer under its mark, the done line, the index lines between the
   markers) and refuses anything else, so a filer that went wrong cannot slip in an owner line or a rule.
5. It pushes that one commit to main (never forced), reads main back, and leaves the result in the VM: `filed <id>`,
   `refused <code>` (the entry's own fault, final) or `waiting <code>` (tried again each minute). The session's copy of the
   list follows within about 4 minutes.

What an entry can do: add an item `V<n>` (group "From Claude's VM, not checked"), add a note that names an item, add an
answer under a mark that says Claude reported it and the owner did not type it, or close an item (its text is kept in
`actions/detail/`, its line in the done file marked `closed from Claude's VM, not confirmed on the PC`; a PC session
asks the owner again before it acts on such a close, or on such an answer, for anything that is the owner's to decide:
`docs/claude-setup.md`, step 4). It can never change or remove an owner line, close an item
whose owner line was not read, or close a decision that holds no answer. Every entry is a commit of its own on GitHub, so each can be
undone on its own.

**When it does not work, the tap does.** After a run that read GitHub, ran the filer and found the list clean, the box
writes a stamp in the VM. With no stamp under 10 minutes old `todo-file` uses the route with a tap (section 5) and says "saved; it
enters the list when the PC is back".

| Waits for | What it means | What to do |
|---|---|---|
| `list-full` | the list is at its line limit | close something: `done` and `answer` still go through |
| `list-not-clean`, `list-not-clean-a79` | the list on GitHub does not pass its check, at item A79 | undo the last edit of that item on github.com, or a PC session repairs it and pushes. An item over its 40 lines is no fault here: only the PC's own check asks to shorten it |
| `main-moved`, `github-away` | GitHub, or a push from the PC at the same moment | nothing; it is tried each minute. For hours: `sudo claude-push keys --check` |
| `push-refused` | GitHub answers but does not take the box's push (the write key, or a rule on the branch) | `sudo claude-push keys --check`. After 2 minutes the box sends no more stamps, so new to-dos take the tap until a push goes through |
| `filer-away`, `filer-failed` | the filer's socket or program | `journalctl -u claude-push -u 'claude-todo@*'`; install again |
| `gate-refused` | the box would not push the commit made for it | nothing was pushed; `journalctl -u claude-push` says why |
| `daily-cap` | 500 entries were filed today (a constant in `claude-todo.py`) | nothing; tomorrow |
| `no-setup` | no row for the list in `guest/todo.conf`, or no write key | `sudo claude-push keys` |

An entry that waits 30 minutes alerts the owner once a day (not for the daily cap), and so does filing that has not worked for
30 minutes. `claude-vm verify` tries the whole way (a test entry made, filed and judged, the write key tried with a push that
sends nothing) and says `to-do filing: works`, or `to-do filing: NOT WORKING: <why>` beside its PASS.

**Turning it off.** `sudo touch /etc/selfhost-box/claude-push/todo-off`: from the next minute nothing is asked or
filed, and within 10 minutes sessions are back on the tap. Remove the file to go on. Install writes that file itself, with the reason,
when the filer's node, user or socket cannot be set up, and alerts; it takes back only its own.

Before it is off for long, before an older version is installed and before the VM is made again, run `todo-file list` in a session of each repo
(or `git for-each-ref refs/vm-todo` there): entries "not in the list yet" stay in the VM only, an older `todo-file` does not show
them, and no bundle holds them. File those again by the tap, or copy their text; then, in that session, `git update-ref -d
refs/vm-todo/<key>` for each one, or the box files it a second time once filing is back on.

**What it does not cover.** A session that was talked into it by something it read can file nonsense, or close an open item: no tap
stops it, the done line and the commit show it, and the item's text is kept. The list holds words only: nothing in it runs. The
list's main has no history rule on GitHub's free plan, so the box's write key for that repo could rewrite it if the
box itself were taken; the PC's copy and the daily bundle hold the older history.

**On the PC.** The box now pushes to the list's main too, so a PC session brings that in before it changes the list, and never forces:
[claude-setup.md](claude-setup.md) has the steps.
