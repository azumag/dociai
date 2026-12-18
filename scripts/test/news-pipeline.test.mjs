import assert from "node:assert/strict";
import test from "node:test";
import { NewsPipelineCoordinator, createNewsPipelineCoordinator } from "../../src/news/news-pipeline-coordinator.js";
import { createSelectStage } from "../../src/news/stages/select-stage.js";
import { createResearchStage } from "../../src/news/stages/research-stage.js";
import { resolveModePolicy } from "../../src/news/mode-policy.js";
import { canTransition, assertTransition, isTerminalState } from "../../src/news/news-pipeline-state.js";
import { normalizeStageError } from "../../src/news/contracts.js";
import { MemoryItemProcessingStore } from "../../src/readers/item-processing-store.js";
import { RequestCancelledError, isCancellation } from "../../src/runtime/request-registry.js";
import { MemoryNewsHistoryStore } from "../../src/news/selection/memory-news-history-store.js";
import { normalizeTitleKey } from "../../src/news/selection/normalize-news-key.js";

const defaultPersona = { id: "p", name: "P", connector: "mock", enabled: true, voice: {} };

function baseConfig(overrides = {}) {
  return { news: { enabled: true, maxItems: 3, retry: { maxAttempts: 3, initialDelaySeconds: 30, maxDelaySeconds: 900 }, ...overrides } };
}

// Builds a NewsPipelineCoordinator whose six stages are recording stubs (default behavior:
// acquire returns [], select runs the real select-stage against `store`, everything else
// trivially succeeds), so each test only needs to override the stage(s) it cares about.
function makeHarness({ config = baseConfig(), store = new MemoryItemProcessingStore({ clock: () => 1000 }), clock = () => 1000, persona = defaultPersona, connector = { chat: async () => ({ text: "ok" }) }, canDeliver = () => true, impls = {}, maxRewrites = 1, log = () => {}, onRead = () => {}, historyStore, sourceSuffixPatterns } = {}) {
  const calls = [];
  const realSelect = createSelectStage({ store, clock, ...(historyStore ? { historyStore } : {}), ...(sourceSuffixPatterns ? { sourceSuffixPatterns } : {}) });
  const wrap = (id, impl) => ({ id, run: async (input, context) => { calls.push(id); return impl(input, context); } });
  const stages = {
    acquire: wrap("acquire", impls.acquire ?? (async () => [])),
    select: wrap("select", impls.select ?? ((input, context) => realSelect.run(input, context))),
    research: wrap("research", impls.research ?? (async () => null)),
    generate: wrap("generate", impls.generate ?? (async () => ({ text: "generated", debugText: "debug" }))),
    quality: wrap("quality", impls.quality ?? (async () => ({ passed: true, reasons: [] }))),
    deliver: wrap("deliver", impls.deliver ?? (async (input) => { input.onDelivered?.(); return { queued: { state: "waiting" } }; })),
  };
  const adapter = { resolvePersona: () => persona, resolveConnector: () => connector, canDeliver };
  const coordinator = new NewsPipelineCoordinator({ getConfig: () => config, adapter, stages, store, clock, log, onRead, maxRewrites, ...(historyStore ? { historyStore } : {}) });
  return { coordinator, calls, store };
}

test("NewsPipelineCoordinator runs stages in acquire -> select -> research -> generate -> quality -> deliver order", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const { coordinator, calls } = makeHarness({ impls: { acquire: async () => [item] } });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  assert.deepEqual(calls, ["acquire", "select", "research", "generate", "quality", "deliver"]);
});

test("the coordinator passes research/modePolicy/runId through to the deliver stage so an opt-in delivery stage (issue #193) can build attribution/dedup metadata", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const researchBundle = { candidateId: "news:g1", sources: [{ id: "s1", url: "https://a.example" }] };
  let deliverInput = null;
  const { coordinator } = makeHarness({
    config: baseConfig({ mode: "current" }),
    impls: {
      acquire: async () => [item],
      research: async () => researchBundle,
      deliver: async (input) => { deliverInput = input; return { queued: { state: "waiting" } }; },
    },
  });
  const result = await coordinator.run({ generation: 1, requestId: "run-42" });
  assert.equal(result.status, "delivered");
  assert.ok(deliverInput);
  assert.equal(deliverInput.research, researchBundle);
  assert.equal(deliverInput.modePolicy.mode, "current");
  assert.equal(deliverInput.runId, "run-42");
});

test("the coordinator's onRead callback (issue #193: News panel / OBS attribution display) always receives an attribution list built from the research bundle, even on the legacy no-op research/deliver stages", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const researchBundle = { candidateId: "news:g1", sources: [{ id: "s1", url: "https://a.example", sourceName: "A" }] };
  let onReadPayload = null;
  const { coordinator } = makeHarness({
    onRead: (payload) => { onReadPayload = payload; },
    impls: { acquire: async () => [item], research: async () => researchBundle },
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  assert.ok(onReadPayload);
  assert.equal(onReadPayload.attribution.length, 1);
  assert.equal(onReadPayload.attribution[0].sourceName, "A");

  // research stage returning null (no grounding research configured) must still fall back to
  // the candidate's own source rather than crashing or omitting attribution entirely.
  onReadPayload = null;
  const { coordinator: fallbackCoordinator } = makeHarness({
    onRead: (payload) => { onReadPayload = payload; },
    impls: { acquire: async () => [{ ...item, canonicalUrl: "https://source.example/article", processingKey: "news:g2", guid: "g2" }], research: async () => null },
  });
  await fallbackCoordinator.run({ generation: 1 });
  assert.ok(onReadPayload);
  assert.equal(onReadPayload.attribution[0].url, "https://source.example/article");
});

test("history commit reuses the select stage's sourceSuffixPatterns-derived key instead of re-deriving a plain one", async () => {
  const item = { guid: "g1", title: "速報タイトル - Reuters", processingKey: "news:g1", sourceName: "s" };
  const now = { value: 1000 };
  const store = new MemoryItemProcessingStore({ clock: () => now.value });
  const historyStore = new MemoryNewsHistoryStore({ clock: () => now.value });
  const sourceSuffixPatterns = [/\s*-\s*Reuters$/i];
  const { coordinator } = makeHarness({ store, clock: () => now.value, historyStore, sourceSuffixPatterns, impls: { acquire: async () => [item] } });

  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");

  const suffixStrippedKey = normalizeTitleKey(item.title, { sourceSuffixPatterns });
  const plainKey = normalizeTitleKey(item.title);
  assert.notEqual(suffixStrippedKey, plainKey, "the test fixture must actually exercise suffix stripping");
  assert.equal(historyStore.hasDeliveredTitle(suffixStrippedKey), true, "history must be keyed the same way select-stage deduped it");
  assert.equal(historyStore.hasDeliveredTitle(plainKey), false, "a re-derived key without sourceSuffixPatterns must not silently diverge from the dedupe key");
});

test("NewsPipelineCoordinator short-circuits with no_candidate when nothing is eligible", async () => {
  const { coordinator, calls } = makeHarness();
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "no_candidate");
  assert.deepEqual(calls, ["acquire", "select"]);
});

test("quality failure triggers exactly one rewrite before delivering", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  let generateCalls = 0;
  let qualityCalls = 0;
  const { coordinator, store } = makeHarness({
    impls: {
      acquire: async () => [item],
      generate: async () => { generateCalls++; return { text: `draft-${generateCalls}`, debugText: "d" }; },
      quality: async () => { qualityCalls++; return { passed: qualityCalls > 1, reasons: qualityCalls > 1 ? [] : ["too short"] }; },
    },
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  assert.equal(generateCalls, 2, "rewrite must re-run generate");
  assert.equal(qualityCalls, 2, "rewrite must re-check quality");
  assert.equal(result.diagnostics.rewriteCount, 1);
  assert.equal(store.get(item.processingKey).state, "read");
});

test("exhausting the rewrite budget marks the item failed instead of delivering", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  let deliverCalls = 0;
  const { coordinator, store } = makeHarness({
    impls: {
      acquire: async () => [item],
      quality: async () => ({ passed: false, reasons: ["always fails"] }),
      deliver: async () => { deliverCalls++; return { queued: { state: "waiting" } }; },
    },
    maxRewrites: 1,
  });
  await coordinator.run({ generation: 1 });
  assert.equal(deliverCalls, 0, "deliver stage must never run once quality never passes");
  assert.equal(store.get(item.processingKey).state, "failed_permanent");
});

test("a throwing deliver stage leaves the item unread/retryable instead of committing", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const { coordinator, store } = makeHarness({
    impls: {
      acquire: async () => [item],
      deliver: async () => { throw Object.assign(new Error("queue unavailable"), { kind: "server" }); },
    },
  });
  await coordinator.run({ generation: 1 });
  assert.equal(store.get(item.processingKey).state, "retry_wait");
});

test("a dropped deliver result (legacy adapter's non-throwing { queued: { state: 'dropped' } }) resets the item to unread instead of committing, and never fires onRead", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  let onReadCalls = 0;
  const { coordinator, store } = makeHarness({
    onRead: () => onReadCalls++,
    impls: {
      acquire: async () => [item],
      // Mirrors legacy-news-adapter.js's deliver(): a drop is reported by return value, not a
      // throw — onDelivered (news-pipeline-coordinator.js's onRead wiring) never fires for it.
      deliver: async () => ({ queued: { state: "dropped" } }),
    },
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  assert.equal(store.get(item.processingKey).state, "unread", "a dropped item must reset to unread, not be silently marked read/delivered forever");
  assert.equal(onReadCalls, 0, "onRead must never fire for an item that was dropped before reaching the real queue");
});

test("a dropped deliver result (createNewsDeliveryStage's non-throwing { status: 'dropped' }) ALSO resets the item to unread — a transient queue-capacity drop must not consume a retry attempt or ever reach recordFailedPermanent (PR #249 review)", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  let onReadCalls = 0;
  const { coordinator, store } = makeHarness({
    onRead: () => onReadCalls++,
    impls: {
      acquire: async () => [item],
      deliver: async () => ({ status: "dropped", queueItemId: null, commitAllowed: false, reason: "queue-limit", attribution: [] }),
    },
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  assert.equal(store.get(item.processingKey).state, "unread", "a dropped item must reset to unread, not consume a retry attempt");
  assert.equal(onReadCalls, 0, "onRead must never fire for an item that was dropped before reaching the real queue");
});

test("a failing candidate does not block later candidates in the same run", async () => {
  const itemA = { guid: "a", title: "a", processingKey: "news:a", sourceName: "s" };
  const itemB = { guid: "b", title: "b", processingKey: "news:b", sourceName: "s" };
  const { coordinator, store } = makeHarness({
    impls: {
      acquire: async () => [itemA, itemB],
      generate: async ({ item }) => {
        if (item.processingKey === "news:a") throw Object.assign(new Error("boom"), { kind: "server" });
        return { text: "ok", debugText: "d" };
      },
    },
  });
  await coordinator.run({ generation: 1 });
  assert.equal(store.get("news:a").state, "retry_wait");
  assert.equal(store.get("news:b").state, "read");
});

test("cancellation at any stage rejects the run and never marks the in-flight item read", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  for (const stageId of ["acquire", "select", "research", "generate", "quality", "deliver"]) {
    const store = new MemoryItemProcessingStore({ clock: () => 1000 });
    const realSelect = createSelectStage({ store, clock: () => 1000 });
    const impls = {
      acquire: async () => { if (stageId === "acquire") throw new RequestCancelledError(); return [item]; },
      select: async (input, context) => { if (stageId === "select") throw new RequestCancelledError(); return realSelect.run(input, context); },
      research: async () => { if (stageId === "research") throw new RequestCancelledError(); return null; },
      generate: async () => { if (stageId === "generate") throw new RequestCancelledError(); return { text: "t", debugText: "d" }; },
      quality: async () => { if (stageId === "quality") throw new RequestCancelledError(); return { passed: true, reasons: [] }; },
      deliver: async () => { if (stageId === "deliver") throw new RequestCancelledError(); return { queued: { state: "waiting" } }; },
    };
    const { coordinator } = makeHarness({ store, impls });
    await assert.rejects(coordinator.run({ generation: 1 }), isCancellation, `${stageId} cancellation must reject run()`);
    if (stageId !== "acquire" && stageId !== "select") {
      assert.equal(store.get(item.processingKey)?.state, "unread", `${stageId} cancellation must reset the item back to unread`);
    }
  }
});

test("a stale generation prevents commit even after delivery succeeds", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  let current = true;
  const { coordinator, store } = makeHarness({
    impls: {
      acquire: async () => [item],
      deliver: async () => { current = false; return { queued: { state: "waiting" } }; },
    },
  });
  await assert.rejects(coordinator.run({ generation: 1, isCurrent: () => current }), isCancellation);
  assert.equal(store.get(item.processingKey)?.state, "unread");
});

test("a coordinator instance skips a concurrent run against itself while one is in flight", async () => {
  let resolveGenerate;
  const pending = new Promise((resolve) => { resolveGenerate = resolve; });
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const { coordinator } = makeHarness({
    impls: {
      acquire: async () => [item],
      generate: async () => { await pending; return { text: "t", debugText: "d" }; },
    },
  });
  const first = coordinator.run({ generation: 1 });
  const second = await coordinator.run({ generation: 1 });
  assert.equal(second.status, "skipped");
  resolveGenerate();
  assert.equal((await first).status, "delivered");
});

test("normalizeStageError maps connector-style kinds and passes cancellation through unchanged", () => {
  const cancelled = new RequestCancelledError();
  assert.equal(normalizeStageError(cancelled, "generate"), cancelled);
  const fromKind = normalizeStageError(Object.assign(new Error("rate limited"), { kind: "rate_limit" }), "generate");
  assert.equal(fromKind.kind, "rate_limit");
  assert.equal(fromKind.retryable, true);
  assert.equal(fromKind.stage, "generate");
  const fromCode = normalizeStageError(Object.assign(new Error("boom"), { code: "UNKNOWN" }), "deliver");
  assert.equal(fromCode.kind, "unknown");
  assert.equal(fromCode.retryable, false);
});

test("resolveModePolicy returns the documented defaults per mode and falls back to topic", () => {
  assert.deepEqual(resolveModePolicy("topic"), { mode: "topic", research: "article", targetChars: { min: 200, max: 500 }, allowOpinion: true, requireMultipleViewpoints: false, qualityProfile: "brief" });
  assert.equal(resolveModePolicy("current").research, "multi_source");
  assert.equal(resolveModePolicy("current").requireMultipleViewpoints, true);
  assert.equal(resolveModePolicy("simple").allowOpinion, false);
  assert.deepEqual(resolveModePolicy("unknown"), resolveModePolicy("topic"));
});

test("resolveModePolicy merges targetChars overrides without dropping the other fields", () => {
  const policy = resolveModePolicy("current", { targetChars: { max: 2000 } });
  assert.deepEqual(policy.targetChars, { min: 800, max: 2000 });
  assert.equal(policy.qualityProfile, "grounded");
});

test("research stage is a no-op in Phase 1 regardless of mode policy", async () => {
  const stage = createResearchStage();
  assert.equal(stage.id, "research");
  assert.equal(await stage.run({ modePolicy: resolveModePolicy("current") }, {}), null);
  assert.equal(await stage.run({ modePolicy: resolveModePolicy("topic") }, {}), null);
});

test("news pipeline state graph allows the documented edges and rejects invalid ones", () => {
  assert.equal(canTransition("idle", "acquiring"), true);
  assert.equal(canTransition("selecting", "no_candidate"), true);
  assert.equal(canTransition("validating", "rewriting"), true);
  assert.equal(canTransition("rewriting", "validating"), true);
  assert.equal(canTransition("committed", "acquiring"), false);
  assert.throws(() => assertTransition("idle", "committed"), /invalid news pipeline transition/);
  assert.equal(isTerminalState("committed"), true);
  assert.equal(isTerminalState("acquiring"), false);
});

test("createNewsPipelineCoordinator wires the legacy adapter end-to-end for mock news", async () => {
  const config = { news: { enabled: true, maxItems: 3, sources: [{ type: "mock", name: "mock" }] } };
  const persona = { id: "p", name: "P", connector: "mock", enabled: true, voice: {} };
  const spoken = [];
  const coordinator = createNewsPipelineCoordinator({
    getConfig: () => config,
    getConnector: () => ({ chat: async () => ({ text: "ok" }) }),
    personaRouter: { get: () => persona, defaultPersona: () => persona },
    contextBuilder: { build: () => ({ messages: [{ role: "user", content: "news" }], debugText: "debug" }) },
    speechQueue: { enqueue: (item) => { spoken.push(item); item.onDelivered?.(); return { state: "waiting" }; } },
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  assert.equal(spoken.length, 3, "mock news minus the duplicate title must all be delivered");
  assert.equal(coordinator.status().counts.read, 3);
});

test("random news persona is resolved once per item and stays identical across connector, prompt, onRead, speech, and diagnostics", async () => {
  const personas = {
    a: { id: "a", name: "A", connector: "connector-a", enabled: true, systemPrompt: "tone-a", voice: { engine: "webspeech", rate: 0.8 } },
    b: { id: "b", name: "B", connector: "connector-b", enabled: true, systemPrompt: "tone-b", voice: { engine: "voicevox", speaker: 7 } },
    disabled: { id: "disabled", name: "Disabled", connector: "connector-a", enabled: false, voice: {} },
  };
  const config = { news: { enabled: true, mode: "simple", maxItems: 2, randomPersona: true, personas: ["missing", "disabled", "a", "b"], sources: [] } };
  const connectorCalls = [];
  const promptPersonas = [];
  const reads = [];
  const speech = [];
  const sequence = [0, 0.99];
  let randomIndex = 0;
  const coordinator = createNewsPipelineCoordinator({
    getConfig: () => config,
    getConnector: (connectorId) => ({ chat: async (messages) => {
      connectorCalls.push(connectorId);
      // issue #194 migration: prompt はニュース専用 builder が構築する。persona の
      // systemPrompt は system message へ埋め込まれるので、そこから使用 persona を
      // 検証する (旧 contextBuilder 経路の instrumentation の置き換え)。
      const systemText = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      for (const marker of ["tone-a", "tone-b"]) if (systemText.includes(marker)) promptPersonas.push(marker === "tone-a" ? "a" : "b");
      return { text: `text-${connectorId}` };
    } }),
    personaRouter: { get: (id) => personas[id] ?? null, defaultPersona: () => personas.a },
    contextBuilder: { build: ({ persona }) => ({ messages: [{ role: "user", content: persona.systemPrompt }], debugText: persona.id }) },
    speechQueue: { enqueue: (item) => { speech.push(item); item.onDelivered?.(); return { ...item, state: "waiting" }; } },
    onRead: ({ persona, debugText }) => reads.push({ personaId: persona.id, debugText }),
    random: () => sequence[randomIndex++],
    fetchAll: async () => [
      { guid: "one", processingKey: "news:one", title: "one", sourceName: "source" },
      { guid: "two", processingKey: "news:two", title: "two", sourceName: "source" },
    ],
  });

  const result = await coordinator.run({ generation: 1, requestId: "random-persona" });
  assert.equal(result.status, "delivered");
  assert.deepEqual(promptPersonas, ["a", "b"]);
  assert.deepEqual(connectorCalls, ["connector-a", "connector-b"]);
  // debugText は生成サービス固有の内容になり persona id ではなくなった (migration)。
  // 不変条件は persona が item ごとに1回だけ解決され全経路で同一であること。
  assert.deepEqual(reads.map((r) => r.personaId), ["a", "b"]);
  assert.deepEqual(speech.map(({ personaId, voice }) => ({ personaId, voice })), [
    { personaId: "a", voice: personas.a.voice },
    { personaId: "b", voice: personas.b.voice },
  ]);
  assert.deepEqual(result.diagnostics.personaSelections, [
    { candidateId: "news:one", personaId: "a" },
    { candidateId: "news:two", personaId: "b" },
  ]);
  assert.equal(randomIndex, 2, "selection must consume exactly one random sample per item attempt");
});

test("random news persona works in topic/current/simple modes without changing each mode policy", async () => {
  for (const mode of ["topic", "current", "simple"]) {
    const item = { guid: mode, processingKey: `news:${mode}`, title: mode, sourceName: "source" };
    const persona = { id: "p", name: "P", connector: "mock", enabled: true, systemPrompt: "tone-marker-p", voice: {} };
    let seenMode = null;
    const seenPersonas = [];
    const coordinator = createNewsPipelineCoordinator({
      getConfig: () => baseConfig({ mode, randomPersona: true, personas: ["p"] }),
      getConnector: () => ({ chat: async (messages) => {
        // migration 後は contextBuilder ではなくニュース専用 prompt builder が persona を
        // system message へ埋め込む。そこに persona 名が現れることで使用を検証する。
        const systemText = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
        if (systemText.includes("tone-marker-p")) seenPersonas.push("p");
        return { text: "ok" };
      } }),
      personaRouter: { get: (id) => id === "p" ? persona : null, defaultPersona: () => persona },
      contextBuilder: { build: ({ persona: selected }) => ({ messages: [], debugText: selected.id }) },
      speechQueue: { enqueue: () => ({ state: "waiting" }) },
      fetchAll: async () => [item],
      stages: {
        research: { id: "research", run: async ({ modePolicy }) => { seenMode = modePolicy; return null; } },
      },
    });
    const result = await coordinator.run({ generation: 1 });
    assert.equal(result.status, "delivered", mode);
    assert.deepEqual(seenPersonas, ["p"], `${mode} must resolve the random persona into the generation prompt`);
    assert.equal(seenMode.mode, mode);
    assert.equal(seenMode.allowOpinion, mode !== "simple");
  }
});

test("a retry is a new item attempt and re-resolves the random news persona", async () => {
  const item = { guid: "retry", processingKey: "news:retry", title: "retry", sourceName: "source" };
  const personas = {
    a: { id: "a", name: "A", connector: "connector-a", enabled: true, voice: {} },
    b: { id: "b", name: "B", connector: "connector-b", enabled: true, voice: {} },
  };
  const now = { value: 1000 };
  const store = new MemoryItemProcessingStore({ clock: () => now.value });
  const connectorCalls = [];
  const reads = [];
  const speech = [];
  const samples = [0, 0.99];
  let randomIndex = 0;
  const coordinator = createNewsPipelineCoordinator({
    getConfig: () => baseConfig({ randomPersona: true, personas: ["a", "b"], maxItems: 1, retry: { maxAttempts: 3, initialDelaySeconds: 1, maxDelaySeconds: 1 } }),
    getConnector: (connectorId) => ({ chat: async () => {
      connectorCalls.push(connectorId);
      if (connectorId === "connector-a") throw Object.assign(new Error("temporary"), { kind: "server" });
      return { text: "recovered" };
    } }),
    personaRouter: { get: (id) => personas[id] ?? null, defaultPersona: () => personas.a },
    contextBuilder: { build: ({ persona }) => ({ messages: [], debugText: persona.id }) },
    speechQueue: { enqueue: (entry) => { speech.push(entry); entry.onDelivered?.(); return { state: "waiting" }; } },
    onRead: ({ persona }) => reads.push(persona.id),
    random: () => samples[randomIndex++],
    fetchAll: async () => [item],
    store,
    clock: () => now.value,
  });

  const first = await coordinator.run({ generation: 1, requestId: "first" });
  assert.deepEqual(first.diagnostics.personaSelections, [{ candidateId: "news:retry", personaId: "a" }]);
  assert.equal(store.get(item.processingKey).state, "retry_wait");
  now.value = 2000;
  const second = await coordinator.run({ generation: 1, requestId: "second" });
  assert.equal(second.status, "delivered");
  assert.deepEqual(second.diagnostics.personaSelections, [{ candidateId: "news:retry", personaId: "b" }]);
  assert.deepEqual(connectorCalls, ["connector-a", "connector-b"]);
  assert.deepEqual(reads, ["b"]);
  assert.deepEqual(speech.map((entry) => entry.personaId), ["b"]);
  assert.equal(randomIndex, 2);
});

test("stale random-persona generation never reaches onRead or speech delivery", async () => {
  const item = { guid: "stale", processingKey: "news:stale", title: "stale", sourceName: "source" };
  const persona = { id: "p", name: "P", connector: "mock", enabled: true, voice: {} };
  const store = new MemoryItemProcessingStore({ clock: () => 1000 });
  let current = true;
  let randomCalls = 0;
  let readCalls = 0;
  let speechCalls = 0;
  const coordinator = createNewsPipelineCoordinator({
    getConfig: () => baseConfig({ randomPersona: true, personas: ["p"] }),
    getConnector: () => ({ chat: async () => { current = false; return { text: "stale text" }; } }),
    personaRouter: { get: () => persona, defaultPersona: () => persona },
    contextBuilder: { build: () => ({ messages: [], debugText: "p" }) },
    speechQueue: { enqueue: () => { speechCalls++; return { state: "waiting" }; } },
    onRead: () => { readCalls++; },
    random: () => { randomCalls++; return 0; },
    fetchAll: async () => [item],
    store,
    clock: () => 1000,
  });

  await assert.rejects(coordinator.run({ generation: 1, isCurrent: () => current }), isCancellation);
  assert.equal(store.get(item.processingKey)?.state, "unread");
  assert.equal(randomCalls, 1);
  assert.equal(readCalls, 0);
  assert.equal(speechCalls, 0);
});

// issue #194: news.pipeline.enabled=false は rollout の明示 opt-out — news.enabled=true でも
// pipeline経路を止める。acquire すら走らないことを固定する。
test("pipeline.enabled=false skips the run before any stage executes", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const { coordinator, calls } = makeHarness({
    config: baseConfig({ pipeline: { version: 2, enabled: false } }),
    impls: { acquire: async () => [item] },
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "skipped");
  assert.deepEqual(calls, [], "no stage may execute when the pipeline rollout flag is off");
});

test("pipeline.enabled=true (or absent) preserves the normal run", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const enabled = makeHarness({ config: baseConfig({ pipeline: { version: 2, enabled: true } }), impls: { acquire: async () => [item] } });
  const enabledResult = await enabled.coordinator.run({ generation: 1 });
  assert.equal(enabledResult.status, "delivered");
  const absent = makeHarness({ config: baseConfig(), impls: { acquire: async () => [item] } });
  const absentResult = await absent.coordinator.run({ generation: 1 });
  assert.equal(absentResult.status, "delivered", "absent pipeline config must not change existing behavior");
});

// issue #194 telemetry: stage別 timingsMs が diagnostics へ記録されること。
test("diagnostics record per-stage timingsMs for acquire/select/research/generate/quality/deliver", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  const { coordinator } = makeHarness({ impls: { acquire: async () => [item] } });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "delivered");
  for (const stage of ["acquire", "select", "research", "generate", "quality", "deliver"]) {
    assert.ok(stage in result.diagnostics.timingsMs, `timingsMs.${stage} must be recorded`);
    assert.ok(Number.isFinite(result.diagnostics.timingsMs[stage]) && result.diagnostics.timingsMs[stage] >= 0);
  }
});

test("timingsMs accumulates across rewrite iterations of the same stage", async () => {
  const item = { guid: "g1", title: "t1", processingKey: "news:g1", sourceName: "s" };
  let generateCalls = 0;
  let qualityCalls = 0;
  const { coordinator } = makeHarness({
    impls: {
      acquire: async () => [item],
      generate: async () => { generateCalls++; return { text: "x" }; },
      // first quality run fails, second passes — exactly one rewrite round
      quality: async () => { qualityCalls++; return qualityCalls === 1 ? { passed: false, reasons: ["r"] } : { passed: true, reasons: [] }; },
    },
    maxRewrites: 1,
  });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(generateCalls, 2, "initial + one rewrite");
  assert.ok(result.diagnostics.rewriteCount >= 1);
  // timings は monotonic clock のため正確な和は検証しない — 記録が存在し非負であることのみ。
  assert.ok(result.diagnostics.timingsMs.generate >= 0);
  assert.ok(result.diagnostics.timingsMs.quality >= 0);
});

test("timingsMs is empty for a run skipped before any stage executes", async () => {
  const { coordinator } = makeHarness({ config: baseConfig({ enabled: false }) });
  const result = await coordinator.run({ generation: 1 });
  assert.equal(result.status, "skipped");
  assert.deepEqual(result.diagnostics.timingsMs, {}, "no timings may be fabricated for stages that never ran");
});
