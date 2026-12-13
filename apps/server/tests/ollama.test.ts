import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { discoverOllamaModels, ollamaEndpoints, OllamaError, registerOllamaProvider } from "../src/agent/ollama.js";
import { createDefaultPiSessionFactory } from "../src/agent/runner.js";
import { loadConfig } from "../src/config.js";

const keepAlive: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(keepAlive.splice(0).map((close) => close()));
});

describe("ollama provider", () => {
  it("normalizes the server root and the OpenAI base URL", () => {
    expect(ollamaEndpoints("http://127.0.0.1:11434")).toEqual({
      root: "http://127.0.0.1:11434",
      openai: "http://127.0.0.1:11434/v1",
    });
    expect(ollamaEndpoints("http://127.0.0.1:11434/v1/")).toEqual({
      root: "http://127.0.0.1:11434",
      openai: "http://127.0.0.1:11434/v1",
    });
  });

  it("reads the configured Ollama URL", () => {
    expect(loadConfig({}).ollamaBaseUrl).toBe("http://127.0.0.1:11434");
    expect(loadConfig({ PI_PROVIDER: "Ollama" }).piProvider).toBe("ollama");
    expect(loadConfig({ OLLAMA_BASE_URL: "http://localhost:11434/v1/" }).ollamaBaseUrl).toBe(
      "http://localhost:11434/v1",
    );
    expect(() => loadConfig({ OLLAMA_BASE_URL: "localhost:11434" })).toThrow(/OLLAMA_BASE_URL/);
  });

  it("lists installed models and uses Ollama's runtime context window", async () => {
    const fetchImpl = mockFetch({
      "qwen3:4b": { parameterSize: "4.0B", contextLength: 40960, vision: false },
    });
    const models = await discoverOllamaModels("http://127.0.0.1:11434", fetchImpl);
    expect(models).toEqual([
      {
        id: "qwen3:4b",
        name: "qwen3:4b (4.0B)",
        contextWindow: 32768,
        maxTokens: 4096,
        vision: false,
        thinking: false,
      },
    ]);
  });

  it("uses a Modelfile num_ctx when the model sets one", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/tags")) {
        return jsonResponse({ models: [{ name: "local", details: { parameter_size: "4.0B" } }] });
      }
      if (url.endsWith("/api/show")) {
        return jsonResponse({
          parameters: "num_ctx                       8192\n",
          model_info: { "test.context_length": 32768 },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }) as typeof fetch;
    const models = await discoverOllamaModels("http://127.0.0.1:11434", fetchImpl);
    expect(models[0]).toMatchObject({ id: "local", contextWindow: 8192, maxTokens: 4096 });
  });

  it("reports a missing model and an unreachable server", async () => {
    const runtime = await ModelRuntime.create({
      allowModelNetwork: false,
      modelsPath: null,
      refreshOnCreate: false,
    });
    const fetchImpl = mockFetch({
      "llama3.2:3b": { parameterSize: "3.2B", contextLength: 8192, vision: false },
    });
    await expect(
      registerOllamaProvider(runtime, {
        baseUrl: "http://127.0.0.1:11434",
        modelId: "qwen3:4b",
        fetchImpl,
      }),
    ).rejects.toThrow(/qwen3:4b[\s\S]*llama3.2:3b/);

    const down: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    await expect(
      registerOllamaProvider(runtime, {
        baseUrl: "http://127.0.0.1:11434",
        modelId: "qwen3:4b",
        fetchImpl: down,
      }),
    ).rejects.toBeInstanceOf(OllamaError);
  });

  it("completes a turn against an OpenAI-compatible Ollama server", async () => {
    const chatBodies: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      const url = request.url ?? "";
      if (request.method === "GET" && url === "/api/tags") {
        sendJson(response, 200, {
          models: [
            {
              name: "qwen3:4b",
              details: { parameter_size: "4.0B", family: "qwen3" },
              capabilities: ["completion", "tools", "thinking"],
            },
          ],
        });
        return;
      }
      if (request.method === "POST" && url === "/api/show") {
        sendJson(response, 200, { model_info: { "qwen3.context_length": 40960 } });
        return;
      }
      if (request.method === "POST" && url === "/v1/chat/completions") {
        chatBodies.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
        response.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: Record<string, number>) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1,
            model: "qwen3:4b",
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(usage ? { usage } : {}),
          })}\n\n`;
        response.write(chunk({ role: "assistant", content: "pong" }, null));
        response.write(
          chunk({}, "stop", { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 }),
        );
        response.end("data: [DONE]\n\n");
        return;
      }
      sendJson(response, 404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind a port");
    const dataDir = await mkdtemp(path.join(tmpdir(), "errand-ollama-"));
    keepAlive.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      await rm(dataDir, { recursive: true, force: true });
    });

    const config = loadConfig({
      PI_PROVIDER: "ollama",
      PI_MODEL: "qwen3:4b",
      OLLAMA_BASE_URL: `http://127.0.0.1:${address.port}`,
      DATA_DIR: dataDir,
      DB_PATH: ":memory:",
    });
    const factory = createDefaultPiSessionFactory(config);
    const session = await factory({
      userId: "user",
      taskId: "task",
      sessionPath: null,
      sessionDir: path.join(dataDir, "sessions"),
      systemPrompt: "Reply with the single word pong.",
      tools: [],
    });
    try {
      await session.prompt("Reply with the single word pong.");
      expect(session.getLastAssistantText()).toContain("pong");
    } finally {
      session.dispose();
    }

    const body = chatBodies.find((entry) => JSON.stringify(entry.messages ?? "").includes("single word pong"));
    expect(body?.model).toBe("qwen3:4b");
    expect(typeof body?.max_tokens).toBe("number");
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("think");
    const messages = body?.messages as Array<{ role?: string }> | undefined;
    expect(messages?.some((message) => message.role === "developer")).toBe(false);
    expect(messages?.some((message) => message.role === "system")).toBe(true);
  }, 60_000);
});

function mockFetch(models: Record<string, { parameterSize: string; contextLength: number; vision: boolean }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/tags")) {
      return jsonResponse({
        models: Object.entries(models).map(([name, model]) => ({
          name,
          details: { parameter_size: model.parameterSize },
          capabilities: model.vision ? ["vision", "completion"] : ["completion"],
        })),
      });
    }
    if (url.endsWith("/api/show")) {
      const id = "qwen3:4b" in models ? "qwen3:4b" : Object.keys(models)[0];
      const model = id ? models[id] : undefined;
      return jsonResponse({
        model_info: model ? { "test.context_length": model.contextLength } : {},
      });
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}
