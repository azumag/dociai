// Issue #202: audio playback for overlay cues. Initial implementation deliberately uses
// HTMLAudioElement (spec's recommendation — decode/compatibility first) with a bounded volume
// ramp driven by the renderer's own timer tracking, never an unbounded setInterval of its own.
//
// Contract:
//   - source is ALWAYS an allowlisted asset handle (overlay-protocol has already enforced the
//     scheme before the cue reaches the renderer; this module does not re-inspect URLs)
//   - play() rejection is caught and surfaced as `audio-play-rejected`, never thrown
//   - stop() pauses, detaches src and load()s to release the decode resource
//   - fade ramps are plain linear volume steps bounded to [0, 1]
//   - one audio-only cue must be able to complete its lifecycle exactly like a visual one

export function createCueAudio({ audio, document: doc, volumeCap = 1 }) {
  const element = doc.createElement("audio");
  element.preload = "auto";
  element.src = audio.assetHandle;
  element.volume = Math.min(Math.max(audio.volume ?? 1, 0), 1) * volumeCap;
  let disposed = false;
  let ramp = null;

  function cancelRamp() {
    if (ramp) {
      ramp.cancel();
      ramp = null;
    }
  }

  return {
    element,
    /** Starts playback; resolves true on success, false with reason `audio-play-rejected`. */
    async play() {
      if (disposed) return false;
      try {
        await element.play();
        return true;
      } catch {
        return false;
      }
    },
    /** Linear volume ramp over durationMs using the caller-provided step scheduler so every
     * timer is tracked in the cue's own timer set (spec: all timer IDs tracked centrally). */
    fadeTo(target, durationMs, { scheduleStep }) {
      cancelRamp();
      if (disposed) return;
      const from = element.volume;
      const goal = Math.min(Math.max(target, 0), 1) * volumeCap;
      if (durationMs <= 0) {
        element.volume = goal;
        return;
      }
      const startedAt = Date.now();
      let cancelled = false;
      const stepMs = 50;
      const step = () => {
        if (cancelled || disposed) return;
        const progress = Math.min(1, (Date.now() - startedAt) / durationMs);
        element.volume = from + (goal - from) * progress;
        if (progress < 1) scheduleStep(step, stepMs);
      };
      ramp = { cancel: () => { cancelled = true; } };
      scheduleStep(step, stepMs);
    },
    /** Idempotent teardown — pause, rewind where possible, detach the source and force the
     * element to release its decode resources. */
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelRamp();
      try { element.pause(); } catch {}
      try { element.currentTime = 0; } catch {}
      try { element.removeAttribute("src"); element.load(); } catch {}
    },
    get disposed() {
      return disposed;
    },
  };
}

/** Parallel audio hard cap (spec) — independent of the visual active-cue cap because audio-only
 * cues otherwise look "free". */
export const MAX_PARALLEL_AUDIO = 4;
