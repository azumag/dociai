// 永続化つき NewsHistoryStore (issue #245)。
// MemoryNewsHistoryStore のbounded semanticsをそのままに、mutation のたびに
// persistence delegate へ snapshot を保存し、起動時に復元する。
//
// persistence delegate の契約:
//   load() -> レコード配列 | null (未保存/読み取り不能)
//   save(records) -> void (失敗してもthrowしないこと — 呼び出し側で握りつぶす)
//
// 保存フォーマットは memory store の record そのまま (titleKey/topicKey/urlHash/
// sourceId/timestamp/outcome のみで本文やpromptは含まない — news-history-store.js
// の契約参照)。復元時はスキーマ検証し、不正な要素は捨てる。TTL/maxEntries の prune
// は memory store 側に任せるため、古い記録は自然に落ちる。
//
// Electron では main process 側の file repository、browser では localStorage が
// delegate になる。呼び出し側はどちらでも同じ同期APIだけを使う。

import { MemoryNewsHistoryStore } from "./memory-news-history-store.js";
import { NEWS_HISTORY_DEFAULTS } from "./news-history-store.js";

const OUTCOMES = new Set(["delivered", "spam", "failed_permanent"]);

function isValidRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (typeof record.candidateId !== "string" || typeof record.titleKey !== "string") return false;
  if (record.topicKey != null && typeof record.topicKey !== "string") return false;
  if (record.urlHash != null && typeof record.urlHash !== "string") return false;
  if (typeof record.sourceId !== "string") return false;
  if (typeof record.selectedAt !== "number" || !Number.isFinite(record.selectedAt)) return false;
  if (record.deliveredAt != null && (typeof record.deliveredAt !== "number" || !Number.isFinite(record.deliveredAt))) return false;
  return OUTCOMES.has(record.outcome);
}

export class PersistentNewsHistoryStore extends MemoryNewsHistoryStore {
  constructor({ persistence, maxEntries = NEWS_HISTORY_DEFAULTS.maxEntries, ttlDays = NEWS_HISTORY_DEFAULTS.ttlDays, clock = () => Date.now() } = {}) {
    super({ maxEntries, ttlDays, clock });
    this.persistence = persistence;
    const loaded = persistence?.load?.();
    if (Array.isArray(loaded)) {
      this.records = loaded.filter(isValidRecord).slice(0, this.maxEntries);
      // pruneはアクセス時に行われるが、起動時に一度正規化しておくと
      // TTL切れの記録が初回saveまで残り続けるのを防げる。
      this.#persist();
    }
  }

  recordDelivered(record, now) {
    super.recordDelivered(record, now);
    this.#persist();
  }

  recordSpam(record, now) {
    super.recordSpam(record, now);
    this.#persist();
  }

  recordFailedPermanent(record, now) {
    super.recordFailedPermanent(record, now);
    this.#persist();
  }

  clear() {
    super.clear();
    this.#persist();
  }

  clearSource(sourceId) {
    super.clearSource(sourceId);
    this.#persist();
  }

  // 永続化されたsnapshotをあとから適用する (Electron版: 起動時の非同期IPC loadが
  // store構築に間に合わないため)。構築時loadと同じく検証し、既存レコードを置き換える。
  // pipeline開始前に1回だけ呼ぶ想定 — 進行中の履歴を上書きしないよう呼び出し側で順序を保証する。
  restoreSnapshot(records) {
    if (!Array.isArray(records)) return;
    this.records = records.filter(isValidRecord).slice(0, this.maxEntries);
  }

  #persist() {
    try {
      this.persistence?.save?.(this.records);
    } catch {
      // 永続化の失敗で読み上げpipelineを止めない。dedupeはメモリ上では
      // 正しく動き続けるので、最悪アプリ再起動で重複読み上げが起きるだけ。
    }
  }
}
