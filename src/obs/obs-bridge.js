import { ObsSnapshotStore } from "./obs-snapshot-store.js";
import { ObsClientRegistry } from "./obs-client-registry.js";
import { createEnvelope, validateEnvelope } from "./obs-protocol.js";
import { validateOverlayAckPayload } from "./overlay-protocol.js";

export class ObsBridge {
  constructor({ transport, getGeneration = () => 0, onError = () => {}, onOverlayAck = null, snapshotStore = new ObsSnapshotStore(), clients = new ObsClientRegistry() }) {
    this.transport = transport;
    this.getGeneration = getGeneration;
    this.onError = onError;
    this.onOverlayAck = onOverlayAck;
    this.snapshotStore = snapshotStore;
    this.clients = clients;
    this.disposed = false;
    if (this.transport?.start) this.transport.start((message) => this.receive(message));
    else if (this.transport) this.transport.onmessage = ({ data }) => this.receive(data);
  }
  publish(type, payload) {
    if (this.disposed) return false;
    try {
      const generation = this.getGeneration();
      // issue #201: overlay cue/control envelopes are transient events, not state. They share the
      // server's sequence space (advance()) so gap detection stays coherent across every message
      // type, but they never enter the snapshot — a resyncing client must not replay past
      // effects — and they never travel the legacy unversioned path, which predates the protocol
      // and has no way to express them safely.
      if (type === "overlay-cue" || type === "overlay-control") {
        const isClearAll = type === "overlay-control" && payload?.command === "clear-all";
        const advanced = isClearAll ? this.snapshotStore.advanceClearEpoch(generation) : this.snapshotStore.advance(generation);
        this.#send(createEnvelope(type, payload, { serverInstanceId: advanced.serverInstanceId, generation: advanced.generation, sequence: advanced.sequence }));
        return true;
      }
      this.snapshotStore.apply({ kind: type, ...payload }, generation);
      const snapshot = this.snapshot();
      // #106で protocol envelope/handshake transportへ置換するまで、既存OBS Browser Sourceとのwire互換を維持する。
      this.#send({ type, payload: { ...payload, generation } });
      this.#send(createEnvelope("state", { kind: type, ...payload }, snapshot));
      return true;
    }
    catch (error) { this.onError(error); return false; }
  }
  snapshot() { return this.snapshotStore.getSnapshot(); }
  receive(message) {
    if (this.disposed) return false;
    const valid = validateEnvelope(message);
    if (!valid.ok || !["hello", "snapshot-request", "heartbeat", "overlay-ack"].includes(message.type)) return false;
    const clientId = message.payload.clientId;
    if (typeof clientId !== "string" || !clientId) return false;
    // issue #201: renderer acks are the ONLY client->server semantic message the overlay protocol
    // allows. They are forwarded to the runtime dispatcher (diagnostic/completion signal — the
    // scheduler never blocks on them) and do not touch client registry/snapshot logic beyond the
    // hello bookkeeping below. targetClientId spoofing cannot escalate anything here because no
    // server command is ever accepted from clients: control only ever flows server->client.
    if (message.type === "overlay-ack") {
      if (!validateOverlayAckPayload(message.payload).ok) return false;
      try { this.onOverlayAck?.(message.payload); } catch (error) { this.onError(error); }
      return true;
    }
    this.clients.hello(clientId);
    if (message.type === "snapshot-request" || message.type === "hello") this.#send(createEnvelope("snapshot", this.snapshot(), { ...this.snapshot(), targetClientId: clientId }));
    if (message.type === "heartbeat") this.#send(createEnvelope("heartbeat", { clientId }, { ...this.snapshot(), targetClientId: clientId }));
    return true;
  }
  diagnostics() { return { clients: this.clients.list().length, snapshot: this.snapshot() }; }
  #send(message) { return this.transport?.postMessage?.(message) ?? this.transport?.send?.(message) ?? false; }
  dispose() { if (this.disposed) return false; this.disposed = true; if (this.transport && !this.transport.start) this.transport.onmessage = null; this.transport.close?.(); this.transport.stop?.(); return true; }
}
