// 初回導入 wizard (#81)。hardware 確認 → 推奨選択 → license/容量確認 → download →
// load/test → completed の導線を state machine に従って描画する。
//
// 設計上の規律:
// - download の進捗は snapshot job を見る — wizard 独自の polling は持たない。
//   window close/reopen でも job は repository 側で継続し、snapshot 再購読で再同期する
//   (issue の「windowを閉じてもjobを継続し再表示時同期」)。
// - total 不明の job は indeterminate 表示 (#82/#81 共通の規律)。
// - license acceptance は download start input の licenseAccepted へ必須連動する —
//   未同意で start すると repository 側が reject するので UI 側でも未然に防ぐ。
// - test step は #82 の test console を再利用する (issue の「実装を共通化する」)。
// - unsupported 候補は理由つき disabled で選択自体を許さない。risky は二段階確認。
import { createWizardStateMachine } from "./wizard-state-machine.js";
import { createTestConsole } from "../views/test-console.js";

function gb(bytes) {
  return Number.isFinite(bytes) ? Math.round(bytes / 1e9) : "?";
}

const VERDICT_LABELS = Object.freeze({
  recommended: "推奨",
  possible: "可能",
  risky: "risky",
  unsupported: "非対応",
  unknown: "不明",
});

// Hugging Face token の secret key — main 側 model-download-service が参照する
// キーと一致させる (electron/main/services/local-llm/models/model-download-service.ts)。
const HF_TOKEN_SECRET_KEY = "local-llm.huggingface-token";

export function createFirstRunWizard({ bridge, document, restore = null, onSnapshotChange = null, onComplete = null }) {
  const machine = createWizardStateMachine({ restore });
  let riskyConfirmed = false;
  // 速度/ETA は snapshot job の bytesDownloaded の差分から推定する — job record には
  // 速度が載らず、進捗 event の IPC 配線もないため (snapshot republish 間隔が天然の
  // throttle になる)。clock は注入可能にして test を deterministic にする。
  const progressSamples = new Map(); // jobId -> { bytes, atMs }
  const clock = () => Date.now();
  let hfTokenSaved = null; // null=未確認 / true / false — secrets.status で初期化
  let hfTokenMessage = null;
  let disposed = false;
  const listeners = [];
  let testConsole = null;

  function persist() {
    onSnapshotChange?.(machine.snapshot());
  }

  function on(eventTarget, type, listener) {
    eventTarget.addEventListener(type, listener);
    listeners.push([eventTarget, type, listener]);
  }

  function el(tag, text = null) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    return node;
  }

  // ---------------------------------------------------------------------------------------------
  // step renderers
  // ---------------------------------------------------------------------------------------------

  function renderHardware({ snapshot }) {
    const root = el("div");
    root.appendChild(el("h3", "端末の確認"));
    const hardware = snapshot?.hardware ?? null;
    const runtime = snapshot?.runtime ?? null;
    const list = el("ul");
    if (hardware) {
      // shape は model-manager snapshot の hardware summary (cpu.cores / ram / gpu.backend)
      // に合わせる — overview view と同じ source を見る。
      if (hardware.cpu) list.appendChild(el("li", `CPU: ${hardware.cpu.cores ?? "?"} コア`));
      if (hardware.ram) list.appendChild(el("li", `メモリ: ${gb(hardware.ram.totalBytes)}GB (利用可能 ${gb(hardware.ram.availableBytes)}GB)`));
      list.appendChild(el("li", `GPU: ${hardware.gpu?.backend?.name ?? "検出されませんでした"}`));
    }
    // native runtime の availability — CPU fallback 可能ならその旨も出す (issue の受入
    // テスト「native unavailableだがCPU fallback可能」に対応)。
    if (runtime?.available === false) {
      list.appendChild(el("li", "native runtime は利用できません (CPU fallback の model は動作します)"));
    } else if (runtime?.available === true) {
      list.appendChild(el("li", "native runtime は利用可能です"));
    }
    root.appendChild(list);
    root.appendChild(renderHfTokenSection());
    root.appendChild(navButtons({ showBack: false }));
    return root;
  }

  // Hugging Face token の入力・保存・削除 (#81 追加TODO)。gated model の download に
  // 必要。token 本体は描画しない — 保存済みかどうかの status だけを出す (secret を
  // DOM に載せない)。保存先は secrets IPC (#42 SecretStore)。
  function renderHfTokenSection() {
    const section = el("section");
    section.className = "wizard-hf-token";
    section.appendChild(el("h4", "Hugging Face token (gated model 用)"));
    const status = el("p", hfTokenSaved === null ? "状態を確認しています…" : hfTokenSaved ? "token は保存済みです" : "token は未保存です (gated model で必要になります)");
    section.appendChild(status);
    if (hfTokenMessage) section.appendChild(el("p", hfTokenMessage));
    const input = document.createElement("input");
    input.type = "password";
    input.setAttribute("aria-label", "Hugging Face token");
    input.placeholder = "hf_...";
    section.appendChild(input);
    const save = el("button", "保存");
    save.type = "button";
    on(save, "click", async () => {
      const value = input.value?.trim();
      if (!value) { hfTokenMessage = "token を入力してください"; rerender(); return; }
      const result = await bridge.secrets.set({ key: HF_TOKEN_SECRET_KEY, value });
      hfTokenSaved = Boolean(result.ok);
      hfTokenMessage = result.ok ? "保存しました" : `保存に失敗しました: ${result.error?.message ?? "不明なエラー"}`;
      rerender();
    });
    section.appendChild(save);
    const remove = el("button", "削除");
    remove.type = "button";
    on(remove, "click", async () => {
      const result = await bridge.secrets.remove(HF_TOKEN_SECRET_KEY);
      hfTokenSaved = result.ok ? false : hfTokenSaved;
      hfTokenMessage = result.ok ? "削除しました" : `削除に失敗しました: ${result.error?.message ?? "不明なエラー"}`;
      rerender();
    });
    section.appendChild(remove);
    return section;
  }

  // 初期 status の取得は fire-and-forget — 結果は rerender で反映する。
  if (bridge.secrets?.status) {
    void bridge.secrets.status([HF_TOKEN_SECRET_KEY]).then((result) => {
      if (!result.ok || disposed) return;
      const entry = (result.value ?? []).find((s) => s.key === HF_TOKEN_SECRET_KEY) ?? result.value?.[0];
      hfTokenSaved = Boolean(entry?.present ?? entry?.configured ?? entry);
      rerender();
    }).catch(() => {});
  }

  function renderRecommendation({ snapshot }) {
    const root = el("div");
    root.appendChild(el("h3", "推奨 model の選択"));
    const candidates = (snapshot?.models ?? [])
      .filter((row) => row.installState !== "installed")
      .sort((a, b) => verdictRank(a) - verdictRank(b));
    if (candidates.length === 0) {
      root.appendChild(el("p", "選択可能な model がありません。すでにすべて導入済みか、catalog を取得できていません。"));
    }
    for (const row of candidates) {
      const verdict = row.plan?.verdict ?? "unknown";
      const displayName = row.installed?.displayName ?? row.catalog?.name ?? row.id;
      const sizeBytes = row.catalog?.sizeBytes ?? 0;
      const label = el("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "wizard-model";
      radio.value = row.id;
      // unsupported は理由つき disabled — 選択して失敗する導線を作らない (受入条件:
      // 「危険なmodel/planの根拠と代替案を導入前に確認できる」)。
      radio.disabled = verdict === "unsupported";
      if (machine.selectedModelId === row.id) radio.checked = true;
      on(radio, "change", () => { machine.selectModel(row.id); persist(); });
      label.appendChild(radio);
      const sizeGb = sizeBytes ? ` / ${(sizeBytes / 1e9).toFixed(1)}GB` : "";
      label.appendChild(el("span", ` ${displayName} [${VERDICT_LABELS[verdict]}${sizeGb}]`));
      const reasons = row.plan?.estimate?.reasons ?? [];
      if (reasons.length) {
        const reasonsList = el("ul");
        for (const reason of reasons) reasonsList.appendChild(el("li", reason));
        label.appendChild(reasonsList);
      }
      root.appendChild(label);
    }
    root.appendChild(navButtons({}));
    return root;
  }

  function verdictRank(row) {
    return { recommended: 0, possible: 1, risky: 2, unknown: 3, unsupported: 4 }[row.plan?.verdict] ?? 3;
  }

  function renderConfirmation({ snapshot }) {
    const root = el("div");
    root.appendChild(el("h3", "確認"));
    const row = (snapshot?.models ?? []).find((m) => m.id === machine.selectedModelId);
    if (!row) {
      root.appendChild(el("p", "選択された model が見つかりません。選択へ戻ってください。"));
      root.appendChild(navButtons({ nextDisabled: true }));
      return root;
    }
    const plan = row.plan ?? {};
    const displayName = row.installed?.displayName ?? row.catalog?.name ?? row.id;
    const sizeBytes = row.catalog?.sizeBytes ?? 0;
    const licenseName = row.catalog?.license?.name ?? null;
    const planReasons = plan.estimate?.reasons ?? [];
    const list = el("ul");
    list.appendChild(el("li", `model: ${displayName}`));
    list.appendChild(el("li", `download size: ${sizeBytes ? (sizeBytes / 1e9).toFixed(2) + "GB" : "不明"}`));
    if (licenseName) list.appendChild(el("li", `license: ${licenseName}`));
    if (plan.backend) list.appendChild(el("li", `runtime plan: backend=${plan.backend} context=${plan.contextSize ?? "?"} gpuLayers=${plan.gpuLayers ?? 0}`));
    if (plan.verdict === "risky") {
      const warning = el("p", `この plan は risky です: ${planReasons.join("、") || "根拠は catalog の評価を参照"}`);
      warning.className = "wizard-risk-warning";
      root.appendChild(warning);
      // risky は二段階確認 — checkbox で根拠を確認したことを明示させる
      const riskyLabel = el("label");
      const riskyCheck = document.createElement("input");
      riskyCheck.type = "checkbox";
      riskyCheck.checked = riskyConfirmed;
      on(riskyCheck, "change", () => { riskyConfirmed = riskyCheck.checked; rerender(); });
      riskyLabel.appendChild(riskyCheck);
      riskyLabel.appendChild(el("span", " 上記の根拠を確認し、risky plan で続行します"));
      root.appendChild(riskyLabel);
    }
    const licenseLabel = el("label");
    const licenseCheck = document.createElement("input");
    licenseCheck.type = "checkbox";
    licenseCheck.checked = machine.licenseAccepted;
    on(licenseCheck, "change", () => {
      if (licenseCheck.checked) machine.acceptLicense();
      persist();
      rerender();
    });
    licenseLabel.appendChild(licenseCheck);
    licenseLabel.appendChild(el("span", " license に同意します"));
    root.appendChild(list);
    root.appendChild(licenseLabel);
    const needsRiskyConfirm = plan.verdict === "risky" && !riskyConfirmed;
    root.appendChild(navButtons({ nextDisabled: !machine.licenseAccepted || needsRiskyConfirm, nextLabel: "download を開始" }));
    return root;
  }

  function estimateSpeed(job) {
    const nowMs = clock();
    const prev = progressSamples.get(job.id);
    progressSamples.set(job.id, { bytes: job.bytesDownloaded, atMs: nowMs });
    if (!prev || nowMs <= prev.atMs || job.bytesDownloaded <= prev.bytes) return null;
    const bytesPerSecond = (job.bytesDownloaded - prev.bytes) / ((nowMs - prev.atMs) / 1000);
    const etaSeconds = job.expectedSizeBytes > 0 ? Math.max(0, Math.round((job.expectedSizeBytes - job.bytesDownloaded) / bytesPerSecond)) : null;
    return { bytesPerSecond, etaSeconds };
  }

  function formatSpeed(bytesPerSecond) {
    if (bytesPerSecond >= 1_000_000) return `${(bytesPerSecond / 1_000_000).toFixed(1)} MB/s`;
    if (bytesPerSecond >= 1_000) return `${Math.round(bytesPerSecond / 1_000)} KB/s`;
    return `${Math.round(bytesPerSecond)} B/s`;
  }

  function formatEta(seconds) {
    if (seconds == null) return null;
    if (seconds >= 60) return `残り約${Math.round(seconds / 60)}分`;
    return `残り約${seconds}秒`;
  }

  function renderDownload({ snapshot }) {
    const root = el("div");
    root.appendChild(el("h3", "download / install"));
    // job の特定は machine の downloadJobId を第一に、reopen/restart で id を失った場合は
    // 選択 model の最新 job を snapshot から探す (issue: 「windowを閉じてもjobを継続し
    // 再表示時同期」)。複数 job がある場合は updatedAt 最新を優先する。
    const jobs = snapshot?.jobs ?? [];
    const job = jobs.find((j) => j.id === machine.downloadJobId)
      ?? jobs.filter((j) => j.catalogModelId === machine.selectedModelId).sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0]
      ?? null;
    if (job && machine.downloadJobId !== job.id) machine.setDownloadJobId(job.id);
    if (!job) {
      root.appendChild(el("p", "download を開始しています…"));
    } else {
      const indeterminate = !(job.expectedSizeBytes > 0);
      const percent = indeterminate ? null : Math.floor((job.bytesDownloaded / job.expectedSizeBytes) * 100);
      const status = el("p", `${job.state}${percent != null ? ` (${percent}%)` : ""}`);
      status.setAttribute("role", "status");
      root.appendChild(status);
      // 速度/ETA — 初回 sample では差分が取れないので出さない (偽の値を出さない)。
      // active 状態の時だけ計算する。
      if (["downloading", "verifying", "installing"].includes(job.state)) {
        const speed = estimateSpeed(job);
        if (speed && speed.bytesPerSecond > 0) {
          const eta = formatEta(speed.etaSeconds);
          root.appendChild(el("p", `${formatSpeed(speed.bytesPerSecond)}${eta ? ` / ${eta}` : ""}`));
        }
      }
      const bar = el("span");
      bar.className = indeterminate ? "job-progress indeterminate" : "job-progress";
      bar.setAttribute("role", "progressbar");
      if (percent != null) {
        bar.setAttribute("aria-valuemin", "0");
        bar.setAttribute("aria-valuemax", "100");
        bar.setAttribute("aria-valuenow", String(percent));
      }
      root.appendChild(bar);
      if (["queued", "downloading", "verifying", "installing"].includes(job.state)) {
        const cancel = el("button", "キャンセル");
        cancel.type = "button";
        on(cancel, "click", () => { void bridge.localLlm.download.cancel({ jobId: job.id, deletePartial: true }); });
        root.appendChild(cancel);
      } else if (job.state === "failed") {
        machine.fail(job.error ?? "download に失敗しました");
        // 失敗理由は step 内にも直接出す — machine.error の box は render 順序上この pass
        // では描画されないため、ここで独立に表示する (retry 可否の判断材料なので)。
        const failureDetail = el("p", `失敗: ${job.error?.message ?? "download に失敗しました"}`);
        failureDetail.setAttribute("role", "alert");
        root.appendChild(failureDetail);
        const retry = el("button", "再試行");
        retry.type = "button";
        on(retry, "click", async () => {
          machine.clearError();
          const result = await bridge.localLlm.download.retry(job.id);
          if (result.ok) machine.setDownloadJobId(result.value?.id ?? job.id);
          rerender();
        });
        root.appendChild(retry);
      } else if (job.state === "completed") {
        // step 遷移は render 内で行わない — render pass 中に machine を進めると画面が
        // download step に滞留する (実機検証で検出)。遷移は onSnapshot 側で行い、ここは
        // 完了表示のみ出す。
        root.appendChild(el("p", "install が完了しました。test へ進みます。"));
      }
    }
    root.appendChild(navButtons({ nextHidden: true }));
    return root;
  }

  function renderTest({ snapshot }) {
    const root = el("div");
    root.appendChild(el("h3", "動作 test"));
    root.appendChild(el("p", "model を load して sandbox test で応答を確認してください。runtime tab と同じ console で、配信経路へは流れません。"));
    const holder = el("div");
    if (!testConsole) testConsole = createTestConsole({ bridge });
    // wizard の test は選択した model が resident になっている前提 — load 操作は runtime
    // tab 側で行う。resident でない場合はその旨を出すのみ (自動 load しない: OOM 等で
    // plan 見直しが必要な場合に back-to-selection できるよう失敗をユーザーに委ねる)。
    const runtimeModelId = snapshot?.runtime?.status === "ready" || snapshot?.runtime?.status === "generating" ? snapshot.runtime?.modelId ?? null : null;
    holder.appendChild(testConsole.render({ modelId: runtimeModelId }));
    root.appendChild(holder);
    const done = el("button", "test 完了 — 次へ");
    done.type = "button";
    on(done, "click", () => { machine.next(); persist(); rerender(); });
    root.appendChild(done);
    root.appendChild(navButtons({ nextHidden: true }));
    return root;
  }

  function renderCompleted() {
    const root = el("div");
    root.appendChild(el("h3", "導入完了"));
    root.appendChild(el("p", "model の導入と test が完了しました。次は connector を作成して persona へ割り当てると配信で利用できます。"));
    const finish = el("button", "wizard を閉じる");
    finish.type = "button";
    on(finish, "click", () => { onComplete?.(); });
    root.appendChild(finish);
    return root;
  }

  function renderCancelled() {
    const root = el("div");
    root.appendChild(el("h3", "wizard はキャンセルされました"));
    root.appendChild(el("p", "download job が進行中の場合は裏側で継続しています。導入済み画面から確認できます。"));
    const close = el("button", "閉じる");
    close.type = "button";
    on(close, "click", () => { onComplete?.(); });
    root.appendChild(close);
    return root;
  }

  function navButtons({ showBack = true, nextDisabled = false, nextLabel = "次へ", nextHidden = false }) {
    const nav = el("div");
    nav.className = "wizard-nav";
    if (showBack && machine.step !== "hardware") {
      const back = el("button", "戻る");
      back.type = "button";
      on(back, "click", () => { machine.back(); persist(); rerender(); });
      nav.appendChild(back);
    }
    if (!nextHidden && !["download", "test"].includes(machine.step)) {
      const next = el("button", nextLabel);
      next.type = "button";
      next.disabled = nextDisabled;
      on(next, "click", async () => {
        if (machine.step === "confirmation") {
          // download start は confirmation 通過の effect — machine は副作用を持たないので
          // ここで start し、jobId を保持してから step を進める。失敗時は進まない。
          const result = await bridge.localLlm.download.start({ kind: "catalog", catalogModelId: machine.selectedModelId, licenseAccepted: machine.licenseAccepted });
          if (!result.ok) {
            machine.fail(result.error?.message ?? "download の開始に失敗しました");
            persist();
            rerender();
            return;
          }
          machine.setDownloadJobId(result.value?.id ?? null);
        }
        machine.next();
        persist();
        rerender();
      });
      nav.appendChild(next);
    }
    if (!["completed", "cancelled"].includes(machine.step)) {
      const cancel = el("button", "wizard を中断");
      cancel.type = "button";
      on(cancel, "click", () => { machine.cancel(); persist(); rerender(); });
      nav.appendChild(cancel);
    }
    return nav;
  }

  let container = null;
  // 最新 snapshot は onSnapshot で保持する — mount 直後は props 無しで描画されるため、
  // 保持しないと snapshot 依存の step (hardware/recommendation/download) が永久に空に
  // なる (実機検証で検出された blocker)。
  let latestSnapshot = null;
  function rerender() {
    if (!container || disposed) return;
    container.replaceChildren(render({ snapshot: latestSnapshot }));
  }

  function render(props) {
    if (props?.snapshot) latestSnapshot = props.snapshot;
    const root = el("div");
    root.className = "first-run-wizard";
    root.setAttribute("data-wizard-step", machine.step);
    const errorBox = machine.error ? el("p", `エラー: ${machine.error.message}`) : null;
    if (errorBox) {
      errorBox.setAttribute("role", "alert");
      root.appendChild(errorBox);
    }
    switch (machine.step) {
      case "hardware": root.appendChild(renderHardware(props)); break;
      case "recommendation": root.appendChild(renderRecommendation(props)); break;
      case "confirmation": root.appendChild(renderConfirmation(props)); break;
      case "download": root.appendChild(renderDownload(props)); break;
      case "test": root.appendChild(renderTest(props)); break;
      case "completed": root.appendChild(renderCompleted()); break;
      case "cancelled": root.appendChild(renderCancelled()); break;
      default: root.appendChild(el("p", `unknown step: ${machine.step}`));
    }
    return root;
  }

  return {
    machine,
    render,
    mount(element) {
      container = element;
      rerender();
    },
    // snapshot 更新で download 進捗と runtime 状態を再同期する (reopen/restart 復元も
    // 同じ経路 — restore snapshot + 最新 snapshot の両方で状態が決まる)。
    onSnapshot(snapshot) {
      if (disposed) return;
      latestSnapshot = snapshot;
      // download 完了の遷移は render ではなくここで行う — render pass 中に step を進めると
      // 画面が滞留するため。遷移後に persist してから再描画する。
      if (machine.step === "download") {
        const jobs = snapshot?.jobs ?? [];
        const job = jobs.find((j) => j.id === machine.downloadJobId)
          ?? jobs.filter((j) => j.catalogModelId === machine.selectedModelId).sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0]
          ?? null;
        if (job?.state === "completed") {
          machine.next();
          persist();
        }
      }
      // download/test 以外の step でも再描画する — hardware 情報や recommendation 候補は
      // snapshot 依存であり、初回 mount 時に snapshot が間に合わない場合があるため。
      rerender();
    },
    dispose() {
      disposed = true;
      for (const [target, type, listener] of listeners) target.removeEventListener?.(type, listener);
      listeners.length = 0;
      testConsole?.dispose();
    },
  };
}
