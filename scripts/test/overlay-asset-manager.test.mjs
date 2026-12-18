// Issue #305: unit coverage for the standalone asset manager panel — usage scanning, byte
// formatting, filtering, delete flows (referenced rejection surfaces the service message),
// and the no-absolute-path display invariant.
import test from "node:test";
import assert from "node:assert/strict";

import { collectAssetUsage, formatBytes, renderOverlayAssetsPanel } from "../../src/settings-ui/overlay-assets-panel.js";

function fakeElement(tag = "div") {
  return {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    style: {},
    disabled: false,
    listeners: {},
    className: "",
    textContent: "",
    append(...nodes) { for (const node of nodes) this.children.push(node); },
    replaceChildren() { this.children = []; },
    setAttribute(name, value) { (this.attributes ??= {})[name] = String(value); },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    async click() { for (const fn of this.listeners.click ?? []) await fn(); },
    querySelectorAll() { return this.children.filter((child) => child.tagName === "BUTTON"); },
  };
}

const fakeDocument = { createElement: (tag) => fakeElement(tag) };

function fakeApi({ assets = [], totalBytes = 0, warnings = [], removeResult = { ok: true, value: { removed: true } } } = {}) {
  return {
    list: async () => ({ ok: true, value: { assets, totalBytes, warnings, repairCandidates: [] } }),
    import: async () => ({ ok: true, value: { cancelled: true } }),
    remove: async () => removeResult,
  };
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test("usage: scans overlay-cue actions for visual/audio assetIds, dedupes per rule", () => {
  const usage = collectAssetUsage({
    rule1: { name: "画像ルール", actions: [{ kind: "overlay-cue", cue: { visual: { assetId: "a1" }, audio: { assetId: "a2" } } }] },
    rule2: { actions: [{ kind: "overlay-cue", cue: { visual: { assetId: "a1" } } }] },
    rule3: { name: "無関係", actions: [{ kind: "template-speech" }] },
  });
  assert.deepEqual(usage.get("a1"), ["画像ルール", "rule2"]);
  assert.deepEqual(usage.get("a2"), ["画像ルール"]);
  assert.equal(usage.get("a3"), undefined);
});

test("bytes: formats across magnitudes", () => {
  assert.equal(formatBytes(500), "500 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), "1.50 GB");
});

test("panel: renders rows with usage counts and storage line; delete success refreshes", async () => {
  const container = fakeElement();
  const api = fakeApi({
    totalBytes: 1024 * 1024,
    assets: [
      { id: "a1", kind: "image", displayName: "stamp.png", mimeType: "image/png", byteLength: 100, image: { width: 32, height: 18 } },
      { id: "a2", kind: "audio", displayName: "se.wav", mimeType: "audio/wav", byteLength: 200, audio: { durationMs: 500 } },
    ],
  });
  renderOverlayAssetsPanel(container, {
    document: fakeDocument,
    api,
    eventTriggers: { r1: { name: "テストルール", actions: [{ kind: "overlay-cue", cue: { visual: { assetId: "a1" } } }] } },
  });
  await flush();
  const rows = container.children[2].children.filter((c) => c.className === "overlay-asset-row");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[2].textContent, "使用中: 1件のrule（テストルール）");
  assert.equal(rows[1].children[2].textContent, "未使用");
  assert.match(container.children[0].textContent, /storage使用量: 1\.0 MB/);
  // no absolute paths anywhere in rendered text
  const allText = JSON.stringify(container, (key, value) => (key === "listeners" ? undefined : value));
  assert.ok(!/[\\/]Users[\\/]|\/home\/|C:\\/.test(allText), "no path-shaped strings in rendered output");
  // delete flow
  await rows[1].children[3].click();
  await flush();
  assert.match(container.children[5].textContent, /削除しました/);
});

test("panel: referenced delete shows the service rejection message instead of lying about success", async () => {
  const container = fakeElement();
  const api = fakeApi({
    assets: [{ id: "a1", kind: "image", displayName: "stamp.png", byteLength: 10 }],
    removeResult: { ok: false, error: { message: "参照中のアセットは削除できません: テストルール" } },
  });
  renderOverlayAssetsPanel(container, { document: fakeDocument, api, eventTriggers: {} });
  await flush();
  const row = container.children[2].children.find((c) => c.className === "overlay-asset-row");
  await row.children[3].click();
  await flush();
  assert.match(container.children[5].textContent, /参照中のアセットは削除できません/);
});

test("panel: filter narrows rows by kind", async () => {
  const container = fakeElement();
  const api = fakeApi({
    assets: [
      { id: "a1", kind: "image", displayName: "img.png", byteLength: 1 },
      { id: "a2", kind: "audio", displayName: "snd.wav", byteLength: 1 },
    ],
  });
  renderOverlayAssetsPanel(container, { document: fakeDocument, api, eventTriggers: {} });
  await flush();
  const filterRow = container.children[1];
  const audioButton = filterRow.children.find((b) => b.dataset?.filter === "audio");
  await audioButton.click();
  await flush();
  const rows = container.children[2].children.filter((c) => c.className === "overlay-asset-row");
  assert.equal(rows.length, 1);
  assert.match(rows[0].children[0].textContent, /snd\.wav/);
});

test("panel: without the API it explains Electron-only availability and disables imports", () => {
  const container = fakeElement();
  renderOverlayAssetsPanel(container, { document: fakeDocument, api: null, eventTriggers: {} });
  const importRow = container.children[3];
  assert.ok(importRow.children.every((b) => b.disabled));
  const note = container.children[2].children[0];
  assert.match(note.textContent, /Electron 版のみ/);
});
