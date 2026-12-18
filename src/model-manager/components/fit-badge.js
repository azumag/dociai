// fit verdict の badge (#80)。verdict だけでなく、ホバー/展開で reason と plan の根拠を
// 確認できることが issue の要求 ("fit badgeだけでなく根拠とplanを確認できる") — badge 本体は
// button にして、展開パネルは親 (model-card) が描画する。ここは純粋な表示部品。

const VERDICT_LABELS = Object.freeze({
  recommended: "推奨",
  possible: "実行可能",
  risky: "リスクあり",
  unsupported: "非対応",
  unknown: "不明",
});

export function verdictLabel(verdict) {
  return VERDICT_LABELS[verdict] ?? VERDICT_LABELS.unknown;
}

export function createFitBadge({ verdict, onToggle }) {
  const badge = document.createElement("button");
  badge.type = "button";
  badge.className = `fit-badge fit-badge-${verdict ?? "unknown"}`;
  badge.textContent = verdictLabel(verdict);
  badge.setAttribute("aria-expanded", "false");
  if (typeof onToggle === "function") {
    badge.addEventListener("click", () => {
      const expanded = badge.getAttribute("aria-expanded") === "true";
      badge.setAttribute("aria-expanded", expanded ? "false" : "true");
      onToggle(!expanded);
    });
  }
  return badge;
}

const REASON_LABELS = Object.freeze({
  FITS_COMFORTABLY: "メモリに十分な余裕があります",
  FITS_WITH_DEFAULT_MARGIN: "既定の安全マージンで収まります",
  FITS_WITH_REDUCED_MARGIN: "マージンを削れば収まります",
  RAM_INSUFFICIENT: "RAM が不足しています",
  VRAM_INSUFFICIENT: "GPU メモリが不足しています",
  GPU_MEMORY_UNKNOWN: "GPU メモリ量が不明です",
  NO_GPU_BACKEND_DETECTED: "GPU バックエンドが検出されませんでした",
  CONTEXT_EXCEEDS_TRAIN_CONTEXT: "コンテキスト長が訓練時の上限を超えています",
  CONTEXT_CLAMPED_TO_TRAIN_CONTEXT: "コンテキスト長が訓練時の上限に丸められます",
  GPU_LAYERS_EXCEED_MODEL_LAYERS: "GPU 層数がモデルの層数を超えています",
  GPU_LAYERS_UNSUPPORTED_NO_GPU: "GPU が無いため GPU 層指定は使えません",
  OVERRIDE_ACCEPTED: "指定された上書き設定を受理しました",
  OVERRIDE_OUT_OF_RANGE: "指定された上書き設定は範囲外です",
  OVERRIDE_BACKEND_UNAVAILABLE: "指定されたバックエンドは利用できません",
});

export function fitReasonLabel(code) {
  return REASON_LABELS[code] ?? code;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "不明";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(0)} MB`;
  return `${bytes} B`;
}

/** verdict の根拠 (reason codes) と plan の内訳を描画する展開パネル。estimate の各バイト数は
 * main 側で計算済みの値をそのまま表示する — renderer はメモリ計算を再実装しない。 */
export function createFitDetailPanel({ plan }) {
  const panel = document.createElement("div");
  panel.className = "fit-detail";
  if (!plan) {
    panel.textContent = "このモデルの fit 情報は計算できません (メタデータなし)。";
    return panel;
  }
  const reasons = document.createElement("ul");
  reasons.className = "fit-reasons";
  for (const code of plan.estimate?.reasons ?? []) {
    const item = document.createElement("li");
    item.textContent = fitReasonLabel(code);
    reasons.appendChild(item);
  }
  if ((plan.estimate?.reasons ?? []).length === 0) {
    const item = document.createElement("li");
    item.textContent = "理由コードなし";
    reasons.appendChild(item);
  }
  panel.appendChild(reasons);

  const breakdown = plan.estimate?.breakdown;
  if (breakdown) {
    const table = document.createElement("dl");
    table.className = "fit-breakdown";
    const rows = [
      ["モデル", breakdown.modelBytes],
      ["KVキャッシュ", breakdown.kvCacheBytes],
      ["計算バッファ", breakdown.computeBufferBytes],
      ["その他", breakdown.overheadBytes],
    ];
    for (const [label, value] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = formatBytes(value);
      table.append(dt, dd);
    }
    panel.appendChild(table);
  }

  const planSummary = document.createElement("p");
  planSummary.className = "fit-plan-summary";
  planSummary.textContent = `plan: backend=${plan.backend} context=${plan.contextSize} gpuLayers=${plan.gpuLayers} batch=${plan.batchSize} threads=${plan.threads}`;
  panel.appendChild(planSummary);

  if (plan.alternatives?.length) {
    const alt = document.createElement("p");
    alt.className = "fit-alternatives";
    alt.textContent = `代替案: ${plan.alternatives.map((entry) => entry.description ?? entry.kind).join(" / ")}`;
    panel.appendChild(alt);
  }
  return panel;
}
