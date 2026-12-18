// local-gguf connector adapter (issue #48)。ローカル GGUF model を他の AI provider と同じ
// chat() 契約へ接続する。設計原則に従い:
//  - provider 固有処理はこの adapter 内に閉じ込める (利用側へ分岐を広げない)
//  - load/unload を connector 利用側へ露出しない — 必要なら chat 内で暗黙に load する
//  - streaming/cancel/requestId は共通契約の optional extension として振る舞う
//  - cancel は generation stream 経由ではなく runtime.cancel(requestId) で行う
//    (createRequestContext の signal は abort 不能なので — contract.ts の設計メモ参照)
import type { AiMessage } from "../../../../shared/services/ai-contract";
import { ServiceError } from "../../service-error";
import type { LocalLlmService } from "../../local-llm/local-llm-service";
import { trimMessagesToTokenBudget } from "./local-context-trimmer";

type ChatOptions = {
  maxTokens: number;
  temperature?: number;
  stream: boolean;
  onToken(text: string): void;
};

export async function localGgufChat(
  runtime: LocalLlmService | undefined,
  config: { id: string; model: string },
  messages: AiMessage[],
  options: ChatOptions,
  signal: AbortSignal,
): Promise<{ text: string; usage: unknown; finishReason?: string }> {
  if (!runtime) {
    throw new ServiceError("UNAVAILABLE", "local runtime is not wired in this build", { serviceId: config.id, retryable: false });
  }
  // initialize は idempotent (service 内部で promise cache される) — 暗黙 load の前に
  // capability を確定させる。
  await runtime.initialize();
  const capabilities = runtime.getCapabilities();
  if (!capabilities.available) {
    throw new ServiceError("UNAVAILABLE", `local runtime is unavailable: ${capabilities.reason ?? "unknown reason"}`, { serviceId: config.id, retryable: false });
  }

  const context = runtime.createRequestContext("connector", undefined);
  const requestId = context.requestId;

  // 暗黙 load — resident model が異なる/いない場合のみ。BUSY (loading/unloading/generating)
  // は retryable として上位へ返し、利用側の retry policy に委ねる。
  const state = runtime.getState();
  const residentModelId = state.status === "ready" || state.status === "generating" ? state.model.modelId : null;
  if (residentModelId !== config.model) {
    if (state.status === "loading" || state.status === "unloading") {
      throw new ServiceError("UNAVAILABLE", `local runtime is busy (${state.status})`, { serviceId: config.id, retryable: true });
    }
    try {
      await runtime.load({ modelId: config.model }, context);
    } catch (error) {
      const code = (error as { code?: string }).code;
      const retryable = code === "BUSY" || code === "OUT_OF_MEMORY";
      throw new ServiceError(
        code === "OUT_OF_MEMORY" ? "BAD_REQUEST" : "UNAVAILABLE",
        `local model load failed: ${(error as Error).message}`,
        { serviceId: config.id, retryable },
      );
    }
  } else if (state.status === "generating") {
    // 同じ model が generating 中でも queue が直列化するので待たせる余地はあるが、
    // connector 契約では個別 request の独立性が前提 — retryable busy で返す。
    throw new ServiceError("UNAVAILABLE", "local runtime is generating; retry shortly", { serviceId: config.id, retryable: true });
  }

  // #48 token budget: 常駐 model の正確な contextSize と tokenizer で prompt を budget 内へ
  // 収める。renderer 側の文字数近似 trimming (context-builder) は provider 非依存のまま残し、
  // ここでは最終的な overflow 保証だけを行う — 小さい context の local model では文字数近似は
  // 日本語 prompt で容易に overflow するため。tokenize は同期かつ純粋関数なので呼び出しは安い。
  const readyState = runtime.getState();
  const contextSize = readyState.status === "ready" || readyState.status === "generating" ? readyState.model.contextSize : null;
  const tokenize = (text: string) => runtime.tokenize(text) ?? Math.ceil(text.length / 1.5);
  let effectiveMessages = messages;
  if (contextSize !== null) {
    // reserve: 応用生成分 (maxTokens) + chat template の overhead 余裕。template 非対称分は
    // 小さい model ほど致命的なので保守的に取る。
    const budgetTokens = Math.max(256, contextSize - options.maxTokens - 64);
    effectiveMessages = trimMessagesToTokenBudget(messages, budgetTokens, tokenize).messages;
  }

  // cancel 配線 — handle の abort を runtime.cancel へ橋渡しする。
  const onAbort = () => { runtime.cancel(requestId); };
  if (signal.aborted) {
    throw new ServiceError("CANCELLED", "request was cancelled before generation started", { serviceId: config.id, retryable: false });
  }
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    let text = "";
    let metrics: { promptTokens?: number; generatedTokens?: number; tokensPerSecond?: number | null; backend?: string } | null = null;
    for await (const event of runtime.generate({
      modelId: config.model,
      messages: effectiveMessages.map((message) => ({ role: message.role, content: typeof message.content === "string" ? message.content : JSON.stringify(message.content) })),
      maxTokens: options.maxTokens,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    }, context)) {
      if (event.type === "token") {
        text += event.text;
        if (options.stream) options.onToken(event.text);
      } else if (event.type === "done") {
        // done.text は stream 済み分を含む全文 — streaming 時は二重計上を避けて既存の
        // text を優先し、非 streaming 時は done.text を使う。
        if (!options.stream) text = event.text;
        metrics = event.metrics ?? null;
      } else if (event.type === "error") {
        throw new ServiceError("SERVER", `local generation failed: ${event.error?.message ?? "unknown error"}`, { serviceId: config.id, retryable: false });
      } else if (event.type === "cancelled") {
        throw new ServiceError("CANCELLED", "local generation was cancelled", { serviceId: config.id, retryable: false });
      }
    }
    // #48 受入条件「tokens/sec、token数、モデル名、backendを診断で確認できる」— local の
    // metrics は backend/tokensPerSecond まで持つので usage へそのまま載せる。remote provider
    // との共通形 (prompt/completion/total) を崩さず、additive な optional field とする。
    const usage = metrics
      ? {
          promptTokens: metrics.promptTokens ?? null,
          completionTokens: metrics.generatedTokens ?? null,
          totalTokens: (metrics.promptTokens ?? 0) + (metrics.generatedTokens ?? 0),
          tokensPerSecond: metrics.tokensPerSecond ?? null,
          backend: metrics.backend ?? null,
        }
      : null;
    return { text, usage, finishReason: "stop" };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
