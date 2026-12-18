// Input validation for the local-llm runtime IPC surface (#45 wiring). Same role as
// translation-input.ts: register.ts stays thin, and this module has zero Electron
// dependencies so the validation boundary is unit-testable in plain Node.
import { PublicIpcError } from "../../shared/errors";
import { expectRecord, expectString } from "../../shared/validation";
import type { GenerateInput, LoadModelInput, LocalLlmChatMessage } from "../../shared/local-llm/contract";

function parseMessages(value: unknown): LocalLlmChatMessage[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw new PublicIpcError("INVALID_INPUT", "messagesは1〜64件の配列で指定してください");
  return value.map((raw) => {
    const message = expectRecord(raw, "chat message");
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") throw new PublicIpcError("INVALID_INPUT", "message roleが不正です");
    if (!("content" in message)) throw new PublicIpcError("INVALID_INPUT", "message contentが必要です");
    return { role: message.role, content: message.content };
  });
}

export function parseRuntimeLoadInput(input: unknown): LoadModelInput {
  const payload = expectRecord(input, "runtime load input");
  const modelId = expectString(payload.modelId, "modelId", 256);
  if (payload.contextSize !== undefined && (typeof payload.contextSize !== "number" || !Number.isSafeInteger(payload.contextSize) || payload.contextSize < 1 || payload.contextSize > 1_000_000)) throw new PublicIpcError("INVALID_INPUT", "contextSizeが不正です");
  if (payload.force !== undefined && typeof payload.force !== "boolean") throw new PublicIpcError("INVALID_INPUT", "forceが不正です");
  return {
    modelId,
    ...(payload.contextSize !== undefined ? { contextSize: payload.contextSize as number } : {}),
    ...(payload.force === true ? { force: true } : {}),
  };
}

export function parseRuntimeUnloadInput(input: unknown): { force?: boolean } {
  if (input === undefined || input === null) return {};
  const payload = expectRecord(input, "runtime unload input");
  if (payload.force !== undefined && typeof payload.force !== "boolean") throw new PublicIpcError("INVALID_INPUT", "forceが不正です");
  return payload.force === true ? { force: true } : {};
}

export function parseRuntimeGenerateInput(input: unknown): GenerateInput {
  const payload = expectRecord(input, "runtime generate input");
  const modelId = expectString(payload.modelId, "modelId", 256);
  const messages = parseMessages(payload.messages);
  if (payload.maxTokens !== undefined && (typeof payload.maxTokens !== "number" || !Number.isSafeInteger(payload.maxTokens) || payload.maxTokens < 1 || payload.maxTokens > 100_000)) throw new PublicIpcError("INVALID_INPUT", "maxTokensが不正です");
  if (payload.temperature !== undefined && (typeof payload.temperature !== "number" || payload.temperature < 0 || payload.temperature > 4)) throw new PublicIpcError("INVALID_INPUT", "temperatureが不正です");
  return {
    modelId,
    messages,
    ...(payload.maxTokens !== undefined ? { maxTokens: payload.maxTokens as number } : {}),
    ...(payload.temperature !== undefined ? { temperature: payload.temperature as number } : {}),
  };
}
