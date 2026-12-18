// #80 slice 2: Model Manager renderer core — reducer transitions, generation/order transport
// validation, initial sync + event ordering races, listener disposal, session view-state
// persistence, filter/compare selectors.
import assert from "node:assert/strict";
import test from "node:test";

import { createInitialModelManagerState, modelManagerReducer, filterModels, summarizeFitCounts, MAX_COMPARE_MODELS } from "../../src/model-manager/model-manager-reducer.js";
import { ModelManagerStore } from "../../src/model-manager/model-manager-store.js";
import { createModelManagerClient, MODEL_MANAGER_EVENT_TYPE } from "../../src/model-manager/model-manager-client.js";
import { createModelManagerController, resetModelManagerSessionViewState } from "../../src/model-manager/model-manager-controller.js";

function makeSnapshot({ generation = 1, order = 1, models = [], jobs = [], warnings = [] } = {}) {
  return {
    schemaVersion: 1,
    generation,
    order,
    at: new Date().toISOString(),
    hardware: { cpu: { cores: 4 }, ram: { totalBytes: 1, freeBytes: 1, availableBytes: 1 }, gpu: { backend: null, memory: { status: "unknown" } }, detectedAtMs: 0, source: "detected" },
    models,
    jobs,
    runtime: { available: false },
    warnings,
  };
}

function makeRow(id, { verdict = "recommended", sizeBytes = 500_000_000, capabilities = ["chat"], installState = "not-installed", name } = {}) {
  return {
    id,
    catalog: { id, name: name ?? `Model ${id}`, sizeBytes, capabilities, architecture: "x", quantization: "Q4", fileName: `${id}.gguf`, license: { id: "l", name: "l" }, source: { kind: "download", url: "https://example.com/x" } },
    installed: installState === "installed" ? { id, displayName: name ?? `Model ${id}`, relativePath: `installed/${id}/m.gguf`, sizeBytes, sha256: "a".repeat(64), importedAt: new Date().toISOString(), source: { kind: "local-import", fileName: "m.gguf" } } : null,
    gguf: null,
    plan: verdict ? { verdict, estimatorVersion: "v", backend: "cpu", contextSize: 1, gpuLayers: 0, batchSize: 1, threads: 1, estimate: {}, overrides: [], alternatives: [] } : null,
    installState,
  };
}

function makeBridge({ snapshots = [], fetchResult } = {}) {
  const listeners = new Map();
  return {
    emitted: snapshots,
    localLlm: {
      modelManager: {
        snapshot: async () => fetchResult ?? { ok: true, value: makeSnapshot({ order: 1 }) },
      },
    },
    events: {
      subscribe(type, listener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
        return () => listeners.get(type)?.delete(listener);
      },
      emit(type, event) {
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
      listenerCount(type) {
        return listeners.get(type)?.size ?? 0;
      },
    },
  };
}

// --- reducer ---

test("initial state is loading with empty models", () => {
  const state = createInitialModelManagerState();
  assert.equal(state.sync.status, "loading");
  assert.deepEqual(state.sync.models, []);
  assert.equal(state.view.route, "overview");
});

test("snapshot-applied replaces sync state fully", () => {
  const store = new ModelManagerStore();
  const snapshot = makeSnapshot({ order: 7, models: [makeRow("a")] });
  store.dispatch({ type: "snapshot-applied", snapshot });
  assert.equal(store.getState().sync.status, "ready");
  assert.equal(store.getState().sync.order, 7);
  assert.equal(store.getState().sync.models.length, 1);
});

test("snapshot-load-failed only applies before ready", () => {
  const store = new ModelManagerStore();
  store.dispatch({ type: "snapshot-load-failed", message: "boom" });
  assert.equal(store.getState().sync.status, "error");
  // once ready, a late failure must not blank a good snapshot
  store.dispatch({ type: "snapshot-applied", snapshot: makeSnapshot() });
  store.dispatch({ type: "snapshot-load-failed", message: "late" });
  assert.equal(store.getState().sync.status, "ready");
});

test("navigate/select/filter/compare actions update view state", () => {
  const store = new ModelManagerStore();
  store.dispatch({ type: "navigate", route: "catalog" });
  assert.equal(store.getState().view.route, "catalog");
  store.dispatch({ type: "navigate", route: "bogus" });
  assert.equal(store.getState().view.route, "catalog");
  store.dispatch({ type: "select-model", modelId: "x" });
  assert.equal(store.getState().view.selectedModelId, "x");
  store.dispatch({ type: "set-filter", key: "fit", value: "recommended" });
  assert.equal(store.getState().view.filters.fit, "recommended");
  store.dispatch({ type: "clear-filters" });
  assert.equal(store.getState().view.filters.fit, "all");
});

test("compare is bounded and evicts oldest beyond the cap", () => {
  const store = new ModelManagerStore();
  for (const id of ["a", "b", "c"]) store.dispatch({ type: "toggle-compare", modelId: id });
  assert.deepEqual(store.getState().view.compareIds, ["a", "b", "c"]);
  assert.equal(MAX_COMPARE_MODELS, 3);
  store.dispatch({ type: "toggle-compare", modelId: "d" });
  assert.deepEqual(store.getState().view.compareIds, ["b", "c", "d"]);
  store.dispatch({ type: "toggle-compare", modelId: "c" });
  assert.deepEqual(store.getState().view.compareIds, ["b", "d"]);
});

// --- client transport validation ---

test("client drops duplicate, out-of-order, and stale-generation events", () => {
  const bridge = makeBridge();
  const client = createModelManagerClient({ bridge });
  const received = [];
  client.subscribeSnapshots((snapshot) => received.push(snapshot));
  const emit = (generation, order) => bridge.events.emit(MODEL_MANAGER_EVENT_TYPE, makeSnapshot({ generation, order }));
  emit(1, 1);
  emit(1, 3);
  emit(1, 2); // out-of-order — dropped
  emit(1, 3); // duplicate — dropped
  emit(2, 1); // new generation — accepted even though order restarts
  emit(1, 5); // stale generation — dropped
  assert.deepEqual(received.map((s) => `${s.generation}:${s.order}`), ["1:1", "1:3", "2:1"]);
});

test("fetchSnapshot returns null when a newer event already won the race", async () => {
  const bridge = makeBridge({
    fetchResult: { ok: true, value: makeSnapshot({ generation: 1, order: 2 }) },
  });
  const client = createModelManagerClient({ bridge });
  const received = [];
  client.subscribeSnapshots((snapshot) => received.push(snapshot));
  bridge.events.emit(MODEL_MANAGER_EVENT_TYPE, makeSnapshot({ generation: 1, order: 5 }));
  const snapshot = await client.fetchSnapshot();
  assert.equal(snapshot, null, "stale fetch result must not regress the store");
});

test("unavailable bridge yields a no-op subscription and failing fetch", async () => {
  const client = createModelManagerClient({ bridge: undefined });
  assert.equal(client.available, false);
  const unsubscribe = client.subscribeSnapshots(() => {});
  assert.equal(typeof unsubscribe, "function");
  await assert.rejects(() => client.fetchSnapshot());
});

// --- controller lifecycle ---

test("controller synchronizes initial snapshot then live events", async () => {
  resetModelManagerSessionViewState();
  const bridge = makeBridge({ fetchResult: { ok: true, value: makeSnapshot({ order: 1, models: [makeRow("a")] }) } });
  const controller = createModelManagerController({ bridge });
  await controller.start();
  assert.equal(controller.store.getState().sync.status, "ready");
  assert.equal(controller.store.getState().sync.models.length, 1);
  bridge.events.emit(MODEL_MANAGER_EVENT_TYPE, makeSnapshot({ order: 2, models: [makeRow("a"), makeRow("b")] }));
  assert.equal(controller.store.getState().sync.models.length, 2);
});

test("dispose unsubscribes listeners — no accumulation across reopen cycles", async () => {
  resetModelManagerSessionViewState();
  const bridge = makeBridge();
  const first = createModelManagerController({ bridge });
  await first.start();
  assert.equal(bridge.events.listenerCount(MODEL_MANAGER_EVENT_TYPE), 1);
  first.dispose();
  assert.equal(bridge.events.listenerCount(MODEL_MANAGER_EVENT_TYPE), 0, "listener must be removed on close");
  // events after dispose must not reach the store — the applied order must not advance
  const appliedOrder = first.store.getState().sync.order;
  bridge.events.emit(MODEL_MANAGER_EVENT_TYPE, makeSnapshot({ order: 9 }));
  assert.equal(first.store.getState().sync.order, appliedOrder);
  // reopen — a second cycle must not accumulate listeners
  const second = createModelManagerController({ bridge });
  await second.start();
  assert.equal(bridge.events.listenerCount(MODEL_MANAGER_EVENT_TYPE), 1);
  second.dispose();
});

test("view state survives dispose/recreate within the session", async () => {
  resetModelManagerSessionViewState();
  const bridge = makeBridge();
  const first = createModelManagerController({ bridge });
  first.actions.navigate("installed");
  first.actions.selectModel("model-x");
  first.actions.toggleCompare("model-x");
  first.dispose();
  const second = createModelManagerController({ bridge });
  assert.equal(second.store.getState().view.route, "installed");
  assert.equal(second.store.getState().view.selectedModelId, "model-x");
  assert.deepEqual(second.store.getState().view.compareIds, ["model-x"]);
  resetModelManagerSessionViewState();
});

test("unavailable environment is a first-class state, not an error", async () => {
  resetModelManagerSessionViewState();
  const controller = createModelManagerController({ bridge: undefined });
  await controller.start();
  assert.equal(controller.store.getState().sync.status, "unavailable");
});

// --- selectors ---

test("filterModels applies text/fit/size/capability/installed filters", () => {
  const rows = [
    makeRow("alpha", { verdict: "recommended", sizeBytes: 500_000_000, capabilities: ["chat"], installState: "installed", name: "Alpha Chat" }),
    makeRow("beta", { verdict: "risky", sizeBytes: 1_500_000_000, capabilities: ["chat", "vision"] }),
    makeRow("gamma", { verdict: "unsupported", sizeBytes: 5_000_000_000, capabilities: ["completion"], name: "Gamma Big" }),
  ];
  assert.equal(filterModels(rows, { text: "", fit: "all", size: "all", capability: "all", installed: "all" }).length, 3);
  assert.deepEqual(filterModels(rows, { text: "alpha", fit: "all", size: "all", capability: "all", installed: "all" }).map((r) => r.id), ["alpha"]);
  assert.deepEqual(filterModels(rows, { text: "", fit: "risky", size: "all", capability: "all", installed: "all" }).map((r) => r.id), ["beta"]);
  assert.deepEqual(filterModels(rows, { text: "", fit: "all", size: "xlarge", capability: "all", installed: "all" }).map((r) => r.id), ["gamma"]);
  assert.deepEqual(filterModels(rows, { text: "", fit: "all", size: "all", capability: "vision", installed: "all" }).map((r) => r.id), ["beta"]);
  assert.deepEqual(filterModels(rows, { text: "", fit: "all", size: "all", capability: "all", installed: "installed" }).map((r) => r.id), ["alpha"]);
  assert.equal(filterModels(rows, { text: "", fit: "all", size: "small", capability: "all", installed: "all" }).length, 1);
});

test("summarizeFitCounts tallies verdicts including unknown", () => {
  const rows = [makeRow("a", { verdict: "recommended" }), makeRow("b", { verdict: null }), makeRow("c", { verdict: "risky" })];
  const counts = summarizeFitCounts(rows);
  assert.equal(counts.recommended, 1);
  assert.equal(counts.risky, 1);
  assert.equal(counts.unknown, 1);
});
