// 設定の読み込みと検証 (issue #2)
// config.local.json をサーバー経由fetchまたはファイル選択で読み込む。
// 読み込んだ設定 (APIキー含む) はメモリ保持のみ。永続ストレージには書かない。

import { registryIds } from "./config/config-registry.js";
import { processConfigText } from "./config/config-adapters.js";
import { processConfig } from "./config/config-pipeline.js";
import { DEFAULT_COMMON_RULES, commentReaderDefaults } from "./config/config-defaults.js";
const KNOWN_PROVIDERS = registryIds("providers");
const KNOWN_TRIGGER_TYPES = registryIds("triggerTypes");
const KNOWN_NEWS_SOURCE_TYPES = registryIds("newsSourceTypes");
const KNOWN_TOPIC_SOURCE_TYPES = registryIds("topicSourceTypes");
const KNOWN_NEWS_MODES = registryIds("newsModes");
const KNOWN_NEWS_ARTICLE_FETCH_MODES = registryIds("newsArticleFetchModes");
const KNOWN_AUTOMATION_SHARED_TRIGGER_MODES = registryIds("automationSharedTriggerModes");
const VOICE_ENGINES = registryIds("voiceEngines");
const DEFAULT_TOPIC_INTRO = "上のお題について、あなたのキャラクターとして自由にコメントしてください。";
const DEFAULT_TOPIC_STYLE = "雑談のお題として、自然な自分の言葉で自由にコメントする";
const DEFAULT_READER_RETRY = { maxAttempts: 3, initialDelaySeconds: 30, maxDelaySeconds: 900 };

function validateReaderRetry(retry, label, errors) {
  if (retry == null) return;
  if (!retry || typeof retry !== "object" || Array.isArray(retry)) { errors.push(`${label}.retry はオブジェクトで指定してください`); return; }
  for (const [field, min, max] of [["maxAttempts", 1, 10], ["initialDelaySeconds", 1, 3600], ["maxDelaySeconds", 1, 86400]]) {
    if (retry[field] == null) continue;
    const value = Number(retry[field]);
    if (!Number.isInteger(value) || value < min || value > max) errors.push(`${label}.retry.${field} は${min}〜${max}の整数にしてください`);
  }
  if (Number(retry.maxDelaySeconds) < Number(retry.initialDelaySeconds)) errors.push(`${label}.retry.maxDelaySeconds は initialDelaySeconds 以上にしてください`);
}

function splitNewsAndLegacyTopics(cfg) {
  const sources = Array.isArray(cfg.news?.sources) ? cfg.news.sources : [];
  return {
    newsSources: sources.filter((src) => src?.type !== "todoist"),
    legacyTopicSources: sources.filter((src) => src?.type === "todoist"),
  };
}

function validateNumber(value, label, errors, { min = -Infinity, max = Infinity, integer = false, allowMinusOne = false } = {}) {
  if (value == null) return;
  const number = Number(value);
  const valid = Number.isFinite(number) && (!integer || Number.isInteger(number)) && ((allowMinusOne && number === -1) || (number >= min && number <= max));
  if (!valid) errors.push(`${label} は${allowMinusOne ? "-1または" : ""}${min}〜${max}${integer ? "の整数" : "の数値"}にしてください`);
}

function validateCommentReaderVoices(commentReader, errors) {
  const sections = ["webspeech", "voicevox", "bouyomi"];
  for (const section of sections) {
    const value = commentReader?.[section];
    if (Object.prototype.hasOwnProperty.call(commentReader ?? {}, section) && (!value || typeof value !== "object" || Array.isArray(value))) errors.push(`commentReader.${section} はオブジェクトで指定してください`);
  }
  const webspeech = commentReader?.webspeech;
  if (webspeech && typeof webspeech === "object" && !Array.isArray(webspeech)) {
    if (webspeech.name != null && typeof webspeech.name !== "string") errors.push("commentReader.webspeech.name は文字列で指定してください");
    validateNumber(webspeech.rate, "commentReader.webspeech.rate", errors, { min: 0.5, max: 2 });
    validateNumber(webspeech.pitch, "commentReader.webspeech.pitch", errors, { min: 0, max: 2 });
  }
  const voicevox = commentReader?.voicevox;
  if (voicevox && typeof voicevox === "object" && !Array.isArray(voicevox)) {
    validateNumber(voicevox.speaker, "commentReader.voicevox.speaker", errors, { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true });
    validateNumber(voicevox.speed, "commentReader.voicevox.speed", errors, { min: 0.5, max: 2 });
    validateNumber(voicevox.pitch, "commentReader.voicevox.pitch", errors, { min: -0.15, max: 0.15 });
    validateNumber(voicevox.intonation, "commentReader.voicevox.intonation", errors, { min: 0, max: 2 });
    validateNumber(voicevox.volume, "commentReader.voicevox.volume", errors, { min: 0, max: 2 });
  }
  const bouyomi = commentReader?.bouyomi;
  if (bouyomi && typeof bouyomi === "object" && !Array.isArray(bouyomi)) {
    validateNumber(bouyomi.voice, "commentReader.bouyomi.voice", errors, { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true });
    validateNumber(bouyomi.speed, "commentReader.bouyomi.speed", errors, { min: 50, max: 200, integer: true, allowMinusOne: true });
    validateNumber(bouyomi.tone, "commentReader.bouyomi.tone", errors, { min: 50, max: 200, integer: true, allowMinusOne: true });
    validateNumber(bouyomi.volume, "commentReader.bouyomi.volume", errors, { min: 0, max: 100, integer: true, allowMinusOne: true });
  }
}

export function validateConfig(cfg) {
  const errors = [];
  const warnings = [];

  if (!cfg || typeof cfg !== "object") {
    return { errors: ["設定のルートがオブジェクトではありません"], warnings };
  }

  // connectors
  if (!cfg.connectors || typeof cfg.connectors !== "object" || !Object.keys(cfg.connectors).length) {
    errors.push("connectors が空です。最低1つのコネクタを定義してください");
  } else {
    for (const [id, c] of Object.entries(cfg.connectors)) {
      if (!c || typeof c !== "object") { errors.push(`connectors.${id} がオブジェクトではありません`); continue; }
      if (!c.provider) errors.push(`connectors.${id}.provider がありません`);
      else if (!KNOWN_PROVIDERS.includes(c.provider)) {
        errors.push(`connectors.${id}.provider "${c.provider}" は未対応です (対応: ${KNOWN_PROVIDERS.join(", ")})`);
      }
      if (c.provider && c.provider !== "mock") {
        if (!c.model) errors.push(`connectors.${id}.model がありません`);
        if (!c.apiKey && !c.apiKeyConfigured && !["openai-compatible", "ollama"].includes(c.provider)) {
          warnings.push(`connectors.${id} にapiKeyがありません。呼び出し時に認証エラーになる可能性があります`);
        }
      }
      if (c.opencodeSession != null && typeof c.opencodeSession !== "boolean") errors.push(`connectors.${id}.opencodeSession は真偽値にしてください`);
      if (c.timeoutMs != null && Number(c.timeoutMs) > 0 && Number(c.timeoutMs) < 1000) {
        warnings.push(`connectors.${id}.timeoutMs は${c.timeoutMs}(ミリ秒)です。秒のつもりの値だと即座にタイムアウトします (例: 30秒 → 30000)`);
      }
      if (c.maxTokens != null && !(Number.isInteger(Number(c.maxTokens)) && Number(c.maxTokens) >= 1 && Number(c.maxTokens) <= 32768)) {
        errors.push(`connectors.${id}.maxTokens は1〜32768の整数にしてください`);
      }
      if (c.retries != null && !(Number(c.retries) >= 0)) {
        errors.push(`connectors.${id}.retries は0以上の数値にしてください`);
      }
    }
  }

  // personas
  if (!Array.isArray(cfg.personas) || !cfg.personas.length) {
    errors.push("personas が空です。最低1つのペルソナを定義してください");
  } else {
    const seen = new Set();
    cfg.personas.forEach((p, i) => {
      const label = p?.id ? `personas[${p.id}]` : `personas[${i}]`;
      if (!p?.id) errors.push(`personas[${i}].id がありません`);
      else if (seen.has(p.id)) errors.push(`ペルソナID "${p.id}" が重複しています`);
      else seen.add(p.id);
      if (!p?.name) errors.push(`${label}.name がありません`);
      if (!p?.connector) errors.push(`${label}.connector がありません`);
      else if (cfg.connectors && !cfg.connectors[p.connector]) {
        errors.push(`${label}.connector "${p.connector}" が connectors に存在しません`);
      }
      if (!p?.systemPrompt) warnings.push(`${label}.systemPrompt がありません。共通ルールのみで動作します`);
    });
  }

  if (cfg.router) {
    if (!Number.isInteger(Number(cfg.router.maxRepliesPerComment)) || Number(cfg.router.maxRepliesPerComment) < 1) errors.push("router.maxRepliesPerComment は1以上の整数にしてください");
    if (!Number.isFinite(Number(cfg.router.historyTtlSeconds)) || Number(cfg.router.historyTtlSeconds) < 60 || Number(cfg.router.historyTtlSeconds) > 86_400) errors.push("router.historyTtlSeconds は60〜86400秒の範囲にしてください");
    if (!Number.isInteger(Number(cfg.router.historyMaxEntries)) || Number(cfg.router.historyMaxEntries) < 100 || Number(cfg.router.historyMaxEntries) > 100_000) errors.push("router.historyMaxEntries は100〜100000の整数にしてください");
  }

  // triggers
  if (!cfg.triggers || typeof cfg.triggers !== "object") {
    errors.push("triggers がありません");
  } else {
    for (const [id, t] of Object.entries(cfg.triggers)) {
      if (!t?.type) { errors.push(`triggers.${id}.type がありません`); continue; }
      if (!KNOWN_TRIGGER_TYPES.includes(t.type)) {
        errors.push(`triggers.${id}.type "${t.type}" は未対応です (対応: ${KNOWN_TRIGGER_TYPES.join(", ")})`);
        continue;
      }
      if (t.type === "keyword" && (!Array.isArray(t.keywords) || !t.keywords.length)) {
        errors.push(`triggers.${id} (keyword) に keywords 配列がありません`);
      }
      if (t.type === "hotkey" && !t.keys) errors.push(`triggers.${id} (hotkey) に keys がありません`);
      if (t.type === "interval" && !(t.minutes > 0 || t.seconds > 0)) {
        errors.push(`triggers.${id} (interval) に minutes または seconds (正の数) が必要です`);
      }
      if (t.type === "random" && !(t.probability >= 0 && t.probability <= 1)) {
        errors.push(`triggers.${id} (random) の probability は0から1の数値にしてください`);
      }
    }
    // ペルソナが参照するトリガーの存在確認
    for (const p of cfg.personas ?? []) {
      for (const tid of p?.triggers ?? []) {
        if (tid !== "manual" && !cfg.triggers[tid]) {
          warnings.push(`personas[${p.id}].triggers の "${tid}" が triggers に存在しません`);
        }
      }
    }
  }

  // news
  if (cfg.news?.enabled) {
    validateReaderRetry(cfg.news.retry, "news", errors);
    if (!Array.isArray(cfg.news.sources) || !cfg.news.sources.length) {
      errors.push("news.enabled が true ですが news.sources が空です");
    } else {
      cfg.news.sources.forEach((src, i) => {
        const label = src?.name ? `news.sources[${src.name}]` : `news.sources[${i}]`;
        if (!src || typeof src !== "object") {
          errors.push(`news.sources[${i}] がオブジェクトではありません`);
          return;
        }
        if (!src.name) warnings.push(`${label}.name がありません。ログ表示用の名前を付けることを推奨します`);
        if (!src.type) errors.push(`${label}.type がありません`);
        else if (src.type === "todoist") {
          warnings.push(`${label}.type "todoist" は news から分離されました。topics.sources へ移してください`);
          if (!src.token && !src.tokenConfigured) errors.push(`${label}.token がありません (Todoist の個人アクセストークン)`);
          if (!src.projectId) errors.push(`${label}.projectId がありません`);
        } else if (!KNOWN_NEWS_SOURCE_TYPES.includes(src.type)) {
          errors.push(`${label}.type "${src.type}" は未対応です (対応: ${KNOWN_NEWS_SOURCE_TYPES.join(", ")})`);
        }
        if ((src.type === "rss" || src.type === "google-news") && !src.url) errors.push(`${label}.url がありません`);
        if (src.articleFetch !== undefined && !KNOWN_NEWS_ARTICLE_FETCH_MODES.includes(src.articleFetch)) {
          errors.push(`${label}.articleFetch "${src.articleFetch}" は未対応です (対応: ${KNOWN_NEWS_ARTICLE_FETCH_MODES.join(", ")})`);
        }
        if (src.allowedHosts !== undefined && (!Array.isArray(src.allowedHosts) || src.allowedHosts.some((host) => typeof host !== "string" || !host))) {
          errors.push(`${label}.allowedHosts は文字列の配列で指定してください`);
        }
        if (src.license !== undefined) {
          if (!src.license || typeof src.license !== "object" || !src.license.name) errors.push(`${label}.license.name がありません`);
          if (src.license?.url !== undefined && typeof src.license.url !== "string") errors.push(`${label}.license.url は文字列で指定してください`);
          if (src.license?.attributionRequired !== undefined && typeof src.license.attributionRequired !== "boolean") errors.push(`${label}.license.attributionRequired は真偽値で指定してください`);
        }
      });
    }
    if (cfg.news.mode && !KNOWN_NEWS_MODES.includes(cfg.news.mode)) {
      errors.push(`news.mode "${cfg.news.mode}" は未対応です (対応: ${KNOWN_NEWS_MODES.join(", ")})`);
    }
    if (cfg.news.trigger && !cfg.triggers?.[cfg.news.trigger]) {
      warnings.push(`news.trigger "${cfg.news.trigger}" が triggers に存在しません`);
    }
    if (cfg.news.persona && !(cfg.personas ?? []).some((p) => p?.id === cfg.news.persona)) {
      errors.push(`news.persona "${cfg.news.persona}" が personas に存在しません`);
    }
    if (cfg.news.randomPersona !== undefined && typeof cfg.news.randomPersona !== "boolean") {
      errors.push("news.randomPersona は真偽値で指定してください");
    }
    if (cfg.news.personas !== undefined && !Array.isArray(cfg.news.personas)) {
      errors.push("news.personas はペルソナIDの配列で指定してください");
    } else {
      for (const pid of cfg.news.personas ?? []) {
        const persona = (cfg.personas ?? []).find((p) => p?.id === pid);
        if (pid && !persona) warnings.push(`news.personas の "${pid}" が personas に存在しないため抽選対象外です`);
        else if (persona?.enabled === false) warnings.push(`news.personas の "${pid}" は無効化されているため抽選対象外です`);
      }
    }
    if (cfg.news.randomPersona && !(cfg.news.personas ?? []).length) {
      warnings.push("news.randomPersona が true ですが news.personas が空です。news.persona / router.defaultPersona にフォールバックします");
    }
    // news.schedule (issue #193): 時刻slot起動。既存configには存在しない完全にoptionalな
    // 追加field — 未指定ならNewsScheduleRunnerは何もしない (既存挙動に影響しない)。
    if (cfg.news.schedule !== undefined) {
      const schedule = cfg.news.schedule;
      if (!schedule || typeof schedule !== "object") {
        errors.push("news.schedule はオブジェクトで指定してください");
      } else {
        if (schedule.slots !== undefined && !Array.isArray(schedule.slots)) {
          errors.push("news.schedule.slots は配列で指定してください");
        } else {
          (schedule.slots ?? []).forEach((slot, i) => {
            const label = `news.schedule.slots[${slot?.id ?? i}]`;
            if (!slot || typeof slot !== "object") { errors.push(`${label} がオブジェクトではありません`); return; }
            if (!slot.id) errors.push(`${label}.id がありません`);
            if (!Number.isFinite(slot.minute) || slot.minute < 0 || slot.minute >= 24 * 60) errors.push(`${label}.minute は0以上1440未満の数値で指定してください`);
            if (slot.mode && !KNOWN_NEWS_MODES.includes(slot.mode)) errors.push(`${label}.mode "${slot.mode}" は未対応です (対応: ${KNOWN_NEWS_MODES.join(", ")})`);
            if (slot.daysOfWeek !== undefined && (!Array.isArray(slot.daysOfWeek) || slot.daysOfWeek.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) {
              errors.push(`${label}.daysOfWeek は0(日)〜6(土)の整数配列で指定してください`);
            }
          });
        }
        if (schedule.cooldownMinutes !== undefined && (typeof schedule.cooldownMinutes !== "number" || schedule.cooldownMinutes < 0)) errors.push("news.schedule.cooldownMinutes は0以上の数値で指定してください");
        if (schedule.maxRunsPerHour !== undefined && (typeof schedule.maxRunsPerHour !== "number" || schedule.maxRunsPerHour < 0)) errors.push("news.schedule.maxRunsPerHour は0以上の数値で指定してください");
      }
    }
    // news.delivery (issue #193): createNewsDeliveryStageのqueue優先度/congestion閾値/
    // attribution blocking挙動。完全にoptionalで、未指定ならblockOnUnattributableRequiredSource
    // の既定trueだけが効く (既存挙動には影響しない)。
    if (cfg.news.delivery !== undefined) {
      const delivery = cfg.news.delivery;
      if (!delivery || typeof delivery !== "object") {
        errors.push("news.delivery はオブジェクトで指定してください");
      } else {
        if (delivery.blockOnUnattributableRequiredSource !== undefined && typeof delivery.blockOnUnattributableRequiredSource !== "boolean") {
          errors.push("news.delivery.blockOnUnattributableRequiredSource は真偽値で指定してください");
        }
        if (delivery.deferWhenQueueAbove !== undefined && (typeof delivery.deferWhenQueueAbove !== "number" || delivery.deferWhenQueueAbove < 0)) {
          errors.push("news.delivery.deferWhenQueueAbove は0以上の数値で指定してください");
        }
        if (delivery.priority !== undefined && typeof delivery.priority !== "number") {
          errors.push("news.delivery.priority は数値で指定してください");
        }
      }
    }
  }

  // topics (Todoistなどの配信ネタ)
  if (cfg.topics?.enabled) {
    validateReaderRetry(cfg.topics.retry, "topics", errors);
    if (!Array.isArray(cfg.topics.sources) || !cfg.topics.sources.length) {
      const hasLegacyTodoist = (cfg.news?.sources ?? []).some((src) => src?.type === "todoist");
      if (!hasLegacyTodoist) errors.push("topics.enabled が true ですが topics.sources が空です");
    } else {
      cfg.topics.sources.forEach((src, i) => {
        const label = src?.name ? `topics.sources[${src.name}]` : `topics.sources[${i}]`;
        if (!src || typeof src !== "object") {
          errors.push(`topics.sources[${i}] がオブジェクトではありません`);
          return;
        }
        if (!src.name) warnings.push(`${label}.name がありません。ログ表示用の名前を付けることを推奨します`);
        if (!src.type) errors.push(`${label}.type がありません`);
        else if (!KNOWN_TOPIC_SOURCE_TYPES.includes(src.type)) {
          errors.push(`${label}.type "${src.type}" は未対応です (対応: ${KNOWN_TOPIC_SOURCE_TYPES.join(", ")})`);
        }
        if (src.type === "todoist") {
          if (!src.token && !src.tokenConfigured) errors.push(`${label}.token がありません (Todoist の個人アクセストークン)`);
          if (!src.projectId) errors.push(`${label}.projectId がありません`);
        }
      });
    }
    if (cfg.topics.trigger && !cfg.triggers?.[cfg.topics.trigger]) {
      warnings.push(`topics.trigger "${cfg.topics.trigger}" が triggers に存在しません`);
    }
    if (cfg.topics.persona && !(cfg.personas ?? []).some((p) => p?.id === cfg.topics.persona)) {
      errors.push(`topics.persona "${cfg.topics.persona}" が personas に存在しません`);
    }
    if (cfg.topics.randomPersona !== undefined && typeof cfg.topics.randomPersona !== "boolean") {
      errors.push("topics.randomPersona は真偽値で指定してください");
    }
    if (cfg.topics.personas !== undefined && !Array.isArray(cfg.topics.personas)) {
      errors.push("topics.personas はペルソナIDの配列で指定してください");
    } else {
      for (const pid of cfg.topics.personas ?? []) {
        if (pid && !(cfg.personas ?? []).some((p) => p?.id === pid)) {
          warnings.push(`topics.personas の "${pid}" が personas に存在しないため抽選対象外です`);
        }
      }
    }
    if (cfg.topics.randomPersona && !(cfg.topics.personas ?? []).length) {
      warnings.push("topics.randomPersona が true ですが topics.personas が空です。topics.persona / router.defaultPersona にフォールバックします");
    }
  }

  // automation (news/topicsが同じtriggerを共有しているときの挙動)。
  // news/topics/research等の他セクションと同じく「オブジェクトである」ことは強制しない —
  // config-defaults.js の applyConfigDefaults() は processConfig() 経由の実際の読み込み経路で
  // 必ずvalidateConfigより先に走り、automationが非オブジェクトでも
  // `{ sharedTriggerMode: "both", ...(copy.automation ?? {}) }` で無条件にオブジェクト化して
  // しまうため、ここで「オブジェクトで指定してください」を出しても実際の読み込み経路では
  // 到達し得ない (PRレビュー指摘)。cfg.automation?. で安全にアクセスするだけに留める。
  if (cfg.automation?.sharedTriggerMode !== undefined && !KNOWN_AUTOMATION_SHARED_TRIGGER_MODES.includes(cfg.automation.sharedTriggerMode)) {
    errors.push(`automation.sharedTriggerMode "${cfg.automation.sharedTriggerMode}" は未対応です (対応: ${KNOWN_AUTOMATION_SHARED_TRIGGER_MODES.join(", ")})`);
  }
  const sharesTrigger = cfg.news?.trigger && cfg.news.trigger === cfg.topics?.trigger;
  if (cfg.automation?.sharedTriggerMode === "random-one" && !sharesTrigger) {
    warnings.push("automation.sharedTriggerMode が random-one ですが news.trigger と topics.trigger が同じトリガーを指していないため効果がありません");
  }

  // comment sources
  if (cfg.commentSources?.twitch?.enabled) {
    const twitch = cfg.commentSources.twitch;
    const channels = twitch.channels ?? (twitch.channel ? [twitch.channel] : []);
    if (!Array.isArray(channels) || !channels.filter((c) => String(c ?? "").trim()).length) {
      errors.push("commentSources.twitch.enabled が true ですが channels が空です");
    }
  }

  // context
  if (cfg.context?.screenCapture?.enabled && cfg.context.screenCapture.connector) {
    if (!cfg.connectors?.[cfg.context.screenCapture.connector]) {
      errors.push(`context.screenCapture.connector "${cfg.context.screenCapture.connector}" が connectors に存在しません`);
    }
  }

  // voicevox (issue #17)
  if (cfg.voicevox?.enabled) {
    const v = cfg.voicevox;
    if (!v.baseUrl) errors.push("voicevox.enabled が true ですが voicevox.baseUrl がありません");
    if (v.defaultSpeaker == null || !Number.isFinite(Number(v.defaultSpeaker))) {
      errors.push("voicevox.defaultSpeaker は数値で指定してください (例: 3)");
    }
    if (v.maxChars != null && !(Number(v.maxChars) > 0)) {
      errors.push("voicevox.maxChars は正の数にしてください");
    }
    if (v.timeoutMs != null && Number(v.timeoutMs) > 0 && Number(v.timeoutMs) < 1000) {
      warnings.push(`voicevox.timeoutMs は${v.timeoutMs}(ミリ秒)です。秒のつもりの値だと即座にタイムアウトします (例: 30秒 → 30000)`);
    }
    if (v.retries != null && !(Number(v.retries) >= 0)) {
      errors.push("voicevox.retries は0以上の数値にしてください");
    }
  }

  // bouyomi (issue #30)
  if (cfg.bouyomi?.enabled) {
    const b = cfg.bouyomi;
    if (!b.baseUrl) errors.push("bouyomi.enabled が true ですが bouyomi.baseUrl がありません");
    if (b.timeoutMs != null && !(Number(b.timeoutMs) > 0)) {
      errors.push("bouyomi.timeoutMs は正の数にしてください");
    }
  }

  if (cfg.speechQueue) {
    const q = cfg.speechQueue;
    for (const key of ["maxPending", "maxPendingPerSource", "maxHistory"]) {
      if (q[key] != null && !(Number.isInteger(Number(q[key])) && Number(q[key]) >= (key === "maxHistory" ? 0 : 1) && Number(q[key]) <= 1000)) {
        errors.push(`speechQueue.${key} は${key === "maxHistory" ? "0" : "1"}〜1000の整数にしてください`);
      }
    }
    if (q.maxAgeMs != null && !(Number(q.maxAgeMs) >= 1000 && Number(q.maxAgeMs) <= 86_400_000)) {
      errors.push("speechQueue.maxAgeMs は1000〜86400000の範囲にしてください");
    }
    if (q.overflow && !["drop-oldest", "drop-new", "replace-latest", "aggregate"].includes(q.overflow)) {
      errors.push(`speechQueue.overflow "${q.overflow}" は未対応です`);
    }
    if (q.strictOrdering != null && typeof q.strictOrdering !== "boolean") errors.push("speechQueue.strictOrdering はbooleanで指定してください");
    if (q.disableAutomaticDrop != null && typeof q.disableAutomaticDrop !== "boolean") errors.push("speechQueue.disableAutomaticDrop はbooleanで指定してください");
  }

  // micMonitor (issue #32)
  if (cfg.micMonitor?.enabled) {
    const m = cfg.micMonitor;
    if (m.threshold != null && !(Number(m.threshold) > 0 && Number(m.threshold) <= 1)) {
      errors.push("micMonitor.threshold は0より大きく1以下の数値にしてください");
    }
    if (m.minSpeechMs != null && !(Number(m.minSpeechMs) >= 0)) {
      errors.push("micMonitor.minSpeechMs は0以上の数値にしてください");
    }
    if (m.silenceHoldMs != null && !(Number(m.silenceHoldMs) >= 0)) {
      errors.push("micMonitor.silenceHoldMs は0以上の数値にしてください");
    }
  }

  // commentReader (issue #31)
  if (cfg.commentReader) {
    const cr = cfg.commentReader;
    if (cr.engine && !VOICE_ENGINES.includes(cr.engine)) {
      errors.push(`commentReader.engine "${cr.engine}" は未対応です (対応: webspeech, voicevox, bouyomi)`);
    }
    if (cr.enabled && cr.engine === "voicevox" && !cfg.voicevox?.enabled) {
      warnings.push("commentReader.engine が voicevox ですが voicevox.enabled が true ではありません。Web Speech API にフォールバックします");
    }
    if (cr.enabled && cr.engine === "bouyomi" && !cfg.bouyomi?.enabled) {
      warnings.push("commentReader.engine が bouyomi ですが bouyomi.enabled が true ではありません。Web Speech API にフォールバックします");
    }
    if (cr.ignoreUsers != null && !Array.isArray(cr.ignoreUsers)) {
      errors.push("commentReader.ignoreUsers は配列で指定してください");
    }
    for (const key of ["includeAuthor", "skipEmotes", "collapseConsecutiveEmoji", "bypassMicHoldForShortComments"]) {
      if (cr[key] != null && typeof cr[key] !== "boolean") errors.push(`commentReader.${key} はbooleanで指定してください`);
    }
    // 範囲検証はオプション有効時だけ行う。無効化すると入力欄が非表示になるため、
    // 残った不正値で保存がブロックされると「直しようのない詰み」になる (翻訳設定と同じ規約)。
    if (cr.bypassMicHoldForShortComments === true && cr.shortCommentMaxChars != null) {
      validateNumber(cr.shortCommentMaxChars, "commentReader.shortCommentMaxChars", errors, { min: 1, max: 200, integer: true });
    }
    if (cr.excludeAfterMarker != null && typeof cr.excludeAfterMarker !== "string") {
      errors.push("commentReader.excludeAfterMarker は文字列で指定してください");
    }
    if (cr.intervalSeconds != null) validateNumber(cr.intervalSeconds, "commentReader.intervalSeconds", errors, { min: 0, max: 3600 });
    validateCommentReaderVoices(cr, errors);
  }

  // personas.voice.engine (issue #17)
  for (const [i, p] of (cfg.personas ?? []).entries()) {
    const label = p?.id ? `personas[${p.id}]` : `personas[${i}]`;
    const engine = p?.voice?.engine;
    if (engine && !VOICE_ENGINES.includes(engine)) {
      errors.push(`${label}.voice.engine "${engine}" は未対応です (対応: webspeech, voicevox, bouyomi)`);
    }
    if (engine === "voicevox" && !cfg.voicevox?.enabled) {
      warnings.push(`${label}.voice.engine が voicevox ですが voicevox.enabled が true ではありません。Web Speech API にフォールバックします`);
    }
    if (engine === "bouyomi" && !cfg.bouyomi?.enabled) {
      warnings.push(`${label}.voice.engine が bouyomi ですが bouyomi.enabled が true ではありません。Web Speech API にフォールバックします`);
    }
  }

  return { errors, warnings };
}

export function applyDefaults(cfg) {
  const { newsSources, legacyTopicSources } = splitNewsAndLegacyTopics(cfg);
  const { topicIntro, topicStyle, sources: _legacyNewsSources, ...newsRest } = cfg.news ?? {};
  const legacyTopicsEnabled = !!cfg.news?.enabled && legacyTopicSources.some((src) => src.enabled !== false);
  const explicitTopicSources = Array.isArray(cfg.topics?.sources) ? cfg.topics.sources : null;
  const legacyTopicDefaults = legacyTopicSources.length
    ? {
        enabled: legacyTopicsEnabled,
        trigger: cfg.news?.trigger ?? "",
        persona: cfg.news?.persona ?? "",
        maxItems: cfg.news?.maxItems ?? 3,
        retry: { ...DEFAULT_READER_RETRY, ...(cfg.news?.retry ?? {}) },
        intro: topicIntro ?? DEFAULT_TOPIC_INTRO,
        style: topicStyle ?? DEFAULT_TOPIC_STYLE,
      }
    : {};
  const personas = (cfg.personas ?? []).map((p) => ({
    enabled: true,
    triggers: [],
    ...p,
    voice: { enabled: true, engine: "webspeech", name: "default", rate: 1.0, pitch: 1.0, ...(p.voice ?? {}) },
  }));
  return {
    ...cfg,
    personas,
    router: {
      defaultPersona: personas[0]?.id,
      maxRepliesPerComment: 1,
      cooldownSeconds: 8,
      ...(cfg.router ?? {}),
    },
    context: {
      commentHistoryLimit: 80,
      includeRecentComments: 20,
      maxPromptChars: 4000,
      commonRules: DEFAULT_COMMON_RULES,
      ...(cfg.context ?? {}),
      screenCapture: {
        enabled: false,
        maxAgeSeconds: 120,
        maxTokens: 768,
        sourceName: "",
        ...(cfg.context?.screenCapture ?? {}),
      },
    },
    voicevox: {
      enabled: false,
      baseUrl: "http://127.0.0.1:50021",
      defaultSpeaker: 3,
      maxChars: 200,
      timeoutMs: 30000,
      retries: 1,
      ...(cfg.voicevox ?? {}),
    },
    bouyomi: {
      enabled: false,
      baseUrl: "http://127.0.0.1:50080",
      timeoutMs: 5000,
      voice: 0,
      volume: -1,
      speed: -1,
      tone: -1,
      charsPerSecond: 6,
      ...(cfg.bouyomi ?? {}),
    },
    speechQueue: {
      maxPending: 50,
      maxPendingPerSource: 20,
      maxAgeMs: 120000,
      maxHistory: 50,
      overflow: "drop-oldest",
      expireWhileHeld: true,
      strictOrdering: false,
      disableAutomaticDrop: false,
      ...(cfg.speechQueue ?? {}),
    },
    micMonitor: {
      enabled: false,
      threshold: 0.05,
      minSpeechMs: 150,
      silenceHoldMs: 800,
      ...(cfg.micMonitor ?? {}),
    },
    commentReader: commentReaderDefaults(cfg.commentReader),
    news: cfg.news
      ? {
          maxItems: 3,
          mode: "topic",
          dedupe: true,
          randomPersona: false,
          personas: [],
          ...newsRest,
          retry: { ...DEFAULT_READER_RETRY, ...(newsRest.retry ?? {}) },
          enabled: newsSources.length ? !!cfg.news.enabled : false,
          sources: newsSources,
        }
      : {
          enabled: false,
          mode: "topic",
          dedupe: true,
          randomPersona: false,
          personas: [],
          retry: { ...DEFAULT_READER_RETRY },
          sources: [],
        },
    topics: {
      enabled: false,
      sources: [],
      maxItems: 3,
      dedupe: true,
      intro: DEFAULT_TOPIC_INTRO,
      style: DEFAULT_TOPIC_STYLE,
      ...legacyTopicDefaults,
      ...(cfg.topics ?? {}),
      retry: { ...DEFAULT_READER_RETRY, ...(legacyTopicDefaults.retry ?? {}), ...(cfg.topics?.retry ?? {}) },
      sources: explicitTopicSources ?? legacyTopicSources,
    },
    commentSources: {
      ...(cfg.commentSources ?? {}),
      twitch: {
        enabled: false,
        ...(cfg.commentSources?.twitch ?? {}),
      },
    },
  };
}

function parseAndValidate(text, sourceLabel) {
  const processed = processConfigText(text, sourceLabel);
  if (!processed.ok) { const err = new Error(`設定処理エラー (${processed.stage})`); err.validationErrors = processed.issues.map((entry) => `${entry.path.join(".")}: ${entry.message}`); throw err; }
  const cfg = processed.config;
  const { errors, warnings } = validateConfig(cfg);
  if (errors.length) {
    const err = new Error(`設定エラー (${sourceLabel})`);
    err.validationErrors = errors;
    throw err;
  }
  return { config: cfg, warnings: [...(processed.notes ?? []), ...warnings], source: sourceLabel, migration: { steps: processed.migrations, secretCandidates: processed.secretCandidates, revision: processed.hash } };
}

export async function loadFromServer() {
  let res;
  try {
    res = await fetch("./config.local.json", { cache: "no-store" });
  } catch (e) {
    throw new Error(`config.local.json の取得に失敗しました: ${e.message}`);
  }
  if (res.status === 404) {
    throw new Error("config.local.json が見つかりません。config.local.example.json をコピーして作成するか、ファイル選択で読み込んでください");
  }
  if (!res.ok) throw new Error(`config.local.json の取得に失敗しました (HTTP ${res.status})`);
  return parseAndValidate(await res.text(), "サーバー");
}

// 設定エディタ (issue #15) から呼ばれる。scripts/serve.py の PUT /config.local.json で
// ディスクへ書き込む。python3 -m http.server など保存に対応しないサーバーでは失敗するので、
// 呼び出し側でエラーを捕捉し、JSONエクスポートへの案内を行うこと。
export async function saveToServer(config) {
  const processed = processConfig(config);
  if (!processed.ok) throw new Error(`設定pipeline失敗: ${processed.stage}`);
  let res;
  try {
    res = await fetch("./config.local.json", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(processed.config, null, 2),
    });
  } catch (e) {
    throw new Error(`config.local.json への保存に失敗しました: ${e.message}`);
  }
  if (!res.ok) {
    const detail = await res.json().then((j) => j?.error).catch(() => "");
    throw new Error(`config.local.json への保存に失敗しました (HTTP ${res.status}${detail ? `: ${detail}` : ""})。scripts/serve.py で起動しているか確認してください`);
  }
}

export function loadFromFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("ファイルの読み込みに失敗しました"));
    reader.onload = () => {
      try {
        resolve(parseAndValidate(String(reader.result), `ファイル: ${file.name}`));
      } catch (e) {
        reject(e);
      }
    };
    reader.readAsText(file);
  });
}
