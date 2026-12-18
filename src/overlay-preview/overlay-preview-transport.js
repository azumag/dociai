// Issue #203: preview transport — the LOCAL counterpart of obs-bridge's BroadcastChannel
// transport. The preview never leaves the editor window: cues are handed straight to the
// in-page OverlayRenderer, and renderer acks are looped back into the dispatcher's completion
// path so queue promotion behaves exactly like production. Nothing here can reach the production
// OBS surface — there is no broadcast, no shared channel, no targetClientId to misuse; the
// isolation is structural rather than a flag.
export function createPreviewTransport({ renderer, dispatcher, log = () => {} }) {
  return {
    publishCue(cue) {
      try {
        // same payload shape as the production obs transport: identity/timing denormalized at the
        // top level, the full resolved cue nested under `cue` — the renderer consumes exactly
        // this shape, so preview and production exercise the same code path end to end.
        renderer.handleCue({
          cueInstanceId: cue.cueInstanceId,
          planId: cue.planId,
          eventId: cue.eventId,
          issuedAt: cue.issuedAt,
          expiresAt: cue.expiresAt,
          cue: {
            schemaVersion: cue.schemaVersion,
            cueInstanceId: cue.cueInstanceId,
            planId: cue.planId,
            generation: cue.generation,
            priority: cue.priority,
            issuedAt: cue.issuedAt,
            expiresAt: cue.expiresAt,
            ...(cue.visual ? { visual: { ...cue.visual } } : {}),
            ...(cue.audio ? { audio: { ...cue.audio } } : {}),
            timing: { ...cue.timing },
            transition: { ...cue.transition },
            policy: { ...cue.policy },
          },
        });
      } catch (error) {
        log("preview transport publish failed", error);
        return { ok: false, reason: "preview-transport-error" };
      }
      return { ok: true };
    },
    stopCue(cueInstanceId) {
      renderer.handleControl({ command: "stop-cue", cueInstanceId, reason: "stopped" });
      return true;
    },
    stopChannel(channel) {
      renderer.handleControl({ command: "stop-channel", channel });
      return true;
    },
    clearAll(reason = "clear-all") {
      renderer.clearAll(reason);
      return true;
    },
    status() {
      return { connected: true };
    },
  };
}

/** Wires renderer terminal acks back into the dispatcher so queued previews promote exactly like
 * production. `accepted`/`started` are informational only; the dispatcher's completion path keys
 * off the terminal triple (same filter as boot.js's forwardOverlayAck). */
export function forwardPreviewAcks(dispatcher) {
  return (cueInstanceId, status) => {
    if (status === "completed" || status === "stopped" || status === "rejected") {
      try {
        dispatcher.notifyCompletion(cueInstanceId, { phase: status });
      } catch {}
    }
  };
}
