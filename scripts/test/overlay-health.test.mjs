// Issue #204: pins the overlay health derivation — stable codes, status vocabulary, metrics
// shape, and the secret-free contract (no paths/payloads anywhere in the output).
import test from "node:test";
import assert from "node:assert/strict";

import { computeOverlayHealth, overlayHealthCodeForReason, OVERLAY_HEALTH_CODES } from "../../src/overlay/overlay-health.js";

test("health: disabled when no overlay rules exist, regardless of service state", () => {
  const result = computeOverlayHealth({ overlayRuleCount: 0, assetServiceAvailable: false });
  assert.equal(result.status, "disabled");
  assert.equal(result.enabled, false);
  assert.equal(result.code, null);
});

test("health: asset service absence is an error with the stable repository code", () => {
  const result = computeOverlayHealth({ overlayRuleCount: 2, assetServiceAvailable: false });
  assert.equal(result.status, "error");
  assert.equal(result.code, OVERLAY_HEALTH_CODES.ASSET_REPOSITORY_UNAVAILABLE);
});

test("health: ready when service exists, nothing failed, and cues flow", () => {
  const result = computeOverlayHealth({
    overlayRuleCount: 1,
    assetServiceAvailable: true,
    obsConnected: true,
    dispatcherStats: { dispatched: 3, queued: 1, completed: 2, skipped: 0, errors: 0, activeCount: 1, queuedCount: 1 },
    traceEntries: [{ phase: "dispatched" }, { phase: "completed" }],
  });
  assert.equal(result.status, "ready");
  assert.equal(result.code, null);
  assert.equal(result.metrics.active, 1);
  assert.equal(result.metrics.dispatched, 3);
});

test("health: recent failure degrades with the mapped stable code and lastErrorReason", () => {
  const result = computeOverlayHealth({
    overlayRuleCount: 1,
    assetServiceAvailable: true,
    obsConnected: true,
    dispatcherStats: { dispatched: 2, skipped: 1, activeCount: 0, queuedCount: 0 },
    traceEntries: [{ phase: "dispatched" }, { phase: "skipped", reason: "asset-missing" }],
  });
  assert.equal(result.status, "degraded");
  assert.equal(result.code, OVERLAY_HEALTH_CODES.ASSET_MISSING);
  assert.equal(result.metrics.lastErrorReason, "asset-missing");
});

test("health: never surfaced payloads — metrics contain only numbers and short reason strings", () => {
  const result = computeOverlayHealth({
    overlayRuleCount: 1,
    assetServiceAvailable: true,
    obsConnected: true,
    dispatcherStats: { dispatched: 1, skipped: 1, activeCount: 0, queuedCount: 0 },
    traceEntries: [{ phase: "skipped", reason: "queue-overflow", assetHandle: "dociai-asset://secret", path: "/etc/passwd" }],
  });
  const serialized = JSON.stringify(result.metrics);
  assert.ok(!serialized.includes("dociai-asset"), "asset handles must never leak into metrics");
  assert.ok(!serialized.includes("/etc/passwd"), "paths must never leak into metrics");
});

test("health: reason mapping covers the failure vocabulary", () => {
  assert.equal(overlayHealthCodeForReason("asset-missing"), OVERLAY_HEALTH_CODES.ASSET_MISSING);
  assert.equal(overlayHealthCodeForReason("queue-overflow"), OVERLAY_HEALTH_CODES.QUEUE_OVERFLOW);
  assert.equal(overlayHealthCodeForReason("parallel-limit"), OVERLAY_HEALTH_CODES.QUEUE_OVERFLOW);
  assert.equal(overlayHealthCodeForReason("audio-play-rejected"), OVERLAY_HEALTH_CODES.AUDIO_PLAYBACK_FAILED);
  assert.equal(overlayHealthCodeForReason("renderer-capacity"), OVERLAY_HEALTH_CODES.QUEUE_OVERFLOW);
  assert.equal(overlayHealthCodeForReason("cue-expired"), null, "ordinary expiry is not a health degradation");
  assert.equal(overlayHealthCodeForReason(undefined), null);
});
