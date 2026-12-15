---
name: orchestration
description: >-
  Start, hand off to, or supervise other agents in the current host (Herdr app,
  Herdr TUI, Orca, or Rex). Use when the user says "start a worker", "spawn an
  agent", "hand off", "give this to another agent", or asks to supervise
  workers, wait for their results, or coordinate a task DAG.
---

# Orchestration

A **worker** is a separate, watchable agent session that the host runs. The host decides every command, so detect it before anything else and stay in that host for the whole task. Launch Pi workers by default; use another agent only when the user names it.

## 1. Detect the host

Run the bundled script from this skill's folder:

```sh
scripts/detect-host
```

| Output (exit 0) | Host              | Marker                             |
| --------------- | ----------------- | ---------------------------------- |
| `herdr-app`     | Herdr desktop app | `HC_TERMINAL_ID` is set            |
| `herdr`         | Herdr TUI         | `HERDR_ENV=1`                      |
| `orca`          | Orca              | `ORCA_TERMINAL_HANDLE` is nonempty |
| `rex`           | Rex               | `rex` is on `PATH`                 |

- `ORCA_PI_STATUS_OWNED` and `TERM_PROGRAM` occur outside their hosts. They identify no host.
- Exit 1 (`unknown`, no marker) or exit 2 (several hosts, one per line): stop. Show the output to the user and ask which host to use. Run no host command until the user answers.
- A user who names a host ("in Herdr", "in Orca") confirms the host only when the detected host agrees. If they disagree, tell the user and ask.

The detection is complete when exactly one host is known.

## 2. Decide the relation

- **Handoff**: the worker owns the task and reports to the user. You do not wait for it. Use for "hand off", "give this to another agent", or "start a worker" with no request to follow it.
- **Supervised worker**: you wait for its result, steer it, or coordinate several workers. Use when the user asks you to supervise, monitor, collect results, or run a DAG.

Every task you send states its scope and its reply route: the user's terminal for a handoff, your address for a supervised worker.

## 3. Follow the host steps

Load the host guide before the first host command, and follow it over the short steps below. The guides come from the installed binaries, so they match the version that runs your commands.

### herdr-app

Guides: `hc --skill` (start, message, wait on agents) and `herdr-app --skill` (what the user sees: spaces, tabs, panes).

- Find the target: `herdr-app ls` and `hc ls --table`.
- Supervised worker: `hc run --bg --name <name> --cwd <repo> pi "<task> Report with hc send $HC_TERMINAL_ID when done or stuck."` Check `first_message.sent` in the result. Wait with `hc wait --children all` (one wait per tool call).
- Handoff in a visible tab: `herdr-app do tab.new --space <space-id> --name <name> --folder <repo> --argv '["pi"]' --task "<task>" --focus false`. With no matching space, use `space.new` without `--space`.
- Handoff in the background: add `--outlive-parent` to `hc run --bg`.
- Sandbox: `hc` needs an outbound connection to `~/.local/state/herdr-core/default/default.sock`. A denied connection shows as `cannot open core start lock`. `herdr-app` needs `~/.config/herdr-app/herdr-app.sock`.

### herdr

Guide: `herdr --skill`.

- Inspect: `herdr workspace list`, `herdr agent list`.
- Start: `herdr pane split --current --direction right --cwd <repo> --no-focus`, then `herdr agent start <name> --kind pi --pane <pane-id>`, then `herdr agent prompt <name> "<task>" --wait`.
- Supervise: `herdr agent read <name>` and `herdr agent wait <name>`.

### orca

Guides: `ORCA skills get orca-cli` for handoffs, terminals, and worktrees; `ORCA skills get orchestration` for supervised workers. Launch Pi workers with `--agent pi`.

Resolve the CLI once and reuse it:

- `ORCA_CLI_COMMAND`, if set (Orca exports it for managed WSL sessions).
- Else `orca-dev` in a dev checkout whose session exposes `ORCA_DEV_REPO_ROOT`.
- Else `orca-ide` on Linux outside an Orca-managed terminal. There, bare `orca` is usually the GNOME Orca screen reader (`/usr/bin/orca`) and starts speech.
- Else `orca`.

`ORCA` below is the executable you resolved. Substitute it into each command; it is a placeholder, not a shell variable. If it cannot run, report its exact error and stop; another executable can target a different Orca build.

Supervised work covers threaded messages, blocking ask/reply, task dispatch, `worker_done`/escalation waits, task DAGs, decision gates, and coordinator loops. It needs real Orca runtime state, so use Orca commands for it and keep the `subagent` tool out of it.

1. At a gate the guide names (remote placement, uncertain release recovery, expanded DAG work), load only that reference: `ORCA skills get orchestration --reference references/<file>.md` (`--references` lists names). If `--reference` is rejected, run `ORCA skills get orchestration --full` and read the named reference.
2. Prefer `--json`. Use `ORCA --help` for commands the guide omits.
3. If Orca is not running, run `ORCA open --json` and retry. If `skills get` is unknown, tell the user that updating Orca restores the guide; use only `--help` for discovery until then.

### rex

Guide: the `rex` skill, which runs `rex __internal skill`. If that command fails, start with `rex whoami --json`, then `rex --help` and `rex <command> --help`.
