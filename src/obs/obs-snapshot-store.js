const clip = (value, max) => {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
};
const freezeAttribution = (attribution, maxTextLength) => attribution
  ? Object.freeze({
      title: clip(attribution.title, maxTextLength),
      time: attribution.time,
      attribution: Object.freeze((attribution.attribution ?? []).map((entry) => Object.freeze({
        sourceName: clip(entry.sourceName, maxTextLength),
        url: entry.url ? clip(entry.url, maxTextLength) : null,
        licenseName: entry.licenseName ? clip(entry.licenseName, maxTextLength) : null,
        attributionRequired: Boolean(entry.attributionRequired),
      }))),
    })
  : null;
const freezeTopic = (topic, maxTextLength) => topic
  ? Object.freeze({ text: clip(topic.text, maxTextLength), time: topic.time, visible: topic.visible !== false, stale: topic.stale === true })
  : null;
// issue #201: snapshot carries ONLY the minimal overlay metadata — capabilities and a clearEpoch
// that increments on every clear-all / generation change. Transient cue playback state is never
// snapshotted: a reloaded/resynced overlay starts empty and only plays cues that arrive after the
// resync, because guessing at missed cues risks double playback and their expiry is unknowable.
const freezeOverlay = (overlay) => Object.freeze({ capabilities: Object.freeze([...(overlay?.capabilities ?? [])]), clearEpoch: Number(overlay?.clearEpoch) || 0 });
const freeze = (snapshot, maxTextLength) => Object.freeze({ ...snapshot, comment: snapshot.comment ? Object.freeze({ ...snapshot.comment }) : null, reply: snapshot.reply ? Object.freeze({ ...snapshot.reply }) : null, speech: snapshot.speech ? Object.freeze({ ...snapshot.speech }) : null, attribution: freezeAttribution(snapshot.attribution, maxTextLength), topic: freezeTopic(snapshot.topic, maxTextLength), overlay: freezeOverlay(snapshot.overlay) });

export class ObsSnapshotStore {
  constructor({ serverInstanceId = crypto.randomUUID(), maxTextLength = 500 } = {}) {
    this.serverInstanceId = serverInstanceId;
    this.maxTextLength = maxTextLength;
    this.snapshot = freeze({ serverInstanceId, generation: 0, sequence: 0, comment: null, reply: null, speech: null, attribution: null, topic: null, overlay: { capabilities: ["overlay-cue-v1"], clearEpoch: 0 } }, maxTextLength);
  }

  getSnapshot() { return this.snapshot; }

  apply(event, generation = this.snapshot.generation) {
    const changedGeneration = generation !== this.snapshot.generation;
    const next = { serverInstanceId: this.serverInstanceId, generation, sequence: changedGeneration ? 1 : this.snapshot.sequence + 1, comment: changedGeneration ? null : this.snapshot.comment, reply: changedGeneration ? null : this.snapshot.reply, speech: changedGeneration ? null : this.snapshot.speech, attribution: changedGeneration ? null : this.snapshot.attribution, topic: changedGeneration ? null : this.snapshot.topic, overlay: changedGeneration ? { ...this.snapshot.overlay, clearEpoch: this.snapshot.overlay.clearEpoch + 1 } : this.snapshot.overlay };
    if (event?.kind === "comment") next.comment = { author: clip(event.author, this.maxTextLength), text: clip(event.text, this.maxTextLength), time: Number(event.time) || Date.now() };
    if (event?.kind === "reply") next.reply = { personaName: clip(event.personaName, this.maxTextLength), text: clip(event.text, this.maxTextLength), color: event.color ?? "" };
    if (event?.kind === "speech") next.speech = { state: event.state === "speaking" ? "speaking" : "idle", personaName: clip(event.personaName, this.maxTextLength) };
    if (event?.kind === "news-attribution") next.attribution = { title: event.title, time: Number(event.time) || Date.now(), attribution: event.attribution ?? [] };
    // issue #293: 「只今のトピック」cue。snapshot 復元で再接続直後にも直近要約が出るよう保持する。
    if (event?.kind === "topic") next.topic = { text: event.text, time: Number(event.time) || Date.now(), visible: event.visible !== false, stale: event.stale === true };
    this.snapshot = freeze(next, this.maxTextLength);
    return this.snapshot;
  }

  /** Consumes one sequence number WITHOUT mutating snapshot content — transient overlay
   * cue/control envelopes share the server's sequence space (so gap detection stays coherent
   * across all message types) but must never become part of the resync state. */
  advance(generation = this.snapshot.generation) {
    const changedGeneration = generation !== this.snapshot.generation;
    const overlay = changedGeneration ? { ...this.snapshot.overlay, clearEpoch: this.snapshot.overlay.clearEpoch + 1 } : this.snapshot.overlay;
    this.snapshot = freeze({ ...this.snapshot, generation, sequence: changedGeneration ? 1 : this.snapshot.sequence + 1, comment: changedGeneration ? null : this.snapshot.comment, reply: changedGeneration ? null : this.snapshot.reply, speech: changedGeneration ? null : this.snapshot.speech, attribution: changedGeneration ? null : this.snapshot.attribution, topic: changedGeneration ? null : this.snapshot.topic, overlay }, this.maxTextLength);
    return this.snapshot;
  }

  /** Like advance(), but additionally bumps clearEpoch — used when a clear-all control goes out,
   * so a client that resyncs after missing the command still knows an epoch boundary passed. */
  advanceClearEpoch(generation = this.snapshot.generation) {
    this.snapshot = freeze({ ...this.snapshot, overlay: { ...this.snapshot.overlay, clearEpoch: this.snapshot.overlay.clearEpoch + 1 } }, this.maxTextLength);
    return this.advance(generation);
  }

  reset(generation) { return this.apply({ kind: "reset" }, generation); }
}
