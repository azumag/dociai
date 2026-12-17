// Issue #200: short-TTL duplicate-cue guard for the dispatcher/transport layer. The dedupe
// responsibilities are layered deliberately — EventSub duplicates are absorbed by the existing
// Main-process event-id dedupe (#89), duplicate ActionPlans by ActionRunner's own plan-id dedupe
// (#93), and THIS layer catches the same cueInstanceId/planId reaching the transport twice
// (obs protocol resend, a retried enqueue, a replace race). Keys must never be held indefinitely:
// TTL 5 minutes / 2000 entries matches the ActionRunner layer exactly (DEFAULT_DEDUPE_TTL_MS /
// DEFAULT_DEDUPE_MAX_ENTRIES) so the windows line up instead of one layer expiring long before
// the other.
//
// Reuses the REAL ResponseBudgetTracker primitive (the same bounded-TTL reserve/commit class
// ActionRunner and cooldown-tracker already use) rather than a bespoke Map-with-timestamps.
import { ResponseBudgetTracker } from "../personas/response-budget-tracker.js";

export const DEFAULT_CUE_DEDUPE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_CUE_DEDUPE_MAX_ENTRIES = 2_000;

export class OverlayCueDedupe {
  constructor({ ttlMs = DEFAULT_CUE_DEDUPE_TTL_MS, maxEntries = DEFAULT_CUE_DEDUPE_MAX_ENTRIES, clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.tracker = new ResponseBudgetTracker({ ttlMs, maxEntries, clock });
  }

  /** Returns true when `key` was already seen within the TTL (and records it otherwise). */
  isDuplicate(key, now = this.clock()) {
    if (typeof key !== "string" || !key) return false;
    const reservation = this.tracker.reserve(key, 1, now);
    if (!reservation) return true;
    this.tracker.commit(reservation, now);
    return false;
  }

  clear() {
    this.tracker.clear?.();
  }
}
