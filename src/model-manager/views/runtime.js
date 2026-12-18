// Runtime view (#82 slice 1) — runtime の現在状態と次に取れる操作を1画面で示す。
// issue の受入条件: "model runtimeの現在状態と次に取れる操作が分かる"。
// error code からの action 提示: NATIVE_UNAVAILABLE/OUT_OF_MEMORY/BUSY 等を
// 色だけでなくテキスト+次の操作として明示する ("statusを色だけで表現しない")。

const STATUS_LABELS = Object.freeze({
  unknown: "確認中",
  unavailable: "利用不可",
  idle: "待機中 (model 未load)",
  loading: "load中",
  ready: "ready",
  generating: "生成中",
  unloading: "unload中",
  error: "エラー",
});

const LOAD_PHASE_LABELS = Object.freeze({
  resolving: "model を解決中",
  validating_path: "path を検証中",
  verifying_file: "file を検証中",
  checking_busy: "状態を確認中",
  unloading_previous: "前の model を unload 中",
  initializing_backend: "backend を初期化中",
  loading_model: "model を読み込み中",
  creating_context: "context を作成中",
  creating_session: "session を作成中",
  finalizing: "仕上げ中",
});

/** error code → 次に取れる操作。issue: "OOM/hash/native等のerror codeからactionを提示" */
function actionHintFor(errorShape, capabilities) {
  if (!errorShape) return null;
  switch (errorShape.code) {
    case "NATIVE_UNAVAILABLE":
      return "native backend が利用できません。アプリの再インストールまたは対応 platform での利用を確認してください。";
    case "OUT_OF_MEMORY":
      return "メモリ不足です。より小さい model を選ぶか、カタログ画面で fit「推奨」の model を確認してください。";
    case "INVALID_GGUF":
    case "UNSUPPORTED_MODEL":
      return "model file が不正または未対応です。導入済み画面から再 download または repair を検討してください。";
    case "BUSY":
      return "生成が実行中です。完了を待つか、キャンセルしてから操作してください。";
    case "MODEL_NOT_INSTALLED":
      return "model が導入されていません。カタログ画面から download してください。";
    case "CONTEXT_OVERFLOW":
      return "入力が context 長を超えています。短い入力で試してください。";
    default:
      return errorShape.retryable ? "再試行できます。繰り返し失敗する場合は diagnostic を確認してください。" : null;
  }
}

export function renderRuntimeView({ runtimeState, installedModels, actions }) {
  const container = document.createElement("div");
  container.className = "model-manager-runtime";

  const heading = document.createElement("h3");
  heading.textContent = "ランタイム";
  container.appendChild(heading);

  // 現在状態 — status を色だけで表現しない (テキストラベルを必ず併記)
  const statusSection = document.createElement("section");
  const statusLine = document.createElement("p");
  statusLine.className = "runtime-status-line";
  statusLine.textContent = `状態: ${STATUS_LABELS[runtimeState.status] ?? runtimeState.status}`;
  statusSection.appendChild(statusLine);

  const detail = runtimeState.detail;
  if (detail?.status === "ready" || detail?.status === "generating") {
    const modelLine = document.createElement("p");
    modelLine.textContent = `model: ${detail.model.displayName} / backend: ${detail.model.backend} / context: ${detail.model.contextSize}`;
    statusSection.appendChild(modelLine);
  }
  if (runtimeState.status === "loading" && runtimeState.loadPhase) {
    const phase = document.createElement("p");
    phase.className = "muted";
    phase.textContent = LOAD_PHASE_LABELS[runtimeState.loadPhase] ?? runtimeState.loadPhase;
    phase.setAttribute("role", "status");
    statusSection.appendChild(phase);
  }
  if (runtimeState.capabilities && runtimeState.capabilities.available === false) {
    const reason = document.createElement("p");
    reason.className = "muted";
    reason.textContent = `利用不可の理由: ${runtimeState.capabilities.reason ?? "不明"}`;
    statusSection.appendChild(reason);
  }
  container.appendChild(statusSection);

  // #49 idle countdown — resident model が置かれている場合の自動 unload までの残り時間。
  // deadlineMs は絶対時刻なので描画時点の差分を出し、tick は controller の 1s interval が駆動する。
  const idleInfo = detail?.idle;
  if ((runtimeState.status === "ready" || runtimeState.status === "generating") && idleInfo?.deadlineMs) {
    const remainingSec = Math.max(0, Math.round((idleInfo.deadlineMs - Date.now()) / 1000));
    const minutes = Math.floor(remainingSec / 60);
    const seconds = remainingSec % 60;
    const countdown = document.createElement("p");
    countdown.className = "runtime-idle-countdown muted";
    countdown.dataset.mmKey = "runtime-idle-countdown";
    countdown.textContent = remainingSec > 0
      ? `無操作時の自動 unload まで あと${minutes > 0 ? `${minutes}分` : ""}${seconds}秒`
      : "まもなく自動 unload されます";
    statusSection.appendChild(countdown);
  }

  // エラーと action 提示
  if (runtimeState.error || detail?.status === "error") {
    const errorShape = detail?.status === "error" ? detail.error : null;
    const errorBox = document.createElement("div");
    errorBox.className = "runtime-error";
    errorBox.setAttribute("role", "alert");
    const message = document.createElement("p");
    message.textContent = runtimeState.error ?? errorShape?.message ?? "不明なエラー";
    errorBox.appendChild(message);
    const hint = actionHintFor(errorShape, runtimeState.capabilities);
    if (hint) {
      const hintLine = document.createElement("p");
      hintLine.className = "runtime-action-hint";
      hintLine.textContent = hint;
      errorBox.appendChild(hintLine);
    }
    container.appendChild(errorBox);
  }

  // 操作 — 次に取れる操作を状態から決定する
  const actionBar = document.createElement("div");
  actionBar.className = "runtime-action-bar";
  const busy = runtimeState.actionInFlight;

  if (runtimeState.status === "idle" || runtimeState.status === "error") {
    const loadSelect = document.createElement("select");
    loadSelect.setAttribute("aria-label", "load する model");
    loadSelect.dataset.mmKey = "runtime-load-select";
    for (const model of installedModels) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = model.displayName ?? model.id;
      loadSelect.appendChild(option);
    }
    actionBar.appendChild(loadSelect);
    const loadButton = document.createElement("button");
    loadButton.type = "button";
    loadButton.textContent = "load";
    loadButton.disabled = busy || installedModels.length === 0;
    loadButton.addEventListener("click", () => { if (loadSelect.value) actions.loadModel(loadSelect.value); });
    actionBar.appendChild(loadButton);
    if (installedModels.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "導入済み model がありません。カタログ画面から download してください。";
      actionBar.appendChild(empty);
    }
  }
  if (runtimeState.status === "ready") {
    const unload = document.createElement("button");
    unload.type = "button";
    unload.textContent = "unload";
    unload.disabled = busy;
    unload.addEventListener("click", () => actions.unloadModel());
    actionBar.appendChild(unload);
    if (detail?.idle?.deadlineMs) {
      const keep = document.createElement("button");
      keep.type = "button";
      keep.textContent = "loadしたままにする";
      keep.title = "自動 unload の countdown をリセットします";
      keep.addEventListener("click", () => actions.keepLoaded());
      actionBar.appendChild(keep);
    }
  }
  if (runtimeState.status === "generating" && detail?.requestId) {
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "生成をキャンセル";
    cancel.disabled = busy;
    cancel.addEventListener("click", () => actions.cancelGeneration(detail.requestId));
    actionBar.appendChild(cancel);
  }
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.textContent = "再検出";
  refresh.disabled = busy;
  refresh.addEventListener("click", () => actions.refresh());
  actionBar.appendChild(refresh);
  container.appendChild(actionBar);
  return container;
}
