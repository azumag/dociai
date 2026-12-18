// Issue #202: the renderer's active-cue registry. Owns the Map, the hard cap, duplicate
// rejection, and the single cleanup funnel every exit path (natural completion, stop-cue,
// stop-channel, clear-all, generation change, disconnect) is forced through — so a resource
// (DOM node, Audio element, Animation, timer id) can never be dropped by one path and leaked
// by another.

export const MAX_ACTIVE_CUES = 16;

export class OverlayRuntimeState {
  constructor({ maxActive = MAX_ACTIVE_CUES } = {}) {
    this.maxActive = maxActive;
    this.cues = new Map();
  }

  has(id) {
    return this.cues.has(id);
  }

  get size() {
    return this.cues.size;
  }

  canAccept() {
    return this.cues.size < this.maxActive;
  }

  /** Registers a new active cue record. Returns null when the id is a duplicate or the cap is
   * reached — the caller turns that into the stable reject reason. */
  add(id, record) {
    if (this.cues.has(id) || !this.canAccept()) return null;
    this.cues.set(id, record);
    return record;
  }

  get(id) {
    return this.cues.get(id) ?? null;
  }

  delete(id) {
    return this.cues.delete(id);
  }

  /** Drains and returns every record — clear-all semantics. */
  drain() {
    const all = [...this.cues.values()];
    this.cues.clear();
    return all;
  }

  /** Removes and returns every record whose channel matches. */
  drainChannel(channel) {
    const matched = [];
    for (const [id, record] of this.cues) {
      if (record.channel === channel) {
        matched.push(record);
        this.cues.delete(id);
      }
    }
    return matched;
  }

  /** THE cleanup funnel. Everything a cue owns is released here exactly once — the `disposed`
   * flag on the record makes repeat invocation a no-op, which is what makes stop/clear/dispose
   * idempotent even when several teardown paths race (spec requirement). */
  static cleanupCue(record) {
    if (!record || record.disposed) return false;
    record.disposed = true;
    record.state = "done";
    for (const timer of record.timers) {
      try { clearTimeout(timer); } catch {}
    }
    record.timers.clear();
    for (const animation of record.animations) {
      try { animation.cancel(); } catch {}
    }
    record.animations.length = 0;
    if (record.audio) {
      try { record.audio.dispose(); } catch {}
      record.audio = null;
    }
    if (record.root) {
      try { record.root.remove(); } catch {}
      record.root = null;
    }
    record.image = null;
    return true;
  }
}
