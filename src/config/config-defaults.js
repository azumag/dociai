// 全ペルソナ共通のプロンプトルール (issue #6の COMMON_RULES 相当)。context.commonRules として
// config化されているのは、放送内容やAIの口調ポリシーはコード変更なしで運用者が調整できる必要が
// あるため — src/context-builder.js / src/context/stream-event-context.js はどちらもこの
// config値をそのまま使い、既定文言はここ1箇所だけが持つ。
export const DEFAULT_COMMON_RULES = [
  "あなたはライブ配信に出演するAIです。",
  "返答は音声読み上げ前提。話し言葉で2文以内、80文字程度までにする。",
  "絵文字、顔文字、記号の羅列、URLは使わない。",
  "配信者や視聴者を不快にさせる発言はしない。",
].join("\n");

// commentReaderの旧フラットvoice設定を、engineごとの独立設定へ移す。
// 明示済みのネスト設定を最優先し、旧configは読み込むだけで同じ値を引き継げる。
export function commentReaderDefaults(input = {}) {
  const {
    name, rate, pitch, speaker, speed, intonation, volume, voice, tone,
    webspeech, voicevox, bouyomi, translation,
    ...common
  } = input ?? {};
  const engine = common.engine ?? "webspeech";
  const section = (value, defaults) => {
    if (value === undefined) return defaults;
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return { ...defaults, ...value };
  };
  const legacyWebSpeech = engine === "webspeech" ? { ...(name != null ? { name } : {}), ...(rate != null ? { rate } : {}), ...(pitch != null ? { pitch } : {}) } : {};
  const legacyVoiceVox = engine === "voicevox" ? { ...(speaker != null ? { speaker } : {}), ...(rate != null ? { speed: rate } : {}), ...(pitch != null ? { pitch } : {}), ...(intonation != null ? { intonation } : {}), ...(volume != null ? { volume } : {}) } : {};
  const legacyBouyomi = engine === "bouyomi" ? { ...(voice != null ? { voice } : {}), ...(speed != null ? { speed } : {}), ...(tone != null ? { tone } : {}), ...(volume != null ? { volume } : {}) } : {};
  return {
    enabled: false,
    engine,
    includeAuthor: true,
    skipEmotes: false,
    collapseConsecutiveEmoji: false,
    ignoreUsers: [],
    intervalSeconds: 0,
    excludeAfterMarker: "",
    // issue #286: ごく短いコメントやエモートのみコメントは、マイク発話による保留
    // (micMonitorのhold) があっても待たずに即読み上げるオプション。既定は無効。
    bypassMicHoldForShortComments: false,
    shortCommentMaxChars: 12,
    ...common,
    webspeech: section(webspeech, { name: "default", rate: 1, pitch: 1, ...legacyWebSpeech }),
    voicevox: section(voicevox, { speed: 1, pitch: 0, intonation: 1, volume: 1, ...legacyVoiceVox }),
    // 未指定値はruntimeでbouyomi共通設定へフォールバックする。ここで0/-1を
    // 埋めると、旧configが使っていたbouyomi.voice/tone/volumeを上書きしてしまう。
    bouyomi: section(bouyomi, legacyBouyomi),
    // コメント読み上げの英語・フランス語→日本語ローカル翻訳 (issue #257)。既定で無効の
    // opt-in機能なので、schemaVersionを上げずここへ追加するだけで既存configに影響しない。
    translation: section(translation, {
      enabled: false,
      targetLanguage: "ja",
      sourceLanguages: ["en", "fr"],
      minimumConfidence: 0.7,
      outputMode: "translated",
      onFailure: "readOriginal",
      // モデル初回ロードは~22秒 (macOS arm64実測、translation-runtime.ts参照、他環境ではより
      // 遅い可能性が高い) かかる。boot.js側で翻訳有効化時に事前ウォームアップするため通常は
      // ここまで待たないはずだが、ウォームアップが間に合わなかった場合の保険としてロード時間
      // そのものを実測値より確実に上回る値にしておく (PRレビュー指摘: 20000msは22秒の実測値
      // 未満で安全マージンが無かった) — 3000msのままだと初回コメントは必ずロード完了前に
      // timeoutし、実際には成功した翻訳結果までもがTranslationService側で「request generation
      // is stale」として捨てられていた (実際の不具合)。
      timeoutMs: 25000,
      maxInputChars: 500,
      maxPendingComments: 20,
    }),
  };
}

export function applyConfigDefaults(config) {
  const copy = structuredClone(config);
  copy.router = { defaultPersona: copy.personas?.[0]?.id, maxRepliesPerComment: 1, cooldownSeconds: 8, historyTtlSeconds: 7200, historyMaxEntries: 2000, ...(copy.router ?? {}) };
  copy.context = { commentHistoryLimit: 80, includeRecentComments: 20, maxPromptChars: 4000, commonRules: DEFAULT_COMMON_RULES, ...(copy.context ?? {}), screenCapture: { enabled: false, maxAgeSeconds: 120, maxTokens: 768, sourceName: "", ...(copy.context?.screenCapture ?? {}) } };
  copy.speechQueue = { maxPending: 50, maxPendingPerSource: 20, maxAgeMs: 120000, maxHistory: 50, overflow: "drop-oldest", expireWhileHeld: true, strictOrdering: false, disableAutomaticDrop: false, ...(copy.speechQueue ?? {}) };
  copy.voicevox = { enabled: false, baseUrl: "http://127.0.0.1:50021", defaultSpeaker: 3, maxChars: 200, timeoutMs: 30000, retries: 1, ...(copy.voicevox ?? {}) };
  copy.bouyomi = { enabled: false, baseUrl: "http://127.0.0.1:50080", timeoutMs: 5000, voice: 0, volume: -1, speed: -1, tone: -1, charsPerSecond: 6, ...(copy.bouyomi ?? {}) };
  copy.micMonitor = { enabled: false, threshold: 0.05, minSpeechMs: 150, silenceHoldMs: 800, ...(copy.micMonitor ?? {}) };
  copy.commentReader = commentReaderDefaults(copy.commentReader);
  copy.research = { enabled: false, connector: "", maxResults: 5, ...(copy.research ?? {}) };
  // issue #194: 多段pipelineのrollout config。既定 version:2/enabled:true は現行の実動作
  // (NewsReaderがpipelineへ委譲するfacade) をそのまま宣言したもので、既存configの挙動は
  // 変わらない。version:1 のruntimeは #187-#193 の段階導入で既に撤去済みのため、1を指定した
  // configはvalidationで警告を出しつつv2として動く (後退させない)。
  copy.news = { enabled: false, mode: "topic", maxItems: 3, dedupe: true, randomPersona: false, personas: [], sources: [], ...(copy.news ?? {}), pipeline: { version: 2, enabled: true, ...(copy.news?.pipeline ?? {}) }, retry: { maxAttempts: 3, initialDelaySeconds: 30, maxDelaySeconds: 900, ...(copy.news?.retry ?? {}) } };
  copy.topics = { enabled: false, maxItems: 3, dedupe: true, sources: [], intro: "上のお題について、あなたのキャラクターとして自由にコメントしてください。", style: "雑談のお題として、自然な自分の言葉で自由にコメントする", randomPersona: false, personas: [], ...(copy.topics ?? {}), retry: { maxAttempts: 3, initialDelaySeconds: 30, maxDelaySeconds: 900, ...(copy.topics?.retry ?? {}) } };
  // news.trigger と topics.trigger が同じtriggerを指す設定 ("ニュースと話題どちらかをランダムに
  // 読む"ユースケース) での衝突挙動。既定"both"は両方起動する既存挙動そのものなので、この
  // セクションを追加しても既存configの動作は一切変わらない (src/app/runtime-factory.jsの
  // handleTrigger参照)。
  copy.automation = { sharedTriggerMode: "both", ...(copy.automation ?? {}) };
  // issue #293: 雑談の「只今のトピック」要約。既定OFFのopt-in機能 (配信に映るため)。
  // schemaVersionを上げずここへ追加するだけで既存configの挙動は変わらない。
  // intervalSeconds/minNewComments は 0 でその条件を無効化し、両方0なら手動更新のみ。
  copy.streamTopic = {
    enabled: false,
    intervalSeconds: 180,
    minNewComments: 15,
    windowSeconds: 300,
    maxItems: 100,
    maxChars: 200,
    staleSeconds: 600,
    includeManual: true,
    showOnOverlay: true,
    persona: "",
    connector: "",
    ...(copy.streamTopic ?? {}),
  };
  // issue #282: 配信者の日本語音声をChromeで文字起こし・英訳し、OBS WebSocketの
  // SendStreamCaption経由でTwitch公式クローズドキャプションへ送る。既定OFFのopt-in機能なので、
  // schemaVersionを上げずここへ追加するだけで既存configの挙動は変わらない。
  // workerPort 0 = ephemeral port (OSに空きを選ばせる)、maxCaptionChars 0 = 分割しない。
  // どちらの「実用的な既定値」もissue #282 Phase 0の実機検証で確定する項目なので、
  // コード側で数値を断定せず「無指定」に相当する値を既定にしてある。
  // OBS WebSocketパスワードはここに置かない — secret store (captions.obs.password) 専用。
  copy.captions = {
    enabled: false,
    sourceLanguage: "ja-JP",
    targetLanguage: "en",
    recognitionEngine: "chrome-web-speech",
    translationEngine: "chrome-translator",
    chromeExecutable: "",
    workerPort: 0,
    maxPending: 2,
    maxAgeMs: 5000,
    maxCaptionChars: 0,
    replacements: {},
    logCaptions: false,
    ...(copy.captions ?? {}),
    obs: { host: "127.0.0.1", port: 4455, microphoneInputName: "", ...(copy.captions?.obs ?? {}) },
  };
  copy.commentSources = { ...(copy.commentSources ?? {}), twitch: { enabled: false, ...(copy.commentSources?.twitch ?? {}) } };
  // Issue #94: broadcaster identity + enabled EventSub features for the Twitch auth/EventSub
  // overview screen. Deliberately does NOT include a client id field — that is a build/deploy-time
  // constant (`TWITCH_CLIENT_ID`, Main-process only), never user-editable config; see
  // electron/main/services/twitch/twitch-composition.ts's own doc comment for why.
  copy.twitch = { broadcasterUserId: null, enabledFeatures: ["bits", "subscriptions", "redemptions"], ...(copy.twitch ?? {}) };
  copy.triggers = Object.fromEntries(Object.entries(copy.triggers ?? {}).map(([id, trigger]) => [id, { ...(trigger ?? {}), ...(trigger?.type === "hotkey" ? { global: Boolean(trigger.global) } : {}) }]));
  // Issue #91: `eventTriggers` (StreamEvent condition-based triggers) is a separate section from
  // the existing `triggers` above (keyword/hotkey/interval/random/manual) — additive, not a
  // replacement. Each entry only gets `enabled`/`priority`/`stopPropagation` defaults filled in;
  // `condition`/`eventTypes` are left as-authored (see src/triggers/event-trigger-schema.js's own
  // createEventTriggerConfig() for the same defaults applied when building a fresh one in code).
  copy.eventTriggers = Object.fromEntries(Object.entries(copy.eventTriggers ?? {}).map(([id, trigger]) => [id, { enabled: true, priority: 0, stopPropagation: false, ...(trigger ?? {}) }]));
  copy.personas = (copy.personas ?? []).map((persona) => ({ enabled: true, triggers: [], ...persona, voice: { enabled: true, engine: "webspeech", name: "default", rate: 1, pitch: 1, ...(persona.voice ?? {}) } }));
  return copy;
}
