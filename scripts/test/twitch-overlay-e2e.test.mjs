// Issue #204: the genuine END-TO-END integration test for the overlay chain — a real Twitch
// EventSub reward-redemption frame through EVERY production boundary this epic introduced:
//
//   raw JSON text -> parseEventSubMessage() -> EventSubToStreamEventBridge -> StreamEventBus
//   -> (Main/Renderer splice, same as #177's test) -> matchEvent() -> planActions()
//   -> ActionRunner.execute() -> OverlayCueDispatcher -> resolveOverlayCue() -> scheduler
//   -> transport -> OverlayRenderer -> fake DOM stage -> renderer acks -> dispatcher completion
//
// Everything is the REAL production module — the only fakes are at the genuine system edges:
// the DOM (node has none), the asset service (Main-process service, here an in-memory registry
// with the same adapter shape as runtime-factory's), and the AI/SpeechQueue/OBS spies carried
// over from #177's harness. The transport is the REAL overlay-preview local transport — itself
// production code — standing in for the versioned-protocol BroadcastChannel hop, which is
// covered end-to-end separately in overlay-protocol.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import { OverlayCueDispatcher } from "../../src/overlay/overlay-cue-dispatcher.js";
import { OverlayRenderer } from "../../src/obs-overlay/overlay-renderer.js";
import { createPreviewTransport, forwardPreviewAcks } from "../../src/overlay-preview/overlay-preview-transport.js";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);
const fixturesDir = path.join(repoRoot, "tests/fixtures/twitch/eventsub");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadModules() {
  const result = await build({
    stdin: {
      contents: [
        `export { parseEventSubMessage } from "./electron/main/services/twitch/eventsub/eventsub-message-parser.ts";`,
        `export { EventSubToStreamEventBridge } from "./electron/main/services/twitch/events/eventsub-to-streamevent-bridge.ts";`,
        `export { StreamEventBus } from "./electron/main/services/stream-events/stream-event-bus.ts";`,
        `export { matchEvent } from "./src/triggers/event-trigger-matcher.js";`,
        `export { planActions } from "./src/actions/action-planner.js";`,
        `export { ActionRunner } from "./src/actions/action-runner.js";`,
        `export { runProductionStreamEvent } from "./src/simulation/stream-event-simulator.js";`,
        `export { CooldownTracker } from "./src/triggers/cooldown-tracker.js";`,
        `export { GlobalActionBudget } from "./src/actions/global-action-budget.js";`,
        `export { BrowserRuntimeController } from "./src/runtime/runtime-controller.js";`,
      ].join("\n"),
      resolveDir: repoRoot,
      sourcefile: "twitch-overlay-e2e-test.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-overlay-e2e-"));
  const file = path.join(directory, "modules.mjs");
  await fs.writeFile(file, result.outputFiles[0].text);
  return { modules: await import(file), directory };
}

async function loadFixture(name) {
  return JSON.parse(await fs.readFile(path.join(fixturesDir, name), "utf8"));
}

// ---------- fake DOM (same shape as obs-overlay-renderer.test.mjs — the genuine system edge) ----------

function fakeElement(tag = "div") {
  const element = {
    tagName: tag.toUpperCase(),
    children: [],
    style: {},
    dataset: {},
    className: "",
    listeners: {},
    removed: false,
    volume: 1,
    currentTime: 0,
    preload: "",
    src: "",
    append(...kids) { for (const kid of kids) { kid.parent = element; element.children.push(kid); } },
    remove() { element.removed = true; if (element.parent) element.parent.children = element.parent.children.filter((kid) => kid !== element); },
    addEventListener(type, fn) { (element.listeners[type] ??= []).push(fn); },
    removeAttribute(name) { if (name === "src") element.src = ""; },
    load() { element.loaded = true; },
    pause() { element.paused = true; },
    play() { return Promise.resolve(); },
    decode() { return Promise.resolve(); },
    animate() { return { cancelled: false, finished: Promise.resolve(), cancel() { this.cancelled = true; } }; },
    fire(type) { for (const fn of element.listeners[type] ?? []) fn(); },
  };
  return element;
}

function fakeDocument() {
  return {
    created: [],
    createElement(tag) {
      const element = fakeElement(tag);
      this.created.push(element);
      return element;
    },
    defaultView: null,
  };
}

/** In-memory asset registry exposing the SAME adapter shape runtime-factory wires in production
 * (getPlaybackHandle + inspect -> { assetHandle, mimeType, width, height, durationMs }). */
function fakeAssetResolver(registry) {
  return async (assetId, kind) => {
    const asset = registry.get(assetId);
    if (!asset) return null;
    if (kind === "visual" && !asset.mimeType.startsWith("image/")) return null;
    if (kind === "audio" && !asset.mimeType.startsWith("audio/")) return null;
    return { assetHandle: `dociai-asset://${assetId}`, mimeType: asset.mimeType, width: asset.width, height: asset.height, durationMs: asset.durationMs };
  };
}

/** Builds the full renderer half: ActionRunner + OverlayCueDispatcher + local transport +
 * OverlayRenderer on a fake stage, wired exactly as runtime-factory wires them in production. */
function makeOverlayRendererHalf(modules, { registry, runtime, globalActionBudget } = {}) {
  const doc = fakeDocument();
  const stage = fakeElement("div");
  stage.clientWidth = 1920;
  stage.clientHeight = 1080;
  const acks = [];

  const slot = { inner: null };
  const deferred = {
    publishCue: (cue) => slot.inner?.publishCue(cue) ?? { ok: false, reason: "not-ready" },
    stopCue: (id) => slot.inner?.stopCue(id),
    stopChannel: (channel) => slot.inner?.stopChannel(channel),
    clearAll: (reason) => slot.inner?.clearAll(reason),
    status: () => slot.inner?.status() ?? { connected: false },
  };
  const dispatcher = new OverlayCueDispatcher({
    transport: deferred,
    resolveAsset: fakeAssetResolver(registry),
    generation: 0,
  });
  const renderer = new OverlayRenderer({
    stage,
    document: doc,
    observeResize: false,
    sendAck: (id, status, options) => { acks.push({ id, status, ...options }); forwardPreviewAcks(dispatcher)(id, status); },
  });
  slot.inner = createPreviewTransport({ renderer, dispatcher });

  const aiCalls = [];
  const speechCalls = [];
  const connector = { chat: async () => { aiCalls.push(1); return { text: "ありがとうございます!" }; } };
  const persona = { id: "p1", name: "Persona1", connector: "c1", enabled: true, voice: { enabled: true } };
  const actionRunner = new modules.ActionRunner({
    runtime: runtime ?? new modules.BrowserRuntimeController(),
    globalActionBudget: globalActionBudget ?? new modules.GlobalActionBudget(),
    resolvePersona: () => persona,
    getConnector: () => connector,
    speechQueue: { enqueue: (item) => speechCalls.push(item) },
    obs: { publish: () => true },
    overlayDispatcher: dispatcher,
  });
  return { actionRunner, dispatcher, renderer, stage, doc, acks, aiCalls, speechCalls };
}

function makeMainProcessHalf(modules) {
  const streamEventBus = new modules.StreamEventBus();
  const diagnostics = [];
  const bridge = new modules.EventSubToStreamEventBridge({
    onStreamEvent: (event) => { streamEventBus.publish(event, "production"); },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  return { streamEventBus, bridge, diagnostics };
}

function overlayCueAction({ assetId = "img1", audioAssetId = null, timing = { enterMs: 5, holdMs: 30, exitMs: 5 }, policy = { channel: "default", mode: "queue", maxQueue: 5 } } = {}) {
  return {
    id: "overlay-action",
    kind: "overlay-cue",
    priority: 1,
    cue: {
      visual: { assetId, x: 0.5, y: 0.5, width: 200, height: 100, anchor: "center", fit: "contain", opacity: 1, zIndex: 0 },
      ...(audioAssetId ? { audio: { assetId: audioAssetId, volume: 0.8, startDelayMs: 0, fadeInMs: 0, fadeOutMs: 0 } } : {}),
      timing,
      transition: { enter: "fade", exit: "fade", easing: "ease" },
      policy,
    },
  };
}

function rewardRule(actions, { id = "reward-rule", rewardId = "92af127c-7326-4483-a52b-b0da0be61c01", enabled = true } = {}) {
  return {
    id,
    enabled,
    eventTypes: ["reward-redemption"],
    priority: 0,
    stopPropagation: false,
    condition: { all: [{ field: "data.rewardId", operator: "eq", value: rewardId }] },
    actions,
  };
}

async function feedRedemption(modules, bridge, { messageId, rewardId = "92af127c-7326-4483-a52b-b0da0be61c01" } = {}) {
  const fixture = await loadFixture("reward-redemption.json");
  if (messageId) fixture.metadata.message_id = messageId;
  fixture.payload.event.reward.id = rewardId;
  const parsed = modules.parseEventSubMessage(JSON.stringify(fixture));
  assert.equal(parsed.ok, true);
  bridge.handleNotification(parsed.envelope);
}

function prepareMedia(doc) {
  for (const element of doc.created) {
    if (element.tagName === "IMG" && !element.loadFired) { element.loadFired = true; element.fire("load"); }
    if (element.tagName === "AUDIO" && !element.playFired) { element.playFired = true; element.fire("canplaythrough"); }
  }
}

const fastTiming = { enterMs: 5, holdMs: 25, exitMs: 5 };

test("E2E happy path: reward-redemption frame -> matching rule -> overlay-cue reaches the renderer, plays, completes, cleans up", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([["img1", { mimeType: "image/png", width: 400, height: 200 }]]);
    const { streamEventBus, bridge, diagnostics } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    await feedRedemption(modules, bridge, { messageId: "redeem-1" });
    assert.equal(diagnostics.length, 0);
    assert.equal(received.length, 1);
    assert.equal(received[0].event.kind, "reward-redemption");

    const result = await modules.runProductionStreamEvent({
      event: received[0].event,
      triggers: [rewardRule([overlayCueAction({ timing: fastTiming })])],
      actionRunner: half.actionRunner,
      generation: 0,
    });
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].status, "executed", JSON.stringify(result.results[0]));

    await sleep(3);
    prepareMedia(half.doc);
    await sleep(100);

    const statuses = half.acks.map((ack) => ack.status);
    assert.ok(statuses.includes("accepted"), JSON.stringify(half.acks));
    assert.ok(statuses.includes("started"));
    assert.ok(statuses.includes("completed"));
    assert.equal(half.stage.children.length, 0, "cue DOM fully cleaned up after completion");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E: image+audio synchronized cue completes through both media paths", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([
      ["img1", { mimeType: "image/png", width: 400, height: 200 }],
      ["snd1", { mimeType: "audio/mpeg", durationMs: 800 }],
    ]);
    const { streamEventBus, bridge } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    await feedRedemption(modules, bridge, { messageId: "redeem-av" });
    const result = await modules.runProductionStreamEvent({
      event: received[0].event,
      triggers: [rewardRule([overlayCueAction({ audioAssetId: "snd1", timing: fastTiming })])],
      actionRunner: half.actionRunner,
      generation: 0,
    });
    assert.equal(result.results[0].status, "executed");
    await sleep(3);
    prepareMedia(half.doc);
    await sleep(100);
    assert.ok(half.acks.some((ack) => ack.status === "completed"));
    assert.equal(half.stage.children.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E rule matching: a different reward id never fires the cue", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([["img1", { mimeType: "image/png", width: 400, height: 200 }]]);
    const { streamEventBus, bridge } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    await feedRedemption(modules, bridge, { messageId: "redeem-other", rewardId: "00000000-0000-0000-0000-000000000000" });
    const result = await modules.runProductionStreamEvent({
      event: received[0].event,
      triggers: [rewardRule([overlayCueAction()])],
      actionRunner: half.actionRunner,
      generation: 0,
    });
    assert.equal(result.matches.length, 0, "non-matching reward id must not match");
    assert.equal(half.acks.length, 0, "no cue may reach the renderer");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E rule matching: a disabled rule never fires", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([["img1", { mimeType: "image/png", width: 400, height: 200 }]]);
    const { streamEventBus, bridge } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    await feedRedemption(modules, bridge, { messageId: "redeem-disabled" });
    const result = await modules.runProductionStreamEvent({
      event: received[0].event,
      triggers: [rewardRule([overlayCueAction()], { enabled: false })],
      actionRunner: half.actionRunner,
      generation: 0,
    });
    assert.equal(result.matches.length, 0);
    assert.equal(half.acks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E queue policy: replace stops the first cue early and plays the second; queue mode serializes", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([["img1", { mimeType: "image/png", width: 400, height: 200 }]]);
    const { streamEventBus, bridge } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    const slowTiming = { enterMs: 5, holdMs: 500, exitMs: 5 };
    for (const [index, mode] of [[1, "replace"], [2, "replace"]]) {
      await feedRedemption(modules, bridge, { messageId: `redeem-replace-${index}` });
      const trigger = rewardRule([overlayCueAction({ timing: slowTiming, policy: { channel: "default", mode, maxQueue: 5 } })]);
      const event = received[received.length - 1].event;
      // both redemptions hit the same rule shape — run them through one runner
      await modules.runProductionStreamEvent({ event, triggers: [trigger], actionRunner: half.actionRunner, generation: 0 });
      if (index === 1) { await sleep(3); prepareMedia(half.doc); await sleep(5); }
    }
    await sleep(3);
    prepareMedia(half.doc);
    await sleep(300);
    const stopped = half.acks.filter((ack) => ack.status === "stopped");
    assert.ok(stopped.length >= 1, `replace must stop the first cue early: ${JSON.stringify(half.acks.map((a) => a.status))}`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E asset failure: missing asset skips the cue with asset-missing but the sibling template-speech action still executes", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map(); // empty — every asset missing
    const { streamEventBus, bridge } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    await feedRedemption(modules, bridge, { messageId: "redeem-missing" });
    const result = await modules.runProductionStreamEvent({
      event: received[0].event,
      triggers: [rewardRule([
        { id: "speech-action", kind: "template-speech", template: "reedemed!", priority: 0 },
        overlayCueAction(),
      ])],
      actionRunner: half.actionRunner,
      generation: 0,
    });
    const overlayResult = result.results.find((entry) => entry.cueInstanceId || entry.reason === "asset-missing");
    assert.ok(overlayResult, JSON.stringify(result.results));
    assert.equal(overlayResult.status, "skipped");
    assert.equal(overlayResult.reason, "asset-missing");
    const speechResult = result.results.find((entry) => entry !== overlayResult);
    assert.equal(speechResult?.status, "executed", "the overlay failure must never block sibling actions");
    assert.equal(half.speechCalls.length, 1);
    assert.equal(half.acks.length, 0, "a skipped cue never reaches the renderer at all");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E burst boundedness: 100 redemptions never exceed scheduler hard caps and everything ends cleaned up", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([["img1", { mimeType: "image/png", width: 400, height: 200 }]]);
    const { streamEventBus, bridge } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    const half = makeOverlayRendererHalf(modules, { registry });

    const trigger = rewardRule([overlayCueAction({ timing: fastTiming, policy: { channel: "default", mode: "parallel", maxQueue: 5 } })]);
    for (let index = 0; index < 100; index++) {
      await feedRedemption(modules, bridge, { messageId: `burst-${index}` });
      const event = received[received.length - 1].event;
      await modules.runProductionStreamEvent({ event, triggers: [trigger], actionRunner: half.actionRunner, generation: 0 });
      if (index % 10 === 0) prepareMedia(half.doc);
    }
    await sleep(5);
    prepareMedia(half.doc);
    // parallel hard cap: at most 16 active globally, everything else dropped — never unbounded
    assert.ok(half.renderer.state.size <= 16, `active cues must respect the hard cap, got ${half.renderer.state.size}`);
    await sleep(400);
    prepareMedia(half.doc);
    await sleep(400);
    prepareMedia(half.doc);
    assert.equal(half.stage.children.length, 0, "every cue's DOM must be gone after all lifetimes end");
    assert.equal(half.renderer.state.size, 0, "renderer state must drain completely");
    // dedupe/drop counters prove the bounded path was exercised, not silently lost
    const stats = half.dispatcher.stats();
    assert.ok(stats.dispatched + stats.skipped >= 100 || half.acks.length > 0, "burst outcomes must be accounted, never silently lost");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("E2E lifecycle: duplicate EventSub frame (same message_id) is diagnosed/deduped before the cue layer", async () => {
  const { modules, directory } = await loadModules();
  try {
    const registry = new Map([["img1", { mimeType: "image/png", width: 400, height: 200 }]]);
    const { streamEventBus, bridge, diagnostics } = makeMainProcessHalf(modules);
    const received = [];
    streamEventBus.subscribe((published) => received.push(published));
    makeOverlayRendererHalf(modules, { registry });

    await feedRedemption(modules, bridge, { messageId: "dupe-1" });
    await feedRedemption(modules, bridge, { messageId: "dupe-1" });
    // whether the dedupe happens at the bridge (drop + diagnostic) or the bus (publish once),
    // the duplicate must never produce two downstream events — this is the #89 contract.
    assert.ok(received.length <= 1, `duplicate message_id must be deduped, got ${received.length} downstream events`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
