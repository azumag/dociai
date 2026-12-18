import { contextBridge, ipcRenderer } from "electron";
import { CHANNELS } from "../shared/ipc-channels";
import type { DociaiApi } from "../shared/ipc-contract";
import type { Result } from "../shared/ipc-contract";
import type { PublicError } from "../shared/errors";

function failure(error: unknown): { ok: false; error: PublicError } {
  return { ok: false, error: { code: "INTERNAL_ERROR", message: "IPC呼び出しに失敗しました", retryable: false } };
}

function invoke<T>(channel: string, input?: unknown): Promise<Result<T>> {
  return ipcRenderer.invoke(channel, input).then((result) => result as Result<T>).catch(failure);
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return value;
}

const api: DociaiApi = {
  overlayAssets: {
    list: () => invoke(CHANNELS.OVERLAY_ASSETS_LIST),
    import: (kind) => invoke(CHANNELS.OVERLAY_ASSETS_IMPORT, kind === undefined ? undefined : { kind }),
    remove: (input) => invoke(CHANNELS.OVERLAY_ASSETS_REMOVE, input),
    inspect: (input) => invoke(CHANNELS.OVERLAY_ASSETS_INSPECT, input),
    getPlaybackHandle: (input) => invoke(CHANNELS.OVERLAY_ASSETS_PLAYBACK_HANDLE, input),
  },
  platform: { getInfo: () => invoke(CHANNELS.PLATFORM_GET_INFO) },
  config: {
    get: () => invoke(CHANNELS.CONFIG_GET),
    save: (input) => invoke(CHANNELS.CONFIG_SAVE, input),
    importLegacy: (confirm = false) => invoke(CHANNELS.CONFIG_IMPORT_LEGACY, { confirm }),
  },
  secrets: {
    status: (keys) => invoke(CHANNELS.SECRET_STATUS, keys),
    set: (input) => invoke(CHANNELS.SECRET_SET, input),
    remove: (key) => invoke(CHANNELS.SECRET_REMOVE, key),
  },
  ai: {
    chat: (input) => invoke(CHANNELS.AI_CHAT, input),
    search: (input) => invoke(CHANNELS.AI_WEB_SEARCH, input),
    cancel: (requestId) => invoke(CHANNELS.AI_CANCEL, requestId),
  },
  feeds: {
    fetch: (input) => invoke(CHANNELS.FEED_FETCH, input),
    cancel: (requestId) => invoke(CHANNELS.FEED_CANCEL, requestId),
  },
  newsArticles: {
    fetch: (input) => invoke(CHANNELS.NEWS_ARTICLE_FETCH, input),
    cancel: (requestId) => invoke(CHANNELS.NEWS_ARTICLE_CANCEL, requestId),
  },
  newsSearch: {
    query: (input) => invoke(CHANNELS.NEWS_SEARCH_QUERY, input),
    cancel: (requestId) => invoke(CHANNELS.NEWS_SEARCH_CANCEL, requestId),
  },
  wikipedia: {
    search: (input) => invoke(CHANNELS.WIKIPEDIA_SEARCH, input),
    cancel: (requestId) => invoke(CHANNELS.WIKIPEDIA_CANCEL, requestId),
  },
  topics: {
    fetch: (input) => invoke(CHANNELS.TOPIC_FETCH, input),
    complete: (input) => invoke(CHANNELS.TOPIC_COMPLETE, input),
    cancel: (requestId) => invoke(CHANNELS.TOPIC_CANCEL, requestId),
  },
  speech: {
    voicevox: { speakers: (input) => invoke(CHANNELS.SPEECH_VOICEVOX_SPEAKERS, input), synthesize: (input) => invoke(CHANNELS.SPEECH_VOICEVOX_SYNTHESIZE, input) },
    bouyomi: { talk: (input) => invoke(CHANNELS.SPEECH_BOUYOMI_TALK, input), clear: (input) => invoke(CHANNELS.SPEECH_BOUYOMI_CLEAR, input) },
    cancel: (requestId) => invoke(CHANNELS.SPEECH_CANCEL, requestId),
  },
  twitch: {
    start: (config) => invoke(CHANNELS.TWITCH_START, config),
    stop: () => invoke(CHANNELS.TWITCH_STOP),
    reconnect: () => invoke(CHANNELS.TWITCH_RECONNECT),
    auth: {
      status: () => invoke(CHANNELS.TWITCH_AUTH_STATUS),
      start: (input) => invoke(CHANNELS.TWITCH_AUTH_START, input),
      cancel: () => invoke(CHANNELS.TWITCH_AUTH_CANCEL),
      upgradeScopes: () => invoke(CHANNELS.TWITCH_AUTH_UPGRADE_SCOPES),
      openVerificationUri: () => invoke(CHANNELS.TWITCH_AUTH_OPEN_VERIFICATION_URI),
      switchAccount: (input) => invoke(CHANNELS.TWITCH_AUTH_SWITCH_ACCOUNT, input),
      logout: () => invoke(CHANNELS.TWITCH_AUTH_LOGOUT),
    },
    eventSub: {
      status: () => invoke(CHANNELS.TWITCH_EVENTSUB_STATUS),
      connect: () => invoke(CHANNELS.TWITCH_EVENTSUB_CONNECT),
      reconnect: () => invoke(CHANNELS.TWITCH_EVENTSUB_RECONNECT),
      stop: () => invoke(CHANNELS.TWITCH_EVENTSUB_STOP),
    },
    subscriptions: {
      status: () => invoke(CHANNELS.TWITCH_SUBSCRIPTIONS_STATUS),
    },
    rewards: {
      list: () => invoke(CHANNELS.TWITCH_REWARDS_LIST),
    },
  },
  bouyomi: {
    talk: (input) => invoke(CHANNELS.SPEECH_BOUYOMI_TALK, input),
    clear: (input) => invoke(CHANNELS.SPEECH_BOUYOMI_CLEAR, input),
  },
  windows: {
    openObs: () => invoke(CHANNELS.WINDOW_OBS_OPEN),
    closeObs: () => invoke(CHANNELS.WINDOW_OBS_CLOSE),
    getState: () => invoke(CHANNELS.WINDOW_STATE_GET),
  },
  system: {
    openExternal: (url) => invoke(CHANNELS.SYSTEM_OPEN_EXTERNAL, url),
    showItemInFolder: (kind) => invoke(CHANNELS.SYSTEM_SHOW_ITEM, kind),
  },
  shortcuts: { status: () => invoke(CHANNELS.SHORTCUT_STATUS) },
  capture: {
    listSources: () => invoke(CHANNELS.CAPTURE_LIST_SOURCES),
    selectSource: (input) => invoke(CHANNELS.CAPTURE_SELECT_SOURCE, input),
    status: () => invoke(CHANNELS.CAPTURE_STATUS),
  },
  localLlm: {
    catalog: { list: () => invoke(CHANNELS.LOCAL_LLM_CATALOG_LIST) },
    installed: {
      list: () => invoke(CHANNELS.LOCAL_LLM_INSTALLED_LIST),
      get: (modelId) => invoke(CHANNELS.LOCAL_LLM_INSTALLED_GET, modelId),
    },
    import: {
      begin: () => invoke(CHANNELS.LOCAL_LLM_IMPORT_BEGIN),
      commit: (token) => invoke(CHANNELS.LOCAL_LLM_IMPORT_COMMIT, token),
      cancel: (token) => invoke(CHANNELS.LOCAL_LLM_IMPORT_CANCEL, token),
    },
    download: {
      start: (input) => invoke(CHANNELS.LOCAL_LLM_DOWNLOAD_START, input),
      cancel: (input) => invoke(CHANNELS.LOCAL_LLM_DOWNLOAD_CANCEL, input),
      retry: (jobId) => invoke(CHANNELS.LOCAL_LLM_DOWNLOAD_RETRY, jobId),
      list: () => invoke(CHANNELS.LOCAL_LLM_DOWNLOAD_LIST),
      status: (jobId) => invoke(CHANNELS.LOCAL_LLM_DOWNLOAD_STATUS, jobId),
    },
    removal: {
      preview: (modelId) => invoke(CHANNELS.LOCAL_LLM_REMOVE_PREVIEW, modelId),
      apply: (input) => invoke(CHANNELS.LOCAL_LLM_REMOVE_APPLY, input),
    },
    repair: {
      scan: (options) => invoke(CHANNELS.LOCAL_LLM_REPAIR_SCAN, options),
      apply: (input) => invoke(CHANNELS.LOCAL_LLM_REPAIR_APPLY, input),
    },
    quarantine: {
      list: () => invoke(CHANNELS.LOCAL_LLM_QUARANTINE_LIST),
      restore: (quarantineId) => invoke(CHANNELS.LOCAL_LLM_QUARANTINE_RESTORE, quarantineId),
      purge: (quarantineId) => invoke(CHANNELS.LOCAL_LLM_QUARANTINE_PURGE, quarantineId),
    },
    modelManager: {
      snapshot: () => invoke(CHANNELS.LOCAL_LLM_MODEL_MANAGER_SNAPSHOT),
    },
    runtime: {
      capabilities: () => invoke(CHANNELS.LOCAL_LLM_RUNTIME_CAPABILITIES),
      state: () => invoke(CHANNELS.LOCAL_LLM_RUNTIME_STATE),
      load: (input) => invoke(CHANNELS.LOCAL_LLM_RUNTIME_LOAD, input),
      unload: (input) => invoke(CHANNELS.LOCAL_LLM_RUNTIME_UNLOAD, input),
      generate: (input) => invoke(CHANNELS.LOCAL_LLM_RUNTIME_GENERATE, input),
      cancel: (requestId) => invoke(CHANNELS.LOCAL_LLM_RUNTIME_CANCEL, requestId),
      keepLoaded: () => invoke(CHANNELS.LOCAL_LLM_RUNTIME_KEEP_LOADED),
      tokenize: (text) => invoke(CHANNELS.LOCAL_LLM_RUNTIME_TOKENIZE, text),
    },
  },
  translation: {
    translate: (input) => invoke(CHANNELS.TRANSLATION_TRANSLATE, input),
    cancel: (requestId) => invoke(CHANNELS.TRANSLATION_CANCEL, requestId),
    status: () => invoke(CHANNELS.TRANSLATION_STATUS),
    // issue #267: see native-runtime-probe.ts's header comment — a real, on-demand native-binary
    // load-proof, intentionally not called anywhere in this app's own renderer UI code.
    probeRuntime: () => invoke(CHANNELS.TRANSLATION_RUNTIME_PROBE),
    // worker_thread版probe (packaged CI検証用): モデルをロードせずworkerが起動して応答するかだけ
    // を確認する。rendererの本番コードからは呼ばれない (smoke-packaged.mjsのみ)。
    probeWorker: () => invoke(CHANNELS.TRANSLATION_WORKER_PROBE),
    warmUp: () => invoke(CHANNELS.TRANSLATION_WARM_UP),
    model: {
      status: () => invoke(CHANNELS.TRANSLATION_MODEL_STATUS),
      install: () => invoke(CHANNELS.TRANSLATION_MODEL_INSTALL),
      cancelInstall: () => invoke(CHANNELS.TRANSLATION_MODEL_INSTALL_CANCEL),
      delete: () => invoke(CHANNELS.TRANSLATION_MODEL_DELETE),
    },
  },
  // issue #282: 英語CC。testCaptionはtextだけを渡す — 任意command・実行ファイル引数・OBS接続先を
  // Rendererから指定できる口はここに存在しない。
  captions: {
    status: () => invoke(CHANNELS.CAPTIONS_STATUS),
    openChromeWorker: () => invoke(CHANNELS.CAPTIONS_OPEN_WORKER),
    start: () => invoke(CHANNELS.CAPTIONS_START),
    stop: () => invoke(CHANNELS.CAPTIONS_STOP),
    testCaption: (text) => invoke(CHANNELS.CAPTIONS_TEST, { text }),
  },
  newsHistory: {
    load: (input) => invoke(CHANNELS.NEWS_HISTORY_LOAD, input),
    save: (input) => invoke(CHANNELS.NEWS_HISTORY_SAVE, input),
  },
  streamEvents: {
    list: (input) => invoke(CHANNELS.STREAM_EVENTS_LIST, input),
    clear: () => invoke(CHANNELS.STREAM_EVENTS_CLEAR),
  },
  update: {
    check: () => invoke(CHANNELS.UPDATE_CHECK),
    download: () => invoke(CHANNELS.UPDATE_DOWNLOAD),
    quitAndInstall: () => invoke(CHANNELS.UPDATE_QUIT_AND_INSTALL),
  },
  events: {
    subscribe(type, listener) {
      if (typeof type !== "string" || type.length === 0 || type.length > 128 || typeof listener !== "function") return () => {};
      const callback = (_event: Electron.IpcRendererEvent, payload: { type?: string; event?: unknown }) => {
        if (payload?.type === type) listener(payload.event);
      };
      ipcRenderer.on(CHANNELS.APP_EVENT, callback);
      return () => ipcRenderer.removeListener(CHANNELS.APP_EVENT, callback);
    },
  },
  obs: {
    send(message) {
      if (!message || typeof message !== "object") return false;
      ipcRenderer.send(CHANNELS.OBS_MESSAGE, message);
      return true;
    },
    subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      const callback = (_event: Electron.IpcRendererEvent, payload: { type?: string; event?: unknown }) => { if (payload?.type === "obs:message") listener(payload.event); };
      ipcRenderer.on(CHANNELS.APP_EVENT, callback);
      return () => ipcRenderer.removeListener(CHANNELS.APP_EVENT, callback);
    },
  },
};

contextBridge.exposeInMainWorld("dociai", deepFreeze(api));
