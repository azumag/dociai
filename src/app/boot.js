// 操作卓の composition root (issue #99)。DOM/networkに触れるのはこのファイルと ui/* のみで、
// ランタイムの起動・切替・停止はすべて AppRuntime のtransactionを通す。

import { loadFromServer, loadFromFile, saveToServer, validateConfig } from "../config-loader.js";
import { CommentStore } from "../comment-store.js";
import { MemoryNewsHistoryStore } from "../news/selection/memory-news-history-store.js";
import { shouldSkipConfigApply } from "./config-apply-decision.js";
import { ManualCommentSource } from "../comment-sources.js";
import { scrubSecrets, checkSecretStorage } from "../security.js";
import { SettingsUI } from "../settings-ui.js";
import { BrowserRuntimeController } from "../runtime/runtime-controller.js";
import { processConfig } from "../config/config-pipeline.js";
import { createAppState } from "./app-state.js";
import { AppStore } from "./app-store.js";
import { bindConsoleUI } from "../ui/bindings.js";
import { ElementRegistry } from "../ui/element-registry.js";
import { ConsoleView } from "../ui/console-view.js";
import { ObsBridge } from "../obs/obs-bridge.js";
import { IntegrationPanel } from "../ui/integrations/integration-panel.js";
import { DiagnosticExportDialog } from "../ui/integrations/diagnostic-export-dialog.js";
import { TwitchOverviewApp } from "../twitch-ui/views/overview.js";
import { ModelManagerApp } from "../model-manager/model-manager-app.js";
import { deriveSimulationStatus } from "../twitch-ui/history/history-store.js";
import { AppRuntime } from "./app-runtime.js";
import { createDociaiRuntimeFactory, selectPlatformAdapter, personaColorFor } from "./runtime-factory.js";
import { createAppActions } from "./app-actions.js";
import { hasElectronNewsHistoryService } from "../platform/electron-services.js";
import { hasElectronUpdateService, checkForUpdateThroughElectron, downloadUpdateThroughElectron, quitAndInstallUpdateThroughElectron, subscribeUpdateStatusThroughElectron, hasElectronConfigService, getConfigThroughElectron, saveConfigThroughElectron, setSecretThroughElectron, secretStatusThroughElectron, hasElectronTranslationService, translationModelStatusThroughElectron, subscribeTranslationModelProgressThroughElectron, warmUpTranslationThroughElectron } from "../platform/electron-services.js";
import { hasElectronCaptionService, captionStatusThroughElectron, openCaptionWorkerThroughElectron, startCaptionsThroughElectron, stopCaptionsThroughElectron, testCaptionThroughElectron, subscribeCaptionStatusThroughElectron } from "../platform/electron-services.js";
import { CaptionPanel } from "../ui/caption-panel.js";
import { createElectronTranslationAdapter } from "../comment-translation-adapter.js";
import { splitConnectorSecrets } from "../config/config-secrets-split.js";
import { personaTriggerIdsForDisplay } from "../ui/persona-trigger-display.js";
import { loadReaderToggles, saveReaderToggles } from "../ui/reader-toggle-preferences.js";
import { PersistentNewsHistoryStore } from "../news/selection/persistent-news-history-store.js";
import { createElectronNewsHistoryPersistence } from "../news/selection/electron-news-history-persistence.js";

const $ = (sel) => document.querySelector(sel);

const platform = selectPlatformAdapter();
const commentStore = new CommentStore({ limit: 80 });
// issue #189: constructed once (like commentStore above) so news dedupe/spam/diversity history
// survives config reload — buildDociaiRuntime() rebuilds the whole component graph per
// generation, but this must not reset "already delivered" memory each time.
// issue #245: 起動をまたいだ重複排除履歴の永続化。Electronではmainの `<userData>/news-history.json`
// repository へ保存する。Browser版はissue仕様どおり memory adapter を維持する
// (localStorageへの自動保存は容量・個人情報・複数タブ競合の設計が別途必要なため対象外)。
// Electronのsnapshotは非同期IPCのためここではまだ空 — boot()内でpreloadしてからrestoreする。
const useElectronNewsHistory = hasElectronNewsHistoryService();
const newsHistoryPersistence = useElectronNewsHistory ? createElectronNewsHistoryPersistence({ kind: "news" }) : null;
const newsHistoryStore = newsHistoryPersistence ? new PersistentNewsHistoryStore({ persistence: newsHistoryPersistence }) : new MemoryNewsHistoryStore();
// issue #278: topics (Todoist等のお題) のタイトル単位重複排除履歴。newsとは別インスタンスに
// し、ニュースのsource diversity集計やタイトル履歴と混ざらないようにする。newsHistoryStore
// と同じくconfig reloadをまたいで生存させるためmodule scopeで1回だけ生成する。
const topicHistoryPersistence = useElectronNewsHistory ? createElectronNewsHistoryPersistence({ kind: "topics" }) : null;
const topicHistoryStore = topicHistoryPersistence ? new PersistentNewsHistoryStore({ persistence: topicHistoryPersistence }) : new MemoryNewsHistoryStore();
// issue #246: NewsScheduleRunnerの発火state。runtime再構築で空へ戻るとtolerance window内の
// 時刻slotが設定画面の開閉だけで再発火しニュースrunがやり直されるため、newsHistoryStoreと
// 同じくmodule scopeで1回だけ生成しruntime generationをまたいで共有する。
const newsScheduleState = { firedAt: new Map(), runTimestamps: [], lastFiredAt: null };
const manualSource = new ManualCommentSource();
const runtimeController = new BrowserRuntimeController();

// newsRuntimeEnabled/topicsRuntimeEnabled (自動読み上げトグル) は前回起動時に選んだON/OFFを
// 引き継ぐ。config.local.jsonではなくlocalStorage側に保存する理由はsrc/ui/reader-toggle-
// preferences.js冒頭のコメント参照。保存が無ければcreateAppStateの既定値(true)のまま。
const appStore = new AppStore(createAppState({ commentStore, manualSource, ...loadReaderToggles() }));
const state = appStore.createLegacyAdapter();
appStore.subscribe((snapshot, action) => {
  if (action.type === "set" && (action.key === "newsRuntimeEnabled" || action.key === "topicsRuntimeEnabled" || action.key === "streamTopicRuntimeEnabled")) {
    saveReaderToggles({ newsRuntimeEnabled: snapshot.newsRuntimeEnabled, topicsRuntimeEnabled: snapshot.topicsRuntimeEnabled, streamTopicRuntimeEnabled: snapshot.streamTopicRuntimeEnabled });
  }
});
const consoleView = new ConsoleView(document);

let appRuntime;
// issue #201: renderer ack は dispatcher の generation 寿命とは独立した恒久 bridge で受け、
// 到着時点の現行 generation の dispatcher だけへ流す。旧 generation 宛に遅れて届いた ack は
// dispatcher 側で unknown id の no-op になる。accepted/started は診断用で scheduler は待たず、
// completed/stopped/rejected のみ slot 解放として扱う。
const forwardOverlayAck = (payload) => {
  if (!["completed", "stopped", "rejected"].includes(payload?.status)) return;
  try { appRuntime.getComponent("eventTriggerRunner")?.overlayDispatcher?.notifyCompletion(payload.cueInstanceId, { phase: payload.status }); } catch {}
};
const obsBridge = new ObsBridge({ transport: platform.createObsTransport(), getGeneration: () => appRuntime.currentGeneration(), onOverlayAck: forwardOverlayAck });
let integrationPanel = null;
let diagnosticExportDialog = null;
let twitchOverviewApp = null;
let modelManagerApp = null;
let screenSources = [];

const scrub = (text) => scrubSecrets(text, state.secrets);
const hhmmss = (d = new Date()) => new Date(d).toTimeString().slice(0, 8);
const personaColor = (id) => personaColorFor(state.config, id);
const broadcast = (type, payload) => obsBridge.publish(type, payload);

function logEvent(message, level = "info") {
  consoleView.appendSystemLog({ message: scrub(message), level, time: hhmmss() });
  appStore.dispatch({ type: "append-system-log", entry: { message: String(message), level, at: new Date().toISOString() } });
}

function appendReply({ persona, text = null, error = null, triggerId, newsTitle = null, topicTitle = null, contentLabel = null, contentTitle = null, usage = null }) {
  const label = contentLabel ?? (newsTitle ? "news" : topicTitle ? "topic" : null);
  const title = contentTitle ?? newsTitle ?? topicTitle;
  consoleView.appendReply({ personaName: persona.name, color: personaColor(persona.id), text, error, triggerId, contentLabel: label, contentTitle: title, usage, time: hhmmss() });
}

function onSpeechUpdate(items, queue, generation) {
  if (!appRuntime.isCurrent(generation)) return;
  state.speakingPersonaId = queue.current?.personaId ?? null;
  renderSpeechQueue();
  renderComments();
  renderTally();
  const current = queue.current;
  broadcast("speech", current
    ? { state: "speaking", personaId: current.personaId, personaName: current.personaName, color: personaColor(current.personaId), text: current.text }
    : { state: "idle" });
}

function handleResponseAction(action) {
  const { persona } = action;
  if (action.type === "response-skipped") logEvent(`「${persona.name}」はスキップ: ${action.reason} (trigger: ${action.triggerId})`);
  if (action.type === "response-started") { state.thinking.add(persona.id); renderTally(); renderPersonas(); }
  if (action.type === "response-debug") { state.lastDebug = { personaName: persona.name, debugText: action.debugText, at: new Date() }; renderDebug(); }
  if (action.type === "response-warning") logEvent(`「${persona.name}」: ${action.message}`, "warn");
  // issue #48 streaming UI: partial は確定行と置き換わる暫定表示。final/error では確定行が
  // 別途 append されるので partial を除去し、finish 時点で残っていれば (cancel/generation
  // 変更で確定行が来ない経路) 停止表示へ遷移させる。
  if (action.type === "response-partial") consoleView.upsertPartialReply({ key: action.requestId, personaName: persona.name, color: personaColor(persona.id), text: action.text, triggerId: action.triggerId, time: hhmmss() });
  if (action.type === "response-final") { if (action.requestId) consoleView.settlePartialReply(action.requestId, "final"); appendReply({ persona, text: action.text, triggerId: action.triggerId, usage: action.usage ?? null }); }
  if (action.type === "response-error") { if (action.requestId) consoleView.settlePartialReply(action.requestId, "error"); appendReply({ persona, error: scrub(action.error.message), triggerId: action.triggerId }); }
  if (action.type === "response-finished" && action.requestId) consoleView.settlePartialReply(action.requestId, "stopped");
  if (action.type === "response-finished" && appRuntime.isCurrent(action.generation)) { state.thinking.delete(persona.id); renderTally(); renderPersonas(); }
}

// ---- 設定読み込み ----

async function applyLoadedConfig({ config, warnings = [], source, migration = null, guardSettingsEditor = true }) {
  if (guardSettingsEditor && state.config && settingsUI.root?.open) {
    const closeResult = await settingsUI.close("config-reload");
    if (closeResult === "continued") { logEvent("未保存の設定編集があるため再読込を保留しました", "warn"); return { ok: false, stage: "settings-open" }; }
  }
  // issue #246: 正規化済みconfigに差分がない場合はruntimeを再構築しない。
  // 設定画面を変更なしで閉じた場合や同じ内容を保存/再読込した場合に、ニュースrunが
  // 先頭からやり直されるのを防ぐ。比較はcanonical形 (key sort済み・secret key除外) で行う。
  // 起動直後 (state.config未設定) やruntime停止中は必ず適用する — 停止中のruntimeを
  // 「差分なし」で放置しないため。
  if (shouldSkipConfigApply({ currentConfig: state.config, nextConfig: config, runtimeRunning: appRuntime.snapshot().running })) {
    for (const w of warnings) logEvent(`設定の警告: ${w}`, "warn");
    logEvent(`設定に差分がないためruntime再構築をスキップしました (${source})`);
    renderAll();
    return { ok: true, stage: "noop", generation: appRuntime.currentGeneration(), error: null, cancelledRequests: 0, teardownReport: null };
  }
  const result = await appRuntime.applyConfig(config, { reason: `config reload: ${source}` });
  if (result.teardownReport) {
    state.thinking.clear();
    state.speakingPersonaId = null;
    state.manualSpeechHold = false;
    state.twitchStatus = null;
  }
  if (!result.ok) {
    if (result.stage === "busy") { logEvent("設定の適用は既に進行中です。しばらくしてから再試行してください", "warn"); return result; }
    if (result.stage === "create") {
      // Candidate never touched the old runtime — it is still running the previous config.
      logEvent(`設定の適用に失敗しました (現在の設定のまま継続します): ${scrub(String(result.error?.message ?? result.error))}`, "error");
    } else if (result.stage === "start") {
      logEvent(`ランタイムの切替に失敗しました: ${scrub(String(result.error?.message ?? result.error))}`, "error");
      logEvent(result.rollback?.ok ? "直前の設定に復帰しました" : "直前の設定への復帰にも失敗しました。設定を読み込み直してください", result.rollback?.ok ? "warn" : "error");
    }
    renderAll();
    return result;
  }

  state.config = config;
  state.configSource = source;
  state.configLoadedAt = new Date();
  state.lastTeardown = result.teardownReport;

  // issue #257: 翻訳が有効な設定が適用されるたび (起動時の初回読込含む) に、実際のコメントが
  // 届く前にモデルロード(~22秒)を裏で終わらせておく。warmUp()はMain側で既に常駐/ロード中なら
  // 即resolveする冪等な呼び出しなので、毎回無条件に呼んでもコストは無い — 「有効化した瞬間だけ
  // 呼ぶ」ための変更検知は不要。fire-and-forget: 失敗はTranslationRuntimeのlastError/status()
  // 経由で既存の可視化経路(ログ・設定画面)に載るため、ここでは待たず結果も見ない。
  if (hasElectronTranslationService() && config.commentReader?.enabled && config.commentReader?.translation?.enabled) {
    void warmUpTranslationThroughElectron();
  }

  for (const w of warnings) logEvent(`設定の警告: ${w}`, "warn");
  if (migration?.steps?.length) logEvent(`設定migrationを適用: ${migration.steps.join(" → ")}`, "warn");

  const storageCheck = checkSecretStorage(config);
  logEvent(
    storageCheck.ok
      ? "APIキー残留チェック: localStorage / sessionStorage に残留なし"
      : `APIキーが永続ストレージに残っています: ${storageCheck.hits.join(", ")}`,
    storageCheck.ok ? "info" : "error",
  );

  const connectors = appRuntime.getComponent("connectors");
  logEvent(`設定を読み込みました (${source}) — コネクタ${connectors?.size ?? 0} / ペルソナ${config.personas.length} / トリガー${Object.keys(config.triggers).length}`);
  renderAll();
  return result;
}

function reportConfigError(e) {
  const details = e.validationErrors ?? [];
  logEvent(`設定の読み込みに失敗: ${scrub(e.message)}`, "error");
  for (const d of details) logEvent(`- ${scrub(d)}`, "error");
  renderConfigStatus();
}

// Electron版はconfig.local.json(read-only)ではなく、Main側のconfig.json + safeStorage secretsを
// window.dociai.config/secrets 経由で読み書きする (#405 fix)。戻り値の形は parseAndValidate() と
// 揃えてあり、そのまま applyLoadedConfig()/reportConfigError() に渡せる。
async function loadFromElectronConfig() {
  const result = await getConfigThroughElectron();
  if (!result?.ok) throw new Error(`Electron設定の取得に失敗しました (${result?.error?.code ?? "UNKNOWN"}): ${result?.error?.message ?? "unknown error"}`);
  const { config, revision, warnings: mainWarnings = [] } = result.value;
  const { errors, warnings } = validateConfig(config);
  if (errors.length) {
    const err = new Error("設定エラー (Electron設定ストア)");
    err.validationErrors = errors;
    throw err;
  }
  // revisionはvalidateConfigを通過した (=applyLoadedConfigへ渡る) 場合にのみ更新する。失敗した
  // 読込のrevisionを反映すると、次の保存がCONFIG_CONFLICTチェックなしでそのrevisionを使ってしまう。
  state.configRevision = revision;
  return { config, warnings: [...mainWarnings, ...warnings], source: "Electron設定ストア (config.json)", migration: { steps: [], secretCandidates: [], revision } };
}

function loadCurrentConfig() {
  return hasElectronConfigService() ? loadFromElectronConfig() : loadFromServer();
}

// ---- 描画 ----

function renderAll() {
  renderConfigStatus();
  renderTally();
  renderConnectors();
  renderPersonas();
  renderTriggers();
  renderSpeechQueue();
  renderCommentReaderStatus();
  renderTwitchChatStatus();
  renderMicPanel();
  renderScreenPanel();
  void renderScreenSources();
  renderNewsPanel();
  renderTopicPanel();
  renderStreamTopicPanel();
  renderComments();
  renderDebug();
  renderIntegrationHealth();
  renderTwitchOverviewContext();
}

import { computeOverlayHealth } from "../overlay/overlay-health.js";

function normalizeExternalHealth(status) {
  if (["healthy", "connected", "ready", "online"].includes(status)) return "ready";
  if (["checking", "connecting", "starting"].includes(status)) return "checking";
  if (["degraded", "reconnecting", "retry_wait"].includes(status)) return "degraded";
  if (["unavailable", "error", "offline", "failed"].includes(status)) return "error";
  return "unknown";
}

// issue #257 Phase 4 (#263): モデル未導入のまま機能をONにした場合、無言で外部APIへ切り替えず
// health表示で明示する ("configuration_required" は他の「未設定」系サービスと同じ表示になる)。
function normalizeTranslationModelHealth(modelState) {
  if (modelState === "installed") return "ready";
  if (modelState === "downloading") return "checking";
  if (modelState === "error") return "error";
  return "configuration_required"; // not_installed または未取得
}

function integrationHealthServices() {
  const config = state.config;
  if (!config) return [{ serviceId: "config", name: "設定", category: "runtime", status: "unknown", critical: true, enabled: true }];
  const connectors = appRuntime.getComponent("connectors");
  const services = [];
  for (const serviceId of Object.keys(config.connectors ?? {})) {
    services.push({ serviceId: `connector:${serviceId}`, name: serviceId, category: "model", status: connectors?.has(serviceId) ? "unknown" : "configuration_required", critical: true, enabled: true, metrics: {}, action: connectors?.has(serviceId) ? "open_diagnostics" : "open_settings" });
  }
  const add = (serviceId, name, category, enabled, status = "unknown", extra = {}) => services.push({ serviceId, name, category, enabled, status: enabled ? status : "disabled", ...extra });
  add("voicevox", "VOICEVOX", "speech", Boolean(config.voicevox?.enabled));
  add("bouyomi", "棒読みちゃん", "speech", Boolean(config.bouyomi?.enabled));
  const twitchStatus = state.twitchStatus;
  const twitchHealth = twitchStatus?.health?.status ?? twitchStatus?.state;
  add("twitch", "Twitch Chat", "stream", Boolean(config.commentSources?.twitch?.enabled), normalizeExternalHealth(twitchHealth), { critical: true, retryAt: twitchStatus?.nextRetryAt, metrics: twitchStatus?.latencyMs == null ? {} : { latencyMs: twitchStatus.latencyMs }, action: twitchHealth === "connected" ? "open_diagnostics" : "retry" });
  add("news", "ニュース", "feed", Boolean(config.news?.enabled));
  add("topics", "話題", "feed", Boolean(config.topics?.enabled));
  add("screen", "画面キャプチャ", "context", Boolean(config.context?.screenCapture?.enabled));
  add("mic", "マイク監視", "context", Boolean(config.micMonitor?.enabled));
  add("obs", "OBS表示", "output", true, "unknown");
  // Issue #177: the production EventSub -> Trigger -> ActionRunner pipeline's own health row —
  // "IntegrationHealthへtrigger実行状態を反映する". `enabled` reflects whether at least one Event
  // Rule is actually configured (an operator with zero rules has nothing to check here); `status`
  // reflects whether the Renderer is genuinely subscribed to the Main-process StreamEventBus
  // (platform.hasStreamEventsService() — false in Browser mode, where this pipeline can never run
  // at all) and whether the most recent production event errored.
  {
    const eventTriggerRunner = appRuntime.getComponent("eventTriggerRunner");
    const eventTriggerStatus = eventTriggerRunner?.status();
    const eventTriggerCount = Object.keys(config.eventTriggers ?? {}).length;
    const status = eventTriggerStatus?.lastError ? "error" : eventTriggerStatus?.subscribed ? "ready" : "unknown";
    add("event-triggers", "Event Trigger", "stream", eventTriggerCount > 0, status, { critical: false, metrics: eventTriggerStatus ? { triggerCount: eventTriggerStatus.triggerCount, lastEventAt: eventTriggerStatus.lastEventAt } : {} });
  }
  // Issue #204: overlay演出 health row — asset service の有無・直近失敗の stable code・
  // queue/activity counters を、dispatcher の公開 surface (stats+trace) だけから導出する。
  // path/token/raw payload は metrics に乗せない (spec の表示要件)。
  {
    const eventTriggerRunner = appRuntime.getComponent("eventTriggerRunner");
    const dispatcher = eventTriggerRunner?.overlayDispatcher;
    const overlayRuleCount = Object.values(config.eventTriggers ?? {}).filter((rule) => Array.isArray(rule?.actions) && rule.actions.some((action) => action?.kind === "overlay-cue")).length;
    const overlayHealth = computeOverlayHealth({
      dispatcherStats: dispatcher?.stats?.() ?? null,
      traceEntries: dispatcher?.trace?.list?.() ?? [],
      assetServiceAvailable: typeof globalThis.window?.dociai?.overlayAssets?.getPlaybackHandle === "function",
      obsConnected: (obsBridge?.diagnostics?.()?.clients ?? 0) > 0,
      overlayRuleCount,
    });
    add("overlay", "OBS演出", "output", overlayHealth.enabled, overlayHealth.status, {
      critical: false,
      metrics: overlayHealth.metrics,
      action: overlayHealth.status === "ready" ? "open_diagnostics" : "open_settings",
    });
  }
  {
    const translationModel = state.translationModelStatus;
    // config-validation.js自身がcommentReader.enabledもゲートに含めている (translationカードは
    // cr.enabledがfalseの間settings-ui.js側で描画されない) — ここのenabled判定もそれに揃えないと、
    // commentReaderを無効化しただけの状態でも「コメント翻訳」行が有効表示のまま
    // configuration_required/エラーに留まり続けてしまう (PRレビュー指摘)。
    add("translation", "コメント翻訳", "model", Boolean(config.commentReader?.enabled && config.commentReader?.translation?.enabled), normalizeTranslationModelHealth(translationModel?.state), {
      critical: false,
      metrics: translationModel?.installed ? { totalSizeBytes: translationModel.installed.totalSizeBytes } : {},
      action: translationModel?.state === "installed" ? "open_diagnostics" : "open_settings",
    });
  }
  // issue #282: 英語CC。字幕機能の障害はコメント受信・AI応答・読み上げ・OBS表示を止めないので
  // critical:false。設定でenabledにしていない間は他の未使用機能と同じくdisabled行になる。
  add("captions", "英語CC", "output", Boolean(config.captions?.enabled), normalizeCaptionHealth(state.captionStatus), {
    critical: false,
    metrics: state.captionStatus ? { sent: state.captionStatus.counters.sent, rejected: state.captionStatus.counters.rejected } : {},
    action: state.captionStatus?.health === "sending" || state.captionStatus?.health === "recognizing" ? "open_diagnostics" : "open_settings",
  });
  return services;
}

// CaptionHealthState (electron/shared/services/caption-contract.ts) を、連携ヘルス共通の
// HEALTH_STATUSES へ写す。「Chrome未検出」「マイク未許可」は運用者が設定/操作で直せるものなので
// configuration_required、送り先が未接続・未配信の状態はdegraded (=配信は続いている) とする。
function normalizeCaptionHealth(status) {
  if (!status) return "unknown";
  if (status.health === "error") return "error";
  if (status.health === "disabled") return "disabled";
  if (["chrome_not_found", "microphone_permission_required"].includes(status.health)) return "configuration_required";
  if (["worker_disconnected", "obs_disconnected", "obs_not_streaming", "mic_muted", "recognition_stopped"].includes(status.health)) return "degraded";
  if (["recognition_starting", "translator_downloading"].includes(status.health)) return "checking";
  return "ready";
}

function renderIntegrationHealth() {
  const services = integrationHealthServices();
  integrationPanel?.setSnapshot({ services });
  const header = $("#integration-health-header-summary");
  if (header) {
    const ready = services.filter((service) => service.status === "ready").length;
    const errors = services.filter((service) => ["error", "auth_required", "configuration_required"].includes(service.status)).length;
    header.textContent = `連携ヘルス: 正常 ${ready} / 要確認 ${errors + services.filter((service) => ["unknown", "degraded", "checking"].includes(service.status)).length}`;
  }
}

// Issue #94: the 3 preflight rows twitch-ui has no other way to observe (rule/speech/OBS are owned
// by other subsystems entirely — see components/preflight-check.js's own doc comment). `obsAvailable`
// is deliberately always `true` once a config is loaded: the OBS display page (obs.html) is a
// static, always-reachable view in this app, not something that can fail to be "available" the way
// a running service can — there is no real per-install signal to check here beyond "config loaded".
function renderTwitchOverviewContext() {
  if (!twitchOverviewApp) return;
  if (!state.config) { twitchOverviewApp.setContext({ triggerRulesConfigured: "unknown", speechAvailable: "unknown", obsAvailable: "unknown" }); return; }
  const ruleCount = Object.keys(state.config.triggers ?? {}).length + Object.keys(state.config.eventTriggers ?? {}).length;
  const speechAvailable = Boolean(state.config.voicevox?.enabled || state.config.bouyomi?.enabled || state.config.commentReader?.enabled);
  twitchOverviewApp.setContext({ triggerRulesConfigured: ruleCount > 0, speechAvailable, obsAvailable: true });
}

function renderIntegrationNotice(notification) {
  const element = $("#integration-health-notice");
  if (!element || !notification) return;
  element.hidden = false;
  if (notification.type === "recovery") element.textContent = `${notification.service.name ?? notification.service.serviceId} が復旧しました`;
  else if (notification.type === "critical") element.textContent = `重要な連携エラー: ${notification.service.name ?? notification.service.serviceId}`;
  else if (notification.type === "progress") element.textContent = `全連携を確認中: ${notification.event.completed}/${notification.event.total}`;
}

function renderConfigStatus() {
  consoleView.renderConfig({ loaded: Boolean(state.config), source: state.configSource, time: state.configLoadedAt ? hhmmss(state.configLoadedAt) : null });
}

function personaState(p) {
  if (!p.enabled) return "off";
  if (state.speakingPersonaId === p.id) return "speaking";
  if (state.thinking.has(p.id)) return "thinking";
  return "ready";
}

function renderTally() {
  const personaRouter = appRuntime.getComponent("personaRouter");
  consoleView.renderTally((personaRouter?.list() ?? []).map((persona) => ({ name: persona.name, state: personaState(persona) })));
}

function renderConnectors() {
  const liveConnectors = appRuntime.getComponent("connectors");
  const connectors = Object.entries(state.config?.connectors ?? {}).map(([id, cfg]) => {
    const connector = liveConnectors?.get(id);
    const info = connector?.describe() ?? { provider: cfg.provider, model: cfg.model, apiKeyMasked: "(初期化失敗)" };
    return { id, ...info };
  });
  consoleView.renderConnectors(connectors);
}

function renderPersonas() {
  const personaRouter = appRuntime.getComponent("personaRouter");
  const personas = (personaRouter?.list() ?? []).map((p) => {
    const cooldown = personaRouter.cooldownRemaining(p);
    const pState = personaState(p);
    const triggerIds = personaTriggerIdsForDisplay(p.triggers, state.config?.triggers);
    return { ...p, state: pState, dotColor: p.enabled && pState === "ready" ? personaColor(p.id) : "", detail: `${p.connector} / triggers: ${triggerIds.join(", ") || "なし"}${cooldown > 0 ? ` / CD ${Math.ceil(cooldown)}s` : ""}` };
  });
  consoleView.renderPersonas(personas, {
    setPersonaEnabled: (id, enabled) => { const persona = personas.find((entry) => entry.id === id); personaRouter.setEnabled(id, enabled); logEvent(`ペルソナ「${persona.name}」を${enabled ? "有効化" : "無効化"}しました`); },
    firePersona: (id) => appRuntime.getComponent("handleTrigger")?.("manual", { personaId: id, manual: true }),
  });
}

function triggerDetail(t) {
  switch (t.type) {
    case "keyword": return `keywords: ${(t.keywords ?? []).join(" / ")}`;
    case "hotkey": return `keys: ${t.keys}`;
    case "interval": return `${t.minutes ? `${t.minutes}分` : ""}${t.seconds ? `${t.seconds}秒` : ""}ごと`;
    case "random": return `確率 ${Math.round((t.probability ?? 0) * 100)}%`;
    default: return t.type;
  }
}

function renderTriggers() {
  const triggerEngine = appRuntime.getComponent("triggerEngine");
  const triggers = Object.entries(state.config?.triggers ?? {}).map(([id, t]) => {
    const users = (state.config.personas ?? []).filter((p) => (p.triggers ?? []).includes(id)).map((p) => p.name);
    const newsUses = state.config.news?.enabled && state.config.news.trigger === id;
    const topicUses = state.config.topics?.enabled && state.config.topics.trigger === id;
    const uses = [...users];
    // 両方が同じtriggerを共有していて"random-one"のときは実際には毎回どちらか片方しか起動しない
    // — 「ニュース読み上げ」「話題読み上げ」を別々に2件出すと両方毎回起動するように見えてしまう
    // ため、1件にまとめて表示する。
    if (newsUses && topicUses && state.config.automation?.sharedTriggerMode === "random-one") {
      uses.push("ニュース/話題 (ランダムに片方)");
    } else {
      if (newsUses) uses.push("ニュース読み上げ");
      if (topicUses) uses.push("話題読み上げ");
    }
    return { id, type: t.type, detail: `${triggerDetail(t)} → ${uses.join(", ") || "(使用ペルソナなし)"}`, unused: uses.length === 0 };
  });
  consoleView.renderTriggers(triggers, { fireTrigger: (id) => triggerEngine?.fire(id, { reason: "manual" }) });
}

function renderSpeechQueue() {
  const speechQueue = appRuntime.getComponent("speechQueue");
  const snapshot = speechQueue?.snapshot();
  let status = "";
  let statusClass = "chip";
  if (speechQueue?.paused) {
    const reasons = speechQueue.holdReasons;
    status = reasons.length === 1 && reasons[0] === "manual"
      ? "手動停止中"
      : reasons.length === 1 && reasons[0] === "mic"
        ? "マイク検知で保留中"
        : `保留中: ${reasons.join(" + ")}`;
    statusClass = "chip is-warn";
  } else if (speechQueue) {
    status = `待機 ${speechQueue.waitingCount()}`;
  }
  const diagnostics = snapshot ? `待機 ${snapshot.pending.length} / 最古 ${Math.round(snapshot.oldestPendingAgeMs / 1000)}秒 / drop ${snapshot.metrics.dropped} / hold ${snapshot.holdReasons.join(", ") || "なし"}${snapshot.activeExecution ? ` / 実行 ${snapshot.activeExecution.id}` : ""}${snapshot.backendWarnings.length ? ` / 警告: ${snapshot.backendWarnings.join("; ")}` : ""}${snapshot.remoteClear.status === "failed" ? ` / remote clear失敗: ${snapshot.remoteClear.error}` : ""}` : "キュー未初期化";
  consoleView.renderSpeech({ current: snapshot?.current ?? null, diagnostics, status, statusClass });
}

function renderCommentReaderStatus() {
  const el = $("#comment-reader-status");
  if (!el) return;
  const reader = state.config?.commentReader;
  if (!state.config) {
    el.textContent = "設定を読み込むとコメント読み上げを開始できます";
    el.className = "reader-status";
    return;
  }
  if (!reader?.enabled) {
    el.textContent = "読み上げ OFF · コメントは画面表示のみ";
    el.className = "reader-status";
    return;
  }
  const sourceNames = ["手動入力"];
  if (state.config.commentSources?.twitch?.enabled) sourceNames.push("Twitch Chat");
  el.textContent = `読み上げ ON · ${reader.engine ?? "webspeech"} · ${sourceNames.join(" + ")}`;
  el.className = "reader-status is-active";
}

function renderTwitchChatStatus() {
  const panel = $("#twitch-chat-panel");
  const el = $("#twitch-chat-status");
  const button = $("#btn-twitch-reconnect");
  if (!panel || !el || !button) return;
  const enabled = Boolean(state.config?.commentSources?.twitch?.enabled);
  panel.hidden = !enabled;
  button.disabled = !enabled;
  if (!enabled) return;
  const status = state.twitchStatus;
  if (!status) { el.textContent = "Twitch: 接続準備中"; return; }
  const channels = (status.channels ?? [])
    .map((entry) => (typeof entry === "string" ? `#${entry}` : `#${entry.channel}:${entry.status}`))
    .join(" / ");
  const retrySeconds = status.nextRetryAt ? Math.max(0, Math.ceil((status.nextRetryAt - Date.now()) / 1000)) : null;
  const health = status.health?.status ?? status.state;
  const message = status.health?.message ?? "";
  el.textContent = `Twitch: ${health}${channels ? ` · ${channels}` : ""}${retrySeconds !== null ? ` · ${retrySeconds}秒後に再接続` : ""}${message ? ` · ${message}` : ""}`;
  renderIntegrationHealth();
}

// マイクのピーク振幅 (0-1, 1.0が0dBFS=クリッピング上限) を、メーター表示用の
// パーセンテージ (0-100) に変換する。人の声のように波形の頂点だけが瞬間的に
// 振れる音は線形マッピングだと針が振れているように見えないため、dB(対数)スケールで
// -50dB〜0dBの範囲を0〜100%に割り当てる。0dBFS(クリップ直前)で確実にMAXへ張り付く。
const MIC_METER_FLOOR_DB = -50;
function micLevelToPercent(peak) {
  const db = peak > 0 ? 20 * Math.log10(peak) : MIC_METER_FLOOR_DB;
  return Math.max(0, Math.min(100, ((db - MIC_METER_FLOOR_DB) / -MIC_METER_FLOOR_DB) * 100));
}

function renderMicPanel() {
  const el = $("#mic-status");
  const fill = $("#mic-meter-fill");
  const bargeInBox = $("#chk-mic-bargein");
  const bargeInEnabled = state.micBargeInEnabled !== false;
  if (bargeInBox) bargeInBox.checked = bargeInEnabled;
  const micMonitor = appRuntime.getComponent("micMonitor");
  const enabled = state.config?.micMonitor?.enabled;
  $("#btn-mic-start").disabled = !enabled || micMonitor?.active;
  $("#btn-mic-stop").disabled = !micMonitor?.active;
  if (!state.config) {
    el.textContent = "設定を読み込むと使えます";
    fill.style.width = "0%";
    fill.classList.remove("is-speaking");
    return;
  }
  if (!enabled) {
    el.textContent = "設定で無効です (micMonitor.enabled: false)";
    fill.style.width = "0%";
    fill.classList.remove("is-speaking");
    return;
  }
  const s = micMonitor.status();
  const speakingLabel = bargeInEnabled ? "発話検知中 (AI保留)" : "発話検知中 (割り込みOFF)";
  el.textContent = `監視: ${s.active ? "中" : "停止"}` + (s.active ? ` / ${s.speaking ? speakingLabel : "無音"}` : "");
  fill.style.width = `${Math.round(micLevelToPercent(s.peak))}%`;
  // メーターの色ゾーン(緑/琥珀/赤)はトラック全幅を基準にした固定位置なので、fill自身の
  // background-sizeをトラックの実測幅に毎回同期させる。固定px指定だと画面幅が変わった
  // 環境(設定ウィンドウの縮小・狭い解像度等)でゾーン境界がずれ、パターンが繰り返し表示
  // されて誤った配色に見えるバグがあった。
  const track = fill.parentElement;
  if (track) fill.style.backgroundSize = `${track.clientWidth}px 100%`;
  fill.classList.toggle("is-speaking", s.speaking);
}

function renderScreenPanel() {
  const el = $("#screen-status");
  const screenContext = appRuntime.getComponent("screenContext");
  const enabled = state.config?.context.screenCapture.enabled;
  $("#btn-screen-start").disabled = !enabled || screenContext?.active;
  $("#btn-screen-stop").disabled = !screenContext?.active;
  $("#btn-screen-read").disabled = !screenContext?.active || screenContext?.updating;
  if (!state.config) {
    el.textContent = "設定を読み込むと使えます";
    return;
  }
  if (!enabled) {
    el.textContent = "設定で無効です (context.screenCapture.enabled: false)";
    return;
  }
  const s = screenContext.status();
  const parts = [`共有: ${s.active ? "中" : "停止"}`];
  if (s.updating) parts.push("読み取り中…");
  if (s.summary) {
    parts.push(`説明 (${s.ageSeconds}秒前${s.stale ? "・期限切れのため未使用" : ""}): ${s.summary}`);
  } else {
    parts.push("画面説明はまだありません");
  }
  el.textContent = parts.join(" / ");
}

// Electron専用: desktopCapturerで列挙したsource一覧をセレクタへ反映する (issue #117)。
// Browser版はgetDisplayMediaのOSピッカーに任せるため、コントロールごと非表示にする。
async function renderScreenSources() {
  const controls = $("#screen-source-controls");
  const select = $("#screen-source-select");
  const refresh = $("#btn-screen-source-refresh");
  const help = $("#screen-source-help");
  if (!controls || !select || !refresh) return;
  const available = platform.hasCaptureService();
  controls.hidden = !available;
  refresh.disabled = !available;
  if (!available) return;
  const result = await platform.listCaptureSources();
  if (!result?.ok) {
    if (help) { help.hidden = false; help.textContent = "画面ソースを取得できません。macOS は「システム設定 > プライバシーとセキュリティ > 画面収録」で dociai を許可してから再試行してください。"; }
    logEvent(`画面ソース一覧を取得できません: ${scrub(result?.error?.message ?? "unknown")}`, "warn");
    return;
  }
  screenSources = result.value ?? [];
  if (help) {
    help.hidden = screenSources.length > 0;
    help.textContent = "画面ソースがありません。macOS は「システム設定 > プライバシーとセキュリティ > 画面収録」で dociai を許可してから再試行してください。";
  }
  select.replaceChildren(new Option("メイン画面", ""));
  for (const source of screenSources) {
    const option = new Option(`${source.type === "window" ? "ウィンドウ" : "画面"}: ${source.name}`, source.id);
    option.dataset.sourceName = source.name;
    select.append(option);
  }
  const preferred = state.config?.context?.screenCapture?.sourceName ?? "";
  select.value = screenSources.find((source) => source.name === preferred)?.id ?? "";
}

// issue #193: 最後に配信したニュースの出典。音声本文へURLを読ませない代わりにoperatorへ
// 別途表示する。newsReaderの enabled/status とは独立 (過去に配信したものは無効化後も残す)。
function renderNewsAttribution(container) {
  container.replaceChildren();
  const info = state.lastNewsAttribution;
  if (!info) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const heading = document.createElement("div");
  heading.className = "news-attribution-title";
  heading.textContent = `最後に配信: ${info.title} (${hhmmss(info.at)})`;
  container.append(heading);
  const list = document.createElement("ul");
  list.className = "news-attribution-list";
  for (const entry of info.attribution) {
    const li = document.createElement("li");
    const licenseNote = entry.attributionRequired && entry.licenseName ? ` [${entry.licenseName}]` : "";
    if (entry.url) {
      const link = document.createElement("a");
      link.href = entry.url;
      link.textContent = entry.sourceName || entry.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      li.append(link);
    } else {
      li.append(document.createTextNode(entry.sourceName || "出典不明"));
    }
    if (licenseNote) li.append(document.createTextNode(licenseNote));
    list.append(li);
  }
  container.append(list);
}

function renderNewsPanel() {
  const el = $("#news-status");
  const failures = $("#news-failures");
  const newsBufferedReader = appRuntime.getComponent("newsBufferedReader");
  const newsReader = appRuntime.getComponent("newsReader");
  const toggle = $("#chk-news-enabled");
  const configEnabled = !!state.config?.news?.enabled;
  toggle.checked = state.newsRuntimeEnabled !== false;
  toggle.disabled = !configEnabled;
  const newsStatus = mergeReaderStatus(newsBufferedReader?.status(), newsReader?.status());
  // newsBufferedReader.enabled は自動読み上げトグル(操作卓のisRuntimeEnabled)も含むため、手動
  // ボタンの判定には使わない — トグルOFFでも手動の生成/再生は使える (automationCoordinator.run
  // の manual:true が isRuntimeEnabled ガードをバイパスする、src/news-reader.js参照)。設定側の
  // news.enabled=falseのときだけ手動ボタンも無効にする。
  $("#btn-news-read").disabled = !newsBufferedReader || !configEnabled || newsStatus?.busy;
  $("#btn-news-generate").disabled = !newsBufferedReader || !configEnabled || newsStatus?.busy || newsStatus?.bufferedCount >= 1;
  // 話題パネルの#topic-busyと同じ「生成/再生中」インジケータ (busyは生成と再生の両方で立つ)。
  $("#news-busy").hidden = !newsStatus?.busy;
  renderNewsAttribution($("#news-last-attribution"));
  if (!state.config) {
    el.textContent = "設定を読み込むと使えます";
    failures.replaceChildren();
    return;
  }
  if (!configEnabled) {
    el.textContent = "設定で無効です (news.enabled: false)";
    failures.replaceChildren();
    return;
  }
  const s = newsStatus;
  if (!s.enabled) {
    el.textContent = "操作卓のトグルで一時停止中です";
    failures.replaceChildren();
    return;
  }
  const trigger = state.config.news.trigger ? `トリガー: ${state.config.news.trigger}` : "トリガー未設定";
  el.textContent = readerLifecycleText(trigger, s);
  // retryNow/skip (inside renderReaderFailures) and the retry-and-rerun callback must both run
  // against the unwrapped newsReader, never newsBufferedReader: newsReader's `generation` is kept
  // in sync by every automatic run (the source of these failure records), while
  // newsBufferedReader's internal pipeline only advances its OWN generation when the user presses
  // 生成して貯める/再生. Passing the buffered reader here would make retryNow/skip silently no-op
  // (MemoryItemProcessingStore requires an exact generation match) on a failure the automatic
  // path produced. Separately, BufferedReader.run() also plays whatever the buffer already holds
  // first, which could speak an unrelated item instead of actually retrying the failed one.
  // manual: true — 「再試行」もユーザーが押したボタンである以上、生成/再生ボタンと同じく
  // 自動読み上げトグルの一時停止対象にしない。newsReader.status().enabled はnews.pipeline側で
  // config.news.enabledのみを見ておりトグルを含まないため (NewsPipelineCoordinator.status())、
  // トグルOFFでもこの失敗一覧自体は表示されうる — manual:trueが無いとボタンを押しても
  // isRuntimeEnabled()ガードで黙ってスキップされてしまう。
  renderReaderFailures(failures, newsReader, s, () => { renderNewsPanel(); appRuntime.getComponent("automationCoordinator")?.run("news", appRuntime.getComponent("newsReader"), { manual: true }); }, renderNewsPanel);
}

function renderTopicPanel() {
  const el = $("#topic-status");
  const failures = $("#topic-failures");
  const topicBufferedReader = appRuntime.getComponent("topicBufferedReader");
  const topicReader = appRuntime.getComponent("topicReader");
  const toggle = $("#chk-topics-enabled");
  const configEnabled = !!state.config?.topics?.enabled;
  toggle.checked = state.topicsRuntimeEnabled !== false;
  toggle.disabled = !configEnabled;
  const topicStatus = mergeReaderStatus(topicBufferedReader?.status(), topicReader?.status());
  // renderNewsPanel と同じ理由 (上のコメント参照) — 手動ボタンは自動読み上げトグルではなく
  // 設定側の topics.enabled だけで判定する。
  $("#btn-topic-read").disabled = !topicBufferedReader || !configEnabled || topicStatus?.busy;
  $("#btn-topic-generate").disabled = !topicBufferedReader || !configEnabled || topicStatus?.busy || topicStatus?.bufferedCount >= 1;
  $("#topic-busy").hidden = !topicStatus?.busy;
  if (!state.config) {
    el.textContent = "設定を読み込むと使えます";
    failures.replaceChildren();
    return;
  }
  if (!configEnabled) {
    el.textContent = "設定で無効です (topics.enabled: false)";
    failures.replaceChildren();
    return;
  }
  const s = topicStatus;
  if (!s.enabled) {
    el.textContent = "操作卓のトグルで一時停止中です";
    failures.replaceChildren();
    return;
  }
  const trigger = state.config.topics.trigger ? `トリガー: ${state.config.topics.trigger}` : "トリガー未設定";
  el.textContent = readerLifecycleText(trigger, s);
  // Same reasoning as renderNewsPanel above: retryNow/skip and retry-and-rerun must run against
  // the unwrapped topicReader, not topicBufferedReader. manual: true for the same reason as the
  // news panel's retry-and-rerun — today topics.status().enabled DOES include the runtime toggle
  // (unlike news, see TopicReader.status()), so this branch happens to be unreachable while the
  // toggle is off, but manual:true keeps both panels' retry buttons consistent and stays correct
  // if that status asymmetry is ever fixed.
  renderReaderFailures(failures, topicReader, s, () => { renderTopicPanel(); appRuntime.getComponent("automationCoordinator")?.run("topics", appRuntime.getComponent("topicReader"), { manual: true }); }, renderTopicPanel);
}

// issue #293: 「只今のトピック」パネル。配信者限定表示 (配信には映らない) で、
// 現在の要約・次回更新の目安・失敗だけを出す。overlay へ出す本文と同じ内容。
function renderStreamTopicPanel() {
  const current = $("#stream-topic-current");
  const el = $("#stream-topic-status");
  const toggle = $("#chk-stream-topic-enabled");
  const refreshButton = $("#btn-stream-topic-refresh");
  if (!current || !el || !toggle) return;
  const tracker = appRuntime.getComponent("streamTopicTracker");
  const configEnabled = !!state.config?.streamTopic?.enabled;
  toggle.checked = state.streamTopicRuntimeEnabled !== false;
  toggle.disabled = !configEnabled;
  const status = tracker?.status?.() ?? null;
  $("#stream-topic-busy").hidden = !status?.busy;
  refreshButton.disabled = !tracker || !configEnabled || status?.busy;
  if (!state.config) {
    current.textContent = "";
    el.textContent = "設定を読み込むと使えます";
    return;
  }
  if (!configEnabled) {
    current.textContent = "";
    el.textContent = "設定で無効です (streamTopic.enabled: false)。有効化すると配信 overlay に表示されます";
    return;
  }
  if (!status?.active) {
    current.textContent = status?.topic?.text ?? "";
    el.textContent = "操作卓のトグルで一時停止中です (overlay には非表示)";
    return;
  }
  current.textContent = status?.topic?.text ?? "";
  const parts = [];
  if (status?.topic) parts.push(`更新: ${hhmmss(new Date(status.topic.time))}`);
  if (status?.stale) parts.push("無発話が続いているため overlay では淡色化中");
  if (status?.minNewComments) parts.push(`新規 ${status.inputsSinceGeneration}/${status.minNewComments}件`);
  if (status?.nextIntervalInMs != null) parts.push(`時間トリガまで約${Math.ceil(status.nextIntervalInMs / 1000)}秒`);
  if (status?.lastError) parts.push(`最後の生成は失敗: ${status.lastError}`);
  el.textContent = parts.join(" / ") || "入力を待っています";
}

// news/topic panels read from TWO separate reader/pipeline instances: newsBufferedReader/
// topicBufferedReader (生成して貯める/再生, its bufferedCount comes from here) and the
// unwrapped newsReader/topicReader that TriggerEngine/NewsScheduleRunner actually run. Their
// store (counts/failures/nextRetryAt) is shared and therefore identical either way, but busy/
// lastRunAt/lastSuccessAt/lastRunResult are per-instance execution state — without merging them,
// an automatic run's 話題を生成中… / 最終実行 never shows up in the panel at all.
function mergeReaderStatus(bufferedStatus, autoStatus) {
  if (!bufferedStatus || !autoStatus) return bufferedStatus ?? autoStatus ?? null;
  const autoIsNewer = (autoStatus.lastRunAt?.getTime?.() ?? 0) > (bufferedStatus.lastRunAt?.getTime?.() ?? 0);
  const newer = autoIsNewer ? autoStatus : bufferedStatus;
  return { ...bufferedStatus, busy: bufferedStatus.busy || autoStatus.busy, lastRunAt: newer.lastRunAt, lastSuccessAt: newer.lastSuccessAt, lastRunResult: newer.lastRunResult };
}

function readerLifecycleText(trigger, status) {
  const counts = status.counts ?? {};
  const parts = [
    trigger,
    `未読 ${counts.unread ?? 0}件`,
    `既読 ${counts.read ?? status.readCount ?? 0}件`,
    `再試行待ち ${counts.retry_wait ?? 0}件`,
    `要確認 ${counts.failed_permanent ?? 0}件`,
  ];
  if (counts.skipped) parts.push(`skip ${counts.skipped}件`);
  if (status.nextRetryAt) parts.push(`次回再試行 ${hhmmss(new Date(status.nextRetryAt))}`);
  if (status.lastRunAt) parts.push(`最終実行 ${hhmmss(status.lastRunAt)}`);
  return parts.join(" / ");
}

function renderReaderFailures(container, reader, status, onRetry, onChange) {
  container.replaceChildren();
  for (const record of status.failures ?? []) {
    const row = document.createElement("div");
    row.className = "reader-failure";
    const details = document.createElement("span");
    const error = record.lastError?.message ? `: ${scrub(record.lastError.message)}` : "";
    const retry = record.state === "retry_wait" && record.nextRetryAt ? ` / 次回 ${hhmmss(new Date(record.nextRetryAt))}` : "";
    details.textContent = `${record.sourceName || "source"} / ${record.title || "(無題)"} / ${record.attempts}回 / ${record.state}${retry}${error}`;
    const retryButton = document.createElement("button");
    retryButton.type = "button";
    retryButton.textContent = "再試行";
    retryButton.disabled = reader.busy;
    retryButton.addEventListener("click", () => { if (reader.retryNow(record.key)) onRetry(); });
    const skipButton = document.createElement("button");
    skipButton.type = "button";
    skipButton.textContent = "skip";
    skipButton.disabled = reader.busy;
    skipButton.addEventListener("click", () => { if (reader.skip(record.key)) onChange(); });
    row.append(details, retryButton, skipButton);
    container.append(row);
  }
}

function renderComments() {
  const speechQueue = appRuntime.getComponent("speechQueue");
  const speechStateByCommentId = new Map();
  if (speechQueue) {
    for (const item of speechQueue.items) {
      if (item.commentId != null) speechStateByCommentId.set(item.commentId, item.state);
    }
  }
  consoleView.renderComments(commentStore.recent(50).reverse().map((comment) => ({
    ...comment,
    time: hhmmss(comment.timestamp),
    speechState: speechStateByCommentId.get(comment.id) ?? null,
  })));
}

function renderDebug() {
  consoleView.renderDebug(state.lastDebug
    ? { meta: `${state.lastDebug.personaName} — ${hhmmss(state.lastDebug.at)} 時点の送信プロンプト`, text: scrub(state.lastDebug.debugText) }
    : { meta: "まだAI呼び出しはありません", text: "" });
}

// ---- 設定UI (issue #15) ----

// connectors.*.apiKey / topics.sources[].token を secrets IPC へ分離してから公開configを保存する。
// config.save を先に行い、secrets.set はその後にする: 逆順だとconfig.saveがCONFIG_CONFLICTで
// 失敗した場合に「保存は失敗扱いなのにsecretだけ差し替わる」不整合が起きるため。
async function saveToElectronConfig(processedConfig) {
  const { publicConfig, secretEntries, invalidIds } = splitConnectorSecrets(processedConfig);
  if (invalidIds.length) {
    throw new Error(`保存できないコネクタIDがあります: ${invalidIds.map((entry) => entry.path).join(", ")} (半角英数字と . _ - のみ使用できます)`);
  }
  // revisionを一度も読み込めていない状態での保存はCONFIG_CONFLICTチェックが効かず、他window/
  // 前回起動からの更新を無条件に上書きしてしまう。通常はloadCurrentConfig()の成功なしに設定UIを
  // 開けないため起こらないはずだが、念のため明示的に読込直しを促す。
  if (!state.configRevision) throw new Error("設定を一度も読み込めていないため保存できません。「サーバーから読込」を試してください");
  const saveResult = await saveConfigThroughElectron(publicConfig, state.configRevision);
  if (!saveResult?.ok) {
    if (saveResult?.error?.code === "CONFIG_CONFLICT") {
      throw new Error("設定が別のwindowまたは前回起動時から更新されています。「サーバーから読込」で最新の設定を読み込み直してから編集をやり直してください");
    }
    throw new Error(`設定の保存に失敗しました (${saveResult?.error?.code ?? "UNKNOWN"}): ${saveResult?.error?.message ?? "unknown error"}`);
  }
  state.configRevision = saveResult.value.revision;
  for (const entry of secretEntries) {
    const secretResult = await setSecretThroughElectron(entry.key, entry.value);
    if (!secretResult?.ok) logEvent(`シークレットの保存に失敗しました (${entry.key}): ${scrub(secretResult?.error?.message ?? "unknown error")}`, "error");
  }
  return publicConfig;
}

async function applyEditedConfig(rawConfig) {
  const processed = processConfig(rawConfig);
  if (!processed.ok) throw new Error(`設定pipeline失敗: ${processed.stage}`);
  const { errors, warnings } = validateConfig(processed.config);
  if (errors.length) {
    for (const e of errors) logEvent(`設定エディタ: ${scrub(e)}`, "error");
    throw new Error("設定エラーのため保存を中止しました");
  }
  const usesElectronConfig = hasElectronConfigService();
  let config = processed.config;
  if (usesElectronConfig) config = await saveToElectronConfig(processed.config);
  else await saveToServer(processed.config);
  // このパスは設定エディタ自身の保存フロー (SettingsUI#apply → onApply) から呼ばれるため、
  // applyLoadedConfig の「設定エディタが開いていたら閉じるか確認する」ガードは常に自分自身に
  // 発火してしまい、保存の途中で二重の確認ダイアログが出て保存が失敗扱いになる (settingsUI は
  // まだ閉じていない状態でここに来る)。ここでは呼び出し元自身が保存後に閉じるので不要。
  const source = usesElectronConfig ? "UI編集 (Electron設定ストアに保存済み)" : "UI編集 (config.local.json に保存済み)";
  const result = await applyLoadedConfig({ config, warnings: [...processed.notes, ...warnings], source, migration: { steps: processed.migrations, secretCandidates: processed.secretCandidates, revision: processed.hash }, guardSettingsEditor: false });
  if (!result.ok) throw new Error(`設定の適用に失敗しました (${result.stage})`);
}

// ---- 自動アップデート (Electron macOS版のみ。hasElectronUpdateService()が false のBrowser版/
// Windows版/未packaged実行では何もしない) ----

function renderUpdateStatus(state) {
  const badge = $("#update-status");
  const action = $("#btn-update-action");
  if (!badge || !action) return;
  const set = (text, actionLabel, onAction) => {
    badge.hidden = !text;
    badge.textContent = text ?? "";
    action.hidden = !actionLabel;
    action.textContent = actionLabel ?? "";
    action.onclick = onAction ?? null;
  };
  if (state.phase === "available") {
    set(`新バージョン v${state.version} があります`, "ダウンロード", () => { void downloadUpdateThroughElectron(); });
  } else if (state.phase === "downloading") {
    set(`アップデートをダウンロード中… ${Math.round(state.percent)}%`, null, null);
  } else if (state.phase === "downloaded") {
    set(`v${state.version} の準備ができました`, "再起動して適用", () => {
      if (!window.confirm("dociaiを再起動してアップデートを適用します。配信中の場合は放送終了後に行ってください。よろしいですか？")) return;
      quitAndInstallUpdateThroughElectron().then((result) => {
        if (result?.ok && !result.value.installing) logEvent("アップデートの適用に失敗しました。ダウンロードが完了しているか確認してください", "warn");
      });
    });
  } else if (state.phase === "error") {
    set(`アップデート確認に失敗しました: ${scrub(state.message)}`, null, null);
  } else {
    // idle/checking/not-availableはヘッダーを静かなままにする — 「確認中」を毎回出すと
    // 数時間ごとのバックグラウンドpollingがノイズになる。
    set(null, null, null);
  }
}

function setupUpdateStatus() {
  if (!hasElectronUpdateService()) return;
  renderUpdateStatus({ phase: "idle" });
  subscribeUpdateStatusThroughElectron(renderUpdateStatus);
  // The Main-process UpdateService instance (and its state) outlives any one console window/reload
  // — check()'s return value, not just the app:event push, so a downloaded-but-not-yet-installed
  // badge reappears immediately after a reload instead of only after the next state CHANGE (check()
  // itself is now a safe no-op while downloading/downloaded, so this never regresses that state).
  checkForUpdateThroughElectron().then((result) => { if (result?.ok) renderUpdateStatus(result.value); });
}

// issue #257 Phase 4 (#263): 翻訳モデルの導入状態をintegration healthへ反映する。設定UI自身の
// モデル管理ブロック (src/settings-ui.js) とは別の、常時表示されるhealthパネル向けの購読 —
// 設定ダイアログを開いていない間もダウンロード進捗・導入完了/失敗がheaderへ反映されるようにする。
function setupTranslationModelHealth() {
  if (!hasElectronTranslationService()) return;
  const refresh = () => translationModelStatusThroughElectron().then((result) => {
    if (result?.ok) { state.translationModelStatus = result.value; renderIntegrationHealth(); }
  });
  refresh();
  subscribeTranslationModelProgressThroughElectron((event) => {
    state.translationModelStatus = { ...(state.translationModelStatus ?? {}), state: event.state === "installed" ? "installed" : event.state === "failed" ? "error" : "downloading" };
    renderIntegrationHealth();
    // "cancelled" は終端状態として扱わないと、キャンセル後もhealthチップが「確認中」相当の
    // downloading表示に固定されたまま戻らない (PRレビュー指摘)。設定UI側の購読
    // (src/settings-ui.js) は既にcancelledを終端扱いしており、ここも合わせる。
    if (event.state === "installed" || event.state === "failed" || event.state === "cancelled") refresh();
  });
}

// issue #282: 英語CC。Electron版でだけ操作卓へパネルを出す (Browser版にIPC面が無い)。
// 状態はMain側のCaptionSessionが単一の真実で、ここではpush購読とrenderだけを行う。
let captionPanel = null;
function setupCaptionPanel() {
  if (!hasElectronCaptionService()) return () => {};
  captionPanel = new CaptionPanel(document.querySelector("#caption-panel"), {
    status: captionStatusThroughElectron,
    openWorker: openCaptionWorkerThroughElectron,
    start: startCaptionsThroughElectron,
    stop: stopCaptionsThroughElectron,
    testCaption: testCaptionThroughElectron,
    subscribe: (listener) => subscribeCaptionStatusThroughElectron(listener),
  }, {
    log: (message) => logEvent(message),
    // pushされたstatusも起動直後にpullしたstatusも、同じ経路で連携ヘルスへ渡す。
    onStatus: (status) => { state.captionStatus = status; renderIntegrationHealth(); },
  });
  return captionPanel.connect();
}

// issue #245: 設定UI表示用の履歴サマリ。件数・outcome別・最古/最新の日時を返す。
function summarizeHistory(store) {
  const list = store.list();
  const byOutcome = { delivered: 0, spam: 0, failed_permanent: 0 };
  let oldest = null;
  let newest = null;
  for (const r of list) {
    if (r.outcome in byOutcome) byOutcome[r.outcome] += 1;
    if (oldest == null || r.selectedAt < oldest) oldest = r.selectedAt;
    if (newest == null || r.selectedAt > newest) newest = r.selectedAt;
  }
  return { count: list.length, byOutcome, oldest, newest };
}

const settingsUI = new SettingsUI({
  getCurrent: () => state.config,
  onApply: (cfg) => applyEditedConfig(cfg),
  log: (m, level) => logEvent(m, level),
  // issue #282: OBS WebSocketパスワードだけはdraft configを経由せずsecret storeへ直接書く
  // (src/settings-ui.js のコンストラクタのコメント参照)。Browser版ではIPC面が無いので未接続のまま。
  onSetSecret: hasElectronConfigService() ? (key, value) => setSecretThroughElectron(key, value) : null,
  onSecretStatus: hasElectronConfigService() ? (keys) => secretStatusThroughElectron(keys) : null,
  // issue #245: 設定UI「ニュース」タブから重複排除履歴の件数確認・クリアができるようにする。
  newsHistorySummary: () => ({
    persisted: useElectronNewsHistory,
    news: { ...summarizeHistory(newsHistoryStore), lastSavedAt: newsHistoryPersistence?.lastSavedAt?.() ?? null },
    topics: { ...summarizeHistory(topicHistoryStore), lastSavedAt: topicHistoryPersistence?.lastSavedAt?.() ?? null },
  }),
  onClearNewsHistory: (kind) => {
    if (kind === "topics") topicHistoryStore.clear();
    else newsHistoryStore.clear();
    logEvent(`${kind === "topics" ? "お題" : "ニュース"}の重複排除履歴をクリアしました`);
  },
});

// ---- Runtime ----

appRuntime = new AppRuntime({
  runtimeController,
  factory: createDociaiRuntimeFactory(),
  startTimeoutMs: 8000,
  log: (message, level) => logEvent(message, level),
  deps: {
    runtimeController,
    commentStore,
    newsHistoryStore,
    topicHistoryStore,
    newsScheduleState,
    manualSource,
    platform,
    // issue #257 Phase 2 (#261): Browser版・実IPC未接続の場合はundefinedのまま渡し、
    // CommentSpeechPipelineの既定 (UNAVAILABLE_TRANSLATION_ADAPTER) にフォールバックさせる。
    translationAdapter: hasElectronTranslationService() ? createElectronTranslationAdapter() : undefined,
    log: (message, level = "info") => logEvent(message, level),
    broadcast,
    dispatch: handleResponseAction,
    onSecrets: (secrets) => { state.secrets = secrets; },
    onPersonaChange: () => { renderPersonas(); renderTally(); },
    onSpeechUpdate,
    onScreenChange: () => renderScreenPanel(),
    onMicChange: () => renderMicPanel(),
    isMicBargeInEnabled: () => state.micBargeInEnabled !== false,
    isNewsRuntimeEnabled: () => state.newsRuntimeEnabled !== false,
    isTopicsRuntimeEnabled: () => state.topicsRuntimeEnabled !== false,
    isStreamTopicRuntimeEnabled: () => state.streamTopicRuntimeEnabled !== false,
    onResponseError: (error, persona) => logEvent(`「${persona?.name ?? "不明"}」応答失敗: ${scrub(error.message)}`, "error"),
    onAutomationError: (kind, error) => logEvent(`${kind === "news" ? "ニュース" : "話題"}読み上げ失敗: ${scrub(error.message)}`, "error"),
    onAutomationStart: (kind) => (kind === "news" ? renderNewsPanel() : renderTopicPanel()),
    onAutomationComplete: (kind) => (kind === "news" ? renderNewsPanel() : renderTopicPanel()),
    onNewsRead: ({ persona, item, text, debugText, attribution }) => {
      state.lastDebug = { personaName: `${persona.name} (ニュース)`, debugText, at: new Date() };
      renderDebug();
      appendReply({ persona, text, triggerId: "news", newsTitle: item.title });
      broadcast("reply", { personaId: persona.id, personaName: persona.name, color: personaColor(persona.id), text, time: Date.now() });
      // issue #193: 出典は音声本文へURLを読ませない代わりに、News panel + OBS overlayへ
      // 別途表示する。attributionが空 (candidate自身のURL/名前も取れない) 場合は表示しない。
      if (attribution?.length) {
        state.lastNewsAttribution = { title: item.title, attribution, at: new Date() };
        broadcast("news-attribution", { title: item.title, attribution, time: Date.now() });
      }
      renderNewsPanel();
    },
    onTopicRead: ({ persona, item, text, debugText }) => {
      state.lastDebug = { personaName: `${persona.name} (話題)`, debugText, at: new Date() };
      renderDebug();
      appendReply({ persona, text, triggerId: "topics", topicTitle: item.title });
      broadcast("reply", { personaId: persona.id, personaName: persona.name, color: personaColor(persona.id), text, time: Date.now() });
      renderTopicPanel();
    },
    onSourceStatus: (_id, status) => { state.twitchStatus = status; renderTwitchChatStatus(); },
    onSourceError: (error) => logEvent(`コメントsourceを開始できません: ${scrub(error.message)}`, "error"),
    // Issue #177: production EventSub-triggered actions (src/app/runtime-factory.js's
    // eventTriggerRunner). `onEventTriggerAction` mirrors `dispatch` (`handleResponseAction`) above
    // one layer down (ActionRunner's own `action-*` event names, never the `response-*` ones
    // handleResponseAction already switches on) — only the failure-shaped ones are logged here, so
    // an operator sees a production event-trigger error in the same system log a comment-trigger
    // error already reaches, without a second on-screen affordance for this issue's scope.
    onEventTriggerAction: (action) => {
      if (action.type === "action-error") logEvent(`event trigger action失敗 (${action.triggerId}): ${scrub(action.error?.message ?? "unknown error")}`, "error");
      if (action.type === "action-fallback") logEvent(`event trigger action fallback (${action.triggerId}): ${action.reason}`, "warn");
      if (action.type === "action-warning") logEvent(`event trigger action警告 (${action.triggerId}): ${action.message}`, "warn");
    },
    // `deriveSimulationStatus()`/the `EventHistoryStore` are #96's own real, already-tested pieces —
    // reused here unchanged (never re-derived) so a production event's history entry uses the exact
    // same "pending -> handled/skipped/failed" status derivation a simulation run already gets. The
    // entry is recorded here (idempotent by `(context, event.id)` — see EventHistoryStore.
    // recordProduction()'s own doc comment) rather than relying solely on EventHistoryView's own
    // lazy, tab-open-triggered subscription, so a production trigger's result is captured even if
    // the operator never opens the Event History tab.
    onEventTriggerResult: (published, result) => {
      const store = twitchOverviewApp?.historyStore;
      if (!store) return;
      const entry = store.recordProduction(published);
      if (!entry) return;
      store.updateStatus(entry.id, { status: deriveSimulationStatus(result), trace: result, promptPreviews: [] });
      renderIntegrationHealth();
    },
  },
});

// ---- 起動 ----

function bindUI() {
  const elements = new ElementRegistry(document, {
    loadServer: "#btn-load-server", loadFile: "#btn-load-file", fileInput: "#file-input", settings: "#btn-settings",
    integrationsOpen: "#btn-integrations-open", integrationsOpenPanel: "#btn-integrations-open-panel",
    twitchOverviewOpen: "#btn-twitch-overview-open",
    modelManagerOpen: "#btn-model-manager-open",
    commentForm: "#comment-form", commentText: "#comment-text", commentAuthor: "#comment-author",
    speechStop: "#btn-speech-stop", speechResume: "#btn-speech-resume", speechSkip: "#btn-speech-skip", speechClear: "#btn-speech-clear",
    micStart: "#btn-mic-start", micStop: "#btn-mic-stop", micBargeIn: "#chk-mic-bargein", screenStart: "#btn-screen-start", screenStop: "#btn-screen-stop", screenRead: "#btn-screen-read",
    screenSourceRefresh: "#btn-screen-source-refresh", screenSourceSelect: "#screen-source-select",
    newsRead: "#btn-news-read", newsGenerate: "#btn-news-generate", topicRead: "#btn-topic-read", topicGenerate: "#btn-topic-generate", newsEnabled: "#chk-news-enabled", topicsEnabled: "#chk-topics-enabled", streamTopicEnabled: "#chk-stream-topic-enabled", streamTopicRefresh: "#btn-stream-topic-refresh", twitchReconnect: "#btn-twitch-reconnect",
  });
  const actions = createAppActions({
    appRuntime,
    runtimeController,
    store: appStore,
    manualSource,
    settingsUI,
    platform,
    getScreenSources: () => screenSources,
    log: (m, level) => logEvent(m, level),
    scrub,
    loadServer: loadCurrentConfig,
    loadFile: loadFromFile,
    applyLoadedConfig,
    reportConfigError,
    // integrationPanel/diagnosticExportDialog are constructed below (their constructors need
    // actions.integrationAction), so actions can only reach them through these getters.
    getIntegrationPanel: () => integrationPanel,
    getDiagnosticExportDialog: () => diagnosticExportDialog,
    getTwitchOverviewApp: () => twitchOverviewApp,
    getModelManagerApp: () => modelManagerApp,
    render: { mic: renderMicPanel, screen: renderScreenPanel, screenSources: renderScreenSources, news: renderNewsPanel, topics: renderTopicPanel, streamTopic: renderStreamTopicPanel, twitchStatus: renderTwitchChatStatus, timed: refreshTimedPanels },
  });
  diagnosticExportDialog = new DiagnosticExportDialog(document.querySelector("#diagnostic-export-dialog"), { document, onStatus: (status) => logEvent(`診断エクスポート: ${status}`) });
  integrationPanel = new IntegrationPanel(document.querySelector("#integration-health-dialog"), {
    document,
    summaryRoot: document.querySelector("#integration-health-summary"),
    miniRoot: document.querySelector("#integration-health-mini-list"),
    onAction: actions.integrationAction,
    onNotify: renderIntegrationNotice,
    onExport: () => diagnosticExportDialog.open(integrationPanel.exportPayload({ build: "web" })),
  });
  modelManagerApp = new ModelManagerApp(document.querySelector("#model-manager-dialog"), {});
  twitchOverviewApp = new TwitchOverviewApp(document.querySelector("#twitch-overview-dialog"), {
    document,
    onOpenSettings: () => settingsUI.open(),
    // Issue #95: the Event Rule editor's save button goes through this SAME applyEditedConfig()
    // (processConfig -> validateConfig -> saveToServer -> applyLoadedConfig) every other settings
    // section already uses — see applyEditedConfig's own call site just above for the identical
    // wiring into SettingsUI's onApply.
    getConfig: () => state.config,
    onApplyConfig: (cfg) => applyEditedConfig(cfg),
    log: (m, level) => logEvent(m, level),
  });
  renderTwitchOverviewContext();
  return bindConsoleUI(elements, actions);
}

function refreshTimedPanels() {
  if (appRuntime.getComponent("personaRouter")) renderPersonas();
  if (appRuntime.getComponent("screenContext")?.summary) renderScreenPanel();
  if (state.twitchStatus?.nextRetryAt) renderTwitchChatStatus();
  if (appRuntime.getComponent("streamTopicTracker")) renderStreamTopicPanel();
}

function boot() {
  const unbindUI = bindUI();
  commentStore.onChange(renderComments);
  renderAll();
  setupUpdateStatus();
  setupTranslationModelHealth();
  const disconnectCaptionPanel = setupCaptionPanel();
  logEvent("dociai 操作卓を起動しました。設定を読み込んでください");
  // issue #245: 永続化された履歴snapshotを読み上げpipeline開始前に復元する。
  // pipelineはconfig読込後にしか動かないので、loadCurrentConfigより先にchainする。
  // localStorage版はconstruction時に同期復元済みでpreloadSnapshotを持たないので即resolve。
  Promise.all([newsHistoryPersistence?.preloadSnapshot?.() ?? null, topicHistoryPersistence?.preloadSnapshot?.() ?? null])
    .then(([newsSnapshot, topicsSnapshot]) => {
      if (newsSnapshot && Array.isArray(newsSnapshot.records) && typeof newsHistoryStore.restoreSnapshot === "function") newsHistoryStore.restoreSnapshot(newsSnapshot.records);
      if (topicsSnapshot && Array.isArray(topicsSnapshot.records) && typeof topicHistoryStore.restoreSnapshot === "function") topicHistoryStore.restoreSnapshot(topicsSnapshot.records);
      // issue #245: 破損fileを退避して空履歴で継続した場合はUIへ警告を出す。
      if (newsSnapshot?.recovered) logEvent("ニュース履歴ファイルが破損していたため退避し、空の履歴で継続します", "warn");
      if (topicsSnapshot?.recovered) logEvent("お題履歴ファイルが破損していたため退避し、空の履歴で継続します", "warn");
    })
    .catch(() => {})
    .then(() => loadCurrentConfig())
    .then(applyLoadedConfig)
    .catch((e) => logEvent(`自動読込は見送り: ${scrub(e.message)}`, "warn"));
  addEventListener("pagehide", () => {
    unbindUI();
    disconnectCaptionPanel();
    integrationPanel?.dispose();
    twitchOverviewApp?.dispose();
    obsBridge.dispose();
    void appRuntime.dispose("window unloaded");
  }, { once: true });
  addEventListener("beforeunload", (event) => { if (settingsUI.dirty) event.preventDefault(); });
}

boot();
