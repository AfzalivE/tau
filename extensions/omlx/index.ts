import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import {
  BorderedLoader,
  ExtensionSelectorComponent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { normalizeOmlxServerUrl, OmlxClient, type OmlxModelStatus } from "./client.js";
import { createOmlxProvider, OMLX_BASE_URL_ENV, OMLX_PROVIDER_ID } from "./provider.js";
import {
  getConfigPath,
  loadThinkingDefaults,
  saveThinkingDefault,
  type ThinkingDefaults,
  type ThinkingLevel,
} from "./thinking-defaults.js";

const REFRESH_TIMEOUT_MS = 15_000;

type ModelAction = "use" | "load" | "unload";

export default function omlxExtension(pi: ExtensionAPI): void {
  let defaults: ThinkingDefaults = Object.create(null) as ThinkingDefaults;
  const pending = new Set<Promise<unknown>>();

  pi.registerProvider(createOmlxProvider());

  pi.on("session_start", async (_event, ctx) => {
    defaults = await loadThinkingDefaults();
    // A resumed conversation keeps its recorded level; only an empty session takes the default.
    const started = ctx.sessionManager.getBranch().some((entry) => entry.type === "message");
    if (!started && ctx.model) applyThinkingDefault(ctx.model);
  });

  pi.on("model_select", (event) => {
    applyThinkingDefault(event.model);
  });

  pi.on("session_shutdown", async () => {
    await Promise.allSettled(pending);
  });

  pi.registerCommand("omlx", {
    description: "Select, load, or unload oMLX models",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/omlx requires an interactive session", "warning");
        return;
      }
      const operation = browseModels(ctx);
      pending.add(operation);
      try {
        await operation;
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
      } finally {
        pending.delete(operation);
      }
    },
  });

  function applyThinkingDefault(model: Model<Api>): void {
    if (model.provider !== OMLX_PROVIDER_ID) return;
    const level = defaults[model.id];
    if (level && getSupportedThinkingLevels(model).includes(level)) pi.setThinkingLevel(level);
  }

  async function browseModels(ctx: ExtensionCommandContext): Promise<void> {
    const client = await configuredClient(ctx);
    if (!client) return;

    while (true) {
      const statuses = await refreshCatalog(ctx, client);
      const models = ctx.modelRegistry
        .getAll()
        .filter((model) => model.provider === OMLX_PROVIDER_ID);
      if (models.length === 0) {
        ctx.ui.notify(`oMLX at ${client.serverUrl} lists no chat models`, "warning");
        return;
      }

      const labels = models.map((model) => modelLabel(ctx, model, statuses?.get(model.id)));
      const choice = await choose(ctx, `oMLX models · ${client.serverUrl}`, labels);
      if (choice === undefined) return;
      const model = models[labels.indexOf(choice)];

      const action = await chooseAction(ctx, model, statuses?.get(model.id));
      if (action === "use") {
        await useModel(ctx, model);
        return;
      }
      if (action === "load") await loadModel(ctx, client, model);
      if (action === "unload") await unloadModel(ctx, client, model);
    }
  }

  async function useModel(ctx: ExtensionCommandContext, model: Model<Api>): Promise<void> {
    if (!(await pi.setModel(model))) {
      ctx.ui.notify(`No oMLX credentials. Run /login ${OMLX_PROVIDER_ID}`, "error");
      return;
    }
    const levels = getSupportedThinkingLevels(model);
    if (!model.reasoning || levels.length < 2) {
      ctx.ui.notify(`Using ${model.id}`, "info");
      return;
    }

    const current = pi.getThinkingLevel();
    const saved = defaults[model.id];
    const labels = levels.map((level) =>
      [level, level === saved && "(default)", level === current && "(current)"]
        .filter(Boolean)
        .join(" "),
    );
    const choice = await choose(ctx, `Default thinking level for ${model.id}`, labels);
    if (choice === undefined) {
      ctx.ui.notify(`Using ${model.id} with thinking ${current}`, "info");
      return;
    }
    const level = levels[labels.indexOf(choice)] as ThinkingLevel;
    pi.setThinkingLevel(level);
    try {
      defaults = await saveThinkingDefault(model.id, level);
    } catch (error) {
      ctx.ui.notify(`Failed to save ${getConfigPath()}: ${errorMessage(error)}`, "error");
      return;
    }
    ctx.ui.notify(`Using ${model.id} with thinking ${level} (saved as default)`, "info");
  }

  async function loadModel(
    ctx: ExtensionCommandContext,
    client: OmlxClient,
    model: Model<Api>,
  ): Promise<void> {
    const loaded = await withLoader(ctx, `Loading ${model.id}…`, (signal) =>
      client.load(model.id, signal),
    );
    ctx.ui.notify(
      loaded ? `Loaded ${model.id}` : `Stopped waiting. oMLX may still load ${model.id}.`,
      loaded ? "info" : "warning",
    );
  }

  async function unloadModel(
    ctx: ExtensionCommandContext,
    client: OmlxClient,
    model: Model<Api>,
  ): Promise<void> {
    const answer = await choose(
      ctx,
      `Unload model?\n${model.id}\nActive requests to this model are aborted.`,
      ["Yes", "No"],
    );
    if (answer !== "Yes") return;
    await client.unload(model.id, AbortSignal.timeout(REFRESH_TIMEOUT_MS));
    ctx.ui.notify(`Unloaded ${model.id}`, "info");
  }

  function modelLabel(
    ctx: ExtensionContext,
    model: Model<Api>,
    status: OmlxModelStatus | undefined,
  ): string {
    const details = [
      status?.is_loading ? "loading" : status?.loaded ? "loaded" : undefined,
      `${Math.round(model.contextWindow / 1024)}K ctx`,
      model.reasoning && defaults[model.id] ? `thinking ${defaults[model.id]}` : undefined,
      ctx.model?.provider === OMLX_PROVIDER_ID && ctx.model.id === model.id ? "current" : undefined,
    ].filter(Boolean);
    return `${model.id} · ${details.join(" · ")}`;
  }
}

async function configuredClient(ctx: ExtensionContext): Promise<OmlxClient | undefined> {
  const result = await ctx.modelRegistry.getProviderAuth(OMLX_PROVIDER_ID);
  const serverUrl = result?.env?.[OMLX_BASE_URL_ENV];
  if (!result || typeof serverUrl !== "string") {
    ctx.ui.notify(`Configure oMLX with /login ${OMLX_PROVIDER_ID}`, "warning");
    return undefined;
  }
  return new OmlxClient(normalizeOmlxServerUrl(serverUrl), result.auth.apiKey);
}

/** Refresh Pi's oMLX catalog and return load states, or undefined when this key cannot read them. */
async function refreshCatalog(
  ctx: ExtensionContext,
  client: OmlxClient,
): Promise<Map<string, OmlxModelStatus> | undefined> {
  const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  const [result, statuses] = await Promise.all([
    // /omlx contacts the configured server on request, so refresh even when Pi is offline.
    ctx.modelRegistry.refresh({ providers: [OMLX_PROVIDER_ID], allowNetwork: true, signal }),
    client.modelStatus(signal),
  ]);
  if (result.aborted) throw new Error("oMLX model refresh timed out");
  const error = result.errors.get(OMLX_PROVIDER_ID);
  if (error) throw error;
  return statuses && new Map(statuses.map((status) => [status.id, status]));
}

async function chooseAction(
  ctx: ExtensionContext,
  model: Model<Api>,
  status: OmlxModelStatus | undefined,
): Promise<ModelAction | undefined> {
  const actions: [string, ModelAction][] = [["Use", "use"]];
  if (status?.loaded) actions.push(["Unload", "unload"]);
  else if (status && !status.is_loading) actions.push(["Load", "load"]);
  if (actions.length === 1) return "use";
  const choice = await choose(
    ctx,
    model.id,
    actions.map(([label]) => label),
  );
  return actions.find(([label]) => label === choice)?.[1];
}

/**
 * Pick an option the way `/model` does. `ctx.ui.select()` always reports Pi as blocked on the user
 * (OSC 7501), which terminals show as needing attention; this picker was opened by the user.
 */
async function choose(
  ctx: ExtensionContext,
  title: string,
  options: string[],
): Promise<string | undefined> {
  if (ctx.mode !== "tui") return ctx.ui.select(title, options);
  return ctx.ui.custom<string | undefined>(
    (tui, _theme, _keybindings, done) =>
      new ExtensionSelectorComponent(title, options, done, () => done(undefined), { tui }),
  );
}

/** Run blocking server work behind a cancellable loader. Resolves false when the user stops waiting. */
async function withLoader(
  ctx: ExtensionCommandContext,
  message: string,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  if (ctx.mode !== "tui") {
    await run(new AbortController().signal);
    return true;
  }
  let failure: unknown;
  const finished = await ctx.ui.custom<boolean>((tui, theme, _keybindings, done) => {
    const loader = new BorderedLoader(tui, theme, message);
    loader.onAbort = () => done(false);
    run(loader.signal).then(
      () => {
        if (!loader.signal.aborted) done(true);
      },
      (error: unknown) => {
        if (loader.signal.aborted) return;
        failure = error;
        done(false);
      },
    );
    return loader;
  });
  if (failure) throw failure;
  return finished;
}

function errorMessage(error: unknown): string {
  if (
    error instanceof Error &&
    /fetch failed|ECONNREFUSED/i.test(`${error.message} ${error.cause}`)
  ) {
    return "Could not connect to the oMLX server.";
  }
  return error instanceof Error ? error.message : String(error);
}
