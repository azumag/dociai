export function createAppState(overrides = {}) {
  return {
    config: null,
    configSource: null,
    configLoadedAt: null,
    secrets: [],
    connectors: new Map(),
    contextBuilder: null,
    triggerEngine: null,
    personaRouter: null,
    speechQueue: null,
    screenContext: null,
    micMonitor: null,
    newsReader: null,
    topicReader: null,
    manualSource: null,
    externalCommentSources: [],
    commentStore: null,
    thinking: new Set(),
    speakingPersonaId: null,
    manualSpeechHold: false,
    micBargeInEnabled: true,
    newsRuntimeEnabled: true,
    topicsRuntimeEnabled: true,
    streamTopicRuntimeEnabled: true,
    lastDebug: null,
    lastNewsAttribution: null,
    obs: null,
    runtime: null,
    generation: 0,
    lastTeardown: null,
    twitchStatus: null,
    translationModelStatus: null,
    // issue #282: Main process の CaptionSession が push する CaptionStatus。操作卓の英語CC
    // パネルと連携ヘルス行がこの1値を共有する (Browser版では常にnullのまま)。
    captionStatus: null,
    systemLogs: [],
    ...overrides,
  };
}

export function appReducer(state, action) {
  switch (action.type) {
    case "set": return { ...state, [action.key]: action.value };
    case "patch": return { ...state, ...action.value };
    case "append-system-log": return { ...state, systemLogs: [...state.systemLogs, action.entry].slice(-200) };
    default: throw new Error(`Unknown AppStore action: ${action.type}`);
  }
}
