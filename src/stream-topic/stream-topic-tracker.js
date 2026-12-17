// StreamTopicTracker (issue #293)
// 雑談入力を観測し、「只今のトピック」1行要約の生成スケジュール・AI呼び出し・
// OBS overlay への publish・stale 管理を行う runtime component。
//
// スケジュール (仕様 §2):
//   countTrigger   — 前回生成以降の新規入力が minNewComments 件に達した
//   intervalTrigger — 前回生成から intervalSeconds 経過した
//   の OR で発火するが、新規入力が 0 件のとき、または minNewComments 未満のときは
//   抑制する (空・薄い要約を表示しない)。0 指定でその条件を無効化し、両方 0 なら手動のみ。
//   この抑制の結果、既定値 (180秒/15件) の併用時は件数トリガが主で、時間トリガは
//   件数条件を無効化した運用 (minNewComments: 0) でのバックアップとして効く。
//
// 音声には出さない (読み上げキューへは載せない) — AI呼び出しは独立系統。

import { normalizeInput, collapseConsecutiveAuthors } from "./stream-topic-input.js";
import { buildSummaryMessages, sanitizeTopicOutput } from "./stream-topic-summary.js";
import { retryDecision } from "../readers/retry-policy.js";
import { resolvePersona } from "../personas/persona-selection-policy.js";
import { isCancellation } from "../runtime/request-registry.js";

const TICK_MS = 1_000;
const RETRY_MAX_ATTEMPTS = 3;
const INPUT_BUFFER_LIMIT = 200;

export class StreamTopicTracker {
  constructor({
    config,
    getConnector,
    personaRouter,
    runtime,
    getGeneration,
    publish = () => {},
    isRuntimeEnabled = () => true,
    log = () => {},
    clock = () => Date.now(),
    random = Math.random,
    tickMs = TICK_MS,
  }) {
    this.config = config;
    this.getConnector = getConnector;
    this.personaRouter = personaRouter;
    this.runtime = runtime;
    this.getGeneration = getGeneration;
    this.publishCallback = publish;
    this.isRuntimeEnabled = isRuntimeEnabled;
    this.log = log;
    this.clock = clock;
    this.random = random;
    this.tickMs = tickMs;

    this.inputs = [];
    this.timer = null;
    this.retryTimer = null;
    this.busy = false;
    this.disposed = false;
    this.lastInputAt = null;
    this.lastGeneratedAt = null;
    this.lastSuccessAt = null;
    this.inputsSinceGeneration = 0;
    this.currentTopic = null;   // { text, time } — メモリのみ。永続化しない (仕様 §4)。
    this.stalePublished = false;
    this.lastError = null;
  }

  get section() {
    return this.config.streamTopic ?? {};
  }

  get enabled() {
    return this.section.enabled === true;
  }

  // 配信に映る overlay への表示を行うか (config)。操作卓には常時表示する。
  get showOnOverlay() {
    return this.section.showOnOverlay !== false;
  }

  active() {
    return this.enabled && this.isRuntimeEnabled() && !this.disposed;
  }

  start() {
    if (this.disposed) return;
    this.startedAt ??= this.clock();
    this.stopTimer();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  dispose() {
    this.disposed = true;
    this.stopTimer();
  }

  // addComment / responseCoordinator の publish 経路から届く生入力を観測する。
  // 受け付けたかどうかを返す (テスト用)。
  observeInput(entry) {
    if (this.disposed || !this.enabled) return false;
    const normalized = normalizeInput(entry, {
      excludeAfterMarker: this.config.commentReader?.excludeAfterMarker ?? "",
      includeManual: this.section.includeManual !== false,
    });
    if (!normalized) return false;
    this.inputs.push(normalized);
    if (this.inputs.length > INPUT_BUFFER_LIMIT) this.inputs.splice(0, this.inputs.length - INPUT_BUFFER_LIMIT);
    this.inputsSinceGeneration++;
    this.lastInputAt = this.clock();
    // 新しい材料が届いた時点で stale は解消される (次の生成を待たずに淡色化を解除する)。
    if (this.stalePublished && this.currentTopic) {
      this.stalePublished = false;
      this.#publishTopic();
    }
    return true;
  }

  // 操作卓トグル (即時停止・即時非表示)。OFF でスケジュール停止＋overlay 非表示化、
  // ON で現在の要約を再表示する。再起動をまたいだ保持は boot.js 側の責務。
  applyRuntimeToggle(enabled) {
    if (!enabled) {
      this.stopTimer();
      if (this.currentTopic) this.#publish({ ...this.#topicPayload(), visible: false });
      return;
    }
    this.start();
    if (this.currentTopic) this.#publishTopic();
  }

  // 操作卓の「今すぐ更新」。材料が無ければ生成しない (空要約を出さない)。
  refresh() {
    if (!this.enabled) return { ok: false, reason: "disabled" };
    if (this.busy) return { ok: false, reason: "busy" };
    if (!this.inputs.length) return { ok: false, reason: "no-input" };
    void this.#generate({ manual: true });
    return { ok: true };
  }

  tick() {
    if (!this.active() || this.busy) return;
    this.#checkStale();
    if (!this.#shouldGenerate()) return;
    void this.#generate({ manual: false });
  }

  #shouldGenerate() {
    if (!this.inputsSinceGeneration) return false;
    const section = this.section;
    const minNew = Math.max(0, Number(section.minNewComments) || 0);
    const intervalMs = Math.max(0, Number(section.intervalSeconds) || 0) * 1000;
    // 抑制: 新規が minNewComments 未満なら再生成しない (仕様 §2)。
    if (minNew > 0 && this.inputsSinceGeneration < minNew) return false;
    const countTrigger = minNew > 0 && this.inputsSinceGeneration >= minNew;
    const baseline = this.lastGeneratedAt ?? this.startedAt ?? this.clock();
    const intervalTrigger = intervalMs > 0 && this.clock() - baseline >= intervalMs;
    return countTrigger || intervalTrigger;
  }

  #checkStale() {
    const staleMs = Math.max(0, Number(this.section.staleSeconds) || 0) * 1000;
    if (!staleMs || !this.currentTopic || this.stalePublished) return;
    const reference = this.lastInputAt ?? this.currentTopic.time;
    if (this.clock() - reference < staleMs) return;
    this.stalePublished = true;
    this.#publish({ ...this.#topicPayload(), stale: true });
  }

  #collectItems() {
    const windowMs = Math.max(1, Number(this.section.windowSeconds) || 300) * 1000;
    const maxItems = Math.max(1, Number(this.section.maxItems) || 100);
    const cutoff = this.clock() - windowMs;
    const inWindow = this.inputs.filter((item) => item.time >= cutoff);
    return collapseConsecutiveAuthors(inWindow).slice(-maxItems);
  }

  async #generate({ manual }) {
    if (this.busy || this.disposed) return;
    const items = this.#collectItems();
    if (!items.length) return;
    this.busy = true;
    this.lastError = null;
    const generation = this.getGeneration();
    const request = this.runtime.createRequest({ generation, ownerId: `stream-topic:${generation}`, kind: "stream-topic-summary" });
    try {
      const persona = this.#resolvePersona();
      if (!persona) throw Object.assign(new Error("トピック要約に使えるペルソナがありません"), { kind: "permanent" });
      const connector = this.getConnector(this.section.connector || persona.connector);
      if (!connector) throw Object.assign(new Error(`Missing connector: ${this.section.connector || persona.connector}`), { kind: "permanent" });
      const messages = buildSummaryMessages(items);
      const result = await connector.chat(messages, { signal: request.context.signal, requestId: request.context.requestId, generation });
      const authors = [...new Set(items.map((item) => item.author).filter(Boolean))];
      const text = sanitizeTopicOutput(result.text, { authors, maxChars: Math.max(1, Number(this.section.maxChars) || 200) });
      if (!text) throw Object.assign(new Error("トピック要約の出力が空です"), { kind: "empty" });
      this.currentTopic = { text, time: this.clock() };
      this.retryAttempts = 0;
      this.inputsSinceGeneration = 0;
      this.lastGeneratedAt = this.clock();
      this.lastSuccessAt = this.clock();
      this.stalePublished = false;
      this.#publishTopic();
      this.log(`只今のトピックを更新しました${manual ? " (手動)" : ""}`);
    } catch (error) {
      if (isCancellation(error) || error?.name === "AbortError") return;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.log(`只今のトピックの生成に失敗しました: ${this.lastError}`, "warn");
      this.#scheduleRetry(error, { manual });
    } finally {
      this.busy = false;
      request.complete();
    }
  }

  // bounded リトライ (topics.retry と同じ方針、既定 maxAttempts 3)。成功時に
  // retryAttempts はリセットする。失敗は配信者側のログにだけ出し、overlay には出さない。
  #scheduleRetry(error, { manual }) {
    this.retryAttempts = (this.retryAttempts ?? 0) + 1;
    if (this.disposed) return;
    const decision = retryDecision(error, { attempts: this.retryAttempts, maxAttempts: RETRY_MAX_ATTEMPTS, now: this.clock() });
    if (decision.action !== "retry") return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = Math.max(0, (decision.nextRetryAt ?? 0) - this.clock());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || this.busy) return;
      if (!manual && !this.active()) return;
      void this.#generate({ manual });
    }, delay);
    if (typeof this.retryTimer.unref === "function") this.retryTimer.unref();
  }

  #resolvePersona() {
    return resolvePersona({ fixedPersonaId: this.section.persona || null, personaRouter: this.personaRouter, random: this.random });
  }

  #topicPayload() {
    return {
      text: this.currentTopic?.text ?? "",
      time: this.currentTopic?.time ?? 0,
      visible: this.active() && this.showOnOverlay,
      stale: this.stalePublished,
    };
  }

  #publishTopic() {
    this.#publish(this.#topicPayload());
  }

  #publish(payload) {
    if (!this.enabled) return;
    this.publishCallback(payload);
  }

  // 操作卓表示用。配信者限定情報 (次回更新までの目安・失敗) をここに載せる。
  status() {
    const minNew = Math.max(0, Number(this.section.minNewComments) || 0);
    const intervalMs = Math.max(0, Number(this.section.intervalSeconds) || 0) * 1000;
    const baseline = this.lastGeneratedAt ?? this.startedAt ?? null;
    return {
      enabled: this.enabled,
      active: this.active(),
      busy: this.busy,
      topic: this.currentTopic ? { ...this.currentTopic } : null,
      stale: this.stalePublished,
      inputsSinceGeneration: this.inputsSinceGeneration,
      minNewComments: minNew,
      nextIntervalInMs: intervalMs && baseline ? Math.max(0, intervalMs - (this.clock() - baseline)) : null,
      lastError: this.lastError,
    };
  }
}
