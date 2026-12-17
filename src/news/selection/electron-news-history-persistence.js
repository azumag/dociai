// Electron版の NewsHistoryStore persistence delegate (issue #245)。
// main process の `<userData>/news-history.json` (または topics は `topic-history.json`)
// repository と IPC でやり取りする。
//
// store の load() は同期契約だが IPC は非同期なので、construction 時点では null を返し、
// boot 側で preloadSnapshot() を await してから store.restoreSnapshot() へ渡す。
// save() は fire-and-forget — 書き込み失敗で読み上げpipelineを止めない
// (dedupe履歴はbest-effortで、失われても最悪「既読を再度読む」だけ)。

import { loadNewsHistoryThroughElectron, saveNewsHistoryThroughElectron } from "../../platform/electron-services.js";

export function createElectronNewsHistoryPersistence({ kind = "news" } = {}) {
  // 最終保存日時の表示用 (issue #245 設定UI仕様)。起動時はfileのupdatedAt、
  // 以降はsave発行ごとに更新する。fire-and-forgetなので厳密な保存完了時刻ではなく
  // 保存要求時刻だが、表示用途では十分な精度。
  let lastSavedAt = null;
  return {
    // 同期 load では未ロード扱い (null) を返す。実体は preloadSnapshot 経由。
    load() { return null; },
    save(records) {
      lastSavedAt = new Date().toISOString();
      void saveNewsHistoryThroughElectron(records, kind).catch(() => {});
    },
    lastSavedAt() { return lastSavedAt; },
    // 起動時に1回だけ呼ぶ。失敗時は null (空履歴で開始)。
    // 返り値: { records, recovered, updatedAt } — recovered はmainが破損fileを
    // 退避して空履歴で継続したことを示す (UIで警告するため)。
    async preloadSnapshot() {
      try {
        const result = await loadNewsHistoryThroughElectron(kind);
        if (result?.ok && Array.isArray(result.value?.records)) {
          if (typeof result.value.updatedAt === "string") lastSavedAt = result.value.updatedAt;
          return { records: result.value.records, recovered: result.value.recovered === true, updatedAt: result.value.updatedAt ?? null };
        }
      } catch {
        // fallthrough
      }
      return null;
    },
  };
}
