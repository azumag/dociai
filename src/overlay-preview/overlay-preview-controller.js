// Issue #203: the preview controller — runs a DRAFT cue config through the exact same production
// pipeline pieces (resolveOverlayCue via OverlayCueDispatcher, OverlayCueScheduler queue/replace/
// drop/parallel semantics, OverlayRenderer transitions/audio/cleanup) against a local preview
// stage inside the editor. No Twitch API, no EventSub, no AI, no SpeechQueue, no config save —
// and structurally no path to the production OBS surface (see overlay-preview-transport.js).
//
// Asset resolution uses the same adapter shape as runtime-factory's production wiring
// (getPlaybackHandle + inspect), sourced from the same preload API. Browser mode has no Main
// asset service, so the controller reports itself unavailable and the UI disables preview with
// an explicit reason instead of failing obscurely.
import { OverlayCueDispatcher } from "../overlay/overlay-cue-dispatcher.js";
import { OverlayRenderer } from "../obs-overlay/overlay-renderer.js";
import { createPreviewTransport, forwardPreviewAcks } from "./overlay-preview-transport.js";
import { validateOverlayCueConfig } from "../overlay/overlay-cue-validation.js";

/** Same adapter shape as runtime-factory.js's production overlayAssetResolver — playback handle
 * plus inspect metadata. Kept as a separate export so both sides stay honest about the contract
 * instead of one importing the other's private wiring. */
export function createOverlayAssetResolver(overlayAssetsApi) {
  if (!overlayAssetsApi?.getPlaybackHandle) return null;
  return async (assetId, kind) => {
    const playbackResult = await overlayAssetsApi.getPlaybackHandle({ assetId });
    const playback = playbackResult?.ok ? playbackResult.value : null;
    if (!playback?.handle) return null;
    const assetResult = await overlayAssetsApi.inspect?.({ assetId }).catch(() => null);
    const asset = assetResult?.ok ? assetResult.value : null;
    return {
      assetHandle: playback.handle,
      mimeType: playback.mimeType ?? asset?.mimeType ?? (kind === "visual" ? "image/unknown" : "audio/unknown"),
      width: asset?.image?.width,
      height: asset?.image?.height,
      durationMs: asset?.audio?.durationMs,
    };
  };
}

const PREVIEW_GENERATION = 1;

export class OverlayPreviewController {
  constructor({ stage, document: doc, overlayAssetsApi = null, clock = () => Date.now(), log = () => {} }) {
    if (!stage) throw new TypeError("OverlayPreviewController requires a stage element");
    this.stage = stage;
    this.document = doc ?? stage.ownerDocument;
    this.clock = clock;
    this.log = log;
    this.resolveAsset = createOverlayAssetResolver(overlayAssetsApi);
    this.sequence = 0;
    this.disposed = false;

    this.#buildPipeline();
  }

  /** (Re)builds the dispatcher+renderer pair. circular construction (transport needs the
   * renderer, dispatcher needs the transport, renderer acks need the dispatcher) is broken with
   * a deferred transport slot: the dispatcher receives validating pass-throughs from the start,
   * and the real local transport is slotted in before any enqueue can possibly happen. */
  #buildPipeline() {
    const slot = { inner: null };
    const deferred = {
      publishCue: (cue) => slot.inner?.publishCue(cue) ?? { ok: false, reason: "preview-not-ready" },
      stopCue: (id) => slot.inner?.stopCue(id),
      stopChannel: (channel) => slot.inner?.stopChannel(channel),
      clearAll: (reason) => slot.inner?.clearAll(reason),
      status: () => slot.inner?.status() ?? { connected: false },
    };
    this.dispatcher = new OverlayCueDispatcher({
      transport: deferred,
      resolveAsset: this.resolveAsset,
      generation: PREVIEW_GENERATION,
      clock: this.clock,
      log: this.log,
    });
    this.renderer = new OverlayRenderer({
      stage: this.stage,
      document: this.document,
      clock: this.clock,
      sendAck: forwardPreviewAcks(this.dispatcher),
      onError: (error) => this.log("preview renderer error", error),
    });
    slot.inner = createPreviewTransport({ renderer: this.renderer, dispatcher: this.dispatcher, log: this.log });
  }

  /** Preview availability is the asset service's availability — without it every cue resolves to
   * asset-missing and the preview would be a confusing no-op. */
  get available() {
    return typeof this.resolveAsset === "function";
  }

  /** Pre-flight validation of a DRAFT cue config — the same validator the save pipeline uses.
   * Returns the issues array (possibly empty); the caller renders them with focus navigation. */
  validate(cueConfig) {
    return validateOverlayCueConfig(cueConfig);
  }

  /** Enqueues one preview of the given draft cue config. Returns the dispatcher outcome
   * ({ status, reason?, ... }) — `skipped`/`error` outcomes carry the resolver/validation reason
   * verbatim, which the editor surfaces in its validation panel. */
  async preview(cueConfig) {
    if (this.disposed) return { status: "error", reason: "preview-disposed" };
    if (!this.available) return { status: "error", reason: "asset-service-unavailable" };
    this.sequence += 1;
    const plan = {
      id: `preview-${this.sequence}`,
      kind: "overlay-cue",
      action: { kind: "overlay-cue", cue: structuredClone(cueConfig) },
      eventId: "preview-event",
      triggerId: "preview-trigger",
      generation: PREVIEW_GENERATION,
      priority: 1,
    };
    return this.dispatcher.enqueue(plan);
  }

  /** Burst preview — fire `count` copies in quick succession so queue/replace/drop/parallel
   * policy behavior is visible. Copies must have distinct plan ids (the cueInstanceId derives
   * from the plan id and dedupe would eat exact duplicates — which is itself the correct
   * production behavior, but useless for a policy demo). */
  async burst(cueConfig, count = 3) {
    const outcomes = [];
    const bounded = Math.max(2, Math.min(10, Math.floor(count) || 2));
    for (let index = 0; index < bounded; index++) {
      outcomes.push(await this.preview(cueConfig));
    }
    return outcomes;
  }

  /** 「停止」— clear-all semantics: everything playing or queued is torn down immediately. The
   * dispatcher has no public queue-drop, and a renderer-only clear would let completion acks
   * re-promote queued cues INTO the just-emptied surface — so the whole pipeline is torn down
   * and rebuilt clean instead (cheap: no media resources exist outside individual cues, and the
   * renderer teardown below releases those). */
  stopAll() {
    if (this.disposed) return;
    try { this.dispatcher.dispose(); } catch {}
    try { this.renderer.dispose(); } catch {}
    this.#buildPipeline();
  }

  stats() {
    return Object.freeze({
      active: this.renderer.stats().active,
      dispatcher: this.dispatcher.stats(),
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { this.dispatcher.dispose(); } catch {}
    try { this.renderer.dispose(); } catch {}
  }
}
