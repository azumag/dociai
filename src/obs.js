// OBS表示モード (issue #14)
// 操作卓 (index.html) から BroadcastChannel 経由で最新コメント・AI応答・発話状態を受け取り、
// 配信画面に載せられる最小限の表示だけを行う。操作要素は置かない。
//
// 透明背景: obs.html?transparent=1 で背景を透過する (OBSブラウザソース向け)。
// 制約と運用方法は docs/obs-mode.md を参照。

const $ = (sel) => document.querySelector(sel);

if (new URLSearchParams(location.search).has("transparent")) {
  document.body.classList.add("transparent");
}

import { ObsClient } from "./obs-client/obs-client.js";
import { BroadcastChannelTransport } from "./obs/transports/broadcast-channel-transport.js";
import { ElectronIpcTransport } from "./obs/transports/electron-ipc-transport.js";

const transport = globalThis.dociai?.obs ? new ElectronIpcTransport() : new BroadcastChannelTransport();
let received = false;
const connection = $("#obs-connection");

// issue #193: 出典表示は他のcue (comment/reply/speech) と違い「今読み上げている最新の記事」の
// 一時的な注記であって、ずっと表示し続けるものではない — 一定時間後に自動で消す。次の記事の
// 出典が届いたら (renderAttribution() の再呼び出しで) 前のtimerは必ずクリアしてから張り直す。
const ATTRIBUTION_TTL_MS = 20_000;
let attributionHideTimer = null;

function renderAttribution(payload) {
  clearTimeout(attributionHideTimer);
  $("#obs-attribution-title").textContent = payload.title ?? "";
  const list = $("#obs-attribution-list");
  list.replaceChildren();
  for (const entry of payload.attribution ?? []) {
    const li = document.createElement("li");
    li.textContent = entry.sourceName || "出典不明";
    list.append(li);
  }
  // snapshot再送 (再接続直後) で届いた古いattributionが、届いた瞬間からまた丸ごとTTL分
  // 表示され直さないよう、元のtime基準で残り時間を計算する。
  const elapsedMs = Date.now() - (Number(payload.time) || Date.now());
  const remainingMs = Math.max(0, ATTRIBUTION_TTL_MS - elapsedMs);
  if (remainingMs <= 0) { $("#obs-attribution").hidden = true; return; }
  $("#obs-attribution").hidden = false;
  attributionHideTimer = setTimeout(() => { $("#obs-attribution").hidden = true; }, remainingMs);
}

// issue #293: 「只今のトピック」cue。visible:false (操作卓で停止/非表示) なら即隠し、
// stale フラグで淡色化する。snapshot 再送 (再接続直後) でも同じ描画を通る。
function renderTopic(payload) {
  const card = $("#obs-topic");
  if (!card) return;
  if (payload.visible === false || !payload.text) { card.hidden = true; return; }
  $("#obs-topic-text").textContent = payload.text;
  card.classList.toggle("stale", payload.stale === true);
  card.hidden = false;
}

function render(type, payload) {
  if (!received) { received = true; $("#obs-waiting").hidden = true; }
  if (type === "topic") renderTopic(payload);
  if (type === "comment") { $("#obs-comment-author").textContent = payload.author; $("#obs-comment-text").textContent = payload.text; $("#obs-comment").hidden = false; }
  if (type === "reply") { const reply = $("#obs-reply"); reply.style.setProperty("--persona-color", payload.color ?? ""); $("#obs-reply-persona").textContent = payload.personaName; $("#obs-reply-text").textContent = payload.text; reply.hidden = false; }
  if (type === "speech") { const speaking = payload.state === "speaking"; $("#obs-speaking").hidden = !speaking; if (speaking) $("#obs-speaking-name").textContent = `ON AIR — ${payload.personaName}`; }
  if (type === "news-attribution") renderAttribution(payload);
}

// issue #201: overlay cue の受け口。描画そのものは #202 (renderer) の仕事なので、この層では
// protocol 検証通過の ack と transient state の管理だけを行う。短命演出は disconnect/stale で
// 即 clear し (comment/reply/speech は既存どおり保持)、reload/resync 後は新規 cue のみ再生する。
const activeOverlayCues = new Map();
function clearOverlayCues() { activeOverlayCues.clear(); }
function handleOverlayCue(payload, { sendAck }) {
  // validation/expiration は client 層で済んでいる。accepted は「validation/asset準備の
  // protocol 面の成功」を意味し、実際の描画 start/complete は renderer が将来送る。
  sendAck?.("accepted");
  activeOverlayCues.set(payload.cueInstanceId, payload);
}
function handleOverlayControl(payload, { synthetic } = {}) {
  if (payload.command === "clear-all") { clearOverlayCues(); return; }
  if (payload.command === "stop-cue") { activeOverlayCues.delete(payload.cueInstanceId); return; }
  if (payload.command === "stop-channel") {
    for (const [id, cue] of activeOverlayCues) if ((cue.cue?.policy?.channel ?? cue.policy?.channel) === payload.channel) activeOverlayCues.delete(id);
  }
}

const client = new ObsClient({
  transport: {
    start(listener) { return transport.start((message) => { if (message?.protocolVersion) listener(message); else render(message?.type, message?.payload ?? {}); }); },
    send: (message) => transport.send(message), stop: () => transport.stop(),
  },
  onOverlayCue: handleOverlayCue,
  onOverlayControl: handleOverlayControl,
  onState(status) {
    connection.textContent = ({ connected: "接続済み", stale: "再接続中（表示は保持）", disconnected: "操作卓未接続", incompatible: "protocol 非互換", error: "通信エラー", waiting: "接続待機中" })[status] ?? status; connection.dataset.state = status;
    // 短命演出は接続が切れた瞬間に意味を失うので即clearする。incompatible/error も同様。
    if (status !== "connected") clearOverlayCues();
  },
  onSnapshot(snapshot) { if (snapshot.comment) render("comment", snapshot.comment); if (snapshot.reply) render("reply", snapshot.reply); if (snapshot.speech) render("speech", snapshot.speech); if (snapshot.attribution) render("news-attribution", snapshot.attribution); if (snapshot.topic) render("topic", snapshot.topic); },
});
client.start();
setInterval(() => { client.heartbeat(); client.tick(); }, 1_000);
