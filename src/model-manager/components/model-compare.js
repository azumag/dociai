// compare panel — 最大3件のモデルを並べて比較する (#80)。diff の自動ハイライトはしない:
// issue の要求は「比較・確認できる」ことであり、値を同一表に並べるだけで十分にその目的を
// 果たす。過剰な diff 装飾は YAGNI。
import { verdictLabel } from "./fit-badge.js";

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "不明";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(0)} MB`;
  return `${bytes} B`;
}

export function createModelComparePanel({ rows, actions }) {
  const panel = document.createElement("section");
  panel.className = "model-compare";
  const heading = document.createElement("h3");
  heading.textContent = `比較 (${rows.length}件)`;
  panel.appendChild(heading);

  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "比較するモデルが選択されていません。カードの「比較に追加」から選べます。";
    panel.appendChild(empty);
    return panel;
  }

  const table = document.createElement("table");
  table.className = "model-compare-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  const corner = document.createElement("th");
  corner.textContent = "";
  headRow.appendChild(corner);
  for (const row of rows) {
    const th = document.createElement("th");
    th.textContent = row.catalog?.name ?? row.installed?.displayName ?? row.id;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  const fields = [
    ["fit", (row) => verdictLabel(row.plan?.verdict ?? "unknown")],
    ["サイズ", (row) => formatBytes(row.catalog?.sizeBytes ?? row.installed?.sizeBytes)],
    ["量子化", (row) => row.catalog?.quantization ?? "不明"],
    ["パラメータ", (row) => row.catalog?.parameterCount ?? "不明"],
    ["コンテキスト(plan)", (row) => (row.plan ? String(row.plan.contextSize) : "不明")],
    ["バックエンド(plan)", (row) => row.plan?.backend ?? "不明"],
    ["導入状態", (row) => row.installState],
    ["ライセンス", (row) => row.catalog?.license?.name ?? "不明"],
  ];
  for (const [label, read] of fields) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.textContent = label;
    tr.appendChild(th);
    for (const row of rows) {
      const td = document.createElement("td");
      td.textContent = read(row);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  panel.appendChild(table);

  const clearButton = document.createElement("button");
  clearButton.type = "button";
  clearButton.textContent = "比較をすべて外す";
  clearButton.addEventListener("click", () => {
    for (const row of rows) actions.toggleCompare(row.id);
  });
  panel.appendChild(clearButton);
  return panel;
}
