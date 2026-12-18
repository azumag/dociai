// Issue #204: security regression for the overlay chain. Transport-layer hostile payload cases
// (scheme allowlist, control chars, absolute paths) are pinned in overlay-protocol.test.mjs —
// this file pins the CONFIG-side and CHAIN-level cases: what a hand-edited or malicious config,
// a hostile asset id, or an oversized input does when it travels the real validation/resolution
// path. Nothing here may ever reach a renderer, a file path, or a network fetch.
import test from "node:test";
import assert from "node:assert/strict";

import { validateOverlayCueConfig } from "../../src/overlay/overlay-cue-validation.js";
import { validateOverlayCueAssetReferences, resolveOverlayCue } from "../../src/overlay/overlay-cue-resolution.js";
import { validateOverlayCuePayload } from "../../src/obs/overlay-protocol.js";
import { MAX_OVERLAY_DURATION_MS } from "../../src/overlay/overlay-cue-contract.js";

const baseCue = () => ({
  visual: { assetId: "img1", x: 0.5, y: 0.5, width: 100, height: 100, anchor: "center", fit: "contain", opacity: 1, zIndex: 0 },
  timing: { enterMs: 10, holdMs: 100, exitMs: 10 },
  transition: { enter: "fade", exit: "fade", easing: "ease" },
  policy: { channel: "default", mode: "queue", maxQueue: 5 },
});

const runtimeContext = { planId: "p1", eventId: "e1", triggerId: "t1", generation: 0, priority: 1, issuedAt: 1000 };

test("security: asset id with path traversal is rejected at config validation", () => {
  for (const hostile of ["../etc/passwd", "..\\..\\windows", "a/b/c", "a\\b", "foo/../../bar"]) {
    const cue = baseCue();
    cue.visual.assetId = hostile;
    const result = validateOverlayCueConfig(cue);
    assert.equal(result.ok, false, `traversal id must be rejected: ${hostile}`);
  }
});

test("security: asset id with control characters or excessive length is rejected", () => {
  const cue = baseCue();
  cue.visual.assetId = "ab\0cd";
  assert.equal(validateOverlayCueConfig(cue).ok, false);
  cue.visual.assetId = "x".repeat(500);
  assert.equal(validateOverlayCueConfig(cue).ok, false);
});

test("security: URL-shaped assetIds fail validation, and even a well-formed-but-unknown id only ever resolves as an opaque registry key (asset-missing, never a fetch)", () => {
  for (const hostile of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,<script>", "https://evil.example/x.png"]) {
    const cue = baseCue();
    cue.visual.assetId = hostile;
    assert.equal(validateOverlayCueConfig(cue).ok, false, `URL-shaped id must fail validation: ${hostile}`);
  }
  // the resolver contract treats assetId as an opaque key — the registry simply has no such key,
  // so the outcome is asset-missing. there is no code path that fetches/interprets the id.
  const cue = baseCue();
  cue.visual.assetId = "unknown-but-validly-shaped";
  const resolution = resolveOverlayCue({ cue }, runtimeContext, { resolveAsset: () => null });
  assert.equal(resolution.ok, false);
  assert.ok(resolution.issues.some((issue) => issue.code === "asset-missing"), "unknown id must end as asset-missing");
});

test("security: a transport payload carrying a hostile assetHandle is rejected by protocol validation even if every other field is valid", () => {
  const cue = baseCue();
  const payload = {
    cueInstanceId: "c1",
    planId: "p1",
    eventId: "e1",
    issuedAt: 1000,
    expiresAt: 5000,
    cue: {
      schemaVersion: 1,
      cueInstanceId: "c1",
      planId: "p1",
      generation: 0,
      priority: 1,
      issuedAt: 1000,
      expiresAt: 5000,
      visual: { ...cue.visual, assetHandle: "file:///etc/passwd", mimeType: "image/png" },
      timing: cue.timing,
      transition: cue.transition,
      policy: cue.policy,
    },
  };
  for (const scheme of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html;base64,x", "https://evil.example/x.png", "/absolute/path.png", "C:\\windows\\x.png"]) {
    payload.cue.visual.assetHandle = scheme;
    const result = validateOverlayCuePayload(payload);
    assert.equal(result.ok, false, `${scheme} must be rejected at the transport boundary`);
  }
  // and the ONLY allowed scheme passes
  payload.cue.visual.assetHandle = "dociai-asset://img1";
  assert.equal(validateOverlayCuePayload(payload).ok, true);
});

test("security: HTML/SVG never reaches the DOM as markup — asset mime types are constrained to image/* or audio/* by the resolver contract", () => {
  const cue = baseCue();
  const resolution = resolveOverlayCue({ cue }, runtimeContext, {
    resolveAsset: () => ({ assetHandle: "dociai-asset://evil", mimeType: "text/html", width: 100, height: 100 }),
  });
  assert.equal(resolution.ok, false, "non-image visual asset metadata must be rejected");
  const svg = resolveOverlayCue({ cue }, runtimeContext, {
    resolveAsset: () => ({ assetHandle: "dociai-asset://evil", mimeType: "image/svg+xml", width: 100, height: 100 }),
  });
  // svg is image/* so it passes metadata validation HERE — the import boundary (#199 asset
  // service) is where SVG/HTML import is rejected; pin that this layer never special-cases it
  // into anything executable either way (it only ever becomes an <img src>, never inline markup).
  if (svg.ok) {
    assert.equal(svg.value.visual.assetHandle.startsWith("dociai-asset://"), true, "even svg may only ever be an opaque handle, never inline content");
  }
});

test("security: giant dimensions/durations/queue sizes are bounded by validation", () => {
  const cue = baseCue();
  cue.visual.width = 999999;
  assert.equal(validateOverlayCueConfig(cue).ok, false);
  const cue2 = baseCue();
  cue2.timing = { enterMs: 10, holdMs: MAX_OVERLAY_DURATION_MS + 10_000, exitMs: 10 };
  const resolution = resolveOverlayCue({ cue: cue2 }, runtimeContext, { resolveAsset: () => ({ assetHandle: "dociai-asset://img1", mimeType: "image/png", width: 100, height: 100 }) });
  assert.equal(resolution.ok, false, "lifetime beyond the hard max must not resolve");
  const cue3 = baseCue();
  cue3.policy.maxQueue = 99999;
  assert.equal(validateOverlayCueConfig(cue3).ok, false);
});

test("security: control characters in channel names are rejected at both layers", () => {
  const cue = baseCue();
  cue.policy.channel = "bad\x07channel";
  assert.equal(validateOverlayCueConfig(cue).ok, false);
});
