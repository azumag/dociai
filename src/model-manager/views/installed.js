// Installed view (#80) — 導入済みモデルの一覧。verify/remove/repair の action 導線は
// slice 3 の scope ではボタンを出すだけに留めず…ではなく、issue の本文どおり「導線を実装
// する」—— ただし実際の確認ダイアログ/実行は #82 (Runtime/Test/削除・repair画面) の管轄なので、
// ここでは「詳細は導入済み画面から」ではなく #82 実装時に置き換わることを明示した無効化
// ボタンは出さない。導線は navigation (installed 行を選択して詳細を見る) として実装し、
// missing/invalid/orphan の区別は repairNeeded/registry の情報が snapshot に無いため、
// installed 一覧での file 状態は #82 の scan 結果を待つ — slice 3 では installState の
// 表示に留める (この判断は PR 本文に記録する)。
import { createModelCard } from "../components/model-card.js";

export function renderInstalledView({ state, actions }) {
  const container = document.createElement("div");
  container.className = "model-manager-installed";

  const installedRows = state.sync.models.filter((row) => row.installState === "installed");
  const downloadingRows = state.sync.models.filter((row) => row.installState === "downloading");

  if (downloadingRows.length > 0) {
    const section = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = "ダウンロード中";
    section.appendChild(heading);
    const list = document.createElement("div");
    list.className = "model-card-list";
    for (const row of downloadingRows) {
      list.appendChild(createModelCard({ row, selected: state.view.selectedModelId === row.id, comparing: state.view.compareIds.includes(row.id), actions }));
    }
    section.appendChild(list);
    container.appendChild(section);
  }

  const heading = document.createElement("h3");
  heading.textContent = `導入済み (${installedRows.length}件)`;
  container.appendChild(heading);
  // #82: repair は scan → preview confirm → apply の流れ。確認なしの即時実行は行わない。
  if (actions.repairScan) {
    const repairButton = document.createElement("button");
    repairButton.type = "button";
    repairButton.textContent = "修復スキャン";
    repairButton.addEventListener("click", () => actions.repairScan());
    container.appendChild(repairButton);
  }
  if (installedRows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted model-manager-empty";
    empty.textContent = "導入済みのモデルはありません。カタログからダウンロードできます。";
    container.appendChild(empty);
  } else {
    const list = document.createElement("div");
    list.className = "model-card-list";
    for (const row of installedRows) {
      const wrapper = document.createElement("div");
      wrapper.className = "installed-row";
      wrapper.appendChild(createModelCard({ row, selected: state.view.selectedModelId === row.id, comparing: state.view.compareIds.includes(row.id), actions }));
      // #82: 削除は preview confirm dialog 経由でのみ実行する (直接 apply する経路は作らない)
      if (actions.removeModel) {
        const rowActions = document.createElement("div");
        rowActions.className = "installed-row-actions";
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "削除";
        remove.addEventListener("click", () => actions.removeModel(row.id));
        rowActions.appendChild(remove);
        wrapper.appendChild(rowActions);
      }
      list.appendChild(wrapper);
    }
    container.appendChild(list);
  }

  // active job の進捗 — download job は model 行とは別に出す (catalogModelId の無い job が
  // あるため)。行の表示は状態とバイト数のみ、partial path は出さない。
  const activeJobs = state.sync.jobs.filter((job) => ["queued", "downloading", "verifying", "installing", "paused"].includes(job.state));
  if (activeJobs.length > 0) {
    const section = document.createElement("section");
    const jobsHeading = document.createElement("h3");
    jobsHeading.textContent = "ジョブ";
    section.appendChild(jobsHeading);
    const list = document.createElement("ul");
    list.className = "model-job-list";
    for (const job of activeJobs) {
      const item = document.createElement("li");
      const percent = job.expectedSizeBytes > 0 ? Math.floor((job.bytesDownloaded / job.expectedSizeBytes) * 100) : 0;
      item.textContent = `${job.displayName}: ${job.state} (${percent}%)`;
      list.appendChild(item);
    }
    section.appendChild(list);
    container.appendChild(section);
  }
  return container;
}
