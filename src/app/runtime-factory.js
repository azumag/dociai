import { RuntimeBundle, defineComponent } from "./runtime-bundle.js";
import { createConnector } from "../connectors.js";
import { collectApiKeys } from "../security.js";
import { PersonaRouter } from "../persona-router.js";
import { SpeechQueue } from "../speech-queue.js";
import { VoiceVoxClient } from "../voicevox.js";
import { BouyomiClient } from "../bouyomi.js";
import { ScreenContext } from "../screen-capture.js";
import { MicMonitor } from "../mic-monitor.js";
import { ContextBuilder } from "../context-builder.js";
import { NewsReader } from "../news-reader.js";
import { createNewsPipelineCoordinator } from "../news/news-pipeline-coordinator.js";
import { NewsScheduleRunner } from "../news/delivery/news-schedule-runner.js";
import { createNewsDeliveryStage } from "../news/stages/deliver-stage.js";
import { TopicReader } from "../topic-reader.js";
import { StreamTopicTracker } from "../stream-topic/stream-topic-tracker.js";
import { BufferedReader, GeneratedSpeechBuffer } from "../readers/generated-speech-buffer.js";
import { isCancellation } from "../runtime/request-registry.js";
import { TriggerEngine } from "../trigger-engine.js";
import { ResponseCoordinator } from "./response-coordinator.js";
import { AutomationCoordinator } from "./automation-coordinator.js";
import { SourceCoordinator } from "./source-coordinator.js";
import { WebResearcher } from "./web-researcher.js";
import { TwitchChatSource } from "../comment-sources.js";
import { CommentSpeechPipeline, COMMENT_READER_ID } from "../comment-speech-pipeline.js";
import { ElectronTwitchSource, subscribeStreamEventsThroughElectron } from "../platform/electron-services.js";
import { listCaptureSources, selectCaptureSource } from "../platform/capture-adapter.js";
import { ElectronIpcTransport } from "../obs/transports/electron-ipc-transport.js";
import { CooldownTracker } from "../triggers/cooldown-tracker.js";
import { GlobalActionBudget } from "../actions/global-action-budget.js";
import { ActionRateLimiter } from "../actions/action-rate-limiter.js";
import { ActionRunner } from "../actions/action-runner.js";
import { OverlayCueDispatcher, createObsOverlayTransport } from "../overlay/overlay-cue-dispatcher.js";
import { runProductionStreamEvent } from "../simulation/stream-event-simulator.js";

const nonNullEntries = (value) => Object.fromEntries(Object.entries(value ?? {}).filter(([, entry]) => entry != null));

export function resolveCommentReaderVoice(commentReader = {}, shared = {}) {
  const engine = commentReader.engine ?? "webspeech";
  const legacy = engine === "webspeech"
    ? { name: commentReader.name, rate: commentReader.rate, pitch: commentReader.pitch }
    : engine === "voicevox"
      ? { speaker: commentReader.speaker, speed: commentReader.rate, pitch: commentReader.pitch, intonation: commentReader.intonation, volume: commentReader.volume }
      : { voice: commentReader.voice, speed: commentReader.speed, tone: commentReader.tone, volume: commentReader.volume };
  const sharedVoice = engine === "voicevox"
    ? { speaker: shared.voicevox?.defaultSpeaker, maxChars: shared.voicevox?.maxChars }
    : engine === "bouyomi"
      ? { voice: shared.bouyomi?.voice, speed: shared.bouyomi?.speed, tone: shared.bouyomi?.tone, volume: shared.bouyomi?.volume }
      : {};
  return { enabled: commentReader.enabled, engine, ...nonNullEntries(sharedVoice), ...nonNullEntries(legacy), ...nonNullEntries(commentReader[engine]) };
}

// Generic, DOM-free engine: turns a NormalizedConfig + platform deps into an unstarted
// RuntimeBundle. `build` never calls start() on anything it creates — that is AppRuntime's
// job, in the order components were define()'d.
export class RuntimeFactory {
  constructor(build) {
    if (typeof build !== "function") throw new Error("RuntimeFactory requires a build function");
    this.build = build;
  }

  async createCandidate({ config, generation, deps = {} }) {
    if (!Number.isInteger(generation)) throw new Error("createCandidate requires an integer generation");
    const values = {};
    const seen = new Set();
    const components = [];
    const claim = (name) => {
      if (seen.has(name)) throw new Error(`Duplicate runtime component: ${name}`);
      seen.add(name);
    };
    const define = (name, createValue, lifecycle = () => ({})) => {
      claim(name);
      const ctx = { values, deps, config, generation };
      const value = createValue(ctx);
      values[name] = value;
      components.push(defineComponent({ name, ...lifecycle(value, ctx) }));
      return value;
    };
    const expose = (name, raw) => {
      claim(name);
      values[name] = raw;
      return raw;
    };
    await this.build({ config, generation, deps, define, expose });
    return new RuntimeBundle({ generation, components, values });
  }
}

export function personaColorFor(config, personaId) {
  const index = config?.personas?.findIndex((persona) => persona.id === personaId) ?? -1;
  if (index < 0) return "hsl(0 0% 70%)";
  const hue = (index * 67 + 145) % 360;
  return `hsl(${hue} 65% 62%)`;
}

// Renderer never touches Electron/Browser globals directly except through this adapter
// (issue #99: "Browser/Electron platform adapterをbootで注入"). `globalScope` is injectable
// so tests can swap adapters without a real Electron preload bridge or browser globals.
export function selectPlatformAdapter(globalScope = globalThis) {
  const hasTwitchService = () => typeof globalScope.dociai?.twitch?.start === "function";
  const hasCaptureService = () => typeof globalScope.dociai?.capture?.listSources === "function";
  const electron = Boolean(globalScope.dociai?.obs);
  return Object.freeze({
    kind: electron ? "electron" : "browser",
    createObsTransport: () => (electron ? new ElectronIpcTransport(globalScope.dociai.obs) : new BroadcastChannel("dociai-obs")),
    hasTwitchService,
    createTwitchSource: (config, opts) => (hasTwitchService() ? new ElectronTwitchSource(config, opts) : new TwitchChatSource(config, opts)),
    // Screen capture source selection (issue #117): Electron-only, since Browser relies on
    // getDisplayMedia's native picker. Backed by src/platform/capture-adapter.js, the same
    // globalThis.dociai.capture boundary the screenContext component's getDisplayMedia() call
    // is transparently intercepted by on the Main side (session.setDisplayMediaRequestHandler).
    hasCaptureService,
    listCaptureSources,
    selectCaptureSource,
    // Issue #177: Electron-only detection, injectable via `globalScope` for tests — same shape as
    // `hasTwitchService`/`hasCaptureService` above (not the non-injectable
    // hasElectronStreamEventsService() this mirrors, which reads real globalThis directly and is
    // only used below, in subscribeStreamEvents' actual behavior, exactly like ElectronTwitchSource
    // itself already does for its own internal globalThis.dociai use). Browser mode has no
    // Main-process StreamEventBus to subscribe to at all, so eventTriggerRunner's start() below
    // simply never subscribes when this is false.
    hasStreamEventsService: () => typeof globalScope.dociai?.streamEvents?.list === "function",
    subscribeStreamEvents: (listener) => subscribeStreamEventsThroughElectron(listener),
    // Issue #200: overlay asset playback (Electron-only — Browser mode has no asset registry at
    // all, and cues referencing assets simply resolve to asset-missing there). These follow the
    // same globalThis.dociai boundary every other service above already uses.
    hasOverlayAssetService: () => typeof globalScope.dociai?.overlayAssets?.getPlaybackHandle === "function",
    inspectOverlayAsset: async (assetId) => {
      const result = await globalScope.dociai?.overlayAssets?.inspect?.({ assetId });
      return result?.ok ? result.value?.asset ?? null : null;
    },
    getOverlayAssetPlaybackHandle: async (assetId) => {
      const result = await globalScope.dociai?.overlayAssets?.getPlaybackHandle?.({ assetId });
      return result?.ok ? result.value ?? null : null;
    },
  });
}

// Issue #177: `config.eventTriggers` (#91's map-by-id shape) -> the `EventTriggerConfig[]` array
// matchEvent()/planActions() expect (mirrors src/twitch-ui/views/simulation.js's own
// `triggersFromConfig()` — same read of the same config section, just for the production path
// instead of the operator-facing Simulation tab). A trigger-level `rule.rateLimit` (authored via
// src/twitch-ui/rules/rule-editor.js's own "rate limit" section, #95) is merged onto each of that
// trigger's actions as a DEFAULT `action.rateLimit` (an action's own explicit `rateLimit` always
// wins) — this is what makes ActionRunner's EXISTING, already-tested per-action rate-limiter
// re-check (action-runner.js's own `if (this.rateLimiter && plan.action?.rateLimit)`) actually
// engage for a rule authored with a trigger-level rate limit, with ZERO new rate-limiting logic:
// see this module's own eventTriggerRunner build-site comment for why "aggregate"/"template-only"
// overflow policies are NOT separately resolved here (action-runner.js doesn't resolve them either
// today — both this file and #93's own ActionRunner uniformly skip/drop on ANY overflow decision).
function triggersFromEventConfig(config) {
  return Object.entries(config.eventTriggers ?? {}).map(([id, rule]) => {
    const actions = Array.isArray(rule.actions)
      ? rule.actions.map((action) => (rule.rateLimit && action?.rateLimit === undefined ? { ...action, rateLimit: rule.rateLimit } : action))
      : rule.actions;
    return { ...rule, id, actions };
  });
}

// Issue #177: THE production wiring gap this issue closes — until now, matchEvent()/ActionRunner
// were only ever exercised by #96's operator-facing Simulation tab (src/twitch-ui/views/
// simulation.js's own header comment says so explicitly: "no Main-process/Renderer-wide
// ActionRunner... is wired into this app's boot sequence yet anywhere"). This function builds the
// FIRST real one, with the SAME connector/speechQueue/OBS-broadcast dependencies
// src/app/response-coordinator.js's existing comment-trigger pipeline already uses (see this
// function's call site in buildDociaiRuntime below) — never a second, parallel set of mocked deps.
//
// ARCHITECTURE DECISION (Renderer, not Main) — see this issue's own PR body for the full
// investigation: the Main process (electron/main/index.ts) owns the StreamEventBus and the EventSub
// connection, but has NO access to AIConnector/SpeechQueue/OBS broadcast at all — those are pure
// `src/*.js` objects this Renderer's own runtime-factory.js (issue #99's composition root)
// constructs fresh on every config reload, mirrored to nothing in Main. Running matchEvent/
// ActionRunner in Main would require either (a) re-implementing/duplicating AIConnector+SpeechQueue
// construction a second time in Main (a real, parallel, drift-prone copy of what this file already
// builds), or (b) proxying every AI/speech/OBS call back over IPC into the Renderer anyway — which
// is exactly what subscribing to the ALREADY-EXPOSED `dociai.streamEvents`/`dociai.events` IPC
// surface from HERE accomplishes directly, with no new IPC surface needed at all (electron/main/
// index.ts already forwards every StreamEventBus publish to the Renderer over the existing
// "stream-event" app:event channel, per #89/#96's own wiring — see electron/main/index.ts's
// `streamEventBus.subscribe(...)` calls). So: Main owns EventSub -> normalize -> bus.publish() (the
// eventsub-to-streamevent-bridge.ts piece), and THIS Renderer owns bus-push -> matcher -> cooldown/
// budget -> ActionRunner, mirroring src/twitch-ui/history/history-store.js's own "how does the
// Renderer receive StreamEvent bus pushes over IPC" prior art one level up, from display into
// triggering.
function buildEventTriggerRunner({ config, deps, generation, isCurrent, personaRouter, connectors, speechQueue }) {
  const triggers = triggersFromEventConfig(config);
  const cooldownTracker = new CooldownTracker();
  const rateLimiter = new ActionRateLimiter();
  const globalActionBudget = new GlobalActionBudget();
  // Issue #200: the overlay cue runtime shares this generation's lifetime exactly — same
  // generation number, same broadcast path the legacy obs notifications already use (adapted onto
  // the versioned protocol shape inside createObsOverlayTransport), torn down in dispose() below
  // so a config reload stops every active cue and drops the queue as stale-generation. The asset
  // adapter resolves through the Main-process asset service over the existing IPC surface (never
  // a reimplemented registry); in Browser mode it stays null and cues skip asset-missing.
  const overlayAssetResolver = deps.platform.hasOverlayAssetService?.()
    ? async (assetId, kind) => {
        const playback = await deps.platform.getOverlayAssetPlaybackHandle(assetId);
        if (!playback?.handle) return null;
        const asset = await deps.platform.inspectOverlayAsset(assetId).catch(() => null);
        return {
          assetHandle: playback.handle,
          mimeType: playback.mimeType ?? asset?.mimeType ?? (kind === "visual" ? "image/unknown" : "audio/unknown"),
          width: asset?.image?.width,
          height: asset?.image?.height,
          durationMs: asset?.audio?.durationMs,
        };
      }
    : null;
  const overlayDispatcher = new OverlayCueDispatcher({
    transport: createObsOverlayTransport({ broadcast: (type, payload) => deps.broadcast(type, payload) }),
    resolveAsset: overlayAssetResolver,
    generation,
    clock: () => Date.now(),
    log: deps.log,
  });
  const actionRunner = new ActionRunner({
    runtime: deps.runtimeController,
    globalActionBudget,
    rateLimiter,
    resolvePersona: (id) => personaRouter.get(id),
    getConnector: (id) => connectors.get(id),
    speechQueue,
    obs: { publish: (type, payload) => deps.broadcast(type, payload) },
    overlayDispatcher,
    dispatch: (event) => deps.onEventTriggerAction?.(event),
    clock: () => Date.now(),
    commonRules: config.context?.commonRules,
  });

  const state = { unsubscribe: null, lastError: null, lastEventAt: null };

  async function handle(published) {
    if (!isCurrent()) return; // stale generation — belt-and-suspenders; dispose() already
    // unsubscribes this component's own listener before a new generation's ever starts (see
    // AppRuntime#applyConfig's teardown-before-start ordering), so this mainly guards an event
    // already in flight on the event loop at the exact moment a reload lands.
    // Only ever act on production-context events, even though the current Main-process bridge
    // (eventsub-to-streamevent-bridge.ts) is the bus's only publisher today and always tags its
    // publishes "production" — this defends against a future simulation-origin publish reaching
    // the SAME Main-process bus (#96's simulation UI stays fully client-side/Renderer-only today,
    // but nothing enforces that staying true) ever triggering a REAL AI/speech/OBS action.
    if (published?.context && published.context !== "production") return;
    try {
      const result = await runProductionStreamEvent({
        event: published.event,
        triggers,
        actionRunner,
        cooldownTracker,
        cooldownConfigByTrigger: (triggerId) => triggers.find((entry) => entry.id === triggerId)?.cooldown ?? null,
        generation,
      });
      if (!isCurrent()) return; // reload landed WHILE this event was being processed
      state.lastEventAt = Date.now();
      state.lastError = null;
      deps.onEventTriggerResult?.(published, result);
    } catch (error) {
      state.lastError = error;
      deps.log(`event trigger実行に失敗: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  return {
    actionRunner,
    cooldownTracker,
    rateLimiter,
    globalActionBudget,
    overlayDispatcher,
    start() {
      if (!deps.platform.hasStreamEventsService?.()) return; // Browser mode / no IPC bridge
      state.unsubscribe = deps.platform.subscribeStreamEvents((published) => { void handle(published); });
    },
    dispose() {
      state.unsubscribe?.();
      state.unsubscribe = null;
      cooldownTracker.clear();
      overlayDispatcher.dispose();
    },
    status() {
      return { triggerCount: triggers.length, subscribed: Boolean(state.unsubscribe), lastEventAt: state.lastEventAt, lastError: state.lastError ? (state.lastError instanceof Error ? state.lastError.message : String(state.lastError)) : null };
    },
  };
}

function buildConnectors(config, deps) {
  const connectors = new Map();
  for (const [id, cfg] of Object.entries(config.connectors ?? {})) {
    try { connectors.set(id, createConnector(id, cfg, { log: deps.log })); }
    catch (error) { deps.log(`コネクタ "${id}" の初期化に失敗: ${error.message}`, "error"); }
  }
  return connectors;
}

// The concrete dociai component graph: same wiring app.js used to perform imperatively in
// applyLoaded()/teardown(), now split into create (this function) vs. start/stop/dispose
// (the lifecycle objects handed to `define`). Nothing here touches document/window/network
// directly — all of that comes in through `deps`, supplied by boot.js.
export async function buildDociaiRuntime({ config, generation, deps, define, expose }) {
  deps.onSecrets(collectApiKeys(config));
  deps.commentStore.setLimit(config.context.commentHistoryLimit);
  const isCurrent = () => deps.runtimeController.isCurrent(generation);

  const connectors = define("connectors", () => buildConnectors(config, deps));

  const personaRouter = define(
    "personaRouter",
    () => new PersonaRouter(config.personas, config.router),
    (instance) => ({ start: () => instance.onChange(() => { if (isCurrent()) deps.onPersonaChange(); }), dispose: () => instance.dispose() }),
  );

  const speechQueue = define(
    "speechQueue",
    () => new SpeechQueue({
      onUpdate: (items, queue) => deps.onSpeechUpdate(items, queue, generation),
      log: deps.log,
      voicevox: config.voicevox?.enabled
        ? new VoiceVoxClient({ baseUrl: config.voicevox.baseUrl, timeoutMs: config.voicevox.timeoutMs, retries: config.voicevox.retries, log: deps.log })
        : null,
      bouyomi: config.bouyomi?.enabled
        ? new BouyomiClient({ baseUrl: config.bouyomi.baseUrl, timeoutMs: config.bouyomi.timeoutMs, defaults: config.bouyomi })
        : null,
      policy: config.speechQueue,
      strictOrdering: config.speechQueue?.strictOrdering,
      bouyomiCharsPerSecond: config.bouyomi?.charsPerSecond,
      commentReaderIntervalMs: Math.max(0, Number(config.commentReader?.intervalSeconds) || 0) * 1000,
      isCommentReaderItem: (item) => item.personaId === COMMENT_READER_ID,
      resolveVoice: (personaId, currentVoice) => personaId === COMMENT_READER_ID ? resolveCommentReaderVoice(config.commentReader, config) : config.personas?.find((persona) => persona.id === personaId)?.voice ?? currentVoice,
      resolveFallbackVoice: (personaId, currentVoice, backendId) => personaId === COMMENT_READER_ID && backendId === "webspeech"
        ? resolveCommentReaderVoice({ ...config.commentReader, engine: "webspeech" }, config)
        : currentVoice,
      onHealth: ({ backend, status, error }) => deps.log(`音声backend[${backend}] ${status}${error ? `: ${error}` : ""}`, status === "error" ? "warn" : "info"),
    }),
    (instance) => ({
      start: () => {
        if (config.bouyomi?.enabled) deps.log(`棒読みちゃん連携を有効化: ${config.bouyomi.baseUrl}`);
        if (config.voicevox?.enabled) {
          void instance.voicevox
            ?.speakers()
            .then((list) => { if (isCurrent()) deps.log(`VOICEVOX 接続OK: 話者${list.length}件 / ${config.voicevox.baseUrl}`); })
            .catch((error) => { if (isCurrent()) deps.log(`VOICEVOX 接続確認に失敗: ${error.message}`, "warn"); });
        }
      },
      dispose: () => instance.teardown(),
    }),
  );

  const screenContext = config.context?.screenCapture?.enabled
    ? define(
        "screenContext",
        () => new ScreenContext({ config, getConnector: (id) => connectors.get(id), log: deps.log }),
        (instance) => ({ start: () => instance.onChange(() => { if (isCurrent()) deps.onScreenChange(); }), stop: () => instance.stop() }),
      )
    : expose("screenContext", null);

  const micMonitor = config.micMonitor?.enabled
    ? define(
        "micMonitor",
        () => new MicMonitor({ config, log: deps.log }),
        (instance) => ({
          start: () => instance.onChange(() => {
            if (!isCurrent()) return;
            deps.onMicChange();
            const bargeInEnabled = deps.isMicBargeInEnabled?.() ?? true;
            if (bargeInEnabled && instance.speaking) speechQueue.hold("mic"); else speechQueue.release("mic");
          }),
          stop: () => instance.stop(),
        }),
      )
    : expose("micMonitor", null);

  const webResearcher = define("webResearcher", () => new WebResearcher({ config, getConnector: (id) => connectors.get(id) }));
  const contextBuilder = define("contextBuilder", () => new ContextBuilder({ commentStore: deps.commentStore, screenContext, config }));

  // issue #293: 雑談「只今のトピック」tracker。入力は (a) addComment (視聴者/手動コメント)
  // と (b) responseCoordinator の reply publish (コメント応答のAI返答) の2経路だけから
  // 集める — ニュース/お題読み上げのreplyはresponseCoordinatorを通らずboot.js側で直接
  // broadcastされるため、ここへは混ざらない (仕様 §1 の除外要件)。生成は読み上げキューに
  // 載せない独立系統で、publishはOBS overlay用cueとしてbroadcastへ流す。
  const streamTopicTracker = define(
    "streamTopicTracker",
    () => new StreamTopicTracker({
      config,
      getConnector: (id) => connectors.get(id),
      personaRouter,
      runtime: deps.runtimeController,
      getGeneration: () => generation,
      publish: (payload) => { if (isCurrent()) deps.broadcast("topic", payload); },
      isRuntimeEnabled: () => deps.isStreamTopicRuntimeEnabled?.() ?? true,
      log: deps.log,
    }),
    (instance) => ({
      start: () => { if (config.streamTopic?.enabled) instance.start(); },
      dispose: () => instance.dispose(),
    }),
  );

  const responseCoordinator = define(
    "responseCoordinator",
    () => new ResponseCoordinator({
      runtime: deps.runtimeController,
      getGeneration: () => generation,
      getConnector: (id) => connectors.get(id),
      personaRouter,
      contextBuilder,
      webResearcher,
      speechQueue,
      publish: (type, payload) => {
        if (type === "reply") streamTopicTracker.observeInput({ kind: "reply", personaName: payload.personaName, text: payload.text, time: payload.time });
        deps.broadcast(type, { ...payload, color: payload.personaId ? personaColorFor(config, payload.personaId) : payload.color });
      },
      dispatch: deps.dispatch,
      onError: (error, persona) => deps.onResponseError(error, persona),
    }),
    (instance) => ({ dispose: () => instance.dispose() }),
  );

  // Issue #177: production wiring for the EventSub -> StreamEvent -> Trigger -> ActionRunner
  // pipeline — see buildEventTriggerRunner's own doc comment (above) for the Renderer-vs-Main
  // architecture decision and the trigger-level rateLimit merge. Defined unconditionally (like
  // triggerEngine below, not gated behind a config flag the way screenContext/micMonitor are) —
  // subscribing costs nothing extra when `config.eventTriggers` is empty (matchEvent() against zero
  // triggers is just "no matches", never an error), and IntegrationHealth (src/app/boot.js) needs a
  // component to query regardless of whether any rule is currently configured.
  define(
    "eventTriggerRunner",
    () => buildEventTriggerRunner({ config, deps, generation, isCurrent, personaRouter, connectors, speechQueue }),
    (instance) => ({ start: () => instance.start(), dispose: () => instance.dispose() }),
  );

  const automationCoordinator = define(
    "automationCoordinator",
    () => new AutomationCoordinator({
      runtime: deps.runtimeController,
      getGeneration: () => generation,
      onError: (kind, error) => deps.onAutomationError(kind, error),
      onStart: (kind) => deps.onAutomationStart?.(kind),
      onComplete: (kind) => deps.onAutomationComplete(kind),
    }),
    (instance) => ({ dispose: () => instance.dispose() }),
  );

  // Issue #187: `newsPipeline` is the composition root's own handle on NewsPipelineCoordinator,
  // defined as a first-class runtime component so later child issues (#188-#194) can swap
  // individual stages here without ever touching NewsReader itself. NewsReader (below) still
  // owns the public reader API (status/retryNow/skip/restore/run) and simply delegates run()
  // to this pipeline instance.
  //
  // Issue #189: `deps.newsHistoryStore`, when supplied, is a MemoryNewsHistoryStore constructed
  // ONCE at boot.js module scope (same pattern as `deps.commentStore`) so persistent
  // dedupe/spam/diversity history survives config reload — a fresh generation's runtime
  // component graph must not reset "have we already delivered this article" memory. Falls back
  // to createNewsPipelineCoordinator's own bounded default when a caller (tests) doesn't supply one.
  // These plain states live on the long-lived runtime deps object, so prepared speech survives
  // the configuration reload boundary just like the existing runtime-scoped news history does.
  const generatedBufferStates = deps.generatedBufferStates ??= new Map();
  const newsBuffer = new GeneratedSpeechBuffer({ speechQueue, state: generatedBufferStates.get("news") ?? { items: [] }, log: deps.log });
  const topicBuffer = new GeneratedSpeechBuffer({ speechQueue, state: generatedBufferStates.get("topics") ?? { items: [] }, log: deps.log });
  generatedBufferStates.set("news", newsBuffer.state);
  generatedBufferStates.set("topics", topicBuffer.state);

  // Shared by every reader below (automatic AND buffered) so onDelivered/deliveryPayload always
  // resolve through THIS generation's isCurrent()/deps.onNewsRead — never one captured by an
  // earlier generation. That matters specifically for newsBuffer/topicBuffer.onDelivered
  // (bound below, after newsReader/topicReader exist): their state.items persists across a
  // config reload, but a reload also discards the old generation's `isCurrent` closure, so
  // rebinding here is what lets a surviving buffered item still broadcast onRead correctly
  // instead of silently no-oping through a permanently-false stale isCurrent().
  const onNewsRead = ({ persona, item, text, debugText, titleSpoken, attribution }) => { if (isCurrent()) deps.onNewsRead({ persona, item, text, debugText, titleSpoken, attribution }); };
  const onTopicRead = ({ persona, item, text, debugText }) => { if (isCurrent()) deps.onTopicRead({ persona, item, text, debugText }); };

  // Automatic delivery (TriggerEngine / NewsScheduleRunner, below) always runs through
  // `newsPipeline`/`newsReader`/`topicReader`, which speak directly to the real `speechQueue`:
  // config's news.maxItems/topics.maxItems, the deliver stage's real-queue congestion/duplicate
  // checks (src/news/stages/deliver-stage.js), and drop retries all keep working exactly as
  // before this feature existed. The 生成して貯める/再生 buttons below get their own
  // `newsBufferedReader`/`topicBufferedReader`, wired to `newsBuffer`/`topicBuffer` instead —
  // they share the SAME store/historyStore (single source of read/dedupe truth) but never touch
  // the automatic path's maxItems or speechQueue.
  //
  // Issue #193: news.delivery配線 — 完全にoptionalなfield (未指定ならblockOnUnattributable
  // RequiredSourceの既定trueだけが効き、deferWhenQueueAbove/priorityは既存のlegacy adapter
  // deliver()相当の挙動 (未指定) のままになる)。stages.deliverをこのcreateNewsDeliveryStage
  // へ差し替えることで、attribution requiredなsourceの出典表示漏れが実際にdelivery blockingへ
  // 反映される — createNewsDeliveryStage自体は#249で実装済みだったが、ここへ配線するまでは
  // どのnews runにも一切使われていなかった (PR #249レビュー指摘)。newsBufferPipeline (下記の
  // 生成して貯めるpath) にも同じ理由で同じstage/configを渡す — buffer側だけ出典blockingが
  // 効かない非対称は同じ穴の再発になる。
  const newsDelivery = config.news?.delivery ?? {};
  // A distinct createNewsDeliveryStage() instance per target queue: the stage closes over
  // whichever `speechQueue` it's given both for its congestion/duplicate check (`.items`) and
  // the actual enqueue, so newsBufferPipeline (below) must get one bound to `newsBuffer`, not
  // the real speechQueue, or buffered items would skip the buffer and enqueue directly.
  // GeneratedSpeechBuffer has no `.items`/`.paused` (buffer capacity is 1, not a queue to inspect)
  // but does implement `.enqueue()`, so the congestion/duplicate check is inert there while the
  // attribution block check above it — the actual point of this wiring — still applies identically.
  const createNewsDeliverStageFor = (queue) => createNewsDeliveryStage({
    speechQueue: queue,
    // sourceLabel defaults to "newstalk" inside createNewsDeliveryStage, but the legacy adapter
    // (and every speech item persisted before this wiring existed) used "news" — keep that label
    // so speech-scheduler.js's same-source pending-count bucketing (keyed by this string) doesn't
    // silently split a runtime-restored pre-upgrade "news" item from newly-enqueued items into two
    // separate buckets, and so it stays consistent with news-delivery-contract.js's own
    // metadata.source: "news" (PR #249 review).
    sourceLabel: "news",
    deferWhenQueueAbove: newsDelivery.deferWhenQueueAbove ?? null,
    priority: newsDelivery.priority,
    blockOnUnattributableRequiredSource: newsDelivery.blockOnUnattributableRequiredSource ?? true,
    log: deps.log,
  });
  const newsPipeline = define("newsPipeline", () => createNewsPipelineCoordinator({
    getConfig: () => config,
    getConnector: (id) => connectors.get(id),
    personaRouter,
    contextBuilder,
    speechQueue,
    log: deps.log,
    onRead: onNewsRead,
    ...(deps.newsHistoryStore ? { historyStore: deps.newsHistoryStore } : {}),
    stages: { deliver: createNewsDeliverStageFor(speechQueue) },
  }));

  const newsReader = define("newsReader", () => new NewsReader({
    config,
    getConnector: (id) => connectors.get(id),
    personaRouter,
    contextBuilder,
    speechQueue,
    log: deps.log,
    onRead: onNewsRead,
    isRuntimeEnabled: deps.isNewsRuntimeEnabled,
    pipeline: newsPipeline,
  }));

  const newsBufferPipeline = define("newsBufferPipeline", () => createNewsPipelineCoordinator({
    getConfig: () => config,
    getConnector: (id) => connectors.get(id),
    personaRouter,
    contextBuilder,
    speechQueue: newsBuffer,
    log: deps.log,
    onRead: onNewsRead,
    store: newsPipeline.store,
    historyStore: newsPipeline.historyStore,
    stages: { deliver: createNewsDeliverStageFor(newsBuffer) },
  }));

  const newsBufferedReader = define("newsBufferedReader", () => new BufferedReader({
    reader: new NewsReader({
      config,
      getConnector: (id) => connectors.get(id),
      personaRouter,
      contextBuilder,
      speechQueue: newsBuffer,
      log: deps.log,
      onRead: onNewsRead,
      isRuntimeEnabled: deps.isNewsRuntimeEnabled,
      pipeline: newsBufferPipeline,
    }),
    buffer: newsBuffer,
    log: deps.log,
  }));

  const topicReader = define("topicReader", () => new TopicReader({
    config,
    getConnector: (id) => connectors.get(id),
    personaRouter,
    contextBuilder,
    speechQueue,
    webResearcher,
    log: deps.log,
    onRead: onTopicRead,
    isRuntimeEnabled: deps.isTopicsRuntimeEnabled,
    // issue #278: タイトル単位dedupe履歴。newsと同じくboot.jsの単一インスタンスを渡し、
    // config reload をまたいで重複排除記憶を維持する。
    ...(deps.topicHistoryStore ? { historyStore: deps.topicHistoryStore } : {}),
  }));

  const topicBufferedReader = define("topicBufferedReader", () => new BufferedReader({
    reader: new TopicReader({
      config,
      getConnector: (id) => connectors.get(id),
      personaRouter,
      contextBuilder,
      speechQueue: topicBuffer,
      webResearcher,
      log: deps.log,
      onRead: onTopicRead,
      isRuntimeEnabled: deps.isTopicsRuntimeEnabled,
      store: topicReader.store,
      historyStore: topicReader.historyStore,
    }),
    buffer: topicBuffer,
    log: deps.log,
  }));

  // Rebind AFTER newsReader/topicReader exist (see the shared-onRead comment above): a buffered
  // item's deliveryPayload is plain data, never a closure, so this is what actually supplies
  // this generation's isCurrent()/onRead when a pre-existing buffered item is eventually played
  // — and, for topics, runs Todoist completion through the CURRENT generation's topicReader
  // instance rather than a stale one. completeTodoistTask self-logs every failure except a
  // cancellation, which it rethrows (src/topic-reader.js) — catch that here instead of an
  // unhandled rejection; play() isn't inside any single request's context to resetUnread through.
  newsBuffer.onDelivered = (payload) => onNewsRead(payload);
  topicBuffer.onDelivered = (payload) => {
    onTopicRead(payload);
    topicReader.completeTodoistTask(payload.item, {}).catch((error) => {
      if (!isCancellation(error)) deps.log(`Todoistタスクの完了処理に失敗しました [${payload.item.title}]: ${error.message}`, "warn");
    });
  };

  const handleTrigger = expose("handleTrigger", (triggerId, options = {}) => {
    const newsMatches = newsReader.enabled && config.news.trigger === triggerId;
    const topicsMatches = topicReader.enabled && config.topics.trigger === triggerId;
    let runNews = newsMatches;
    let runTopics = topicsMatches;
    // news.trigger と topics.trigger が同じtriggerIdを共有する設定 ("ニュースと話題どちらかを
    // ランダムに読む"ユースケース) では、既定 (automation.sharedTriggerMode未設定/"both") は
    // 両方とも起動する従来通りの挙動を維持する。"random-one"のときだけ、実際に両方が起動できる
    // 状態 (newsMatches && topicsMatches、つまりconfig有効かつ操作卓トグルもONの両方) にある
    // 場合に限って抽選で片方に絞る — 片方しか起動できない状況で絞ると「無効な方に抽選が当たって
    // 何も起きない」事故になるため、絞る対象は「両方起動可能」なときだけに限定する。
    if (newsMatches && topicsMatches && config.automation?.sharedTriggerMode === "random-one") {
      const random = deps.random ?? Math.random;
      if (random() < 0.5) runTopics = false;
      else runNews = false;
    }
    if (runNews) automationCoordinator.run("news", newsReader);
    if (runTopics) automationCoordinator.run("topics", topicReader);
    if (newsMatches || topicsMatches) return [];
    return responseCoordinator.handleTrigger(triggerId, options);
  });

  const triggerEngine = define(
    "triggerEngine",
    () => new TriggerEngine(config.triggers, { onFire: (...args) => { if (isCurrent()) handleTrigger(...args); }, log: deps.log }),
    (instance) => ({ start: () => instance.start(), stop: () => instance.stop() }),
  );

  // Issue #193: config.news.scheduleの時刻slot起動。TriggerEngineのinterval/hotkeyとは別の
  // 独立したcomponent — config.news.scheduleが無い/enabled: falseの既存設定では#tick()が
  // 即returnするだけなので、既存挙動への影響は無い (opt-inのみ)。
  define(
    "newsScheduleRunner",
    () => new NewsScheduleRunner({ getConfig: () => config, automationCoordinator, getReader: () => newsReader, isCurrent, log: deps.log, ...(deps.newsScheduleState ? { state: deps.newsScheduleState } : {}) }),
    (instance) => ({ start: () => instance.start(), stop: () => instance.stop() }),
  );

  // Issue #257 Phase 1 (#260): 翻訳を挟める非同期・順序保証パイプラインへ置き換え。
  // translationAdapterは既定でPhase 2 (#261)実装までのUNAVAILABLE_TRANSLATION_ADAPTERが使われる。
  const commentSpeechPipeline = define(
    "commentSpeechPipeline",
    () => new CommentSpeechPipeline({
      config,
      speechQueue,
      resolveVoice: () => resolveCommentReaderVoice(config.commentReader, config),
      isCurrent,
      translationAdapter: deps.translationAdapter,
      log: deps.log,
      onTranslated: (comment, translatedText) => deps.commentStore.setTranslation(comment.id, translatedText),
    }),
    (instance) => ({ dispose: () => instance.dispose() }),
  );

  const addComment = expose("addComment", (raw) => {
    const comment = deps.commentStore.add(raw);
    streamTopicTracker.observeInput({ kind: "comment", author: comment.author, text: comment.text, source: comment.source, emotes: comment.emotes ?? null, time: Date.now() });
    deps.broadcast("comment", { author: comment.author, text: comment.text, time: Date.now() });
    commentSpeechPipeline.submit(comment);
    triggerEngine.handleComment(comment);
    return comment;
  });

  define(
    "sourceCoordinator",
    () => new SourceCoordinator({
      isCurrent,
      onComment: (raw) => addComment(raw),
      onStatus: (id, status) => deps.onSourceStatus(id, status),
      onError: (error) => deps.onSourceError(error),
    }),
    (instance) => ({
      start: () => {
        const twitch = config.commentSources?.twitch;
        const sourceFactories = [() => deps.manualSource];
        if (twitch?.enabled) sourceFactories.push(({ onStatus }) => deps.platform.createTwitchSource(twitch, { onStatus, log: deps.log }));
        return instance.replace(sourceFactories);
      },
      dispose: () => instance.dispose(),
    }),
  );
}

export function createDociaiRuntimeFactory() {
  return new RuntimeFactory(buildDociaiRuntime);
}
