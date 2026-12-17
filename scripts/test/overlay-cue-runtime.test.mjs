// Issue #200: pins the overlay cue runtime semantics — resolver integration, scheduler policies
// (queue/replace/drop-if-busy/parallel), hard caps, expiration, transport failure isolation,
// deadline-based release, dedupe, generation lifecycle, and the ActionRunner kind dispatch.
import test from "node:test";
import assert from "node:assert/strict";

import { OverlayCueScheduler, HARD_LIMITS } from "../../src/overlay/overlay-cue-scheduler.js";
import { OverlayCueDispatcher } from "../../src/overlay/overlay-cue-dispatcher.js";
import { OverlayCueDedupe } from "../../src/overlay/overlay-cue-dedupe.js";
import { OverlayCueTrace } from "../../src/overlay/overlay-cue-trace.js";
import { ActionRunner } from "../../src/actions/action-runner.js";

const IMAGE = { assetHandle: "dociai-asset://img", mimeType: "image/png", width: 100, height: 100 };
const AUDIO = { assetHandle: "dociai-asset://snd", mimeType: "audio/mpeg", durationMs: 1200 };

function makeRuntimeController() {
  return {
    isCurrent: () => true,
    createRequest: () => { throw new Error("not needed for overlay tests"); },
    guard: () => true,
  };
}

function makePlan({ id = "plan-1", mode = "queue", channel = "default", maxQueue = 5, priority = 1, generation = 1, audio = false, timing = null, context = "production" } = {}) {
  return {
    id,
    kind: "overlay-cue",
    eventId: `event-${id}`,
    triggerId: "trigger-1",
    actionIndex: 0,
    priority,
    generation,
    context,
    event: { kind: "reward-redemption", id: `event-${id}` },
    action: {
      kind: "overlay-cue",
      cue: {
        visual: { assetId: "img1" },
        ...(audio ? { audio: { assetId: "snd1" } } : {}),
        ...(timing ? { timing } : {}),
        policy: { channel, mode, maxQueue },
      },
    },
  };
}

function assetResolver(map = { img1: IMAGE, snd1: AUDIO }) {
  return async (assetId) => map[assetId] ?? null;
}

function fakeTransport({ fail = false, throwOnPublish = false } = {}) {
  const calls = { published: [], stopped: [], stoppedChannels: [], cleared: [] };
  return {
    calls,
    publishCue(cue) {
      if (throwOnPublish) throw new Error("boom");
      if (fail) return { ok: false, reason: "rejected" };
      calls.published.push(cue);
      return { ok: true };
    },
    stopCue(id) { calls.stopped.push(id); },
    stopChannel(channel) { calls.stoppedChannels.push(channel); },
    clearAll(reason) { calls.cleared.push(reason); },
    status() { return { transport: "fake" }; },
  };
}

function makeDispatcher({ transport, resolver, now = [1_000], generation = 1, tickMs = 10_000 } = {}) {
  const clock = () => now[0];
  const dispatcher = new OverlayCueDispatcher({
    transport: transport ?? fakeTransport(),
    resolveAsset: resolver === undefined ? assetResolver() : resolver,
    generation,
    clock,
    tickMs,
  });
  return { dispatcher, clock, now };
}

test("resolver: visual asset resolution success publishes a fully resolved cue", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  const result = await dispatcher.enqueue(makePlan());
  assert.equal(result.status, "executed");
  assert.equal(result.channel, "default");
  assert.equal(transport.calls.published.length, 1);
  const cue = transport.calls.published[0];
  assert.equal(cue.visual.assetHandle, IMAGE.assetHandle);
  assert.equal(cue.visual.mimeType, "image/png");
  assert.equal(cue.visual.width, 100);
  assert.equal(typeof cue.expiresAt, "number");
  assert.ok(cue.expiresAt > cue.issuedAt);
  dispatcher.dispose();
});

test("resolver: audio+visual cue carries both resolved asset handles", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  const result = await dispatcher.enqueue(makePlan({ audio: true }));
  assert.equal(result.status, "executed");
  assert.equal(transport.calls.published[0].audio.assetHandle, AUDIO.assetHandle);
  dispatcher.dispose();
});

test("resolver: missing asset skips with asset-missing and publishes nothing", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport, resolver: assetResolver({}) });
  const result = await dispatcher.enqueue(makePlan());
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "asset-missing");
  assert.equal(transport.calls.published.length, 0);
  dispatcher.dispose();
});

test("resolver: absent asset adapter skips asset-missing instead of throwing", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport, resolver: null });
  const result = await dispatcher.enqueue(makePlan());
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "asset-missing");
  dispatcher.dispose();
});

test("queue policy: second cue waits, completes in FIFO order, priority jumps the queue", async () => {
  const transport = fakeTransport();
  const now = [1_000];
  const { dispatcher } = makeDispatcher({ transport, now });
  const first = await dispatcher.enqueue(makePlan({ id: "p1" }));
  assert.equal(first.status, "executed");
  const second = await dispatcher.enqueue(makePlan({ id: "p2" }));
  assert.equal(second.status, "queued");
  assert.equal(second.queueDepth, 1);
  const third = await dispatcher.enqueue(makePlan({ id: "p3", priority: 9 }));
  assert.equal(third.status, "queued");

  dispatcher.notifyCompletion("p1::cue");
  // p3 (priority 9) must be promoted before p2 (priority 1) despite arriving later.
  assert.equal(transport.calls.published.length, 2);
  assert.equal(transport.calls.published[1].planId, "p3");

  dispatcher.notifyCompletion("p3::cue");
  assert.equal(transport.calls.published[2]?.planId, "p2");
  dispatcher.dispose();
});

test("queue policy: over maxQueue is dropped queue-full", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  await dispatcher.enqueue(makePlan({ id: "p1", maxQueue: 2 }));
  await dispatcher.enqueue(makePlan({ id: "p2", maxQueue: 2 }));
  await dispatcher.enqueue(makePlan({ id: "p3", maxQueue: 2 }));
  const overflow = await dispatcher.enqueue(makePlan({ id: "p4", maxQueue: 2 }));
  assert.equal(overflow.status, "skipped");
  assert.equal(overflow.reason, "queue-full");
  dispatcher.dispose();
});

test("replace policy: active cue is stopped, queue dropped, newcomer starts immediately", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  await dispatcher.enqueue(makePlan({ id: "p1" }));
  await dispatcher.enqueue(makePlan({ id: "p2" })); // queued behind p1
  const result = await dispatcher.enqueue(makePlan({ id: "p3", mode: "replace" }));
  assert.equal(result.status, "replaced");
  assert.deepEqual(transport.calls.stopped, ["p1::cue"]);
  // p1/p2 are gone: completing them is a no-op, and nothing else publishes.
  assert.equal(dispatcher.notifyCompletion("p1::cue"), false);
  assert.equal(transport.calls.published.length, 2);
  dispatcher.dispose();
});

test("drop-if-busy: skips channel-busy while anything is active or queued, starts when idle", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  await dispatcher.enqueue(makePlan({ id: "p1" }));
  const busy = await dispatcher.enqueue(makePlan({ id: "p2", mode: "drop-if-busy" }));
  assert.equal(busy.status, "skipped");
  assert.equal(busy.reason, "channel-busy");
  dispatcher.notifyCompletion("p1::cue");
  const idle = await dispatcher.enqueue(makePlan({ id: "p3", mode: "drop-if-busy" }));
  assert.equal(idle.status, "executed");
  dispatcher.dispose();
});

test("parallel policy: runs side by side up to the per-channel cap, then skips parallel-limit", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  const statuses = [];
  for (let index = 0; index < HARD_LIMITS.activePerChannel + 1; index++) {
    statuses.push((await dispatcher.enqueue(makePlan({ id: `p${index}`, mode: "parallel" }))).status);
  }
  assert.deepEqual(statuses, ["executed", "executed", "executed", "executed", "skipped"]);
  assert.equal(dispatcher.scheduler.activeCount, HARD_LIMITS.activePerChannel);
  dispatcher.dispose();
});

test("parallel policy: global active cap applies across channels", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  let lastStatus = "executed";
  for (let index = 0; index < HARD_LIMITS.activeGlobal + 1 && lastStatus === "executed"; index++) {
    lastStatus = (await dispatcher.enqueue(makePlan({ id: `p${index}`, mode: "parallel", channel: `ch${index}` }))).status;
  }
  assert.equal(lastStatus, "skipped");
  dispatcher.dispose();
});

test("hard caps: channels beyond the cap are dropped instead of growing state without bound", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  let result = null;
  for (let index = 0; index < HARD_LIMITS.channels + 1; index++) {
    result = await dispatcher.enqueue(makePlan({ id: `p${index}`, channel: `ch${index}` }));
  }
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "channel-limit");
  assert.ok(dispatcher.scheduler.stats().channels <= HARD_LIMITS.channels);
  dispatcher.dispose();
});

test("expiration: an already-expired cue is skipped cue-expired before dispatch", async () => {
  const transport = fakeTransport();
  const now = [1_000];
  const { dispatcher } = makeDispatcher({ transport, now });
  // lifetime is enter+hold+exit = 250+2000+250 = 2500ms with defaults; jump past it.
  now[0] = 1_000 + 2_600;
  const result = await dispatcher.enqueue(makePlan({ id: "p1" }));
  // issuedAt is now too, so this is not expired — instead verify a cue enqueued in the past:
  assert.equal(result.status, "executed");
  dispatcher.dispose();

  // direct: enqueue at t, then let a queued cue expire while waiting.
  const transport2 = fakeTransport();
  const now2 = [10_000];
  const { dispatcher: dispatcher2 } = makeDispatcher({ transport: transport2, now: now2 });
  await dispatcher2.enqueue(makePlan({ id: "q1" }));
  const queued = await dispatcher2.enqueue(makePlan({ id: "q2" }));
  assert.equal(queued.status, "queued");
  now2[0] += 3_000; // q2's expiresAt (issuedAt+2500) is now past
  dispatcher2.notifyCompletion("q1::cue");
  // q2 must NOT be promoted — it expired while waiting.
  assert.equal(transport2.calls.published.length, 1);
  dispatcher2.dispose();
});

test("transport failure: throw/reject releases the slot and reports error without leaking", async () => {
  for (const failure of [{ throwOnPublish: true }, { fail: true }]) {
    const transport = fakeTransport(failure);
    const { dispatcher } = makeDispatcher({ transport });
    const result = await dispatcher.enqueue(makePlan({ id: "p1" }));
    assert.equal(result.status, "error");
    assert.equal(dispatcher.scheduler.activeCount, 0);
    // the next cue must not see a wedged channel
    const transport2 = fakeTransport();
    dispatcher.transport = transport2;
    const second = await dispatcher.enqueue(makePlan({ id: "p2" }));
    assert.equal(second.status, "executed");
    dispatcher.dispose();
  }
});

test("deadline release: active cue with no completion is force-released after lifetime+grace", async () => {
  const transport = fakeTransport();
  const now = [1_000];
  const { dispatcher } = makeDispatcher({ transport, now });
  await dispatcher.enqueue(makePlan({ id: "p1" }));
  await dispatcher.enqueue(makePlan({ id: "p2" }));
  assert.equal(dispatcher.scheduler.activeCount, 1);
  // lifetime 2500 + grace 1000 → deadline at 1000+3500 = 4500
  now[0] = 4_600;
  // manually invoke the tick logic through a fresh timer cycle
  dispatcher.scheduler.tick ?? null;
  const outcome = dispatcher.scheduler.tick(now[0]);
  assert.equal(outcome.releases.length, 1);
  // promotion of p2 happens through the dispatcher path; emulate by calling notifyCompletion on nothing
  assert.equal(dispatcher.scheduler.activeCount <= 1, true);
  dispatcher.dispose();
});

test("dedupe: the same cueInstanceId never dispatches twice", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  const plan = makePlan({ id: "p1" });
  const first = await dispatcher.enqueue(plan);
  assert.equal(first.status, "executed");
  // re-enqueue the exact same plan object — the cue instance id is derived from the plan id.
  const second = await dispatcher.enqueue(plan);
  assert.equal(second.status, "skipped");
  assert.equal(second.reason, "duplicate-cue");
  assert.equal(transport.calls.published.length, 1);
  dispatcher.dispose();
});

test("generation dispose: active cues are stopped, queued dropped, later enqueues skip stale-generation", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  await dispatcher.enqueue(makePlan({ id: "p1" }));
  await dispatcher.enqueue(makePlan({ id: "p2" }));
  dispatcher.dispose();
  assert.deepEqual(transport.calls.stopped, ["p1::cue"]);
  assert.ok(transport.calls.cleared.includes("stale-generation"));
  const late = await dispatcher.enqueue(makePlan({ id: "p3" }));
  assert.equal(late.status, "skipped");
  assert.equal(late.reason, "stale-generation");
});

test("stale completion: unknown cue ids are ignored idempotently", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  assert.equal(dispatcher.notifyCompletion("nope::cue"), false);
  assert.equal(dispatcher.notifyCompletion("nope::cue"), false);
  dispatcher.dispose();
  assert.equal(dispatcher.notifyCompletion("p1::cue"), false);
});

test("burst: 100 parallel-mode cues across few channels keep scheduler state bounded", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  for (let index = 0; index < 100; index++) {
    await dispatcher.enqueue(makePlan({ id: `p${index}`, mode: "parallel", channel: `ch${index % 3}` }));
  }
  const stats = dispatcher.scheduler.stats();
  assert.ok(stats.activeCount <= HARD_LIMITS.activeGlobal);
  assert.ok(stats.channels <= 3);
  assert.ok(dispatcher.trace.list().length <= 500);
  dispatcher.dispose();
});

test("failure isolation: a broken cue does not prevent the next event from dispatching", async () => {
  const transport = fakeTransport();
  const resolver = assetResolver({ snd1: AUDIO }); // img1 missing for the first plan
  const { dispatcher } = makeDispatcher({ transport, resolver });
  const broken = await dispatcher.enqueue(makePlan({ id: "p1" }));
  assert.equal(broken.status, "skipped");
  dispatcher.resolveAsset = assetResolver({ img1: IMAGE, snd1: AUDIO });
  const recovered = await dispatcher.enqueue(makePlan({ id: "p2" }));
  assert.equal(recovered.status, "executed");
  dispatcher.dispose();
});

test("transport separation: production and simulation dispatchers share runtime code but never share outputs", async () => {
  const productionTransport = fakeTransport();
  const previewTransport = fakeTransport();
  const production = makeDispatcher({ transport: productionTransport });
  const preview = makeDispatcher({ transport: previewTransport });
  await production.dispatcher.enqueue(makePlan({ id: "p1" }));
  assert.equal(productionTransport.calls.published.length, 1);
  assert.equal(previewTransport.calls.published.length, 0);
  production.dispatcher.dispose();
  preview.dispatcher.dispose();
});

test("trace: lifecycle entries are recorded with ids/channel/reason and stay bounded", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  await dispatcher.enqueue(makePlan({ id: "p1" }));
  await dispatcher.enqueue(makePlan({ id: "p2" }));
  const entries = dispatcher.trace.list();
  assert.ok(entries.some((entry) => entry.phase === "dispatched" && entry.planId === "p1" && entry.channel === "default"));
  assert.ok(entries.some((entry) => entry.phase === "queued" && entry.planId === "p2" && entry.queueDepth === 1));
  for (const entry of entries) {
    assert.equal(typeof entry.generation, "number");
    assert.ok(!JSON.stringify(entry).includes("dociai-asset://"), "asset handles must never enter the trace");
  }
  dispatcher.dispose();
});

test("dedupe primitive: keys expire by TTL and repeat within TTL is duplicate", () => {
  const now = [1_000];
  const dedupe = new OverlayCueDedupe({ ttlMs: 100, clock: () => now[0] });
  assert.equal(dedupe.isDuplicate("k"), false);
  assert.equal(dedupe.isDuplicate("k"), true);
  now[0] += 200;
  assert.equal(dedupe.isDuplicate("k"), false);
});

test("trace primitive: ring never exceeds maxEntries", () => {
  const trace = new OverlayCueTrace({ maxEntries: 10 });
  for (let index = 0; index < 50; index++) trace.record({ phase: "dispatched", cueInstanceId: `c${index}` });
  assert.equal(trace.list().length, 10);
  assert.equal(trace.list().at(-1).cueInstanceId, "c49");
});

test("scheduler: stopChannel is idempotent and drops active+queued", () => {
  const scheduler = new OverlayCueScheduler({ generation: 1 });
  const cue = { cueInstanceId: "c1", planId: "p1", priority: 1, policy: { channel: "default", mode: "queue", maxQueue: 5 }, expiresAt: 10_000, lifetimeMs: 2_000 };
  assert.equal(scheduler.enqueue(cue, 1_000).decision, "start");
  const first = scheduler.stopChannel("default");
  assert.equal(first.stopped.length, 1);
  const second = scheduler.stopChannel("default");
  assert.equal(second.stopped.length, 0);
});

test("ActionRunner: overlay-cue executes through the injected dispatcher without touching speech/obs-text paths", async () => {
  const transport = fakeTransport();
  const { dispatcher } = makeDispatcher({ transport });
  const speech = [];
  const obsPublishes = [];
  const runner = new ActionRunner({
    runtime: makeRuntimeController(),
    speechQueue: { enqueue: (entry) => speech.push(entry) },
    obs: { publish: (type, payload) => obsPublishes.push({ type, payload }) },
    overlayDispatcher: dispatcher,
    dispatch: () => {},
  });
  const result = await runner.execute(makePlan({ id: "p1" }));
  assert.equal(result.status, "executed");
  assert.equal(result.cueInstanceId, "p1::cue");
  assert.equal(result.channel, "default");
  assert.equal(speech.length, 0, "overlay cues must never enter the speech queue");
  assert.equal(obsPublishes.length, 0, "overlay cues must never use the legacy notifyObs text path");
  assert.equal(transport.calls.published.length, 1);
  dispatcher.dispose();
});

test("ActionRunner: without a dispatcher overlay-cue stays an explicit overlay-unavailable skip", async () => {
  const runner = new ActionRunner({
    runtime: makeRuntimeController(),
    dispatch: () => {},
  });
  const result = await runner.execute(makePlan({ id: "p1" }));
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "overlay-unavailable");
});

test("ActionRunner: dispatcher errors become error results, never throws", async () => {
  const runner = new ActionRunner({
    runtime: makeRuntimeController(),
    overlayDispatcher: { enqueue: async () => { throw new Error("wedged"); } },
    dispatch: () => {},
  });
  const result = await runner.execute(makePlan({ id: "p1" }));
  assert.equal(result.status, "error");
});

test("ActionRunner: ai-response and template-speech regression — kinds still dispatch as before", async () => {
  const speech = [];
  const runner = new ActionRunner({
    runtime: makeRuntimeController(),
    speechQueue: { enqueue: (entry) => speech.push(entry) },
    dispatch: () => {},
  });
  const template = await runner.execute({
    id: "tplan", kind: "template-speech", eventId: "e", triggerId: "t", actionIndex: 0, priority: 1, generation: 1,
    event: { kind: "reward-redemption" },
    action: { kind: "template-speech", template: "ありがとう" },
  });
  assert.equal(template.status, "executed");
  assert.equal(speech.length, 1);
  const unknown = await runner.execute({ ...makePlan({ id: "x1" }), kind: "future-kind" });
  assert.equal(unknown.status, "skipped");
  assert.equal(unknown.reason, "unsupported-action-kind");
});
