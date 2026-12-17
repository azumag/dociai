// Issue #200: bounded observability buffer for the overlay cue runtime. Records ONE frozen entry
// per lifecycle transition (resolved/queued/dispatched/started/completed/skipped/replaced/error)
// with the identifiers the spec requires — plan/cue/event/trigger id, channel, mode, priority,
// timestamps, queue depth, active count, reason, generation, context. Asset IDs are recorded for
// correlation but asset handles/paths NEVER are (they are opaque runtime internals, and the spec
// explicitly forbids persisting them into traces).
//
// The buffer is a plain ring with a hard cap: a burst of redemptions must not grow memory without
// bound even if nothing ever drains the trace (mirrors the bounded-history pattern the event
// trigger console already uses).

export const DEFAULT_TRACE_MAX_ENTRIES = 500;

export class OverlayCueTrace {
  constructor({ maxEntries = DEFAULT_TRACE_MAX_ENTRIES } = {}) {
    this.maxEntries = Math.max(1, maxEntries);
    this.entries = [];
  }

  record(entry) {
    if (!entry || typeof entry !== "object") return false;
    const sanitized = {
      phase: typeof entry.phase === "string" ? entry.phase : "unknown",
      cueInstanceId: entry.cueInstanceId ?? null,
      planId: entry.planId ?? null,
      eventId: entry.eventId ?? null,
      triggerId: entry.triggerId ?? null,
      channel: entry.channel ?? null,
      mode: entry.mode ?? null,
      priority: typeof entry.priority === "number" ? entry.priority : null,
      at: typeof entry.at === "number" ? entry.at : null,
      queueDepth: typeof entry.queueDepth === "number" ? entry.queueDepth : null,
      activeCount: typeof entry.activeCount === "number" ? entry.activeCount : null,
      reason: entry.reason ?? null,
      assetIds: Array.isArray(entry.assetIds) ? Object.freeze([...entry.assetIds]) : null,
      generation: typeof entry.generation === "number" ? entry.generation : null,
      context: entry.context ?? null,
    };
    this.entries.push(Object.freeze(sanitized));
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
    return true;
  }

  list() {
    return Object.freeze([...this.entries]);
  }

  clear() {
    this.entries = [];
  }
}
