# Scripts

## Standalone sandbox command runner

From the checkout root, run a command through Pi's sandbox-aware Bash tool without a model call:

```bash
./bin/sandbox-run --config ~/.pi/agent/sandbox.json --cwd /path/to/project -- maestro --version
./bin/sandbox-run --config /path/to/policy.json --timeout 30 -c 'npm test | tee test.log'
```

This repo-only command uses the installed Pi SDK and this checkout's sandbox extension. Run `npm install` in the Tau checkout first. It loads no other extensions, skills, prompts, model configuration, or stored credentials. It keeps the Pi session in memory and writes the normal sandbox audit log. The log path is printed to stderr.

- `--config` replaces global and project sandbox files. The file path is resolved from the launch directory; relative paths inside the policy use `--cwd`.
- Without `--config`, the extension uses its defaults, the global `sandbox.json`, and a trusted project's `.pi/sandbox.json`. Saved Pi project trust applies. `--trust-project` grants trust only for this run.
- Tau's JVM proxy adapter, SSH wrapper, Git metadata grants, command checks, and violation handling stay active. Each run starts with fresh session permissions.
- Approval prompts are disabled. Disabled configurations, invalid configuration files, and matching command exclusions are refused. The runner sets the extension's `--sandbox-required` flag to prevent unsandboxed Bash execution.
- Output uses Pi's combined stdout/stderr and is printed when the command finishes. Pi's normal truncation and full-output-file handling apply. Command stdin is not connected.
- The runner returns the child exit status reported by Pi, `124` for timeout, `130`/`143` for interruption, `126` for a command-blocklist match, `1` for other failures, and `2` for invalid runner arguments.

Run it from a normal terminal. An outer sandbox still applies and can prevent a second sandbox from starting on macOS. This is a real execution: allowed writes persist, and shared services or daemons can retain state between runs.

Verify the runner from the checkout root with:

```bash
node --test scripts/sandbox-run.test.mjs
```

Native enforcement tests require a normal macOS/Linux terminal. They are skipped inside an existing sandbox.

## CLI token refresh LaunchAgent

`pup`, `tdc`, and `sentry` cannot refresh their OAuth tokens reliably inside the Pi sandbox. The `dev.tau.cli-token-refresh` LaunchAgent refreshes them outside the sandbox. Tokens stay in each tool's normal storage, such as the macOS Keychain.

Install it from a normal terminal, outside the sandbox, from the checkout root:

```bash
./scripts/cli-token-refresh/install.sh
```

The installer copies `refresh.sh` to `~/Library/Application Support/tau/cli-token-refresh/Tau` and writes `~/Library/LaunchAgents/dev.tau.cli-token-refresh.plist`. macOS shows the background item as “Tau” because it uses the program's file name. The sandbox cannot write either path. Run the installer again after you change `refresh.sh`. Remove the agent with `--uninstall`.

Tool paths are in `~/Library/Application Support/tau/cli-token-refresh/config.json`. The installer creates this file from the tools on your `PATH` and keeps an existing file. Remove a key to skip that tool. `tdc` runs through the configured `node`:

```json
{
  "pup": "/opt/homebrew/bin/pup",
  "tdc": "/Users/me/.local/share/mise/installs/node/lts/bin/tdc",
  "node": "/Users/me/.local/share/mise/installs/node/lts/bin/node",
  "sentry": "/opt/homebrew/bin/sentry"
}
```

The agent runs every 60 seconds with a fixed environment (`HOME`, `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, `LANG`):

- `pup`: reads `expires_at` from `pup auth status` and runs `pup auth refresh` when 10 minutes or less remain.
- `tdc`: reads `users[].accessTokenExpiresAt` from `~/.config/comms-cli/config.json` and runs `tdc auth status` when 60 seconds or less remain. `tdc` refreshes only in that window.
- `sentry`: reads `token.expiresAt` from `sentry auth status --json` and runs `sentry auth refresh --force` when 3 days or less remain.

After each check, the agent waits until the refresh window or at most one hour before it asks the tool again. It checks that each refresh extended the token. Each command times out after 120 seconds.

The agent logs refreshes and failures to `~/Library/Logs/tau/cli-token-refresh.log`. It shows a macOS notification on the first failure for a tool and again only after that tool recovers. To see the current expiry times without refreshing, run:

```bash
"$HOME/Library/Application Support/tau/cli-token-refresh/Tau" --dry-run
```

Verify the refresh logic with fake tools from the checkout root:

```bash
node --test scripts/cli-token-refresh/refresh.test.mjs
```
