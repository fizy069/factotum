/**
 * Local models served by Ollama's OpenAI-compatible endpoint.
 * Ollama ignores a dummy API key unless the server was started with one.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const OLLAMA_PROVIDER_ID = "ollama";

/**
 * Pi reserves a 4096-token safety margin. Advertising Ollama's default 4096-token
 * runtime window clamps every reply to one token, so the catalog window stays
 * large enough for a real answer and is capped below the architecture maximum.
 */
const MIN_USABLE_CONTEXT = 8_192;
const MAX_ADVERTISED_CONTEXT = 32_768;
const DEFAULT_MAX_TOKENS = 4_096;
const DISCOVERY_TIMEOUT_MS = 8_000;

export class OllamaError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OllamaError";
  }
}

export interface OllamaEndpoints {
  /** Native Ollama root, without a trailing `/v1`. */
  root: string;
  /** OpenAI-compatible base URL. */
  openai: string;
}

export interface DiscoveredOllamaModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  vision: boolean;
  thinking: boolean;
}

interface OllamaTag {
  name?: string;
  model?: string;
  details?: { parameter_size?: string };
  capabilities?: string[];
}

interface OllamaTagsResponse {
  models?: OllamaTag[];
}

interface OllamaShowResponse {
  model_info?: Record<string, unknown>;
  parameters?: string;
}

export interface RegisterOllamaOptions {
  baseUrl: string;
  modelId: string;
  /** Used when the Ollama server requires a key. Otherwise a dummy key is sent. */
  apiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export function ollamaEndpoints(baseUrl: string): OllamaEndpoints {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const root = trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
  return { root, openai: `${root}/v1` };
}

export async function discoverOllamaModels(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DiscoveredOllamaModel[]> {
  const { root } = ollamaEndpoints(baseUrl);
  const response = await fetchImpl(`${root}/api/tags`, { signal });
  if (!response.ok) {
    throw new OllamaError(`Ollama at ${root} returned HTTP ${response.status} for /api/tags.`);
  }
  const body = (await response.json()) as OllamaTagsResponse;
  const tags = Array.isArray(body.models) ? body.models : [];
  const models = await Promise.all(
    tags.map(async (tag) => {
      const id = (tag.name || tag.model || "").trim();
      if (!id) return undefined;
      const contextWindow = await readContextWindow(root, id, fetchImpl, signal);
      const parameterSize = tag.details?.parameter_size?.trim();
      return {
        id,
        name: parameterSize ? `${id} (${parameterSize})` : id,
        contextWindow,
        maxTokens: outputBudget(contextWindow),
        vision: tag.capabilities?.includes("vision") === true,
        thinking: tag.capabilities?.includes("thinking") === true,
      } satisfies DiscoveredOllamaModel;
    }),
  );
  const seen = new Set<string>();
  return models.filter((model): model is DiscoveredOllamaModel => {
    if (!model || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

/**
 * Registers every model Ollama currently has installed and requires `modelId` to be one of them.
 */
export async function registerOllamaProvider(
  runtime: ModelRuntime,
  options: RegisterOllamaOptions,
): Promise<DiscoveredOllamaModel[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)])
    : AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  let models: DiscoveredOllamaModel[];
  try {
    models = await discoverOllamaModels(options.baseUrl, fetchImpl, signal);
  } catch (error) {
    if (error instanceof OllamaError) throw error;
    throw unreachable(options.baseUrl, options.modelId, error);
  }

  if (!models.some((model) => model.id === options.modelId)) {
    const installed = models.map((model) => model.id);
    const list = installed.length > 0 ? installed.join(", ") : "none";
    const { root } = ollamaEndpoints(options.baseUrl);
    throw new OllamaError(
      `Ollama model "${options.modelId}" is not installed at ${root}. Installed models: ${list}. Run \`ollama pull ${options.modelId}\` and retry.`,
    );
  }

  const { openai } = ollamaEndpoints(options.baseUrl);
  const apiKey = options.apiKey?.trim() || "ollama";
  runtime.registerProvider(OLLAMA_PROVIDER_ID, {
    name: "Ollama",
    baseUrl: openai,
    api: "openai-completions",
    apiKey,
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: false,
      input: model.vision ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsStore: false,
        maxTokensField: "max_tokens",
      },
    })),
  });
  return models;
}

async function readContextWindow(
  root: string,
  modelId: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<number> {
  try {
    const response = await fetchImpl(`${root}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId }),
      signal,
    });
    if (!response.ok) return MIN_USABLE_CONTEXT;
    const body = (await response.json()) as OllamaShowResponse;
    return contextWindowFor(architectureContext(body.model_info), parameterNumber(body.parameters, "num_ctx"));
  } catch {
    return MIN_USABLE_CONTEXT;
  }
}

function contextWindowFor(architecture: number | undefined, configured: number | undefined): number {
  if (configured !== undefined) return Math.max(configured, MIN_USABLE_CONTEXT);
  return Math.max(Math.min(architecture ?? MIN_USABLE_CONTEXT, MAX_ADVERTISED_CONTEXT), MIN_USABLE_CONTEXT);
}

function architectureContext(info: Record<string, unknown> | undefined): number | undefined {
  if (!info) return undefined;
  for (const [key, value] of Object.entries(info)) {
    if (!key.endsWith("context_length")) continue;
    if (typeof value === "number" && Number.isFinite(value) && value >= 1024) return Math.floor(value);
  }
  return undefined;
}

function parameterNumber(parameters: string | undefined, name: string): number | undefined {
  if (!parameters) return undefined;
  const match = new RegExp(`^${name}\\s+(\\d+)\\s*$`, "m").exec(parameters);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 1024 ? value : undefined;
}

function outputBudget(contextWindow: number): number {
  return Math.max(256, Math.min(DEFAULT_MAX_TOKENS, Math.floor(contextWindow / 2)));
}

function unreachable(baseUrl: string, modelId: string, cause: unknown): OllamaError {
  const { root } = ollamaEndpoints(baseUrl);
  return new OllamaError(
    `Cannot reach Ollama at ${root}. Start it and pull a model (\`ollama pull ${modelId}\`), then retry.`,
    { cause },
  );
}
