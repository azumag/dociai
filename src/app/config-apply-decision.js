// issue #246: 正規化済みconfigに差分がない場合はruntimeを再構築しない、の判定。
// 設定画面を変更なしで閉じた場合や同じ内容を保存/再読込した場合に、ニュースrunが
// 先頭からやり直されるのを防ぐ。比較はcanonical形 (key sort済み・secret key除外 —
// secretはconfigと別経路で管理されるため比較対象外で正しい) で行う。
// 起動直後 (currentConfig未設定) やruntime停止中は必ず適用する — 停止中のruntimeを
// 「差分なし」で放置しないため。
import { canonicalizeConfig } from "../config/config-canonicalize.js";

export function shouldSkipConfigApply({ currentConfig, nextConfig, runtimeRunning }) {
  if (!runtimeRunning || !currentConfig || !nextConfig) return false;
  return canonicalizeConfig(currentConfig) === canonicalizeConfig(nextConfig);
}
