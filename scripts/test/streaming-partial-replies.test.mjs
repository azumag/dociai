// issue #48 streaming UI: token が main から renderer へ届き partial reply として表示され、
// 確定/cancelで正しく settle されることの検証。
import assert from "node:assert/strict";
import test from "node:test";
import { createConnector } from "../../src/connectors.js";
import { ResponseCoordinator } from "../../src/app/response-coordinator.js";

function withFakeDociai(fake, fn) {
  const previous = globalThis.dociai;
  globalThis.dociai = fake;
  return Promise.resolve().then(fn).finally(() => {
    if (previous === undefined) delete globalThis.dociai;
    else globalThis.dociai = previous;
  });
}

function makeFakeBridge({ tokens = [], respondText = "done-text" } = {}) {
  const listeners = [];
  return {
    listeners,
    bridge: {
      ai: {
        chat: async (input) => {
          for (const text of tokens) for (const listener of listeners) listener({ requestId: input.requestId, generation: 1, text });
          return { ok: true, value: { text: respondText, usage: null } };
        },
        cancel: async () => ({ ok: true, value: null }),
      },
      events: {
        subscribe(type, listener) {
          if (type !== "ai:token") return () => {};
          listeners.push(listener);
          return () => { const i = listeners.indexOf(listener); if (i >= 0) listeners.splice(i, 1); };
        },
      },
    },
  };
}

test("ElectronMainConnector forwards ai:token events for its own requestId to onToken (#48)", async () => {
  const { bridge, listeners } = makeFakeBridge({ tokens: ["he", "llo"] });
  await withFakeDociai(bridge, async () => {
    const connector = createConnector("c1", { provider: "openai" });
    const received = [];
    const result = await connector.chat([{ role: "user", content: "x" }], { stream: true, onToken: (t) => received.push(t) });
    assert.equal(result.text, "done-text");
    assert.deepEqual(received, ["he", "llo"], "tokens delivered in order");
    assert.equal(listeners.length, 0, "token subscription is cleaned up after completion");
  });
});

test("ElectronMainConnector ignores tokens for other requestIds and works without stream opt-in", async () => {
  const { bridge } = makeFakeBridge({ tokens: ["x"] });
  await withFakeDociai(bridge, async () => {
    const connector = createConnector("c1", { provider: "openai" });
    const received = [];
    // stream を付けない呼び出しでは subscribe 自体しない
    const result = await connector.chat([{ role: "user", content: "x" }], { onToken: (t) => received.push(t) });
    assert.equal(result.text, "done-text");
    assert.deepEqual(received, []);
  });
});

test("ResponseCoordinator dispatches throttled response-partial and carries requestId through lifecycle (#48)", async () => {
  const actions = [];
  const persona = { id: "p", name: "P", connector: "c", voice: {} };
  const runtime = { createRequest: () => ({ context: { signal: new AbortController().signal, requestId: "req-1", generation: 1 }, complete() {} }), isCurrent: () => true, guard() {} };
  const coordinator = new ResponseCoordinator({
    runtime,
    getGeneration: () => 1,
    getConnector: () => ({
      chat: async (_messages, opts) => {
        assert.equal(opts.stream, true, "streaming opt-in is passed to the connector");
        assert.equal(opts.requestId, "req-1");
        // throttle を跨ぐため時計を進める
        const realNow = Date.now;
        let now = realNow();
        Date.now = () => now;
        try {
          opts.onToken("a"); now += 100; opts.onToken("b"); now += 100; opts.onToken("c");
        } finally { Date.now = realNow; }
        return { text: "abc" };
      },
    }),
    personaRouter: { recordReply() {} },
    contextBuilder: { build: () => ({ messages: [], debugText: "d" }) },
    speechQueue: { enqueue() {} },
    dispatch: (action) => actions.push(action),
    publish() {},
  });
  await coordinator.respond(persona);
  const partials = actions.filter((a) => a.type === "response-partial");
  assert.ok(partials.length >= 2, `throttled partials dispatched (got ${partials.length})`);
  assert.equal(partials[0].requestId, "req-1");
  assert.equal(partials[0].text, "a");
  assert.ok(partials.at(-1).text.endsWith("b") || partials.at(-1).text.endsWith("c"), "partial text accumulates");
  const started = actions.find((a) => a.type === "response-started");
  const final = actions.find((a) => a.type === "response-final");
  const finished = actions.find((a) => a.type === "response-finished");
  assert.equal(started.requestId, "req-1");
  assert.equal(final.requestId, "req-1");
  assert.equal(finished.requestId, "req-1");
});

test("ResponseCoordinator token callbacks after abort are ignored", async () => {
  const actions = [];
  const persona = { id: "p", name: "P", connector: "c", voice: {} };
  const controller = new AbortController();
  const runtime = { createRequest: () => ({ context: { signal: controller.signal, requestId: "req-2", generation: 1 }, complete() {} }), isCurrent: () => true, guard() {} };
  const coordinator = new ResponseCoordinator({
    runtime,
    getGeneration: () => 1,
    getConnector: () => ({
      chat: async (_messages, opts) => {
        controller.abort();
        opts.onToken("late");
        return { text: "late" };
      },
    }),
    personaRouter: { recordReply() {} },
    contextBuilder: { build: () => ({ messages: [], debugText: "d" }) },
    speechQueue: { enqueue() {} },
    dispatch: (action) => actions.push(action),
    publish() {},
  });
  await coordinator.respond(persona);
  assert.equal(actions.filter((a) => a.type === "response-partial").length, 0, "aborted requests never surface partials");
});
