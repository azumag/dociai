// issue #245: ニュース重複排除履歴の永続化。
// renderer側 PersistentNewsHistoryStore / localStorage persistence / electron persistence と、
// main側 NewsHistoryRepository (esbuild-bundle-then-node--test 方式 — stream-event-bus.test.mjs
// と同じ) の roundtrip・検証・境界をカバーする。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import { PersistentNewsHistoryStore } from "../../src/news/selection/persistent-news-history-store.js";
import { MemoryNewsHistoryStore } from "../../src/news/selection/memory-news-history-store.js";

function sampleRecord(overrides = {}) {
  return {
    candidateId: "cand-1",
    titleKey: "title-key-1",
    topicKey: "topic-1",
    urlHash: "hash-1",
    sourceId: "source-1",
    selectedAt: 1000,
    deliveredAt: 1000,
    outcome: "delivered",
    ...overrides,
  };
}

function makeMemoryPersistence() {
  const state = { saved: null, loadValue: null, calls: 0 };
  return {
    state,
    persistence: {
      load() { return state.loadValue; },
      save(records) { state.calls += 1; state.saved = JSON.parse(JSON.stringify(records)); },
    },
  };
}

test("recordDelivered が persistence へ snapshot 保存される", () => {
  const { state, persistence } = makeMemoryPersistence();
  const store = new PersistentNewsHistoryStore({ persistence, clock: () => 5000 });
  store.recordDelivered({ candidateId: "c1", titleKey: "t1", topicKey: null, urlHash: "h1", sourceId: "s1" });
  assert.equal(state.saved.length, 1);
  assert.equal(state.saved[0].candidateId, "c1");
  assert.equal(state.saved[0].outcome, "delivered");
  assert.equal(state.saved[0].selectedAt, 5000);
});

test("保存済み snapshot から起動時に復元される", () => {
  const { state, persistence } = makeMemoryPersistence();
  state.loadValue = [sampleRecord()];
  const store = new PersistentNewsHistoryStore({ persistence, clock: () => 2000 });
  assert.equal(store.hasDeliveredTitle("title-key-1"), true);
  assert.equal(store.hasDeliveredUrl("hash-1"), true);
  assert.deepEqual(store.recentSourceIds(), ["source-1"]);
});

test("不正な record は復元時に捨てられる", () => {
  const { state, persistence } = makeMemoryPersistence();
  state.loadValue = [
    sampleRecord(),
    { outcome: "delivered" }, // candidateId/titleKey欠損
    "garbage",
    sampleRecord({ candidateId: "ok-2", titleKey: "t2", outcome: "unknown-outcome" }),
    sampleRecord({ candidateId: "ok-3", titleKey: "t3", selectedAt: Number.NaN }),
    null,
  ];
  const store = new PersistentNewsHistoryStore({ persistence, clock: () => 2000 });
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].candidateId, "cand-1");
});

test("spam / failed_permanent / clear / clearSource でも保存される", () => {
  const { state, persistence } = makeMemoryPersistence();
  const store = new PersistentNewsHistoryStore({ persistence, clock: () => 100 });
  store.recordSpam({ candidateId: "c1", titleKey: "t1", sourceId: "s1" });
  assert.equal(state.saved[0].outcome, "spam");
  store.recordFailedPermanent({ candidateId: "c2", titleKey: "t2", sourceId: "s2" });
  assert.equal(state.saved[0].outcome, "failed_permanent");
  assert.equal(state.saved.length, 2);
  store.clearSource("s1");
  assert.equal(state.saved.length, 1);
  assert.equal(state.saved[0].sourceId, "s2");
  store.clear();
  assert.equal(state.saved.length, 0);
});

test("maxEntries / ttl の prune は memory store と同じく保存内容にも適用される", () => {
  const { state, persistence } = makeMemoryPersistence();
  const store = new PersistentNewsHistoryStore({ persistence, maxEntries: 2, ttlDays: 1, clock: () => 1000 });
  store.recordDelivered({ candidateId: "c1", titleKey: "t1", sourceId: "s1" });
  store.recordDelivered({ candidateId: "c2", titleKey: "t2", sourceId: "s1" });
  store.recordDelivered({ candidateId: "c3", titleKey: "t3", sourceId: "s1" });
  assert.equal(state.saved.length, 2);
  assert.equal(state.saved[0].candidateId, "c3");
});

test("persistence の save が投げても pipeline は止まらない", () => {
  const persistence = { load: () => null, save() { throw new Error("disk full"); } };
  const store = new PersistentNewsHistoryStore({ persistence, clock: () => 1000 });
  store.recordDelivered({ candidateId: "c1", titleKey: "t1", sourceId: "s1" });
  assert.equal(store.hasDeliveredTitle("t1"), true);
});

test("restoreSnapshot は検証して既存レコードを置き換える", () => {
  const { persistence } = makeMemoryPersistence();
  const store = new PersistentNewsHistoryStore({ persistence, clock: () => 2000 });
  store.recordDelivered({ candidateId: "local", titleKey: "local-t", sourceId: "s1" });
  store.restoreSnapshot([sampleRecord(), "garbage"]);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].candidateId, "cand-1");
  store.restoreSnapshot(null);
  assert.equal(store.list().length, 1); // null は無視
});

test("memory store と同一の問い合わせ semantics を維持する", () => {
  const { persistence } = makeMemoryPersistence();
  const clock = () => 10_000;
  const persisted = new PersistentNewsHistoryStore({ persistence, clock });
  const memory = new MemoryNewsHistoryStore({ clock });
  for (const store of [persisted, memory]) {
    store.recordDelivered({ candidateId: "c1", titleKey: "t1", topicKey: "topic-x", urlHash: "h1", sourceId: "s1" });
    store.recordSpam({ candidateId: "c2", titleKey: "spam-t", sourceId: "s2" });
  }
  for (const store of [persisted, memory]) {
    assert.equal(store.hasDeliveredTitle("t1"), true);
    assert.equal(store.hasRecentTopic("topic-x"), true);
    assert.equal(store.hasRecentSpam("spam-t"), true);
    assert.equal(store.hasRecentTopic("missing"), false);
  }
});

async function loadMainRepository() {
  const root = path.resolve(new URL("../..", import.meta.url).pathname);
  const result = await build({
    stdin: {
      contents: `export { NewsHistoryRepository, validateNewsHistorySaveInput } from "./electron/main/services/news/news-history-repository.ts";`,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    external: ["electron"],
  });
  const code = result.outputFiles[0].text;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return import(moduleUrl);
}

test("main NewsHistoryRepository が file roundtrip する", async () => {
  const { NewsHistoryRepository } = await loadMainRepository();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-news-history-"));
  const file = path.join(dir, "news-history.json");
  const repo = new NewsHistoryRepository(file);
  assert.deepEqual((await repo.load()).records, []); // 未作成は空
  const records = [sampleRecord()];
  const result = await repo.save(records);
  assert.equal(result.saved, true);
  assert.equal(result.count, 1);
  const loaded = (await new NewsHistoryRepository(file).load()).records;
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].candidateId, "cand-1");
  assert.equal(loaded[0].outcome, "delivered");
  // schema version つき形式で保存されている
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(typeof raw.updatedAt, "string");
  assert.ok(Array.isArray(raw.records));
  await fs.rm(dir, { recursive: true, force: true });
});

test("main NewsHistoryRepository は不正 record を捨て上限を強制する", async () => {
  const { NewsHistoryRepository } = await loadMainRepository();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-news-history-"));
  const file = path.join(dir, "news-history.json");
  const repo = new NewsHistoryRepository(file);
  const huge = "x".repeat(600);
  const records = [
    sampleRecord(),
    sampleRecord({ candidateId: huge }), // 長すぎ
    { garbage: true },
    sampleRecord({ candidateId: "ok-2", outcome: "nope" }),
  ];
  const result = await repo.save(records);
  assert.equal(result.count, 1);
  const loaded = (await repo.load()).records;
  assert.equal(loaded.length, 1);
  // 破損ファイルは日時つきbackupへ退避して空履歴で継続
  await fs.writeFile(file, "{{{broken", "utf8");
  const corrupted = await repo.load();
  assert.deepEqual(corrupted.records, []);
  assert.equal(corrupted.recovered, true);
  const siblings = await fs.readdir(dir);
  assert.ok(siblings.some((name) => name.startsWith("news-history.json.corrupt-")));
  await fs.rm(dir, { recursive: true, force: true });
});

test("validateNewsHistorySaveInput が不正入力を弾く", async () => {
  const { validateNewsHistorySaveInput } = await loadMainRepository();
  assert.throws(() => validateNewsHistorySaveInput(null));
  assert.throws(() => validateNewsHistorySaveInput({}));
  assert.throws(() => validateNewsHistorySaveInput({ records: "nope" }));
  const tooMany = { records: Array.from({ length: 1001 }, () => sampleRecord()) };
  assert.throws(() => validateNewsHistorySaveInput(tooMany));
  assert.equal(validateNewsHistorySaveInput({ records: [sampleRecord()] }).length, 1);
});
