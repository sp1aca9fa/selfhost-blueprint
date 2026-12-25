# The main PC (Windows + WSL)

The owner develops on a Windows PC inside WSL (Ubuntu), where Claude Code runs. The PC is not a
server: it is often off, so nothing the apps need every day runs here. It keeps the off-box backup
copies and the analysis copies, and is where Claude reads data from.

## Folders

| What | Where (WSL) |
|---|---|
| projects | `~/code/<<GROUP>>/<<APP>>` |
| this blueprint | `~/code/<<GROUP>>/selfhost-blueprint` (agents linked into `~/.claude`) |
| off-box backup copies | `~/backups/<<APP>>/` (one folder per app) |
| analysis copy | `~/.local/share/<<APP>>/analysis/<<APP>>.db` |
| copy logs | `~/.local/share/run-pushed/state/<<APP>>/<<APP>>/copy-backups.log` (run-pushed's area) |

A local development database and its backups (if any) stay in the app's normal data folder,
never in `~/backups/`, so the mirror never deletes or mixes them.

## The backup copy (`ops/copy-backups.sh`)

Each app ships the same script shape (template: `templates/ops/copy-backups.sh`):

```bash
ops/copy-backups.sh <<SERVER_ALIAS>> [folder]    # copy now (default folder ~/backups/<<APP>>)
```

On this PC it runs only through run-pushed, as the entry `copy-backups` of the project's
`ops/run-pushed.conf` ([sandbox.md](sandbox.md#commands-that-must-run-outside-the-sandbox)): the
Windows task and a session's call both run GitHub main's copy, never the checkout's.

- It counts the server's non-empty backups over ssh (BatchMode, no prompts) and mirrors them with
  rsync. Deletions mirror the server's pruning only when the server holds 3 or more backups; with
  fewer (a new or wiped disk) nothing is deleted here. A failed count stops the run without
  copying or deleting.
- It then unpacks the newest backup into the analysis copy: to a fresh `mktemp` part file, SQLite's
  integrity check (when `sqlite3` is installed), WAL and SHM files of the old copy removed, renamed
  into place, and given the backup's time (so a rewritten same-day backup refreshes it).
- `~/backups/<<APP>>` and the analysis folder are write-protected for every Claude session (user
  settings, `denyWrite` plus `Edit` and `Write` denies), so no session can plant a link where the
  copy writes; a linked log, state folder or analysis folder is refused as a second layer.
- The host must be a plain name (never an ssh option). It refuses to run when `CI` or `VERCEL` is set.

## Windows tasks without a window

A task that starts `wsl.exe` directly opens a console window each run; closing it kills the run
mid-copy. The blueprint's `tools/run-pushed-install.sh --task <<APP>>` (owner step O4,
[sandbox.md](sandbox.md#commands-that-must-run-outside-the-sandbox)) registers the task through a
hidden console, running the wrapper directly (`--exec`: no login shell, no profile):

```
C:\Windows\System32\conhost.exe --headless wsl.exe -d <distro> --exec ~/.local/share/run-pushed/run-pushed.sh <<APP>> copy-backups --main
```

(The registered action holds the absolute path.) O4 prints the previous action, reads the new one
back and stops on any difference.

Task settings: 10 minutes after logon and every 6 hours from 00:30, start when available (catches
up after sleep), only with a network, on battery too, 30-minute limit, a second start ignored
while one runs, run as the logged-on user with limited rights. Task names: `<<APP>>-backup-copy`.

Check a task: `powershell.exe -NoProfile -Command "Get-ScheduledTask -TaskName <<APP>>-backup-copy | Get-ScheduledTaskInfo"`.
Result 0 is success; 0xC000013A (3221225786) means the console was closed or WSL shut down.

## Reading data

Claude's read-only tools (MCP servers, queries) open the analysis copy read-only, never the live
database. Its freshness is its file time, which is the newest backup's (the copy log is in
run-pushed's area, which no session can read; `<wrapper> <<APP>> status` shows its last 20 lines). Sources
marked `noAi` are left out of anything Claude reads.

To-do items filed from Claude's VM (`todo-file`, `docs/claude-vm.md` section 5) for a project's list arrive on the PC as
`box/vm/todo-<key>` branches only after the owner approved each push; `actions-index.mjs build` on the
main checkout files them into the actions list once `vmIngest` is on in its `_config.json`.
Those for the global list are filed by the box on GitHub's main with no approval: a PC session merges `box/main` first
(`docs/claude-setup.md`, "The owner's files").

## Talking to the server

The owner runs server commands and pastes the output; long output can be saved under
`private/ops/server-output/<date>-<name>.txt` with a one-off `ssh <<SERVER_ALIAS>> '<command>' >
file`. Non-interactive ssh does not load nvm: put the app's Node link on the `PATH` in the
command.

For an owner step with long or failing output, the step starts the line with `run-log <name>` (the blueprint's
`templates/ops/run-log.sh`, linked once as `~/.local/bin/run-log`): the command runs in the terminal as usual
(passphrase and sudo prompts included) and its output is also saved as
`<blueprint>/run-logs/<name>-<YYYY-MM-DD-HHMMSS>.log` (git-ignored), colour codes removed. The owner then says
"check the logs" and a blueprint session reads the newest log of that name. Typed input the terminal does not
echo never reaches the log.
Sessions cannot change run-log.sh (W158: denied in the user settings; changes come as patches the owner
applies), and it refuses a `run-logs/` that is missing or a link, or a log name that already exists.

### Steps that repeat: one script, one log, both passwords at the start (the owner, 2026-12-20 and 12-21)

In every project, commands the owner runs more than once become one script, not a list of lines to paste:
- it writes one log in `run-logs/`, names each step before it starts, stops at the first failure and says which;
- both passwords are asked at the start, before anything is done, and nothing is asked later: the ssh key's passphrase by
  `ssh-unlock`, then the server's sudo password by `box-sudo.sh`, which checks it at once and gives it to every sudo of
  that run. Only `box-sudo.sh` may hold a password: in the script's memory, until the script ends or no longer needs it,
  never in a file, a log, the environment or a command's arguments. A script sources it and calls `box_start`, never
  copies it. The log starts only after both are typed and takes the script's output, not the terminal, so not `run-log`;
- it is safe to run again, and runs from a copy Claude's sessions cannot change (the blueprint's: the base clone).

The blueprint's, linked once into `~/.local/bin` from the base clone's `templates/ops/`:

| Command | Does |
|---|---|
| `ssh-unlock` | opens a shell where ssh, scp and `git push` stop asking for the passphrase, for 2 hours (`-t 30m`, at most `8h`); `exit`, closing the window or the time locks it again |
| `ssh-unlock <command...>` | the same for that one command |
| `vm-update <commit>` | push, base copy, copy to the box, install, verify, enable, Go on Claude's VM (`docs/claude-vm.md` section 3); stay until it says you can leave: a new repo's keys are added first |
| `box-run <name> '<commands>'` | for a step with no script of its own: the commands as root on the box in one log, both passwords at the start; not for a command that asks something itself |
| `vm-logs [hours]` | collects the VM's and the sign-in proxy's recent logs for Claude; changes nothing |

`ssh-unlock` starts an `ssh-agent` for that shell alone, with its socket in a private folder in `~/.ssh`. A
sandboxed session's shell commands see no `~/.ssh` and can open no unix socket, so they cannot use it (checked
2026-12-20); hooks and MCP servers run outside the sandbox, so start Claude Code in another terminal, never in the
unlocked one. The box's sudo password is a different one: the step scripts ask it themselves.
