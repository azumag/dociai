import fs from "node:fs/promises";
import path from "node:path";
import { app, desktopCapturer, dialog, globalShortcut, nativeImage, powerMonitor, protocol, safeStorage, session } from "electron";
import { ensureAppPaths, resolveAppPaths } from "./paths";
import { createWindowController } from "./windows";
import { ConfigRepository } from "./config/config-repository";
import { SafeStorageSecretStore } from "./secrets/safe-storage-secret-store";
import { seedAiConnectorConfig } from "./config/seed-ai-connector-config";
import { AiService } from "./services/ai/ai-service";
import { FeedService } from "./services/feeds/feed-service";
import { NewsSourceService } from "./services/news/news-source-service";
import { NewsSearchService } from "./services/news/news-search-service";
import { WikipediaService } from "./services/news/wikipedia-service";
import { TopicService } from "./services/topics/topic-service";
import { installCspPolicy, securityHeaders } from "./security/csp";
import { installPermissionPolicy } from "./security/permissions";
import { registerIpcHandlers } from "./ipc/register";
import { SpeechBackendService } from "./services/speech/speech-backend-service";
import { TwitchChatService } from "./services/twitch/twitch-chat-service";
import { TwitchComposition } from "./services/twitch/twitch-composition";
import { openAllowedExternalUrl } from "./security/navigation";
import { TWITCH_AUTH_EVENT_TYPE, TWITCH_CONNECTION_EVENT_TYPE, TWITCH_RECONNECT_DIAGNOSTIC_EVENT_TYPE, TWITCH_SUBSCRIPTIONS_EVENT_TYPE } from "../shared/twitch/overview-contract";
import { ShortcutService } from "./services/shortcut-service";
import { CaptureService } from "./services/capture/capture-service";
import { installDisplayMediaHandler } from "./services/capture/display-media-handler";
import { ModelRepository } from "./services/local-llm/models/model-repository";
import { ModelManagerSnapshotService } from "./services/local-llm/model-manager-snapshot-service";
import { LocalLlmService } from "./services/local-llm/local-llm-service";
import { IdleUnloadController } from "./services/local-llm/runtime/idle-unload-controller";
import { LOCAL_LLM_LOAD_PROGRESS_EVENT_TYPE } from "../shared/local-llm/events";
import { NativeLoader } from "./services/local-llm/native-loader";
import { HardwareProfileService, createNativeLoaderGpuProbe } from "./services/local-llm/planning/hardware-profile-service";
import { TranslationService } from "./services/translation/translation-service";
import { resolveTranslationWorkerPath } from "./services/translation/translation-runtime-client";
import { TranslationModelRepository } from "./services/translation/translation-model-repository";
import { resolveRuntimeLayout, readBuildInfo } from "./runtime-layout";
import { CaptionSession } from "./services/captions/caption-session";
import { readCaptionsConfig } from "./services/captions/captions-config";
import type { ObsSocketLike } from "./services/captions/obs-websocket-client";
import { CAPTION_STATUS_EVENT_TYPE } from "../shared/services/caption-contract";
import type { SecretKey } from "../shared/secret-contract";
import { StreamEventBus } from "./services/stream-events/stream-event-bus";
import { STREAM_EVENT_APP_EVENT_TYPE } from "../shared/services/stream-event-ipc-contract";
import { UpdateService, type AutoUpdaterLike } from "./services/update/update-service";
import { UPDATE_APP_EVENT_TYPE } from "../shared/services/update-ipc-contract";
import { OverlayAssetService } from "./services/overlay-assets/overlay-asset-service";
import { OverlayAssetUrlResolver } from "./services/overlay-assets/overlay-asset-url-resolver";
// @ts-expect-error JavaScript config core intentionally has no separate declaration build.
import { splitConnectorSecrets } from "../../src/config/config-secrets-split.js";

protocol.registerSchemesAsPrivileged([
  { scheme: "dociai", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: "dociai-asset", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

type JsonRecord = Record<string, unknown>;

function object(value: unknown): JsonRecord { return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {}; }

async function readJsonRecord(file: string): Promise<JsonRecord | null> {
  try { return object(JSON.parse(await fs.readFile(file, "utf8"))); } catch { return null; }
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  let controller: ReturnType<typeof createWindowController> | null = null;
  let quitting = false;
  const logError = (label: string, error: unknown) => console.error(`[dociai:${label}]`, error instanceof Error ? error.stack ?? error.message : String(error));
  process.on("uncaughtException", (error) => logError("uncaught-exception", error));
  process.on("unhandledRejection", (error) => logError("unhandled-rejection", error));

  app.on("second-instance", () => controller?.focusConsole());
  app.on("before-quit", () => { quitting = true; controller?.dispose(); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

  app.whenReady().then(async () => {
    const paths = resolveAppPaths(app.getPath("userData"));
    ensureAppPaths(paths);
    const appPath = app.getAppPath();
    const runtimeLayout = resolveRuntimeLayout({ isPackaged: app.isPackaged, appPath, resourcesPath: process.resourcesPath });
    const buildInfo = readBuildInfo(runtimeLayout.buildInfoFile);
    const devServerUrl = process.env.DOCIAI_DEV_SERVER_URL;
    const configRepository = new ConfigRepository(paths);
    const secretStore = new SafeStorageSecretStore(safeStorage, paths.secretsFile, paths.secretsBackupFile);
    const rendererConfigSource = await seedAiConnectorConfig(configRepository, secretStore, paths, appPath);
    installCspPolicy(devServerUrl);
    installPermissionPolicy(devServerUrl);

    if (!devServerUrl) {
      await protocol.handle("dociai", async (request) => {
        const requestUrl = new URL(request.url);
        const headers = securityHeaders(devServerUrl);
        if (requestUrl.hostname !== "app") return new Response("Not found", { status: 404, headers });
        const relativePath = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "");
        if (relativePath === "config.local.json") {
          if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers });
          const raw = await readJsonRecord(rendererConfigSource);
          if (!raw) return new Response("Not found", { status: 404, headers });
          const body = Buffer.from(`${JSON.stringify(splitConnectorSecrets(raw).publicConfig, null, 2)}\n`);
          return new Response(body, { headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
        }
        const candidate = path.resolve(appPath, relativePath);
        if (candidate !== appPath && !candidate.startsWith(`${appPath}${path.sep}`)) return new Response("Forbidden", { status: 403, headers });
        try {
          const body = await fs.readFile(candidate);
          const contentType = relativePath.endsWith(".html") ? "text/html; charset=utf-8" : relativePath.endsWith(".js") ? "text/javascript; charset=utf-8" : relativePath.endsWith(".css") ? "text/css; charset=utf-8" : relativePath.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream";
          return new Response(body, { headers: { ...headers, "Content-Type": contentType, "Cache-Control": "no-store" } });
        } catch {
          return new Response("Not found", { status: 404, headers });
        }
      });
    }

    controller = createWindowController({ appPath, preloadPath: path.join(appPath, "preload.cjs"), paths, devServerUrl, isPackaged: app.isPackaged });
    const feedService = new FeedService(configRepository);
    const newsSourceService = new NewsSourceService(configRepository);
    const newsSearchService = new NewsSearchService();
    const wikipediaService = new WikipediaService();
    const topicService = new TopicService(configRepository, secretStore);
    const speechService = new SpeechBackendService(fetch);
    const TwitchWebSocket = require("ws") as new (url: string) => { readyState?: number; send(data: string): void; close(): void; on(event: string, listener: (...args: any[]) => void): void };
    const twitchService = new TwitchChatService(TwitchWebSocket, (event) => controller?.emitToConsole(event.type, event.payload));
    const shortcutService = new ShortcutService(globalShortcut, (event) => controller?.emitToConsole("shortcut:status", event), (event) => controller?.emitToConsole("shortcut:trigger", event));
    const captureService = new CaptureService(desktopCapturer);
    const uninstallDisplayMediaHandler = installDisplayMediaHandler(session, captureService);
    // Single fan-out bus (#89) — every subscriber category (future Trigger engine per #91/#92,
    // console window, OBS window) observes the identical validated/deduped event. Trigger/UI/OBS
    // delivery for the two windows is wired here as ordinary bus subscribers, same shape as
    // aiService's "ai:token"/twitchService's own forwarding just above.
    const streamEventBus = new StreamEventBus();
    streamEventBus.subscribe((published) => controller?.emitToConsole(STREAM_EVENT_APP_EVENT_TYPE, published));
    streamEventBus.subscribe((published) => controller?.emitToObs(STREAM_EVENT_APP_EVENT_TYPE, published));
    // Auto-update (macOS + Windows — see update-service.ts's header comment) only ever makes sense
    // for a packaged, real (non-"dev") build — a dev run has no `app-update.yml` and nothing
    // published for its own "version" to compare against. `electron-updater`'s `autoUpdater` export
    // is a lazy getter that constructs the real platform-specific updater singleton (which throws
    // outside a packaged app) the first time the `autoUpdater` binding is actually read —
    // `require("electron-updater")` alone (module evaluation) never touches it. Reached via
    // `require(...)` INSIDE this conditional, rather than a top-level `import { autoUpdater } from
    // "electron-updater"`, purely so the module is never even required/evaluated at all on a
    // dev/unsupported-platform run (skips pulling in its dependency graph for a build that will
    // never use it) — not because a static import would itself trigger the getter, which it would
    // not.
    const updateServiceEnabled = (process.platform === "darwin" || process.platform === "win32") && app.isPackaged && buildInfo.channel !== "dev";
    let realAutoUpdater: AutoUpdaterLike | null = null;
    if (updateServiceEnabled) {
      realAutoUpdater = require("electron-updater").autoUpdater as AutoUpdaterLike;
      // Windows/NsisUpdater-only property, absent from AutoUpdaterLike (nothing else in this file
      // touches it): defaults to false, which logs a warning on every single download attempt
      // (electron-updater's own "web installer" is an alternate distribution path this project
      // doesn't use — the NSIS installer built by electron-builder.yml's `nsis:` block is always a
      // full offline installer). Setting it here, not in update-service.ts, keeps that file's
      // AutoUpdaterLike interface platform-generic.
      if (process.platform === "win32") (realAutoUpdater as unknown as { disableWebInstaller?: boolean }).disableWebInstaller = true;
    }
    const updateService = new UpdateService(
      realAutoUpdater,
      (state) => controller?.emitToConsole(UPDATE_APP_EVENT_TYPE, state),
      { allowPrerelease: buildInfo.channel === "beta" },
    );
    // No separate "shortly after launch" initial check here: the console window's own boot
    // sequence (src/app/boot.js's setupUpdateStatus()) already calls update.check() as soon as its
    // page loads — which, since index.html only ever loads into the console window, correlates
    // with an operator actually having the window open, unlike a bare startup timer. Confirmed live
    // (real packaged run): an initial 30s main-process timer running ALONGSIDE that renderer-driven
    // check fired two redundant checkForUpdates() calls seconds apart at every launch. The interval
    // below exists only to keep checking while a console window stays open without ever reloading
    // (a multi-hour stream is the normal case here).
    let updateCheckInterval: ReturnType<typeof setInterval> | null = null;
    if (updateService.enabled) updateCheckInterval = setInterval(() => void updateService.check(), 4 * 60 * 60 * 1000);
    // The native file dialog runs here, in Main, so the renderer only ever gets an opaque import
    // token back (electron/main/services/local-llm/models/local-import.ts) — it never learns or
    // chooses an arbitrary filesystem path itself.
    const chooseGgufFile = async (): Promise<string | null> => {
      const dialogOptions = { title: "Import GGUF Model", properties: ["openFile" as const], filters: [{ name: "GGUF Models", extensions: ["gguf"] }] };
      const activeWindow = controller?.getWindows().console;
      const result = activeWindow ? await dialog.showOpenDialog(activeWindow, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
    };
    const modelRepository = new ModelRepository({
      modelsDir: paths.modelsDir,
      catalogFile: path.join(appPath, "resources/catalog/local-models.json"),
      chooseFile: chooseGgufFile,
      secretStore,
      emitDownloadProgress: (event) => {
        controller?.emitToConsole("local-llm:download:progress", event);
        modelManagerSnapshotService.notifyChanged("progress");
      },
      // #77: removal preview scans the public config for connector/persona references to the
      // model id. Secrets never enter this scan — getPublic() is the same secret-free projection
      // the renderer receives. Runtime usage hooks stay unwired until #45's inference runtime is
      // integrated into the app lifecycle (the services treat their absence as "no runtime use").
      getPublicConfig: async () => (await configRepository.getPublic()).config as Record<string, unknown>,
    });
    // #80: hardware probing for the Model Manager snapshot's per-model fit plans. The native
    // probe degrades to "no GPU backend" when the addon/binary is absent (the common case until
    // #48 wires the runtime), so this is safe to construct unconditionally.
    const nativeLoader = new NativeLoader();
    const hardwareProfileService = new HardwareProfileService({ probeGpu: createNativeLoaderGpuProbe(nativeLoader) });
    // #45 runtime wiring: the inference service is constructed at startup but initialize()
    // (a capability probe, never a model load) only runs when the first runtime IPC arrives —
    // app startup stays cheap and a missing native addon degrades to NATIVE_UNAVAILABLE
    // responses instead of a boot failure.
    // #49 idle countdown: the residency policy (WHEN an idle resident model is proactively
    // unloaded) lives in the wiring layer here, not in #45's service — the service only reports
    // state transitions through onStateChange, and the IdleUnloadController below reacts:
    // ready/generating (re)arm or touch the countdown, idle/unavailable cancel it. The forward
    // reference is safe because transitions can only occur after IPC/generated calls, which all
    // happen after both objects exist.
    let idleUnloadController: IdleUnloadController | null = null;
    const localLlmRuntime = new LocalLlmService({
      modelRepository,
      nativeLoader,
      emitLoadProgress: (event) => controller?.emitToConsole(LOCAL_LLM_LOAD_PROGRESS_EVENT_TYPE, event),
      onStateChange: (event) => {
        const countdown = idleUnloadController;
        if (!countdown) return;
        if (event.status === "ready") {
          if (countdown.isArmed) countdown.touch(); else countdown.arm();
        } else if (event.status === "generating") {
          countdown.touch();
        } else if (event.status === "idle" || event.status === "unavailable") {
          countdown.cancel("stopped");
        }
      },
    });

    // localLlmRuntime の後に配置する — local-gguf connector (issue #48) が chat 経路から
    // runtime を使うため。AiService の利用箇所 (registerIpcHandlers/before-quit) はすべて
    // ここより後段にある。
    const aiService = new AiService(configRepository, secretStore, fetch, (event) => controller?.emitToConsole("ai:token", event), localLlmRuntime);
    const modelManagerSnapshotService = new ModelManagerSnapshotService({
      modelRepository,
      hardwareProfileService,
      emit: (type, event) => controller?.emitToConsole(type, event),
      getRuntimeSummary: async () => {
        // initialize() is an idempotent capability probe (never a model load) — without it the
        // summary would report the constructor's provisional unavailable forever, disagreeing
        // with the capabilities IPC (which initializes on first call). smoke.mjs pins the
        // agreement of these two surfaces.
        await localLlmRuntime.initialize();
        const capabilities = localLlmRuntime.getCapabilities();
        if (!capabilities.available) return { available: false };
        const state = localLlmRuntime.getState();
        return {
          available: true,
          status: state.status,
          modelId: state.status === "ready" || state.status === "generating" ? state.model.modelId : null,
          idle: idleUnloadController ? { timeoutMs: idleUnloadController.idleTimeoutMs, deadlineMs: idleUnloadController.deadlineMs } : null,
        };
      },
    });
    // Firing unloads through the same public unload() path any caller uses — the service's own
    // transition hook then cancels the (already-fired) countdown and the snapshot republish below
    // propagates the new state. isBusy mirrors the controller's contract: never fire while a load,
    // unload, or generation is in flight regardless of touch freshness.
    idleUnloadController = new IdleUnloadController({
      onIdleUnload: () => {
        void localLlmRuntime.unload({}, localLlmRuntime.createRequestContext("console")).catch((error) => {
          console.error("[dociai:local-llm] idle unload failed", error);
        });
      },
      isBusy: () => {
        const status = localLlmRuntime.getState().status;
        return status === "generating" || status === "loading" || status === "unloading";
      },
      onEvent: () => modelManagerSnapshotService.notifyChanged("discrete"),
    });
    // powerMonitor 連携: スリープ経過時間を idle として数えない。suspend で countdown を停止し、
    // resume 時は model がまだ resident な場合だけ arm し直す (controller の resume() は仕様上
    // 再 arm しない — resident かどうかは配線側しか知り得ない)。あわせて hardware profile の
    // 再取得 hook もここで繋ぐ (hardware-profile-service.ts の設計意図どおり)。
    powerMonitor.on("suspend", () => idleUnloadController?.suspend());
    powerMonitor.on("resume", () => {
      if (!idleUnloadController) return;
      idleUnloadController.resume();
      const status = localLlmRuntime.getState().status;
      if ((status === "ready" || status === "generating") && !idleUnloadController.isArmed) idleUnloadController.arm();
      void hardwareProfileService.onSuspendResume().then(() => modelManagerSnapshotService.notifyChanged("discrete")).catch(() => {});
    });
    modelRepository.onDidChange(() => modelManagerSnapshotService.notifyChanged("discrete"));

    // Reclassifies any download job an unclean shutdown left mid-flight into resumable/cleanup
    // candidates (#76) before any IPC request can observe a stale "downloading" job with no
    // active controller behind it.
    // #77: initializeMaintenance is the #76 download recovery PLUS the retention-gated
    // quarantine purge — both are once-at-startup housekeeping that must finish before IPC.
    await modelRepository.initializeMaintenance();
    // issue #257 Phase 3 (#262): 翻訳モデルの導入・削除・checksum検証。既存のGGUFモデル群
    // (modelRepository, paths.modelsDir) とは明確に分離した専用ディレクトリ・専用catalogを持つ。
    const translationModelsDir = path.join(paths.cacheDir, "translation-models");
    const translationModelRepository = new TranslationModelRepository({
      modelsDir: translationModelsDir,
      catalogFile: path.join(appPath, "resources/catalog/translation-models.json"),
      emitDownloadProgress: (event) => controller?.emitToConsole("translation:model:progress", event),
    });
    const translationService = new TranslationService({ cacheDir: translationModelsDir, modelRepository: translationModelRepository, workerPath: resolveTranslationWorkerPath() });
    const currentConfig = await configRepository.getPublic();
    // issue #282: 日本語音声 -> 英語CC -> Twitch。既存のTranslationService (en/fr -> ja、ONNX)
    // とは別系統で、量子化モデルを一切ロードしない。ここでの構築は「設定を読んで待機させる」だけ
    // で、loopback serverもOBS接続も操作卓の「開始」/「Chromeを開く」まで起動しない — 起動しただけ
    // でマイクやポートを掴まないようにするため (issue #282「Chromeを開いただけで自動的に録音開始しない」)。
    const wsModule = require("ws") as {
      WebSocketServer: new (options: { noServer: true; maxPayload: number }) => any;
      WebSocket: new (url: string) => ObsSocketLike;
    };
    const captionSession = new CaptionSession({
      assetDir: path.join(appPath, "resources/caption-worker"),
      webSocketServerFactory: (serverOptions) => new wsModule.WebSocketServer(serverOptions),
      obsSocketFactory: (url) => new wsModule.WebSocket(url),
      // OBS WebSocketパスワードはsafeStorage側にだけ置き、config/config export/Chromeページ/
      // Rendererのどこにも現れない (issue #282 セキュリティ要件)。
      readObsPassword: () => secretStore.getForService("captions.obs.password" as SecretKey),
      onStatus: (status) => controller?.emitToConsole(CAPTION_STATUS_EVENT_TYPE, status),
      log: (message, fields) => console.error(`[dociai:captions] ${message}`, fields ?? {}),
    });
    await captionSession.applyConfig(readCaptionsConfig(currentConfig.config));
    const findAssetReferences = async (assetId: string): Promise<string[]> => {
      const loaded = await configRepository.getPublic(); const found: string[] = [];
      const visit = (value: unknown, parts: string[]): void => {
        if (Array.isArray(value)) { value.forEach((entry, index) => visit(entry, [...parts, String(index)])); return; }
        if (!value || typeof value !== "object") return;
        for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
          const next = [...parts, key]; if (key === "assetId" && nested === assetId) found.push(next.join(".")); else visit(nested, next);
        }
      };
      visit(loaded.config, []); return found;
    };
    const chooseOverlayAssetFile = async (kind?: "image" | "audio"): Promise<string | null> => {
      const image = { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif"] };
      const audio = { name: "Audio", extensions: ["wav", "mp3", "ogg"] };
      const options = { title: "Import Overlay Asset", properties: ["openFile" as const], filters: kind === "image" ? [image] : kind === "audio" ? [audio] : [image, audio] };
      const activeWindow = controller?.getWindows().console;
      const result = activeWindow ? await dialog.showOpenDialog(activeWindow, options) : await dialog.showOpenDialog(options);
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
    };
    let overlayAssetService: OverlayAssetService | null = null;
    let overlayAssetUrlResolver: OverlayAssetUrlResolver | null = null;
    let overlayAssetProtocolReady = false;
    try { await protocol.handle("dociai-asset", (request) => overlayAssetUrlResolver ? overlayAssetUrlResolver.handle(request) : Promise.resolve(new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } }))); overlayAssetProtocolReady = true; }
    catch (error) { logError("overlay-assets-protocol-unavailable", error); }
    try {
      const candidate = new OverlayAssetService({
        paths,
        chooseFile: chooseOverlayAssetFile,
        findReferences: findAssetReferences,
        withReferenceLock: (task) => configRepository.withExclusive(task),
        decodeImage: (bytes) => { const image = nativeImage.createFromBuffer(bytes); if (image.isEmpty()) return null; return image.getSize(); },
        decodeAudio: async (bytes) => {
          const target = controller?.getWindows().console;
          if (!target || target.isDestroyed()) return null;
          const base64 = bytes.toString("base64");
          return target.webContents.executeJavaScript(`(async()=>{const raw=atob(${JSON.stringify(base64)});const data=new Uint8Array(raw.length);for(let i=0;i<raw.length;i+=1)data[i]=raw.charCodeAt(i);const context=new AudioContext();try{const decoded=await context.decodeAudioData(data.buffer);return {durationMs:Math.round(decoded.duration*1000)}}catch{return null}finally{await context.close()}})()`, true) as Promise<{ durationMs: number } | null>;
        },
      });
      await candidate.initialize(); overlayAssetService = candidate; if (overlayAssetProtocolReady) overlayAssetUrlResolver = new OverlayAssetUrlResolver(candidate);
    } catch (error) { logError("overlay-assets-unavailable", error); }
    shortcutService.sync((currentConfig.config.triggers ?? {}) as Record<string, unknown>);
    const screenCapture = object(object(currentConfig.config.context).screenCapture);
    captureService.setPreferredSourceName(screenCapture.sourceName);
    // Issue #94: constructs the real TwitchAuthCoordinator/ReconnectCoordinator/SubscriptionReconciler
    // graph (electron/main/services/twitch/twitch-composition.ts) — the first place #83-88's
    // Main-process services are wired into anything real. `TWITCH_CLIENT_ID` is a build/deploy-time
    // env var (a Device Code Grant public client id, not a secret — see twitch-composition.ts's own
    // doc comment); `config.twitch.{broadcasterUserId,enabledFeatures}` persist across restarts.
    const twitchOverviewConfig = object(currentConfig.config.twitch);
    const twitchBroadcasterUserId = typeof twitchOverviewConfig.broadcasterUserId === "string" && twitchOverviewConfig.broadcasterUserId ? twitchOverviewConfig.broadcasterUserId : null;
    const twitchEnabledFeatures = Array.isArray(twitchOverviewConfig.enabledFeatures)
      ? twitchOverviewConfig.enabledFeatures.filter((entry): entry is string => typeof entry === "string")
      : ["bits", "subscriptions", "redemptions"];
    const persistTwitchBroadcasterUserId = (broadcasterUserId: string): void => {
      void (async () => {
        try {
          const loaded = await configRepository.getPublic();
          const nextTwitch = { ...object(loaded.config.twitch), broadcasterUserId };
          await configRepository.save({ ...loaded.config, twitch: nextTwitch }, loaded.revision);
        } catch (error) {
          logError("twitch-broadcaster-persist", error);
        }
      })();
    };
    const twitchComposition = new TwitchComposition({
      clientId: process.env.TWITCH_CLIENT_ID ?? "",
      secretStore,
      broadcasterUserId: twitchBroadcasterUserId,
      enabledFeatures: twitchEnabledFeatures,
      socketFactory: TwitchWebSocket,
      openVerificationUri: (url) => openAllowedExternalUrl(url).then(() => ({ opened: true })),
      onAuthEvent: (overview) => controller?.emitToConsole(TWITCH_AUTH_EVENT_TYPE, overview),
      onConnectionEvent: (overview) => controller?.emitToConsole(TWITCH_CONNECTION_EVENT_TYPE, overview),
      onSubscriptionsEvent: (overview) => controller?.emitToConsole(TWITCH_SUBSCRIPTIONS_EVENT_TYPE, overview),
      onReconnectDiagnostic: (push) => controller?.emitToConsole(TWITCH_RECONNECT_DIAGNOSTIC_EVENT_TYPE, push),
      onBroadcasterConfirmed: persistTwitchBroadcasterUserId,
      // Issue #177: the EventSub notification -> normalizer -> StreamEvent bridge (twitch-
      // composition.ts's own EventSubToStreamEventBridge) publishes onto the SAME StreamEventBus
      // instance constructed above (line ~164) and already exposed to the Renderer over IPC — never
      // a second bus. A normalize failure is diagnosed (never silently dropped) via the SAME
      // console.error convention every other service in this file already uses.
      onStreamEvent: (event) => { streamEventBus.publish(event, "production"); },
      onEventSubDiagnostic: (diagnostic) => console.error(`[dociai:eventsub-bridge] notification not normalized`, diagnostic),
      log: (message, fields) => console.error(`[dociai:twitch-composition] ${message}`, fields ?? {}),
    });
    await twitchComposition.initialize();
    const unregisterIpcHandlers = registerIpcHandlers({ controller, paths, configRepository, secretStore, aiService, feedService, newsSourceService, newsSearchService, wikipediaService, topicService, speechService, twitchService, twitchComposition, shortcutService, captureService, modelRepository, modelManagerSnapshots: modelManagerSnapshotService, localLlmRuntime, localLlmIdleCountdown: idleUnloadController ?? undefined, emitToConsole: (type, payload) => controller?.emitToConsole(type, payload), translationService, translationModelRepository, captionSession, overlayAssetService, overlayAssetUrlResolver, streamEventBus, updateService, buildInfo, devServerUrl });
    app.once("before-quit", unregisterIpcHandlers);
    app.once("before-quit", () => aiService.dispose());
    app.once("before-quit", () => { idleUnloadController?.stop(); localLlmRuntime.dispose(); });
    app.once("before-quit", () => feedService.dispose());
    app.once("before-quit", () => newsSourceService.dispose());
    app.once("before-quit", () => newsSearchService.dispose());
    app.once("before-quit", () => wikipediaService.dispose());
    app.once("before-quit", () => topicService.dispose());
    app.once("before-quit", () => speechService.dispose());
    app.once("before-quit", () => twitchService.dispose());
    app.once("before-quit", () => twitchComposition.dispose());
    app.once("before-quit", () => shortcutService.dispose());
    app.once("before-quit", () => { uninstallDisplayMediaHandler(); captureService.dispose(); });
    app.once("before-quit", () => modelRepository.dispose());
    app.once("before-quit", () => translationService.dispose());
    app.once("before-quit", () => translationModelRepository.dispose());
    // loopback listen socketと常駐OBS WebSocket接続・再接続タイマーを持つので、終了時の破棄は必須
    // (残るとポートを掴んだままプロセスが終わらない)。
    app.once("before-quit", () => { void captionSession.dispose(); });
    app.once("before-quit", () => overlayAssetUrlResolver?.clear());
    app.once("before-quit", () => streamEventBus.dispose());
    app.once("before-quit", () => { if (updateCheckInterval) clearInterval(updateCheckInterval); updateService.dispose(); });
    controller.createConsoleWindow();
    app.on("activate", () => controller?.createConsoleWindow());
  }).catch((error) => { logError("startup", error); if (!quitting) app.quit(); });
}
