import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { ConnectorError, createConnector } from "../../src/connectors.js";

async function loadModules() {
  const result = await build({
    stdin: {
      contents: `export { AiService } from "./electron/main/services/ai/ai-service.ts"; export { ServiceError } from "./electron/main/services/service-error.ts";`,
      resolveDir: path.resolve(new URL("../..", import.meta.url).pathname),
      sourcefile: "ai-service-test.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-ai-test-"));
  const file = path.join(directory, "modules.mjs");
  await fs.writeFile(file, result.outputFiles[0].text);
  return { modules: await import(file), directory };
}

function dependencies(connectors, secrets = {}) {
  return {
    configRepository: { getPublic: async () => ({ config: { connectors }, revision: "test", warnings: [] }) },
    secretStore: { getForService: async (key) => secrets[key] ?? null },
  };
}

function input(id, options = {}) {
  return { connectorId: id, requestId: `${id}-request`, messages: [{ role: "user", content: "hello" }], options };
}

test("AiService resolves secrets in Main, normalizes OpenAI response, and never returns a secret", async () => {
  const { modules, directory } = await loadModules();
  try {
    const seen = [];
    const { configRepository, secretStore } = dependencies({ openrouter: { provider: "openrouter", model: "model", apiKeySecretRef: "connectors.openrouter.apiKey", retries: 0 } }, { "connectors.openrouter.apiKey": "test-secret" });
    const service = new modules.AiService(configRepository, secretStore, async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ choices: [{ message: { content: " answer " }, finish_reason: "stop" }], usage: { total_tokens: 3 } }), { status: 200 });
    });
    const result = await service.chat(input("openrouter"));
    assert.deepEqual(result, { text: "answer", usage: { total_tokens: 3 }, finishReason: "stop", requestId: "openrouter-request" });
    assert.equal(seen[0].url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(seen[0].headers.Authorization, "Bearer test-secret");
    assert.equal(seen[0].headers["HTTP-Referer"], "https://dociai.local");
    assert.equal(seen[0].body.max_tokens, 2048);
    assert.doesNotMatch(JSON.stringify(result), /test-secret/);
    assert.doesNotMatch(JSON.stringify(seen[0].body), /test-secret/);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService keeps one OpenCode session header across requests, retries, and proxy opt-ins", async () => {
  const { modules, directory } = await loadModules();
  try {
    const calls = [];
    const deps = dependencies({
      opencode: { provider: "openai-compatible", model: "glm-5.2", baseUrl: "https://opencode.ai/zen/go/v1", apiKeySecretRef: "connectors.opencode.apiKey", retries: 0 },
      proxy: { provider: "openai-compatible", model: "glm-5.2", baseUrl: "http://localhost:8787", apiKeySecretRef: "connectors.proxy.apiKey", retries: 0 },
      custom: { provider: "openai-compatible", model: "glm-5.2", baseUrl: "http://localhost:9999", opencodeSession: true, apiKeySecretRef: "connectors.custom.apiKey", retries: 0 },
      remote: { provider: "openai-compatible", model: "model", baseUrl: "https://example.com/v1", apiKeySecretRef: "connectors.remote.apiKey", retries: 0 },
    }, { "connectors.opencode.apiKey": "opencode-secret", "connectors.proxy.apiKey": "proxy-secret", "connectors.custom.apiKey": "custom-secret", "connectors.remote.apiKey": "remote-secret" });
    const service = new modules.AiService(deps.configRepository, deps.secretStore, async (url, init) => {
      calls.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ choices: [{ message: { content: "answer" } }] }), { status: 200 });
    });
    await service.chat(input("opencode"));
    await service.chat({ ...input("opencode"), requestId: "opencode-request-2" });
    await service.chat(input("proxy"));
    await service.chat(input("custom"));
    await service.chat(input("remote"));
    const first = calls[0].headers["x-opencode-session"];
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(calls[1].headers["x-opencode-session"], first);
    assert.match(calls[2].headers["x-opencode-session"], /^[0-9a-f-]{36}$/i);
    assert.match(calls[3].headers["x-opencode-session"], /^[0-9a-f-]{36}$/i);
    assert.notEqual(calls[2].headers["x-opencode-session"], calls[3].headers["x-opencode-session"]);
    assert.equal(calls[4].headers["x-opencode-session"], undefined);

    const retryCalls = [];
    const retryDeps = dependencies({ opencode: { provider: "openai-compatible", model: "glm-5.2", baseUrl: "https://opencode.ai/zen/go/v1", apiKeySecretRef: "connectors.opencode.apiKey", retries: 1 } }, { "connectors.opencode.apiKey": "opencode-secret" });
    let attempts = 0;
    const retryService = new modules.AiService(retryDeps.configRepository, retryDeps.secretStore, async (_url, init) => {
      retryCalls.push(init.headers["x-opencode-session"]);
      attempts += 1;
      return attempts === 1
        ? new Response("{}", { status: 500, headers: { "Retry-After": "0" } })
        : new Response(JSON.stringify({ choices: [{ message: { content: "retried" } }] }), { status: 200 });
    });
    assert.equal((await retryService.chat(input("opencode"))).text, "retried");
    assert.equal(retryCalls[0], retryCalls[1]);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService disables Ollama reasoning, honors connector maxTokens, and never exposes reasoning as the answer", async () => {
  const { modules, directory } = await loadModules();
  try {
    const bodies = [];
    const { configRepository, secretStore } = dependencies({ local: { provider: "ollama", model: "gemma4:12b", maxTokens: 4096, retries: 0 } });
    const service = new modules.AiService(configRepository, secretStore, async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { reasoning: "private chain", content: " final answer " } }] }), { status: 200 });
    });
    assert.equal((await service.chat(input("local"))).text, "final answer");
    assert.equal(bodies[0].reasoning_effort, "none");
    assert.equal(bodies[0].max_tokens, 4096);

    const reasoningOnly = new modules.AiService(configRepository, secretStore, async () => new Response(JSON.stringify({ choices: [{ message: { reasoning: "must stay private", content: "" } }] }), { status: 200 }));
    await assert.rejects(reasoningOnly.chat(input("local")), (error) => error.code === "EMPTY" && !error.message.includes("must stay private"));

    const encoder = new TextEncoder();
    const streamBodies = [];
    const streamTokens = [];
    const streaming = new modules.AiService(configRepository, secretStore, async (_url, init) => {
      streamBodies.push(JSON.parse(init.body));
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning":"private stream"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"public"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" answer"}}]}\n\n'));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }, (event) => streamTokens.push(event.text));
    assert.equal((await streaming.chat(input("local", { stream: true }))).text, "public answer");
    assert.deepEqual(streamTokens, ["public", " answer"]);
    assert.equal(streamBodies[0].reasoning_effort, "none");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("browser connector applies Ollama-only reasoning controls without exposing reasoning-only output", async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { reasoning: "private", content: bodies.length === 1 ? " answer " : "" }, finish_reason: "length" }] }), { status: 200 });
    };
    const ollama = createConnector("local", { provider: "ollama", model: "gemma4:12b", maxTokens: 2048, retries: 0 });
    const answer = await ollama.chat([{ role: "user", content: "hello" }]);
    assert.equal(answer.text, "answer");
    assert.equal(answer.finishReason, "length");
    assert.equal(bodies[0].reasoning_effort, "none");
    assert.equal(bodies[0].max_tokens, 2048);

    const compatible = createConnector("remote", { provider: "openai-compatible", model: "model", apiKey: "test", retries: 0 });
    await assert.rejects(compatible.chat([{ role: "user", content: "hello" }]), (error) => error instanceof ConnectorError && error.kind === "empty" && !error.message.includes("private"));
    assert.equal("reasoning_effort" in bodies[1], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("browser OpenCode connectors keep a stable session header and support the bundled proxy", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ choices: [{ message: { content: "answer" } }] }), { status: 200 });
    };
    const direct = createConnector("opencode", { provider: "openai-compatible", model: "glm-5.2", baseUrl: "https://opencode.ai/zen/go/v1", apiKey: "test", retries: 0 });
    await direct.chat([{ role: "user", content: "hello" }]);
    await direct.chat([{ role: "user", content: "hello again" }]);
    const proxy = createConnector("opencode-proxy", { provider: "openai-compatible", model: "glm-5.2", baseUrl: "http://localhost:8787", apiKey: "test", retries: 0 });
    await proxy.chat([{ role: "user", content: "through proxy" }]);
    const custom = createConnector("opencode-custom", { provider: "openai-compatible", model: "glm-5.2", baseUrl: "http://localhost:9999", opencodeSession: true, apiKey: "test", retries: 0 });
    await custom.chat([{ role: "user", content: "through custom proxy" }]);
    const remote = createConnector("remote", { provider: "openai-compatible", model: "model", baseUrl: "https://example.com/v1", apiKey: "test", retries: 0 });
    await remote.chat([{ role: "user", content: "unrelated" }]);
    const directSession = calls[0].headers["x-opencode-session"];
    assert.match(directSession, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(calls[1].headers["x-opencode-session"], directSession);
    assert.match(calls[2].headers["x-opencode-session"], /^[0-9a-f-]{36}$/i);
    assert.notEqual(calls[2].headers["x-opencode-session"], directSession);
    assert.match(calls[3].headers["x-opencode-session"], /^[0-9a-f-]{36}$/i);
    assert.notEqual(calls[3].headers["x-opencode-session"], calls[2].headers["x-opencode-session"]);
    assert.equal(calls[4].headers["x-opencode-session"], undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("browser MiniMax connector honors configured maxTokens and per-call overrides", async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ content: [{ type: "text", text: "answer" }], stop_reason: "end_turn" }), { status: 200 });
    };
    const configured = createConnector("mini", { provider: "minimax", model: "MiniMax-M3", apiKey: "test", maxTokens: 4096, retries: 0 });
    await configured.chat([{ role: "user", content: "hello" }]);
    await configured.chat([{ role: "user", content: "hello" }], { maxTokens: 1024 });
    const defaulted = createConnector("mini-default", { provider: "minimax", model: "MiniMax-M3", apiKey: "test", retries: 0 });
    await defaulted.chat([{ role: "user", content: "hello" }]);
    assert.deepEqual(bodies.map((body) => body.max_tokens), [4096, 1024, 2048]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("browser connectors preserve finish reasons from OpenAI and MiniMax streams", async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const bodies = [];
  const tokens = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const payload = body.model === "openai-model"
        ? 'data: {"choices":[{"delta":{"content":"open"}}]}\n\ndata: {"choices":[{"delta":{"content":" ai"},"finish_reason":"length"}],"usage":{"output_tokens":2}}\n\ndata: [DONE]\n\n'
        : 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"mini"}}\n\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" max"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":2}}';
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(payload)); controller.close(); } }));
    };
    const openai = createConnector("openai-stream", { provider: "openai-compatible", model: "openai-model", apiKey: "test", retries: 0 });
    const openAiResult = await openai.chat([{ role: "user", content: "hello" }], { stream: true, onToken: (token) => tokens.push(token) });
    assert.deepEqual(openAiResult, { text: "open ai", usage: { output_tokens: 2 }, finishReason: "length" });
    const minimax = createConnector("minimax-stream", { provider: "minimax", model: "MiniMax-M3", apiKey: "test", retries: 0 });
    const miniMaxResult = await minimax.chat([{ role: "user", content: "hello" }], { stream: true, onToken: (token) => tokens.push(token) });
    assert.deepEqual(miniMaxResult, { text: "mini max", usage: { output_tokens: 2 }, finishReason: "max_tokens" });
    assert.deepEqual(tokens, ["open", " ai", "mini", " max"]);
    assert.equal(bodies[0].stream, true);
    assert.deepEqual(bodies[0].stream_options, { include_usage: true });
    assert.equal(bodies[1].stream, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("MiniMax Web search uses the official endpoint in Browser and Electron without exposing the key", async () => {
  const originalFetch = globalThis.fetch;
  const browserCalls = [];
  try {
    globalThis.fetch = async (url, init) => {
      browserCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ organic: [{ title: "Latest", link: "https://example.com/latest", snippet: "summary", date: "2026-07-16" }], related_searches: [{ query: "related" }], base_resp: { status_code: 0 } }), { status: 200 });
    };
    const browser = createConnector("mini", { provider: "openai-compatible", model: "MiniMax-M3", baseUrl: "https://api.minimax.io/v1", apiKey: "browser-secret", retries: 0 });
    const browserResult = await browser.search("latest topic");
    assert.equal(browserCalls[0].url, "https://api.minimax.io/v1/coding_plan/search");
    assert.equal(browserCalls[0].headers.Authorization, "Bearer browser-secret");
    assert.deepEqual(browserCalls[0].body, { q: "latest topic" });
    assert.equal(browserResult.results[0].title, "Latest");
  } finally { globalThis.fetch = originalFetch; }

  const { modules, directory } = await loadModules();
  try {
    const calls = [];
    const deps = dependencies({ minimax: { provider: "openai-compatible", model: "MiniMax-M3", baseUrl: "https://api.minimax.io/v1", apiKeySecretRef: "connectors.minimax.apiKey", retries: 0 } }, { "connectors.minimax.apiKey": "main-secret" });
    const service = new modules.AiService(deps.configRepository, deps.secretStore, async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ organic: [{ title: "Main", link: "https://example.com/main", snippet: "facts" }], related_searches: [], base_resp: { status_code: 0 } }), { status: 200 });
    });
    const result = await service.search({ connectorId: "minimax", query: "topic", requestId: "search-request" });
    assert.equal(calls[0].url, "https://api.minimax.io/v1/coding_plan/search");
    assert.equal(calls[0].headers.Authorization, "Bearer main-secret");
    assert.deepEqual(result, { results: [{ title: "Main", link: "https://example.com/main", snippet: "facts" }], relatedQueries: [], requestId: "search-request" });
    assert.doesNotMatch(JSON.stringify(result), /main-secret/);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("Electron connector keeps Renderer generation out of Main search metadata", async () => {
  const originalDociai = globalThis.dociai;
  const seen = [];
  try {
    globalThis.dociai = { ai: { chat: async () => ({ ok: true, value: { text: "unused" } }), search: async (input) => { seen.push(input); return { ok: true, value: { results: [], relatedQueries: [], requestId: input.requestId } }; }, cancel: async () => ({ ok: true, value: { cancelled: true } }) } };
    const connector = createConnector("mini", { provider: "minimax", model: "MiniMax-M3" });
    await connector.search("topic", { generation: 7, requestId: "renderer-search" });
    assert.equal(seen.length, 1);
    assert.equal("generation" in seen[0], false, "Renderer and Main generations are independent");
  } finally { if (originalDociai === undefined) delete globalThis.dociai; else globalThis.dociai = originalDociai; }
});

test("AiService registers Web search before async config lookup so early cancellation prevents a paid call", async () => {
  const { modules, directory } = await loadModules();
  try {
    let releaseConfig;
    let fetchCalls = 0;
    const configPending = new Promise((resolve) => { releaseConfig = resolve; });
    const service = new modules.AiService({ getPublic: () => configPending }, { getForService: async () => "secret" }, async () => { fetchCalls += 1; return new Response("{}"); });
    const pending = service.search({ connectorId: "minimax", query: "topic", requestId: "early-cancel" });
    assert.equal(service.cancel("early-cancel"), true);
    releaseConfig({ config: { connectors: { minimax: { provider: "minimax", model: "MiniMax-M3", retries: 0 } } } });
    await assert.rejects(pending, (error) => error.code === "CANCELLED");
    assert.equal(fetchCalls, 0);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService delivers SSE tokens with request/generation and rejects empty streams", async () => {
  const { modules, directory } = await loadModules();
  try {
    const tokens = [];
    const { configRepository, secretStore } = dependencies({ stream: { provider: "openai", model: "model", apiKeySecretRef: "connectors.stream.apiKey", retries: 0 } }, { "connectors.stream.apiKey": "test-secret" });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" world"},"finish_reason":"length"}],"usage":{"total_tokens":2}}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const service = new modules.AiService(configRepository, secretStore, async () => new Response(stream, { status: 200 }), (event) => tokens.push(event));
    const result = await service.chat(input("stream", { stream: true }));
    assert.equal(result.text, "hello world");
    assert.equal(result.usage.total_tokens, 2);
    assert.equal(result.finishReason, "length");
    assert.deepEqual(tokens.map((event) => event.text), ["hello", " world"]);
    assert.ok(tokens.every((event) => event.requestId === "stream-request" && event.generation === 0));

    const miniMaxStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"mini"}}\n\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" max"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":2}}\n\n'));
        controller.close();
      },
    });
    const miniMax = dependencies({ minimax: { provider: "minimax", model: "MiniMax-M3", apiKeySecretRef: "connectors.minimax.apiKey", retries: 0 } }, { "connectors.minimax.apiKey": "test-secret" });
    const miniMaxTokens = [];
    const miniMaxService = new modules.AiService(miniMax.configRepository, miniMax.secretStore, async () => new Response(miniMaxStream, { status: 200 }), (event) => miniMaxTokens.push(event.text));
    const miniMaxResult = await miniMaxService.chat(input("minimax", { stream: true }));
    assert.equal(miniMaxResult.text, "mini max");
    assert.equal(miniMaxResult.usage.output_tokens, 2);
    assert.equal(miniMaxResult.finishReason, "max_tokens");
    assert.deepEqual(miniMaxTokens, ["mini", " max"]);

    const empty = new modules.AiService(configRepository, secretStore, async () => new Response("data: [DONE]\n\n", { status: 200 }));
    await assert.rejects(empty.chat(input("stream", { stream: true })), (error) => error.code === "EMPTY");

    const staleTokens = [];
    const staleStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"old"}}]}\n\ndata: {"choices":[{"delta":{"content":" result"}}]}\n\n'));
        controller.close();
      },
    });
    let staleService;
    staleService = new modules.AiService(configRepository, secretStore, async () => new Response(staleStream, { status: 200 }), (event) => {
      staleTokens.push(event.text);
      staleService.runtime.reload();
    });
    await assert.rejects(staleService.chat(input("stream", { stream: true })), (error) => error.code === "CANCELLED");
    assert.deepEqual(staleTokens, ["old"]);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService maps provider failures, missing configuration, and cancellation", async () => {
  const { modules, directory } = await loadModules();
  try {
    for (const [status, code] of [[400, "BAD_REQUEST"], [401, "AUTH"], [403, "AUTH"], [429, "RATE_LIMIT"], [500, "SERVER"]]) {
      const { configRepository, secretStore } = dependencies({ remote: { provider: "openai", model: "model", apiKeySecretRef: "connectors.remote.apiKey", retries: 0 } }, { "connectors.remote.apiKey": "test-secret" });
      const service = new modules.AiService(configRepository, secretStore, async () => new Response("{}", { status }));
      await assert.rejects(service.chat(input("remote")), (error) => error.code === code);
    }
    const missing = dependencies({ remote: { provider: "openai", model: "model", apiKeySecretRef: "connectors.remote.apiKey" } });
    await assert.rejects(new modules.AiService(missing.configRepository, missing.secretStore).chat(input("remote")), (error) => error.code === "AUTH");
    const noModel = dependencies({ remote: { provider: "openai", apiKeySecretRef: "connectors.remote.apiKey" } }, { "connectors.remote.apiKey": "test-secret" });
    await assert.rejects(new modules.AiService(noModel.configRepository, noModel.secretStore).chat(input("remote")), (error) => error.code === "BAD_REQUEST");
    const badUrl = dependencies({ remote: { provider: "openai", model: "model", baseUrl: "", apiKeySecretRef: "connectors.remote.apiKey" } }, { "connectors.remote.apiKey": "test-secret" });
    await assert.rejects(new modules.AiService(badUrl.configRepository, badUrl.secretStore).chat(input("remote")), (error) => error.code === "BAD_REQUEST");

    const cancellable = dependencies({ remote: { provider: "openai", model: "model", apiKeySecretRef: "connectors.remote.apiKey", retries: 0 } }, { "connectors.remote.apiKey": "test-secret" });
    const service = new modules.AiService(cancellable.configRepository, cancellable.secretStore, async (_url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })));
    const pending = service.chat(input("remote"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(service.cancel("remote-request"), true);
    await assert.rejects(pending, (error) => error.code === "CANCELLED");

    let attempts = 0;
    const retry = dependencies({ remote: { provider: "openai", model: "model", apiKeySecretRef: "connectors.remote.apiKey", retries: 1 } }, { "connectors.remote.apiKey": "test-secret" });
    const retried = new modules.AiService(retry.configRepository, retry.secretStore, async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("{}", { status: 429, headers: { "Retry-After": "0" } })
        : new Response(JSON.stringify({ choices: [{ message: { content: "retried" } }] }), { status: 200 });
    });
    assert.equal((await retried.chat(input("remote"))).text, "retried");
    assert.equal(attempts, 2);

    const timeout = dependencies({ remote: { provider: "openai", model: "model", apiKeySecretRef: "connectors.remote.apiKey", retries: 0, timeoutMs: 1000 } }, { "connectors.remote.apiKey": "test-secret" });
    const timedOut = new modules.AiService(timeout.configRepository, timeout.secretStore, async (_url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })));
    await assert.rejects(timedOut.chat(input("remote")), (error) => error.code === "TIMEOUT");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

// issue #48: local-gguf connector adapter — ローカル runtime を他 provider と同じ chat()
// 契約で利用する。load/unload は利用側へ露出せず adapter が暗黙に行う。
function fakeLocalLlmRuntime({ state = { status: "idle" }, capabilities = { available: true }, events = [] } = {}) {
  const calls = { load: [], cancel: [], generate: [] };
  return {
    calls,
    async initialize() { return capabilities; },
    getCapabilities() { return capabilities; },
    getState() { return state; },
    async load(input) { calls.load.push(input); state = { status: "ready", model: { modelId: input.modelId, contextSize: 4096 } }; return state.model; },
    async unload() {},
    tokenize(text) { return Math.ceil(text.length / 4); },
    async *generate(input, context) {
      calls.generate.push({ input, requestId: context.requestId });
      for (const event of events) yield { ...event, requestId: context.requestId };
    },
    cancel(requestId) { calls.cancel.push(requestId); return true; },
    createRequestContext(ownerId, requestId) {
      return { requestId: requestId ?? `local-${calls.generate.length + 1}`, serviceId: "local-llm", generation: 1, ownerId, signal: new AbortController().signal, startedAt: Date.now() };
    },
  };
}

test("AiService local-gguf: drains generation events into chat() result with usage", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({
      state: { status: "ready", model: { modelId: "model-a", contextSize: 4096 } },
      events: [
        { type: "token", text: "こんにちは" },
        { type: "done", text: "こんにちは", metrics: { promptTokens: 5, generatedTokens: 3 } },
      ],
    });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    const result = await service.chat(input("local1"));
    assert.equal(result.text, "こんにちは");
    assert.deepEqual(result.usage, { promptTokens: 5, completionTokens: 3, totalTokens: 8, tokensPerSecond: null, backend: null });
    assert.equal(result.finishReason, "stop");
    assert.equal(runtime.calls.load.length, 0, "resident model must not be re-loaded");
    assert.equal(runtime.calls.generate.length, 1);
    assert.equal(runtime.calls.generate[0].input.modelId, "model-a");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: implicitly loads the model when not resident (not exposed to callers)", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-b" } });
    const runtime = fakeLocalLlmRuntime({
      events: [{ type: "done", text: "応答", metrics: { promptTokens: 1, generatedTokens: 1 } }],
    });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    const result = await service.chat(input("local1"));
    assert.equal(result.text, "応答");
    assert.deepEqual(runtime.calls.load, [{ modelId: "model-b" }], "implicit load with the connector's model id");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: unavailable runtime surfaces as UNAVAILABLE without fetch", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({ capabilities: { available: false, reason: "native binding missing" } });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    await assert.rejects(() => service.chat(input("local1")), /unavailable/i);
    assert.equal(runtime.calls.generate.length, 0);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: missing runtime wiring surfaces as UNAVAILABLE", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); });
    await assert.rejects(() => service.chat(input("local1")), /not wired|unavailable/i);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: generation error event surfaces as a service error", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({
      state: { status: "ready", model: { modelId: "model-a", contextSize: 4096 } },
      events: [{ type: "error", error: { code: "GENERATION_FAILED", message: "context overflow" } }],
    });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    await assert.rejects(() => service.chat(input("local1")), /context overflow/);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: streaming tokens are forwarded without double-counting the done text", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({
      state: { status: "ready", model: { modelId: "model-a", contextSize: 4096 } },
      events: [
        { type: "token", text: "abc" },
        { type: "done", text: "abc", metrics: { promptTokens: 1, generatedTokens: 1 } },
      ],
    });
    const tokens = [];
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, (event) => tokens.push(event.text), runtime);
    const result = await service.chat(input("local1", { stream: true }));
    assert.deepEqual(tokens, ["abc"], "token forwarded exactly once");
    assert.equal(result.text, "abc", "streamed text not doubled by done.text");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("createConnector in Browser returns explicit unavailable connector for local-gguf (issue #48)", async () => {
  // Browser (serve.py) 経路では local runtime が存在しない。誤って OpenAI互換へ流して
  // 意味不明な接続エラーにせず、Electron 版を案内する明示的な unavailable にする。
  const connector = createConnector("local1", { provider: "local-gguf", model: "model-a" });
  assert.equal(connector.provider, "local-gguf");
  await assert.rejects(() => connector.chat([{ role: "user", content: "hi" }]), /Electron 版でのみ利用できます/);
});

test("AiService local-gguf: over-budget prompts are tail-preserved trimmed to the resident model's token budget (#48)", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({
      // small context (256 tokens) — budget = 256 - maxTokens - 64 template margin
      state: { status: "ready", model: { modelId: "model-a", contextSize: 256 } },
      events: [{ type: "done", text: "ok", metrics: { promptTokens: 100, generatedTokens: 2 } }],
    });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    const instruction = "# 依頼\nこれに答えて";
    const longUser = "古い文脈。".repeat(300) + "\n\n" + instruction; // ~1500 chars ≈ 375 tokens at 4 chars/token
    const result = await service.chat({ connectorId: "local1", requestId: "local1-trim", messages: [{ role: "system", content: "sys" }, { role: "user", content: longUser }], options: {} });
    assert.equal(result.text, "ok");
    const sent = runtime.calls.generate[0].input.messages;
    assert.equal(sent[0].content, "sys", "system untouched");
    assert.ok(sent[1].content.length < longUser.length, "user content trimmed");
    assert.ok(sent[1].content.endsWith(instruction), "tail (instruction) preserved");
    assert.ok(sent[1].content.startsWith("(前略"), "trim marker present");
    const sentTokens = runtime.calls.generate[0].input.messages.reduce((sum, m) => sum + Math.ceil(m.content.length / 4), 0);
    assert.ok(sentTokens <= 256, `fits small context budget: ${sentTokens}`);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: under-budget prompts pass through unmodified", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({
      state: { status: "ready", model: { modelId: "model-a", contextSize: 4096 } },
      events: [{ type: "done", text: "ok", metrics: { promptTokens: 3, generatedTokens: 1 } }],
    });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    await service.chat({ connectorId: "local1", requestId: "local1-short", messages: [{ role: "user", content: "短いプロンプト" }], options: {} });
    assert.equal(runtime.calls.generate[0].input.messages[0].content, "短いプロンプト");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("AiService local-gguf: usage surfaces tokensPerSecond/backend when metrics carry them (#48 diagnostics)", async () => {
  const { modules, directory } = await loadModules();
  try {
    const { configRepository, secretStore } = dependencies({ local1: { provider: "local-gguf", model: "model-a" } });
    const runtime = fakeLocalLlmRuntime({
      state: { status: "ready", model: { modelId: "model-a", contextSize: 4096 } },
      events: [{ type: "done", text: "ok", metrics: { promptTokens: 5, generatedTokens: 3, tokensPerSecond: 12.5, backend: "metal" } }],
    });
    const service = new modules.AiService(configRepository, secretStore, async () => { throw new Error("fetch must not be used"); }, () => {}, runtime);
    const result = await service.chat(input("local1"));
    assert.equal(result.usage.tokensPerSecond, 12.5);
    assert.equal(result.usage.backend, "metal");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
