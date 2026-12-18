export const DEFAULT_OMLX_SERVER_URL = "http://127.0.0.1:8000";

/** One entry of `GET /v1/models`: the models oMLX exposes to inference clients. */
export type OmlxListedModel = {
  id: string;
  model_type?: string | null;
  max_model_len?: number | null;
};

/** One entry of `GET /v1/models/status`: engine state and the chat UI's reasoning stops. */
export type OmlxModelStatus = {
  id: string;
  loaded?: boolean;
  is_loading?: boolean;
  reasoning_levels?: string[];
  max_context_window?: number | null;
  max_tokens?: number | null;
};

export class OmlxHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "OmlxHttpError";
  }
}

/**
 * Accept the server root or its `/v1` endpoint, with or without trailing slashes,
 * and return the server root. Only HTTP(S) URLs are valid.
 */
export function normalizeOmlxServerUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`oMLX server URL must use http or https: ${value}`);
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function omlxInferenceUrl(serverUrl: string): string {
  return `${serverUrl}/v1`;
}

export class OmlxClient {
  constructor(
    readonly serverUrl: string,
    private readonly apiKey: string | undefined,
  ) {}

  async listModels(signal: AbortSignal): Promise<OmlxListedModel[]> {
    const body = await this.request("GET", "/v1/models", signal);
    const data = isObject(body) && Array.isArray(body.data) ? body.data : undefined;
    if (!data) throw new Error("oMLX returned an invalid model list");
    return data.filter(isListedModel);
  }

  /** Management status. Undefined when this key may list models but not read their status. */
  async modelStatus(signal: AbortSignal): Promise<OmlxModelStatus[] | undefined> {
    let body: unknown;
    try {
      body = await this.request("GET", "/v1/models/status", signal);
    } catch (error) {
      if (error instanceof OmlxHttpError && [401, 403, 404].includes(error.status)) {
        return undefined;
      }
      throw error;
    }
    const models = isObject(body) && Array.isArray(body.models) ? body.models : undefined;
    if (!models) throw new Error("oMLX returned an invalid model status");
    return models.filter(isModelStatus);
  }

  /** Resolves after oMLX finishes loading the model. */
  async load(modelId: string, signal: AbortSignal): Promise<void> {
    await this.request("POST", `/v1/models/${encodeURIComponent(modelId)}/load`, signal);
  }

  /** Resolves once oMLX accepts the unload; active requests are aborted first. */
  async unload(modelId: string, signal: AbortSignal): Promise<void> {
    await this.request("POST", `/v1/models/${encodeURIComponent(modelId)}/unload`, signal);
  }

  private async request(method: string, path: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(`${this.serverUrl}${path}`, {
      method,
      headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {},
      signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new OmlxHttpError(
        response.status,
        `oMLX ${method} ${path} failed (${response.status}): ${errorDetail(text) ?? response.statusText}`,
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`oMLX ${method} ${path} returned invalid JSON`);
    }
  }
}

function errorDetail(text: string): string | undefined {
  try {
    const body: unknown = JSON.parse(text);
    if (!isObject(body)) return undefined;
    if (typeof body.detail === "string") return body.detail;
    if (isObject(body.error) && typeof body.error.message === "string") return body.error.message;
  } catch {
    // Fall back to the HTTP status text.
  }
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isListedModel(value: unknown): value is OmlxListedModel {
  return isObject(value) && typeof value.id === "string" && value.id.length > 0;
}

function isModelStatus(value: unknown): value is OmlxModelStatus {
  if (!isObject(value) || typeof value.id !== "string") return false;
  const levels = value.reasoning_levels;
  return (
    levels === undefined ||
    (Array.isArray(levels) && levels.every((level) => typeof level === "string"))
  );
}
