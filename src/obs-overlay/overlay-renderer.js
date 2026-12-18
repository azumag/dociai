// Issue #202: the overlay renderer. Receives protocol-validated cues from obs.js (the client has
// already run validation/dedupe/expiration at the protocol layer — the cheap re-checks here are
// defense in depth, not the primary gate) and owns the FULL lifecycle: media preparation, DOM
// construction on the transparent stage, enter/hold/exit transitions, audio playback, ack
// emission, and teardown. Every resource a cue touches is funneled through
// OverlayRuntimeState.cleanupCue, and every timer id is tracked in the cue record, so
// stop/clear/dispose are idempotent and leak-free even when several teardown paths race.
//
// Ack contract (stable reasons, spec-fixed): cue-expired, duplicate-cue, asset-load-failed,
// image-decode-failed, audio-load-failed, audio-play-rejected, unsupported-media,
// renderer-capacity, invalid-layout, stopped, replaced, generation-changed, disconnected.
//
// What this module deliberately does NOT do: arbitrary keyframes (presets only, see
// overlay-animation.js), arbitrary URLs (asset handles were scheme-allowlisted at the protocol
// layer), master volume control (future scope), reduced-motion adaptation (config values win —
// the broadcast output must not become environment-dependent, spec decision).
import { OverlayRuntimeState } from "./overlay-runtime-state.js";
import { layoutVisual, objectFit } from "./overlay-layout.js";
import { enterKeyframes, exitKeyframes, forcedExitDuration } from "./overlay-animation.js";
import { createCueAudio, MAX_PARALLEL_AUDIO } from "./overlay-audio.js";
import { evaluateCueExpiration } from "../obs/overlay-protocol.js";

const MEDIA_PREPARE_TIMEOUT_MS = 5_000;
const EXIT_WATCHDOG_GRACE_MS = 1_000;
const FORCED_EXIT_MS = 150;

export class OverlayRenderer {
  constructor({ stage, document: doc, clock = () => Date.now(), sendAck = () => false, onError = () => {}, win = null, maxActive, observeResize = true }) {
    if (!stage) throw new TypeError("OverlayRenderer requires a stage element");
    this.stage = stage;
    this.document = doc ?? stage.ownerDocument;
    this.clock = clock;
    this.sendAck = sendAck;
    this.onError = onError;
    this.state = new OverlayRuntimeState({ ...(maxActive ? { maxActive } : {}) });
    this.disposed = false;
    this.audioActiveCount = 0;
    this.#win = win ?? this.document?.defaultView ?? null;
    // exactly ONE resize listener total (spec) — re-layouts every active cue on stage resize.
    if (observeResize) {
      this.#resizeHandler = () => this.relayout();
      if (typeof ResizeObserver === "function") {
        this.#resizeObserver = new ResizeObserver(this.#resizeHandler);
        try { this.#resizeObserver.observe(stage); } catch {}
      } else if (this.#win) {
        this.#win.addEventListener("resize", this.#resizeHandler);
      }
    }
  }

  #win;
  #resizeObserver = null;
  #resizeHandler = null;

  /** Entry point for one protocol-validated cue payload. Never throws. */
  async handleCue(payload) {
    try {
      await this.#runCue(payload);
    } catch (error) {
      this.onError(error);
      // a renderer-internal failure must never wedge the pipeline — reject the cue and move on
      try {
        const record = this.state.get(payload?.cueInstanceId);
        if (record) this.#finishCue(record, "rejected", { reason: "unsupported-media" });
        else this.sendAck(payload?.cueInstanceId ?? "unknown", "rejected", { reason: "unsupported-media" });
      } catch {}
    }
  }

  async #runCue(payload) {
    if (this.disposed) return;
    const id = payload.cueInstanceId;
    if (typeof id !== "string" || !id) return;
    if (this.state.has(id)) { this.sendAck(id, "rejected", { reason: "duplicate-cue" }); return; }
    if (!this.state.canAccept()) { this.sendAck(id, "rejected", { reason: "renderer-capacity" }); return; }
    if (evaluateCueExpiration(payload, this.clock()).expired) { this.sendAck(id, "rejected", { reason: "cue-expired" }); return; }

    const cue = payload.cue;
    const record = {
      id,
      channel: cue.policy?.channel ?? "default",
      root: null,
      inner: null,
      image: null,
      audio: null,
      animations: [],
      timers: new Set(),
      state: "preparing",
      disposed: false,
      payload,
    };
    if (!this.state.add(id, record)) { this.sendAck(id, "rejected", { reason: "duplicate-cue" }); return; }

    // deadline watchdog: even if every animation/timer is throttled into oblivion by a
    // background tab, the cue is force-completed shortly after its expiry. This is the
    // renderer-side mirror of the dispatcher's own deadline discipline.
    const watchdogMs = Math.max(0, payload.expiresAt - this.clock()) + EXIT_WATCHDOG_GRACE_MS;
    this.#schedule(record, () => {
      if (!record.disposed && record.state !== "done") this.#finishCue(record, "completed", { forced: true });
    }, watchdogMs);

    // 1) prepare media in parallel — visual and audio are independent; partial success means
    // partial playback (spec recommendation).
    const [visual, audio] = await Promise.all([
      cue.visual ? this.#prepareVisual(record, cue.visual) : Promise.resolve({ ok: false, reason: "no-visual" }),
      cue.audio ? this.#prepareAudio(record, cue.audio) : Promise.resolve({ ok: false, reason: "no-audio" }),
    ]);
    if (record.disposed) return; // stopped while preparing
    if (!visual.ok && !audio.ok) {
      const reason = visual.reason !== "no-visual" ? visual.reason : audio.reason !== "no-audio" ? audio.reason : "asset-load-failed";
      this.#finishCue(record, "rejected", { reason });
      return;
    }

    // 2) build the DOM — layout wrapper owns positioning, inner element owns animation, so the
    // anchor transform and the transition transform never fight over the same property.
    const root = this.document.createElement("div");
    root.className = "obs-overlay-cue";
    root.dataset.cueId = id;
    const inner = this.document.createElement("div");
    inner.className = "obs-overlay-cue-inner";
    root.append(inner);
    record.root = root;
    record.inner = inner;
    if (visual.ok) {
      const geometry = layoutVisual(cue.visual, { stageWidth: this.stage.clientWidth || 1920, stageHeight: this.stage.clientHeight || 1080 });
      root.style.left = `${geometry.left}px`;
      root.style.top = `${geometry.top}px`;
      root.style.width = `${geometry.width}px`;
      root.style.height = `${geometry.height}px`;
      root.style.transform = `translate(${geometry.translateXPercent}%, ${geometry.translateYPercent}%)`;
      root.style.zIndex = String(cue.visual.zIndex ?? 0);
      record.image.style.objectFit = objectFit(cue.visual.fit);
      inner.append(record.image);
    }
    this.stage.append(root);

    // validation + asset preparation both succeeded — spec's `accepted` point.
    this.sendAck(id, "accepted");

    // 3) enter → hold → exit scheduling. Duration 0 applies instantly (some implementations
    // never finish a 0ms animation in a throttled tab).
    const timing = cue.timing;
    const opacity = cue.visual?.opacity ?? 1;
    record.state = "entering";
    const enterDuration = timing.enterMs;
    if (visual.ok && enterDuration > 0) {
      const effect = enterKeyframes(cue.transition, opacity);
      this.#animate(record, inner, effect.keyframes, { duration: enterDuration, easing: effect.easing, fill: "forwards" });
    } else if (visual.ok) {
      inner.style.opacity = String(opacity);
    }

    if (audio.ok) {
      this.audioActiveCount++;
      this.#schedule(record, () => { void this.#startAudio(record, cue.audio, timing); }, cue.audio.startDelayMs ?? 0);
    }
    this.sendAck(id, "started");

    const exitStartsAtMs = timing.enterMs + timing.holdMs;
    this.#schedule(record, () => this.#beginExit(record, { natural: true }), exitStartsAtMs);
  }

  async #startAudio(record, audioConfig, timing) {
    if (record.disposed || !record.audio) return;
    const started = await record.audio.play();
    if (!started) {
      // playback rejected (autoplay policy etc). Visual-only continuation when a visual exists —
      // the cue itself only dies when it can do nothing at all.
      record.audio.dispose();
      record.audio = null;
      this.audioActiveCount = Math.max(0, this.audioActiveCount - 1);
      if (!record.image) this.#finishCue(record, "rejected", { reason: "audio-play-rejected" });
      return;
    }
    if ((audioConfig.fadeInMs ?? 0) > 0) {
      record.audio.element.volume = 0;
      record.audio.fadeTo(audioConfig.volume ?? 1, audioConfig.fadeInMs, { scheduleStep: (fn, ms) => this.#schedule(record, fn, ms) });
    }
  }

  #beginExit(record, { natural = false, stopReason = null } = {}) {
    if (record.disposed || record.state === "done") return;
    record.state = "exiting";
    const cue = record.payload.cue;
    const timing = cue.timing;
    const opacity = cue.visual?.opacity ?? 1;
    const audio = cue.audio;

    // audio fadeout starts WITH the exit; a longer-than-cue audio is therefore always faded or
    // stopped by cue end (spec rule).
    if (record.audio && !record.audio.disposed) {
      const fadeOutMs = Math.max(0, audio?.fadeOutMs ?? 0);
      if (fadeOutMs > 0 && natural) {
        record.audio.fadeTo(0, fadeOutMs, { scheduleStep: (fn, ms) => this.#schedule(record, fn, ms) });
      } else {
        record.audio.dispose();
        this.audioActiveCount = Math.max(0, this.audioActiveCount - (record.audio ? 1 : 0));
        record.audio = null;
      }
    }

    const exitDuration = natural ? timing.exitMs : forcedExitDuration(stopReason ?? "stopped", timing.exitMs) || FORCED_EXIT_MS;
    if (record.inner && exitDuration > 0) {
      const effect = exitKeyframes(cue.transition, opacity);
      const animation = this.#animate(record, record.inner, effect.keyframes, { duration: exitDuration, easing: effect.easing, fill: "forwards" });
      if (animation) {
        this.#schedule(record, () => this.#finishCue(record, natural ? "completed" : "stopped", { reason: stopReason }), exitDuration + 20);
        return;
      }
    }
    this.#schedule(record, () => this.#finishCue(record, natural ? "completed" : "stopped", { reason: stopReason }), Math.max(0, exitDuration));
  }

  /** THE single exit funnel: every path — natural completion, stop-cue, replace, clear-all,
   * generation change, disconnect, watchdog — ends here. `status` is the ack status;
   * acks are only sent for cues that ever got accepted (a cue rejected during prepare was
   * already terminal-acked). */
  #finishCue(record, status, { reason = null, forced = false } = {}) {
    if (record.disposed) return;
    const hadAudio = Boolean(record.audio);
    this.state.delete(record.id);
    OverlayRuntimeState.cleanupCue(record);
    if (hadAudio) this.audioActiveCount = Math.max(0, this.audioActiveCount - 1);
    // every cue that passed registration gets exactly ONE terminal ack here. Prepare-stage
    // rejections are the rejected-before-accepted case the ack flow expects, and control-driven
    // stops report their reason; the dedupe/capacity/expiry rejects never reach this method
    // (they are acked directly at the gate) so there is no double-ack path.
    this.sendAck(record.id, status, { ...(reason ? { reason } : {}) });
  }

  #prepareVisual(record, visual) {
    return new Promise((resolve) => {
      const img = this.document.createElement("img");
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };
      const timeout = setTimeout(() => finish({ ok: false, reason: "image-decode-failed" }), MEDIA_PREPARE_TIMEOUT_MS);
      // timers created before the record has its own timer infrastructure — track manually so a
      // stop during prepare can not leak it.
      record.timers.add(timeout);
      img.addEventListener("error", () => finish({ ok: false, reason: "asset-load-failed" }), { once: true });
      img.addEventListener("load", () => {
        if (typeof img.decode === "function") {
          img.decode().then(
            () => finish({ ok: true }),
            () => finish({ ok: false, reason: "image-decode-failed" }),
          );
        } else finish({ ok: true });
      }, { once: true });
      img.src = visual.assetHandle;
      record.image = img;
    }).then((result) => {
      if (!result.ok) record.image = null;
      return result;
    });
  }

  #prepareAudio(record, audio) {
    if (this.audioActiveCount >= MAX_PARALLEL_AUDIO) return Promise.resolve({ ok: false, reason: "renderer-capacity" });
    let cueAudio;
    try {
      cueAudio = createCueAudio({ audio, document: this.document });
    } catch {
      return Promise.resolve({ ok: false, reason: "unsupported-media" });
    }
    record.audio = cueAudio;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const timeout = setTimeout(() => finish({ ok: true }), MEDIA_PREPARE_TIMEOUT_MS);
      record.timers.add(timeout);
      // a missing/corrupt audio fires `error` quickly; absence of the event within the timeout
      // is treated as preparable (the actual play() result is authoritative anyway).
      cueAudio.element.addEventListener("error", () => { clearTimeout(timeout); finish({ ok: false, reason: "audio-load-failed" }); }, { once: true });
      cueAudio.element.addEventListener("canplaythrough", () => { clearTimeout(timeout); finish({ ok: true }); }, { once: true });
    }).then((result) => {
      if (!result.ok && record.audio) {
        record.audio.dispose();
        record.audio = null;
      }
      return result;
    });
  }

  #animate(record, element, keyframes, options) {
    try {
      const animation = element.animate(keyframes.map((frame) => ({ ...frame })), options);
      record.animations.push(animation);
      // spec: `finished` rejections must be caught — cancellation is a normal control flow.
      if (animation?.finished?.catch) animation.finished.catch(() => {});
      return animation;
    } catch {
      return null;
    }
  }

  #schedule(record, fn, ms) {
    const timer = setTimeout(() => {
      record.timers.delete(timer);
      if (!record.disposed) {
        try { fn(); } catch (error) { this.onError(error); }
      }
    }, Math.max(0, ms));
    record.timers.add(timer);
    return timer;
  }

  /** Control command entry point — unknown ids/channels are idempotent no-ops (spec). */
  handleControl(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (payload.command === "clear-all") { this.clearAll(payload.reason ?? "clear-all"); return true; }
    if (payload.command === "stop-cue") {
      const record = this.state.get(payload.cueInstanceId);
      if (!record) return true; // idempotent success for unknown ids
      this.#stopRecord(record, payload.reason ?? "stopped");
      return true;
    }
    if (payload.command === "stop-channel") {
      const matched = [...this.state.cues.values()].filter((record) => record.channel === payload.channel);
      for (const record of matched) this.#stopRecord(record, payload.reason ?? "stopped");
      return true;
    }
    return false;
  }

  #stopRecord(record, reason) {
    if (record.disposed) return;
    if (record.state === "preparing") {
      // never got accepted — tear down silently with the correct terminal ack.
      this.#finishCue(record, "stopped", { reason });
      return;
    }
    if (reason === "generation-changed" || reason === "disconnected" || reason === "server-stopping" || reason === "clear-all") {
      this.#finishCue(record, "stopped", { reason, forced: true });
      return;
    }
    this.#beginExit(record, { natural: false, stopReason: reason === "replaced" ? "replaced" : reason });
  }

  /** Full teardown — stopping/disconnect/reload semantics. Immediate, no exit animation. */
  clearAll(reason = "clear-all") {
    // iterate over a copy: finishCue deletes each record from the live map as it goes.
    for (const record of [...this.state.cues.values()]) {
      this.#finishCue(record, "stopped", { reason, forced: true });
    }
  }

  relayout() {
    const stageWidth = this.stage.clientWidth || 1920;
    const stageHeight = this.stage.clientHeight || 1080;
    for (const record of this.state.cues.values()) {
      if (!record.root || !record.image) continue;
      const geometry = layoutVisual(record.payload.cue.visual, { stageWidth, stageHeight });
      record.root.style.left = `${geometry.left}px`;
      record.root.style.top = `${geometry.top}px`;
      record.root.style.width = `${geometry.width}px`;
      record.root.style.height = `${geometry.height}px`;
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearAll("disconnected");
    try { this.#resizeObserver?.disconnect(); } catch {}
    if (!this.#resizeObserver && this.#win && this.#resizeHandler) {
      try { this.#win.removeEventListener("resize", this.#resizeHandler); } catch {}
    }
  }

  stats() {
    return Object.freeze({ active: this.state.size, audioActive: this.audioActiveCount, disposed: this.disposed });
  }
}
