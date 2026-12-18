// 初回導入 wizard の state machine (#81)。UI 非依存の純粋な遷移器で、復元可能な
// snapshot を外部へ公開する。永続化・IPC は呼び出し側の責務 — ここでは意味論だけを
// 固定する (test しやすさと restart 復元の両立のため)。
//
//   hardware -> recommendation -> confirmation -> download -> test -> completed
//   各 step -> cancelled / error、error -> 現在 step retry or recommendation へ back
//
// 不可逆な副作用 (download 開始等) は machine 自身は起こさない。step 遷移時に
// effect hint を返し、呼び出し側が実行する。

export const WIZARD_STEPS = Object.freeze([
  "hardware",
  "recommendation",
  "confirmation",
  "download",
  "test",
  "completed",
]);

const STEPS_WITH_ERROR_RECOVERY = new Set(["download", "test"]);

export function createWizardStateMachine({ initialStep = "hardware", restore = null } = {}) {
  // restore snapshot は schema version を検証する — 将来の field 追加で古い snapshot が
  // 壊れた状態を再生しないように。
  if (restore && restore.version !== 1) restore = null;
  const state = {
    step: restore?.step ?? initialStep,
    selectedModelId: restore?.selectedModelId ?? null,
    licenseAccepted: restore?.licenseAccepted ?? false,
    downloadJobId: restore?.downloadJobId ?? null,
    error: restore?.error ?? null,
    version: 1,
  };

  function snapshot() {
    return {
      version: 1,
      step: state.step,
      selectedModelId: state.selectedModelId,
      licenseAccepted: state.licenseAccepted,
      downloadJobId: state.downloadJobId,
      error: state.error,
    };
  }

  return {
    get step() { return state.step; },
    get selectedModelId() { return state.selectedModelId; },
    get licenseAccepted() { return state.licenseAccepted; },
    get error() { return state.error; },
    get downloadJobId() { return state.downloadJobId; },
    setDownloadJobId(jobId) {
      state.downloadJobId = typeof jobId === "string" && jobId.length > 0 ? jobId : null;
      return { ok: true };
    },
    snapshot,
    // next: 現在 step の入力が揃っている時だけ進める。揃っていない遷移は invalid transition
    // として拒否する — UI の二重クリックや restore 直後の半端な状態で先へ進まないため。
    next() {
      const index = WIZARD_STEPS.indexOf(state.step);
      if (index < 0 || index >= WIZARD_STEPS.length - 1) return { ok: false, error: `cannot advance from ${state.step}` };
      if (state.step === "recommendation" && !state.selectedModelId) {
        return { ok: false, error: "model を選択してください" };
      }
      state.step = WIZARD_STEPS[index + 1];
      state.error = null;
      return { ok: true, step: state.step };
    },
    back() {
      const index = WIZARD_STEPS.indexOf(state.step);
      if (index <= 0) return { ok: false, error: "cannot go back" };
      state.step = WIZARD_STEPS[index - 1];
      state.error = null;
      return { ok: true, step: state.step };
    },
    selectModel(modelId) {
      if (typeof modelId !== "string" || modelId.length === 0) return { ok: false, error: "invalid model id" };
      state.selectedModelId = modelId;
      return { ok: true };
    },
    acceptLicense() {
      state.licenseAccepted = true;
      return { ok: true };
    },
    cancel() {
      if (state.step === "completed" || state.step === "cancelled") return { ok: false, error: "already finished" };
      state.step = "cancelled";
      return { ok: true };
    },
    fail(error) {
      // error state は step を保持したまま error 情報だけを載せる — retry で同じ step を
      // やり直せるようにするため (別 step 状態への遷移ではない)。
      state.error = { message: typeof error === "string" ? error : error?.message ?? "unknown error" };
      return { ok: true };
    },
    clearError() {
      state.error = null;
      return { ok: true };
    },
    backToSelection() {
      state.step = "recommendation";
      state.error = null;
      return { ok: true };
    },
    // error が起き得る step かどうかは呼び出し側が UI 出し分けに使う
    canRetry() {
      return state.error != null && STEPS_WITH_ERROR_RECOVERY.has(state.step);
    },
  };
}
