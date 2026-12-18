// Overview view (#80) — hardware 概要と fit 分布、導入状態のサマリ。
import { summarizeFitCounts } from "../model-manager-reducer.js";
import { verdictLabel } from "../components/fit-badge.js";

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "不明";
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

export function renderOverviewView({ state }) {
  const container = document.createElement("div");
  container.className = "model-manager-overview";

  const hardware = document.createElement("section");
  const hwHeading = document.createElement("h3");
  hwHeading.textContent = "ハードウェア";
  hardware.appendChild(hwHeading);
  const hw = state.sync.hardware;
  if (hw) {
    const list = document.createElement("dl");
    list.className = "hardware-summary";
    const rows = [
      ["CPU", `${hw.cpu?.cores ?? "?"} コア`],
      ["RAM", `${formatBytes(hw.ram?.totalBytes)} (利用可能 ${formatBytes(hw.ram?.availableBytes)})`],
      ["GPU", hw.gpu?.backend?.name ?? "検出されませんでした"],
    ];
    for (const [label, value] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = value;
      list.append(dt, dd);
    }
    hardware.appendChild(list);
  }
  container.appendChild(hardware);

  const runtime = document.createElement("section");
  const rtHeading = document.createElement("h3");
  rtHeading.textContent = "ランタイム";
  runtime.appendChild(rtHeading);
  const rt = document.createElement("p");
  rt.className = "muted";
  rt.textContent = state.sync.runtime.available
    ? `状態: ${state.sync.runtime.status}${state.sync.runtime.modelId ? ` (${state.sync.runtime.modelId})` : ""}`
    : "推論ランタイムはまだアプリへ組み込まれていません (#48)。";
  runtime.appendChild(rt);
  container.appendChild(runtime);

  const summary = document.createElement("section");
  const sumHeading = document.createElement("h3");
  sumHeading.textContent = "fit 分布";
  summary.appendChild(sumHeading);
  const counts = summarizeFitCounts(state.sync.models);
  const list = document.createElement("ul");
  list.className = "fit-summary";
  for (const verdict of ["recommended", "possible", "risky", "unsupported", "unknown"]) {
    const item = document.createElement("li");
    item.textContent = `${verdictLabel(verdict)}: ${counts[verdict]}件`;
    list.appendChild(item);
  }
  summary.appendChild(list);
  container.appendChild(summary);

  const installedCount = state.sync.models.filter((row) => row.installState === "installed").length;
  const statusLine = document.createElement("p");
  statusLine.className = "muted";
  statusLine.textContent = `カタログ ${state.sync.models.length}件 / 導入済み ${installedCount}件 / ジョブ ${state.sync.jobs.length}件`;
  container.appendChild(statusLine);

  if (state.sync.warnings.length > 0) {
    const warnings = document.createElement("ul");
    warnings.className = "model-manager-warnings";
    for (const warning of state.sync.warnings) {
      const item = document.createElement("li");
      item.textContent = warning;
      warnings.appendChild(item);
    }
    container.appendChild(warnings);
  }
  return container;
}
