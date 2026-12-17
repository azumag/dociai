// stream-topic 入力選別 (issue #293)
// 「只今のトピック」要約の入力として使う発言を選別する純粋関数群。
// 対象: Twitchチャットの視聴者コメント (source: twitch) / 手動入力 (source: manual) /
//       コメントに対するAIペルソナ応答 (kind: reply — responseCoordinator経由のものだけが
//       ここへ届くよう配線する。ニュース/お題読み上げのreplyはresponseCoordinatorを通らない)。
// 除外: URLのみ・エモート/絵文字のみの発言、同一視聴者の連投 (新規性フィルタ)、
//       excludeAfterMarker 以降の本文 (issue #254の既存運用と一致)。

function truncateAtMarker(text, marker) {
  if (!marker) return text;
  const index = text.indexOf(marker);
  if (index === -1) return text;
  return text.slice(0, index).trimEnd();
}

const URL_ONLY_RE = /^\s*(?:https?:\/\/\S+\s*)+$/;
// 絵文字 (Unicode emoji)・カスタムエモート名らしきトークン・空白だけで構成される発言を弾く。
// カスタムエモートは emotes フィールドがある場合にそのコードを取り除いて判定する。
const EMOJI_RE = /[\p{Extended_Pictographic}\u200d\ufe0f]/gu;

function stripEmoji(text) {
  return text.replace(EMOJI_RE, "");
}

function emoteCodes(emotes) {
  if (!emotes) return [];
  if (Array.isArray(emotes)) return emotes.map(String);
  // Twitch IRC 由来の "emoteId:positions" マップ形などはコード名を持たないことがある。
  // その場合は絵文字判定だけにフォールバックする (誤って本文を消さないため)。
  return [];
}

export function isSubstantiveText(text, { emotes = null } = {}) {
  const raw = String(text ?? "");
  if (!raw.trim()) return false;
  if (URL_ONLY_RE.test(raw)) return false;
  let body = raw;
  for (const code of emoteCodes(emotes)) {
    if (code) body = body.split(code).join(" ");
  }
  body = stripEmoji(body).replace(/[\s\p{P}\p{S}]/gu, "");
  // 句読点・記号を除いて何も残らなければ実質エモート/絵文字のみとみなす。
  return body.length > 0;
}

export function prepareInputText(text, { excludeAfterMarker = "" } = {}) {
  return truncateAtMarker(String(text ?? ""), excludeAfterMarker).trim();
}

// kind: "comment" (viewer/manual) or "reply" (AI persona応答) の入力1件を正規化する。
// 受け付けない場合は null。返る形: { kind, author, text, time } — author は要約プロンプトの
// 発言者区別にだけ使い、出力側では機械的に除去される (issue #293 のプライバシー要件)。
export function normalizeInput(entry, { excludeAfterMarker = "", includeManual = true } = {}) {
  if (!entry || typeof entry !== "object") return null;
  const kind = entry.kind === "reply" ? "reply" : entry.kind === "comment" ? "comment" : null;
  if (!kind) return null;
  if (kind === "comment") {
    const source = String(entry.source ?? "twitch");
    if (source === "manual" && !includeManual) return null;
    if (source !== "twitch" && source !== "manual") return null;
  }
  const text = prepareInputText(entry.text, { excludeAfterMarker });
  if (!isSubstantiveText(text, { emotes: entry.emotes ?? null })) return null;
  const time = Number(entry.time) || Date.now();
  return { kind, author: String(entry.author ?? entry.personaName ?? ""), text, time };
}

// 連投フィルタ: 同一 author の連続した発言は先頭1件だけを残し、続きを「連投」として除外する
// (新規性フィルタ)。時系列順の入力列に対して適用する。reply は author がペルソナ名なので
// 視聴者連投とは混ざらない。
export function collapseConsecutiveAuthors(items) {
  const out = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    if (prev && prev.kind === item.kind && prev.author === item.author && item.author !== "") {
      continue;
    }
    out.push(item);
  }
  return out;
}
