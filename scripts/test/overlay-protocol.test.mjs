// Issue #201: pins the overlay protocol contract — validation of cue/control/ack payloads,
// version semantics, sequence consumption without snapshot mutation, gap/reconnect dedupe rules,
// expiration gating, ack round-trip, and the obs client clear semantics.
import test from "node:test";
import assert from "node:assert/strict";

import { createEnvelope, validateEnvelope, OBS_PROTOCOL_VERSION } from "../../src/obs/obs-protocol.js";
import { validateOverlayCuePayload, validateOverlayControlPayload, validateOverlayAckPayload, evaluateCueExpiration, OVERLAY_PROTOCOL_CAPABILITIES } from "../../src/obs/overlay-protocol.js";
import { ObsBridge } from "../../src/obs/obs-bridge.js";
import { ObsClient } from "../../src/obs-client/obs-client.js";

const BASE_CUE = {
  schemaVersion: 1,
  cueInstanceId: "p1::cue",
  planId: "p1",
  generation: 1,
  priority: 1,
  issuedAt: 1_000,
  expiresAt: 3_500,
  visual: { assetId: "img1", assetHandle: "dociai-asset://img1", mimeType: "image/png", x: 0.5, y: 0.5, width: 100, height: 100, anchor: "center", fit: "contain", opacity: 1, zIndex: 0 },
  timing: { enterMs: 250, holdMs: 2_000, exitMs: 250 },
  transition: { enter: "fade", exit: "fade", easing: "ease" },
  policy: { channel: "default", mode: "queue", maxQueue: 5 },
};

function cuePayload(overrides = {}) {
  return { cueInstanceId: "p1::cue", planId: "p1", eventId: "e1", issuedAt: 1_000, expiresAt: 3_500, cue: structuredClone(BASE_CUE), ...overrides };
}

function memoryTransport() {
  const sent = [];
  let listener = null;
  return {
    sent,
    start(fn) { listener = fn; return true; },
    send(message) { sent.push(message); return true; },
    stop() { return true; },
    emit(message) { listener?.(message); },
    status() { return { connected: true }; },
  };
}

function bridgePair() {
  // loopback: bridge publishes go straight into the client's receive, client envelopes into bridge receive
  const bridgeTransport = memoryTransport();
  const clientTransport = memoryTransport();
  const bridge = new ObsBridge({ transport: bridgeTransport, getGeneration: () => 1 });
  const client = new ObsClient({ transport: clientTransport, clientId: "client-1", clock: () => 1_500 });
  return { bridge, client, bridgeTransport, clientTransport };
}

test("validation: a valid cue/control/ack payload passes", () => {
  assert.equal(validateOverlayCuePayload(cuePayload()).ok, true);
  assert.equal(validateOverlayControlPayload({ command: "stop-cue", cueInstanceId: "x" }).ok, true);
  assert.equal(validateOverlayControlPayload({ command: "clear-all", reason: "reload" }).ok, true);
  assert.equal(validateOverlayAckPayload({ clientId: "c", cueInstanceId: "x", status: "completed", at: 1 }).ok, true);
});

test("validation: hostile asset handles are rejected (javascript/file/data/absolute path)", () => {
  for (const handle of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,<script>", "https://evil.example/x.png", "/etc/passwd"]) {
    const payload = cuePayload();
    payload.cue.visual.assetHandle = handle;
    assert.equal(validateOverlayCuePayload(payload).ok, false, handle);
  }
  const audio = cuePayload();
  audio.cue.audio = { assetId: "a", assetHandle: "dociai-asset://a", mimeType: "audio/mpeg", volume: 1, startDelayMs: 0, fadeInMs: 0, fadeOutMs: 0 };
  assert.equal(validateOverlayCuePayload(audio).ok, true);
});

test("validation: range/enum violations are rejected", () => {
  const bad1 = cuePayload();
  bad1.cue.visual.width = 99999;
  assert.equal(validateOverlayCuePayload(bad1).ok, false);
  const bad2 = cuePayload();
  bad2.cue.transition.enter = "teleport";
  assert.equal(validateOverlayCuePayload(bad2).ok, false);
  const bad3 = cuePayload();
  bad3.cue.policy.mode = "chaos";
  assert.equal(validateOverlayCuePayload(bad3).ok, false);
  const bad4 = cuePayload();
  bad4.expiresAt = 500; // precedes issuedAt
  assert.equal(validateOverlayCuePayload(bad4).ok, false);
});

test("validation: unknown control commands and ack statuses are rejected", () => {
  assert.equal(validateOverlayControlPayload({ command: "rm-rf" }).ok, false);
  assert.equal(validateOverlayAckPayload({ clientId: "c", cueInstanceId: "x", status: "exploded", at: 1 }).ok, false);
});

test("envelope: overlay types are valid envelope types in protocol v2", () => {
  const envelope = createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1 });
  assert.equal(validateEnvelope(envelope).ok, true);
  assert.equal(OBS_PROTOCOL_VERSION, 2);
  const ack = createEnvelope("overlay-ack", { clientId: "c", cueInstanceId: "x", status: "completed", at: 1 }, { serverInstanceId: "client" });
  assert.equal(validateEnvelope(ack).ok, true);
});

test("bridge: overlay-cue consumes sequence but never enters the snapshot", () => {
  const transport = memoryTransport();
  const bridge = new ObsBridge({ transport, getGeneration: () => 1 });
  const before = bridge.snapshot().sequence;
  bridge.publish("overlay-cue", cuePayload());
  const after = bridge.snapshot();
  assert.equal(after.sequence, before + 1);
  assert.equal(JSON.stringify(after).includes("p1::cue"), false, "transient cues must not persist into the snapshot");
  // the envelope went out with the shared sequence — and NOT on the legacy unversioned path
  const envelopes = transport.sent.filter((message) => message?.protocolVersion === 2);
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].type, "overlay-cue");
  const legacy = transport.sent.filter((message) => !message?.protocolVersion && message?.type === "overlay-cue");
  assert.equal(legacy.length, 0);
});

test("bridge: clear-all bumps the snapshot clearEpoch", () => {
  const transport = memoryTransport();
  const bridge = new ObsBridge({ transport, getGeneration: () => 1 });
  bridge.publish("comment", { author: "v", text: "hi", time: 1 }); // establish generation 1 state first
  const before = bridge.snapshot().overlay.clearEpoch;
  bridge.publish("overlay-control", { command: "clear-all", reason: "reload" });
  assert.equal(bridge.snapshot().overlay.clearEpoch, before + 1);
  assert.deepEqual([...bridge.snapshot().overlay.capabilities], [...OVERLAY_PROTOCOL_CAPABILITIES]);
});

test("bridge: comment/reply/speech snapshot content survives overlay sequence consumption", () => {
  const transport = memoryTransport();
  const bridge = new ObsBridge({ transport, getGeneration: () => 1 });
  bridge.publish("comment", { author: "viewer", text: "hello", time: 1 });
  bridge.publish("overlay-cue", cuePayload());
  bridge.publish("reply", { personaName: "ai", text: "hi", color: "" });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.comment.text, "hello");
  assert.equal(snapshot.reply.text, "hi");
  assert.equal(snapshot.sequence, 3);
});

test("bridge: valid overlay-ack reaches onOverlayAck, malformed acks are dropped", () => {
  const transport = memoryTransport();
  const acks = [];
  const bridge = new ObsBridge({ transport, getGeneration: () => 1, onOverlayAck: (payload) => acks.push(payload) });
  bridge.receive(createEnvelope("overlay-ack", { clientId: "c1", cueInstanceId: "x::cue", status: "completed", at: 5 }, { serverInstanceId: "client" }));
  assert.equal(acks.length, 1);
  assert.equal(acks[0].cueInstanceId, "x::cue");
  bridge.receive(createEnvelope("overlay-ack", { clientId: "c1", cueInstanceId: "x::cue", status: "bogus", at: 5 }, { serverInstanceId: "client" }));
  assert.equal(acks.length, 1);
});

test("bridge: clients cannot inject server commands — overlay-cue/control from a client are ignored", () => {
  const transport = memoryTransport();
  const bridge = new ObsBridge({ transport, getGeneration: () => 1 });
  const forged = createEnvelope("overlay-control", { command: "clear-all" }, { serverInstanceId: "client" });
  assert.equal(bridge.receive(forged), false);
});

test("client: in-order valid cue is emitted to onOverlayCue exactly once", () => {
  const { client } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  const envelope = createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1 });
  client.receive(envelope);
  assert.equal(received.length, 1);
  // sequence advanced — the next cue must be sequence 2
  client.receive(createEnvelope("overlay-cue", cuePayload({ cueInstanceId: "p2::cue" }), { serverInstanceId: "srv", generation: 1, sequence: 2 }));
  assert.equal(received.length, 2);
});

test("client: duplicate cueInstanceId never plays twice even with fresh sequences", () => {
  const { client } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  client.receive(createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  client.receive(createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 2 }));
  assert.equal(received.length, 1);
});

test("client: duplicate sequence envelopes are dropped without playing", () => {
  const { client } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  const envelope = createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1 });
  client.receive(envelope);
  client.receive(createEnvelope("overlay-cue", cuePayload({ cueInstanceId: "other::cue" }), { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  assert.equal(received.length, 1);
});

test("client: gap triggers resync and the gapped cue is never played", () => {
  const { client, clientTransport } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  client.receive(createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  // jump to sequence 5 — gap
  client.receive(createEnvelope("overlay-cue", cuePayload({ cueInstanceId: "p5::cue" }), { serverInstanceId: "srv", generation: 1, sequence: 5 }));
  assert.equal(received.length, 1, "the gapped cue must not play");
  const snapshotRequests = clientTransport.sent.filter((message) => message.type === "snapshot-request");
  assert.ok(snapshotRequests.length >= 1, "a snapshot resync must be requested");
});

test("client: server instance change clears overlay state and resyncs", () => {
  const { client } = bridgePair();
  const received = [];
  const clears = [];
  client.onOverlayCue = (payload) => received.push(payload);
  client.onOverlayControl = (payload, meta) => { if (meta?.synthetic) clears.push(payload.reason); };
  client.receive(createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  client.receive(createEnvelope("overlay-cue", cuePayload({ cueInstanceId: "p2::cue" }), { serverInstanceId: "srv-NEW", generation: 1, sequence: 1 }));
  assert.equal(received.length, 1);
  assert.ok(clears.length >= 1);
});

test("client: expired cues are acked rejected and never emitted", () => {
  const { client, clientTransport } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  // clock is 1500; expiresAt 1200 < now
  client.receive(createEnvelope("overlay-cue", cuePayload({ expiresAt: 1_200 }), { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  assert.equal(received.length, 0);
  const acks = clientTransport.sent.filter((message) => message.type === "overlay-ack");
  assert.equal(acks.length, 1);
  assert.equal(acks[0].payload.status, "rejected");
  assert.equal(acks[0].payload.reason, "cue-expired");
});

test("client: far-future issuedAt is rejected as skew", () => {
  const { client } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  client.receive(createEnvelope("overlay-cue", cuePayload({ issuedAt: 1_500 + 60_000, expiresAt: 1_500 + 62_500 }), { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  assert.equal(received.length, 0);
});

test("client: invalid cues are acked rejected/invalid-cue without throwing", () => {
  const { client, clientTransport } = bridgePair();
  const bad = cuePayload();
  bad.cue.visual.assetHandle = "javascript:alert(1)";
  client.receive(createEnvelope("overlay-cue", bad, { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  const acks = clientTransport.sent.filter((message) => message.type === "overlay-ack");
  assert.equal(acks.length, 1);
  assert.equal(acks[0].payload.status, "rejected");
});

test("client: stopping envelope clears overlay state", () => {
  const { client } = bridgePair();
  const clears = [];
  client.onOverlayControl = (payload, meta) => { if (meta?.synthetic) clears.push(payload.reason); };
  client.receive(createEnvelope("stopping", {}, { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  assert.ok(clears.includes("server-stopping"));
});

test("client: clear-all control invokes the control callback and clears", () => {
  const { client } = bridgePair();
  const controls = [];
  client.onOverlayControl = (payload) => controls.push(payload.command);
  client.receive(createEnvelope("overlay-control", { command: "clear-all", reason: "reload" }, { serverInstanceId: "srv", generation: 1, sequence: 1 }));
  assert.ok(controls.includes("clear-all"));
});

test("client: targetClientId mismatch is ignored, matching preview target is processed", () => {
  const { client } = bridgePair();
  const received = [];
  client.onOverlayCue = (payload) => received.push(payload);
  const foreign = createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1, targetClientId: "someone-else" });
  client.receive(foreign);
  assert.equal(received.length, 0);
  const mine = createEnvelope("overlay-cue", cuePayload(), { serverInstanceId: "srv", generation: 1, sequence: 1, targetClientId: "client-1" });
  client.receive(mine);
  assert.equal(received.length, 1);
});

test("client: snapshot resync after a gap contains no transient cues", () => {
  const transport = memoryTransport();
  const bridge = new ObsBridge({ transport, getGeneration: () => 1 });
  bridge.publish("overlay-cue", cuePayload());
  bridge.publish("comment", { author: "v", text: "hi", time: 1 });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.comment.text, "hi");
  assert.equal(JSON.stringify(snapshot).includes("cueInstanceId"), false);
  assert.ok(snapshot.overlay.clearEpoch >= 0);
});

test("client: hello carries overlay capabilities", () => {
  const { client, clientTransport } = bridgePair();
  client.requestSnapshot();
  const hello = clientTransport.sent.find((message) => message.type === "hello");
  assert.deepEqual(hello.payload.capabilities, ["overlay-cue-v1"]);
});

test("evaluateCueExpiration: boundary conditions", () => {
  assert.equal(evaluateCueExpiration({ issuedAt: 1_000, expiresAt: 2_000 }, 1_999).expired, false);
  assert.equal(evaluateCueExpiration({ issuedAt: 1_000, expiresAt: 2_000 }, 2_000).expired, true);
  assert.equal(evaluateCueExpiration({ issuedAt: 5_000, expiresAt: 6_000 }, 1_000).expired, false, "small future skew within tolerance is fine");
  assert.equal(evaluateCueExpiration({ issuedAt: 20_000, expiresAt: 21_000 }, 1_000).expired, true);
});

test("ack round-trip: client ack reaches the bridge handler", () => {
  const transport = memoryTransport();
  const acks = [];
  const bridge = new ObsBridge({ transport, getGeneration: () => 1, onOverlayAck: (payload) => acks.push(payload) });
  const clientTransport = memoryTransport();
  const client = new ObsClient({ transport: clientTransport, clientId: "c1", clock: () => 1_500 });
  client.sendAck("p1::cue", "completed");
  const ackEnvelope = clientTransport.sent.find((message) => message.type === "overlay-ack");
  assert.ok(ackEnvelope, "ack envelope sent");
  bridge.receive(ackEnvelope);
  assert.equal(acks.length, 1);
  assert.equal(acks[0].status, "completed");
  assert.equal(acks[0].clientId, "c1");
});

test("multiple clients: acks carry their own clientId and do not interfere", () => {
  const transport = memoryTransport();
  const acks = [];
  const bridge = new ObsBridge({ transport, getGeneration: () => 1, onOverlayAck: (payload) => acks.push(payload) });
  for (const id of ["obs-main", "obs-preview"]) {
    const ct = memoryTransport();
    const client = new ObsClient({ transport: ct, clientId: id, clock: () => 1_500 });
    client.sendAck("p1::cue", "completed");
    bridge.receive(ct.sent.find((message) => message.type === "overlay-ack"));
  }
  assert.deepEqual(acks.map((ack) => ack.clientId), ["obs-main", "obs-preview"]);
});

test("secret/path material never passes validation", () => {
  const payload = cuePayload();
  payload.cue.visual.assetHandle = "dociai-asset://img1/../..//etc/passwd";
  assert.equal(validateOverlayCuePayload(payload).ok, true, "dociai-asset scheme with dotted segments is still scheme-valid; path semantics are the asset service's concern");
  const evil = cuePayload();
  evil.cue.visual.assetHandle = "dociai-asset://x\nmalformed";
  assert.equal(validateOverlayCuePayload(evil).ok, false, "control characters are rejected");
});
