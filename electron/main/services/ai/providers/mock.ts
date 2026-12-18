import type { AiMessage } from "../../../../shared/services/ai-contract";

const replies = ["なるほど、それは面白い流れですね。", "ふふ、そのコメントは拾わざるを得ません。", "いい質問です。配信的にはおいしい展開ですね。", "はいはい、ツッコミどころ満載ですね。"];

// ニュース生成プロンプトへの応答は、v2 pipeline の品質ゲート (issue #191) を実際に通過する
// 形でなければならない — 短い一文だけを返す旧実装では too_short で rewrite 後に必ず失敗し、
// mock connector では Electron 上のニュース読み上げが一度も成功しなかった。
// ===TITLE===/===BODY=== などの出力契約マーカー (src/news/generation/news-output-contract.js)
// に従い、本文は topic mode の最低文字数を満たす長さで、重複文・未根拠の数値・長い英語
// セグメントを避けた決定的な文面にする。dev/test 専用 connector の fidelity 向上であり、
// 本番 provider の挙動には影響しない。
const MOCK_NEWS_TITLE = "ローカルPoCの動作確認が完了";
const MOCK_NEWS_BODY =
  "開発チームはローカル環境で動く配信AIコンパニオンの動作確認が完了したと発表しました。" +
  "今回確認されたのは、コメントへの音声応答とニュース読み上げの基本的な流れで、" +
  "特別な外部サービスを使わずに手元の環境だけで再現できる点が特徴です。" +
  "関係者によると、次の段階では表示面の連携強化が進められる見通しで、" +
  "利用者からの報告をもとに細かな調整が重ねられているといいます。" +
  "今後も段階的な確認が続けられる予定です。";
const MOCK_NEWS_RESPONSE = [
  `===TITLE===\n${MOCK_NEWS_TITLE}`,
  `===BODY===\n${MOCK_NEWS_BODY}`,
  `===SUMMARY===\n${MOCK_NEWS_TITLE}`,
  "===ENTITIES===\n",
  "===SOURCE_IDS===\n",
].join("\n");

let index = 0;
export async function mockChat(messages: AiMessage[], options: { stream: boolean; onToken(text: string): void }): Promise<{ text: string; usage: null }> {
  const last = [...messages].reverse().find((message) => message.role === "user");
  const text = Array.isArray(last?.content) && last.content.some((part) => part?.type === "image_url")
    ? "モック画面認識: エディタらしき画面が映っています。コードを書いている様子です。"
    : typeof last?.content === "string" && last.content.includes("ニュース")
      ? MOCK_NEWS_RESPONSE
      : `${replies[index++ % replies.length]}(モック応答)`;
  if (options.stream) options.onToken(text);
  return { text, usage: null };
}
