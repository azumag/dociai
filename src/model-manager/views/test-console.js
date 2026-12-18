// Sandbox test console (#82) — 導入した model を本番経路へ影響なく試す。
// issue の critical requirement: "test出力をSpeechQueue/OBS/CommentStoreへ流さない"。
// この module は localLlm.runtime IPC と DOM だけに依存し、speech/obs/comment 系の
// module を一切 import しない — 依存の不在そのものが分離の構造的証明であり、テストで固定する。
//
// stream: generate() が返す requestId に対応する generation event を購読し、token を
// 逐次表示する。terminal event (done/cancelled/error) で入力を再度有効化し metrics を出す。
import { GENERATION_EVENT_TYPE } from "../runtime-controller.js";

export function createTestConsole({ bridge }) {
  let activeRequestId = null;
  let unsub = null;
  let elements = null;
  // re-render (runtime state 変化) で DOM が作り直されても stream 表示を失わないよう、
  // 内容は instance state として保持し render 時に復元する。token は state に追加しつつ
  // 現在の element へも反映する。
  let outputText = "";
  let metricsText = "";

  function dispose() {
    unsub?.();
    unsub = null;
    activeRequestId = null;
  }

  function finishRun() {
    activeRequestId = null;
    unsub?.();
    unsub = null;
    if (elements) {
      elements.send.disabled = false;
      elements.stop.disabled = true;
    }
  }

  function render({ modelId = null } = {}) {
    const container = document.createElement("section");
    container.className = "test-console";
    const heading = document.createElement("h3");
    heading.textContent = "sandbox test";
    container.appendChild(heading);

    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = "ここでの入出力は読み上げ・OBS・コメント履歴へ流れません。";
    container.appendChild(note);

    const form = document.createElement("div");
    form.className = "test-console-input";
    const input = document.createElement("textarea");
    input.rows = 3;
    input.setAttribute("aria-label", "test prompt");
    input.dataset.mmKey = "test-console-input";
    form.appendChild(input);

    const send = document.createElement("button");
    send.type = "button";
    send.textContent = "送信";
    send.disabled = !modelId;
    const stop = document.createElement("button");
    stop.type = "button";
    stop.textContent = "停止";
    stop.disabled = true;
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "クリア";
    form.appendChild(send);
    form.appendChild(stop);
    form.appendChild(clear);
    container.appendChild(form);

    if (!modelId) {
      const noModel = document.createElement("p");
      noModel.className = "muted";
      noModel.textContent = "model を load すると test できます。";
      container.appendChild(noModel);
    }

    const output = document.createElement("pre");
    output.className = "test-console-output";
    output.setAttribute("aria-live", "polite");
    output.textContent = outputText;
    container.appendChild(output);

    const metrics = document.createElement("p");
    metrics.className = "muted test-console-metrics";
    metrics.textContent = metricsText;
    container.appendChild(metrics);

    elements = { input, send, stop, clear, output, metrics };

    clear.addEventListener("click", () => {
      outputText = "";
      metricsText = "";
      output.textContent = "";
      metrics.textContent = "";
    });
    stop.addEventListener("click", () => {
      if (activeRequestId) void bridge.localLlm.runtime.cancel(activeRequestId);
    });
    send.addEventListener("click", async () => {
      const prompt = input.value.trim();
      if (!prompt || activeRequestId) return;
      send.disabled = true;
      stop.disabled = false;
      outputText = "";
      metricsText = "";
      output.textContent = "";
      metrics.textContent = "";
      const result = await bridge.localLlm.runtime.generate({
        modelId,
        messages: [{ role: "user", content: prompt }],
      });
      if (!result.ok) {
        outputText = `エラー: ${result.error?.message ?? "送信に失敗しました"}`;
        output.textContent = outputText;
        finishRun();
        return;
      }
      activeRequestId = result.value.requestId;
      unsub = bridge.events.subscribe(GENERATION_EVENT_TYPE, (event) => {
        if (event.requestId !== activeRequestId) return;
        if (event.type === "token") {
          outputText += event.text;
          output.textContent = outputText;
        } else if (event.type === "done") {
          // done.text は全文だが token stream で既に描画済みなので再描画しない (二重表示になる)
          const m = event.metrics;
          metricsText = `${m.generatedTokens} tokens / ${m.totalGenerationMs}ms` + (m.tokensPerSecond ? ` (${m.tokensPerSecond.toFixed(1)} tok/s)` : "") + ` / prompt ${m.promptTokens} tokens / context ${m.contextSize}`;
          metrics.textContent = metricsText;
          finishRun();
        } else if (event.type === "cancelled") {
          metricsText = "キャンセルしました";
          metrics.textContent = metricsText;
          finishRun();
        } else if (event.type === "error") {
          metricsText = `エラー: ${event.error?.message ?? "不明"}`;
          metrics.textContent = metricsText;
          finishRun();
        }
      });
    });
    return container;
  }

  return { render, dispose };
}
