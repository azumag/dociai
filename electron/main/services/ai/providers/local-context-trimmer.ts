// #48 token budget: adapter-side exact-fit trimming for the local-gguf connector.
//
// Why adapter-side rather than renderer-side (the issue's original file layout): the trimming
// must happen against the RESIDENT model's exact tokenizer and exact contextSize — both are
// main-process facts known only after the implicit load inside localGgufChat. The renderer
// cannot know them before the first generation (the model may not even be loaded yet), so a
// renderer-side implementation would fall back to character approximation in exactly the cases
// that matter. Trimming here instead follows the issue's own prime directive — "provider 固有
// 処理は connector adapter 内へ閉じ込める" — and the renderer path stays provider-agnostic.
//
// Trimming semantics: dociai prompts are composed as [system, user] where the user content is a
// stack of context sections (oldest first) ending with the instruction ("# 依頼"). Keeping the
// TAIL therefore preserves the request and newest context while sacrificing the oldest — the
// correct degradation order. The system message is never trimmed (it carries persona identity).
// Non-string (multimodal) contents are left untouched.

export type TrimmableMessage = { role: string; content: unknown };

export type TrimResult<T extends TrimmableMessage> = {
  messages: T[];
  trimmed: boolean;
  /** Approximate tokens removed by the final accepted trim — diagnostic only. */
  removedTokens: number;
};

export const TRIM_MARKER = "(前略: 文脈を切り詰めました)\n";

/** Iteratively shorten the largest non-system message until the total token count fits the
 * budget. `tokenize` must be the exact resident-model tokenizer; callers pass a fallback
 * character-ratio estimator only when the exact one is unavailable (the trimming then degrades
 * to the same approximation the runtime itself would use). At most `maxIterations` refinement
 * passes — token count is near-linear in byte length for a fixed tokenizer, so two passes
 * almost always converge; the cap exists only to bound pathological tokenizer edge cases. */
export function trimMessagesToTokenBudget<T extends TrimmableMessage>(
  messages: T[],
  budgetTokens: number,
  tokenize: (text: string) => number,
  { maxIterations = 3 }: { maxIterations?: number } = {},
): TrimResult<T> {
  const stringify = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content));
  const totalTokens = () => messages.reduce((sum, message) => sum + tokenize(stringify(message.content)), 0);

  let total = totalTokens();
  if (total <= budgetTokens) return { messages, trimmed: false, removedTokens: 0 };

  // Choose the trim victim: the largest non-system string-content message. If none exists
  // (all system / all non-string), there is nothing safe to trim — return unchanged and let
  // the runtime's own CONTEXT_OVERFLOW handling report the failure.
  const victimIndex = messages.reduce(
    (best, message, index) => {
      if (message.role === "system" || typeof message.content !== "string") return best;
      if (best === -1) return index;
      return (messages[index].content as string).length > (messages[best].content as string).length ? index : best;
    },
    -1,
  );
  if (victimIndex === -1) return { messages, trimmed: false, removedTokens: 0 };

  const working = [...messages];
  const victim = { ...working[victimIndex] } as T;
  working[victimIndex] = victim;
  let removedTokens = 0;

  for (let iteration = 0; iteration < maxIterations && total > budgetTokens; iteration += 1) {
    const content = victim.content as string;
    const contentTokens = tokenize(content);
    if (contentTokens === 0) break;
    const excess = total - budgetTokens;
    // chars-per-token measured from the ACTUAL content/token ratio of the victim — no fixed
    // constant, so Japanese-heavy and English-heavy prompts both converge in one or two passes.
    const charsPerToken = content.length / contentTokens;
    // Keep slightly less than the proportional share: iterative refinement is cheaper than a
    // second overflow, and the marker itself adds a few tokens.
    const targetTokens = Math.max(0, contentTokens - excess - tokenize(TRIM_MARKER) - 4);
    const targetChars = Math.floor(targetTokens * charsPerToken);
    if (targetChars <= 0) {
      victim.content = TRIM_MARKER + "(文脈は省略されました)";
    } else {
      victim.content = TRIM_MARKER + content.slice(content.length - targetChars);
    }
    const newContentTokens = tokenize(victim.content as string);
    removedTokens = Math.max(0, contentTokens - newContentTokens);
    total = total - contentTokens + newContentTokens;
  }

  return { messages: working, trimmed: true, removedTokens };
}
