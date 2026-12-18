// Model Manager の dialog shell (#80)。twitch-ui/views/overview.js と同じパターン:
// console page 内の <dialog> に mount し、開閉に合わせて controller の同期を開始/解除する。
//  - open(): showModal + controller.start() — 再表示時は必ず Main の最新 snapshot へ
//    再同期する (issue: "window再表示時にMainの最新stateへ同期する")。
//  - close: controller.dispose() — listener を解除する。Main 側の job (download等) は
//    window/dialog の生死と無関係に継続する (issue: "window close時にlistenerを解除し
//    Main jobは継続")。
import { createModelManagerController } from "./model-manager-controller.js";
import { renderOverviewView } from "./views/overview.js";
import { renderCatalogView } from "./views/catalog.js";
import { renderInstalledView } from "./views/installed.js";
import { renderRuntimeView } from "./views/runtime.js";
import { createRuntimeController } from "./runtime-controller.js";
import { createTestConsole } from "./views/test-console.js";
import { createRemoveModelDialog } from "./dialogs/remove-model-dialog.js";
import { createRepairPreviewDialog } from "./dialogs/repair-preview-dialog.js";
import { createFirstRunWizard } from "./wizard/first-run-wizard.js";

const ROUTE_LABELS = Object.freeze({
  overview: "概要",
  catalog: "カタログ",
  installed: "導入済み",
  runtime: "ランタイム",
});

export class ModelManagerApp {
  constructor(root, {
    document = root?.ownerDocument ?? globalThis.document,
    controller = null,
    bridge = globalThis.dociai,
  } = {}) {
    this.root = root;
    this.document = document;
    this.controller = controller ?? createModelManagerController({ bridge });
    this.unsubscribeStore = null;
    this.contentRoot = null;
    this.tabButtons = {};
    this.runtimeState = null;
    this.runtimeControllerBridge = bridge;
    this.testConsole = null;
    this.removeModelDialog = createRemoveModelDialog({ bridge, document });
    this.repairDialog = createRepairPreviewDialog({ bridge, document });
    this.runtimeController = createRuntimeController({
      bridge,
      onChange: (runtimeState) => {
        this.runtimeState = runtimeState;
        if (this.root?.open) this.#render(this.controller.store.getState());
      },
    });
    if (!root || !document?.createElement) return;
    this.#build();
  }

  #build() {
    const document = this.document;
    this.root.replaceChildren();

    const header = document.createElement("div");
    header.className = "model-manager-header";
    const title = document.createElement("h2");
    title.textContent = "モデルマネージャ";
    header.appendChild(title);
    // settings-ui.js と同じ close button パターン (Esc のみに依存しない)。
    const close = document.createElement("button");
    close.type = "button";
    close.className = "settings-close";
    close.setAttribute("aria-label", "閉じる");
    close.textContent = "×";
    close.addEventListener("click", () => this.close());
    header.appendChild(close);
    this.root.appendChild(header);

    // plain button の navigation bar にする。ARIA tabs pattern (role=tablist/tab) は
    // arrow key の roving focus 等の実装を伴わない限り misuse であり、さらに document 内に
    // 複数の tablist (settings dialog) があると document-level の [role="tab"] query が
    // 衝突する (settings e2e が実際に壊れた)。
    const tabs = document.createElement("div");
    tabs.className = "model-manager-tabs";
    for (const route of Object.keys(ROUTE_LABELS)) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = ROUTE_LABELS[route];
      button.addEventListener("click", () => this.controller.actions.navigate(route));
      this.tabButtons[route] = button;
      tabs.appendChild(button);
    }
    this.root.appendChild(tabs);

    this.contentRoot = document.createElement("div");
    this.contentRoot.className = "model-manager-content";
    this.root.appendChild(this.contentRoot);

    this.unsubscribeStore = this.controller.store.subscribe((state) => this.#render(state));
    this.#render(this.controller.store.getState());
  }

  #render(state) {
    for (const [route, button] of Object.entries(this.tabButtons)) {
      button.setAttribute("aria-current", state.view.route === route ? "true" : "false");
      button.classList.toggle("active", state.view.route === route);
    }
    if (!this.contentRoot) return;
    // filter 入力のたびに全再描画するため、フォーカス中の要素は key で同一要素を特定して
    // 再描画後に focus と caret を復元する。復元しないと1文字入力するごとに focus が
    // 外れて連続入力できない (実機検証で確認された不具合)。
    const activeElement = this.document.activeElement;
    const focusKey = activeElement?.dataset?.mmKey ?? null;
    const selection = focusKey && typeof activeElement.selectionStart === "number"
      ? [activeElement.selectionStart, activeElement.selectionEnd]
      : null;
    this.contentRoot.replaceChildren();

    // loading/empty/error/unavailable — issue が要求する4状態。empty は view 側が描画する
    // (catalog が空 / filter 結果が空) ので、ここでは sync 状態だけを扱う。
    if (state.sync.status === "loading") {
      const loading = this.document.createElement("p");
      loading.className = "muted";
      loading.textContent = "モデル情報を読み込んでいます…";
      this.contentRoot.appendChild(loading);
      return;
    }
    if (state.sync.status === "unavailable") {
      const unavailable = this.document.createElement("p");
      unavailable.className = "muted";
      unavailable.textContent = "この環境ではモデルマネージャを利用できません (Electron 版で開いてください)。";
      this.contentRoot.appendChild(unavailable);
      return;
    }
    if (state.sync.status === "error") {
      const error = this.document.createElement("p");
      error.className = "model-manager-error";
      error.textContent = `モデル情報の読み込みに失敗しました: ${state.sync.error?.message ?? "不明なエラー"}`;
      this.contentRoot.appendChild(error);
      const retry = this.document.createElement("button");
      retry.type = "button";
      retry.textContent = "再読み込み";
      retry.addEventListener("click", () => {
        // controller の started flag を経由しない再同期 — error 状態からの retry は
        // 利用者の明示操作なので必ず fetch し直す。
        this.controller.client.fetchSnapshot()
          .then((snapshot) => { if (snapshot) this.controller.store.dispatch({ type: "snapshot-applied", snapshot }); })
          .catch((cause) => this.controller.store.dispatch({ type: "snapshot-load-failed", message: cause?.message ?? "unknown error" }));
      });
      this.contentRoot.appendChild(retry);
      return;
    }

    const viewProps = { state, actions: this.controller.actions };
    if (state.view.route === "catalog") this.contentRoot.appendChild(renderCatalogView(viewProps));
    else if (state.view.route === "installed") {
      // 削除/repair の dialog は contentRoot の外 (shell 直下) に mount する — snapshot
      // event で contentRoot が再描画されても confirm 操作が中断されないようにするため。
      const dialogActions = {
        ...viewProps.actions,
        removeModel: async (modelId) => {
          const result = await this.removeModelDialog.open(modelId);
          if (result.ok) {
            this.root.appendChild(result.element);
            result.initialFocusElement?.focus?.();
          }
        },
        repairScan: async () => {
          const result = await this.repairDialog.open();
          if (result.ok) {
            this.root.appendChild(result.element);
            result.initialFocusElement?.focus?.();
          }
        },
        // download job 操作は IPC を直接叩き、結果は repository の onDidChange → snapshot
        // republish で画面へ反映される (楽観更新はしない — 失敗時の不整合を防ぐ)。
        cancelDownload: (jobId) => { void this.runtimeControllerBridge?.localLlm?.download?.cancel({ jobId, deletePartial: false }); },
        retryDownload: (jobId) => { void this.runtimeControllerBridge?.localLlm?.download?.retry(jobId); },
      };
      this.contentRoot.appendChild(renderInstalledView({ state, actions: dialogActions }));
    }
    else if (state.view.route === "runtime") {
      const installedModels = state.sync.models
        .filter((row) => row.installed)
        .map((row) => ({ id: row.id, displayName: row.installed.displayName }));
      this.contentRoot.appendChild(renderRuntimeView({
        runtimeState: this.runtimeState ?? { status: "unknown", actionInFlight: false },
        installedModels,
        actions: {
          loadModel: (modelId) => this.runtimeController.loadModel(modelId),
          unloadModel: () => this.runtimeController.unloadModel(),
          cancelGeneration: (requestId) => this.runtimeController.cancelGeneration(requestId),
          keepLoaded: () => this.runtimeController.keepLoaded(),
          refresh: () => this.runtimeController.refresh(),
        },
      }));
      // sandbox test console — model が load されている時だけ有効。test 出力は本番経路へ
      // 流さない (test-console.js の header 参照)。
      if (!this.testConsole) this.testConsole = createTestConsole({ bridge: this.runtimeControllerBridge ?? globalThis.dociai });
      const residentModelId = this.runtimeState?.detail?.status === "ready" || this.runtimeState?.detail?.status === "generating" ? this.runtimeState.detail.model.modelId : null;
      this.contentRoot.appendChild(this.testConsole.render({ modelId: residentModelId }));
    } else {
      this.contentRoot.appendChild(renderOverviewView(viewProps));
      // #81: 初回導入 wizard の entry — overview から起動する。追加導入にも使えるため
      // 常に出す。wizard は shell 直下に mount し、snapshot event の再描画で消えない
      // ようにする (download 進行中の中断を防ぐ)。
      const wizardButton = this.document.createElement("button");
      wizardButton.type = "button";
      wizardButton.textContent = "初回導入 wizard";
      wizardButton.addEventListener("click", () => this.openWizard());
      this.contentRoot.appendChild(wizardButton);
    }

    // wizard の download 進捗は snapshot republish で再同期する (#81: window close
    // しても job は継続し、再表示で最新状態へ同期する)。
    if (this.wizard) {
      this.wizard.onSnapshot({
        models: state.sync.models,
        jobs: state.sync.jobs,
        hardware: state.sync.hardware,
        runtime: state.sync.runtime,
      });
    }

    if (state.sync.at) {
      const stamp = this.document.createElement("p");
      stamp.className = "muted model-manager-stamp";
      stamp.textContent = `最終同期: ${state.sync.at}`;
      this.contentRoot.appendChild(stamp);
    }

    if (focusKey) {
      const restore = this.#findByKey(this.contentRoot, focusKey);
      if (restore && typeof restore.focus === "function") {
        restore.focus();
        if (selection && typeof restore.setSelectionRange === "function" && restore.type !== "select-one") {
          try { restore.setSelectionRange(selection[0], selection[1]); } catch { /* non-text input */ }
        }
      }
    }
  }

  #findByKey(node, key) {
    const stack = [...(node.children ?? [])];
    while (stack.length) {
      const current = stack.shift();
      if (current?.dataset?.mmKey === key) return current;
      stack.push(...(current.children ?? []));
    }
    return null;
  }

  open() {
    if (!this.root) return;
    if (typeof this.root.showModal === "function" && !this.root.open) this.root.showModal();
    // 再表示のたびに再同期 — dispose() が started flag を戻すので、close→open の cycle では
    // start() が subscribe と fetch を両方やり直す (issue: "window再表示時にMainの最新stateへ
    // 同期する")。初回 open でも同じ経路。
    void this.controller.start();
    this.runtimeController.start();
  }

  openWizard() {
    if (this.wizard) return;
    // restore snapshot は localStorage — 利用できない環境では in-memory のみになる
    // (無理に永続化しない: 壊れた snapshot を残す方が害になる)。
    let restore = null;
    try {
      const raw = globalThis.localStorage?.getItem("modelManagerWizard");
      if (raw) restore = JSON.parse(raw);
    } catch { restore = null; }
    this.wizard = createFirstRunWizard({
      bridge: this.runtimeControllerBridge,
      document: this.document,
      restore,
      onSnapshotChange: (snap) => {
        try { globalThis.localStorage?.setItem("modelManagerWizard", JSON.stringify(snap)); } catch { /* persistence best-effort */ }
      },
      onComplete: () => this.closeWizard(),
    });
    const holder = this.document.createElement("div");
    holder.className = "wizard-overlay";
    // wizard は shell 直下に mount する — contentRoot 配下だと snapshot event による
    // 全再描画で download 進行中に破棄されてしまうため。
    this.root.appendChild(holder);
    this.wizardOverlayHolder = holder;
    this.wizard.mount(holder);
    // mount 直後に現在の snapshot を即時渡す — 次の publish を待つと hardware 等の
    // snapshot 依存 step が空のまま表示される (実機検証で検出)。
    const state = this.controller.store.getState();
    this.wizard.onSnapshot({
      models: state.sync.models,
      jobs: state.sync.jobs,
      hardware: state.sync.hardware,
      runtime: state.sync.runtime,
    });
  }

  closeWizard() {
    if (!this.wizard) return;
    this.wizard.dispose();
    // overlay holder 自体も取り除く — dispose だけでは DOM 上に残り、見た目上 wizard が
    // 閉じない (実機検証で検出された blocker)。
    this.wizardOverlayHolder?.remove?.();
    this.wizardOverlayHolder = null;
    // completed/cancelled の snapshot は残さない — 次回起動は最初から。
    try { globalThis.localStorage?.removeItem("modelManagerWizard"); } catch { /* best-effort */ }
    this.wizard = null;
  }

  close() {
    this.controller.dispose();
    this.runtimeController.dispose();
    this.testConsole?.dispose();
    // close でも overlay holder を除去する — dispose だけだと無反応な表示残骸が残る
    // (実機検証で検出)。wizard state snapshot は localStorage に残るので reopen で
    // step と job が復元される (#81 の復元要件)。
    this.wizard?.dispose();
    this.wizardOverlayHolder?.remove?.();
    this.wizardOverlayHolder = null;
    this.wizard = null;
    this.removeModelDialog.close();
    this.repairDialog.close();
    if (this.root?.open) this.root.close();
  }
}
