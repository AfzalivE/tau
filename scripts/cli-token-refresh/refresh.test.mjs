import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, beforeEach, afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const refreshScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "refresh.sh");
const supported = process.platform === "darwin";

let home;
let toolsDir;
let callsFile;

describe("cli-token-refresh", { skip: !supported && "macOS only" }, () => {
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "cli-token-refresh-"));
    toolsDir = path.join(home, "tools");
    callsFile = path.join(home, "calls.log");
    await mkdir(toolsDir);
    await mkdir(path.join(home, ".config", "comms-cli"), { recursive: true });
    await writeFakeTools();
    await writeConfig();
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("refreshes only tokens inside their refresh windows", async () => {
    await setExpiries({ pup: minutes(5), tdc: 30, sentry: days(10) });

    await refresh();

    assert.deepEqual(await calls(), [
      "pup auth status",
      "pup auth refresh",
      "pup auth status",
      "tdc auth status",
      "sentry auth status --json",
    ]);
    const expiries = await readExpiries();
    assert.ok(expiries.pup > now() + minutes(50), "pup token was extended");
    assert.ok(expiries.tdc > now() + minutes(50), "tdc token was extended");
    assert.equal(await readState("pup.next-check"), String(expiries.pup - minutes(10)));
  });

  it("waits for the next check before asking a tool for its status again", async () => {
    await setExpiries({ pup: minutes(30), tdc: days(1), sentry: days(10) });

    await refresh();
    await writeFile(callsFile, "");
    await refresh();

    assert.deepEqual(await calls(), []);
    const expiries = await readExpiries();
    assert.equal(await readState("pup.next-check"), String(expiries.pup - minutes(10)));
  });

  it("refreshes sentry when a few days remain and skips tools missing from the config", async () => {
    await writeConfig({ pup: undefined, tdc: undefined, node: undefined });
    await setExpiries({ pup: 0, tdc: 0, sentry: days(2) });

    await refresh();

    assert.deepEqual(await calls(), [
      "sentry auth status --json",
      "sentry auth refresh --force",
      "sentry auth status --json",
    ]);
  });
});

function refresh() {
  return run("/bin/bash", [refreshScript], {
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", FAKE_HOME: home },
  });
}

/** Writes stand-in CLIs that log their arguments and keep token expiry in plain files. */
async function writeFakeTools() {
  const header = `#!/bin/bash\nset -euo pipefail\necho "$(basename "$0") $*" >>"$FAKE_HOME/calls.log"\n`;
  const fresh = `$(( $(/bin/date +%s) + ${minutes(60)} ))`;
  const freshSentry = `$(( $(/bin/date +%s) + ${days(30)} ))`;
  await writeTool(
    "pup",
    `${header}if [[ "$*" == "auth refresh" ]]; then echo "${fresh}" >"$FAKE_HOME/pup.expiry"; exit 0; fi
/bin/date -u -r "$(<"$FAKE_HOME/pup.expiry")" '+{"expires_at":"%Y-%m-%dT%H:%M:%S+00:00"}'\n`,
  );
  await writeTool(
    "sentry",
    `${header}if [[ "$1 $2" == "auth refresh" ]]; then echo "${freshSentry}" >"$FAKE_HOME/sentry.expiry"; exit 0; fi
echo "{\\"token\\":{\\"expiresAt\\":$(<"$FAKE_HOME/sentry.expiry")000}}"\n`,
  );
  await writeTool(
    "tdc",
    `${header}expiry="$(/usr/bin/jq '.users[0].accessTokenExpiresAt / 1000' "$HOME/.config/comms-cli/config.json")"
if (( expiry - $(/bin/date +%s) <= 60 )); then
  echo "{\\"users\\":[{\\"accessTokenExpiresAt\\":${fresh}000}]}" >"$HOME/.config/comms-cli/config.json"
fi\n`,
  );
}

async function writeTool(name, source) {
  const file = path.join(toolsDir, name);
  await writeFile(file, source);
  await chmod(file, 0o755);
}

async function writeConfig(overrides = {}) {
  const config = {
    pup: path.join(toolsDir, "pup"),
    tdc: path.join(toolsDir, "tdc"),
    node: "/bin/bash",
    sentry: path.join(toolsDir, "sentry"),
    ...overrides,
  };
  const dir = path.join(home, "Library", "Application Support", "tau", "cli-token-refresh");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "config.json"), JSON.stringify(config));
}

async function setExpiries({ pup, tdc, sentry }) {
  await writeFile(path.join(home, "pup.expiry"), `${now() + pup}\n`);
  await writeFile(path.join(home, "sentry.expiry"), `${now() + sentry}\n`);
  await writeFile(
    path.join(home, ".config", "comms-cli", "config.json"),
    JSON.stringify({ users: [{ accessTokenExpiresAt: (now() + tdc) * 1000 }] }),
  );
}

async function readExpiries() {
  const tdcConfig = JSON.parse(
    await readFile(path.join(home, ".config", "comms-cli", "config.json"), "utf8"),
  );
  return {
    pup: Number(await readFile(path.join(home, "pup.expiry"), "utf8")),
    tdc: tdcConfig.users[0].accessTokenExpiresAt / 1000,
  };
}

async function readState(name) {
  const dir = path.join(home, "Library", "Application Support", "tau", "cli-token-refresh");
  return (await readFile(path.join(dir, "state", name), "utf8")).trim();
}

async function calls() {
  const content = await readFile(callsFile, "utf8").catch(() => "");
  return content.split("\n").filter(Boolean);
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function minutes(count) {
  return count * 60;
}

function days(count) {
  return count * 24 * 60 * 60;
}
