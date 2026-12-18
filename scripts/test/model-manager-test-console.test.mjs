// #82: sandbox test console — streaming 表示、stop/clear、metrics、本番経路非混入。
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";

import { createTestConsole } from "../../src/model-manager/views/test-console.js";

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this._attributes = {};
    this.dataset = {};
    this._text = "";
    this._listeners = {};
    this.disabled = false;
    this.value = "";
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
      if ((node.className ?? "").includes?.(partial)) return node;
      stack.push(...node.children);
    }
    return null;
  }
}

globalThis.document = { createElement: (tag) => new FakeElement(tag) };

function makeBridge({ generateResult = { ok: true, value: { requestId: "req-1" } } } = {}) {
  const listeners = {};
  const calls = [];
  return {
    calls,
    listeners,
    bridge: {
      localLlm: { runtime: {
        generate: async (input) => { calls.push(["generate", input]); return generateResult; },
        cancel: async (id) => { calls.push(["cancel", id]); return { ok: true, value: { cancelled: true } }; },
      } },
      events: { subscribe: (type, listener) => { listeners[type] = listener; return () => { delete listeners[type]; }; } },
    },
  };
}

function emit(bridgeListeners, event) {
  bridgeListeners["localLlm:runtime:generation"]?.(event);
}

test("send streams tokens into output and shows metrics on done", async () => {
  const { bridge, listeners, calls } = makeBridge();
  const console_ = createTestConsole({ bridge });
  const view = console_.render({ modelId: "m1" });
  const input = view.findByClass("test-console-input").children.find((c) => c.tagName === "textarea");
  input.value = "hello";
  view.findButtonByText("送信").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls[0], ["generate", { modelId: "m1", messages: [{ role: "user", content: "hello" }] }]);
  const output = view.findByClass("test-console-output");
  emit(listeners, { type: "token", requestId: "req-1", text: "こんにちは", at: 0 });
  emit(listeners, { type: "token", requestId: "req-1", text: "世界", at: 1 });
  assert.equal(output.textContent, "こんにちは世界");
  emit(listeners, { type: "done", requestId: "req-1", text: "こんにちは世界", metrics: { generatedTokens: 5, totalGenerationMs: 100, tokensPerSecond: 50, promptTokens: 2, contextSize: 4096, backend: "cpu", firstTokenLatencyMs: 10 }, at: 2 });
  const metrics = view.findByClass("test-console-metrics");
  assert.ok(metrics.textContent.includes("5 tokens"));
  assert.ok(metrics.textContent.includes("50.0 tok/s"));
  // done.text must NOT be re-appended (already streamed) — output stays exactly the stream
  assert.equal(output.textContent, "こんにちは世界");
});

test("events for other request ids are ignored", async () => {
  const { bridge, listeners } = makeBridge();
  const console_ = createTestConsole({ bridge });
  const view = console_.render({ modelId: "m1" });
  const input = view.findByClass("test-console-input").children.find((c) => c.tagName === "textarea");
  input.value = "hi";
  view.findButtonByText("送信").click();
  await new Promise((r) => setTimeout(r, 5));
  const output = view.findByClass("test-console-output");
  emit(listeners, { type: "token", requestId: "someone-else", text: "wrong", at: 0 });
  assert.equal(output.textContent, "");
});

test("stop cancels the active request and cancelled terminal re-enables input", async () => {
  const { bridge, listeners, calls } = makeBridge();
  const console_ = createTestConsole({ bridge });
  const view = console_.render({ modelId: "m1" });
  const input = view.findByClass("test-console-input").children.find((c) => c.tagName === "textarea");
  input.value = "hi";
  view.findButtonByText("送信").click();
  await new Promise((r) => setTimeout(r, 5));
  view.findButtonByText("停止").click();
  assert.deepEqual(calls[1], ["cancel", "req-1"]);
  emit(listeners, { type: "cancelled", requestId: "req-1", at: 1 });
  assert.equal(view.findButtonByText("送信").disabled, false);
});

test("send is disabled without a resident model and a hint is shown", () => {
  const { bridge } = makeBridge();
  const view = createTestConsole({ bridge }).render({ modelId: null });
  assert.equal(view.findButtonByText("送信").disabled, true);
  const text = (function collect(node) { return [node._text ?? "", ...node.children.map(collect)].join("\n"); })(view);
  assert.ok(text.includes("model を load すると test できます"));
});

test("generate IPC failure surfaces as error output", async () => {
  const { bridge } = makeBridge({ generateResult: { ok: false, error: { message: "MODEL_NOT_READY" } } });
  const console_ = createTestConsole({ bridge });
  const view = console_.render({ modelId: "m1" });
  const input = view.findByClass("test-console-input").children.find((c) => c.tagName === "textarea");
  input.value = "hi";
  view.findButtonByText("送信").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(view.findByClass("test-console-output").textContent.includes("MODEL_NOT_READY"));
});

test("test console never imports speech/obs/comment modules (本番経路非混入の構造的証明)", () => {
  const source = fs.readFileSync(new URL("../../src/model-manager/views/test-console.js", import.meta.url), "utf8");
  const importLines = source.split("\n").filter((line) => line.startsWith("import "));
  assert.equal(importLines.length, 1, "only runtime-controller import is allowed");
  assert.ok(!/speech|obs|comment|caption/i.test(importLines[0]), importLines[0]);
});

test("dispose unsubscribes the generation listener", async () => {
  const { bridge, listeners } = makeBridge();
  const console_ = createTestConsole({ bridge });
  const view = console_.render({ modelId: "m1" });
  const input = view.findByClass("test-console-input").children.find((c) => c.tagName === "textarea");
  input.value = "hi";
  view.findButtonByText("送信").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(listeners["localLlm:runtime:generation"]);
  console_.dispose();
  assert.equal(listeners["localLlm:runtime:generation"], undefined);
});
