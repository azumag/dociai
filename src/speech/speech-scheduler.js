import { createSpeechItem, TERMINAL_SPEECH_STATES } from "./speech-item.js";
import { transitionSpeechItem } from "./speech-state-machine.js";
import { normalizeSpeechPolicy } from "./speech-policy.js";
import { SpeechHistory } from "./speech-history.js";
import { SpeechMetrics } from "./speech-metrics.js";

export class SpeechScheduler {
  constructor(policy = {}, { now = () => Date.now() } = {}) {
    this.policy = normalizeSpeechPolicy(policy);
    this.now = now;
    this.current = null;
    this.resumeNext = null;
    this.pending = [];
    this.history = new SpeechHistory(this.policy.maxHistory);
    this.metrics = new SpeechMetrics();
    this.held = false;
  }

  enqueue(input) {
    const now = this.now();
    this.expire(now);
    const item = createSpeechItem(input, now);
    if (item.deadlineAt != null && item.deadlineAt <= now) return this.#drop(item, "deadline-expired");
    // preserve項目 (issue #277: コメント読み上げ / #285: AI応答) は、待機時間・キュー上限
    // による自動破棄の対象外。期限切れで失われないよう、上限チェックもスキップして常に受け入れる。
    // issue #253: disableAutomaticDrop が有効なら全項目を同じ扱いにする (上限チェックを
    // スキップすれば source/global-overflow 系と priority-protected 系の破棄は発生しない)。
    if (!item.preserve && !this.policy.disableAutomaticDrop) {
      const sourceItems = () => this.pending.filter((entry) => entry.source === item.source);
      if (sourceItems().length >= this.policy.maxPendingPerSource && !this.#makeRoom(item, sourceItems(), "source-overflow")) return item;
      if (this.pending.length >= this.policy.maxPending && !this.#makeRoom(item, this.pending, "global-overflow")) return item;
    }
    this.pending.push(item);
    this.pending.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    this.metrics.enqueued++;
    return item;
  }

  take(preferPending = null, { allowBypassMicHold = false } = {}) {
    if (this.current) return null;
    if (this.held && !allowBypassMicHold) return null;
    this.expire();
    const onlyBypass = this.held && allowBypassMicHold;
    const item = onlyBypass ? this.#nextPending(preferPending, { onlyBypass }) : (this.resumeNext ?? this.#nextPending(preferPending, { onlyBypass }));
    if (!item) return null;
    if (item === this.resumeNext) this.resumeNext = null;
    else this.pending.splice(this.pending.indexOf(item), 1);
    item.resumeNext = false;
    this.current = item;
    transitionSpeechItem(item, "speaking", { now: this.now() });
    this.metrics.started++;
    return item;
  }

  // 次に take() されるはずのアイテムを、キューから取り除かずに覗き見る。
  // SpeechQueue が「このアイテムを今始めてよいか (例: コメント読み上げの間隔)」を
  // 判断してから実際に take() するために使う。
  peekNext(preferPending = null, { allowBypassMicHold = false } = {}) {
    this.expire();
    if (this.held && !allowBypassMicHold) return null;
    const onlyBypass = this.held && allowBypassMicHold;
    return !onlyBypass ? (this.resumeNext ?? this.#nextPending(preferPending, { onlyBypass })) : this.#nextPending(preferPending, { onlyBypass });
  }

  complete(item, state, details = {}) {
    if (this.current !== item) return false;
    transitionSpeechItem(item, state, { now: this.now(), ...details });
    this.current = null;
    this.history.add(item);
    this.metrics.terminal++;
    return true;
  }

  removePending(item, state = "skipped", details = {}) {
    const index = this.pending.indexOf(item);
    if (index < 0) return false;
    this.pending.splice(index, 1);
    transitionSpeechItem(item, state, { now: this.now(), ...details });
    this.history.add(item);
    this.metrics.terminal++;
    return true;
  }

  removeResumeNext(state = "skipped", details = {}) {
    const item = this.resumeNext;
    if (!item) return false;
    this.resumeNext = null;
    transitionSpeechItem(item, state, { now: this.now(), ...details });
    this.history.add(item);
    this.metrics.terminal++;
    return true;
  }

  requeueCurrent() {
    if (!this.current) return false;
    const item = this.current;
    transitionSpeechItem(item, "held", { now: this.now() });
    transitionSpeechItem(item, "waiting", { now: this.now() });
    this.current = null;
    this.pending.push(item);
    this.pending.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    return true;
  }

  restorePending(items) {
    const existing = this.pending;
    this.pending = [];
    const restored = [];
    const current = items.find((item) => item.runtimeReloadCurrent);
    if (current) this.resumeNext = createSpeechItem({ ...current, resumeNext: true }, current.createdAt);
    // Existing user-queued items are never silently discarded just because the
    // new configuration lowers a pending limit. New items added while the new
    // runtime was starting are appended after the transferred queue.
    for (const item of items.filter((item) => !item.runtimeReloadCurrent)) {
      const restoredItem = createSpeechItem(item, item.createdAt);
      this.pending.push(restoredItem);
      restored.push(restoredItem);
    }
    this.pending.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    for (const item of existing) {
      const candidate = item;
      const sourceCount = this.pending.filter((entry) => entry.source === candidate.source).length;
      // preserve項目 (issue #277: コメント読み上げ / #285: AI応答) はランタイム復元時の上限超過でも破棄しない。
      // issue #253: disableAutomaticDrop でも runtime-restore-overflow は破棄しない。
      if (!candidate.preserve && !this.policy.disableAutomaticDrop && (sourceCount >= this.policy.maxPendingPerSource || this.pending.length >= this.policy.maxPending)) {
        this.#drop(candidate, "runtime-restore-overflow");
      } else {
        this.pending.push(candidate);
        this.pending.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
        this.metrics.enqueued++;
        restored.push(candidate);
      }
    }
    return restored.length;
  }

  expire(now = this.now()) {
    if (this.held && !this.policy.expireWhileHeld) return 0;
    let count = 0;
    for (const item of [...this.pending]) {
      // preserve項目 (issue #277: コメント読み上げ / #285: AI応答) は待機時間経過で破棄しない。
      if (item.preserve) continue;
      const deadlineExpired = item.deadlineAt != null && item.deadlineAt <= now;
      // issue #253: disableAutomaticDrop では max-age による破棄を行わない。
      // deadlineAt は呼び出し元が明示した意味のある期限なので、従来どおり破棄する。
      const agedOut = !this.policy.disableAutomaticDrop && now - item.createdAt > this.policy.maxAgeMs;
      if (deadlineExpired || agedOut) {
        this.pending.splice(this.pending.indexOf(item), 1);
        this.#drop(item, deadlineExpired ? "deadline-expired" : "max-age");
        count++;
      }
    }
    return count;
  }

  snapshot() {
    const clone = (item) => item ? Object.freeze({ ...item, voice: Object.freeze({ ...item.voice }) }) : null;
    return Object.freeze({
      current: clone(this.current ?? this.resumeNext),
      pending: Object.freeze(this.pending.map(clone)),
      history: Object.freeze(this.history.snapshot()),
      metrics: this.metrics.snapshot(),
      oldestPendingAgeMs: this.pending.length ? Math.max(0, this.now() - Math.min(...this.pending.map((item) => item.createdAt))) : 0,
    });
  }

  #makeRoom(incoming, candidates, reason) {
    // preserve項目 (issue #277: コメント読み上げ / #285: AI応答) は破棄候補にしない。
    const removable = candidates.filter((entry) => !entry.preserve).sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
    if (this.policy.overflow === "drop-new") { this.#drop(incoming, reason); return false; }
    if (this.policy.overflow === "aggregate" && this.policy.aggregate) {
      const target = removable[0];
      if (target && this.policy.aggregate(target, incoming)) { this.#drop(incoming, "aggregated"); return false; }
    }
    const target = this.policy.overflow === "replace-latest"
      ? [...removable].sort((a, b) => b.sequence - a.sequence)[0]
      : removable[0];
    // 追い出し候補がpreserveだけ (または皆無) のときは、コメントを守るために新規項目を
    // 除外する。コメントが失われることはない (news/topicsはdrop→resetUnreadで再試行される)。
    // drop-new (上) と同じく、キューが上限超過で増え続けるのも防ぐ。
    if (!target || target.priority > incoming.priority) { this.#drop(incoming, `${reason}-priority-protected`); return false; }
    this.pending.splice(this.pending.indexOf(target), 1);
    this.#drop(target, reason);
    return true;
  }

  #drop(item, reason) {
    if (!TERMINAL_SPEECH_STATES.has(item.state)) transitionSpeechItem(item, "dropped", { now: this.now(), dropReason: reason });
    this.history.add(item);
    this.metrics.terminal++;
    this.metrics.recordDrop(reason);
    return item;
  }

  #nextPending(preferPending, { onlyBypass = false } = {}) {
    const candidates = onlyBypass ? this.pending.filter((entry) => entry.bypassMicHold) : this.pending;
    if (!preferPending) return candidates[0] ?? null;
    return candidates.find(preferPending) ?? candidates[0] ?? null;
  }
}
