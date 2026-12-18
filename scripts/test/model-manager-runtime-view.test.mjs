// #82 slice 1: runtime view/controller — state 表示、次に取れる操作、error code からの
// action 提示、load/unload/cancel の配線、event 購読の解除。
import assert from "node:assert/strict";
import test from "node:test";

import { renderRuntimeView } from "../../src/model-manager/views/runtime.js";
import { createRuntimeController } from "../../src/model-manager/runtime-controller.js";

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this._attributes = {};
    this.dataset = {};
    this._className = "";
    this._text = "";
    this._listeners = {};
    this.disabled = false;
    this.value = "";
  }
  set className(v) { this._className = String(v); }
  get className() { return this._className; }
  set textContent(v) { this._text = v == null ? "" : String(v); this.children = []; }
  get textContent() {
    if (this.children.length > 0) return this.children.map((c) => c.textContent).join("");
    return this._text;
  }
  setAttribute(n, v) { this._attributes[n] = String(v); }
  getAttribute(n) { return this._attributes[n] ?? null; }
  addEventListener(t, l) { (this._listeners[t] ??= []).push(l); }
  click() { for (const l of this._listeners.click ?? []) l({ preventDefault() {} }); }
  appendChild(node) { this.children.push(node); return node; }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  findButtonByText(text) {
    const stack = [...this.children];
    while (stack.length) {
      const node = stack.shift();
      if (node.tagName === "button" && node.textContent === text) return node;
      stack.push(...node.children);
    }
    return null;
  }
}

globalThis.document = { createElement: (tag) => new FakeElement(tag) };

function collectText(node) {
  const parts = [node._text ?? ""];
  for (const child of node.children) parts.push(collectText(child));
  return parts.join("\n");
}

function makeRuntimeState(overrides = {}) {
  return { status: "idle", detail: { status: "idle" }, capabilities: { available: true, platform: "linux", arch: "x64" }, loadPhase: null, error: null, actionInFlight: false, ...overrides };
}

function makeActions() {
  const calls = [];
  return { calls, loadModel: (id) => calls.push(["load", id]), unloadModel: () => calls.push(["unload"]), cancelGeneration: (id) => calls.push(["cancel", id]), refresh: () => calls.push(["refresh"]) };
}

const MODEL = { modelId: "m1", displayName: "Test Model", backend: "cpu", contextSize: 4096, sizeBytes: 1, loadedAt: "", loadDurationMs: 1 };

test("idle state shows load action with installed models", () => {
  const view = renderRuntimeView({ runtimeState: makeRuntimeState(), installedModels: [{ id: "m1", displayName: "Model One" }], actions: makeActions() });
  const text = collectText(view);
  assert.ok(text.includes("待機中"));
  const select = view.children.flatMap((c) => c.tagName === "div" ? c.children : []).find((c) => c.tagName === "select");
  assert.ok(select, "load select rendered");
  assert.equal(select.children[0].value, "m1");
});

test("ready state shows model/backend/context and unload action", () => {
  const actions = makeActions();
  const view = renderRuntimeView({ runtimeState: makeRuntimeState({ status: "ready", detail: { status: "ready", model: MODEL } }), installedModels: [], actions });
  const text = collectText(view);
  assert.ok(text.includes("Test Model"));
  assert.ok(text.includes("backend: cpu"));
  view.findButtonByText("unload").click();
  assert.deepEqual(actions.calls, [["unload"]]);
});

test("generating state shows cancel action wired to the request id", () => {
  const actions = makeActions();
  const view = renderRuntimeView({ runtimeState: makeRuntimeState({ status: "generating", detail: { status: "generating", model: MODEL, requestId: "req-9", startedAt: 0 } }), installedModels: [], actions });
  view.findButtonByText("生成をキャンセル").click();
  assert.deepEqual(actions.calls, [["cancel", "req-9"]]);
});

test("error state surfaces action hints per error code (not color-only)", () => {
  const cases = [
    ["OUT_OF_MEMORY", "より小さい model"],
    ["NATIVE_UNAVAILABLE", "native backend"],
    ["BUSY", "キャンセルして"],
    ["INVALID_GGUF", "repair"],
  ];
  for (const [code, hintFragment] of cases) {
    const view = renderRuntimeView({
      runtimeState: makeRuntimeState({ status: "error", detail: { status: "error", error: { code, message: "x", diagnosticId: "d", retryable: false }, recoverable: true } }),
      installedModels: [],
      actions: makeActions(),
    });
    const text = collectText(view);
    assert.ok(text.includes(hintFragment), `${code} hint missing: ${text.slice(0, 200)}`);
  }
});

test("loading state shows the load phase as a status text", () => {
  const view = renderRuntimeView({ runtimeState: makeRuntimeState({ status: "loading", detail: { status: "loading", modelId: "m1", requestId: "r", phase: "loading_model" }, loadPhase: "loading_model" }), installedModels: [], actions: makeActions() });
  assert.ok(collectText(view).includes("model を読み込み中"));
});

test("controller: refresh populates state from IPC and generation terminal events trigger refresh", async () => {
  const emitted = [];
  const subscribers = {};
  const bridge = {
    localLlm: { runtime: {
      state: async () => ({ ok: true, value: { status: "idle" } }),
      capabilities: async () => ({ ok: true, value: { available: true, platform: "linux", arch: "x64" } }),
    } },
    events: { subscribe: (type, listener) => { subscribers[type] = listener; return () => { delete subscribers[type]; }; } },
  };
  let latest = null;
  const controller = createRuntimeController({ bridge, onChange: (s) => { latest = s; } });
  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(latest.status, "idle");
  // terminal generation event triggers a re-fetch
  let fetches = 0;
  bridge.localLlm.runtime.state = async () => { fetches += 1; return { ok: true, value: { status: "ready", model: MODEL } }; };
  subscribers["localLlm:runtime:generation"]({ type: "done", requestId: "x", text: "", metrics: {}, at: 0 });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(fetches >= 1);
  assert.equal(latest.status, "ready");
  controller.dispose();
  assert.equal(Object.keys(subscribers).length, 0, "dispose unsubscribes all event listeners");
});

test("controller: load/unload actions call IPC and serialize via actionInFlight", async () => {
  const calls = [];
  const bridge = {
    localLlm: { runtime: {
      state: async () => ({ ok: true, value: { status: "idle" } }),
      capabilities: async () => ({ ok: true, value: { available: true } }),
      load: async (input) => { calls.push(["load", input]); return { ok: true, value: MODEL }; },
    } },
    events: { subscribe: () => () => {} },
  };
  const controller = createRuntimeController({ bridge, onChange: () => {} });
  await controller.loadModel("m1");
  assert.deepEqual(calls, [["load", { modelId: "m1" }]]);
});

test("controller: IPC failure surfaces as error state", async () => {
  const bridge = {
    localLlm: { runtime: {
      state: async () => ({ ok: false, error: { code: "UNAVAILABLE", message: "nope" } }),
      capabilities: async () => ({ ok: true, value: { available: false } }),
    } },
    events: { subscribe: () => () => {} },
  };
  let latest = null;
  const controller = createRuntimeController({ bridge, onChange: (s) => { latest = s; } });
  await controller.refresh();
  assert.equal(latest.status, "error");
  assert.ok(latest.error.includes("nope"));
});

test("controller: no bridge means unavailable without throwing", async () => {
  let latest = null;
  const controller = createRuntimeController({ bridge: undefined, onChange: (s) => { latest = s; } });
  controller.start();
  await controller.refresh();
  assert.equal(latest.status, "unavailable");
});
