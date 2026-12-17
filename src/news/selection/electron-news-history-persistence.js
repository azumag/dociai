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
  return {
    // 同期 load では未ロード扱い (null) を返す。実体は preloadSnapshot 経由。
    load() { return null; },
    save(records) {
      void saveNewsHistoryThroughElectron(records, kind).catch(() => {});
    },
    // 起動時に1回だけ呼ぶ。失敗時は null (空履歴で開始)。
    async preloadSnapshot() {
      try {
        const result = await loadNewsHistoryThroughElectron(kind);
        if (result?.ok && Array.isArray(result.value?.records)) return result.value.records;
      } catch {
        // fallthrough
      }
      return null;
    },
  };
}
