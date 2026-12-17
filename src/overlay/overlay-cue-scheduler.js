// Issue #200: pure, synchronous scheduler for overlay cues — owns per-channel active/queued state
// and the global hard caps, and decides what happens to each arriving cue under its policy mode.
// It NEVER touches transport, timers, or asset resolution: those are the dispatcher's job. Every
// mutation returns plain decision records so the dispatcher can perform side effects (publish,
// stop, trace) itself and this module stays trivially testable.
//
// Policy semantics (spec-fixed):
//   queue        — at most one active cue per channel; overflow waits priority-desc/FIFO, capped
//                  by min(policy.maxQueue, QUEUED_PER_CHANNEL); over the cap -> "queue-full".
//   replace      — the channel's active cues are completed as "replaced", its queued cues are
//                  dropped as "replaced", and the new cue starts immediately.
//   drop-if-busy — any active or queued cue on the channel skips the newcomer "channel-busy".
//   parallel     — starts immediately up to ACTIVE_PER_CHANNEL/ACTIVE_GLOBAL; at the limit the
//                  newcomer is skipped "parallel-limit" (never queued — unbounded parallel is
//                  prohibited by spec).
//
// Deadline discipline: the scheduler does not trust renderer completion alone. Every active cue
// carries `deadline = startedAt + lifetimeMs + graceMs`; `tick(now)` force-completes overdue
// active cues ("deadline") even if no completion ever arrives, so a wedged renderer can never
// pin a channel forever. Queued cues are dropped once `now >= expiresAt` — expiry bounds the
// START of playback (see overlay-cue-dispatcher.js for why the stricter reading would make
// queueing impossible).
import { OVERLAY_SKIP_REASON } from "./overlay-cue-contract.js";

export const HARD_LIMITS = Object.freeze({
  channels: 32,
  activeGlobal: 16,
  activePerChannel: 4,
  queuedGlobal: 100,
  queuedPerChannel: 20,
});

export class OverlayCueScheduler {
  constructor({ generation = 0, limits = HARD_LIMITS, graceMs = 1000 } = {}) {
    this.generation = generation;
    this.graceMs = Math.max(0, graceMs);
    this.limits = { ...HARD_LIMITS, ...limits };
    this.channels = new Map();
    this.activeCount = 0;
    this.queuedCount = 0;
    this.disposed = false;
  }

  #channel(name) {
    return this.channels.get(name) ?? null;
  }

  #ensureChannel(name) {
    let state = this.#channel(name);
    if (!state) {
      if (this.channels.size >= this.limits.channels) return null;
      state = { active: [], queued: [] };
      this.channels.set(name, state);
    }
    return state;
  }

  /**
   * Decides what happens to `cue` — an object carrying cueInstanceId, planId, priority,
   * policy { channel, mode, maxQueue }, expiresAt and lifetimeMs. Returns one of:
   *   { decision: "start" }                       — caller must publish immediately
   *   { decision: "start", replaced, droppedQueue } — replace-mode start; caller must stop the
   *                                                 listed active cue ids and drop the queue
   *   { decision: "queue", queueDepth }           — caller only records the wait
   *   { decision: "drop", reason }                — nothing happens, cue is a skip
   */
  enqueue(cue, now) {
    if (this.disposed) return { decision: "drop", reason: OVERLAY_SKIP_REASON.STALE_GENERATION };
    const channelName = cue.policy.channel;
    const existing = this.#channel(channelName);
    if (!existing && this.channels.size >= this.limits.channels) return { decision: "drop", reason: "channel-limit" };

    const mode = cue.policy.mode;
    const activeHere = existing?.active.length ?? 0;
    const queuedHere = existing?.queued.length ?? 0;

    if (mode === "drop-if-busy" && (activeHere > 0 || queuedHere > 0)) {
      return { decision: "drop", reason: OVERLAY_SKIP_REASON.CHANNEL_BUSY };
    }

    if (mode === "replace") {
      const state = this.#ensureChannel(channelName);
      if (!state) return { decision: "drop", reason: "channel-limit" };
      const replaced = state.active.map((entry) => entry.cue.cueInstanceId);
      const droppedQueue = state.queued.map((entry) => entry.cue.cueInstanceId);
      this.activeCount -= state.active.length;
      this.queuedCount -= state.queued.length;
      state.active = [];
      state.queued = [];
      this.#activate(state, cue, now);
      return { decision: "start", replaced, droppedQueue };
    }

    if (mode === "parallel") {
      if (this.activeCount >= this.limits.activeGlobal || activeHere >= this.limits.activePerChannel) {
        return { decision: "drop", reason: "parallel-limit" };
      }
      const state = this.#ensureChannel(channelName);
      if (!state) return { decision: "drop", reason: "channel-limit" };
      this.#activate(state, cue, now);
      return { decision: "start" };
    }

    // mode === "queue" (and the fallback for any residual unknown mode): one active per channel.
    if (activeHere === 0) {
      const state = this.#ensureChannel(channelName);
      if (!state) return { decision: "drop", reason: "channel-limit" };
      this.#activate(state, cue, now);
      return { decision: "start" };
    }
    const cap = Math.min(cue.policy.maxQueue ?? this.limits.queuedPerChannel, this.limits.queuedPerChannel);
    if (queuedHere >= cap || this.queuedCount >= this.limits.queuedGlobal) {
      return { decision: "drop", reason: OVERLAY_SKIP_REASON.QUEUE_FULL };
    }
    const state = this.#ensureChannel(channelName);
    // priority descending; FIFO inside the same priority — insertion order is monotonic because
    // entries are only ever appended at the position after the last same-or-higher priority.
    const index = state.queued.findIndex((entry) => entry.cue.priority < cue.priority);
    const record = { cue, queuedAt: now };
    if (index === -1) state.queued.push(record);
    else state.queued.splice(index, 0, record);
    this.queuedCount++;
    return { decision: "queue", queueDepth: state.queued.length };
  }

  #activate(state, cue, now) {
    state.active.push({ cue, startedAt: now, deadline: now + cue.lifetimeMs + this.graceMs });
    this.activeCount++;
  }

  /**
   * Completes an active cue (renderer completion, explicit stop, replacement). Returns
   * { completed: boolean, promote } where `promote` is the next queued cue on that channel the
   * caller should now publish, already expiry-checked, or null. Unknown/completed-already ids are
   * a no-op so stop/completion stay idempotent.
   */
  complete(cueInstanceId, now) {
    const located = this.#findActive(cueInstanceId);
    if (!located) return { completed: false, promote: null };
    const { state, index } = located;
    state.active.splice(index, 1);
    this.activeCount--;
    return { completed: true, promote: this.#promote(state, now) };
  }

  #promote(state, now) {
    while (state.queued.length > 0) {
      // queue-mode channels run one at a time. Parallel-mode cues never queue, so anything in a
      // channel's queue is queue-mode and must wait for the channel to drain fully.
      if (state.active.length > 0) return null;
      const next = state.queued.shift();
      this.queuedCount--;
      if (next.cue.expiresAt <= now) continue; // expired while waiting — drop silently, try the next
      this.#activate(state, next.cue, now);
      return next.cue;
    }
    return null;
  }

  /**
   * Periodic maintenance: force-complete overdue active cues and drop expired queued ones.
   * Returns { releases: [{ cue, promote }], droppedQueued: [cue] } so the caller can publish the
   * promotions and trace everything.
   */
  tick(now) {
    const releases = [];
    const droppedQueued = [];
    for (const state of this.channels.values()) {
      let index = 0;
      while (index < state.active.length) {
        const entry = state.active[index];
        if (entry.deadline <= now) {
          state.active.splice(index, 1);
          this.activeCount--;
          releases.push({ cue: entry.cue, promote: null });
        } else index++;
      }
      let write = 0;
      for (let read = 0; read < state.queued.length; read++) {
        const entry = state.queued[read];
        if (entry.cue.expiresAt <= now) {
          droppedQueued.push(entry.cue);
          this.queuedCount--;
        } else {
          state.queued[write] = entry;
          write++;
        }
      }
      state.queued.length = write;
    }
    for (const release of releases) {
      const state = this.#channel(release.cue.policy.channel);
      if (state) release.promote = this.#promote(state, now);
    }
    this.#pruneEmptyChannels();
    return { releases, droppedQueued };
  }

  /** Idempotent per-channel stop: completes all active cues and drops the queue. */
  stopChannel(channelName) {
    const state = this.#channel(channelName);
    if (!state) return { stopped: [], dropped: [] };
    const stopped = state.active.map((entry) => entry.cue);
    const dropped = state.queued.map((entry) => entry.cue);
    this.activeCount -= state.active.length;
    this.queuedCount -= state.queued.length;
    state.active = [];
    state.queued = [];
    this.#pruneEmptyChannels();
    return { stopped, dropped };
  }

  /** Idempotent full clear — used on generation dispose; no cues are promoted afterwards. */
  clearAll() {
    const stopped = [];
    for (const state of this.channels.values()) {
      stopped.push(...state.active.map((entry) => entry.cue));
    }
    this.channels.clear();
    this.activeCount = 0;
    this.queuedCount = 0;
    return stopped;
  }

  dispose() {
    this.disposed = true;
    this.clearAll();
  }

  #findActive(cueInstanceId) {
    for (const state of this.channels.values()) {
      const index = state.active.findIndex((entry) => entry.cue.cueInstanceId === cueInstanceId);
      if (index !== -1) return { state, index };
    }
    return null;
  }

  #pruneEmptyChannels() {
    for (const [name, state] of this.channels) {
      if (state.active.length === 0 && state.queued.length === 0) this.channels.delete(name);
    }
  }

  stats() {
    return Object.freeze({
      generation: this.generation,
      channels: this.channels.size,
      activeCount: this.activeCount,
      queuedCount: this.queuedCount,
    });
  }
}
