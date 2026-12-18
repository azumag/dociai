// NewsPipelineCoordinator (issue #187)
// acquire -> select -> [researching -> generating -> validating(+rewriting) -> delivering] を
// candidateごとに実行し、commit(ItemProcessingStore.markRead)はdelivery成功後にだけ行う。
// stageは例外を握り潰さず、coordinatorだけがretry/skip/commit/UI通知を決定する
// (issue #186 Pipeline contract)。
//
// 排他責務: このcoordinatorの`busy`は「同一instanceへの再入」だけを防ぐ。kind単位の排他は
// src/app/automation-coordinator.js の役目であり、二重化しない (issue #187 Runtime wiring)。

import { MemoryItemProcessingStore } from "../readers/item-processing-store.js";
import { readerStatus, retryOptions } from "../readers/reader-runner.js";
import { retryDecision } from "../readers/retry-policy.js";
import { isCancellation } from "../runtime/request-registry.js";
import { PIPELINE_STATUS, PipelineStageError, emptyDiagnostics, guardPipelineContext, normalizeStageError } from "./contracts.js";
import { resolveModePolicy } from "./mode-policy.js";
import { createLegacyNewsAdapter } from "./adapters/legacy-news-adapter.js";
import { createAcquireStage } from "./stages/acquire-stage.js";
import { createSelectStage } from "./stages/select-stage.js";
import { createResearchStage } from "./stages/research-stage.js";
import { createNewsPromptGenerateStage } from "./stages/generate-stage.js";
import { createQualityStage } from "./stages/quality-stage.js";
import { createDeliverStage } from "./stages/deliver-stage.js";
import { deriveIdentityKeys } from "./selection/dedupe-candidates.js";
import { MemoryNewsHistoryStore } from "./selection/memory-news-history-store.js";
import { buildAttributions } from "./delivery/news-attribution.js";

export class NewsPipelineCoordinator {
  constructor({ getConfig, adapter, stages, store = new MemoryItemProcessingStore(), historyStore = new MemoryNewsHistoryStore(), clock = () => Date.now(), log = () => {}, onRead = () => {}, maxRewrites = 1 }) {
    this.getConfig = getConfig;
    this.adapter = adapter;
    this.stages = stages;
    this.store = store;
    this.historyStore = historyStore;
    this.clock = clock;
    this.log = log;
    this.onRead = onRead;
    this.maxRewrites = maxRewrites;
    this.generation = 0;
    this.busy = false;
    this.lastRunAt = null;
    this.lastSuccessAt = null;
    this.lastRunResult = null;
  }

  async fetchAll(context = {}) {
    return this.adapter.fetchAll(context);
  }

  refineItems(items) {
    return this.adapter.refineItems(items);
  }

  async run(context = {}) {
    const config = this.getConfig();
    const news = config.news ?? {};
    if (!news.enabled) {
      this.log("ニュース機能は無効です (news.enabled: false)");
      return { status: PIPELINE_STATUS.SKIPPED, diagnostics: emptyDiagnostics({ mode: news.mode }) };
    }
    // issue #194: rollout flag。pipeline.enabled=false は「多段pipeline経路を止める」明示的な
    // opt-outで、news.enabled (機能全体) とは別に残す — pipeline配線の異常時に、機能設定を
    // 消さず経路だけ切り離せるようにするため。
    if (news.pipeline?.enabled === false) {
      this.log("ニュースpipelineは無効です (news.pipeline.enabled: false)");
      return { status: PIPELINE_STATUS.SKIPPED, diagnostics: emptyDiagnostics({ mode: news.mode }) };
    }
    if (this.busy) {
      this.log("ニュース処理が進行中のためスキップしました");
      return { status: PIPELINE_STATUS.SKIPPED, diagnostics: emptyDiagnostics({ mode: news.mode }) };
    }
    this.generation = context.generation ?? this.generation;
    this.busy = true;
    this.lastRunAt = new Date(this.clock());
    const diagnostics = emptyDiagnostics({ runId: context.requestId ?? null, mode: news.mode ?? "topic" });
    try {
      guardPipelineContext(context);
      // issue #194 telemetry: stage ごとの所要時間を diagnostics.timingsMs へ記録する。
      // performance budget (feed 1s/network 10s、research 30s/hard 60s) の実測基盤 —
      // budget値そのものの強制はしない。記録のみで挙動は変えない。
      const timeStage = async (name, task) => {
        const startedAt = this.clock();
        try {
          return await task();
        } finally {
          const elapsed = Math.max(0, this.clock() - startedAt);
          diagnostics.timingsMs[name] = (diagnostics.timingsMs[name] ?? 0) + elapsed;
        }
      };
      const items = await timeStage("acquire", () => this.stages.acquire.run(null, context));
      diagnostics.candidateCounts.acquired = items.length;

      const { picks, eligibleCount, stats: filterStats, keysByProcessingKey } = await timeStage("select", () => this.stages.select.run({ items, generation: this.generation, maxItems: context.maxItems ?? news.maxItems ?? 3 }, context));
      diagnostics.candidateCounts.filtered = eligibleCount;
      diagnostics.candidateCounts.eligible = picks.length;
      diagnostics.filterStats = filterStats ?? null;
      this.lastRunResult = { candidates: eligibleCount, processed: 0, succeeded: 0, retryScheduled: 0, failed: 0 };
      this.log(`ニュース候補 ${items.length}件 (再処理可能 ${eligibleCount}件、読み上げ ${picks.length}件)`);
      if (!picks.length) return { status: PIPELINE_STATUS.NO_CANDIDATE, diagnostics };

      if (!this.adapter.canDeliver()) {
        this.log("ニュース音声キューが利用できません。item は未読のままです", "error");
        return { status: PIPELINE_STATUS.FAILED, stage: "deliver", diagnostics };
      }

      const modePolicy = resolveModePolicy(news.mode, news.modeOverrides);
      let lastCandidateId = null;
      for (const item of picks) {
        guardPipelineContext(context);
        // attempt開始時に1度だけ解決し、生成・rewrite・表示・deliveryの全stageで同じ
        // personaを使う。次回retryではこの地点へ戻るため、話題側と同じく再抽選される。
        const persona = this.adapter.resolvePersona();
        if (!persona) {
          this.log("ニュース読み上げに使えるペルソナがありません", "error");
          diagnostics.errorCode = "persona_unavailable";
          return { status: PIPELINE_STATUS.FAILED, stage: "generate", candidateId: item.processingKey, diagnostics };
        }
        diagnostics.personaSelections.push({ candidateId: item.processingKey, personaId: persona.id });
        if (persona.enabled === false) {
          this.log(`ニュース担当ペルソナ「${persona.name}」が無効化中のためスキップしました`);
          return { status: PIPELINE_STATUS.SKIPPED, candidateId: item.processingKey, diagnostics };
        }
        const connector = this.adapter.resolveConnector(persona);
        if (!connector) {
          diagnostics.errorCode = "connector_unavailable";
          return { status: PIPELINE_STATUS.FAILED, stage: "generate", candidateId: item.processingKey, diagnostics };
        }
        const record = this.store.begin(item.processingKey, this.generation, this.clock());
        if (!record) continue;
        lastCandidateId = item.processingKey;
        this.lastRunResult.processed++;
        try {
          const requestId = `${context.requestId ?? "news"}:summary:${item.guid}`;
          const research = await timeStage("research", () => this.stages.research.run({ item, persona, modePolicy }, context));
          let generated = await timeStage("generate", () => this.stages.generate.run({ item, persona, connector, research, modePolicy, requestId }, context));
          guardPipelineContext(context);
          let quality = await timeStage("quality", () => this.stages.quality.run({ text: generated.text, item, modePolicy, research }, context));
          let rewriteCount = 0;
          while (!quality.passed && rewriteCount < this.maxRewrites) {
            rewriteCount++;
            diagnostics.rewriteCount++;
            diagnostics.fallbackPath.push(`rewrite:${rewriteCount}`);
            generated = await timeStage("generate", () => this.stages.generate.run({ item, persona, connector, research, modePolicy, requestId: `${requestId}:rewrite:${rewriteCount}`, feedback: quality.reasons }, context));
            guardPipelineContext(context);
            quality = await timeStage("quality", () => this.stages.quality.run({ text: generated.text, item, modePolicy, research }, context));
          }
          if (!quality.passed) throw new PipelineStageError("ニュース品質検査に失敗しました", { stage: "quality", kind: "quality_failed" });

          // qualityがparse/sanitize済みの本文 (quality.parsed.body) を返す場合はそれを読み上げる
          // (issue #192: marker付き生文字列を音声へ流さない)。旧always-passスタブのように
          // `.parsed` を持たないstageの場合はgenerate結果をそのまま使う (後方互換)。
          const spokenText = quality.parsed?.body ?? generated.text;
          const spokenTitle = quality.parsed?.titleSpoken ?? null;
          // buildAttributions()はresearchがnull (research stageがno-opの旧経路、または
          // modePolicy.research: "none") でもcandidate自身をfallback sourceとして返す —
          // 出典表示 (音声本文へはURLを読ませない) はどちらの経路でも常に取れる (issue #193)。
          const attribution = buildAttributions(research, item);
          guardPipelineContext(context);
          // onDelivered fires once this reaches the REAL speech queue (SpeechQueue.enqueue()),
          // never merely on buffer acceptance — see GeneratedSpeechBuffer/SpeechQueue.enqueue()
          // (issue: pregenerated buffer). Firing onRead here unconditionally would broadcast the
          // console/overlay "last read" state and its attribution for an item that may never
          // actually be spoken (buffered-but-unplayed, dropped, or discarded on app exit).
          //
          // deliveryPayload carries the SAME plain data as onDelivered's closure, but as data,
          // not a closure over `this`/generation. A pregenerated buffer (GeneratedSpeechBuffer)
          // deliberately discards onDelivered on entry — its state can survive a config reload
          // into a fresh generation, and replaying a stale closure would re-broadcast onRead
          // through an old, no-longer-current isCurrent(). The buffer instead fires ITS OWN
          // onDelivered (rebound to the current generation after each reload) with this payload.
          const deliveryPayload = { persona, item, text: spokenText, debugText: generated.debugText, titleSpoken: spokenTitle, attribution };
          const deliverResult = await timeStage("deliver", () => this.stages.deliver.run({ persona, item, text: spokenText, research, modePolicy, runId: context.requestId ?? null, onDelivered: () => this.onRead(deliveryPayload), deliveryPayload }, context));
          guardPipelineContext(context);
          // Neither deliver stage throws on a real-queue-capacity drop — the legacy stage
          // (createDeliverStage) returns { queued: { state: "dropped" } }, createNewsDeliveryStage
          // returns { status: "dropped" } (PR #249 review: throwing here let repeated transient
          // congestion exhaust the retry budget and permanently blacklist an otherwise-fine
          // article) — and onDelivered never fires for a drop either way, so this item was never
          // actually spoken. Mirror TopicReader's drop handling: reset back to unread instead of
          // permanently hiding it in read-state/persistent dedupe history with no broadcast and no
          // retry.
          if (deliverResult?.queued?.state === "dropped" || deliverResult?.status === "dropped") {
            this.store.resetUnread(item.processingKey, this.generation, this.clock());
            continue;
          }
          this.store.markRead(item.processingKey, this.generation, this.clock());
          this.lastRunResult.succeeded++;
          this.lastSuccessAt = new Date(this.clock());
          diagnostics.sourceIds.push(item.sourceName ?? "unknown");
          // commit(markRead)成功後にだけ永続historyへ記録する — begin()だけでクラッシュした
          // itemは記録されず、次回runで再候補になる (issue #189)。
          // select stageが (sourceSuffixPatterns込みで) 導出したkeysをそのまま再利用する。
          // ここでderiveIdentityKeys(item)を素で呼び直すと、selectでの判定keyとcommit時の
          // keyがsourceSuffixPatterns設定時にずれ、永続dedupeが静かに効かなくなる。
          const deliveredKeys = keysByProcessingKey?.get(item.processingKey) ?? deriveIdentityKeys(item);
          this.historyStore.recordDelivered({ candidateId: item.processingKey, titleKey: deliveredKeys.titleKey, topicKey: deliveredKeys.topicKey, urlHash: deliveredKeys.urlHash, sourceId: item.sourceName ?? "unknown" }, this.clock());
        } catch (e) {
          if (isCancellation(e)) {
            this.store.resetUnread(item.processingKey, this.generation, this.clock());
            throw e;
          }
          if (String(e?.kind ?? "").toLowerCase() === "auth") {
            this.store.resetUnread(item.processingKey, this.generation, this.clock());
            this.log("ニュース要約の認証に失敗しました。connector 設定を確認してから再実行してください", "error");
            diagnostics.errorCode = "auth";
            return { status: PIPELINE_STATUS.FAILED, stage: "generate", candidateId: item.processingKey, diagnostics };
          }
          const decision = retryDecision(e, { attempts: record.attempts, now: this.clock(), ...retryOptions(news) });
          this.store.markFailure(item.processingKey, this.generation, e, decision, this.clock());
          if (decision.action === "retry") this.lastRunResult.retryScheduled++;
          else {
            this.lastRunResult.failed++;
            const failedKeys = keysByProcessingKey?.get(item.processingKey) ?? deriveIdentityKeys(item);
            this.historyStore.recordFailedPermanent({ candidateId: item.processingKey, titleKey: failedKeys.titleKey, topicKey: failedKeys.topicKey, sourceId: item.sourceName ?? "unknown" }, this.clock());
          }
          this.log(`ニュース1件の読み上げ失敗 [${item.title}]: ${e.message}`, "error");
          diagnostics.errorCode = normalizeStageError(e, "generate").kind;
        }
      }
      return { status: PIPELINE_STATUS.DELIVERED, candidateId: lastCandidateId, diagnostics };
    } finally {
      this.busy = false;
    }
  }

  status() {
    const config = this.getConfig();
    return { ...readerStatus(this.store, Boolean(config.news?.enabled), this.busy, this.lastRunAt), lastSuccessAt: this.lastSuccessAt, lastRunResult: this.lastRunResult };
  }

  retryNow(key) {
    return this.store.retryNow(key, this.generation, this.clock());
  }

  skip(key) {
    return this.store.skip(key, this.generation, this.clock());
  }

  restore(key) {
    return this.store.restore(key, this.generation, this.clock());
  }
}

// legacy adapter配線込みの既定coordinatorを組み立てる。fetchAllを渡すと acquire stage が
// それを使う (NewsReaderファサードが自分自身の`fetchAll`へ委譲することで、既存テストの
// `reader.fetchAll = ...` という差し替えを引き続き効かせるため)。省略時は
// adapter.fetchAllをそのまま使う。
export function createNewsPipelineCoordinator({
  getConfig,
  getConnector,
  personaRouter,
  contextBuilder,
  speechQueue,
  log = () => {},
  onRead = () => {},
  store = new MemoryItemProcessingStore(),
  historyStore = new MemoryNewsHistoryStore({ clock: () => Date.now() }),
  clock = () => Date.now(),
  fetchAll: fetchAllOverride,
  stages: stageOverrides = {},
  maxRewrites = 1,
  random = Math.random,
}) {
  const adapter = createLegacyNewsAdapter({ getConfig, getConnector, personaRouter, contextBuilder, speechQueue, log, random });
  const stages = {
    acquire: stageOverrides.acquire ?? createAcquireStage({ fetchAll: fetchAllOverride ?? adapter.fetchAll }),
    select: stageOverrides.select ?? createSelectStage({ store, clock, historyStore }),
    research: stageOverrides.research ?? createResearchStage(),
    // issue #194 migration: generate の既定を legacy adapter 委譲からニュース専用
    // prompt 実装 (#191) へ昇格する。rollback は runtime flag ではなくコード revert
    // (docs/news-pipeline.md の deprecation 手順参照)。stageOverrides.generate による
    // 差し替えは引き続き有効。
    generate: stageOverrides.generate ?? createNewsPromptGenerateStage({ getConnector, log }),
    quality: stageOverrides.quality ?? createQualityStage(),
    deliver: stageOverrides.deliver ?? createDeliverStage({ adapter }),
  };
  return new NewsPipelineCoordinator({ getConfig, adapter, stages, store, historyStore, clock, log, onRead, maxRewrites });
}
