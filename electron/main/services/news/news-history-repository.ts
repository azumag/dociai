// issue #245: ニュース重複排除履歴の永続化 repository。
// renderer 側の PersistentNewsHistoryStore (src/news/selection/persistent-news-history-store.js)
// と対になる main process 側の file-backed ストア。`<userData>/news-history.json` (news用) と
// `<userData>/topic-history.json` (topics用) へ bounded な record 配列の snapshot を保存する。
//
// 保存内容は memory store の record と同じで、titleKey/topicKey/urlHash/sourceId/timestamp/
// outcome のみ — 本文・prompt・AI出力は含まない (news-history-store.js の契約参照)。
// ファイル形式は schema version つきの `{ version, updatedAt, records }`。
// 書き込みは一時ファイルへ書いて rename する atomic 方式で、複数 write は直列化する。
// 破損時は日時つき backup へ退避して空履歴で継続する (dedupe履歴は失われても最悪
// 「既読ニュースをもう一度読む」だけで、起動不能にするほうが悪い)。

import fs from "node:fs/promises";
import path from "node:path";
import { PublicIpcError } from "../../../shared/errors";

export type NewsHistoryRecord = {
  candidateId: string;
  titleKey: string;
  topicKey: string | null;
  urlHash: string | null;
  sourceId: string;
  selectedAt: number;
  deliveredAt: number | null;
  outcome: "delivered" | "spam" | "failed_permanent";
};

export type NewsHistoryFile = {
  version: 1;
  updatedAt: string;
  records: NewsHistoryRecord[];
};

const OUTCOMES = new Set(["delivered", "spam", "failed_permanent"]);
// renderer側 MemoryNewsHistoryStore の既定 maxEntries (500) と揃える。超過分は
// 新しい順に切り詰める — renderer側も同じ bounded ルールなので通常は超えないが、
// 改ざん・手編集された入力でも main 側のファイルが膨らまないようにここでも強制する。
const MAX_RECORDS = 500;
const MAX_KEY_LENGTH = 512;

function isValidRecord(record: unknown): record is NewsHistoryRecord {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const r = record as Record<string, unknown>;
  if (typeof r.candidateId !== "string" || r.candidateId.length > MAX_KEY_LENGTH) return false;
  if (typeof r.titleKey !== "string" || r.titleKey.length > MAX_KEY_LENGTH) return false;
  if (r.topicKey != null && (typeof r.topicKey !== "string" || r.topicKey.length > MAX_KEY_LENGTH)) return false;
  if (r.urlHash != null && (typeof r.urlHash !== "string" || r.urlHash.length > MAX_KEY_LENGTH)) return false;
  if (typeof r.sourceId !== "string" || r.sourceId.length > MAX_KEY_LENGTH) return false;
  if (typeof r.selectedAt !== "number" || !Number.isFinite(r.selectedAt) || r.selectedAt < 0) return false;
  if (r.deliveredAt != null && (typeof r.deliveredAt !== "number" || !Number.isFinite(r.deliveredAt) || r.deliveredAt < 0)) return false;
  return typeof r.outcome === "string" && OUTCOMES.has(r.outcome);
}

function normalizeRecords(records: unknown): NewsHistoryRecord[] {
  if (!Array.isArray(records)) return [];
  return records.filter(isValidRecord).slice(0, MAX_RECORDS).map((r) => ({
    candidateId: r.candidateId,
    titleKey: r.titleKey,
    topicKey: r.topicKey ?? null,
    urlHash: r.urlHash ?? null,
    sourceId: r.sourceId,
    selectedAt: r.selectedAt,
    deliveredAt: r.deliveredAt ?? null,
    outcome: r.outcome,
  }));
}

export class NewsHistoryRepository {
  // 複数 write を直列化し、rename競合で履歴を失わないようにする (config-repositoryと同じ作法)。
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  async #locked<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.#writeQueue;
    let release!: () => void;
    this.#writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await task(); } finally { release(); }
  }

  async load(): Promise<{ records: NewsHistoryRecord[]; recovered: boolean; updatedAt: string | null }> {
    let serialized: string;
    try {
      serialized = await fs.readFile(this.file, "utf8");
    } catch {
      return { records: [], recovered: false, updatedAt: null }; // 未作成/読み取り不能は空履歴
    }
    try {
      const parsed = JSON.parse(serialized) as Partial<NewsHistoryFile> | unknown;
      // schema version つき形式 `{version, updatedAt, records}` を読む。
      // version未対応・records不正でも投げず、読める要素だけ救う。
      const container = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      const rawRecords = container && Array.isArray(container.records) ? container.records : [];
      const updatedAt = container && typeof container.updatedAt === "string" ? container.updatedAt : null;
      return { records: normalizeRecords(rawRecords), recovered: false, updatedAt };
    } catch {
      // JSON破損: 日時つきbackupへ退避して空履歴で継続する (issue #245「破損・読込失敗時」)。
      try {
        const backup = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        await fs.copyFile(this.file, backup);
      } catch {
        // 退避自体に失敗しても起動を妨げない
      }
      return { records: [], recovered: true, updatedAt: null };
    }
  }

  async save(records: unknown): Promise<{ saved: true; count: number }> {
    return this.#locked(async () => {
      const normalized = normalizeRecords(records);
      const payload: NewsHistoryFile = { version: 1, updatedAt: new Date().toISOString(), records: normalized };
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp-${process.pid}-${Date.now()}`;
      await fs.writeFile(temporary, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporary, this.file);
      return { saved: true, count: normalized.length };
    });
  }
}

export function validateNewsHistorySaveInput(input: unknown): unknown[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PublicIpcError("INVALID_INPUT", "news history save inputが不正です");
  const records = (input as Record<string, unknown>).records;
  if (!Array.isArray(records)) throw new PublicIpcError("INVALID_INPUT", "recordsは配列で指定してください");
  if (records.length > MAX_RECORDS * 2) throw new PublicIpcError("INVALID_INPUT", "recordsが上限を超えています");
  return records;
}
