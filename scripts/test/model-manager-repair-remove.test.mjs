// #82 slice 3: remove confirm dialog / repair preview dialog — preview 確認後の実行、
// 参照・回収容量・使用中の表示、missing/invalid/orphan の区別、apply 結果の表示。
import assert from "node:assert/strict";
import test from "node:test";

import { createRemoveModelDialog } from "../../src/model-manager/dialogs/remove-model-dialog.js";
import { createRepairPreviewDialog } from "../../src/model-manager/dialogs/repair-preview-dialog.js";

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this._attributes = {};
    this._text = "";
    this._listeners = {};
    this.disabled = false;
    this.removed = false;
  }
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
  remove() { this.removed = true; }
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

const PREVIEW = {
  modelId: "m1",
  displayName: "Model One",
  sizeBytes: 2_000_000_000,
  references: [{ kind: "config", path: "connectors.local_main.model" }],
  runtimeActive: false,
  confirmToken: "tok-1",
  confirmTokenExpiresAt: "",
};

test("remove dialog shows size, references, and requires confirm click before apply", async () => {
  const calls = [];
  const bridge = { localLlm: { removal: {
    preview: async () => ({ ok: true, value: PREVIEW }),
    apply: async (input) => { calls.push(input); return { ok: true, value: { status: "removed", modelId: "m1", quarantineId: "q1" } }; },
  } } };
  const dialog = createRemoveModelDialog({ bridge, document: globalThis.document });
  const { element } = await dialog.open("m1");
  const text = collectText(element);
  assert.ok(text.includes("Model One"));
  assert.ok(text.includes("2.00 GB"));
  assert.ok(text.includes("connectors.local_main.model"));
  assert.ok(text.includes("quarantine へ移動され復元できます"));
  assert.deepEqual(calls, [], "preview alone must never mutate");
  element.findButtonByText("削除する").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls, [{ modelId: "m1", confirmToken: "tok-1" }], "apply carries the preview-bound token");
  assert.ok(collectText(element).includes("削除しました"));
});

test("remove dialog surfaces runtime-active warning", async () => {
  const bridge = { localLlm: { removal: {
    preview: async () => ({ ok: true, value: { ...PREVIEW, runtimeActive: true } }),
    apply: async () => ({ ok: true, value: { status: "removed" } }),
  } } };
  const { element } = await createRemoveModelDialog({ bridge, document: globalThis.document }).open("m1");
  assert.ok(collectText(element).includes("runtime で使用中"));
});

test("remove dialog rejected/failed outcomes are shown", async () => {
  const bridge = { localLlm: { removal: {
    preview: async () => ({ ok: true, value: PREVIEW }),
    apply: async () => ({ ok: true, value: { status: "rejected", reason: "new references appeared", references: [] } }),
  } } };
  const { element } = await createRemoveModelDialog({ bridge, document: globalThis.document }).open("m1");
  element.findButtonByText("削除する").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(collectText(element).includes("拒否されました"));
});

const SCAN = {
  scannedAt: "",
  issues: [
    { id: "i1", kind: "missing-file", modelId: "m1", relativePath: "models/m1.gguf", detail: "file not found", action: "drop-registry-entry" },
    { id: "i2", kind: "hash-mismatch", modelId: "m2", relativePath: "models/m2.gguf", detail: "hash differs", action: "quarantine-and-drop-entry" },
    { id: "i3", kind: "orphan-file", relativePath: "models/unknown.gguf", detail: "not in registry", action: "quarantine-file" },
  ],
  confirmToken: "scan-tok",
  confirmTokenExpiresAt: "",
};

test("repair dialog groups issues by kind — missing/invalid/orphan visibly distinct", async () => {
  const bridge = { localLlm: { repair: {
    scan: async () => ({ ok: true, value: SCAN }),
    apply: async () => ({ ok: true, value: { outcomes: [] } }),
  } } };
  const { element } = await createRepairPreviewDialog({ bridge, document: globalThis.document }).open();
  const text = collectText(element);
  assert.ok(text.includes("missing"), "missing kind label");
  assert.ok(text.includes("invalid (hash 不一致)"), "invalid kind label");
  assert.ok(text.includes("orphan"), "orphan kind label");
  assert.ok(text.includes("m1"));
  assert.ok(text.includes("quarantine へ移動し registry から除去"));
});

test("repair apply passes scan token and all issue ids, outcome summary shown", async () => {
  const calls = [];
  const bridge = { localLlm: { repair: {
    scan: async () => ({ ok: true, value: SCAN }),
    apply: async (input) => { calls.push(input); return { ok: true, value: { outcomes: [
      { issueId: "i1", outcome: "applied" }, { issueId: "i2", outcome: "skipped-stale" }, { issueId: "i3", outcome: "failed" },
    ] } }; },
  } } };
  const { element } = await createRepairPreviewDialog({ bridge, document: globalThis.document }).open();
  element.findButtonByText("修復を実行").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls, [{ confirmToken: "scan-tok", issueIds: ["i1", "i2", "i3"] }]);
  const text = collectText(element);
  assert.ok(text.includes("1件 修復"));
  assert.ok(text.includes("1件 スキップ"));
  assert.ok(text.includes("1件 失敗"));
});

test("repair empty scan renders no-problems state without apply button", async () => {
  const bridge = { localLlm: { repair: {
    scan: async () => ({ ok: true, value: { ...SCAN, issues: [] } }),
    apply: async () => ({ ok: true, value: { outcomes: [] } }),
  } } };
  const { element } = await createRepairPreviewDialog({ bridge, document: globalThis.document }).open();
  assert.ok(collectText(element).includes("問題は見つかりませんでした"));
  assert.equal(element.findButtonByText("修復を実行"), null);
});
