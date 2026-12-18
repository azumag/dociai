// 削除 confirm dialog (#82)。preview IPC で参照影響・回収容量・runtime 使用を確認してから
// token 付きで apply する。issue: "remove previewに使用中・参照・回収容量を表示"。
// 参照 (config) があっても connector 設定自体はここでは削除しない — connector 設定の管轄を
// 越権しない。削除は quarantine への移動であり復元可能。

const REFERENCE_LABELS = Object.freeze({
  config: "設定 (connector/persona)",
  runtime: "runtime で使用中",
});

export function createRemoveModelDialog({ bridge, document }) {
  let container = null;

  function close() {
    container?.remove();
    container = null;
  }

  function renderPanel(preview, modelId) {
    close();
    container = document.createElement("div");
    container.className = "remove-model-dialog";
    container.setAttribute("role", "alertdialog");
    container.setAttribute("aria-label", "model の削除確認");

    const heading = document.createElement("h3");
    heading.textContent = `「${preview.displayName}」を削除しますか?`;
    container.appendChild(heading);

    const size = document.createElement("p");
    size.textContent = `回収容量: ${(preview.sizeBytes / 1_000_000_000).toFixed(2)} GB (quarantine へ移動され復元できます)`;
    container.appendChild(size);

    if (preview.runtimeActive) {
      const warning = document.createElement("p");
      warning.className = "remove-warning";
      warning.textContent = "この model は現在 runtime で使用中です。削除すると runtime から unload されます。";
      container.appendChild(warning);
    }
    if (preview.references.length > 0) {
      const refHeading = document.createElement("p");
      refHeading.textContent = "参照があります:";
      container.appendChild(refHeading);
      const list = document.createElement("ul");
      for (const reference of preview.references) {
        const item = document.createElement("li");
        item.textContent = reference.kind === "config"
          ? `${REFERENCE_LABELS.config}: ${reference.path}`
          : `${REFERENCE_LABELS.runtime}: ${reference.state}`;
        list.appendChild(item);
      }
      container.appendChild(list);
      const note = document.createElement("p");
      note.className = "muted";
      note.textContent = "model を削除しても参照する connector 設定は残ります (呼び出し時にエラーになります)。参照の削除は connector 設定画面で行ってください。";
      container.appendChild(note);
    } else {
      const none = document.createElement("p");
      none.className = "muted";
      none.textContent = "参照はありません。";
      container.appendChild(none);
    }

    const status = document.createElement("p");
    status.className = "remove-status";
    status.setAttribute("role", "status");

    const buttons = document.createElement("div");
    buttons.className = "remove-actions";
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.textContent = "削除する";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "キャンセル";
    cancel.addEventListener("click", close);
    buttons.appendChild(confirm);
    buttons.appendChild(cancel);
    container.appendChild(status);
    container.appendChild(buttons);

    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      status.textContent = "削除しています…";
      const result = await bridge.localLlm.removal.apply({ modelId, confirmToken: preview.confirmToken });
      if (!result.ok) {
        status.textContent = `エラー: ${result.error?.message ?? "削除に失敗しました"}`;
        confirm.disabled = false;
        return;
      }
      const value = result.value;
      if (value.status === "removed") {
        status.textContent = "削除しました (quarantine へ移動 — 復元できます)";
        confirm.remove();
        cancel.textContent = "閉じる";
      } else if (value.status === "rejected") {
        status.textContent = `拒否されました: ${value.reason} (参照が増えた可能性 — 最新の状態を確認してください)`;
        confirm.disabled = false;
      } else {
        status.textContent = `失敗: ${value.reason} (rollback: ${value.rollback})`;
        confirm.disabled = false;
      }
    });
    return container;
  }

  return {
    async open(modelId) {
      const result = await bridge.localLlm.removal.preview(modelId);
      if (!result.ok) return { ok: false, error: result.error };
      const element = renderPanel(result.value, modelId);
      // focus management (#82): 破壊操作の dialog なので confirm ではなく cancel へ初期
      // focus する。mount 前は focus できないため、呼び出し側が append 後に focus する。
      const cancelButton = element.children.flatMap((child) => child.children ?? []).find((node) => node.tagName === "button" && node.textContent === "キャンセル") ?? null;
      return { ok: true, element, initialFocusElement: cancelButton };
    },
    close,
  };
}
