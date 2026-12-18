// Model Manager の controller (#80)。store/client/view の配線と、session 中の view state
// 保持を担う。issue の要求:
//  - window close 時に listener を解除する (listener 増殖なし — Main job 自体は継続する。
//    download は main 側で走るので、renderer の解除は購読だけでよい)
//  - view state と selected model を session 中保持する — window を閉じて開き直しても
//    route/selection/compare/filter が残る。module-level cache に退避する実装で、これは
//    あくまで session 内の揮発的な UI 状態であり永続化はしない (永続化は issue の要求外)。

import { ModelManagerStore } from "./model-manager-store.js";
import { createModelManagerClient } from "./model-manager-client.js";

// session 内 cache。永続 storage (localStorage/news history) とは別物 — 挙動の要求が
// 「session中保持」なので module scope で十分であり、storage へは書かない
// (storage へ書くと別 window/別端末への漏れ方が変わる)。
let sessionViewState = null;

export function createModelManagerController({ bridge } = {}) {
  const client = createModelManagerClient({ bridge });
  const store = new ModelManagerStore({ initialView: sessionViewState ?? undefined });
  let unsubscribeSnapshots = () => {};
  let started = false;
  const listeners = new Set();

  async function start() {
    if (started) return;
    started = true;
    if (!client.available) {
      store.dispatch({ type: "snapshot-unavailable" });
      return;
    }
    unsubscribeSnapshots = client.subscribeSnapshots((snapshot) => {
      store.dispatch({ type: "snapshot-applied", snapshot });
    });
    try {
      const snapshot = await client.fetchSnapshot();
      // null = 先に届いた event の方が新しかった (順序逆転) — 何もしない。store は既に
      // その event で ready になっている。
      if (snapshot) store.dispatch({ type: "snapshot-applied", snapshot });
    } catch (error) {
      store.dispatch({ type: "snapshot-load-failed", message: error?.message ?? "unknown error" });
    }
  }

  function dispose() {
    // listener 解除のみ。Main 側の job (download等) は window の生死と無関係に継続する。
    unsubscribeSnapshots();
    unsubscribeSnapshots = () => {};
    sessionViewState = { ...store.getState().view };
    listeners.clear();
    started = false;
  }

  return {
    store,
    client,
    start,
    dispose,
    // view action helper — views はこれらだけを呼び、action shape を直接知らなくてよい
    actions: {
      navigate: (route) => store.dispatch({ type: "navigate", route }),
      selectModel: (modelId) => store.dispatch({ type: "select-model", modelId }),
      toggleCompare: (modelId) => store.dispatch({ type: "toggle-compare", modelId }),
      setFilter: (key, value) => store.dispatch({ type: "set-filter", key, value }),
      clearFilters: () => store.dispatch({ type: "clear-filters" }),
    },
  };
}

/** テスト用の session cache リセット。product code からは呼ばない。 */
export function resetModelManagerSessionViewState() {
  sessionViewState = null;
}
