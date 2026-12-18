// Runtime view の controller (#82 slice 1)。model-manager の snapshot 経由の summary とは別に、
// runtime IPC (state/capabilities/load/unload/cancel) と generation event stream を直接扱う。
// snapshot summary は「一覧の一部としての runtime」、こちらは「操作対象としての runtime」。
//
// event 購読は dialog open/close に連動し、close 時に必ず解除する (#80 と同じ規律)。

const GENERATION_EVENT_TYPE = "localLlm:runtime:generation";
const LOAD_PROGRESS_EVENT_TYPE = "localLlm:runtime:load-progress";

export function createRuntimeController({ bridge, onChange }) {
  const listeners = [];
  let unsubs = [];
  let state = {
    status: "unknown",       // unknown | unavailable | idle | loading | ready | generating | unloading | error
    detail: null,            // raw LocalLlmState (+ additive `idle` countdown field from main)
    capabilities: null,
    loadPhase: null,
    error: null,
    actionInFlight: false,
  };
  // #49 idle countdown: snapshots/refresh do not republish every second, so the ticking
  // "あとN秒でunload" is driven by this interval. It only emits while a deadline is actually
  // armed (ready/generating with a resident model) — never while the user is interacting with
  // the load-model select in idle state, where a 1Hz rebuild would yank the control away.
  let tickTimer = null;

  const emit = () => onChange({ ...state });

  async function refresh() {
    if (!bridge?.localLlm?.runtime) {
      state = { ...state, status: "unavailable", detail: null, error: null };
      emit();
      return;
    }
    const [stateResult, capabilitiesResult] = await Promise.all([
      bridge.localLlm.runtime.state(),
      bridge.localLlm.runtime.capabilities(),
    ]);
    if (!stateResult.ok) {
      state = { ...state, status: "error", error: stateResult.error?.message ?? "状態を取得できません" };
      emit();
      return;
    }
    const detail = stateResult.value;
    state = {
      ...state,
      status: detail.status,
      detail,
      capabilities: capabilitiesResult.ok ? capabilitiesResult.value : null,
      error: null,
    };
    emit();
  }

  async function action(fn) {
    if (state.actionInFlight) return;
    state = { ...state, actionInFlight: true };
    emit();
    try {
      const result = await fn();
      if (result && result.ok === false) {
        state = { ...state, actionInFlight: false, error: result.error?.message ?? "操作に失敗しました" };
        emit();
      }
      // 成功時の状態は event/refresh へ委ねる — load/unload は phase event で進行が見える
    } finally {
      state = { ...state, actionInFlight: false };
      await refresh();
    }
  }

  return {
    getState: () => ({ ...state }),
    start() {
      if (!bridge?.events?.subscribe) return;
      unsubs = [
        bridge.events.subscribe(LOAD_PROGRESS_EVENT_TYPE, (event) => {
          state = { ...state, loadPhase: event.phase };
          emit();
        }),
        // generation events は test console (slice 2) が消費する。runtime view は状態遷移の
        // 追従だけ行い、token 自体はここでは扱わない。
        bridge.events.subscribe(GENERATION_EVENT_TYPE, (event) => {
          if (event.type === "done" || event.type === "cancelled" || event.type === "error") void refresh();
        }),
      ];
      void refresh();
      tickTimer = setInterval(() => {
        if (state.detail?.idle?.deadlineMs) emit();
      }, 1000);
    },
    dispose() {
      for (const unsub of unsubs) unsub();
      unsubs = [];
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    },
    loadModel: (modelId) => action(() => bridge.localLlm.runtime.load({ modelId })),
    unloadModel: () => action(() => bridge.localLlm.runtime.unload()),
    cancelGeneration: (requestId) => action(() => bridge.localLlm.runtime.cancel(requestId)),
    // "keep loaded" — countdown をリセットする。action() 経由にしない: refresh を待たずに
    // deadline を即時反映したいのと、inFlight ガードで連打を抑える必要がない (冪等)。
    keepLoaded: async () => {
      if (!bridge?.localLlm?.runtime?.keepLoaded) return;
      const result = await bridge.localLlm.runtime.keepLoaded();
      if (result?.ok && state.detail?.idle) {
        state = { ...state, detail: { ...state.detail, idle: { ...state.detail.idle, deadlineMs: result.value?.deadlineMs ?? state.detail.idle.deadlineMs } } };
        emit();
      }
    },
    refresh,
  };
}

export { GENERATION_EVENT_TYPE, LOAD_PROGRESS_EVENT_TYPE };
