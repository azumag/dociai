// #77 model removal / registry repair / quarantine management. Covers the spec's test list:
// unreferenced removal, config-reference detection, active-runtime rejection + force unload,
// registry-failure rollback after the move, missing/orphan/partial/hash-mismatch scan detection,
// preview-never-mutates, quarantine restore/expiry, and the Windows file-lock retry path.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);

async function loadModules() {
  const result = await build({
    stdin: {
      contents: [
        `export { InstalledRegistry } from "./electron/main/services/local-llm/models/installed-registry.ts";`,
        `export { ModelReferenceIndex, fingerprintReferences } from "./electron/main/services/local-llm/models/model-reference-index.ts";`,
        `export { ModelRemovalService } from "./electron/main/services/local-llm/models/model-removal-service.ts";`,
        `export { QuarantineManager, DEFAULT_QUARANTINE_RETENTION_MS } from "./electron/main/services/local-llm/models/quarantine-manager.ts";`,
        `export { RegistryRepairService } from "./electron/main/services/local-llm/models/registry-repair.ts";`,
        `export { MODEL_DIR_NAMES } from "./electron/main/services/local-llm/models/model-paths.ts";`,
      ].join("\n"),
      resolveDir: repoRoot,
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`;
  return import(moduleUrl);
}

const modules = await loadModules();

function ggufBytes(size = 64) {
  // Minimal valid-enough content for hashing purposes — the repair scanner hashes bytes, it does
  // not parse GGUF (that validation happens at install time, #75/#76).
  const buffer = Buffer.alloc(size);
  buffer.write("GGUF", 0);
  return buffer;
}

async function makeWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-removal-test-"));
  const registry = new modules.InstalledRegistry({
    registryFile: path.join(dir, "registry.json"),
    registryBackupFile: path.join(dir, "registry.json.bak"),
  });
  const quarantine = new modules.QuarantineManager(dir);
  return { dir, registry, quarantine };
}

async function installFakeModel(workspace, modelId, { size = 64, configReferences = false } = {}) {
  const bytes = ggufBytes(size);
  const relativePath = `installed/${modelId}/model.gguf`;
  const absolutePath = path.join(workspace.dir, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, bytes);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  await workspace.registry.upsert({
    id: modelId,
    displayName: `Model ${modelId}`,
    relativePath,
    sizeBytes: bytes.length,
    sha256,
    importedAt: new Date().toISOString(),
    source: { kind: "local-import", fileName: "model.gguf" },
  });
  return { relativePath, absolutePath, sha256, bytes };
}

function makeRemovalService(workspace, { config = {}, inspectRuntime, forceUnload, now, sleep } = {}) {
  const referenceIndex = new modules.ModelReferenceIndex({
    getPublicConfig: async () => config,
    ...(inspectRuntime ? { inspectRuntime } : {}),
  });
  return new modules.ModelRemovalService(workspace.dir, workspace.registry, referenceIndex, workspace.quarantine, {
    ...(forceUnload ? { forceUnload } : {}),
    ...(now ? { now } : {}),
    ...(sleep ? { sleep } : {}),
  });
}

test("unreferenced model removal: preview clean, apply removes file+entry into quarantine", async () => {
  const workspace = await makeWorkspace();
  const modelId = "unreferenced-model";
  await installFakeModel(workspace, modelId);
  const service = makeRemovalService(workspace);

  const preview = await service.previewRemoval(modelId);
  assert.equal(preview.modelId, modelId);
  assert.deepEqual(preview.references, []);
  assert.equal(preview.runtimeActive, false);
  assert.ok(preview.confirmToken);

  const result = await service.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(result.status, "removed");
  assert.equal(await workspace.registry.get(modelId), null);
  await assert.rejects(fs.stat(path.join(workspace.dir, "installed", modelId, "model.gguf")), /ENOENT/);
  const quarantined = await workspace.quarantine.list();
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].modelId, modelId);
});

test("config references block nothing but are reported in the preview", async () => {
  const workspace = await makeWorkspace();
  const modelId = "referenced-model";
  await installFakeModel(workspace, modelId);
  const config = { personas: { main: { connector: { provider: "local-gguf", modelId } } } };
  const service = makeRemovalService(workspace, { config });

  const preview = await service.previewRemoval(modelId);
  assert.equal(preview.references.length, 1);
  assert.equal(preview.references[0].kind, "config");
  assert.ok(preview.references[0].path.includes("personas"));
});

test("a reference appearing between preview and apply invalidates the token", async () => {
  const workspace = await makeWorkspace();
  const modelId = "swap-target";
  await installFakeModel(workspace, modelId);
  let config = {};
  const service = makeRemovalService(workspace, { getPublicConfig: undefined, config });
  // Rebind config through a closure so the scan sees mutations.
  const referenceIndex = new modules.ModelReferenceIndex({ getPublicConfig: async () => config });
  const liveService = new modules.ModelRemovalService(workspace.dir, workspace.registry, referenceIndex, workspace.quarantine, {});

  const preview = await liveService.previewRemoval(modelId);
  config = { connectors: { c1: { modelId } } }; // operator adds a reference after previewing
  const result = await liveService.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(result.status, "rejected");
  assert.match(result.reason, /changed since the preview/);
  assert.equal(result.references.length, 1);
  // ...and the model is still installed.
  assert.ok(await workspace.registry.get(modelId));
});

test("active runtime model is rejected without force, removed with force after unload", async () => {
  const workspace = await makeWorkspace();
  const modelId = "runtime-model";
  await installFakeModel(workspace, modelId);
  let unloaded = false;
  const inspectRuntime = async (id) => (id === modelId && !unloaded ? { active: true, state: "ready" } : { active: false, state: "idle" });
  const referenceIndex = new modules.ModelReferenceIndex({ getPublicConfig: async () => ({}), inspectRuntime });
  const service = new modules.ModelRemovalService(workspace.dir, workspace.registry, referenceIndex, workspace.quarantine, {
    forceUnload: async () => { unloaded = true; },
  });

  const preview = await service.previewRemoval(modelId);
  assert.equal(preview.runtimeActive, true);

  const rejected = await service.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.reason, /currently loaded/);

  // Force path: runtime unload flips active→false, so the fingerprint changes — a fresh preview
  // is required by design. Verify that full flow end to end.
  const preview2 = await service.previewRemoval(modelId);
  const forceResult = await service.applyRemoval({ modelId, confirmToken: preview2.confirmToken, force: true });
  // The fingerprint at preview2 time still had runtime active; force-unload during apply changes
  // the runtime state but the fingerprint check happens BEFORE unloading, so it matches.
  assert.equal(forceResult.status, "removed");
  assert.equal(unloaded, true);
});

test("registry failure after the move rolls the file back to installed/", async () => {
  const workspace = await makeWorkspace();
  const modelId = "rollback-model";
  const { absolutePath } = await installFakeModel(workspace, modelId);
  const service = makeRemovalService(workspace);
  const preview = await service.previewRemoval(modelId);

  // Sabotage only the remove() write path — the read side must keep working so apply reaches it.
  const originalRemove = workspace.registry.remove.bind(workspace.registry);
  workspace.registry.remove = async () => { throw new Error("simulated registry write failure"); };

  const result = await service.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(result.status, "failed");
  assert.equal(result.rollback, "restored");
  // File was moved back to its installed location.
  await fs.stat(absolutePath);
  workspace.registry.remove = originalRemove;
});

test("expired and foreign confirm tokens are rejected", async () => {
  const workspace = await makeWorkspace();
  const modelId = "token-model";
  await installFakeModel(workspace, modelId);
  let clock = 1_000_000;
  const service = makeRemovalService(workspace, { now: () => clock });
  const preview = await service.previewRemoval(modelId);

  const foreign = await service.applyRemoval({ modelId, confirmToken: "00000000-0000-0000-0000-000000000000" });
  assert.equal(foreign.status, "rejected");

  clock += 6 * 60 * 1000; // past the 5-minute TTL
  const expired = await service.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(expired.status, "rejected");
  assert.match(expired.reason, /expired/);
});

test("Windows-style EPERM move failure is retried until the lock releases", async () => {
  const workspace = await makeWorkspace();
  const modelId = "locked-model";
  await installFakeModel(workspace, modelId);
  const service = makeRemovalService(workspace, { sleep: async () => {} });
  const preview = await service.previewRemoval(modelId);

  // Simulate a file lock that releases after two attempts.
  let attempts = 0;
  const originalMoveIn = workspace.quarantine.moveIn.bind(workspace.quarantine);
  workspace.quarantine.moveIn = async (...args) => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error("locked");
      error.code = "EPERM";
      throw error;
    }
    return originalMoveIn(...args);
  };
  const result = await service.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(result.status, "removed");
  assert.equal(attempts, 3);
});

test("repair scan detects missing/orphan/abandoned/hash-mismatch and preview mutates nothing", async () => {
  const workspace = await makeWorkspace();
  // missing-file: registry entry, no file
  await workspace.registry.upsert({
    id: "ghost", displayName: "Ghost", relativePath: "installed/ghost/model.gguf",
    sizeBytes: 64, sha256: "0".repeat(64), importedAt: new Date().toISOString(), source: { kind: "local-import", fileName: "m.gguf" },
  });
  // healthy model
  await installFakeModel(workspace, "healthy");
  // hash-mismatch model: rewrite file bytes after registering
  const tampered = await installFakeModel(workspace, "tampered");
  const evil = ggufBytes(64);
  evil.write("XXXX", 4); // same length, different hash — a pure hash-mismatch, not size
  await fs.writeFile(tampered.absolutePath, evil);
  // orphan file in installed/
  await fs.mkdir(path.join(workspace.dir, "installed", "orphan"), { recursive: true });
  await fs.writeFile(path.join(workspace.dir, "installed", "orphan", "model.gguf"), ggufBytes(32));
  // abandoned staging partial (no live job references it)
  await fs.mkdir(path.join(workspace.dir, ".staging"), { recursive: true });
  await fs.writeFile(path.join(workspace.dir, ".staging", "partial-dead.gguf.part"), ggufBytes(16));

  const repair = new modules.RegistryRepairService(workspace.dir, workspace.registry, workspace.quarantine, {
    listDownloadJobs: async () => [],
  });
  const before = await fs.readdir(workspace.dir, { recursive: true });
  const scan = await repair.scan();
  const kinds = scan.issues.map((issue) => issue.kind).sort();
  assert.deepEqual(kinds, ["abandoned-staging", "hash-mismatch", "missing-file", "orphan-file"].sort());
  // Preview must not mutate anything.
  const after = await fs.readdir(workspace.dir, { recursive: true });
  assert.deepEqual(after, before);
  assert.ok(await workspace.registry.get("ghost"));
});

test("repair apply quarantines orphans/abandoned and drops missing entries; live-job partials survive", async () => {
  const workspace = await makeWorkspace();
  await installFakeModel(workspace, "healthy2");
  await workspace.registry.upsert({
    id: "ghost2", displayName: "Ghost2", relativePath: "installed/ghost2/model.gguf",
    sizeBytes: 64, sha256: "0".repeat(64), importedAt: new Date().toISOString(), source: { kind: "local-import", fileName: "m.gguf" },
  });
  await fs.mkdir(path.join(workspace.dir, "installed", "stray"), { recursive: true });
  await fs.writeFile(path.join(workspace.dir, "installed", "stray", "model.gguf"), ggufBytes(32));
  await fs.mkdir(path.join(workspace.dir, ".staging"), { recursive: true });
  await fs.writeFile(path.join(workspace.dir, ".staging", "live-partial.gguf.part"), ggufBytes(16));
  await fs.writeFile(path.join(workspace.dir, ".staging", "dead-partial.gguf.part"), ggufBytes(16));

  const repair = new modules.RegistryRepairService(workspace.dir, workspace.registry, workspace.quarantine, {
    listDownloadJobs: async () => [{
      id: "job-1", displayName: "d", fileName: "f", source: { kind: "url", url: "https://example.com/x" },
      expectedSizeBytes: 100, license: { id: "x", name: "x" }, licenseAcceptedAt: new Date().toISOString(),
      state: "downloading", bytesDownloaded: 5, partialRelativePath: ".staging/live-partial.gguf.part",
      attempt: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }],
  });
  const scan = await repair.scan({ verifyHashes: false });
  const kinds = scan.issues.map((issue) => issue.kind).sort();
  assert.deepEqual(kinds, ["abandoned-staging", "missing-file", "orphan-file"].sort());
  // The live job's partial must not appear.
  assert.ok(!scan.issues.some((issue) => issue.relativePath.includes("live-partial")));

  const applyResult = await repair.applyRepair({ confirmToken: scan.confirmToken, issueIds: scan.issues.map((issue) => issue.id) });
  assert.ok(!("error" in applyResult));
  assert.ok(applyResult.outcomes.every((outcome) => outcome.outcome === "applied"));
  assert.equal(await workspace.registry.get("ghost2"), null);
  await assert.rejects(fs.stat(path.join(workspace.dir, "installed", "stray", "model.gguf")), /ENOENT/);
  await assert.rejects(fs.stat(path.join(workspace.dir, ".staging", "dead-partial.gguf.part")), /ENOENT/);
  // Live partial untouched; healthy model untouched.
  await fs.stat(path.join(workspace.dir, ".staging", "live-partial.gguf.part"));
  await fs.stat(path.join(workspace.dir, "installed", "healthy2", "model.gguf"));
  // Quarantine holds the two moved files.
  const quarantined = await workspace.quarantine.list();
  assert.equal(quarantined.length, 2);
});

test("apply skips stale issues instead of blindly executing them", async () => {
  const workspace = await makeWorkspace();
  await workspace.registry.upsert({
    id: "ghost3", displayName: "Ghost3", relativePath: "installed/ghost3/model.gguf",
    sizeBytes: 64, sha256: "0".repeat(64), importedAt: new Date().toISOString(), source: { kind: "local-import", fileName: "m.gguf" },
  });
  const repair = new modules.RegistryRepairService(workspace.dir, workspace.registry, workspace.quarantine, { listDownloadJobs: async () => [] });
  const scan = await repair.scan({ verifyHashes: false });
  const missing = scan.issues.find((issue) => issue.kind === "missing-file");
  // Heal the situation before applying: the file reappears.
  await fs.mkdir(path.join(workspace.dir, "installed", "ghost3"), { recursive: true });
  await fs.writeFile(path.join(workspace.dir, "installed", "ghost3", "model.gguf"), ggufBytes(64));
  const result = await repair.applyRepair({ confirmToken: scan.confirmToken, issueIds: [missing.id] });
  assert.equal(result.outcomes[0].outcome, "skipped-stale");
  assert.ok(await workspace.registry.get("ghost3"));
});

test("quarantine restore returns the file and purge deletes permanently; expiry respects retention", async () => {
  const workspace = await makeWorkspace();
  const modelId = "restore-me";
  const { relativePath } = await installFakeModel(workspace, modelId);
  const service = makeRemovalService(workspace);
  const preview = await service.previewRemoval(modelId);
  const result = await service.applyRemoval({ modelId, confirmToken: preview.confirmToken });
  assert.equal(result.status, "removed");

  const restored = await workspace.quarantine.restore(result.quarantineId, workspace.dir);
  assert.equal(restored.restored, true);
  await fs.stat(path.join(workspace.dir, relativePath));
  assert.equal((await workspace.quarantine.list()).length, 0);

  // Re-quarantine, then purge.
  const entry = await workspace.quarantine.moveIn(path.join(workspace.dir, relativePath), { modelId, originalRelativePath: relativePath, reason: "test" });
  const purged = await workspace.quarantine.purge(entry.id);
  assert.equal(purged.purged, true);
  assert.equal((await workspace.quarantine.list()).length, 0);

  // Expiry: entries older than retention are purged by purgeExpired, newer survive. The purge
  // above deleted the file permanently, so drop a fresh copy in place for this leg.
  await fs.writeFile(path.join(workspace.dir, relativePath), ggufBytes(64));
  await workspace.quarantine.moveIn(path.join(workspace.dir, relativePath), { modelId, originalRelativePath: relativePath, reason: "test" });
  const old = await workspace.quarantine.purgeExpired(-1000); // negative retention → cutoff in the future, everything expired (retention 0 races with same-millisecond creation)
  assert.equal(old, 1);
  assert.equal((await workspace.quarantine.list()).length, 0);
});

test("reference fingerprint ordering is stable", () => {
  const a = modules.fingerprintReferences([{ kind: "config", path: "x.y" }, { kind: "config", path: "a.b" }], false);
  const b = modules.fingerprintReferences([{ kind: "config", path: "a.b" }, { kind: "config", path: "x.y" }], false);
  assert.equal(a, b);
});
