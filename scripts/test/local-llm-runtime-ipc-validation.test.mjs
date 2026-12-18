// #45 runtime wiring: validation boundary of the runtime IPC surface. Same role as
// translation-ipc-validation.test.mjs — the parser module is Electron-free so this runs in
// plain Node; end-to-end wiring through a real Electron instance is covered by
// scripts/electron/smoke.mjs's runtime block instead of a duplicated heavy harness here.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);

async function loadModules() {
  const result = await build({
    stdin: {
      contents: `export { parseRuntimeLoadInput, parseRuntimeUnloadInput, parseRuntimeGenerateInput } from "./electron/main/ipc/local-llm-runtime-input.ts"; export { PublicIpcError } from "./electron/shared/errors.ts";`,
      resolveDir: repoRoot,
      sourcefile: "local-llm-runtime-ipc-validation-test.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const directory = await fs.mkdtemp(path.join(repoRoot, "node_modules", ".dociai-runtime-ipc-validation-test-"));
  const file = path.join(directory, "modules.mjs");
  await fs.writeFile(file, result.outputFiles[0].text);
  return { modules: await import(file), directory };
}

async function withModules(fn) {
  const { modules, directory } = await loadModules();
  try { await fn(modules); } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test("load: accepts minimal and full input", () => withModules(async (modules) => {
  assert.deepEqual(modules.parseRuntimeLoadInput({ modelId: "m1" }), { modelId: "m1" });
  assert.deepEqual(modules.parseRuntimeLoadInput({ modelId: "m1", contextSize: 4096, force: true }), { modelId: "m1", contextSize: 4096, force: true });
  // force: false must not produce a force key (the service treats presence as meaningful)
  assert.deepEqual(modules.parseRuntimeLoadInput({ modelId: "m1", force: false }), { modelId: "m1" });
}));

test("load: rejects malformed input", () => withModules(async (modules) => {
  for (const bad of [null, undefined, [], "x", 42, {}, { modelId: "" }, { modelId: 1 }, { modelId: "m", contextSize: 0 }, { modelId: "m", contextSize: 1.5 }, { modelId: "m", contextSize: "4096" }, { modelId: "m", force: "yes" }]) {
    assert.throws(() => modules.parseRuntimeLoadInput(bad), modules.PublicIpcError, JSON.stringify(bad));
  }
}));

test("unload: accepts absent/null/empty input and validates force type", () => withModules(async (modules) => {
  assert.deepEqual(modules.parseRuntimeUnloadInput(undefined), {});
  assert.deepEqual(modules.parseRuntimeUnloadInput(null), {});
  assert.deepEqual(modules.parseRuntimeUnloadInput({}), {});
  assert.deepEqual(modules.parseRuntimeUnloadInput({ force: true }), { force: true });
  assert.throws(() => modules.parseRuntimeUnloadInput({ force: 1 }), modules.PublicIpcError);
  assert.throws(() => modules.parseRuntimeUnloadInput("force"), modules.PublicIpcError);
}));

const validGenerate = { modelId: "m1", messages: [{ role: "user", content: "hi" }] };

test("generate: accepts well-formed input and passes options through", () => withModules(async (modules) => {
  assert.deepEqual(modules.parseRuntimeGenerateInput(validGenerate), { modelId: "m1", messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(modules.parseRuntimeGenerateInput({ ...validGenerate, maxTokens: 100, temperature: 0.7 }), { ...validGenerate, maxTokens: 100, temperature: 0.7 });
  assert.deepEqual(modules.parseRuntimeGenerateInput({ ...validGenerate, messages: [{ role: "system", content: "s" }, { role: "assistant", content: "a" }, { role: "user", content: "u" }] }).messages.length, 3);
}));

test("generate: rejects bad roles, empty/oversized message arrays, bad numeric options", () => withModules(async (modules) => {
  const cases = [
    { ...validGenerate, messages: [] },
    { ...validGenerate, messages: [{ role: "tool", content: "x" }] },
    { ...validGenerate, messages: [{ content: "x" }] },
    { ...validGenerate, messages: [{ role: "user" }] },
    { ...validGenerate, maxTokens: 0 },
    { ...validGenerate, maxTokens: 100_001 },
    { ...validGenerate, maxTokens: 1.5 },
    { ...validGenerate, temperature: -0.1 },
    { ...validGenerate, temperature: 4.1 },
    { ...validGenerate, temperature: "hot" },
  ];
  for (const bad of cases) assert.throws(() => modules.parseRuntimeGenerateInput(bad), modules.PublicIpcError, JSON.stringify(bad).slice(0, 80));
  const oversized = { ...validGenerate, messages: Array.from({ length: 65 }, () => ({ role: "user", content: "x" })) };
  assert.throws(() => modules.parseRuntimeGenerateInput(oversized), modules.PublicIpcError);
  const atLimit = { ...validGenerate, messages: Array.from({ length: 64 }, () => ({ role: "user", content: "x" })) };
  assert.doesNotThrow(() => modules.parseRuntimeGenerateInput(atLimit));
}));
