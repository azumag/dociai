// Issue #204: overlay health derivation. Pure functions over the dispatcher's public surface
// (stats() counters/scheduler counts + the bounded trace) — the health row never reaches into
// internals, and nothing here ever carries secrets: no asset handles, no paths, no raw payloads
// (spec's display requirements). The operator-facing surface is the stable health CODE plus a
// small set of numeric metrics; remediation guidance lives in the integration panel's action
// conventions, not in free-text payloads.

export const OVERLAY_HEALTH_CODES = Object.freeze({
  ASSET_REPOSITORY_UNAVAILABLE: "OVERLAY_ASSET_REPOSITORY_UNAVAILABLE",
  ASSET_MISSING: "OVERLAY_ASSET_MISSING",
  PROTOCOL_INCOMPATIBLE: "OVERLAY_PROTOCOL_INCOMPATIBLE",
  OBS_DISCONNECTED: "OVERLAY_OBS_DISCONNECTED",
  AUDIO_PLAYBACK_FAILED: "OVERLAY_AUDIO_PLAYBACK_FAILED",
  RENDERER_REJECTED: "OVERLAY_RENDERER_REJECTED",
  QUEUE_OVERFLOW: "OVERLAY_QUEUE_OVERFLOW",
  ACK_TIMEOUT: "OVERLAY_ACK_TIMEOUT",
});

/** Maps a trace/dispatcher skip-or-reject reason onto the stable health code vocabulary. Reasons
 * the resolver/scheduler/renderer already produce (asset-missing, queue-overflow, cue-expired,
 * renderer-capacity, audio-play-rejected, …) are the inputs; anything unrecognized degrades to
 * null (no specific code) rather than inventing one. */
export function overlayHealthCodeForReason(reason) {
  if (typeof reason !== "string" || !reason) return null;
  if (reason === "asset-missing" || reason === "asset-invalid") return OVERLAY_HEALTH_CODES.ASSET_MISSING;
  if (reason === "queue-overflow" || reason === "channel-busy" || reason === "parallel-limit" || reason === "renderer-capacity") return OVERLAY_HEALTH_CODES.QUEUE_OVERFLOW;
  if (reason === "audio-play-rejected" || reason === "audio-load-failed") return OVERLAY_HEALTH_CODES.AUDIO_PLAYBACK_FAILED;
  if (reason === "renderer-error" || reason === "unsupported-media" || reason === "invalid-cue") return OVERLAY_HEALTH_CODES.RENDERER_REJECTED;
  if (reason === "resolver-error") return OVERLAY_HEALTH_CODES.ASSET_REPOSITORY_UNAVAILABLE;
  return null;
}

/** Derives the operator-facing overlay health snapshot.
 * inputs (all optional, all already public shapes):
 *   - dispatcherStats: OverlayCueDispatcher.stats() — counters + scheduler counts
 *   - traceEntries: dispatcher trace list() — bounded ring of recent lifecycle entries
 *   - assetServiceAvailable: whether the Main asset service responded
 *   - obsConnected: whether at least one OBS client is currently connected
 *   - overlayRuleCount: number of configured rules containing an overlay-cue action
 * returns { status, enabled, code, metrics } — status uses the integration-health vocabulary
 * (ready/degraded/error/disabled/unknown). */
export function computeOverlayHealth({ dispatcherStats = null, traceEntries = [], assetServiceAvailable = false, obsConnected = false, overlayRuleCount = 0 } = {}) {
  const enabled = overlayRuleCount > 0;
  const metrics = {
    rules: overlayRuleCount,
    dispatched: dispatcherStats?.dispatched ?? 0,
    queued: dispatcherStats?.queued ?? 0,
    completed: dispatcherStats?.completed ?? 0,
    skipped: dispatcherStats?.skipped ?? 0,
    errors: dispatcherStats?.errors ?? 0,
    active: dispatcherStats?.activeCount ?? 0,
    queueDepth: dispatcherStats?.queuedCount ?? 0,
  };

  if (!enabled) return Object.freeze({ status: "disabled", enabled, code: null, metrics });
  if (!assetServiceAvailable) return Object.freeze({ status: "error", enabled, code: OVERLAY_HEALTH_CODES.ASSET_REPOSITORY_UNAVAILABLE, metrics });

  // the most recent terminal failure determines degradation. scan the trace backwards — it is
  // a bounded ring so this is cheap even at capacity.
  let lastFailure = null;
  for (let index = traceEntries.length - 1; index >= 0; index--) {
    const entry = traceEntries[index];
    if ((entry.phase === "skipped" || entry.phase === "error" || entry.phase === "rejected") && entry.reason) {
      lastFailure = entry;
      break;
    }
  }
  if (lastFailure) {
    const code = overlayHealthCodeForReason(lastFailure.reason);
    return Object.freeze({ status: "degraded", enabled, code, metrics: Object.freeze({ ...metrics, lastErrorReason: lastFailure.reason }) });
  }
  if (!obsConnected && metrics.dispatched === 0) {
    // nothing has ever flowed and no client is listening — worth surfacing but not an error
    return Object.freeze({ status: "unknown", enabled, code: OVERLAY_HEALTH_CODES.OBS_DISCONNECTED, metrics });
  }
  return Object.freeze({ status: "ready", enabled, code: null, metrics });
}
