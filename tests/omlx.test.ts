import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
  type Api,
  type Credential,
  type Model,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  getAgentDir,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import omlx from "../extensions/omlx/index.js";
import {
  captureTerminal,
  openInteractive,
  rejectInteractiveExternalWork,
} from "./helpers/interactive.js";
import { createPiResources, isolatePiHome, uiBoundary } from "./helpers/pi.js";

const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { ProcessTerminal }: typeof import("@earendil-works/pi-tui") = await import(
  requireFromPi.resolve("@earendil-works/pi-tui")
);

const REMOTE = "http://studio.omlx.test:8000";
const LOCAL = "http://127.0.0.1:8000";

describe("omlx", { concurrency: false }, () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>>;
  let server: ReturnType<typeof fakeOmlx>;
  let session: AgentSession | undefined;
  let failures: unknown[];
  let notifications: { message: string; type: string | undefined }[];
  let answers: ((title: string, options: string[]) => string | boolean | undefined)[];

  beforeEach(async () => {
    home = await isolatePiHome();
    await mkdir(getAgentDir(), { recursive: true });
    failures = [];
    notifications = [];
    answers = [];
    server = fakeOmlx(failures);
    mock.method(globalThis, "fetch", server.fetch);
  });

  afterEach(async () => {
    try {
      await session?.abort();
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.deepEqual(answers, [], "every scripted dialog answer must be used");
      assert.deepEqual(failures, [], "unexpected work and extension errors must surface");
    } finally {
      session?.dispose();
      session = undefined;
      mock.restoreAll();
      await home.dispose();
    }
  });

  test("logs in to a remote server, lists only chat models and sends oMLX's thinking controls", async () => {
    const credentials = new InMemoryCredentialStore();
    const app = await open(credentials);
    const prompts: string[] = [];
    await app.modelRuntime.login("omlx", "api_key", {
      notify() {},
      prompt: async ({ message }) => {
        prompts.push(message);
        return message === "oMLX server URL" ? ` ${REMOTE}/v1/ ` : " sesame ";
      },
    });
    assert.deepEqual(prompts, ["oMLX server URL", "API key (optional)"]);
    assert.deepEqual(await credentials.read("omlx"), {
      type: "api_key",
      key: "sesame",
      env: { OMLX_BASE_URL: REMOTE },
    });

    await refresh(app);
    const octo = find(app, "octo-reasoner");
    const squid = find(app, "squid-switch");
    assert.deepEqual(
      app.modelRuntime.getModels("omlx").map((model) => model.id),
      ["octo-reasoner", "squid-switch", "nautilus-plain"],
      "embedding and other non-chat models stay out of the catalog",
    );
    assert.deepEqual(
      [octo.baseUrl, octo.input, octo.contextWindow, octo.maxTokens],
      [`${REMOTE}/v1`, ["text", "image"], 65536, 8192],
    );
    assert.deepEqual(getSupportedThinkingLevels(octo), ["off", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(getSupportedThinkingLevels(squid), ["off", "medium"]);
    assert.equal(find(app, "nautilus-plain").reasoning, false);

    for (const [model, level, expected] of [
      [octo, "xhigh", { reasoning_effort: "xhigh" }],
      [octo, "off", { reasoning_effort: "off" }],
      [
        squid,
        "medium",
        { chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } },
      ],
      [squid, "off", { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } }],
    ] as const) {
      await app.setModel(model);
      app.setThinkingLevel(level);
      const payload = await request(app);
      assert.equal(payload.model, model.id);
      assert.equal(payload.max_tokens, model.maxTokens);
      for (const field of ["reasoning_effort", "chat_template_kwargs", "enable_thinking"]) {
        assert.deepEqual(payload[field], expected[field as keyof typeof expected], field);
      }
    }
    assert.deepEqual(
      new Set(server.requests.map((entry) => entry.authorization)),
      new Set(["Bearer sesame"]),
    );
  });

  test("/omlx saves per-model thinking defaults and loads and unloads models", async () => {
    const configPath = path.join(getAgentDir(), "omlx.json");
    await writeFile(configPath, JSON.stringify({ theme: "abyss", thinking: { kraken: "max" } }));
    const app = await open(await remoteCredential());
    await refresh(app);
    const octo = find(app, "octo-reasoner");
    const squid = find(app, "squid-switch");

    answers.push(
      pick("oMLX models", "octo-reasoner · loaded · 64K ctx"),
      pick("octo-reasoner", "Use"),
      pick("Default thinking level for octo-reasoner", "high"),
    );
    await command(app, "/omlx");
    assert.equal(app.model?.id, octo.id);
    assert.equal(app.thinkingLevel, "high");
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      theme: "abyss",
      thinking: { kraken: "max", "octo-reasoner": "high" },
    });

    await app.setModel(squid);
    app.setThinkingLevel("off");
    await app.setModel(octo);
    assert.equal(app.thinkingLevel, "high", "selecting the model again restores its default");

    answers.push(
      pick("oMLX models", "squid-switch · 32K ctx"),
      pick("squid-switch", "Load"),
      pick("oMLX models", "squid-switch · loaded · 32K ctx"),
      pick("squid-switch", "Unload"),
      pick("Unload model?\nsquid-switch", "Yes"),
      pick("oMLX models"),
    );
    await command(app, "/omlx");
    assert.deepEqual(server.lifecycle, ["load squid-switch", "unload squid-switch"]);
    assert.equal(app.model?.id, octo.id, "load and unload keep the current model");
  });

  test("stays unavailable until configured and works without status access", async () => {
    const credentials = new InMemoryCredentialStore();
    let app = await open(credentials);
    await refresh(app);
    assert.deepEqual(app.modelRuntime.getModels("omlx"), []);
    await command(app, "/omlx");
    assert.deepEqual(notifications.at(-1), {
      message: "Configure oMLX with /login omlx",
      type: "warning",
    });
    assert.deepEqual(server.requests, []);

    // A key saved before the server URL was configurable means the local default server.
    await credentials.modify("omlx", async () => ({ type: "api_key", key: "sub-key" }));
    server.statusAllowed = false;
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    app = await open(credentials);
    await refresh(app);
    const octo = find(app, "octo-reasoner");
    assert.deepEqual(
      [octo.baseUrl, octo.reasoning, octo.contextWindow],
      [`${LOCAL}/v1`, false, 65536],
    );

    answers.push(pick("oMLX models", "octo-reasoner · 64K ctx"));
    await command(app, "/omlx");
    assert.equal(app.model?.id, octo.id, "without status, the model is used directly");
    assert.deepEqual(server.lifecycle, []);
  });

  test("/omlx pickers do not report Pi as blocked on the user, like /model", async () => {
    const terminal = captureTerminal(120, 30);
    const statuses: { state: string }[] = [];
    mock.method(ProcessTerminal.prototype, "setProgramStatus", (status: { state: string }) => {
      statuses.push(status);
    });
    rejectInteractiveExternalWork(failures);
    mock.method(globalThis, "fetch", server.fetch);
    const cwd = path.join(getAgentDir(), "work");
    await mkdir(cwd, { recursive: true });
    const resources = await createPiResources(cwd, getAgentDir(), [omlx], await remoteCredential());
    const app = await openInteractive(resources, failures);
    try {
      const command = app.session.prompt("/omlx", { source: "interactive" });
      await terminal.waitForText("oMLX models");
      terminal.send("\r");
      await terminal.waitForText("Unload");
      terminal.send("\r");
      await terminal.waitForText("Default thinking level for octo-reasoner");
      terminal.send("\x1b");
      await command;
      assert.equal(app.session.model?.id, "octo-reasoner");
      assert.ok(statuses.length > 0, "program status reports must be observed");
      assert.deepEqual(
        statuses.filter((status) => status.state === "blocked"),
        [],
      );
    } finally {
      await app.dispose();
    }
  });

  /** Real Pi session, runtime, and command dispatch; only dialogs and oMLX HTTP are scripted. */
  async function open(credentials: InMemoryCredentialStore) {
    const cwd = path.join(getAgentDir(), "work");
    await mkdir(cwd, { recursive: true });
    const resources = await createPiResources(cwd, getAgentDir(), [omlx], credentials);
    ({ session } = await createAgentSession({ ...resources, tools: [] }));
    const dialog = (title: string, options: string[] = []) => {
      const answer = answers.shift();
      if (!answer) {
        const error = new Error(`Unexpected dialog: ${title}`);
        failures.push(error);
        throw error;
      }
      return answer(title, options);
    };
    await session.bindExtensions({
      // RPC mode runs load without the TUI loader component.
      mode: "rpc",
      onError: (error) => failures.push(error),
      uiContext: uiBoundary(
        {
          select: async (title, options) => dialog(title, options) as string | undefined,
          notify: (message, type) => {
            notifications.push({ message, type });
            if (type === "error") failures.push(new Error(message));
          },
        },
        failures,
      ),
    });
    return session;
  }

  async function command(app: AgentSession, text: string) {
    await app.prompt(text, { source: "interactive" });
    await app.waitForIdle();
  }

  async function request(app: AgentSession) {
    const count = server.completions.length;
    await app.prompt("Count the octopus arms. 🐙");
    await app.waitForIdle();
    assert.deepEqual(failures, []);
    assert.equal(server.completions.length, count + 1);
    assert.equal(app.getLastAssistantText(), "Eight. 🐙");
    return server.completions.at(-1)!;
  }
});

async function refresh(app: AgentSession) {
  const result = await app.modelRuntime.refresh({ providers: ["omlx"], allowNetwork: true });
  assert.deepEqual([...result.errors], []);
}

function find(app: AgentSession, id: string): Model<Api> {
  const model = app.modelRuntime.getModel("omlx", id);
  assert.ok(model, `missing ${id}`);
  return model;
}

async function remoteCredential() {
  const credentials = new InMemoryCredentialStore();
  const credential: Credential = { type: "api_key", key: "sesame", env: { OMLX_BASE_URL: REMOTE } };
  await credentials.modify("omlx", async () => credential);
  return credentials;
}

/** Answer a select dialog whose title starts with `title` by choosing `option`, or cancel it. */
function pick(title: string, option?: string) {
  return (actual: string, options: string[]) => {
    assert.ok(actual.startsWith(title), `expected dialog "${title}", got "${actual}"`);
    if (option === undefined) return undefined;
    assert.ok(options.includes(option), `"${option}" not in ${JSON.stringify(options)}`);
    return option;
  };
}

/**
 * Serve oMLX's model listing, status, load/unload, and streaming Chat Completions for the
 * configured local or remote host. Any other request is recorded as a failure.
 */
function fakeOmlx(failures: unknown[]) {
  const loaded = new Set(["octo-reasoner"]);
  const requests: { method: string; url: string; authorization: string | null }[] = [];
  const completions: Record<string, unknown>[] = [];
  const lifecycle: string[] = [];
  const state = {
    requests,
    completions,
    lifecycle,
    statusAllowed: true,
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      try {
        const request = new Request(input, init);
        const url = new URL(request.url);
        assert.ok([REMOTE, LOCAL].includes(url.origin), `unexpected host ${url.origin}`);
        requests.push({
          method: request.method,
          url: url.pathname,
          authorization: request.headers.get("authorization"),
        });
        const route = `${request.method} ${url.pathname}`;
        if (route === "GET /v1/models") {
          return Response.json({
            object: "list",
            data: [
              { id: "octo-reasoner", model_type: "vlm", max_model_len: 65536 },
              { id: "squid-switch", model_type: "llm", max_model_len: 32768 },
              { id: "nautilus-plain", model_type: "llm", max_model_len: null },
              { id: "kelp-embed", model_type: "embedding" },
            ],
          });
        }
        if (route === "GET /v1/models/status") {
          if (!state.statusAllowed) {
            return Response.json({ detail: "Invalid API key" }, { status: 401 });
          }
          return Response.json({
            models: [
              {
                id: "octo-reasoner",
                loaded: loaded.has("octo-reasoner"),
                reasoning_levels: ["off", "low", "medium", "high", "xhigh"],
                max_context_window: 65536,
                max_tokens: 8192,
              },
              {
                id: "squid-switch",
                loaded: loaded.has("squid-switch"),
                reasoning_levels: ["off", "on"],
                max_context_window: 32768,
                max_tokens: 4096,
              },
              { id: "nautilus-plain", loaded: false, reasoning_levels: [] },
              { id: "kelp-embed", loaded: false, reasoning_levels: [] },
            ],
          });
        }
        const lifecycleMatch = /^POST \/v1\/models\/([^/]+)\/(load|unload)$/.exec(route);
        if (lifecycleMatch) {
          const [, id, action] = lifecycleMatch;
          const modelId = decodeURIComponent(id);
          lifecycle.push(`${action} ${modelId}`);
          if (action === "load") loaded.add(modelId);
          else loaded.delete(modelId);
          return Response.json({ status: "ok", model_id: modelId });
        }
        if (route === "POST /v1/chat/completions") {
          completions.push((await request.json()) as Record<string, unknown>);
          const chunk = {
            id: "arms",
            object: "chat.completion.chunk",
            created: 0,
            model: "octo-reasoner",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Eight. 🐙" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        throw new Error(`Unexpected oMLX request: ${route}`);
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
  };
  return state;
}
