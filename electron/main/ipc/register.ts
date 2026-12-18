import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../shared/ipc-channels";
import { toPublicError, PublicIpcError } from "../../shared/errors";
import type { Result, ShowItemKind, WindowRole } from "../../shared/ipc-contract";
import { expectExternalHttpsUrl, expectNoInput, expectRecord, expectString } from "../../shared/validation";
import { assertTrustedSender } from "./guard";
import { getWindowRole } from "../window-roles";
import { openAllowedExternalUrl } from "../security/navigation";
import type { AppPaths } from "../paths";
import { ConfigRepository } from "../config/config-repository";
import type { SecretStore } from "../../shared/secret-contract";
import { parseSecretKey } from "../secrets/secret-keys";
import { AiService } from "../services/ai/ai-service";
import type { AiChatInput, AiMessage } from "../../shared/services/ai-contract";
import { FeedService } from "../services/feeds/feed-service";
import { TopicService } from "../services/topics/topic-service";
import type { NewsSourceService } from "../services/news/news-source-service";
import type { NewsSearchService } from "../services/news/news-search-service";
import type { WikipediaService } from "../services/news/wikipedia-service";
import type { FeedFetchInput } from "../../shared/services/feed-contract";
import type { SpeechBackendService } from "../services/speech/speech-backend-service";
import type { TwitchChatService } from "../services/twitch/twitch-chat-service";
import type { ShortcutService } from "../services/shortcut-service";
import type { CaptureService } from "../services/capture/capture-service";
import type { BuildInfo } from "../../shared/build-info";
import type { ModelManagerSnapshotService } from "../services/local-llm/model-manager-snapshot-service";
import type { LocalLlmService } from "../services/local-llm/local-llm-service";
import { LOCAL_LLM_GENERATION_EVENT_TYPE } from "../../shared/local-llm/events";
import { parseRuntimeGenerateInput, parseRuntimeLoadInput, parseRuntimeUnloadInput } from "./local-llm-runtime-input";
import type { ModelRepository } from "../services/local-llm/models/model-repository";
import type { DownloadStartInput, ModelLicense } from "../../shared/local-llm/model-contract";
import type { TranslationService } from "../services/translation/translation-service";
import type { TranslationModelRepository } from "../services/translation/translation-model-repository";
import { requestMetadata, parseTranslateInput } from "./translation-input";
import { parseCaptionTestInput } from "./caption-input";
import type { CaptionSession } from "../services/captions/caption-session";
import { readCaptionsConfig } from "../services/captions/captions-config";
import { probeNativeRuntime } from "../services/translation/native-runtime-probe";
import type { StreamEventBus } from "../services/stream-events/stream-event-bus";
import { NewsHistoryRepository, validateNewsHistorySaveInput } from "../services/news/news-history-repository";
import type { TwitchComposition } from "../services/twitch/twitch-composition";
import type { UpdateService } from "../services/update/update-service";
import type { OverlayAssetService } from "../services/overlay-assets/overlay-asset-service";
import type { OverlayAssetUrlResolver } from "../services/overlay-assets/overlay-asset-url-resolver";

type WindowController = ReturnType<typeof import("../windows").createWindowController>;
type RegisterOptions = { controller: WindowController; paths: AppPaths; configRepository: ConfigRepository; secretStore: SecretStore; aiService: AiService; feedService: FeedService; newsSourceService: NewsSourceService; newsSearchService: NewsSearchService; wikipediaService: WikipediaService; topicService: TopicService; speechService: SpeechBackendService; twitchService: TwitchChatService; twitchComposition: TwitchComposition; shortcutService: ShortcutService; captureService: CaptureService; modelRepository: ModelRepository; modelManagerSnapshots?: ModelManagerSnapshotService; localLlmRuntime?: LocalLlmService; localLlmIdleCountdown?: { deadlineMs: number | null; idleTimeoutMs: number; touch(): void }; emitToConsole?: (type: string, payload: unknown) => void; translationService: TranslationService; translationModelRepository: TranslationModelRepository; captionSession: CaptionSession; overlayAssetService: OverlayAssetService | null; overlayAssetUrlResolver: OverlayAssetUrlResolver | null; streamEventBus: StreamEventBus; updateService: UpdateService; buildInfo: BuildInfo; devServerUrl?: string };
type Handler<T> = (event: IpcMainInvokeEvent, input: unknown) => Promise<T> | T;

function parseAiMessages(value: unknown): AiMessage[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw new PublicIpcError("INVALID_INPUT", "messagesは1〜64件の配列で指定してください");
  return value.map((raw) => {
    const message = expectRecord(raw, "AI message");
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") throw new PublicIpcError("INVALID_INPUT", "message roleが不正です");
    if (!("content" in message)) throw new PublicIpcError("INVALID_INPUT", "message contentが必要です");
    return { role: message.role, content: message.content };
  });
}

function parseOptionalFeatures(input: unknown): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  const payload = expectRecord(input, "Twitch auth request");
  if (payload.features === undefined) return undefined;
  if (!Array.isArray(payload.features) || payload.features.length > 16 || !payload.features.every((entry) => typeof entry === "string")) throw new PublicIpcError("INVALID_INPUT", "featuresは文字列配列で指定してください");
  return payload.features as string[];
}

function sourceIndex(payload: Record<string, unknown>): number {
  if (typeof payload.sourceIndex !== "number" || !Number.isSafeInteger(payload.sourceIndex) || payload.sourceIndex < 0 || payload.sourceIndex > 1_000) throw new PublicIpcError("INVALID_INPUT", "sourceIndexが不正です");
  return payload.sourceIndex;
}

// 記事URLはRSS配信元によってhttpのままの場合もあるため、expectExternalHttpsUrl (外部URLを
// 直接開く用、https限定) は使わない。実際のSSRF/private-IP/redirect安全性は
// NewsSourceService -> SafeHttpClient側が担保する — ここではIPC入力の形だけを検査する。
function articleUrl(payload: Record<string, unknown>): string {
  const value = expectString(payload.url, "url", 2_048);
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) throw new Error("unsupported protocol");
  } catch {
    throw new PublicIpcError("INVALID_INPUT", "urlが不正です");
  }
  return value;
}

function parseModelLicense(value: unknown): ModelLicense {
  const record = expectRecord(value, "license");
  if (typeof record.id !== "string" || !record.id) throw new PublicIpcError("INVALID_INPUT", "license.idが必要です");
  if (typeof record.name !== "string" || !record.name) throw new PublicIpcError("INVALID_INPUT", "license.nameが必要です");
  if (record.url !== undefined && typeof record.url !== "string") throw new PublicIpcError("INVALID_INPUT", "license.urlが不正です");
  return { id: record.id, name: record.name, ...(typeof record.url === "string" ? { url: record.url } : {}) };
}

function parseDownloadStartInput(value: unknown): DownloadStartInput {
  const payload = expectRecord(value, "download start");
  const licenseAccepted = payload.licenseAccepted === true;
  if (payload.kind === "catalog") {
    return { kind: "catalog", catalogModelId: expectString(payload.catalogModelId, "catalogModelId", 256), licenseAccepted };
  }
  if (payload.kind === "huggingface") {
    if (typeof payload.expectedSizeBytes !== "number" || !Number.isFinite(payload.expectedSizeBytes) || payload.expectedSizeBytes <= 0) throw new PublicIpcError("INVALID_INPUT", "expectedSizeBytesが不正です");
    if (payload.expectedSha256 !== undefined && typeof payload.expectedSha256 !== "string") throw new PublicIpcError("INVALID_INPUT", "expectedSha256が不正です");
    return {
      kind: "huggingface",
      repo: expectString(payload.repo, "repo", 256),
      revision: expectString(payload.revision, "revision", 256),
      filename: expectString(payload.filename, "filename", 256),
      displayName: expectString(payload.displayName, "displayName", 256),
      expectedSizeBytes: payload.expectedSizeBytes,
      ...(typeof payload.expectedSha256 === "string" ? { expectedSha256: payload.expectedSha256 } : {}),
      license: parseModelLicense(payload.license),
      licenseAccepted,
    };
  }
  throw new PublicIpcError("INVALID_INPUT", "download start kindが不正です");
}

function register<T>(channel: string, handler: Handler<T>, options: RegisterOptions, roles: WindowRole[] = ["console"]): void {
  ipcMain.handle(channel, async (event, input): Promise<Result<T>> => {
    try {
      assertTrustedSender(event, options.devServerUrl, roles);
      return { ok: true, value: await handler(event, input) };
    } catch (error) {
      return { ok: false, error: toPublicError(error) };
    }
  });
}

export function registerIpcHandlers(options: RegisterOptions): () => void {
  const overlayAssets = (): OverlayAssetService => { if (!options.overlayAssetService) throw new PublicIpcError("UNAVAILABLE", "overlay asset機能を初期化できませんでした"); return options.overlayAssetService; };
  const overlayAssetUrls = (): OverlayAssetUrlResolver => { if (!options.overlayAssetUrlResolver) throw new PublicIpcError("UNAVAILABLE", "overlay asset再生機能を初期化できませんでした"); return options.overlayAssetUrlResolver; };
  const applyCaptionsSecretChange = async (key: string): Promise<void> => {
    if (key !== "captions.obs.password") return;
    const loaded = await options.configRepository.getPublic();
    await options.captionSession.applyConfig(readCaptionsConfig(loaded.config));
  };
  register(CHANNELS.PLATFORM_GET_INFO, (event, input) => {
    expectNoInput(input);
    return { runtime: "electron", platform: process.platform, arch: process.arch, appVersion: require("electron").app.getVersion(), isPackaged: require("electron").app.isPackaged, buildInfo: options.buildInfo };
  }, options);
  register(CHANNELS.CONFIG_GET, (event, input) => { expectNoInput(input); return options.configRepository.getPublic(); }, options);
  register(CHANNELS.CONFIG_SAVE, async (event, input) => {
    const payload = expectRecord(input, "config save");
    const config = expectRecord(payload.config, "config");
    if (payload.expectedRevision !== undefined && typeof payload.expectedRevision !== "string") throw new PublicIpcError("INVALID_INPUT", "expectedRevisionが不正です");
    const saved = await options.configRepository.save(config, payload.expectedRevision as string | undefined);
    options.shortcutService.sync((config.triggers ?? {}) as Record<string, unknown>);
    const context = config.context && typeof config.context === "object" && !Array.isArray(config.context) ? config.context as Record<string, unknown> : {};
    const screenCapture = context.screenCapture && typeof context.screenCapture === "object" && !Array.isArray(context.screenCapture) ? context.screenCapture as Record<string, unknown> : {};
    options.captureService.setPreferredSourceName(screenCapture.sourceName);
    // 英語CC (issue #282) も shortcutService.sync / captureService.setPreferredSourceName と同じく
    // 保存即時反映する。enabledをOFFにしたらこの場で停止し、OBS接続先やpolicyの変更もここで効く。
    await options.captionSession.applyConfig(readCaptionsConfig(config));
    return saved;
  }, options);
  register(CHANNELS.CONFIG_IMPORT_LEGACY, async (event, input) => {
    const payload = input === undefined || input === null ? {} : expectRecord(input, "legacy import");
    const preview = await options.configRepository.previewLegacy();
    if (payload.confirm !== true) return { imported: false, secretKeys: preview.secretEntries.map((entry) => entry.key) };
    for (const entry of preview.secretEntries) await options.secretStore.set(parseSecretKey(entry.key), entry.value);
    const current = await options.configRepository.getPublic();
    const saved = await options.configRepository.save(preview.config, current.revision);
    options.shortcutService.sync((preview.config.triggers ?? {}) as Record<string, unknown>);
    const context = preview.config.context && typeof preview.config.context === "object" && !Array.isArray(preview.config.context) ? preview.config.context as Record<string, unknown> : {};
    const screenCapture = context.screenCapture && typeof context.screenCapture === "object" && !Array.isArray(context.screenCapture) ? context.screenCapture as Record<string, unknown> : {};
    options.captureService.setPreferredSourceName(screenCapture.sourceName);
    await options.captionSession.applyConfig(readCaptionsConfig(preview.config));
    return { imported: true, secretKeys: preview.secretEntries.map((entry) => entry.key), revision: saved.revision };
  }, options);
  register(CHANNELS.SECRET_STATUS, (event, input) => {
    if (input !== undefined && input !== null && !Array.isArray(input)) throw new PublicIpcError("INVALID_INPUT", "keysは配列で指定してください");
    const keys = (input ?? []) as unknown[];
    return options.secretStore.listStatus(keys.map(parseSecretKey));
  }, options);
  register(CHANNELS.SECRET_SET, async (event, input) => {
    const payload = expectRecord(input, "secret");
    const key = parseSecretKey(payload.key);
    const value = expectString(payload.value, "secret value", 16_384);
    await options.secretStore.set(key, value);
    // issue #282: OBS WebSocketパスワードは (他のsecretと違って) 設定JSONを経由しないため、
    // CONFIG_SAVEのタイミングでは反映されない。ここで再適用しないと、パスワードだけ直しても
    // 認証失敗のまま再接続を繰り返し続ける。
    await applyCaptionsSecretChange(key);
    return { saved: true, persistent: options.secretStore.isPersistentAvailable() };
  }, options);
  register(CHANNELS.SECRET_REMOVE, async (event, input) => {
    const key = parseSecretKey(input);
    await options.secretStore.remove(key);
    await applyCaptionsSecretChange(key);
    return { removed: true };
  }, options);
  register(CHANNELS.AI_CHAT, async (event, input) => {
    const payload = expectRecord(input, "AI request");
    const connectorId = expectString(payload.connectorId, "connectorId", 128);
    const messages = parseAiMessages(payload.messages);
    const optionsValue = payload.options === undefined ? undefined : expectRecord(payload.options, "AI options");
    if (optionsValue && optionsValue.stream !== undefined && typeof optionsValue.stream !== "boolean") throw new PublicIpcError("INVALID_INPUT", "streamが不正です");
    return options.aiService.chat({ connectorId, messages, ...(optionsValue ? { options: optionsValue as AiChatInput["options"] } : {}), ...(typeof payload.requestId === "string" ? { requestId: payload.requestId } : {}), ...(typeof payload.generation === "number" && Number.isSafeInteger(payload.generation) ? { generation: payload.generation } : {}), ...(typeof payload.ownerId === "string" ? { ownerId: payload.ownerId } : {}) });
  }, options);
  register(CHANNELS.AI_WEB_SEARCH, (event, input) => {
    const payload = expectRecord(input, "AI web search");
    const connectorId = expectString(payload.connectorId, "connectorId", 128);
    const query = expectString(payload.query, "query", 500);
    return options.aiService.search({ connectorId, query, ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.AI_CANCEL, (event, input) => ({ cancelled: options.aiService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.FEED_FETCH, (event, input) => {
    const payload = expectRecord(input, "feed request");
    return options.feedService.fetch({ sourceIndex: sourceIndex(payload), ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.FEED_CANCEL, (event, input) => ({ cancelled: options.feedService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.NEWS_ARTICLE_FETCH, (event, input) => {
    const payload = expectRecord(input, "news article request");
    return options.newsSourceService.fetchArticle({ sourceIndex: sourceIndex(payload), url: articleUrl(payload), ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.NEWS_ARTICLE_CANCEL, (event, input) => ({ cancelled: options.newsSourceService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.NEWS_SEARCH_QUERY, (event, input) => {
    const payload = expectRecord(input, "news search request");
    return options.newsSearchService.search({ query: expectString(payload.query, "query", 300), language: typeof payload.language === "string" ? payload.language : undefined, ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.NEWS_SEARCH_CANCEL, (event, input) => ({ cancelled: options.newsSearchService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.WIKIPEDIA_SEARCH, (event, input) => {
    const payload = expectRecord(input, "wikipedia search request");
    return options.wikipediaService.search({ query: expectString(payload.query, "query", 300), language: typeof payload.language === "string" ? payload.language : undefined, ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.WIKIPEDIA_CANCEL, (event, input) => ({ cancelled: options.wikipediaService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.TOPIC_FETCH, (event, input) => {
    const payload = expectRecord(input, "topic request");
    return options.topicService.fetchTopics({ sourceIndex: sourceIndex(payload), ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.TOPIC_COMPLETE, (event, input) => {
    const payload = expectRecord(input, "topic completion");
    return options.topicService.completeTask({ sourceIndex: sourceIndex(payload), taskId: expectString(payload.taskId, "taskId", 256), ...requestMetadata(payload) });
  }, options);
  register(CHANNELS.TOPIC_CANCEL, (event, input) => ({ cancelled: options.topicService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.SPEECH_VOICEVOX_SPEAKERS, (event, input) => options.speechService.voicevox.speakers(input === undefined ? {} : expectRecord(input, "VOICEVOX speakers")), options);
  register(CHANNELS.SPEECH_VOICEVOX_SYNTHESIZE, (event, input) => options.speechService.voicevox.synthesize(expectRecord(input, "VOICEVOX synthesis") as never), options);
  register(CHANNELS.SPEECH_BOUYOMI_TALK, (event, input) => options.speechService.bouyomi.talk(expectRecord(input, "Bouyomi talk") as never), options);
  register(CHANNELS.SPEECH_BOUYOMI_CLEAR, (event, input) => options.speechService.bouyomi.clear(input === undefined ? {} : expectRecord(input, "Bouyomi clear")), options);
  register(CHANNELS.SPEECH_CANCEL, (event, input) => ({ cancelled: options.speechService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.TWITCH_START, (event, input) => options.twitchService.start(expectRecord(input, "Twitch config") as never), options);
  register(CHANNELS.TWITCH_STOP, (event, input) => { expectNoInput(input); return options.twitchService.stop(); }, options);
  register(CHANNELS.TWITCH_RECONNECT, (event, input) => { expectNoInput(input); return { reconnected: options.twitchService.reconnect() }; }, options);
  register(CHANNELS.TWITCH_AUTH_STATUS, (event, input) => { expectNoInput(input); return options.twitchComposition.authOverview; }, options);
  register(CHANNELS.TWITCH_AUTH_START, (event, input) => options.twitchComposition.startInitialAuth(parseOptionalFeatures(input)), options);
  register(CHANNELS.TWITCH_AUTH_CANCEL, (event, input) => { expectNoInput(input); return options.twitchComposition.cancelAuth(); }, options);
  register(CHANNELS.TWITCH_AUTH_UPGRADE_SCOPES, (event, input) => { expectNoInput(input); return options.twitchComposition.startScopeUpgrade(); }, options);
  register(CHANNELS.TWITCH_AUTH_OPEN_VERIFICATION_URI, (event, input) => { expectNoInput(input); return options.twitchComposition.openVerificationUri(); }, options);
  register(CHANNELS.TWITCH_AUTH_SWITCH_ACCOUNT, (event, input) => options.twitchComposition.switchAccount(parseOptionalFeatures(input)), options);
  register(CHANNELS.TWITCH_AUTH_LOGOUT, (event, input) => { expectNoInput(input); return options.twitchComposition.logout(); }, options);
  register(CHANNELS.TWITCH_EVENTSUB_STATUS, (event, input) => { expectNoInput(input); return options.twitchComposition.connectionOverview; }, options);
  register(CHANNELS.TWITCH_EVENTSUB_CONNECT, (event, input) => { expectNoInput(input); return options.twitchComposition.connect(); }, options);
  register(CHANNELS.TWITCH_EVENTSUB_RECONNECT, (event, input) => { expectNoInput(input); return options.twitchComposition.reconnect(); }, options);
  register(CHANNELS.TWITCH_EVENTSUB_STOP, (event, input) => { expectNoInput(input); return options.twitchComposition.stop(); }, options);
  register(CHANNELS.TWITCH_SUBSCRIPTIONS_STATUS, (event, input) => { expectNoInput(input); return options.twitchComposition.subscriptionsOverview; }, options);
  register(CHANNELS.TWITCH_REWARDS_LIST, (event, input) => { expectNoInput(input); return options.twitchComposition.listCustomRewards(); }, options);
  register(CHANNELS.WINDOW_OBS_OPEN, (event, input) => { expectNoInput(input); options.controller.openObsWindow(); return { opened: true }; }, options);
  register(CHANNELS.WINDOW_OBS_CLOSE, (event, input) => { expectNoInput(input); options.controller.closeObsWindow(); return { closed: true }; }, options);
  register(CHANNELS.WINDOW_STATE_GET, (event, input) => {
    expectNoInput(input);
    const windows = options.controller.getWindows();
    return { consoleOpen: Boolean(windows.console && !windows.console.isDestroyed()), obsOpen: Boolean(windows.obs && !windows.obs.isDestroyed()) };
  }, options);
  register(CHANNELS.SYSTEM_OPEN_EXTERNAL, async (event, input) => {
    const url = expectExternalHttpsUrl(input);
    return openAllowedExternalUrl(url.toString());
  }, options);
  register(CHANNELS.SYSTEM_SHOW_ITEM, (event, input) => {
    const kind = expectString(input, "kind") as ShowItemKind;
    const target = { logs: options.paths.logsDir, models: options.paths.modelsDir, config: options.paths.configRepositoryFile }[kind];
    if (!target) throw new PublicIpcError("INVALID_INPUT", "show item kindが不正です");
    require("electron").shell.showItemInFolder(target);
    return { shown: true };
  }, options);
  register(CHANNELS.SHORTCUT_STATUS, (event, input) => { expectNoInput(input); return options.shortcutService.status(); }, options);
  register(CHANNELS.CAPTURE_LIST_SOURCES, (event, input) => { expectNoInput(input); return options.captureService.listSources(); }, options);
  register(CHANNELS.CAPTURE_SELECT_SOURCE, async (event, input) => {
    const payload = expectRecord(input, "capture source");
    const id = payload.id === undefined ? undefined : expectString(payload.id, "source id", 512);
    const name = payload.name === undefined ? undefined : expectString(payload.name, "source name", 256);
    if (!id && !name) throw new PublicIpcError("INVALID_INPUT", "source idまたはnameが必要です");
    return options.captureService.selectSource({ ...(id ? { id } : {}), ...(name ? { name } : {}) });
  }, options);
  register(CHANNELS.CAPTURE_STATUS, (event, input) => { expectNoInput(input); return options.captureService.status(); }, options);
  register(CHANNELS.LOCAL_LLM_CATALOG_LIST, (event, input) => { expectNoInput(input); return options.modelRepository.listCatalog(); }, options);
  register(CHANNELS.LOCAL_LLM_INSTALLED_LIST, (event, input) => { expectNoInput(input); return options.modelRepository.listInstalled(); }, options);
  register(CHANNELS.LOCAL_LLM_INSTALLED_GET, async (event, input) => ({ model: await options.modelRepository.getInstalled(expectString(input, "modelId", 256)) }), options);
  register(CHANNELS.LOCAL_LLM_IMPORT_BEGIN, (event, input) => { expectNoInput(input); return options.modelRepository.beginImport(); }, options);
  register(CHANNELS.LOCAL_LLM_IMPORT_COMMIT, (event, input) => options.modelRepository.commitImport(expectString(input, "import token", 256)), options);
  register(CHANNELS.LOCAL_LLM_IMPORT_CANCEL, (event, input) => ({ cancelled: options.modelRepository.cancelImport(expectString(input, "import token", 256)) }), options);
  register(CHANNELS.LOCAL_LLM_DOWNLOAD_START, (event, input) => options.modelRepository.startDownload(parseDownloadStartInput(input)), options);
  register(CHANNELS.LOCAL_LLM_DOWNLOAD_CANCEL, async (event, input) => {
    const payload = expectRecord(input, "download cancel");
    const jobId = expectString(payload.jobId, "jobId", 256);
    if (payload.deletePartial !== undefined && typeof payload.deletePartial !== "boolean") throw new PublicIpcError("INVALID_INPUT", "deletePartialが不正です");
    return { cancelled: await options.modelRepository.cancelDownload(jobId, payload.deletePartial as boolean | undefined) };
  }, options);
  register(CHANNELS.LOCAL_LLM_DOWNLOAD_RETRY, (event, input) => options.modelRepository.retryDownload(expectString(input, "jobId", 256)), options);
  register(CHANNELS.LOCAL_LLM_DOWNLOAD_LIST, async (event, input) => { expectNoInput(input); return { jobs: await options.modelRepository.listDownloads() }; }, options);
  register(CHANNELS.LOCAL_LLM_DOWNLOAD_STATUS, async (event, input) => ({ job: await options.modelRepository.getDownload(expectString(input, "jobId", 256)) }), options);
  // #77 removal/repair. preview/scan issue short-lived confirm tokens and never mutate;
  // apply endpoints re-validate everything server-side, so the renderer can never drive a
  // destructive operation directly — the worst a malformed input produces is a rejected token.
  register(CHANNELS.LOCAL_LLM_REMOVE_PREVIEW, (event, input) => options.modelRepository.previewModelRemoval(expectString(input, "modelId", 256)), options);
  register(CHANNELS.LOCAL_LLM_REMOVE_APPLY, (event, input) => {
    const payload = expectRecord(input, "removal apply input");
    return options.modelRepository.applyModelRemoval({
      modelId: expectString(payload.modelId, "modelId", 256),
      confirmToken: expectString(payload.confirmToken, "confirmToken", 256),
      ...(payload.force === true ? { force: true } : {}),
    });
  }, options);
  register(CHANNELS.LOCAL_LLM_REPAIR_SCAN, (event, input) => {
    if (input === undefined || input === null) return options.modelRepository.scanRepair();
    const payload = expectRecord(input, "repair scan options");
    return options.modelRepository.scanRepair({ verifyHashes: payload.verifyHashes !== false });
  }, options);
  register(CHANNELS.LOCAL_LLM_REPAIR_APPLY, (event, input) => {
    const payload = expectRecord(input, "repair apply input");
    if (!Array.isArray(payload.issueIds) || payload.issueIds.length > 256 || !payload.issueIds.every((id) => typeof id === "string" && id.length <= 64)) {
      throw new PublicIpcError("INVALID_INPUT", "issueIdsは文字列配列で指定してください");
    }
    return options.modelRepository.applyRepair({ confirmToken: expectString(payload.confirmToken, "confirmToken", 256), issueIds: payload.issueIds as string[] });
  }, options);
  register(CHANNELS.LOCAL_LLM_QUARANTINE_LIST, async (event, input) => { expectNoInput(input); return { entries: await options.modelRepository.listQuarantine() }; }, options);
  register(CHANNELS.LOCAL_LLM_QUARANTINE_RESTORE, (event, input) => options.modelRepository.restoreQuarantine(expectString(input, "quarantineId", 256)), options);
  register(CHANNELS.LOCAL_LLM_QUARANTINE_PURGE, (event, input) => options.modelRepository.purgeQuarantine(expectString(input, "quarantineId", 256)), options);
  register(CHANNELS.LOCAL_LLM_MODEL_MANAGER_SNAPSHOT, async (event, input) => {
    expectNoInput(input);
    if (!options.modelManagerSnapshots) throw new PublicIpcError("UNAVAILABLE", "model manager snapshot service is not available");
    return options.modelManagerSnapshots.buildSnapshot();
  }, options);
  // #45/#48 runtime wiring: the inference service itself is main-only; the renderer sees
  // capabilities/state plus load/unload/generate/cancel. generate() streams out-of-band via
  // LOCAL_LLM_GENERATION_EVENT_TYPE events keyed by requestId — the invoke returns as soon as
  // the request is accepted, never after completion, so a long generation cannot pin the IPC.
  const requireRuntime = () => {
    if (!options.localLlmRuntime) throw new PublicIpcError("UNAVAILABLE", "local LLM runtime is not available");
    return options.localLlmRuntime;
  };
  register(CHANNELS.LOCAL_LLM_RUNTIME_CAPABILITIES, (event, input) => {
    expectNoInput(input);
    const runtime = requireRuntime();
    // initialize() is a capability probe only (never loads a model) and is idempotent — safe
    // to re-enter from a renderer refetch.
    return runtime.initialize().then(() => runtime.getCapabilities());
  }, options);
  register(CHANNELS.LOCAL_LLM_RUNTIME_STATE, (event, input) => {
    expectNoInput(input);
    const state = requireRuntime().getState();
    // #49 idle countdown: the countdown is owned by the wiring layer's IdleUnloadController, not
    // the service — merge it into the state response as an additive field so the runtime view can
    // render "あとN秒でunload" without a second round-trip. `deadlineMs: null` = countdown not armed.
    const idle = options.localLlmIdleCountdown;
    return { ...state, idle: idle ? { timeoutMs: idle.idleTimeoutMs, deadlineMs: idle.deadlineMs } : null };
  }, options);
  // "keep loaded" — resets the countdown (touch). Returns the fresh deadline so the renderer can
  // update immediately instead of waiting for the next refresh.
  register(CHANNELS.LOCAL_LLM_RUNTIME_KEEP_LOADED, (event, input) => {
    expectNoInput(input);
    const idle = options.localLlmIdleCountdown;
    if (!idle) throw new PublicIpcError("UNAVAILABLE", "idle unload countdown is not available");
    idle.touch();
    return { deadlineMs: idle.deadlineMs };
  }, options);
  register(CHANNELS.LOCAL_LLM_RUNTIME_LOAD, async (event, input) => {
    const runtime = requireRuntime();
    try {
      return await runtime.load(parseRuntimeLoadInput(input), runtime.createRequestContext("console"));
    } finally {
      options.modelManagerSnapshots?.notifyChanged("discrete");
    }
  }, options);
  register(CHANNELS.LOCAL_LLM_RUNTIME_UNLOAD, async (event, input) => {
    const runtime = requireRuntime();
    try {
      return await runtime.unload(parseRuntimeUnloadInput(input), runtime.createRequestContext("console"));
    } finally {
      options.modelManagerSnapshots?.notifyChanged("discrete");
    }
  }, options);
  register(CHANNELS.LOCAL_LLM_RUNTIME_GENERATE, async (event, input) => {
    const generateInput = parseRuntimeGenerateInput(input);
    const runtime = requireRuntime();
    const requestId = crypto.randomUUID();
    const context = runtime.createRequestContext("console", requestId);
    const stream = runtime.generate(generateInput, context);
    // fire-and-forget drain: forward every event to the console; terminal events end the
    // stream per the service contract. Errors here are already shaped as generation "error"
    // events by the service — a drain-level throw can only mean a service bug, so swallow it
    // into the stream as a terminal error rather than leaking an unhandled rejection.
    void (async () => {
      try {
        for await (const generationEvent of stream) options.emitToConsole?.(LOCAL_LLM_GENERATION_EVENT_TYPE, generationEvent);
      } catch {
        // the service contract guarantees a terminal event inside the stream itself; reaching
        // here means the iterable broke it, which nothing can meaningfully recover over IPC.
      } finally {
        options.modelManagerSnapshots?.notifyChanged("discrete");
      }
    })();
    return { requestId };
  }, options);
  register(CHANNELS.LOCAL_LLM_RUNTIME_CANCEL, (event, input) => ({ cancelled: requireRuntime().cancel(expectString(input, "requestId", 256)) }), options);
  // #48 token budget: exact token counting under the resident model's tokenizer. The 200k-char
  // cap bounds the synchronous CPU cost of tokenize() in the main process; prompts in practice
  // are two orders of magnitude smaller. `tokens: null` (no resident model) is a normal response,
  // not an error — the renderer's trimmer falls back to character approximation.
  register(CHANNELS.LOCAL_LLM_RUNTIME_TOKENIZE, (event, input) => ({ tokens: requireRuntime().tokenize(expectString(input, "text", 200_000)) }), options);
  register(CHANNELS.TRANSLATION_TRANSLATE, (event, input) => options.translationService.translate(parseTranslateInput(input)), options);
  register(CHANNELS.TRANSLATION_CANCEL, (event, input) => ({ cancelled: options.translationService.cancel(expectString(input, "requestId", 256)) }), options);
  register(CHANNELS.TRANSLATION_STATUS, (event, input) => { expectNoInput(input); return options.translationService.status(); }, options);
  // issue #267: a real onnxruntime-node load-proof, intentionally separate from
  // TRANSLATION_STATUS above (see native-runtime-probe.ts's header comment for why this
  // permanently dlopens the native binary and must not be called from renderer production code —
  // only scripts/release/smoke-packaged.mjs's packaged-app CI check calls this today).
  register(CHANNELS.TRANSLATION_RUNTIME_PROBE, (event, input) => { expectNoInput(input); return probeNativeRuntime(); }, options);
  // worker_thread版probe: translation-runtime-client.tsのprobeTranslationWorker()が、モデルを
  // ロードせずにworkerを起動してping/pongを往復する。rendererの本番コードからは呼ばれず、
  // smoke-packaged.mjsのpackaged CI検証専用 (issue #267のnative probeと同じ位置づけ)。
  register(CHANNELS.TRANSLATION_WORKER_PROBE, (event, input) => { expectNoInput(input); return options.translationService.probeWorker(); }, options);
  // 実際のコメントが届く前にモデルロード(~22秒)を終わらせておくためのfire-and-forget呼び出し
  // (boot.js側)。translationService.warmUp()自体が失敗を飲み込むため、ここも{warmedUp:true}を
  // 返すだけで失敗をrejectしない — 呼び出し元は結果を待たない設計。
  register(CHANNELS.TRANSLATION_WARM_UP, async (event, input) => { expectNoInput(input); await options.translationService.warmUp(); return { warmedUp: true }; }, options);
  register(CHANNELS.TRANSLATION_MODEL_STATUS, (event, input) => { expectNoInput(input); return options.translationModelRepository.status(); }, options);
  register(CHANNELS.TRANSLATION_MODEL_INSTALL, (event, input) => { expectNoInput(input); return options.translationModelRepository.install(); }, options);
  register(CHANNELS.TRANSLATION_MODEL_INSTALL_CANCEL, (event, input) => { expectNoInput(input); return { cancelled: options.translationModelRepository.cancelInstall() }; }, options);
  register(CHANNELS.TRANSLATION_MODEL_DELETE, (event, input) => { expectNoInput(input); return options.translationModelRepository.delete(); }, options);
  // 英語CC (issue #282)。Rendererへ公開するのはこの5操作だけで、OBSパスワード・session token・
  // 任意のWebSocket URL・任意の実行ファイル引数はどれも渡せない (CaptionStatus自体もそれらを含まない)。
  // 操作卓 (console) 専用 — OBS overlay windowから配信内容そのものを止められないようにする。
  register(CHANNELS.CAPTIONS_STATUS, (event, input) => { expectNoInput(input); return options.captionSession.status(); }, options, ["console"]);
  register(CHANNELS.CAPTIONS_OPEN_WORKER, (event, input) => { expectNoInput(input); return options.captionSession.openWorker(); }, options, ["console"]);
  register(CHANNELS.CAPTIONS_START, (event, input) => { expectNoInput(input); return options.captionSession.start(); }, options, ["console"]);
  register(CHANNELS.CAPTIONS_STOP, (event, input) => { expectNoInput(input); return options.captionSession.stop(); }, options, ["console"]);
  register(CHANNELS.CAPTIONS_TEST, (event, input) => options.captionSession.testCaption(parseCaptionTestInput(input).text), options, ["console"]);
  // issue #245: ニュース/topics重複排除履歴の永続化。kindごとに `<userData>/news-history.json` /
  // `topic-history.json` へ snapshot 保存する。renderer の PersistentNewsHistoryStore から
  // 起動時load + mutation時saveで使われる。console window専用 (OBS overlay は読み上げpipelineを持たない)。
  const newsHistoryRepoFor = (kind: unknown): NewsHistoryRepository => {
    if (kind !== undefined && kind !== "news" && kind !== "topics") throw new PublicIpcError("INVALID_INPUT", "kindが不正です");
    return new NewsHistoryRepository(kind === "topics" ? options.paths.topicHistoryFile : options.paths.newsHistoryFile);
  };
  register(CHANNELS.NEWS_HISTORY_LOAD, async (event, input) => {
    const payload = input === undefined || input === null ? {} : expectRecord(input, "news history load");
    const loaded = await newsHistoryRepoFor(payload.kind).load();
    return { records: loaded.records, recovered: loaded.recovered, updatedAt: loaded.updatedAt };
  }, options, ["console"]);
  register(CHANNELS.NEWS_HISTORY_SAVE, async (event, input) => {
    const payload = expectRecord(input, "news history save");
    const records = validateNewsHistorySaveInput(payload);
    return newsHistoryRepoFor(payload.kind).save(records);
  }, options, ["console"]);
  register(CHANNELS.STREAM_EVENTS_LIST, (event, input) => {
    const payload = input === undefined || input === null ? {} : expectRecord(input, "stream events list");
    let limit: number | undefined;
    if (payload.limit !== undefined) {
      if (typeof payload.limit !== "number" || !Number.isInteger(payload.limit) || payload.limit < 0 || payload.limit > 10_000) throw new PublicIpcError("INVALID_INPUT", "limitが不正です");
      limit = payload.limit;
    }
    const stats = options.streamEventBus.stats;
    return { events: options.streamEventBus.list(limit), stats: { totalPublished: stats.totalPublished, totalRejected: stats.totalRejected, totalDuplicates: stats.totalDuplicates, listenerCount: stats.listenerCount } };
  }, options, ["console", "obs"]);
  // Issue #96: "clear history対象を確認dialogで選択" — restricted to the "console" role only (the
  // operator-facing Event History UI lives in the main window; the OBS overlay window has no
  // business clearing the shared replay buffer other windows may still want to snapshot).
  register(CHANNELS.STREAM_EVENTS_CLEAR, (event, input) => {
    expectNoInput(input);
    options.streamEventBus.clearHistory();
    return { cleared: true };
  }, options, ["console"]);
  register(CHANNELS.OVERLAY_ASSETS_LIST, (event, input) => { expectNoInput(input); return overlayAssets().list(); }, options, ["console", "obs"]);
  register(CHANNELS.OVERLAY_ASSETS_IMPORT, (event, input) => {
    const payload = input === undefined || input === null ? {} : expectRecord(input, "overlay asset import");
    const kind = payload.kind === undefined ? undefined : expectString(payload.kind, "asset kind", 16);
    if (kind !== undefined && kind !== "image" && kind !== "audio") throw new PublicIpcError("INVALID_INPUT", "asset kindが不正です");
    return overlayAssets().import(kind);
  }, options, ["console"]);
  register(CHANNELS.OVERLAY_ASSETS_REMOVE, (event, input) => { const payload = expectRecord(input, "overlay asset remove"); return overlayAssets().remove(payload.assetId); }, options, ["console"]);
  register(CHANNELS.OVERLAY_ASSETS_INSPECT, (event, input) => { const payload = expectRecord(input, "overlay asset inspect"); return overlayAssets().inspect(payload.assetId); }, options, ["console", "obs"]);
  register(CHANNELS.OVERLAY_ASSETS_PLAYBACK_HANDLE, async (event, input) => { const payload = expectRecord(input, "overlay asset playback"); const id = expectString(payload.assetId, "assetId", 64); return overlayAssetUrls().issue(id); }, options, ["console", "obs"]);
  register(CHANNELS.UPDATE_CHECK, (event, input) => { expectNoInput(input); return options.updateService.check(); }, options);
  register(CHANNELS.UPDATE_DOWNLOAD, (event, input) => { expectNoInput(input); return options.updateService.download(); }, options);
  register(CHANNELS.UPDATE_QUIT_AND_INSTALL, (event, input) => { expectNoInput(input); return { installing: options.updateService.quitAndInstall() }; }, options);
  ipcMain.on(CHANNELS.OBS_MESSAGE, (event, message) => {
    try {
      assertTrustedSender(event, options.devServerUrl, ["console", "obs"]);
      if (!message || typeof message !== "object") return;
      const role = getWindowRole(event.sender);
      if (role === "console") options.controller.emitToObs("obs:message", message);
      if (role === "obs") options.controller.emitToConsole("obs:message", message);
    } catch { /* untrusted renderer messages are ignored */ }
  });

  return () => {
    for (const channel of Object.values(CHANNELS)) {
      if (channel !== CHANNELS.APP_EVENT) ipcMain.removeHandler(channel);
    }
    ipcMain.removeAllListeners(CHANNELS.OBS_MESSAGE);
  };
}
