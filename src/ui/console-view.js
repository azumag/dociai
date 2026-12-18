const speechLabels = { waiting: "待機", speaking: "発話中", done: "完了", submitted: "送信済", skipped: "スキップ", cancelled: "取消", dropped: "破棄", failed: "失敗" };

export class ConsoleView {
  constructor(document) { this.document = document; }
  element(selector) {
    const element = this.document.querySelector(selector);
    if (!element) throw new Error(`Required DOM element is missing: ${selector}`);
    return element;
  }
  appendSystemLog({ message, level, time }) {
    const li = this.document.createElement("li");
    if (level === "error") li.className = "is-error";
    if (level === "warn") li.className = "is-warn";
    li.innerHTML = `<span class="time">${time}</span>`;
    li.append(message);
    const log = this.element("#event-log");
    log.prepend(li);
    while (log.children.length > 200) log.lastChild.remove();
  }
  // NodeList には .find がない (実DOM) ので iteration で探す — fake DOM の array 返しに
  // 寄せたテストだけ通る実装を避ける。
  #findPartial(key) {
    for (const li of this.element("#reply-log").querySelectorAll("li")) {
      if (li.dataset?.partialKey === key) return li;
    }
    return null;
  }

  // issue #48 streaming UI: 生成中の partial reply を keyed に upsert する。key は requestId。
  // token batch ごとに呼ばれても同じ li を更新するだけなので DOM コストは確定行と同じオーダー。
  upsertPartialReply(model) {
    const existing = this.#findPartial(model.key);
    const time = existing?.dataset.partialTime ?? model.time;
    if (existing) existing.remove();
    const li = this.document.createElement("li");
    li.dataset.partialKey = model.key;
    li.dataset.partialTime = time;
    li.className = "reply-partial";
    const head = this.document.createElement("div");
    head.className = "reply-head";
    head.innerHTML = `<span class="persona-name"></span><span class="time">${time}</span><span>trigger: ${model.triggerId}</span><span class="partial-indicator">生成中…</span>`;
    head.querySelector(".persona-name").textContent = model.personaName;
    head.querySelector(".persona-name").style.setProperty("color", model.color);
    const body = this.document.createElement("div");
    body.className = "reply-text";
    body.textContent = model.text;
    li.append(head, body);
    const log = this.element("#reply-log");
    log.prepend(li);
  }

  // 生成終了時の後始末: mode "final"/"error" は確定行が別途 append されるので partial を
  // 除去するだけ。"stopped" は cancel/generation 変更で確定行が来ない経路 — 行を残して
  // 停止状態を表示する (issue #48 「cancel時はpartial表示を停止に遷移」)。
  settlePartialReply(key, mode) {
    const existing = this.#findPartial(key);
    if (!existing) return false;
    if (mode === "stopped") {
      const indicator = existing.querySelector(".partial-indicator");
      if (indicator) indicator.textContent = "停止";
      existing.className = "reply-partial reply-partial-stopped";
      delete existing.dataset.partialKey;
      return true;
    }
    existing.remove();
    return true;
  }

  appendReply(model) {
    const li = this.document.createElement("li");
    li.className = `reply-item${model.error ? " is-error" : ""}`;
    li.style.setProperty("--persona-color", model.color);
    const head = this.document.createElement("div");
    head.className = "reply-head";
    head.innerHTML = `<span class="persona-name"></span><span class="time">${model.time}</span><span>trigger: ${model.triggerId}</span>`;
    head.querySelector(".persona-name").textContent = model.personaName;
    if (model.contentLabel && model.contentTitle) {
      const detail = this.document.createElement("span");
      detail.textContent = `${model.contentLabel}: ${model.contentTitle.slice(0, 24)}`;
      head.append(detail);
    }
    const body = this.document.createElement("div");
    body.className = "reply-text";
    body.textContent = model.error ? `応答失敗: ${model.error}` : model.text;
    li.append(head, body);
    // #48: tokens/sec・token数・backend の診断表示。usage を返さない provider では
    // 行自体を出さない (remote は totalTokens のみ、local は backend/tokensPerSecond まで出る)。
    if (!model.error && model.usage) {
      const parts = [];
      // remote provider は snake_case (total_tokens)、local は camelCase (totalTokens) — 両方を受ける。
      const totalTokens = model.usage.totalTokens ?? model.usage.total_tokens;
      if (typeof totalTokens === "number" && totalTokens > 0) parts.push(`${totalTokens} tokens`);
      if (typeof model.usage.tokensPerSecond === "number") parts.push(`${model.usage.tokensPerSecond.toFixed(1)} tok/s`);
      if (model.usage.backend) parts.push(`backend: ${model.usage.backend}`);
      if (parts.length) {
        const metrics = this.document.createElement("div");
        metrics.className = "reply-metrics";
        metrics.textContent = parts.join(" · ");
        li.append(metrics);
      }
    }
    const log = this.element("#reply-log");
    log.prepend(li);
    while (log.children.length > 80) log.lastChild.remove();
  }
  renderConfig(model) {
    const element = this.element("#config-status");
    element.textContent = model.loaded ? `設定: 読込済 (${model.source} ${model.time})` : "設定: 未読込";
    element.className = `chip ${model.loaded ? "is-ok" : "is-warn"}`;
  }
  renderTally(personas) {
    const tally = this.element("#tally"); tally.replaceChildren();
    for (const persona of personas) {
      const lamp = this.document.createElement("span");
      lamp.className = `tally-lamp is-${persona.state}`;
      lamp.title = { off: "無効", ready: "待機", thinking: "思考中", speaking: "発話中" }[persona.state];
      const dot = this.document.createElement("span"); dot.className = "dot";
      lamp.append(dot, persona.name); tally.append(lamp);
    }
  }
  renderConnectors(connectors) {
    const list = this.element("#connector-list"); list.replaceChildren();
    for (const connector of connectors) {
      const li = this.document.createElement("li");
      li.innerHTML = `<div class="grow"><div class="name"></div><div class="detail"></div></div>`;
      li.querySelector(".name").textContent = connector.id;
      li.querySelector(".detail").textContent = `${connector.provider} / ${connector.model} / key: ${connector.apiKeyMasked}`;
      list.append(li);
    }
    if (!list.children.length) list.innerHTML = `<li class="detail">設定を読み込むと表示されます</li>`;
    const failed = connectors.filter((connector) => connector.apiKeyMasked === "(初期化失敗)").length;
    this.element("#connector-summary").textContent = connectors.length ? `${connectors.length}件${failed ? ` · 要確認 ${failed}` : ""}` : "未設定";
  }
  renderPersonas(personas, actions) {
    const list = this.element("#persona-list");
    if (personas.length) for (const item of [...list.children]) if (!("personaId" in item.dataset)) item.remove();
    // id ごとに待ち行列で持つ: 設定は同じidのペルソナを複数持てるため、Mapに1件だけ入れると
    // 取りこぼした側が末尾に残り続け、周期更新のたびにリストが伸びる。
    const existing = new Map();
    for (const item of list.querySelectorAll("li[data-persona-id]")) {
      const queued = existing.get(item.dataset.personaId);
      if (queued) queued.push(item); else existing.set(item.dataset.personaId, [item]);
    }
    for (const [index, persona] of personas.entries()) {
      let li = existing.get(persona.id)?.shift();
      if (!li) {
        li = this.document.createElement("li"); li.dataset.personaId = persona.id;
        const dot = this.document.createElement("span"); dot.className = "persona-dot";
        const grow = this.document.createElement("div"); grow.className = "grow"; grow.innerHTML = `<div class="name"></div><div class="detail"></div>`;
        const switchLabel = this.document.createElement("label"); switchLabel.className = "switch"; switchLabel.title = "ペルソナのON/OFF";
        const checkbox = this.document.createElement("input"); checkbox.type = "checkbox";
        checkbox.addEventListener("change", () => li._personaActions.setPersonaEnabled(li.dataset.personaId, checkbox.checked));
        const track = this.document.createElement("span"); track.className = "track"; switchLabel.append(checkbox, track);
        const fire = this.document.createElement("button"); fire.type = "button"; fire.textContent = "発話"; fire.title = "このペルソナを手動で発話させる";
        fire.addEventListener("click", () => li._personaActions.firePersona(li.dataset.personaId));
        li.append(dot, grow, switchLabel, fire);
      }
      li._personaActions = actions;
      const dot = li.querySelector(".persona-dot"); dot.className = `persona-dot is-${persona.state}`; dot.style.background = persona.dotColor;
      li.querySelector(".name").textContent = persona.name; li.querySelector(".detail").textContent = persona.detail;
      li.querySelector(".switch input").checked = persona.enabled;
      if (list.children[index] !== li) list.insertBefore(li, list.children[index] ?? null);
    }
    for (const queued of existing.values()) for (const li of queued) li.remove();
    if (!list.children.length) list.innerHTML = `<li class="detail">設定を読み込むと表示されます</li>`;
    const enabled = personas.filter((persona) => persona.enabled).length;
    const active = personas.filter((persona) => persona.state === "speaking" || persona.state === "thinking").length;
    this.element("#persona-summary").textContent = personas.length ? `有効 ${enabled}/${personas.length}${active ? ` · 稼働中 ${active}` : ""}` : "未設定";
  }
  renderTriggers(triggers, actions) {
    const list = this.element("#trigger-list"); list.replaceChildren();
    for (const trigger of triggers) {
      const li = this.document.createElement("li");
      const badge = this.document.createElement("span"); badge.className = "badge"; badge.textContent = trigger.type;
      const grow = this.document.createElement("div"); grow.className = "grow"; grow.innerHTML = `<div class="name"></div><div class="detail"></div>`;
      grow.querySelector(".name").textContent = trigger.id; grow.querySelector(".detail").textContent = trigger.detail;
      const fire = this.document.createElement("button"); fire.type = "button"; fire.textContent = "発火"; fire.addEventListener("click", () => actions.fireTrigger(trigger.id));
      li.append(badge, grow, fire); list.append(li);
    }
    if (!list.children.length) list.innerHTML = `<li class="detail">設定を読み込むと表示されます</li>`;
    const unused = triggers.filter((trigger) => trigger.unused).length;
    this.element("#trigger-summary").textContent = triggers.length ? `${triggers.length}件${unused ? ` · 未使用 ${unused}` : ""}` : "未設定";
  }
  renderSpeech(model) {
    this.element("#speech-current").textContent = model.current ? `${model.current.personaName}: ${model.current.text}` : "再生中なし";
    this.element("#speech-diagnostics").textContent = model.diagnostics;
    const chip = this.element("#speech-state"); chip.textContent = model.status; chip.className = model.statusClass;
  }
  renderComments(comments) {
    const list = this.element("#comment-log"); list.replaceChildren();
    for (const comment of comments) {
      const li = this.document.createElement("li"); li.innerHTML = `<span class="time">${comment.time}</span><span class="author"></span>`;
      li.querySelector(".author").textContent = comment.author; li.append(comment.text);
      // badgeを先にappendしてから (PRレビュー指摘) — .comment-log liは4列gridなので、
      // translationをbadgeより後に置くことで、grid-column:1/-1で幅いっぱいに広がった
      // translationが自動的に次の行へ折り返り、badgeは本来のcol4に残る。逆順だと
      // translationがcol4を奪ってbadgeが行2へ落ちる (実機検証で確認)。
      if (comment.speechState) {
        const badge = this.document.createElement("span");
        badge.className = `badge state-${comment.speechState}`;
        badge.textContent = speechLabels[comment.speechState] ?? comment.speechState;
        li.append(badge);
      }
      if (comment.translatedText) {
        const translated = this.document.createElement("span");
        translated.className = "comment-translation";
        translated.textContent = `→ ${comment.translatedText}`;
        li.append(translated);
      }
      list.append(li);
    }
  }
  renderDebug(model) {
    this.element("#debug-meta").textContent = model.meta;
    this.element("#debug-prompt").textContent = model.text;
  }
}
