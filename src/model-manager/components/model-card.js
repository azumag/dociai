// model card — catalog/installed 一覧の1行 (#80)。size/quantization/capability/license/fit/
// install 状態を表示し、fit badge の展開・compare トグル・選択を親へ伝える。
// 内部情報 (relativePath 等) は描画しない (issue: "model binary/path等の内部情報を直接UIへ
// 露出しない")。
import { createFitBadge, createFitDetailPanel } from "./fit-badge.js";

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "不明";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(0)} MB`;
  return `${bytes} B`;
}

const INSTALL_STATE_LABELS = Object.freeze({
  installed: "導入済み",
  downloading: "ダウンロード中",
  "not-installed": "未導入",
});

export function createModelCard({ row, selected, comparing, actions }) {
  const card = document.createElement("article");
  card.className = `model-card${selected ? " model-card-selected" : ""}`;
  card.dataset.modelId = row.id;

  const header = document.createElement("header");
  header.className = "model-card-header";
  const title = document.createElement("h4");
  // issue: "unknown license/long name/large size" — 長い名前は CSS の ellipsis に任せ、
  // ここではそのまま入れる (切り捨てると compare 時に区別できない)。
  title.textContent = row.catalog?.name ?? row.installed?.displayName ?? row.id;
  title.title = title.textContent;
  header.appendChild(title);

  const stateChip = document.createElement("span");
  stateChip.className = `chip install-state install-state-${row.installState}`;
  stateChip.textContent = INSTALL_STATE_LABELS[row.installState] ?? row.installState;
  header.appendChild(stateChip);
  card.appendChild(header);

  const meta = document.createElement("p");
  meta.className = "model-card-meta";
  const parts = [];
  const sizeBytes = row.catalog?.sizeBytes ?? row.installed?.sizeBytes;
  if (sizeBytes) parts.push(formatBytes(sizeBytes));
  if (row.catalog?.quantization) parts.push(row.catalog.quantization);
  if (row.catalog?.parameterCount) parts.push(row.catalog.parameterCount);
  if (row.catalog?.architecture) parts.push(row.catalog.architecture);
  meta.textContent = parts.join(" / ") || "メタデータなし";
  card.appendChild(meta);

  if (row.catalog?.capabilities?.length) {
    const caps = document.createElement("p");
    caps.className = "model-card-capabilities";
    caps.textContent = `能力: ${row.catalog.capabilities.join(", ")}`;
    card.appendChild(caps);
  }

  const license = document.createElement("p");
  license.className = "model-card-license";
  license.textContent = `ライセンス: ${row.catalog?.license?.name ?? "不明"}`;
  card.appendChild(license);

  const fitRow = document.createElement("div");
  fitRow.className = "model-card-fit";
  const verdict = row.plan?.verdict ?? "unknown";
  const detail = createFitDetailPanel({ plan: row.plan });
  detail.hidden = true;
  const badge = createFitBadge({
    verdict,
    onToggle: (expanded) => {
      detail.hidden = !expanded;
    },
  });
  fitRow.appendChild(badge);
  card.appendChild(fitRow);
  card.appendChild(detail);

  const footer = document.createElement("footer");
  footer.className = "model-card-footer";
  const selectButton = document.createElement("button");
  selectButton.type = "button";
  selectButton.textContent = selected ? "選択中" : "詳細を見る";
  selectButton.addEventListener("click", () => actions.selectModel(row.id));
  footer.appendChild(selectButton);

  const compareButton = document.createElement("button");
  compareButton.type = "button";
  compareButton.textContent = comparing ? "比較から外す" : "比較に追加";
  compareButton.setAttribute("aria-pressed", comparing ? "true" : "false");
  compareButton.addEventListener("click", () => actions.toggleCompare(row.id));
  footer.appendChild(compareButton);
  card.appendChild(footer);

  return card;
}
