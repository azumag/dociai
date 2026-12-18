// #80 slice 3: Model Manager views/components — catalog/installed/overview rendering, fit badge
// expansion, compare panel, filter bar wiring, and the standing security requirement that no
// internal-only data (relativePath, absolute paths) ever reaches the rendered DOM.
// Same hand-rolled fake-DOM convention as twitch-ui.test.mjs (no jsdom in this repo).
import assert from "node:assert/strict";
import test from "node:test";

import { renderCatalogView } from "../../src/model-manager/views/catalog.js";
import { renderInstalledView } from "../../src/model-manager/views/installed.js";
import { renderOverviewView } from "../../src/model-manager/views/overview.js";
import { createInitialModelManagerState } from "../../src/model-manager/model-manager-reducer.js";

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this._attributes = {};
    this.dataset = {};
    this._className = "";
    this._text = "";
    this._listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.value = "";
  }
  set className(value) { this._className = String(value); }
  get className() { return this._className; }
  get classList() {
    const element = this;
    return {
      toggle(name, force) {
        const present = element._className.split(/\s+/).includes(name);
        const shouldHave = force === undefined ? !present : force;
        const parts = element._className.split(/\s+/).filter(Boolean);
        if (shouldHave && !present) parts.push(name);
        if (!shouldHave && present) parts.splice(parts.indexOf(name), 1);
        element._className = parts.join(" ");
      },
      add(...names) {
        const parts = element._className.split(/\s+/).filter(Boolean);
        for (const name of names) if (!parts.includes(name)) parts.push(name);
        element._className = parts.join(" ");
      },
      remove(...names) {
        element._className = element._className.split(/\s+/).filter((part) => part && !names.includes(part)).join(" ");
      },
    };
  }
  set textContent(value) { this._text = value == null ? "" : String(value); this.children = []; }
  get textContent() {
    if (this.children.length > 0) return this.children.map((child) => child.textContent).join("");
    return this._text;
  }
  setAttribute(name, value) { this._attributes[name] = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attributes, name) ? this._attributes[name] : null; }
  addEventListener(type, listener) { (this._listeners[type] ??= []).push(listener); }
  removeEventListener(type, listener) { this._listeners[type] = (this._listeners[type] ?? []).filter((entry) => entry !== listener); }
  click() { for (const listener of this._listeners.click ?? []) listener({ preventDefault() {} }); }
  appendChild(node) { node.ownerDocument = this.ownerDocument; this.children.push(node); return node; }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  findButtonByText(text) {
    const stack = [...this.children];
    while (stack.length) {
      const node = stack.shift();
      if (node.tagName === "button" && node.textContent === text) return node;
      stack.push(...node.children);
    }
    return null;
  }
  findByClass(partial) {
    const stack = [...this.children];
    while (stack.length) {
      const node = stack.shift();
      if (typeof node.className === "string" && node.className.includes(partial)) return node;
      stack.push(...node.children);
    }
    return null;
  }
  findAll(tag) {
    const found = [];
    const stack = [...this.children];
    while (stack.length) {
      const node = stack.shift();
      if (node.tagName === tag) found.push(node);
      stack.push(...node.children);
    }
    return found;
  }
}

function createFakeDocument() {
  return { createElement: (tag) => new FakeElement(tag, null) };
}

function collectRenderedText(node) {
  const parts = [node._text ?? ""];
  for (const value of Object.values(node._attributes ?? {})) parts.push(value);
  for (const value of Object.values(node.dataset ?? {})) parts.push(String(value));
  for (const child of node.children) parts.push(collectRenderedText(child));
  return parts.join("\n");
}

function makeRow(id, { verdict = "recommended", installState = "not-installed", sizeBytes = 700_000_000 } = {}) {
  return {
    id,
    catalog: {
      id,
      name: `Model ${id} with a deliberately quite long display name`,
      architecture: "testarch",
      quantization: "Q4_K_M",
      parameterCount: "1B",
      fileName: `${id}.gguf`,
      sizeBytes,
      license: { id: "apache-2.0", name: "Apache License 2.0" },
      capabilities: ["chat"],
      source: { kind: "download", url: "https://example.com/x.gguf" },
    },
    installed: installState === "installed"
      ? { id, displayName: `Model ${id}`, relativePath: `installed/${id}/SECRET-INTERNAL-PATH.gguf`, sizeBytes, sha256: "a".repeat(64), importedAt: new Date().toISOString(), source: { kind: "local-import", fileName: "x.gguf" } }
      : null,
    gguf: null,
    plan: verdict ? {
      estimatorVersion: "v1",
      verdict,
      backend: "cpu",
      contextSize: 4096,
      gpuLayers: 0,
      batchSize: 512,
      threads: 4,
      estimate: {
        estimatorVersion: "v1",
        verdict,
        breakdown: { modelBytes: sizeBytes, kvCacheBytes: 100_000_000, computeBufferBytes: 50_000_000, overheadBytes: 268_435_456 },
        ram: {},
        vram: null,
        reasons: ["FITS_COMFORTABLY"],
      },
      overrides: [],
      alternatives: [],
    } : null,
    installState,
  };
}

function makeState({ models = [], route = "catalog" } = {}) {
  const state = createInitialModelManagerState();
  state.sync = {
    ...state.sync,
    status: "ready",
    generation: 1,
    order: 1,
    at: new Date().toISOString(),
    hardware: { cpu: { cores: 8 }, ram: { totalBytes: 16 * 1e9, freeBytes: 8 * 1e9, availableBytes: 10 * 1e9 }, gpu: { backend: null, memory: { status: "unknown" } }, detectedAtMs: 0, source: "detected" },
    models,
    jobs: [],
    runtime: { available: false },
    warnings: [],
  };
  state.view.route = route;
  return state;
}

function makeActions() {
  const calls = [];
  return {
    calls,
    navigate: (route) => calls.push(["navigate", route]),
    selectModel: (id) => calls.push(["selectModel", id]),
    toggleCompare: (id) => calls.push(["toggleCompare", id]),
    setFilter: (key, value) => calls.push(["setFilter", key, value]),
    clearFilters: () => calls.push(["clearFilters"]),
  };
}

const document = createFakeDocument();
globalThis.document = document;

test("catalog view renders a card per filtered model with fit/license/capability", () => {
  const state = makeState({ models: [makeRow("alpha"), makeRow("beta", { verdict: "risky" })] });
  const view = renderCatalogView({ state, actions: makeActions() });
  const text = collectRenderedText(view);
  assert.ok(text.includes("Model alpha"));
  assert.ok(text.includes("Model beta"));
  assert.ok(text.includes("Apache License 2.0"));
  assert.ok(text.includes("推奨"));
  assert.ok(text.includes("リスクあり"));
  assert.ok(text.includes("chat"));
});

test("catalog view shows empty state when filters match nothing", () => {
  const state = makeState({ models: [makeRow("alpha")] });
  state.view.filters.text = "zzz-no-match";
  const view = renderCatalogView({ state, actions: makeActions() });
  assert.ok(collectRenderedText(view).includes("絞り込み条件に合うモデルがありません"));
});

test("fit badge expands the reason/plan detail panel on click", () => {
  const state = makeState({ models: [makeRow("alpha")] });
  const view = renderCatalogView({ state, actions: makeActions() });
  const badge = view.findByClass("fit-badge");
  assert.ok(badge);
  const detail = view.findByClass("fit-detail");
  assert.equal(detail.hidden, true);
  badge.click();
  assert.equal(detail.hidden, false, "clicking the badge must reveal the detail panel");
  assert.ok(collectRenderedText(detail).includes("メモリに十分な余裕があります"));
  assert.ok(collectRenderedText(detail).includes("backend=cpu"));
});

test("compare panel appears once models are added and lists them side by side", () => {
  const state = makeState({ models: [makeRow("alpha"), makeRow("beta")] });
  state.view.compareIds = ["alpha", "beta"];
  const view = renderCatalogView({ state, actions: makeActions() });
  const compare = view.findByClass("model-compare");
  assert.ok(compare);
  const text = collectRenderedText(compare);
  assert.ok(text.includes("比較 (2件)"));
  assert.ok(text.includes("Q4_K_M"));
});

test("compare toggle and select actions reach the action handlers", () => {
  const state = makeState({ models: [makeRow("alpha")] });
  const actions = makeActions();
  const view = renderCatalogView({ state, actions });
  view.findButtonByText("比較に追加").click();
  view.findButtonByText("詳細を見る").click();
  assert.deepEqual(actions.calls, [["toggleCompare", "alpha"], ["selectModel", "alpha"]]);
});

test("no internal path information ever reaches the rendered DOM", () => {
  const state = makeState({ models: [makeRow("alpha", { installState: "installed" })] });
  const view = renderCatalogView({ state, actions: makeActions() });
  const text = collectRenderedText(view);
  assert.ok(!text.includes("SECRET-INTERNAL-PATH"), "installed relativePath must never render");
  assert.ok(!text.includes("installed/alpha"), "no path-shaped content");
});

test("installed view groups downloading and installed rows and renders jobs without paths", () => {
  const state = makeState({
    models: [makeRow("alpha", { installState: "installed" }), makeRow("beta", { installState: "downloading" })],
    route: "installed",
  });
  state.sync.jobs = [{
    id: "job-1",
    displayName: "Beta download",
    fileName: "beta.gguf",
    state: "downloading",
    bytesDownloaded: 500,
    expectedSizeBytes: 1000,
    partialRelativePath: "partials/SECRET-JOB-PATH",
    createdAt: new Date().toISOString(),
  }];
  const view = renderInstalledView({ state, actions: makeActions() });
  const text = collectRenderedText(view);
  assert.ok(text.includes("ダウンロード中"));
  assert.ok(text.includes("導入済み (1件)"));
  assert.ok(text.includes("50%"));
  assert.ok(!text.includes("SECRET-JOB-PATH"), "job partial paths must never render");
});

test("overview view renders hardware, runtime-unavailable, fit distribution", () => {
  const state = makeState({ models: [makeRow("alpha"), makeRow("beta", { verdict: "risky" })], route: "overview" });
  const view = renderOverviewView({ state });
  const text = collectRenderedText(view);
  assert.ok(text.includes("8 コア"));
  assert.ok(text.includes("推論ランタイムはまだアプリへ組み込まれていません"));
  assert.ok(text.includes("推奨: 1件"));
  assert.ok(text.includes("リスクあり: 1件"));
});

test("filter bar dispatches setFilter on input/change", () => {
  const state = makeState({ models: [makeRow("alpha")] });
  const actions = makeActions();
  const view = renderCatalogView({ state, actions });
  const search = view.findAll("input")[0];
  search.value = "alp";
  for (const listener of search._listeners.input ?? []) listener();
  assert.deepEqual(actions.calls, [["setFilter", "text", "alp"]]);
  const clear = view.findButtonByText("条件をクリア");
  clear.click();
  assert.deepEqual(actions.calls[1], ["clearFilters"]);
});

test("installed view: active job renders progressbar semantics, failed job shows retry action", () => {
  const state = makeState({ models: [makeRow("alpha", { installState: "installed" })], route: "installed" });
  state.sync.jobs = [
    { id: "job-1", displayName: "Beta", fileName: "b.gguf", state: "downloading", bytesDownloaded: 250, expectedSizeBytes: 1000, createdAt: "" },
    { id: "job-2", displayName: "Gamma", fileName: "g.gguf", state: "failed", bytesDownloaded: 0, expectedSizeBytes: 0, createdAt: "" },
    { id: "job-3", displayName: "Delta", fileName: "d.gguf", state: "completed", bytesDownloaded: 1, expectedSizeBytes: 1, createdAt: "" },
  ];
  const actions = { ...makeActions(), retryDownload: (id) => actions.calls.push(["retryDownload", id]), cancelDownload: (id) => actions.calls.push(["cancelDownload", id]) };
  const view = renderInstalledView({ state, actions });
  const text = collectRenderedText(view);
  assert.ok(text.includes("失敗"));
  assert.ok(text.includes("完了"));
  assert.ok(text.includes("25%"));
  // progressbar semantics present with aria values
  const stack = [...view.children];
  let bar = null;
  while (stack.length) {
    const node = stack.shift();
    if (node.getAttribute?.("role") === "progressbar") { bar = node; break; }
    stack.push(...(node.children ?? []));
  }
  assert.ok(bar, "progressbar element present");
  assert.equal(bar.getAttribute("aria-valuenow"), "25");
  // retry action wired
  const retry = view.findButtonByText("再試行");
  retry.click();
  assert.deepEqual(actions.calls.filter((c) => c[0] === "retryDownload"), [["retryDownload", "job-2"]]);
  // cancel action wired for the active job
  const cancel = view.findButtonByText("キャンセル");
  cancel.click();
  assert.deepEqual(actions.calls.filter((c) => c[0] === "cancelDownload"), [["cancelDownload", "job-1"]]);
});

test("installed view: indeterminate progress when total size is unknown", () => {
  const state = makeState({ models: [], route: "installed" });
  state.sync.jobs = [{ id: "job-9", displayName: "Unknown", fileName: "u.gguf", state: "downloading", bytesDownloaded: 100, expectedSizeBytes: 0, createdAt: "" }];
  const view = renderInstalledView({ state, actions: makeActions() });
  assert.ok(!collectRenderedText(view).includes("0%"), "indeterminate job must not render a fake percentage");
});
