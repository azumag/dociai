// Model Manager の store (#80)。app-store.js と同じ minimal observer パターンだが、view state
// は頻繁に変わり snapshot は大きいので、subscribe 時の deep clone は行わない — listener には
// immutable 扱いの生参照を渡し、reducer が常に新しい object を返すことで変更検知を保つ
// (reducer は spread で必ず新オブジェクトを作り、muatation しない)。
import { createInitialModelManagerState, modelManagerReducer } from "./model-manager-reducer.js";

export class ModelManagerStore {
  constructor({ initialView } = {}) {
    this.state = createInitialModelManagerState({ view: initialView });
    this.reducer = modelManagerReducer;
    this.listeners = new Set();
  }

  dispatch(action) {
    this.state = this.reducer(this.state, action);
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state, action);
      } catch {
        // listener 側の描画エラーが store の整合性を壊さないようにする
      }
    }
    return action;
  }

  getState() {
    return this.state;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
