// Issue #200: the runtime half of the overlay cue pipeline. The dispatcher is the ONLY piece that
// performs side effects: it resolves assets through the injected async adapter, runs the pure
// #198 resolver (resolveOverlayCue), consults the pure scheduler, and publishes/stops through the
// injected transport. Everything the spec lists as a leak risk is handled here:
//
//   - expiry: `expiresAt` (computed by the resolver as issuedAt + full playback lifetime) bounds
//     the START of playback — checked at enqueue time AND again when a queued cue is promoted.
//     The stricter reading ("drop unless the full playback still fits before expiresAt") is
//     deliberately NOT implemented: with expiresAt = issuedAt + lifetime that would make every
//     queued cue undispatchable (any positive wait consumes the window), rendering the queue
//     policy meaningless.
//   - dedupe: cueInstanceId is single-use within the dedupe TTL, so a transport-level resend or a
//     retried enqueue can never double-play a cue (see overlay-cue-dedupe.js's layering comment).
//   - deadlines: the scheduler force-completes active cues at startedAt + lifetime + grace even
//     if the renderer never acknowledges — a wedged OBS source cannot pin a channel.
//   - transport failure: a throwing/failing publishCue completes the scheduler entry immediately,
//     so queue slots never leak.
//   - generation: dispose() stops every active cue, drops every queued cue as stale-generation,
//     and ignores everything afterwards; late completions for unknown ids are no-ops.
//
// ActionRunner is never blocked on renderer acknowledgements: enqueue() resolves as soon as the
// cue is dispatched or queued, and completion is recorded asynchronously through the trace.
import { resolveOverlayCue } from "./overlay-cue-resolution.js";
import { OverlayCueScheduler } from "./overlay-cue-scheduler.js";
import { OverlayCueDedupe } from "./overlay-cue-dedupe.js";
import { OverlayCueTrace } from "./overlay-cue-trace.js";
import { OVERLAY_SKIP_REASON } from "./overlay-cue-contract.js";

export const DEFAULT_TICK_MS = 250;
export const DEFAULT_GRACE_MS = 1_000;

/** The transport interface the spec fixes. `createObsOverlayTransport` adapts it onto the existing
 * versioned obs protocol broadcast path — cues never travel the legacy unversioned message shape
 * in a way a renderer could confuse with state cues; the kind strings are namespaced. */
export function createObsOverlayTransport({ broadcast }) {
  const send = (kind, payload) => {
    try {
      return broadcast(kind, payload) === true;
    } catch {
      return false;
    }
  };
  return Object.freeze({
    publishCue(cue) {
      // issue #201 transport shape: identity/timing fields are duplicated at the payload top
      // level (cheap denormalization so receivers can gate on expiry/identity without unpacking
      // the cue), and `cue` carries the full resolved cue. The frozen resolved cue is plain-data
      // only; it is spread into fresh objects so the obs payload freeze never shares identity
      // with the scheduler's own record.
      const payload = {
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
      };
      return send("overlay-cue", payload) ? { ok: true } : { ok: false, reason: "transport-unavailable" };
    },
    stopCue(cueInstanceId) {
      send("overlay-control", { command: "stop-cue", cueInstanceId });
    },
    stopChannel(channel) {
      send("overlay-control", { command: "stop-channel", channel });
    },
    clearAll(reason) {
      send("overlay-control", { command: "clear-all", reason });
    },
    status() {
      return Object.freeze({ transport: "obs-broadcast" });
    },
  });
}

export class OverlayCueDispatcher {
  constructor({
    transport,
    resolveAsset = null,
    generation = 0,
    clock = () => Date.now(),
    scheduler = null,
    dedupe = null,
    trace = null,
    graceMs = DEFAULT_GRACE_MS,
    tickMs = DEFAULT_TICK_MS,
    setIntervalFn = null,
    clearIntervalFn = null,
    log = () => {},
  } = {}) {
    if (!transport || typeof transport.publishCue !== "function") throw new TypeError("OverlayCueDispatcher requires a transport ({ publishCue, stopCue, ... })");
    this.transport = transport;
    this.resolveAsset = resolveAsset;
    this.generation = generation;
    this.clock = clock;
    this.scheduler = scheduler ?? new OverlayCueScheduler({ generation, graceMs });
    this.dedupe = dedupe ?? new OverlayCueDedupe({ clock });
    this.trace = trace ?? new OverlayCueTrace();
    this.log = log;
    this.disposed = false;
    this.statsCounters = { dispatched: 0, queued: 0, skipped: 0, errors: 0, completed: 0 };

    const setI = setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    const clearI = clearIntervalFn ?? ((id) => clearInterval(id));
    this.#clearInterval = clearI;
    this.#timer = setI(() => this.#tick(), Math.max(50, tickMs));
    // Node-only: keep the runtime timer from pinning the process; in browsers unref is absent.
    if (typeof this.#timer === "object" && this.#timer !== null && typeof this.#timer.unref === "function") this.#timer.unref();
  }

  #clearInterval;
  #timer;

  /**
   * Enqueues one ActionPlan of kind "overlay-cue". Never throws — every failure mode becomes a
   * result record, so one broken asset or transport never takes down the other actions of the
   * same trigger (spec failure isolation).
   */
  async enqueue(plan) {
    const now = this.clock();
    const context = plan.context ?? "production";
    const base = { planId: plan.id, eventId: plan.eventId, triggerId: plan.triggerId, generation: plan.generation, priority: plan.priority, issuedAt: now };
    if (this.disposed || plan.generation !== this.generation) {
      return this.#finish({ status: "skipped", reason: OVERLAY_SKIP_REASON.STALE_GENERATION, base, context });
    }

    // 1) asset resolution — async adapter first, pure resolver second. The adapter returns the
    // shape validateOverlayCueAssetReferences expects ({ assetHandle, mimeType, width?, height?,
    // durationMs? }); a missing adapter means every cue is asset-missing rather than a crash.
    let resolution;
    try {
      const assetCache = await this.#resolveAssets(plan);
      resolution = resolveOverlayCue(plan.action, base, { resolveAsset: (assetId, kind) => assetCache.get(`${kind}:${assetId}`) ?? null });
    } catch (error) {
      return this.#finish({ status: "error", reason: "resolver-error", base, context, error });
    }
    if (!resolution.ok) {
      const issue = resolution.issues.find((entry) => entry.severity !== "warning") ?? resolution.issues[0];
      const reason = issue?.code ?? "asset-invalid";
      return this.#finish({ status: "skipped", reason, base, context });
    }
    const cue = resolution.value;

    // 2) expiry — even before any queueing, a cue whose playback window already ended is dead.
    if (cue.expiresAt <= now) {
      return this.#finish({ status: "skipped", reason: OVERLAY_SKIP_REASON.CUE_EXPIRED, base, context, cue });
    }

    // 3) transport-layer dedupe on the single-use cueInstanceId.
    if (this.dedupe.isDuplicate(cue.cueInstanceId, now)) {
      return this.#finish({ status: "skipped", reason: OVERLAY_SKIP_REASON.DUPLICATE_CUE, base, context, cue });
    }

    // 4) scheduler decision — pure.
    const lifetimeMs = cue.expiresAt - cue.issuedAt;
    const schedulerCue = {
      cueInstanceId: cue.cueInstanceId,
      planId: cue.planId,
      priority: cue.priority,
      policy: cue.policy,
      expiresAt: cue.expiresAt,
      lifetimeMs,
      resolved: cue,
    };
    let decision;
    try {
      decision = this.scheduler.enqueue(schedulerCue, now);
    } catch (error) {
      return this.#finish({ status: "error", reason: "scheduler-error", base, context, cue, error });
    }

    if (decision.decision === "drop") {
      return this.#finish({ status: "skipped", reason: decision.reason, base, context, cue });
    }
    if (decision.decision === "queue") {
      this.statsCounters.queued++;
      this.#traceEntry("queued", cue, context, { queueDepth: decision.queueDepth });
      return this.#finish({ status: "queued", base, context, cue, queueDepth: decision.queueDepth });
    }

    // decision === "start" (with optional replace-mode casualties)
    if (decision.replaced?.length || decision.droppedQueue?.length) {
      for (const id of decision.replaced ?? []) {
        this.#safeStop(() => this.transport.stopCue(id));
        this.#traceEntry("replaced", { cueInstanceId: id, planId: null, policy: cue.policy }, context, { reason: "replaced" });
      }
      for (const id of decision.droppedQueue ?? []) {
        this.#traceEntry("dropped", { cueInstanceId: id, planId: null, policy: cue.policy }, context, { reason: "replaced" });
      }
    }
    const published = this.#publish(cue);
    if (!published.ok) {
      // transport failure must not leak the active slot — complete it out immediately.
      this.scheduler.complete(cue.cueInstanceId, this.clock());
      return this.#finish({ status: "error", reason: "transport-error", base, context, cue });
    }
    this.statsCounters.dispatched++;
    this.#traceEntry("dispatched", cue, context, {});
    return this.#finish({ status: decision.replaced?.length ? "replaced" : "executed", base, context, cue });
  }

  /**
   * Renderer/origin completion notification — the future ack path (#201/#202) calls here. Unknown
   * or already-completed ids are no-ops; a completion that frees a queue slot immediately promotes
   * and publishes the next cue.
   */
  notifyCompletion(cueInstanceId, { phase = "completed" } = {}) {
    if (this.disposed || typeof cueInstanceId !== "string" || !cueInstanceId) return false;
    const now = this.clock();
    let outcome;
    try {
      outcome = this.scheduler.complete(cueInstanceId, now);
    } catch {
      return false;
    }
    if (!outcome.completed) return false;
    this.statsCounters.completed++;
    this.#traceEntry(phase, { cueInstanceId, policy: {} }, null, {});
    if (outcome.promote) this.#promote(outcome.promote, now);
    return true;
  }

  /** Force-stop one channel — idempotent, promotes nothing (everything on the channel is gone). */
  stopChannel(channel) {
    if (this.disposed) return false;
    const { stopped, dropped } = this.scheduler.stopChannel(channel);
    if (stopped.length || dropped.length) this.#safeStop(() => this.transport.stopChannel(channel));
    return stopped.length + dropped.length > 0;
  }

  #tick() {
    if (this.disposed) return;
    const now = this.clock();
    let outcome;
    try {
      outcome = this.scheduler.tick(now);
    } catch (error) {
      this.log(`overlay scheduler tick failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    for (const cue of outcome.droppedQueued) {
      this.#traceEntry("dropped", cue, null, { reason: OVERLAY_SKIP_REASON.CUE_EXPIRED });
    }
    for (const release of outcome.releases) {
      this.#traceEntry("deadline-release", release.cue, null, {});
      if (release.promote) this.#promote(release.promote, now);
    }
  }

  #promote(cue, now) {
    const published = this.#publish(cue.resolved);
    if (!published.ok) {
      this.scheduler.complete(cue.cueInstanceId, this.clock());
      this.statsCounters.errors++;
      this.#traceEntry("error", cue, null, { reason: "transport-error" });
      return;
    }
    this.statsCounters.dispatched++;
    this.#traceEntry("dispatched", cue.resolved, null, {});
  }

  #publish(cue) {
    try {
      const result = this.transport.publishCue(cue);
      if (result?.ok !== false) return { ok: true };
      return { ok: false, reason: result.reason ?? "transport-rejected" };
    } catch {
      return { ok: false, reason: "transport-threw" };
    }
  }

  #safeStop(fn) {
    try { fn(); } catch {}
  }

  async #resolveAssets(plan) {
    const cache = new Map();
    const cue = plan.action?.cue ?? {};
    const wanted = [];
    if (cue.visual?.assetId) wanted.push(["visual", cue.visual.assetId]);
    if (cue.audio?.assetId) wanted.push(["audio", cue.audio.assetId]);
    if (typeof this.resolveAsset !== "function") return cache;
    for (const [kind, assetId] of wanted) {
      try {
        cache.set(`${kind}:${assetId}`, await this.resolveAsset(assetId, kind));
      } catch {
        cache.set(`${kind}:${assetId}`, null);
      }
    }
    return cache;
  }

  #finish({ status, reason = null, base, context, cue = null, queueDepth = null, error = null }) {
    if (status === "skipped") this.statsCounters.skipped++;
    if (status === "error") this.statsCounters.errors++;
    if (error) this.log(`overlay cue dispatch failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    return Object.freeze({
      status,
      planId: base.planId,
      cueInstanceId: cue?.cueInstanceId ?? null,
      channel: cue?.policy?.channel ?? null,
      reason,
      queueDepth,
      context,
      error: error ? { message: error instanceof Error ? error.message : String(error) } : null,
    });
  }

  #traceEntry(phase, cue, context, { reason = null, queueDepth = null }) {
    try {
      this.trace.record({
        phase,
        cueInstanceId: cue.cueInstanceId ?? null,
        planId: cue.planId ?? null,
        eventId: cue.eventId ?? null,
        triggerId: cue.triggerId ?? null,
        channel: cue.policy?.channel ?? null,
        mode: cue.policy?.mode ?? null,
        priority: typeof cue.priority === "number" ? cue.priority : null,
        at: this.clock(),
        queueDepth,
        activeCount: this.scheduler.activeCount,
        reason,
        assetIds: [cue.visual?.assetId ?? cue.resolved?.visual?.assetId, cue.audio?.assetId ?? cue.resolved?.audio?.assetId].filter(Boolean),
        generation: this.generation,
        context,
      });
    } catch {}
  }

  /** Generation teardown: stop every active cue, drop the queue as stale-generation, and become
   * inert. Late completions after dispose are ignored because the scheduler state is gone. */
  dispose() {
    if (this.disposed) return false;
    this.disposed = true;
    this.#clearInterval(this.#timer);
    let stopped = [];
    try {
      stopped = this.scheduler.clearAll();
    } catch {}
    for (const cue of stopped) this.#safeStop(() => this.transport.stopCue(cue.cueInstanceId));
    if (stopped.length) this.#safeStop(() => this.transport.clearAll("stale-generation"));
    this.scheduler.dispose();
    return true;
  }

  stats() {
    return Object.freeze({
      ...this.scheduler.stats(),
      ...this.statsCounters,
      traceEntries: this.trace.list().length,
      disposed: this.disposed,
    });
  }
}
