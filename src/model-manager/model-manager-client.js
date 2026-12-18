// Model Manager の main 側橋渡し (#80)。Electron では window.dociai の IPC surface、browser
// では注入された fake/unavailable bridge を使う。責務は2つ:
//
//  1. 初回 snapshot の取得 (request/response)
//  2. event stream の購読と transport 検証 — generation/order envelope の検査は reducer では
//     なくここで行う。stale generation (再起動前の publisher からの遅配) と逆順・重複の
//     order は reducer に届く前に捨てるので、reducer は適用してよい snapshot だけを見る。
//
// bridge が存在しない (browser 単体起動) 場合は unavailable として振る舞う — views は
// error ではなく「この環境では使えない」を描画する (issue: unavailable state)。

export const MODEL_MANAGER_EVENT_TYPE = "localLlm:model-manager:snapshot";

export function createModelManagerClient({ bridge } = {}) {
  const available = Boolean(
    bridge
    && bridge.localLlm?.modelManager?.snapshot
    && bridge.events?.subscribe,
  );

  // generation/order の検証状態はクライアントが保持する (store ではない) — これは transport
  // の dedupe であって、アプリケーション状態ではない。window を開き直したとき新しい client
  // が作られ、初回 snapshot で必ず再同期される。
  let newestGeneration = 0;
  let lastOrder = 0;

  /** generation/order envelope の検査と transport 状態の進行を一枚にまとめた内部関数。
   * 受理した場合のみ true を返し、newestGeneration/lastOrder を進める。 */
  function acceptSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return false;
    if (typeof snapshot.generation !== "number" || typeof snapshot.order !== "number") return false;
    if (newestGeneration === 0) {
      // baseline が無い初回は必ず受理 — event が先に届いても fetch が先に返っても、最初の
      // 一件が baseline になり、以降は envelope どおりに検証される。
      newestGeneration = snapshot.generation;
      lastOrder = snapshot.order;
      return true;
    }
    if (snapshot.generation < newestGeneration) return false; // stale publisher incarnation
    if (snapshot.generation > newestGeneration) {
      // 新しい publisher incarnation — order は世代ごとにリセットされるので比較しない
      newestGeneration = snapshot.generation;
      lastOrder = snapshot.order;
      return true;
    }
    if (snapshot.order <= lastOrder) return false; // duplicate / out-of-order delivery
    lastOrder = snapshot.order;
    return true;
  }

  return {
    available,
    /** 初回同期。適用すべき snapshot を返し、取得失敗時は throw する (controller が
     * snapshot-load-failed を dispatch する)。返された snapshot は acceptance を通した上で
     * transport 状態を進める — これで初回取得と最初の event の順序逆転があっても重複適用
     * されない。 */
    /** 初回同期。受理された snapshot を返し、stale (先に届いた event が新しい) なら null、
     * 取得失敗時は throw する (controller が snapshot-load-failed を dispatch する)。
     * event stream と同じ acceptance を通すので、event との順序逆転で state が後退することはない。 */
    async fetchSnapshot() {
      if (!available) throw new Error("model manager bridge is not available");
      const result = await bridge.localLlm.modelManager.snapshot();
      if (!result?.ok) throw new Error(result?.error?.message ?? "snapshot request failed");
      return acceptSnapshot(result.value) ? result.value : null;
    },
    /** event stream の購読。listener には検証済みの snapshot だけが渡る。戻り値は解除関数 —
     * window close 時に必ず呼ぶ (issue: "window close時にlistenerを解除" / listener増殖なし)。 */
    subscribeSnapshots(listener) {
      if (!available) return () => {};
      return bridge.events.subscribe(MODEL_MANAGER_EVENT_TYPE, (snapshot) => {
        if (acceptSnapshot(snapshot)) listener(snapshot);
      });
    },
  };
}
