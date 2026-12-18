// repair preview/apply dialog (#82)。scan 結果を missing/invalid/orphan 等の kind 別に
// 区別して表示し、apply 結果を報告する。issue: "repair previewとapply結果を表示"
// "missing/invalid/orphan状態を区別" (#80 からの移管分)。

const KIND_LABELS = Object.freeze({
  "missing-file": "missing (registry にあるが file が無い)",
  "size-mismatch": "invalid (size 不一致)",
  "hash-mismatch": "invalid (hash 不一致)",
  "orphan-file": "orphan (registry に無い file)",
  "abandoned-staging": "中断された staging",
  "stale-quarantine": "期限切れ quarantine",
});

const ACTION_LABELS = Object.freeze({
  "drop-registry-entry": "registry から除去",
  "quarantine-file": "file を quarantine へ移動",
  "quarantine-and-drop-entry": "quarantine へ移動し registry から除去",
  "purge-quarantine": "quarantine から完全削除",
});

function actionLabel(action) {
  return ACTION_LABELS[action] ?? action ?? "対応なし";
}

export function createRepairPreviewDialog({ bridge, document }) {
  let container = null;

  function close() {
    container?.remove();
    container = null;
  }

  function renderPanel(scan) {
    close();
    container = document.createElement("div");
    container.className = "repair-preview-dialog";
    container.setAttribute("role", "alertdialog");
    container.setAttribute("aria-label", "repair の確認");

    const heading = document.createElement("h3");
    heading.textContent = "registry repair";
    container.appendChild(heading);

    if (scan.issues.length === 0) {
      const none = document.createElement("p");
      none.textContent = "問題は見つかりませんでした。";
      container.appendChild(none);
      const closeButton = document.createElement("button");
      closeButton.type = "button";
      closeButton.textContent = "閉じる";
      closeButton.addEventListener("click", close);
      container.appendChild(closeButton);
      return container;
    }

    // kind 別に区別して表示 — missing/invalid/orphan が一目で区別できることが要求。
    const byKind = new Map();
    for (const issue of scan.issues) {
      if (!byKind.has(issue.kind)) byKind.set(issue.kind, []);
      byKind.get(issue.kind).push(issue);
    }
    for (const [kind, issues] of byKind) {
      const section = document.createElement("section");
      const kindHeading = document.createElement("h4");
      kindHeading.textContent = `${KIND_LABELS[kind] ?? kind} (${issues.length}件)`;
      section.appendChild(kindHeading);
      const list = document.createElement("ul");
      for (const issue of issues) {
        const item = document.createElement("li");
        item.textContent = `${issue.modelId ?? issue.relativePath} — ${issue.detail} → ${actionLabel(issue.action)}`;
        list.appendChild(item);
      }
      section.appendChild(list);
      container.appendChild(section);
    }

    const status = document.createElement("p");
    status.className = "repair-status";
    status.setAttribute("role", "status");

    const buttons = document.createElement("div");
    const apply = document.createElement("button");
    apply.type = "button";
    apply.textContent = "修復を実行";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "キャンセル";
    cancel.addEventListener("click", close);
    buttons.appendChild(apply);
    buttons.appendChild(cancel);
    container.appendChild(status);
    container.appendChild(buttons);

    apply.addEventListener("click", async () => {
      apply.disabled = true;
      status.textContent = "修復しています…";
      const result = await bridge.localLlm.repair.apply({
        confirmToken: scan.confirmToken,
        issueIds: scan.issues.map((issue) => issue.id),
      });
      if (!result.ok) {
        status.textContent = `エラー: ${result.error?.message ?? "修復に失敗しました"}`;
        apply.disabled = false;
        return;
      }
      const outcomes = result.value.outcomes;
      const applied = outcomes.filter((o) => o.outcome === "applied").length;
      const skipped = outcomes.filter((o) => o.outcome === "skipped-stale").length;
      const failed = outcomes.filter((o) => o.outcome === "failed").length;
      status.textContent = `完了: ${applied}件 修復 / ${skipped}件 スキップ (状態が変わっていた) / ${failed}件 失敗`;
      apply.remove();
      cancel.textContent = "閉じる";
    });
    return container;
  }

  return {
    async open() {
      const result = await bridge.localLlm.repair.scan();
      if (!result.ok) return { ok: false, error: result.error };
      const element = renderPanel(result.value);
      // remove dialog と同じ規律: cancel/閉じるへ初期 focus (mount 後に呼び出し側が行う)。
      const cancelButton = element.children.flatMap((child) => child.children ?? []).find((node) => node.tagName === "button" && (node.textContent === "キャンセル" || node.textContent === "閉じる")) ?? null;
      return { ok: true, element, initialFocusElement: cancelButton };
    },
    close,
  };
}
