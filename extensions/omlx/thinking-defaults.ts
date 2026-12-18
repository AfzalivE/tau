import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { lock } from "proper-lockfile";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
/** Default thinking level per oMLX model ID. */
export type ThinkingDefaults = Record<string, ThinkingLevel>;

type JsonObject = Record<string, unknown>;

export function getConfigPath(): string {
  return path.join(getAgentDir(), "omlx.json");
}

export async function loadThinkingDefaults(): Promise<ThinkingDefaults> {
  try {
    return parseThinkingDefaults(JSON.parse(await readFile(getConfigPath(), "utf8")) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[omlx] Failed to load config: ${message}`);
    }
    return Object.create(null) as ThinkingDefaults;
  }
}

/** Save one model's default under a cross-process lock, keeping unrelated configuration. */
export async function saveThinkingDefault(
  modelId: string,
  level: ThinkingLevel,
): Promise<ThinkingDefaults> {
  const configPath = await resolveConfigPath();
  let compromised: Error | undefined;
  const release = await lock(configPath, {
    realpath: false,
    retries: { retries: 10, factor: 1, minTimeout: 100, maxTimeout: 100 },
    // The library's default callback throws asynchronously and can terminate Pi.
    onCompromised: (error) => {
      compromised = error;
    },
  });
  let temporary: string | undefined;
  try {
    const raw = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return '{"thinking":{}}';
    });
    const current: unknown = JSON.parse(raw);
    if (!isObject(current) || (current.thinking !== undefined && !isObject(current.thinking))) {
      throw new Error("Configuration must be an object with a thinking object");
    }
    const next = { ...current, thinking: { ...current.thinking, [modelId]: level } };
    if (compromised) throw compromised;
    const candidate = `${configPath}.${randomUUID()}.tmp`;
    const file = await open(candidate, "wx", 0o600);
    temporary = candidate;
    try {
      await file.writeFile(`${JSON.stringify(next, null, 2)}\n`, "utf8");
    } finally {
      await file.close();
    }
    // This is a cooperative mtime lease, not fencing against arbitrary OS pauses or lock removal.
    if (compromised) throw compromised;
    await rename(temporary, configPath);
    temporary = undefined;
    return parseThinkingDefaults(next);
  } finally {
    try {
      if (temporary) await unlink(temporary);
    } finally {
      await release().catch((error: unknown) => {
        throw compromised ?? error;
      });
    }
  }
}

function parseThinkingDefaults(value: unknown): ThinkingDefaults {
  const defaults = Object.create(null) as ThinkingDefaults;
  if (!isObject(value) || !isObject(value.thinking)) return defaults;
  for (const [modelId, level] of Object.entries(value.thinking)) {
    if (modelId && isThinkingLevel(level)) defaults[modelId] = level;
  }
  return defaults;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return THINKING_LEVELS.includes(value as ThinkingLevel);
}

// Resolve the target before locking and renaming: aliases must share a lock, not lose their symlink.
async function resolveConfigPath(): Promise<string> {
  const configPath = getConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  try {
    return await realpath(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const entry = await lstat(configPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (entry) throw new Error("Cannot save through an unresolved configuration symlink");
    return path.join(await realpath(path.dirname(configPath)), path.basename(configPath));
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
