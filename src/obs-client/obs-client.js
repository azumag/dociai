import { createEnvelope, validateEnvelope } from "../obs/obs-protocol.js";
import { reduceObsMessage } from "./obs-reducer.js";
import { connectionState } from "./obs-connection-state.js";
import { OverlayCueDedupe } from "../overlay/overlay-cue-dedupe.js";
import { validateOverlayCuePayload, validateOverlayControlPayload, evaluateCueExpiration } from "../obs/overlay-protocol.js";

// Issue #201: the client side of the overlay protocol. Sequence semantics are shared with every
// other envelope — overlay cues consume server sequence numbers — BUT with transient-event rules
// layered on top:
//
//   - a cue is only ever processed when it arrives in-order ("next"); on gap/server-change/
//     new-generation the client resyncs and the cue is DROPPED, never replayed. Guessing at
//     gap-window cues is prohibited: their expiry is unknowable and replaying risks double
//     playback. Effects prefer at-most-once over completeness.
//   - cueInstanceId dedupe (bounded TTL) means a re-sent or duplicated envelope never plays
//     twice, independent of sequence dedupe.
//   - expiration is evaluated at receipt: expired or skewed cues are acked `rejected` and never
//     queued.
//   - reload/resync/stopping wipes ALL overlay state: the renderer starts empty and only plays
//     cues arriving after the resync.
//
// Acks flow back through the same transport as ordinary client envelopes; a failure to send one
// must never throw into the renderer.

export class ObsClient {
  constructor({ transport, clientId = crypto.randomUUID(), clock = () => Date.now(), handshakeTimeoutMs = 5_000, onState = () => {}, onSnapshot = () => {}, onOverlayCue = null, onOverlayControl = null, dedupeTtlMs, dedupeMaxEntries } = {}) {
    this.transport = transport; this.clientId = clientId; this.clock = clock; this.handshakeTimeoutMs = handshakeTimeoutMs; this.onState = onState; this.onSnapshot = onSnapshot;
    this.onOverlayCue = onOverlayCue; this.onOverlayControl = onOverlayControl;
    this.status = "waiting"; this.snapshot = { serverInstanceId: null, generation: 0, sequence: 0, comment: null, reply: null, speech: null, attribution: null, topic: null }; this.deadline = 0;
    this.overlayDedupe = new OverlayCueDedupe({ ...(dedupeTtlMs ? { ttlMs: dedupeTtlMs } : {}), ...(dedupeMaxEntries ? { maxEntries: dedupeMaxEntries } : {}), clock });
    // identity of the last resync-triggering change, so acks for pre-resync cues can be dropped
    // by the renderer layer if it tracks epochs (defense in depth — the dedupe clear below is
    // the primary mechanism).
    this.resyncCount = 0;
  }
  start() { this.transport.start((message) => this.receive(message)); this.requestSnapshot(); return true; }
  stop() { return this.transport.stop(); }
  requestSnapshot() { this.deadline = this.clock() + this.handshakeTimeoutMs; this.transport.send(createEnvelope("hello", { clientId: this.clientId, capabilities: ["overlay-cue-v1"] }, { serverInstanceId: "client", targetClientId: null })); this.transport.send(createEnvelope("snapshot-request", { clientId: this.clientId }, { serverInstanceId: "client", targetClientId: null })); }
  heartbeat() { return this.transport.send(createEnvelope("heartbeat", { clientId: this.clientId }, { serverInstanceId: "client", targetClientId: null })); }

  /** Sends one overlay-ack envelope back to the console/runtime. Never throws — a transport
   * failure is a dropped diagnostic, not a renderer crash. */
  sendAck(cueInstanceId, status, { reason } = {}) {
    try {
      return this.transport.send(createEnvelope("overlay-ack", { clientId: this.clientId, cueInstanceId, status, ...(reason ? { reason } : {}), at: this.clock() }, { serverInstanceId: "client", targetClientId: null }));
    } catch {
      return false;
    }
  }

  receive(message) {
    const valid = validateEnvelope(message);
    if (!valid.ok) { this.setStatus(valid.reason === "protocol-version" ? "incompatible" : "error"); return; }
    if (message.targetClientId && message.targetClientId !== this.clientId) return;
    if (message.type === "heartbeat") { this.deadline = this.clock() + this.handshakeTimeoutMs; this.setStatus("connected"); return; }
    if (message.type === "overlay-cue" || message.type === "overlay-control") { this.#receiveOverlay(message); return; }
    if (message.type === "stopping") { this.#clearOverlay("server-stopping"); return; }
    const reduced = reduceObsMessage(this.snapshot, message);
    if (["gap", "server-changed", "new-generation"].includes(reduced.verdict)) { this.#clearOverlay(reduced.verdict); this.requestSnapshot(); return; }
    if (reduced.verdict === "snapshot" || reduced.verdict === "next") { this.snapshot = reduced.state; this.deadline = this.clock() + this.handshakeTimeoutMs; this.setStatus("connected"); this.onSnapshot(this.snapshot); }
  }

  #receiveOverlay(message) {
    const verdict = reduceObsMessage(this.snapshot, message).verdict;
    // Out-of-order/duplicate/gap/resync-boundary cues are all dropped unprocessed. On the
    // boundary cases the resync machinery runs exactly as it does for state envelopes — the
    // snapshot contains no transient cues, so the overlay restarts empty by construction.
    if (["gap", "server-changed", "new-generation"].includes(verdict)) { this.#clearOverlay(verdict); this.requestSnapshot(); return; }
    if (verdict !== "next" && verdict !== "initial") return;
    this.snapshot = { ...this.snapshot, serverInstanceId: message.serverInstanceId, generation: message.generation, sequence: message.sequence };
    this.deadline = this.clock() + this.handshakeTimeoutMs;
    this.setStatus("connected");

    if (message.type === "overlay-control") {
      if (!validateOverlayControlPayload(message.payload).ok) return;
      if (message.payload.command === "clear-all") this.#clearOverlay(message.payload.reason ?? "clear-all", { echo: false });
      try { this.onOverlayControl?.(message.payload, { sendAck: null }); } catch {}
      return;
    }

    const payload = message.payload;
    if (!validateOverlayCuePayload(payload).ok) { this.sendAck(payload?.cueInstanceId ?? "invalid", "rejected", { reason: "invalid-cue" }); return; }
    if (this.overlayDedupe.isDuplicate(payload.cueInstanceId, this.clock())) return;
    const expiration = evaluateCueExpiration(payload, this.clock());
    if (expiration.expired) { this.sendAck(payload.cueInstanceId, "rejected", { reason: expiration.reason }); return; }
    try { this.onOverlayCue?.(payload, { sendAck: (status, options) => this.sendAck(payload.cueInstanceId, status, options) }); } catch {}
  }

  /** Wipes transient overlay state. `echo: false` skips re-invoking the control callback for the
   * clear-all command itself (the callback still runs once for the command envelope). */
  #clearOverlay(reason) {
    this.resyncCount++;
    this.overlayDedupe.clear();
    try { this.onOverlayControl?.({ command: "clear-all", reason }, { synthetic: true }); } catch {}
  }

  tick() { if (this.deadline && this.clock() > this.deadline) this.setStatus(connectionState(this.status, "timeout")); }
  setStatus(status) { if (this.status === status) return; this.status = status; this.onState(status); }
}
