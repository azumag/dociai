// #49: idle countdown の配線テスト — index.ts が行う LocalLlmService.onStateChange →
// IdleUnloadController の反応ロジック (ready=arm/touch, generating=touch, idle/unavailable=cancel)
// と、fire 時の unload 呼び出し・isBusy defer を、real controller + fake clock で検証する。
// service 本体の hook 発火は local-llm-service.test.mjs がカバーするので、ここでは配線側だけを見る。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);

async function loadController() {
  const result = await build({
    stdin: {
      contents: `export { IdleUnloadController, DEFAULT_IDLE_TIMEOUT_MS } from "./electron/main/services/local-llm/runtime/idle-unload-controller.ts";`,
      resolveDir: repoRoot,
      sourcefile: "idle-wiring-test.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-idle-wiring-test-"));
  const file = path.join(directory, "modules.mjs");
  await fs.writeFile(file, result.outputFiles[0].text);
  return { modules: await import(file), directory };
}

function makeFakeClock(startMs = 1_000_000) {
  let now = startMs;
  const timers = new Map();
  let seq = 0;
  return {
    clock: {
      now: () => now,
      setTimeout: (cb, ms) => { const id = ++seq; timers.set(id, { cb, fireAt: now + ms }); return id; },
      clearTimeout: (id) => timers.delete(id),
    },
    advance(ms) {
      now += ms;
      // fire due timers in order; re-armed timers are re-evaluated until none are due
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.fireAt <= now).sort((a, b) => a[1].fireAt - b[1].fireAt)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].cb();
      }
    },
    get now() { return now; },
  };
}

/** index.ts の onStateChange wiring と同じロジック（production と1箇所ずつ目視で対応させること） */
function wireStateChange(controller, event) {
  if (event.status === "ready") {
    if (controller.isArmed) controller.touch(); else controller.arm();
  } else if (event.status === "generating") {
    controller.touch();
  } else if (event.status === "idle" || event.status === "unavailable") {
    controller.cancel("stopped");
  }
}

test("wiring: ready arms the countdown; fire deadline triggers onIdleUnload exactly once", async () => {
  const { modules, directory } = await loadController();
  try {
    const { clock, advance } = makeFakeClock();
    let unloadCalls = 0;
    const events = [];
    const controller = new modules.IdleUnloadController({
      clock,
      idleTimeoutMs: 5 * 60_000,
      onIdleUnload: () => { unloadCalls += 1; },
      isBusy: () => false,
      onEvent: (e) => events.push(e.type),
    });
    wireStateChange(controller, { status: "ready" });
    assert.equal(controller.isArmed, true);
    assert.deepEqual(events, ["armed"]);
    advance(5 * 60_000 - 1000);
    assert.equal(unloadCalls, 0, "not fired before deadline");
    advance(1000);
    assert.equal(unloadCalls, 1, "fired at deadline");
    assert.ok(events.includes("fired"));
    advance(10 * 60_000);
    assert.equal(unloadCalls, 1, "does not re-fire after firing (countdown consumed)");
    controller.stop();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("wiring: generating touches the countdown so a long generation never gets unloaded mid-stream", async () => {
  const { modules, directory } = await loadController();
  try {
    const { clock, advance } = makeFakeClock();
    let unloadCalls = 0;
    let busy = false;
    const controller = new modules.IdleUnloadController({
      clock,
      idleTimeoutMs: 5 * 60_000,
      onIdleUnload: () => { unloadCalls += 1; },
      isBusy: () => busy,
    });
    wireStateChange(controller, { status: "ready" });
    advance(4 * 60_000);
    busy = true;
    wireStateChange(controller, { status: "generating" }); // generation starts at T+4min
    advance(4 * 60_000); // generation still running at T+8min — original deadline (T+5min) passed
    assert.equal(unloadCalls, 0, "touch reset the countdown; busy defer as backstop");
    busy = false;
    wireStateChange(controller, { status: "ready" }); // generation settled
    advance(4 * 60_000);
    assert.equal(unloadCalls, 0);
    advance(60_000);
    assert.equal(unloadCalls, 1, "fires 5min after generation settled");
    controller.stop();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("wiring: busy deferral re-arms even without any touch events", async () => {
  const { modules, directory } = await loadController();
  try {
    const { clock, advance } = makeFakeClock();
    let unloadCalls = 0;
    let busy = true; // busy from the start — arm never followed by touch
    const events = [];
    const controller = new modules.IdleUnloadController({
      clock,
      idleTimeoutMs: 60_000,
      onIdleUnload: () => { unloadCalls += 1; },
      isBusy: () => busy,
      onEvent: (e) => events.push(e.type),
    });
    wireStateChange(controller, { status: "ready" });
    advance(60_000);
    assert.equal(unloadCalls, 0, "busy defer suppresses fire");
    assert.ok(events.includes("deferred"));
    busy = false;
    advance(60_000);
    assert.equal(unloadCalls, 1, "fires once the defer window elapses while not busy");
    controller.stop();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("wiring: idle/unavailable cancels the countdown; manual keep-loaded (touch) postpones", async () => {
  const { modules, directory } = await loadController();
  try {
    const { clock, advance } = makeFakeClock();
    let unloadCalls = 0;
    const controller = new modules.IdleUnloadController({
      clock,
      idleTimeoutMs: 60_000,
      onIdleUnload: () => { unloadCalls += 1; },
      isBusy: () => false,
    });
    wireStateChange(controller, { status: "ready" });
    advance(30_000);
    wireStateChange(controller, { status: "idle" }); // explicit unload by user
    advance(120_000);
    assert.equal(unloadCalls, 0, "cancelled countdown never fires");
    // re-load → re-arm → keepLoaded touch at T+50s postpones fire to T+110s
    wireStateChange(controller, { status: "ready" });
    advance(50_000);
    controller.touch();
    advance(50_000);
    assert.equal(unloadCalls, 0, "keep-loaded touch postpones the deadline");
    advance(10_001);
    assert.equal(unloadCalls, 1);
    controller.stop();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("wiring: deadlineMs/idleTimeoutMs exposure matches arm state (IPC/snapshot surface)", async () => {
  const { modules, directory } = await loadController();
  try {
    const { clock, now } = makeFakeClock();
    const controller = new modules.IdleUnloadController({
      clock,
      idleTimeoutMs: 60_000,
      onIdleUnload: () => {},
      isBusy: () => false,
    });
    assert.equal(controller.deadlineMs, null, "not armed before ready");
    assert.equal(controller.idleTimeoutMs, 60_000);
    wireStateChange(controller, { status: "ready" });
    assert.equal(controller.deadlineMs, now + 60_000);
    controller.stop();
    assert.equal(controller.deadlineMs, null, "stop disarms");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("wiring: suspend stops the countdown and resume re-arms only when a model is still resident", async () => {
  // index.ts の powerMonitor wiring と同じロジック:
  //   suspend → controller.suspend()
  //   resume  → controller.resume() + (ready|generating かつ未 arm なら arm())
  // スリープ中の経過時間が idle としてカウントされないことを fake clock で固定する。
  const { modules, directory } = await loadController();
  try {
    const { clock, advance } = makeFakeClock();
    let unloadCalls = 0;
    let runtimeStatus = "ready";
    const controller = new modules.IdleUnloadController({
      clock,
      idleTimeoutMs: 60_000,
      onIdleUnload: () => { unloadCalls += 1; },
      isBusy: () => runtimeStatus === "generating" || runtimeStatus === "loading" || runtimeStatus === "unloading",
    });
    const onSuspend = () => controller.suspend();
    const onResume = () => {
      controller.resume();
      if ((runtimeStatus === "ready" || runtimeStatus === "generating") && !controller.isArmed) controller.arm();
    };

    wireStateChange(controller, { status: "ready" });
    advance(30_000); // 30s consumed of the 60s window
    onSuspend();
    advance(10 * 60_000); // machine asleep for 10 minutes — wall-clock must NOT count as idle
    onResume();
    assert.equal(unloadCalls, 0, "no fire across suspend/resume");
    assert.equal(controller.isArmed, true, "re-armed on resume because still resident");
    // suspend() は countdown を cancel する設計なので、resume 後の re-arm は残り時間ではなく
    // fresh な full window から始まる (安全側: スリープ明けに即 unload されない)。
    advance(59_000);
    assert.equal(unloadCalls, 0);
    advance(1_001);
    assert.equal(unloadCalls, 1, "fires only after a fresh full window post-resume");

    // resume with NO resident model must not re-arm
    const controller2 = new modules.IdleUnloadController({
      clock, idleTimeoutMs: 60_000, onIdleUnload: () => { unloadCalls += 1; }, isBusy: () => false,
    });
    wireStateChange(controller2, { status: "ready" });
    controller2.suspend();
    runtimeStatus = "idle"; // model was explicitly unloaded while suspended
    controller2.resume();
    const status = runtimeStatus;
    if ((status === "ready" || status === "generating") && !controller2.isArmed) controller2.arm();
    assert.equal(controller2.isArmed, false, "no re-arm when nothing is resident");
    controller.stop();
    controller2.stop();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
