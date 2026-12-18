// Model Manager の state shape と reducer (#80)。framework-free の純粋関数 — app-state.js と
// 同じパターンで、全ての遷移がテスト可能な plain object の写像になっている。
//
// state は2つの slice に分かれる:
//  - sync: main が publish する snapshot の適用状態。full replacement 方式なので reducer は
//    diff merge を一切しない (model-manager-contract.ts の設計判断を参照)。
//  - view: route/selection/filter/compare。window を閉じて開き直しても session 中は保持する
//    (issue: "view stateとselected modelをsession中保持") — controller が unload 時に
//    module-level cache へ退避し、次回の initial state へ復元する。

export const MODEL_MANAGER_ROUTES = Object.freeze(["overview", "catalog", "installed", "runtime"]);
export const MAX_COMPARE_MODELS = 3; // issue: "最大3件程度のcompare panel"

export function createInitialModelManagerState({ view } = {}) {
  return {
    sync: {
      // loading: 初回 snapshot 未取得 / ready: 適用済み / error: 初回取得が失敗 /
      // unavailable: bridge の無い環境。stale は設けない — event stream が止まっても最後に
      // 適用した snapshot は最新の既知状態であり、古さは snapshot.at で利用者が判断できる。
      status: "loading",
      generation: 0,
      order: 0,
      at: null,
      hardware: null,
      models: [],
      jobs: [],
      runtime: { available: false },
      warnings: [],
      error: null,
    },
    view: {
      route: "overview",
      selectedModelId: null,
      compareIds: [],
      filters: { text: "", fit: "all", size: "all", capability: "all", installed: "all" },
      ...(view ?? {}),
    },
  };
}

export function modelManagerReducer(state, action) {
  switch (action.type) {
    case "snapshot-applied": {
      // generation/order の検証は client の責務 (transport dedupe) — reducer に届く時点で
      // 適用してよい snapshot だけに絞られている。full replacement:
      const snapshot = action.snapshot;
      return {
        ...state,
        sync: {
          status: "ready",
          generation: snapshot.generation,
          order: snapshot.order,
          at: snapshot.at,
          hardware: snapshot.hardware,
          models: snapshot.models,
          jobs: snapshot.jobs,
          runtime: snapshot.runtime,
          warnings: snapshot.warnings,
          error: null,
        },
      };
    }
    case "snapshot-unavailable": {
      // bridge が存在しない環境 (browser 単体起動)。error ではなく first-class state —
      // views は「この環境では利用できない」を描画し、再試行導線は出さない。
      return { ...state, sync: { ...state.sync, status: "unavailable", error: null } };
    }
    case "snapshot-load-failed": {
      // 初回取得の失敗のみ error 化する。event stream 個別の欠落は order の穴として client が
      // 検知し次の publish で自然に治るため、ここでは扱わない。
      if (state.sync.status === "ready") return state;
      return { ...state, sync: { ...state.sync, status: "error", error: { message: action.message ?? "unknown error" } } };
    }
    case "navigate": {
      if (!MODEL_MANAGER_ROUTES.includes(action.route)) return state;
      return { ...state, view: { ...state.view, route: action.route } };
    }
    case "select-model": {
      return { ...state, view: { ...state.view, selectedModelId: typeof action.modelId === "string" ? action.modelId : null } };
    }
    case "toggle-compare": {
      const id = action.modelId;
      if (typeof id !== "string" || !id) return state;
      const current = state.view.compareIds;
      if (current.includes(id)) {
        return { ...state, view: { ...state.view, compareIds: current.filter((entry) => entry !== id) } };
      }
      if (current.length >= MAX_COMPARE_MODELS) {
        // 上限に達したら最も古い選択を押し出す — 「4件目を無言で無視」より「入れ替わりが
        // 見える」方が操作結果を誤解しにくい (compare panel は選択状態をそのまま描画する)。
        return { ...state, view: { ...state.view, compareIds: [...current.slice(1), id] } };
      }
      return { ...state, view: { ...state.view, compareIds: [...current, id] } };
    }
    case "set-filter": {
      const key = action.key;
      if (!Object.prototype.hasOwnProperty.call(state.view.filters, key)) return state;
      return { ...state, view: { ...state.view, filters: { ...state.view.filters, [key]: action.value } } };
    }
    case "clear-filters": {
      return { ...state, view: { ...state.view, filters: { text: "", fit: "all", size: "all", capability: "all", installed: "all" } } };
    }
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// selectors — 純粋関数。view はこれらを呼ぶだけで、filter ロジック自体を持たない。
// ---------------------------------------------------------------------------

const SIZE_BUCKETS = Object.freeze({
  // issue の size filter。境界は catalog の実態 (0.5B〜4B 級) に合わせた実用区分:
  // <1GB / 1-2GB / 2-4GB / 4GB+。GiB ではなく GB (10^9) — sizeBytes は publisher 表記に
  // 合わせるのが利用者の目視確認と一致する。
  small: (bytes) => bytes < 1_000_000_000,
  medium: (bytes) => bytes >= 1_000_000_000 && bytes < 2_000_000_000,
  large: (bytes) => bytes >= 2_000_000_000 && bytes < 4_000_000_000,
  xlarge: (bytes) => bytes >= 4_000_000_000,
});
export const SIZE_BUCKET_KEYS = Object.freeze(Object.keys(SIZE_BUCKETS));

export function filterModels(models, filters) {
  const text = (filters.text ?? "").trim().toLowerCase();
  return models.filter((row) => {
    if (filters.installed === "installed" && row.installState !== "installed") return false;
    if (filters.installed === "not-installed" && row.installState === "installed") return false;
    if (filters.fit !== "all" && row.plan?.verdict !== filters.fit) return false;
    if (filters.size !== "all") {
      const bytes = row.catalog?.sizeBytes ?? row.installed?.sizeBytes ?? 0;
      const bucket = SIZE_BUCKETS[filters.size];
      if (!bucket || !bucket(bytes)) return false;
    }
    if (filters.capability !== "all") {
      const capabilities = row.catalog?.capabilities ?? [];
      if (!capabilities.includes(filters.capability)) return false;
    }
    if (text) {
      const haystack = [row.catalog?.name, row.installed?.displayName, row.id, row.catalog?.description]
        .filter(Boolean).join("\n").toLowerCase();
      if (!haystack.includes(text)) return false;
    }
    return true;
  });
}

export function summarizeFitCounts(models) {
  const counts = { recommended: 0, possible: 0, risky: 0, unsupported: 0, unknown: 0 };
  for (const row of models) counts[row.plan?.verdict ?? "unknown"] += 1;
  return counts;
}
