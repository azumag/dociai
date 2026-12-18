// #80 slice 1: ModelManagerSnapshotService — catalog/installed/jobs join, fit plan computation
// from catalog-shipped gguf metadata vs installed-file headers, generation/order event
// discipline, publish coalescing, and progress throttling.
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
        `export { ModelRepository } from "./electron/main/services/local-llm/models/model-repository.ts";`,
        `export { ModelManagerSnapshotService } from "./electron/main/services/local-llm/model-manager-snapshot-service.ts";`,
        `export { HardwareProfileService } from "./electron/main/services/local-llm/planning/hardware-profile-service.ts";`,
        `export { MODEL_MANAGER_EVENT_TYPE } from "./electron/shared/local-llm/model-manager-contract.ts";`,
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

const CATALOG_MODEL = {
  id: "test-model-1b",
  name: "Test 1B Instruct",
  architecture: "testarch",
  quantization: "Q4_K_M",
  fileName: "test-1b.gguf",
  sizeBytes: 700_000_000,
  license: { id: "apache-2.0", name: "Apache License 2.0" },
  capabilities: ["chat"],
  source: { kind: "download", url: "https://example.com/test-1b.gguf" },
  gguf: { trainContextSize: 32768, blockCount: 16, embeddingLength: 2048, attentionHeadCount: 32, attentionHeadCountKv: 8 },
};

function makeHardwareService() {
  return new modules.HardwareProfileService({
    cpus: () => [{ model: "test-cpu" }, { model: "test-cpu" }, { model: "test-cpu" }, { model: "test-cpu" }],
    totalmem: () => 16 * 1024 ** 3,
    freemem: () => 12 * 1024 ** 3,
    readProcMeminfo: () => null,
    probeGpu: async () => ({ backend: null, supportsGpuOffload: false, memory: { status: "unknown" } }),
  });
}

async function makeWorkspace(catalogModels = [CATALOG_MODEL]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-mm-snap-"));
  const catalogFile = path.join(dir, "catalog.json");
  await fs.writeFile(catalogFile, JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), models: catalogModels }));
  const repository = new modules.ModelRepository({
    modelsDir: path.join(dir, "models"),
    catalogFile,
    chooseFile: async () => null,
    secretStore: { get: async () => null },
  });
  return { dir, repository };
}

function makeService(workspace, { events = [], now } = {}) {
  const service = new modules.ModelManagerSnapshotService({
    modelRepository: workspace.repository,
    hardwareProfileService: makeHardwareService(),
    emit: (type, event) => events.push({ type, event }),
    ...(now ? { now } : {}),
  });
  return service;
}

async function installFakeModel(workspace, modelId, { size = 64 } = {}) {
  // minimal GGUF magic — enough for the file to exist; header parse will fail, which is exactly
  // the local-import fallback path one test exercises.
  const bytes = Buffer.alloc(size);
  bytes.write("GGUF", 0);
  const relativePath = `installed/${modelId}/model.gguf`;
  const absolutePath = path.join(workspace.dir, "models", relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, bytes);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  await workspace.repository.registry.upsert({
    id: modelId,
    displayName: `Installed ${modelId}`,
    relativePath,
    sizeBytes: bytes.length,
    sha256,
    importedAt: new Date().toISOString(),
    source: { kind: "local-import", fileName: "model.gguf" },
  });
}

test("snapshot joins catalog entries with fit plans computed from catalog gguf metadata", async () => {
  const workspace = await makeWorkspace();
  const service = makeService(workspace);
  const snapshot = await service.buildSnapshot();
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.models.length, 1);
  const row = snapshot.models[0];
  assert.equal(row.id, "test-model-1b");
  assert.equal(row.installState, "not-installed");
  assert.equal(row.installed, null);
  assert.deepEqual(row.gguf, CATALOG_MODEL.gguf);
  assert.ok(row.plan, "plan must be computable pre-download from catalog metadata");
  assert.ok(["recommended", "possible", "risky"].includes(row.plan.verdict), `verdict: ${row.plan.verdict}`);
  assert.equal(typeof row.plan.contextSize, "number");
  assert.equal(snapshot.runtime.available, false);
  assert.equal(snapshot.hardware.ram.totalBytes, 16 * 1024 ** 3);
});

test("installed catalog model shows installState installed; local import appears as installed-only row", async () => {
  const workspace = await makeWorkspace();
  await installFakeModel(workspace, "test-model-1b");
  await installFakeModel(workspace, "local-only-model");
  const service = makeService(workspace);
  const snapshot = await service.buildSnapshot();
  assert.equal(snapshot.models.length, 2);
  const catalogRow = snapshot.models.find((row) => row.id === "test-model-1b");
  assert.equal(catalogRow.installState, "installed");
  assert.ok(catalogRow.installed);
  assert.ok(catalogRow.catalog, "catalog half is still joined in");
  const localRow = snapshot.models.find((row) => row.id === "local-only-model");
  assert.equal(localRow.catalog, null);
  assert.equal(localRow.installState, "installed");
  // The fake file is not a parseable GGUF — the header fallback degrades to null metadata
  // instead of erroring the whole snapshot.
  assert.equal(localRow.gguf, null);
  assert.equal(localRow.plan, null);
});

test("catalog entry without gguf metadata gets null plan rather than a guess", async () => {
  const noGguf = { ...CATALOG_MODEL, id: "no-meta-model" };
  delete noGguf.gguf;
  const workspace = await makeWorkspace([noGguf]);
  const service = makeService(workspace);
  const snapshot = await service.buildSnapshot();
  assert.equal(snapshot.models[0].gguf, null);
  assert.equal(snapshot.models[0].plan, null);
});

test("publish emits strictly increasing orders within one generation", async () => {
  const workspace = await makeWorkspace();
  const events = [];
  const service = makeService(workspace, { events });
  await service.publish();
  await service.publish();
  await service.publish();
  assert.equal(events.length, 3);
  assert.equal(events[0].type, modules.MODEL_MANAGER_EVENT_TYPE);
  const orders = events.map((entry) => entry.event.order);
  assert.deepEqual(orders, [1, 2, 3]);
  assert.ok(events.every((entry) => entry.event.generation === events[0].event.generation));
});

test("concurrent publishes coalesce without losing mutations", async () => {
  const workspace = await makeWorkspace();
  const events = [];
  const service = makeService(workspace, { events });
  // Fire three overlapping publishes: the in-flight one plus at least one dirty republish must
  // cover all of them — every mutation is reflected in the FINAL published snapshot regardless
  // of how many events were coalesced away.
  await Promise.all([service.publish(), service.publish(), service.publish()]);
  assert.ok(events.length >= 1);
  const orders = events.map((entry) => entry.event.order);
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b), "orders still strictly increase");
  await service.publish();
  const last = events[events.length - 1];
  assert.ok(last.event.models.length === 1);
});

test("repository mutations trigger the onDidChange hook exactly once per settled mutation", async () => {
  const workspace = await makeWorkspace();
  let notifications = 0;
  workspace.repository.onDidChange(() => { notifications += 1; });
  // cancelDownload on a missing job still settles (false) — and still notifies, deliberately
  // (see model-repository.ts: failure-path partial state must never be missed).
  await workspace.repository.cancelDownload("no-such-job");
  assert.equal(notifications, 1);
  // unsubscribe works
  const unsubscribe = workspace.repository.onDidChange(() => { notifications += 100; });
  unsubscribe();
  await workspace.repository.cancelDownload("no-such-job");
  assert.equal(notifications, 2);
});

test("progress notifications are throttled while discrete ones are not", async () => {
  const workspace = await makeWorkspace();
  const events = [];
  let clock = 1_000;
  const service = makeService(workspace, { events, now: () => clock });
  // drain the in-flight structure deterministically: notify and wait for each settle
  service.notifyChanged("progress");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterFirst = events.length;
  clock += 100; // within the 500ms throttle window
  service.notifyChanged("progress");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, afterFirst, "second progress inside the window is coalesced away");
  clock += 500; // past the window
  service.notifyChanged("progress");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(events.length > afterFirst, "progress past the window publishes again");
});

test("active download job maps the catalog row to installState downloading", async () => {
  const workspace = await makeWorkspace();
  // Inject a job record directly into the store — the download service's own machinery is #76's
  // tested surface; here we only need the join logic to see an active job for the catalog id.
  const jobsFile = path.join(workspace.dir, "models", "download-jobs.json");
  await fs.mkdir(path.dirname(jobsFile), { recursive: true });
  await fs.writeFile(jobsFile, JSON.stringify({
    schemaVersion: 1,
    jobs: [{
      id: "job-1",
      catalogModelId: "test-model-1b",
      displayName: "Test 1B",
      fileName: "test-1b.gguf",
      source: { kind: "url", url: "https://example.com/test-1b.gguf" },
      expectedSizeBytes: 700_000_000,
      license: { id: "apache-2.0", name: "Apache" },
      licenseAcceptedAt: new Date().toISOString(),
      state: "downloading",
      bytesDownloaded: 1000,
      attempt: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }],
  }));
  const service = makeService(workspace);
  const snapshot = await service.buildSnapshot();
  assert.equal(snapshot.models[0].installState, "downloading");
  assert.equal(snapshot.jobs.length, 1);
});
