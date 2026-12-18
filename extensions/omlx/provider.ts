import {
  createProvider,
  openAICompletionsApi,
  type ApiKeyCredential,
  type Credential,
  type Model,
  type OpenAICompletionsCompat,
  type Provider,
} from "@earendil-works/pi-ai/compat";
import {
  DEFAULT_OMLX_SERVER_URL,
  normalizeOmlxServerUrl,
  OmlxClient,
  omlxInferenceUrl,
  type OmlxListedModel,
  type OmlxModelStatus,
} from "./client.js";

export const OMLX_PROVIDER_ID = "omlx";
export const OMLX_BASE_URL_ENV = "OMLX_BASE_URL";
const OMLX_API_KEY_ENV = "OMLX_API_KEY";
/** oMLX accepts any bearer token on a loopback server without a configured key. */
const KEYLESS_API_KEY = "local";
const CHAT_MODEL_TYPES = new Set(["llm", "vlm"]);
const DEFAULT_CONTEXT_WINDOW = 128_000;
/** oMLX's default `sampling.max_tokens`. */
const DEFAULT_MAX_TOKENS = 32_768;
/** Pi's thinking levels above off, spelled as oMLX's `reasoning_effort` values. */
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type OmlxModel = Model<"openai-completions">;
type Thinking = Pick<OmlxModel, "reasoning" | "thinkingLevelMap"> & {
  compat: OpenAICompletionsCompat;
};

export function createOmlxProvider(): Provider {
  return createProvider({
    id: OMLX_PROVIDER_ID,
    name: "oMLX",
    baseUrl: omlxInferenceUrl(DEFAULT_OMLX_SERVER_URL),
    auth: {
      apiKey: {
        name: "oMLX server",
        login: async (interaction) => {
          const entered = await interaction.prompt({
            type: "text",
            message: "oMLX server URL",
            placeholder: process.env[OMLX_BASE_URL_ENV] ?? DEFAULT_OMLX_SERVER_URL,
          });
          const serverUrl = normalizeOmlxServerUrl(
            entered.trim() || process.env[OMLX_BASE_URL_ENV] || DEFAULT_OMLX_SERVER_URL,
          );
          const apiKey = (
            await interaction.prompt({ type: "secret", message: "API key (optional)" })
          ).trim();
          await new OmlxClient(serverUrl, apiKey || undefined).listModels(interaction.signal);
          return {
            type: "api_key",
            key: apiKey || undefined,
            env: { [OMLX_BASE_URL_ENV]: serverUrl },
          };
        },
        check: async ({ ctx, credential }) => {
          const serverUrl = configuredServerUrl(credential, {
            url: await ctx.env(OMLX_BASE_URL_ENV),
            key: await ctx.env(OMLX_API_KEY_ENV),
          });
          return serverUrl ? { type: "api_key", source: authSource(credential) } : undefined;
        },
        resolve: async ({ ctx, credential }) => {
          const envKey = await ctx.env(OMLX_API_KEY_ENV);
          const serverUrl = configuredServerUrl(credential, {
            url: await ctx.env(OMLX_BASE_URL_ENV),
            key: envKey,
          });
          if (!serverUrl) return undefined;
          return {
            auth: {
              apiKey: credential?.key ?? envKey ?? KEYLESS_API_KEY,
              baseUrl: omlxInferenceUrl(serverUrl),
            },
            env: { ...credential?.env, [OMLX_BASE_URL_ENV]: serverUrl },
            source: authSource(credential),
          };
        },
      },
    },
    models: [],
    fetchModels: async ({ credential, signal }) => {
      const stored = apiKeyCredential(credential);
      // Refreshes get no AuthContext; Pi's default one, which resolve() reads, is process.env.
      const serverUrl = configuredServerUrl(stored, {
        url: process.env[OMLX_BASE_URL_ENV],
        key: process.env[OMLX_API_KEY_ENV],
      });
      if (!serverUrl) throw new Error("oMLX is not configured");
      const client = new OmlxClient(serverUrl, stored?.key ?? process.env[OMLX_API_KEY_ENV]);
      const [listed, statuses] = await Promise.all([
        client.listModels(signal),
        client.modelStatus(signal),
      ]);
      const statusById = new Map(statuses?.map((status) => [status.id, status]));
      return listed
        .filter((model) => CHAT_MODEL_TYPES.has(model.model_type ?? ""))
        .map((model) => toPiModel(model, statusById.get(model.id), serverUrl));
    },
    api: openAICompletionsApi(),
  });
}

/**
 * The stored URL, else `OMLX_BASE_URL`. A stored credential or `OMLX_API_KEY` without a URL
 * means the local default server; nothing configured leaves the provider unavailable.
 */
function configuredServerUrl(
  credential: ApiKeyCredential | undefined,
  env: { url: string | undefined; key: string | undefined },
): string | undefined {
  const storedUrl = credential?.env?.[OMLX_BASE_URL_ENV];
  const url = (typeof storedUrl === "string" && storedUrl.trim()) || env.url?.trim();
  if (url) return normalizeOmlxServerUrl(url);
  return credential || env.key?.trim() ? DEFAULT_OMLX_SERVER_URL : undefined;
}

function authSource(credential: ApiKeyCredential | undefined): string {
  return credential ? "stored credential" : "environment";
}

function apiKeyCredential(credential: Credential | undefined): ApiKeyCredential | undefined {
  return credential?.type === "api_key" ? credential : undefined;
}

function toPiModel(
  model: OmlxListedModel,
  status: OmlxModelStatus | undefined,
  serverUrl: string,
): OmlxModel {
  const contextWindow =
    positive(status?.max_context_window) ?? positive(model.max_model_len) ?? DEFAULT_CONTEXT_WINDOW;
  const thinking = thinkingFromLevels(status?.reasoning_levels ?? []);
  return {
    id: model.id,
    name: model.id,
    api: "openai-completions",
    provider: OMLX_PROVIDER_ID,
    baseUrl: omlxInferenceUrl(serverUrl),
    reasoning: thinking.reasoning,
    ...(thinking.thinkingLevelMap && { thinkingLevelMap: thinking.thinkingLevelMap }),
    input: model.model_type === "vlm" ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: positive(status?.max_tokens) ?? Math.min(contextWindow, DEFAULT_MAX_TOKENS),
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsUsageInStreaming: true,
      supportsStrictMode: false,
      maxTokensField: "max_tokens",
      ...thinking.compat,
    },
  };
}

/**
 * Map oMLX's reasoning stops to Pi's thinking levels. Effort levels go out as top-level
 * `reasoning_effort`, which oMLX forwards to the chat template; its "off" also sets
 * `enable_thinking: false`. Models with only an on/off switch get Pi's off and medium,
 * sent as `chat_template_kwargs.enable_thinking`. Off is hidden when oMLX offers no off stop.
 */
export function thinkingFromLevels(levels: readonly string[]): Thinking {
  const off = levels.includes("off") ? "off" : null;
  if (EFFORT_LEVELS.some((level) => levels.includes(level))) {
    const thinkingLevelMap: NonNullable<OmlxModel["thinkingLevelMap"]> = { off };
    for (const level of EFFORT_LEVELS)
      thinkingLevelMap[level] = levels.includes(level) ? level : null;
    return {
      reasoning: true,
      thinkingLevelMap,
      compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
    };
  }
  if (levels.includes("on")) {
    return {
      reasoning: true,
      thinkingLevelMap: { off, minimal: null, low: null, medium: "medium", high: null },
      compat: { supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" },
    };
  }
  return { reasoning: false, compat: { supportsReasoningEffort: false } };
}

function positive(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
