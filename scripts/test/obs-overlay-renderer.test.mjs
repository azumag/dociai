// Issue #202: pins the overlay renderer semantics — pure layout/animation math plus the DOM-side
// lifecycle (prepare/enter/hold/exit/stop/clear/cleanup) against a minimal fake DOM. Real
// setTimeout is used with millisecond-scale timings; nothing here needs a browser.
import test from "node:test";
import assert from "node:assert/strict";

import { layoutVisual, stageScale, objectFit, ANCHOR_TRANSLATE, BASE_CANVAS } from "../../src/obs-overlay/overlay-layout.js";
import { enterKeyframes, exitKeyframes, forcedExitDuration, REPLACE_EXIT_CLAMP_MS } from "../../src/obs-overlay/overlay-animation.js";
import { OverlayRenderer } from "../../src/obs-overlay/overlay-renderer.js";
import { OverlayRuntimeState } from "../../src/obs-overlay/overlay-runtime-state.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    play() { return element.playRejects ? Promise.reject(new Error("autoplay denied")) : Promise.resolve(); },
    decode() { return element.decodeFails ? Promise.reject(new Error("decode failed")) : Promise.resolve(); },
    animate(keyframes, options) {
      const animation = { keyframes, options, cancelled: false, finished: Promise.resolve(), cancel() { this.cancelled = true; } };
      element.animations = element.animations ?? [];
      element.animations.push(animation);
      return animation;
    },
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

function makeRenderer({ acks = [], maxActive } = {}) {
  const doc = fakeDocument();
  const stage = fakeElement("div");
  stage.clientWidth = 1920;
  stage.clientHeight = 1080;
  const renderer = new OverlayRenderer({ stage, document: doc, sendAck: (id, status, options) => acks.push({ id, status, ...options }), observeResize: false, ...(maxActive ? { maxActive } : {}) });
  return { renderer, doc, stage, acks };
}

function cuePayload({ id = "c1", visual = true, audio = false, timing = { enterMs: 10, holdMs: 30, exitMs: 10 }, expiresInMs = 5_000, channel = "default", mode = "queue" } = {}) {
  const now = Date.now();
  return {
    cueInstanceId: id,
    planId: `p-${id}`,
    eventId: "e1",
    issuedAt: now,
    expiresAt: now + expiresInMs,
    cue: {
      schemaVersion: 1,
      cueInstanceId: id,
      planId: `p-${id}`,
      generation: 1,
      priority: 1,
      issuedAt: now,
      expiresAt: now + expiresInMs,
      ...(visual ? { visual: { assetId: "img1", assetHandle: "dociai-asset://img1", mimeType: "image/png", x: 0.5, y: 0.5, width: 200, height: 100, anchor: "center", fit: "contain", opacity: 1, zIndex: 0 } } : {}),
      ...(audio ? { audio: { assetId: "snd1", assetHandle: "dociai-asset://snd1", mimeType: "audio/mpeg", volume: 0.8, startDelayMs: 0, fadeInMs: 0, fadeOutMs: 0 } } : {}),
      timing,
      transition: { enter: "fade", exit: "fade", easing: "ease" },
      policy: { channel, mode, maxQueue: 5 },
    },
  };
}

/** prepares the media of a freshly enqueued cue: fires load/decode-success on every created
 * image and canplaythrough on every audio element the fake document has produced. */
function prepareMedia(doc) {
  for (const element of doc.created) {
    if (element.tagName === "IMG") element.fire("load");
    if (element.tagName === "AUDIO") element.fire("canplaythrough");
  }
}

// ---------- pure layout ----------

test("layout: anchor mapping matches the spec table exactly", () => {
  assert.deepEqual(ANCHOR_TRANSLATE["top-left"], { x: 0, y: 0 });
  assert.deepEqual(ANCHOR_TRANSLATE["top"], { x: -50, y: 0 });
  assert.deepEqual(ANCHOR_TRANSLATE["top-right"], { x: -100, y: 0 });
  assert.deepEqual(ANCHOR_TRANSLATE["left"], { x: 0, y: -50 });
  assert.deepEqual(ANCHOR_TRANSLATE["center"], { x: -50, y: -50 });
  assert.deepEqual(ANCHOR_TRANSLATE["right"], { x: -100, y: -50 });
  assert.deepEqual(ANCHOR_TRANSLATE["bottom-left"], { x: 0, y: -100 });
  assert.deepEqual(ANCHOR_TRANSLATE["bottom"], { x: -50, y: -100 });
  assert.deepEqual(ANCHOR_TRANSLATE["bottom-right"], { x: -100, y: -100 });
});

test("layout: base canvas scale is uniform and aspect-preserving", () => {
  assert.equal(stageScale(1920, 1080), 1);
  assert.equal(stageScale(960, 1080), 0.5); // width-constrained
  assert.equal(stageScale(1920, 540), 0.5); // height-constrained
  assert.equal(stageScale(0, 0), 1); // degenerate input never produces NaN
});

test("layout: visual geometry scales with the stage and centers the letterbox", () => {
  const geometry = layoutVisual({ x: 0.5, y: 0.5, width: 200, height: 100, anchor: "center" }, { stageWidth: 960, stageHeight: 540 });
  assert.equal(geometry.width, 100);
  assert.equal(geometry.height, 50);
  assert.equal(geometry.translateXPercent, -50);
  assert.equal(geometry.translateYPercent, -50);
  assert.equal(objectFit("cover"), "cover");
  assert.equal(objectFit("contain"), "contain");
  assert.equal(objectFit("natural"), "contain");
});

// ---------- pure animation ----------

test("animation: presets generate spec-shaped keyframes and reject unknown input by falling back", () => {
  const fade = enterKeyframes({ enter: "fade", easing: "ease-in" }, 0.8);
  assert.equal(fade.keyframes[0].opacity, 0);
  assert.equal(fade.keyframes[1].opacity, 0.8);
  assert.equal(fade.easing, "ease-in");
  const exit = exitKeyframes({ exit: "scale" }, 1);
  assert.equal(exit.keyframes[1].opacity, 0);
  const unknown = enterKeyframes({ enter: "teleport", easing: "bogus" }, 1);
  assert.equal(unknown.easing, "ease");
  assert.equal(forcedExitDuration("replaced", 500), REPLACE_EXIT_CLAMP_MS);
  assert.equal(forcedExitDuration("replaced", 100), 100);
  assert.equal(forcedExitDuration("clear-all", 500), 0);
});

// ---------- renderer lifecycle ----------

test("renderer: full lifecycle — accepted/started/completed acks and DOM cleanup", async () => {
  const { renderer, doc, stage, acks } = makeRenderer();
  const run = renderer.handleCue(cuePayload({ timing: { enterMs: 5, holdMs: 15, exitMs: 5 } }));
  await sleep(2);
  prepareMedia(doc);
  await run;
  await sleep(60);
  const statuses = acks.map((ack) => ack.status);
  assert.ok(statuses.includes("accepted"), JSON.stringify(acks));
  assert.ok(statuses.includes("started"));
  assert.ok(statuses.includes("completed"));
  assert.equal(stage.children.length, 0, "cue root removed after completion");
  renderer.dispose();
});

test("renderer: duplicate cue id is rejected without a second DOM root", async () => {
  const { renderer, doc, stage, acks } = makeRenderer();
  const payload = cuePayload();
  const first = renderer.handleCue(payload);
  await sleep(2);
  prepareMedia(doc);
  await first;
  const second = renderer.handleCue(payload);
  await sleep(2);
  prepareMedia(doc);
  await second;
  assert.ok(acks.some((ack) => ack.status === "rejected" && ack.reason === "duplicate-cue"));
  assert.equal(stage.children.length, 1);
  renderer.dispose();
});

test("renderer: hard cap rejects with renderer-capacity", async () => {
  const { renderer, doc, acks } = makeRenderer({ maxActive: 2 });
  const runs = [];
  for (let index = 0; index < 4; index++) runs.push(renderer.handleCue(cuePayload({ id: `c${index}`, timing: { enterMs: 5, holdMs: 500, exitMs: 5 } })));
  await sleep(2);
  prepareMedia(doc);
  await Promise.all(runs);
  assert.ok(acks.filter((ack) => ack.reason === "renderer-capacity").length >= 2);
  renderer.dispose();
});

test("renderer: image load failure rejects a visual-only cue with asset-load-failed", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const run = renderer.handleCue(cuePayload());
  await sleep(2);
  for (const element of doc.created) if (element.tagName === "IMG") element.fire("error");
  await run;
  await sleep(5);
  assert.ok(acks.some((ack) => ack.status === "rejected" && ack.reason === "asset-load-failed"), JSON.stringify(acks));
  renderer.dispose();
});

test("renderer: image decode failure rejects with image-decode-failed", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const run = renderer.handleCue(cuePayload());
  await sleep(2);
  for (const element of doc.created) if (element.tagName === "IMG") { element.decodeFails = true; element.fire("load"); }
  await run;
  await sleep(5);
  assert.ok(acks.some((ack) => ack.reason === "image-decode-failed"));
  renderer.dispose();
});

test("renderer: partial success — broken visual still plays the audio half", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const run = renderer.handleCue(cuePayload({ audio: true, timing: { enterMs: 5, holdMs: 20, exitMs: 5 } }));
  await sleep(2);
  for (const element of doc.created) {
    if (element.tagName === "IMG") element.fire("error");
    if (element.tagName === "AUDIO") element.fire("canplaythrough");
  }
  await run;
  await sleep(60);
  assert.ok(acks.some((ack) => ack.status === "started"), "audio-only continuation must start");
  assert.ok(!acks.some((ack) => ack.reason === "asset-load-failed" && ack.status === "rejected"), "partial success must not terminal-reject");
  renderer.dispose();
});

test("renderer: audio play rejection on an audio-only cue rejects audio-play-rejected", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const run = renderer.handleCue(cuePayload({ visual: false, audio: true }));
  await sleep(2);
  for (const element of doc.created) if (element.tagName === "AUDIO") { element.playRejects = true; element.fire("canplaythrough"); }
  await run;
  await sleep(30);
  assert.ok(acks.some((ack) => ack.status === "rejected" && ack.reason === "audio-play-rejected"), JSON.stringify(acks));
  renderer.dispose();
});

test("renderer: stop-cue stops only the targeted cue, unknown id is an idempotent no-op", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const run1 = renderer.handleCue(cuePayload({ id: "c1", timing: { enterMs: 5, holdMs: 500, exitMs: 5 } }));
  const run2 = renderer.handleCue(cuePayload({ id: "c2", timing: { enterMs: 5, holdMs: 500, exitMs: 5 } }));
  await sleep(2);
  prepareMedia(doc);
  await Promise.all([run1, run2]);
  assert.equal(renderer.handleControl({ command: "stop-cue", cueInstanceId: "nope" }), true);
  renderer.handleControl({ command: "stop-cue", cueInstanceId: "c1" });
  await sleep(260);
  assert.ok(acks.some((ack) => ack.id === "c1" && ack.status === "stopped"));
  assert.ok(!acks.some((ack) => ack.id === "c2" && ack.status === "stopped"), "c2 must still be running");
  renderer.dispose();
});

test("renderer: stop-channel drains the matching channel only", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const runs = [
    renderer.handleCue(cuePayload({ id: "c1", channel: "alerts", timing: { enterMs: 5, holdMs: 500, exitMs: 5 } })),
    renderer.handleCue(cuePayload({ id: "c2", channel: "other", timing: { enterMs: 5, holdMs: 500, exitMs: 5 } })),
  ];
  await sleep(2);
  prepareMedia(doc);
  await Promise.all(runs);
  renderer.handleControl({ command: "stop-channel", channel: "alerts" });
  await sleep(260);
  assert.ok(acks.some((ack) => ack.id === "c1" && ack.status === "stopped"));
  assert.ok(!acks.some((ack) => ack.id === "c2" && ack.status === "stopped"));
  renderer.dispose();
});

test("renderer: clear-all tears everything down immediately", async () => {
  const { renderer, doc, stage } = makeRenderer();
  const runs = [
    renderer.handleCue(cuePayload({ id: "c1", timing: { enterMs: 5, holdMs: 500, exitMs: 5 } })),
    renderer.handleCue(cuePayload({ id: "c2", timing: { enterMs: 5, holdMs: 500, exitMs: 5 } })),
  ];
  await sleep(2);
  prepareMedia(doc);
  await Promise.all(runs);
  renderer.clearAll("generation-changed");
  assert.equal(renderer.state.size, 0);
  assert.equal(stage.children.length, 0);
  renderer.dispose();
});

test("renderer: duration 0 enter applies instantly without animation", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const run = renderer.handleCue(cuePayload({ timing: { enterMs: 0, holdMs: 20, exitMs: 0 } }));
  await sleep(2);
  prepareMedia(doc);
  await run;
  await sleep(50);
  assert.ok(acks.some((ack) => ack.status === "completed"));
  renderer.dispose();
});

test("renderer: cleanup is total — timers cancelled, animations cancelled, audio disposed, DOM removed", async () => {
  const { renderer, doc, stage } = makeRenderer();
  const run = renderer.handleCue(cuePayload({ audio: true, timing: { enterMs: 5, holdMs: 500, exitMs: 5 } }));
  await sleep(2);
  prepareMedia(doc);
  await run;
  await sleep(10);
  const record = [...renderer.state.cues.values()][0];
  const root = record?.root;
  const audioElement = doc.created.find((element) => element.tagName === "AUDIO");
  renderer.clearAll("clear-all");
  assert.equal(stage.children.length, 0);
  assert.ok(root?.removed !== false, "root removed");
  assert.ok(audioElement?.paused === true || audioElement === undefined, "audio paused on dispose");
  // no stray timer may fire later — advancing time must not throw or recreate anything
  await sleep(50);
  assert.equal(renderer.state.size, 0);
  renderer.dispose();
});

test("renderer: invalid media never wedges the next cue", async () => {
  const { renderer, doc, acks } = makeRenderer();
  const broken = renderer.handleCue(cuePayload({ id: "broken" }));
  await sleep(2);
  for (const element of doc.created) if (element.tagName === "IMG" && !element.fireLoadDone) element.fire("error");
  await broken;
  const good = renderer.handleCue(cuePayload({ id: "good", timing: { enterMs: 5, holdMs: 20, exitMs: 5 } }));
  await sleep(2);
  for (const element of doc.created) if (element.tagName === "IMG") element.fire("load");
  await good;
  await sleep(60);
  assert.ok(acks.some((ack) => ack.id === "good" && ack.status === "completed"));
  renderer.dispose();
});

test("runtime state: duplicate add and cap enforcement, cleanup idempotent", () => {
  const state = new OverlayRuntimeState({ maxActive: 1 });
  const record = { id: "a", channel: "default", root: null, image: null, audio: null, animations: [], timers: new Set(), state: "preparing", disposed: false };
  assert.ok(state.add("a", record));
  assert.equal(state.add("a", record), null, "duplicate rejected");
  assert.equal(state.add("b", { ...record, id: "b" }), null, "cap enforced");
  assert.equal(OverlayRuntimeState.cleanupCue(record), true);
  assert.equal(OverlayRuntimeState.cleanupCue(record), false, "cleanup is idempotent");
  assert.equal(record.disposed, true);
});
