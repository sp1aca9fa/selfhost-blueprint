# The home server

All of an app runs on one small always-on machine at home (a mini PC with a low-power CPU uses
about 6-10 W): the web app, the database (a local SQLite file), the scheduled jobs, and anything
that needs a home connection. Several apps share the box. Each app's own `docs/home-server.md` or
`docs/setup.md` has its specific steps; this is the common ground. Parts to replace are in
`<<CAPITALS>>`.

## 1. The box

- Ubuntu Server LTS. `sudo apt update && sudo apt full-upgrade -y`;
  `sudo timedatectl set-timezone <<YOUR_ZONE>>` (for example `Asia/Tokyo`). Security updates
  install themselves (`/etc/apt/apt.conf.d/20auto-upgrades`).
- ssh with a key from the main PC (`ssh-keygen`, `ssh-copy-id`), then key-only logins:
  `PasswordAuthentication no` and `KbdInteractiveAuthentication no` in
  `/etc/ssh/sshd_config.d/10-keys-only.conf` (check the key works first). An ssh host alias on
  the main PC (`~/.ssh/config`: `Host <<ALIAS>>`) is what the PC's scripts use.
- Reserve the box's addresses in the router. Prefer a cable (a netplan file with
  `route-metric: 100` makes the cable preferred and Wi-Fi the fallback; `sudo netplan try`
  undoes itself if ssh drops). On Wi-Fi, turn its power saving off.
- In the BIOS: "Restore on AC power loss", so the box comes back after a power cut.
- Remove what you do not use (an old Docker with an admin page open on the network, for example).

## 2. Node, the code, the data (per app)

- Node with nvm, the version the repo names in `.nvmrc` (`nvm install`, `corepack enable`; pnpm
  comes from `packageManager`). The services run Node through a stable link, so a new Node needs
  no unit change:
  `ln -sfn "$(dirname "$(dirname "$(nvm which default)")")" ~/.local/share/<<APP>>/node`.
- The code in `~/code/<<APP>>`: a read-only deploy key on GitHub per repo (write access off), an
  ssh host alias each (`Host github-<<APP>>-private`), clone, point the private submodule at its
  alias, `pnpm install`.
- Data in `~/.local/share/<<APP>>/` (database, `backups/`), logs and locks in
  `~/.local/state/<<APP>>/`. `.env` in the repo with `AUTH_SECRET` (keep it in a password
  manager too: a restored database needs the same one), plug-in keys, `HEALTHCHECK_URL`.

## 3. Services

From each repo's `ops/systemd/` templates (replace `<user>`), into `/etc/systemd/system/`:

- `<<APP>>-app.service`: the web app on `127.0.0.1:<<PORT>>` only (the address in section 4
  brings the outside in). `Restart=on-failure`.
- `<<APP>>-daily.timer` + `.service`: an hourly check that runs the day's job once when it is due
  (`OnCalendar=*-*-* *:<<MINUTE>>:00`, `Persistent=true`, so a missed hour runs at boot). Jobs
  are idempotent and catch up on every missed day.
- `<<APP>>-update.timer` + `.service`: the self-update every 5 minutes (section 7).
- Share the box politely: `Nice=10` and a `CPUQuota=` on jobs; give each app its own port and its
  own minute in the hour, so two apps' jobs do not start together.

`sudo systemctl daemon-reload && sudo systemctl enable --now <<APP>>-app.service <<APP>>-daily.timer <<APP>>-update.timer`.

| App | Port | Job minute |
|---|---|---|
| <<APP>> | <<PORT>> | <<MINUTE>> |

(Keep this table in the private notes for the owner's apps.)

## 4. The address (Tailscale)

- Tailscale on the box and on every device. `tailscale serve --bg <<PORT>>` gives
  `https://<<MACHINE>>.<<TAILNET>>.ts.net` to tailnet devices only: no router port opened, a
  changing home IP does not matter. Preferred.
- `tailscale funnel` publishes to the whole internet; only when someone outside the tailnet must
  reach it. Several apps: one HTTPS port each (`--https=8443`).
- A `tailscale funnel reset` clears every app's mapping: a watchdog that resets must set the other
  apps' mappings up again (from `.env`, never hardcoded).

## 5. Watching from outside

Nothing on the box can report that the box is down.

- **Heartbeat**: each daily job pings healthchecks.io (`HEALTHCHECK_URL`) only after full
  success; a missing ping raises the alarm by email or Discord. Check after setup that pings
  arrive (a ping that silently fails looks like a working setup). Node gives each connection
  attempt only 250 ms by default; far hosts need more (the SDK's HTTP client raises it to 1 s).
- **Admin alerts** (Discord webhook, Telegram bot) for failed runs and updates, at most once a day
  per kind.

## 6. Backups

- Each daily job ends with a backup: a consistent snapshot (`VACUUM INTO`), SQLite's integrity
  check, gzip, written whole or not at all, named `<<APP>>-YYYY-MM-DD.db.gz` (the server's date).
  Kept: the newest 30 days plus the first of each month for 12 months.
- Off the box: the main PC pulls them over ssh ([main-pc.md](main-pc.md)). A backup only on the
  box does not survive losing the box.
- Restore only into a new, empty database, never over an existing one; then migrate, check health,
  and let the jobs refetch the days after the backup.

## 7. Updates

`ops/update-server.sh --auto` (the update timer): when GitHub has new commits, it pulls both repos
(main and private submodule), installs the `.nvmrc` Node if new, installs packages, migrates
(add-only migrations, so going back needs no down-migration), builds, restarts the app and checks
it answers. Never while a job runs. When a step fails it goes back to the version before, keeps
that running, tells the admins, and does not retry that version until a newer push. A repo with
uncommitted changes is not updated. The restart needs a sudoers rule allowing only
`systemctl restart <<APP>>-app`.

It updates only to a commit GitHub CI passed on (`ops/ci-status.sh <sha>` reads the commit's check
runs; no token for a public repo), and to exactly that commit even when a later one arrived
meanwhile. The main repo's `origin` must say `github.com`: clone a public repo from its https
address, which needs no key. With an ssh host alias as origin, the script answers `unknown` for
every commit and the server never updates (the private submodule's alias is fine). While CI
runs, or when GitHub gives no usable answer (no network, an error, its rate limit), nothing
changes and the next tick asks again, logging once per commit and status; after 24 hours without
an update (counted from the server's own commit, so newer pushes do not restart it; an update or
a reported failure does) the admins are told once, and once more when the wait moves from CI to
a process check with no run (`missing`) or no answer. A failed CI run is treated like a failed
update, at once (not retried until a newer push, admins told with its own text, step `ci`; an
alert no channel took is tried again at each check until sent). After a passing re-run of CI, or
of the process check, on that commit, run the script by hand or delete
`~/.local/state/<<APP>>/update-failed`. A commit CI never runs
on (`[skip ci]`, `paths-ignore`, a disabled workflow) is never installed automatically. The private
submodule is not gated (CI does not check it out). Where the repo runs the process check (`ci.md`,
"Process check"), the same answer must show that push's process run green too: a red one is
handled like a failed CI run (step `process`), and none waits with the 24-hour alert
(`--gate process`; what a project adopting the gate changes: `ci.md`, "Adding it to a project").
By hand, the script prints both statuses as warnings and updates anyway.
`<<APP>>_UPDATE_REQUIRE_CI=0` turns both gates off for a fork without CI. See `ci.md`.

Push order matters (the main repo's commit names a submodule commit the server must be able to
fetch), so the private submodule goes first ([repo-layout.md](repo-layout.md), Pushing).

### The box itself: the reboot window

Ubuntu's unattended-upgrades installs security fixes, but a fixed kernel or library is in use only
after a reboot or restart. `templates/ops/box/` (one copy per box, not per app) reboots the box in a
morning window when needed and nothing is busy, and tries a new kernel once before keeping it.

- `reboot-window.timer` runs from 04:30 to 06:00 every 15 minutes (the box's time). A reboot is
  needed when a package asks, needrestart lists a service on an old library (none restarts alone;
  needrestart failing or over 5 minutes: an alert, no reboot for it), a newer kernel is installed than the one running
  (seen also after a power cut), or the running kernel is marked bad (then back to the kept kernel).
- Busy: an app job or apt runs, a backup pull runs (`rsync --server`), or something holds dpkg's or
  apt's lock files or `/run/selfhost-box/backup-pull.lock`, or `boot-check` has not started since
  the last boot (so its snapshot stays the one from before; up over 30 minutes without it: an
  alert, since boot-check never ran). Busy means no reboot; the next run tries
  again. The reboot goes through `box-stop` (section 8), which checks again right before it. No
  reboot for 3 days while one is needed (or the new kernel waiting 3 days): an alert.
- A new kernel boots once on trial, armed by 05:30. After every boot `boot-check` (up to 8 minutes)
  keeps it as GRUB's default only when Tailscale runs, the Serve config is the one from before the
  reboot, every Serve target and app that answered or was active then is so again, and no system
  unit newly failed. Otherwise the kernel is marked bad (`/var/lib/selfhost-box/kernels-bad`; delete
  its line to allow it again) and the box goes back to the kept kernel at once. A trial kernel that
  panics (`panic=10`), hangs (the hardware watchdog), lands in emergency or rescue mode or has no
  verdict 25 minutes after boot reboots; GRUB then boots the kept kernel.
- A trial needs `GRUB_DEFAULT=saved` (the installed drop-in sets it), `/boot` on ext4 or FAT with no
  LVM, RAID or encryption under it (GRUB must write `grubenv`), `panic=10`, Tailscale running and an
  active hardware watchdog (not softdog; driver `BOX_WATCHDOG_MODULE`, loaded early even if
  blacklisted), and it is armed by 05:30. Without them: no trial, an alert each day naming why (too
  late in the day: none; the next morning tries again). The box still reboots only when services run
  old libraries and the block is Tailscale stopped or logged out (tailscaled itself down: the
  snapshot fails, an alert, no reboot), the watchdog or the hour, never GRUB: into the kept kernel
  (the running one and GRUB's saved default, no one-shot entry set; checked again right before the
  reboot), at most once a day (`/var/lib/selfhost-box/kept-reboot`). Each such reboot is alerted
  right before it, naming that kernel and why the new one waits (also when too late; healthchecks
  not answering: sent after the boot; the reboot failing: dropped, the failure alerted instead).
  Observe mode's alert names this plan.
- Alerts go to one healthchecks.io check (`BOX_HC_UPDATES_URL`; period 1 day, grace 2 days): each
  quiet run pings it, an alert goes to its `/fail` with the text. An alert not taken waits in
  `/var/lib/selfhost-box/alerts-pending` and is sent again at every run; no ping meanwhile.

Install: `sudo templates/ops/box/install.sh --dry-run` (a fresh box: it reads `box.conf.example`),
then without `--dry-run`, which writes `/etc/selfhost-box/box.conf` from the example: set the URL
there and run it again. Install and `--check` ping the check's `/log` and stop if it is not taken.
Reboot once (the watchdog and GRUB settings start then); `sudo reboot-window --check` then says `OK`
or why no trial is possible. For the first week `BOX_WINDOW_DRY_RUN=1` (as install writes it; no
line means 0, which reboots) only reports (no ping on a day a reboot is due, an alert from the
third); after it, set 0 yourself (nothing switches it; another value: no reboot, an alert).
`sudo reboot-window --now` reboots now when needed and idle. Undo:
`sudo /usr/local/lib/selfhost-box/install.sh --uninstall` removes it all but `box.conf` and the
state folder; it refuses while a kernel marked bad is there.

Not seen: a job started by hand or by an app from a unit outside `/etc/systemd/system`, a template
instance not joined by name, a pull or apt started in the last second before the reboot (after such
a cut apt run: `sudo dpkg --configure -a`). Not caught (fix by hand): a kernel that hangs before
systemd starts the watchdog, or a rewritten initrd or rebuild of the kept kernel's version (no
trial, no way back): the power button; hung again, a screen and keyboard to pick an older kernel in
GRUB's "Advanced options" (shown 5 s after a failed boot), then mark the hung one bad:
`echo <hung version> | sudo tee -a /var/lib/selfhost-box/kernels-bad && sudo boot-check --commit-running`.
An app that crash-loops after its first check passed leaves the box up: restart or roll it back.

## 8. Turning it off

`sudo box-stop --poweroff` (or `--reboot`, or `--stop-only` to keep the box on) stops every app on
the box safely; it is installed with the reboot window (section 7). It stops the app timers and
apt's timers, waits up to `--wait` minutes (default 15) for running jobs and apt, asks before
stopping a job still running (no terminal means no; apt never), stops the apps, syncs, then acts.
Any abort starts again what it stopped; exit 75 means something still ran. `--dry-run` shows the
steps; `--check` shows what it found or why it refuses.

The apps are the units joined to `selfhost-apps.target`; the jobs are what their timers start and
joined `Type=oneshot` services (waited for, stopped only after a yes). A unit joins with
`WantedBy=selfhost-apps.target` in its `[Install]` (the timer templates have it; add it to
`<<APP>>-app.service`), then `systemctl enable`; for one already enabled:
`sudo systemctl add-wants selfhost-apps.target <unit>`. box-stop refuses while a unit file in
`/etc/systemd/system` is neither joined nor a job, since a forgotten app could be cut mid-job: join
it (for a service a timer starts, the timer; box-stop names it), or name a unit that is not an app
(one a line) in `/etc/selfhost-box/not-apps`. Template instances (`name@x.service`) are not checked:
join each by its full name.

`ops/safe-shutdown.sh` still works and calls `box-stop --poweroff` (`--no-poweroff` means
`--stop-only`; `--also` is no longer needed).

## 9. The machine's own record

The owner's real values (host alias, addresses, tailnet name, ports, which apps run, quirks met)
go in each app's private `ops/notes.md`, never in public docs.

## 10. Claude's VM

A virtual machine on the box where Claude Code sessions work on the repos, started from the phone
(Remote Control in login mode, or tmux over ssh in token mode). Walls keep it away from the apps,
the home network and the box itself; it holds its own clones and never the apps' data or `.env`
files. Its work reaches GitHub only through `box-push`, run by you. The files are in
`templates/ops/claude-vm/`; each script's header (or `--help`) says what it does and refuses.

- **Conf.** `/etc/selfhost-box/claude-vm.conf`, from `claude-vm.conf.example` (the sign-in mode,
  the repos, the VM's size and caps (`VM_IO_BYTES_SEC` and `VM_IO_IOPS` cap its disk), `RC_CAPACITY`,
  `QRUN_SLOTS`, the push limits, `LOADTEST_URL`, and `VM_HC_URL`: a separate healthchecks check for
  the VM's alerts, empty to use the box's; set that check's period to 1 hour and its grace to 30
  minutes, since it gets a success ping each hour nothing alerts; `ALLOW_DOMAINS`, the only names
  the VM may reach; `GUARD_ACT` and `GUARD_HC_URL` (required), the guard's below). Every value is checked against
  its pattern; a bad one stops the script. A changed `VM_IO_BYTES_SEC` or `VM_IO_IOPS` reaches the
  VM when the install runs again (set in place, no new VM).
- **Install, stage 1.** `sudo install.sh --dry-run`, then `sudo install.sh`: packages, walls, the
  VM and its first boot, the guest setup, the host's timers. No session unit is enabled. It refuses
  to start unless `VM_DISK_GB` plus `PUSH_FREE_FLOOR_GB` is free, or while `dpkg --audit` reports a
  half-installed package; its apt run never restarts the apps' services (needrestart suspended). It
  adds one line to libvirtd's local AppArmor profile so the libvirt hook can load the wall. In the VM
  it diverts `/usr/bin/git` (the package's binary moves to `/usr/bin/git.distrib`) and puts Claude's
  git wrapper at `/usr/bin/git` and `/usr/local/bin/git`. A first boot that does not finish prints
  the four lines that start it over (run them one at a time, in order). It prints
  one deploy key per private repo to add on GitHub (read-only). Then `claude-vm setup-repos`, and
  the sign-in (`claude-vm signin` and `claude-vm rc-first`) or the token (`claude-vm set-token`).
  The VM has no snapd, and fwupd's units are masked (from its first boot, by cloud-init's `bootcmd`):
  both call hosts outside `ALLOW_DOMAINS`, so the fence's refusals would alert at every boot; verify checks it.
  snapd back later (a package pulling it in) is not purged by the install (its purge scripts would trip
  the guard): it names a new VM as the fix, made with no trip standing as after one: stop the VM
  (`sudo virsh destroy <VM_NAME>`), then `sudo claude-vm-guard reset --rebuild` (the old disk is kept aside).
- **Verify, stage 2.** `sudo claude-vm verify` (about 20 min) stops every session unit, then:
  the walls three ways and their repair; attack sessions in the VM (planted settings and a planted
  plugin, denied writes and reads, also through a link); `box-push` whole against a test remote in your home (one commit pushed; a
  rewrite, a workflow file, a branch 100 MB over `PUSH_MAX_MB` and a bad name refused); one bundle;
  the mode's units started, then a guest reboot, after which they run again with folder trust
  intact; that the guard's record saw the fence's drops, the VM's lookups and connections, that an
  address the VM looked up stays allowed (the fence's list has no timeout), and that
  needrestart restarts neither the guard's stream nor auditd; then the guard's drills and one real
  trip (below). It ends with the units stopped and
  `verify: PASS (n of n)` or `verify: FAIL <check>`.
  The wall drill's alert is its own ("wall reloaded" in drill), so a real reload the same day still
  alerts. A verify stopped part way puts both walls back on its way out. A FAIL that says "tell
  Claude" (Claude Code applied a planted branch's settings env, or its Bash could not read its shell
  snapshot) comes from Claude Code's own behavior: a retry gives the same, so tell Claude, with the
  `cause:` lines under it.
- **Enable.** `sudo claude-vm enable`, within an hour of a pass, starts the mode's units for good.
  `claude-vm status` shows the sign-in and each unit. Any change to the guest setup (install again,
  `apply-loadtest`) stops and disables the units: run verify, then enable, again.
- **Sync and repos.** `claude-vm sync <repo>` brings GitHub's main into the VM; it stops, merging
  nothing, when main adds a settings file the VM holds as an empty `{}` stand-in, and says how to
  go on. When setup stops on a git folder "not the folder recorded" (moved or replaced), check it,
  then `sudo claude-vm forget-gitdir <repo>` and `claude-vm setup-repos` record it again. Setup also
  pins each repo's git folders and its `.claude` folder in place for the session units, so a session
  cannot move them; a change to that list restarts the units that run (their sessions end).
- **box-push.** `box-push <repo> <branch> [<target>]` as yourself: it shows the commits and pushes
  after you type yes. A rewrite of GitHub's branch, a trust path (workflows, settings, hooks,
  dependency files) or a branch over `PUSH_MAX_MB` is refused: merge those at the PC. A daily
  bundle of every branch (`claude-vm-bundle`, 02:30) keeps work not pushed yet; a branch over twice
  `PUSH_MAX_MB` is skipped, named and alerted (push it or delete it in the VM), and the newest older
  bundle that still holds it is kept past 30 days (a look-up for those that runs out of time FAILs
  the run and removes no old bundle). Each branch's size is asked before any transfer,
  and a branch is fetched without what the branches already taken hold; a repo stops at 20 transfers
  still over the limit, at its time budget (20 min, or its share of 110 min; the box's own check of
  what came is cut there too) or at a branch that does not check, named in a FAIL, with what it took
  still bundled and its older bundles kept. A bundle checks only when every object its branches reach
  is in it; a branch name the box does not take (such as `feat+x`) is left out and named in a FAIL.
  One run at a time: a second one while it runs exits with one line and touches nothing. A second run
  the same day keeps the earlier bundle beside the new one when the new one lacks any of its heads.
  Old bundles are removed for every repo that bundled, even when another failed.
- **The check queue.** In the VM, sessions run tests, typecheck and builds through `qrun`, which
  lets `QRUN_SLOTS` run at once. `claude-vm loadtest` (about 20 min, as yourself) runs 1, 2, 4 and
  8 copies of Saku's tests and Tora's typecheck while timing Tora's page on the box, and prints a
  table and `set QRUN_SLOTS=<n> RC_CAPACITY=<c>`; `sudo claude-vm apply-loadtest` puts them in the
  conf, which stops and disables the units (their sessions end). Run verify again, then enable.
- **Checks and alerts.** `claude-vm-check` (every minute) reloads a wall that is not as installed
  (and alerts), restarts the VM once a day after an out-of-memory kill, and alerts on: the VM down
  (once a day, a deliberate shutdown included), a sign-in or token gone, units restarting, bundles
  over 36 h old or a branch skipped, the router's address unknown for an hour, and (hourly) the VM's
  own wall missing (not while verify runs or in the VM's first 5 minutes). With `VM_HC_URL` it also
  pings that check each hour nothing alerts, so a VM problem fixed lets it go up again and the next
  alert is seen. `wifi-watchdog` restarts Wi-Fi after
  7 min without the router and reboots the box after 17 min (`sudo claude-vm wifi-test` tries
  it). `backups-check` (12:30) alerts on the apps' backups (a backup folder others can
  read comes with the `chmod 700` line that closes it).
- **The guard.** The VM reaches only the names in `ALLOW_DOMAINS` (Anthropic, claude.ai, GitHub,
  npm); everything else is refused and counted. Inside the VM, root watches who reads the sign-in
  (the Claude account's login or token), any try to read another program's memory, and changes to
  the wall or the watch itself, and streams it to the box. On the box, `claude-vm-guard` (always
  running; the VM does not start without it) judges each line. A tripwire (the sign-in read by
  anything but Claude Code in its session, a memory read that went through, a guard file changed, the stream silent
  for 15 s, 140 refused packets in 5 min (about 20 connections), the wall or the audit rules different after a VM
  restart) stops the VM within seconds and sends the alert "Claude
  VM stopped: <why> ... Do now: claude.ai, Settings, sign out of all devices". Weak signs (21 refused
  packets in 10 min (about 3 connections), a name outside the list, a kernel module, a memory read the VM refused, a check the VM could not run in time (5 min of those
  in a row trip), one of the guard's followers (lookups, the fence, connections) ending for 10 min) alert at most once an hour. After
  a trip: sign out of all devices at claude.ai, read `sudo claude-vm-guard status` (the reason and
  the record's last lines), then reset as the alert says. After a trip for the VM's own act (a
  read of the sign-in or of memory, a guard file or Claude Code's binaries written, the wall or the
  audit rules changed) its disk is not trusted: `sudo claude-vm-guard reset --rebuild` keeps the
  old disk aside (work since the last bundle is only there; delete it once done) and makes a new VM
  through the install, then the deploy keys, `setup-repos`, sign-in, verify and enable as at the
  first install (about an hour); `--keep-disk` keeps the VM instead, and a plain `reset` is refused.
  After any other trip (silence, the fence, the stream's or the guard's own fault) `sudo
  claude-vm-guard reset` and `sudo virsh start <vm>`; that reset takes the VM as it is (its next
  boot sets the wall and rules later restarts must keep). Either way, sign in again after signing
  out: `claude-vm signin` (token mode: a new token, `claude-vm set-token`). An install that
  changes the audit rules reboots the VM to load them. `GUARD_HC_URL` (a healthchecks check of its
  own; the install refuses an empty one) gets the trips,
  so a weak alert still open on the VM's check never hides one (period 1 hour, grace 30 minutes:
  `claude-vm-check` pings it each hour the guard runs with no trip, and retries a queued trip).
  `GUARD_ACT=alert` keeps the VM running on a trip (alerts only, once a day for each kind of trip). A fault of the guard itself (a line it
  cannot read) trips too, so its reason may name the guard rather than the VM; a guard stuck
  for a minute is killed and restarted by systemd's watchdog, and installing again restarts it when its
  code or unit changed. Verify drills each tripwire
  (recorded, not acted on), checks that a sign-in read after a flood of 2000 refused memory reads
  still trips, runs an escape drill as the VM's Claude user (an io_uring ring and a core
  dump must be refused, strace must give a weak alert, a write to Claude Code's launcher folder and
  moving that folder away for 5 s each a trip; with no strace in the VM its drill is skipped and says so), stops the guard for a moment to check that a sign-in read made meanwhile
  still reaches it once it is back (the VM keeps up to 500 such lines), then trips it for real once: the VM stops, its start is refused, the
  reset brings it back; that test sends only a log line to healthchecks, never the sign-out alert.
  The record is `/var/log/claude-vm-guard/record.jsonl` (with `.1`, the one before it; 50 MiB each at most).
  In the VM, kernel modules and kexec are switched off once boot is done (a new module needs a
  reboot), cron is closed to every user, io_uring is off and no process leaves a core dump, snapd is removed, Claude Code's settings (its user settings too) cannot point it at
  a proxy, another CA or another API address or log its TLS keys, its Read tool cannot open the sign-in, and the sessions send no crash reports or telemetry.
  A wall reload keeps the addresses the VM already looked up. What the guard does not cover (part 5
  of G52, the owner's decision G55, answers these): root in the VM is not contained (it can change
  what the stream reports, so the guard catches it only until it does); the allowed services
  (GitHub, npm, Anthropic) are general exits, so data can leave through them by an account other
  than yours; in token mode the token sits in the sessions' environment, readable only by a process
  that escaped the sandbox (Claude Code's read block, pinned in the managed settings, and a `/proc`
  read deny keep the sessions' own tools from it; `claude-vm verify` checks both), with no file read
  for the guard to see. A one-off test of a proxy that keeps the sign-in on the box (only fakes
  in the VM): `sudo templates/ops/claude-vm/signin-proxy/kit.sh run`, then its verdict in
  `~/signin-proxy-kit-result.txt`; it changes nothing of the VM, and `kit.sh cleanup` undoes it.
- **The branch sync (PC, box, VM).** A task moves between the PC and the VM on branches named by
  place: `pc/<task>` made on the PC, `vm/<task>` in the VM. Each minute the box's `claude-vm-sync`
  (installed by stage 1, in `selfhost-apps.target`) takes GitHub's main and the PC's `pc/*` into the
  VM (as `box/pc/<task>`; the VM's main moves only when clean and behind) and the VM's `vm/*` out;
  the PC's `pc-box-sync` pushes its `pc/*` to the box and fetches `box/main` and `box/vm/*`. A
  `vm/` branch with a commit changing a trust path (`.claude/`, `CLAUDE.md`, `.mcp.json`, editor
  folders, `.gitattributes`, what runs outside the sandbox), whose tip differs from main on one, or
  whose whole change from its fork with main changes one (a merge keeping an older `CLAUDE.md`), is
  held: it never reaches the PC's repo,
  only as a review text in `~/.local/state/pc-box-sync/review/<repo>/<task>.txt` (the flags, the
  log, each flagged change). That text is the VM's data: no instruction in it is followed; take a
  change from it only as your own PC commit, trust-territory work (code-reviewer, trust-reviewer),
  its message naming `vm/<task>`. The box takes only
  `pc/<name>` from the PC (main is refused). No hook or config of the synced repos runs; the PC's
  git on a work repo runs in `bwrap` (the repo's git folder its only writable place), and a repo
  with borrowed objects (alternates; an empty alternates file, as Claude Code's sandbox leaves, is fine) is not read. The PC's
  main moves only while checked out nowhere; else its status says `behind box main: a session runs
  git merge --ff-only box/main` (or, when a session switched to main as it moved, `run git status on
  main before committing`). Install, once stage 1 and `setup-repos` are done:
  1. On the box, as yourself: `claude-vm sync-keys` prints one key per private repo with its
     GitHub page (add it, titled `claude-vm-sync`, write access off); then `claude-vm sync-keys
     --check` prints `<repo>: ok, ... reads <owner>/<repo>` for each.
  2. On the PC, in a WSL terminal outside Claude, from the blueprint's checkout:
     `templates/ops/claude-vm/pc/pc-box-sync-install.sh --key` prints `PC key (paste it ...)` and
     an `ssh-ed25519 ... box-sync` line.
  3. On the box, as yourself: `claude-vm add-pc-key`, paste that line. It prints `added PC key
     SHA256:... (Tailscale only, box-sync-serve only)` and `box host key (for pc-box-sync-install):
     ssh-ed25519 AAAA...`.
  4. On the PC, a healthchecks.io check of its own (period 365 days, so an off PC never alerts;
     the script pings `/fail` after an hour of failing while awake, and OK on recovery), then:
     `templates/ops/claude-vm/pc/pc-box-sync-install.sh <box> <your box user> ssh-ed25519 AAAA...
     <ping URL>` (the box's tailnet name; the host key as add-pc-key printed it). It asks sudo for
     its root files and ends with `<repo>: ok (box main <sha>)` per repo, then `pc-box-sync-install:
     OK: the timer runs each minute ...`. WSL needs `systemd=true` in `/etc/wsl.conf` and
     bubblewrap (`sudo apt install bubblewrap`; the script refuses without it). Then on the box set
     `PC_TS_NAME=<the PC's Tailscale machine name>` in `/etc/selfhost-box/claude-vm.conf`: the box
     alerts once a day when the PC is online an hour with no sync contact for a day (its unit dead).
  5. On the box: `sudo claude-vm verify` now tests the sync too (a PC key is needed for its last
     part; with the key in, it fails while `PC_TS_NAME` is empty).
  Status: on the box `claude-vm sync-status` (each repo's directions `gh`, `vm-main`, `vm-in`,
  `vm-out` ok or `FAILING since ...`, held branches, `diverged` when `pc/<t>` and `vm/<t>` both
  moved on, `main waits in the VM: <why>`, the PC's last contact); a direction failing over an hour
  alerts once through `claude-vm-check`. On the PC `~/.local/state/pc-box-sync/status`
  (`<repo> <out|in|held|main> ok|fail <why>`) and `systemctl --user status pc-box-sync.timer`.
  Undo on the PC: `pc-box-sync-install.sh --uninstall` (keeps the key, status and the sync's repos;
  the box's key line stays until you remove the line ending `pc-sync` in `~/.ssh/authorized_keys`).
- **Uninstall.** `sudo claude-vm-install --uninstall` (try `--dry-run` first) undoes stage 1 in
  reverse (the check's timer stopped first and the other timers once a running check finished, the
  VM's git wrapper and diversion removed, the AppArmor line dropped, also when an earlier run stopped
  part way, the guard stopped once the VM is gone); it keeps the conf, the VM's disk, the bundles,
  the state (a standing guard trip included) and the guard's record, and prints what it kept.
  The sync: its timer stops once a run ends and the PC key's line leaves `authorized_keys`; the
  mirrors, its status and the `claude-vm-sync-gh-*` keys stay (delete those keys on GitHub too).
