// Issue #203: pins the preview controller semantics (real dispatcher/scheduler/renderer reused
// against a local stage), the layout editor's pure geometry, and the enriched rule summary.
// Uses the same minimal fake DOM approach as obs-overlay-renderer.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";

import { OverlayPreviewController, createOverlayAssetResolver } from "../../src/overlay-preview/overlay-preview-controller.js";
import { placementRect } from "../../src/twitch-ui/rules/overlay-layout-editor.js";
import { summarizeActions } from "../../src/twitch-ui/rules/rule-summary.js";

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
    play() { return Promise.resolve(); },
    decode() { return Promise.resolve(); },
    animate() {
      const animation = { cancelled: false, finished: Promise.resolve(), cancel() { this.cancelled = true; } };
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

/** Fake overlay-assets preload API: every asset exists, playback handles use the production
 * dociai-asset scheme (the renderer never actually fetches in these tests because the fake
 * elements fire success events regardless of src). */
function fakeAssetsApi() {
  return {
    async getPlaybackHandle({ assetId }) {
      return { ok: true, value: { handle: `dociai-asset://${assetId}`, mimeType: assetId.includes("snd") ? "audio/mpeg" : "image/png" } };
    },
    async inspect({ assetId }) {
      const audio = assetId.includes("snd");
      return { ok: true, value: { id: assetId, mimeType: audio ? "audio/mpeg" : "image/png", ...(audio ? { audio: { durationMs: 1000 } } : { image: { width: 400, height: 200 } }) } };
    },
  };
}

function makeController({ assetsApi = fakeAssetsApi() } = {}) {
  const doc = fakeDocument();
  const stage = fakeElement("div");
  stage.clientWidth = 640;
  stage.clientHeight = 360;
  const controller = new OverlayPreviewController({ stage, document: doc, overlayAssetsApi: assetsApi });
  return { controller, doc, stage };
}

function cueConfig({ timing = { enterMs: 5, holdMs: 30, exitMs: 5 }, visual = true, audio = false } = {}) {
  return {
    ...(visual ? { visual: { assetId: "img1", x: 0.5, y: 0.5, width: 200, height: 100, anchor: "center", fit: "contain", opacity: 1, zIndex: 0 } } : {}),
    ...(audio ? { audio: { assetId: "snd1", volume: 0.8, startDelayMs: 0, fadeInMs: 0, fadeOutMs: 0 } } : {}),
    timing,
    transition: { enter: "fade", exit: "fade", easing: "ease" },
    policy: { channel: "default", mode: "queue", maxQueue: 5 },
  };
}

function prepareMedia(doc) {
  for (const element of doc.created) {
    if (element.tagName === "IMG") element.fire("load");
    if (element.tagName === "AUDIO") element.fire("canplaythrough");
  }
}

test("preview controller: a draft cue plays through the real pipeline and cleans up", async () => {
  const { controller, doc, stage } = makeController();
  const outcome = await controller.preview(cueConfig());
  assert.ok(["executed", "queued"].includes(outcome?.status), JSON.stringify(outcome));
  await sleep(3);
  prepareMedia(doc);
  await sleep(80);
  assert.equal(stage.children.length, 0, "cue root removed after natural completion");
  controller.dispose();
});

test("preview controller: unavailable without the asset service, never crashes", async () => {
  const { controller } = makeController({ assetsApi: null });
  assert.equal(controller.available, false);
  const outcome = await controller.preview(cueConfig());
  assert.equal(outcome?.status, "error");
  assert.equal(outcome?.reason, "asset-service-unavailable");
  controller.dispose();
});

test("preview controller: missing asset surfaces the resolver reason", async () => {
  const api = fakeAssetsApi();
  api.getPlaybackHandle = async () => ({ ok: true, value: null });
  const { controller } = makeController({ assetsApi: api });
  const outcome = await controller.preview(cueConfig());
  assert.equal(outcome?.status, "skipped");
  assert.equal(outcome?.reason, "asset-missing");
  controller.dispose();
});

test("preview controller: burst enqueues multiple distinct cues and stopAll clears everything", async () => {
  const { controller, doc, stage } = makeController();
  const outcomes = await controller.burst(cueConfig({ timing: { enterMs: 5, holdMs: 500, exitMs: 5 } }), 3);
  assert.equal(outcomes.length, 3);
  await sleep(3);
  prepareMedia(doc);
  await sleep(10);
  controller.stopAll();
  assert.equal(stage.children.length, 0, "stopAll tears down every playing cue");
  assert.equal(controller.renderer.state.size, 0);
  controller.dispose();
});

test("preview controller: validate() delegates to the production config validator", () => {
  const { controller } = makeController();
  const valid = controller.validate(cueConfig());
  assert.equal(valid.ok, true);
  const invalid = controller.validate({ timing: { enterMs: -5 }, policy: { channel: "", mode: "queue" } });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.issues.length > 0);
  controller.dispose();
});

test("asset resolver: playback handle + inspect metadata combine into the production shape", async () => {
  const resolver = createOverlayAssetResolver(fakeAssetsApi());
  const visual = await resolver("img1", "visual");
  assert.equal(visual.assetHandle, "dociai-asset://img1");
  assert.equal(visual.mimeType, "image/png");
  assert.equal(visual.width, 400);
  assert.equal(visual.height, 200);
  const audio = await resolver("snd1", "audio");
  assert.equal(audio.durationMs, 1000);
  const missing = await resolver("img1", "visual", );
  assert.ok(missing);
  assert.equal(createOverlayAssetResolver(null), null);
  const broken = createOverlayAssetResolver({ getPlaybackHandle: async () => ({ ok: true, value: null }) });
  assert.equal(await broken("img1", "visual"), null);
});

test("layout editor: placementRect reflects anchor translation and natural-size estimation", () => {
  const centered = placementRect({ x: 0.5, y: 0.5, width: 192, height: 108, anchor: "center" });
  assert.equal(centered.leftPercent, 50);
  assert.equal(centered.widthPercent, 10);
  assert.equal(centered.heightPercent, 10);
  assert.equal(centered.translateXPercent, -50);
  assert.equal(centered.estimated, false);
  const corner = placementRect({ x: 1, y: 0, width: 192, height: 108, anchor: "bottom-right" });
  assert.equal(corner.translateXPercent, -100);
  assert.equal(corner.translateYPercent, -100);
  const natural = placementRect({ x: 0.5, y: 0.5, anchor: "center" });
  assert.equal(natural.estimated, true, "missing width/height must show as an estimate");
});

test("rule summary: overlay-cue actions summarize media/transition/duration/policy", () => {
  const summary = summarizeActions({
    actions: [{ kind: "overlay-cue", cue: { visual: { assetId: "a" }, audio: { assetId: "b" }, timing: { enterMs: 250, holdMs: 2000, exitMs: 250 }, transition: { enter: "fade" }, policy: { mode: "queue" } } }],
  });
  assert.match(summary, /OBS演出/);
  assert.match(summary, /画像\+音声/);
  assert.match(summary, /fade/);
  assert.match(summary, /2\.5秒/);
  assert.match(summary, /queue/);
  const empty = summarizeActions({ actions: [{ kind: "overlay-cue", cue: {} }] });
  assert.match(empty, /未設定/);
});
