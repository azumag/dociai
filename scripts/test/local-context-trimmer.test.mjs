// #48: local-context-trimmer — token budget に合わせた adapter 側 trimming の検証。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);

async function loadTrimmer() {
  const result = await build({
    stdin: {
      contents: `export { trimMessagesToTokenBudget, TRIM_MARKER } from "./electron/main/services/ai/providers/local-context-trimmer.ts";`,
      resolveDir: repoRoot,
      sourcefile: "trimmer-test.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-trimmer-test-"));
  const file = path.join(directory, "modules.mjs");
  await fs.writeFile(file, result.outputFiles[0].text);
  return { modules: await import(file), directory };
}

// 日本語混合を意識した fake tokenizer: 1 token per 1.5 chars (切り上げ)
const fakeTokenize = (text) => Math.ceil(text.length / 1.5);

test("under budget: messages pass through unchanged and trimmed=false", async () => {
  const { modules, directory } = await loadTrimmer();
  try {
    const messages = [
      { role: "system", content: "you are a cat" },
      { role: "user", content: "short prompt" },
    ];
    const result = modules.trimMessagesToTokenBudget(messages, 1000, fakeTokenize);
    assert.equal(result.trimmed, false);
    assert.deepEqual(result.messages, messages);
    assert.equal(result.removedTokens, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("over budget: largest non-system message is tail-preserved trimmed with marker; system untouched", async () => {
  const { modules, directory } = await loadTrimmer();
  try {
    const oldContext = "UNIQUE-HEAD-MARKER " + "古いコメント部。".repeat(200); // ~1400 chars
    const instruction = "# 依頼\nこのコメントに返答してください。";
    const userContent = `${oldContext}\n\n${instruction}`;
    const systemContent = "persona system prompt";
    const messages = [
      { role: "system", content: systemContent },
      { role: "user", content: userContent },
    ];
    const budget = 300; // tokens — user content alone is ~930 tokens at 1.5 chars/token
    const result = modules.trimMessagesToTokenBudget(messages, budget, fakeTokenize);
    assert.equal(result.trimmed, true);
    assert.equal(result.messages[0].content, systemContent, "system never trimmed");
    const trimmedUser = result.messages[1].content;
    assert.ok(trimmedUser.startsWith(modules.TRIM_MARKER), "trim marker prepended");
    assert.ok(trimmedUser.endsWith(instruction), "TAIL (instruction) preserved");
    assert.ok(trimmedUser.length < userContent.length, "content actually shortened");
    assert.ok(!trimmedUser.includes("UNIQUE-HEAD-MARKER"), "oldest head context sacrificed");
    const total = result.messages.reduce((sum, m) => sum + fakeTokenize(m.content), 0);
    assert.ok(total <= budget, `fits budget after trim: ${total} <= ${budget}`);
    assert.ok(result.removedTokens > 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("multi-iteration convergence: pathological ratios still terminate within maxIterations and never loop", async () => {
  const { modules, directory } = await loadTrimmer();
  try {
    const huge = "x".repeat(10000);
    const messages = [{ role: "user", content: huge }];
    const result = modules.trimMessagesToTokenBudget(messages, 100, fakeTokenize);
    const total = fakeTokenize(result.messages[0].content);
    assert.ok(total <= 100, `converged: ${total}`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("non-string (multimodal) content is never chosen as trim victim", async () => {
  const { modules, directory } = await loadTrimmer();
  try {
    const vision = [{ type: "image", data: "aaaa" }];
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: vision },
    ];
    const result = modules.trimMessagesToTokenBudget(messages, 1, fakeTokenize);
    assert.equal(result.trimmed, false, "nothing safe to trim — unchanged for runtime to report CONTEXT_OVERFLOW");
    assert.equal(result.messages[1].content, vision);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("when even an empty victim does not fit, trimming still returns rather than throwing", async () => {
  const { modules, directory } = await loadTrimmer();
  try {
    const messages = [
      { role: "system", content: "s".repeat(3000) }, // oversized system — untrimmable by design
      { role: "user", content: "u".repeat(3000) },
    ];
    const result = modules.trimMessagesToTokenBudget(messages, 50, fakeTokenize);
    assert.equal(result.trimmed, true, "best effort happened");
    assert.ok((result.messages[1].content).length < 3000, "victim still reduced");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
