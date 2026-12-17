// issue #246: 差分なしconfig適用スキップ判定 (src/app/config-apply-decision.js) のunit test。
import assert from "node:assert/strict";
import test from "node:test";
import { shouldSkipConfigApply } from "../../src/app/config-apply-decision.js";

const base = { connectors: {}, personas: [{ id: "p1" }], triggers: {}, news: { enabled: true, maxItems: 3 } };

test("同一configかつruntime稼働中ならスキップする", () => {
  assert.equal(shouldSkipConfigApply({ currentConfig: base, nextConfig: structuredClone(base), runtimeRunning: true }), true);
});

test("key順序が違ってもcanonical形では同一視する", () => {
  const reordered = { triggers: {}, personas: [{ id: "p1" }], news: { enabled: true, maxItems: 3 }, connectors: {} };
  assert.equal(shouldSkipConfigApply({ currentConfig: base, nextConfig: reordered, runtimeRunning: true }), true);
});

test("差分があればスキップしない", () => {
  const changed = structuredClone(base);
  changed.news.maxItems = 5;
  assert.equal(shouldSkipConfigApply({ currentConfig: base, nextConfig: changed, runtimeRunning: true }), false);
});

test("起動直後 (currentConfig無し) はスキップしない", () => {
  assert.equal(shouldSkipConfigApply({ currentConfig: null, nextConfig: base, runtimeRunning: true }), false);
});

test("runtime停止中はスキップしない — 停止したruntimeを差分なしで放置しない", () => {
  assert.equal(shouldSkipConfigApply({ currentConfig: base, nextConfig: structuredClone(base), runtimeRunning: false }), false);
});

test("secret keyは比較対象外 (secretは別経路管理のため)", () => {
  const withKey = structuredClone(base);
  withKey.connectors = { twicas: { apiKey: "xxx" } };
  const withOtherKey = structuredClone(base);
  withOtherKey.connectors = { twicas: { apiKey: "yyy" } };
  assert.equal(shouldSkipConfigApply({ currentConfig: withKey, nextConfig: withOtherKey, runtimeRunning: true }), true);
});
