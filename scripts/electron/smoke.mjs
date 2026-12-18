import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import puppeteer from "puppeteer";
import { getFreePort } from "../test/free-port.mjs";
import { writeFailureArtifact } from "../test/artifact.mjs";

const require = createRequire(import.meta.url);
const electronBinary = require("electron");
const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);
const port = await getFreePort();
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "dociai-electron-smoke-"));
const overlayUnavailableMode = process.env.DOCIAI_SMOKE_OVERLAY_UNAVAILABLE === "1";
const unsafeOverlayTarget = overlayUnavailableMode ? await fs.mkdtemp(path.join(os.tmpdir(), "dociai-electron-overlay-outside-")) : null;
if (unsafeOverlayTarget) await fs.symlink(unsafeOverlayTarget, path.join(userDataDir, "overlay-assets"), "dir");
let browser;
let child;
let consolePage;
const logs = [];
// spawn自体の失敗 (ENOENT/EACCES: Electronバイナリがキャッシュから壊れて復元された等) と
// 即時終了を記録する。登録していないと "error" は未処理例外になり、原因が別の例外に化ける。
let childExit = null;

function chromiumWavFixture() {
  const samples = 800;
  const bytes = Buffer.alloc(44 + samples, 128);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + samples, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(8000, 28); bytes.writeUInt16LE(1, 32); bytes.writeUInt16LE(8, 34); bytes.write("data", 36); bytes.writeUInt32LE(samples, 40);
  return bytes;
}

// 子プロセスが起動に失敗した/即死した場合、待ち続けても意味が無いので即座に理由ごと失敗させる。
// タイムアウトメッセージだけでは「Electronが何も出力せずに落ちた」のか「起動が遅いだけ」なのかが
// 区別できず、CIログから原因に辿り着けないため (issue #282 のPRで実際に判別できなかった)。
async function waitForJson(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (childExit) throw new Error(`Electron exited before opening ${url}: ${childExit}\n--- child logs ---\n${logs.join("")}`);
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError?.message ?? "no response"}\n--- child status ---\n${childExit ?? "still running"}\n--- child logs ---\n${logs.join("")}`);
}

async function waitForConsolePage(browser, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pages = await browser.pages();
    const page = pages.find((candidate) => candidate.url().includes("/index.html"));
    if (page) return page;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const pages = await browser.pages();
  throw new Error(`Console window was not loaded. pages=${pages.map((page) => page.url()).join(",")}\n--- child logs ---\n${logs.join("")}`);
}

try {
  // #194 Electron E2E matrix row (news pipeline happy path): pre-seed a complete news-enabled
  // config into the fresh userDataDir BEFORE first boot. A raw config.save over IPC cannot be
  // used for this — it persists fine but nothing notifies the console runtime, so the renderer
  // would keep running the boot-time config (the settings UI normally calls applyLoadedConfig
  // itself after saving). The fixture is the same minimal valid config the browser e2e uses,
  // repointed at a fast interval trigger so the run fires on its own within seconds of boot.
  const seedConfig = JSON.parse(await fs.readFile(path.join(repoRoot, "e2e/fixtures/config.mock.json"), "utf8"));
  seedConfig.triggers = { ...(seedConfig.triggers ?? {}), smoke_news_interval: { type: "interval", seconds: 3 } };
  seedConfig.news = { ...(seedConfig.news ?? {}), enabled: true, trigger: "smoke_news_interval", mode: "topic", sources: [{ name: "mock", type: "mock" }], maxItems: 2, dedupe: true };
  await fs.writeFile(path.join(userDataDir, "config.json"), JSON.stringify(seedConfig, null, 2), { encoding: "utf8", mode: 0o600 });
  // Matrix row: history corruption recovery (#245 semantics through real boot). A truncated/
  // non-JSON primary file must be quarantined to a dated backup and the runtime must continue
  // with an empty history — never crash, never refuse to boot, and crucially never block the
  // pipeline's own first commit. Proven below by the same delivered-record poll covering both
  // rows at once, plus an explicit recovery-flag assertion on the first load.
  await fs.writeFile(path.join(userDataDir, "news-history.json"), `{"version":1,"updatedAt":"2026-01-01T00:00:00.000Z","records":[{"titleKey":`, "utf8");

  const electronArgs = [
    `--remote-debugging-port=${port}`,
    "--headless",
    `--user-data-dir=${userDataDir}`,
    path.join(repoRoot, "dist/electron/main.cjs"),
  ];
  if (process.env.ELECTRON_SMOKE_NO_SANDBOX === "1") electronArgs.splice(3, 0, "--no-sandbox", "--disable-setuid-sandbox");
  child = spawn(electronBinary, electronArgs, {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  child.on("error", (error) => { childExit = `spawn failed: ${error.message}`; });
  child.on("exit", (code, signal) => { childExit = `exited code=${code} signal=${signal}`; });

  await waitForJson(`http://127.0.0.1:${port}/json/version`);
  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` });
  consolePage = await waitForConsolePage(browser);
  // Renderer-side console output is the only place pipeline stage failures surface (the
  // runtime logs through deps.log -> console). Capture it from the start so a failed wait
  // below can say WHY the run never committed instead of just timing out.
  consolePage.on("console", (message) => logs.push(`[renderer:${message.type()}] ${message.text()}\n`));
  consolePage.on("pageerror", (error) => logs.push(`[renderer:error] ${error.message}\n`));
  await consolePage.waitForSelector("body", { timeout: 10_000 });
  const checks = await consolePage.evaluate(async () => ({
    platform: await window.dociai.platform.getInfo(),
    keys: Object.keys(window.dociai).sort(),
    csp: (await fetch(location.href)).headers.get("content-security-policy"),
    rendererConfig: await (await fetch("./config.local.json")).text(),
    browserGlobals: { require: typeof window.require, process: typeof window.process, ipcRenderer: typeof window.ipcRenderer },
    invalidExternal: await window.dociai.system.openExternal("javascript:alert(1)"),
  }));
  assert.equal(checks.platform.ok, true, JSON.stringify(checks.platform));
  assert.equal(checks.platform.value.runtime, "electron");
  assert.equal(checks.platform.value.isPackaged, false, "dev smoke runs unpacked, isPackaged must be false");
  // BuildInfo(#72) must reach the running app and match what scripts/electron/build.mjs embedded in dist/electron/build-info.json.
  const expectedBuildInfo = JSON.parse(await fs.readFile(path.join(repoRoot, "dist/electron/build-info.json"), "utf8"));
  assert.deepEqual(checks.platform.value.buildInfo, expectedBuildInfo, "dev app buildInfo must match dist/electron/build-info.json");
  assert.deepEqual(checks.keys, ["ai", "bouyomi", "captions", "capture", "config", "events", "feeds", "localLlm", "newsArticles", "newsHistory", "newsSearch", "obs", "overlayAssets", "platform", "secrets", "shortcuts", "speech", "streamEvents", "system", "topics", "translation", "twitch", "update", "wikipedia", "windows"]);
  assert.match(checks.csp ?? "", /object-src 'none'/);
  assert.match(checks.csp ?? "", /connect-src 'self'/);
  assert.doesNotMatch(checks.csp ?? "", /connect-src[^;]*(?:https?:|wss?:)/);
  assert.match(checks.csp ?? "", /img-src[^;]*dociai-asset:/);
  assert.match(checks.csp ?? "", /media-src[^;]*dociai-asset:/);
  assert.doesNotMatch(checks.rendererConfig, /sk-\.\.\.|or-\.\.\.|smoke-secret/);
  assert.doesNotMatch(checks.rendererConfig, /"(?:apiKey|token)"\s*:/);
  assert.deepEqual(checks.browserGlobals, { require: "undefined", process: "undefined", ipcRenderer: "undefined" });
  assert.equal(checks.invalidExternal.ok, false);
  const decodedAudioDuration = await consolePage.evaluate(async (base64) => {
    const raw = atob(base64); const bytes = new Uint8Array(raw.length); for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
    const context = new AudioContext(); try { return (await context.decodeAudioData(bytes.buffer)).duration; } finally { await context.close(); }
  }, chromiumWavFixture().toString("base64"));
  assert.ok(decodedAudioDuration > 0.09 && decodedAudioDuration < 0.11, `Chromium WAV decode duration=${decodedAudioDuration}`);
  const serviceCancels = await consolePage.evaluate(async () => ({ feed: await window.dociai.feeds.cancel("no-feed-request"), topic: await window.dociai.topics.cancel("no-topic-request") }));
  assert.deepEqual(serviceCancels, { feed: { ok: true, value: { cancelled: false } }, topic: { ok: true, value: { cancelled: false } } });
  // Issue #94: the twitch.auth/eventSub/subscriptions namespace added alongside the pre-existing
  // twitch.start/stop/reconnect (TwitchChatService) — no new top-level `window.dociai` key, since
  // this nests under the "twitch" key already asserted above. TWITCH_CLIENT_ID is unset in this dev
  // smoke run, so the real TwitchComposition constructed in electron/main/index.ts should report an
  // unconfigured, signed-out, disconnected overview end to end through real IPC.
  const twitchOverviewChecks = await consolePage.evaluate(async () => ({
    auth: await window.dociai.twitch.auth.status(),
    eventSub: await window.dociai.twitch.eventSub.status(),
    subscriptions: await window.dociai.twitch.subscriptions.status(),
  }));
  assert.equal(twitchOverviewChecks.auth.ok, true, JSON.stringify(twitchOverviewChecks.auth));
  assert.equal(twitchOverviewChecks.auth.value.clientIdConfigured, false, "TWITCH_CLIENT_ID is unset in this dev smoke run");
  assert.equal(twitchOverviewChecks.auth.value.flow.state, "signed_out");
  assert.equal(twitchOverviewChecks.auth.value.tokenStatus, "unauthenticated");
  assert.equal(twitchOverviewChecks.eventSub.ok, true, JSON.stringify(twitchOverviewChecks.eventSub));
  assert.equal(twitchOverviewChecks.subscriptions.ok, true, JSON.stringify(twitchOverviewChecks.subscriptions));
  assert.deepEqual(twitchOverviewChecks.subscriptions.value.entries, []);
  const twitchAuthStartRejected = await consolePage.evaluate(() => window.dociai.twitch.auth.start());
  assert.equal(twitchAuthStartRejected.ok, false, "starting auth without a configured client id must fail, not silently no-op");
  // #75: catalog/installed reads must round-trip through Main without ever exposing an absolute
  // filesystem path over IPC. import.begin() is intentionally not exercised here since it opens a
  // real native file dialog that would hang a headless run waiting for user input.
  const localLlmChecks = await consolePage.evaluate(async () => ({
    catalog: await window.dociai.localLlm.catalog.list(),
    installed: await window.dociai.localLlm.installed.list(),
    missing: await window.dociai.localLlm.installed.get("does-not-exist"),
    cancel: await window.dociai.localLlm.import.cancel("no-such-token"),
  }));
  assert.equal(localLlmChecks.catalog.ok, true, JSON.stringify(localLlmChecks.catalog));
  assert.equal(localLlmChecks.catalog.value.schemaVersion, 1);
  assert.ok(localLlmChecks.catalog.value.models.length >= 2, JSON.stringify(localLlmChecks.catalog.value));
  assert.ok(localLlmChecks.catalog.value.models.every((model) => model.source.url.startsWith("https://")));
  assert.equal(localLlmChecks.installed.ok, true, JSON.stringify(localLlmChecks.installed));
  assert.deepEqual(localLlmChecks.installed.value, { models: [], repairNeeded: false });
  assert.equal(localLlmChecks.missing.ok, true, JSON.stringify(localLlmChecks.missing));
  assert.deepEqual(localLlmChecks.missing.value, { model: null });
  assert.deepEqual(localLlmChecks.cancel, { ok: true, value: { cancelled: false } });
  // #80: the Model Manager snapshot must assemble end-to-end through real IPC in the packaged
  // runtime — catalog rows joined with hardware and the live runtime summary.
  const managerSnapshot = await consolePage.evaluate(() => window.dociai.localLlm.modelManager.snapshot());
  assert.equal(managerSnapshot.ok, true, JSON.stringify(managerSnapshot).slice(0, 600));
  assert.equal(managerSnapshot.value.schemaVersion, 1);
  assert.ok(Array.isArray(managerSnapshot.value.models) && managerSnapshot.value.models.length >= 2);
  assert.equal(typeof managerSnapshot.value.generation, "number");
  // #45 runtime wiring: capabilities/state are reachable over IPC and the snapshot's runtime
  // summary agrees with them. Whether the native backend itself is available is
  // environment-dependent (CI has no GPU and may lack the prebuilt binary), so the assertion
  // pins the CONTRACT (the two surfaces agree), not a specific availability answer.
  const runtimeChecks = await consolePage.evaluate(async () => ({
    capabilities: await window.dociai.localLlm.runtime.capabilities(),
    state: await window.dociai.localLlm.runtime.state(),
    unloadInvalid: await window.dociai.localLlm.runtime.unload({ force: "yes" }),
  }));
  assert.equal(runtimeChecks.capabilities.ok, true, JSON.stringify(runtimeChecks.capabilities).slice(0, 400));
  assert.equal(typeof runtimeChecks.capabilities.value.platform, "string");
  assert.equal(runtimeChecks.state.ok, true, JSON.stringify(runtimeChecks.state));
  assert.equal(typeof runtimeChecks.state.value.status, "string");
  assert.equal(managerSnapshot.value.runtime.available, runtimeChecks.capabilities.value.available, "snapshot runtime summary must agree with the capabilities probe");
  assert.equal(runtimeChecks.unloadInvalid.ok, false);
  assert.equal(runtimeChecks.unloadInvalid.error.code, "INVALID_INPUT");
  assert.ok(managerSnapshot.value.models.every((row) => !JSON.stringify(row).includes(userDataDir)), "snapshot must not leak absolute paths");
  const overlayAssetChecks = await consolePage.evaluate(async () => ({
    list: await window.dociai.overlayAssets.list(),
    invalidInspect: await window.dociai.overlayAssets.inspect({ assetId: "../../etc/passwd" }),
    invalidHandle: await window.dociai.overlayAssets.getPlaybackHandle({ assetId: "file:///etc/passwd" }),
  }));
  assert.equal(overlayAssetChecks.list.ok, !overlayUnavailableMode, JSON.stringify(overlayAssetChecks.list));
  if (overlayUnavailableMode) assert.equal(overlayAssetChecks.list.error.code, "UNAVAILABLE");
  else assert.deepEqual(overlayAssetChecks.list.value.assets, []);
  assert.equal(JSON.stringify(overlayAssetChecks.list).includes(userDataDir), false);
  assert.equal(overlayAssetChecks.invalidInspect.ok, false);
  assert.equal(overlayAssetChecks.invalidInspect.error.code, overlayUnavailableMode ? "UNAVAILABLE" : "INVALID_INPUT");
  assert.equal(overlayAssetChecks.invalidHandle.ok, false);
  assert.equal(overlayAssetChecks.invalidHandle.error.code, overlayUnavailableMode ? "UNAVAILABLE" : "INVALID_INPUT");
  const configResult = await consolePage.evaluate(() => window.dociai.config.get());
  assert.equal(configResult.ok, true, JSON.stringify(configResult));
  assert.equal(typeof configResult.value.revision, "string");
  assert.doesNotMatch(JSON.stringify(configResult.value.config), /sk-\.\.\.|or-\.\.\.|secret-value/);
  const configuredMock = await consolePage.evaluate(async ({ config, revision }) => {
    const next = structuredClone(config);
    next.connectors = { ...(next.connectors ?? {}), smoke: { provider: "mock", model: "mock-1" } };
    const saved = await window.dociai.config.save({ config: next, expectedRevision: revision });
    if (!saved.ok) return { saved };
    const tokens = [];
    const unsubscribe = window.dociai.events.subscribe("ai:token", (event) => tokens.push(event));
    const chat = await window.dociai.ai.chat({ connectorId: "smoke", requestId: "smoke-request", messages: [{ role: "user", content: "smoke" }], options: { stream: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    unsubscribe();
    return { saved, chat, tokens };
  }, configResult.value);
  assert.equal(configuredMock.saved.ok, true, JSON.stringify(configuredMock));
  assert.equal(configuredMock.chat.ok, true, JSON.stringify(configuredMock));
  assert.match(configuredMock.chat.value.text, /モック応答/);
  assert.equal(configuredMock.tokens.length, 1, JSON.stringify(configuredMock.tokens));
  assert.equal(configuredMock.tokens[0].requestId, "smoke-request");
  const secretSet = await consolePage.evaluate(() => window.dociai.secrets.set({ key: "connector.smoke.apiKey", value: "smoke-secret" }));
  assert.equal(secretSet.ok, true, JSON.stringify(secretSet));
  const secretStatus = await consolePage.evaluate(() => window.dociai.secrets.status(["connector.smoke.apiKey"]));
  assert.equal(secretStatus.ok, true, JSON.stringify(secretStatus));
  assert.equal(secretStatus.value[0].configured, true);
  await consolePage.evaluate(() => window.dociai.secrets.remove("connector.smoke.apiKey"));
  // #194: wait for the interval-triggered news run to complete end to end. Success means the
  // pipeline generated contract-formatted text through the real Main AiService mock, passed
  // the deterministic quality gate, delivered, committed, and persisted a history record via
  // news-history:save IPC. Fixed sleeps are banned by the rollout spec — poll the history.
  let newsRecords = [];
  const newsDeadline = Date.now() + 45_000;
  while (Date.now() < newsDeadline) {
    const loaded = await consolePage.evaluate(() => window.dociai.newsHistory.load({}));
    if (loaded.ok && Array.isArray(loaded.value.records) && loaded.value.records.length > 0) {
      newsRecords = loaded.value.records;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (newsRecords.length === 0) {
    const pageText = await consolePage.evaluate(() => document.body?.innerText?.slice(0, 9000) ?? "(no body)").catch(() => "(evaluate failed)");
    const configNow = await consolePage.evaluate(async () => {
      const current = await window.dociai.config.get();
      return current.ok ? { news: current.value.config.news, triggerKeys: Object.keys(current.value.config.triggers ?? {}), personas: (current.value.config.personas ?? []).map((persona) => persona.id) } : current;
    }).catch((error) => `(evaluate failed: ${error.message})`);
    assert.fail(`news pipeline did not produce a history record within 45s\n--- config now ---\n${JSON.stringify(configNow)}\n--- console page text ---\n${pageText}\n--- child logs ---\n${logs.join("")}`);
  }
  // History records are the dedupe/delivery store shape (titleKey/topicKey/outcome — see
  // news-history-store.js), not the generated text itself. `outcome: "delivered"` is the
  // end-to-end success signal: generation passed the quality gate, delivery committed, and the
  // record round-tripped through the real news-history save/load IPC.
  assert.ok(
    newsRecords.some((record) => typeof record.titleKey === "string" && record.titleKey.length > 0 && record.outcome === "delivered"),
    `no delivered record in history: ${JSON.stringify(newsRecords)}`,
  );
  // Corruption-recovery evidence is the quarantined `.corrupt-<timestamp>` copy of the original
  // file — deterministic, unlike the `recovered` flag (which flips back to false as soon as the
  // pipeline's first commit rewrites the primary, racing this poll).
  const userDataFiles = await fs.readdir(userDataDir);
  assert.ok(
    userDataFiles.some((name) => name.startsWith("news-history.json.corrupt-")),
    `corruption backup was not created; files: ${userDataFiles.join(",")}`,
  );
  await consolePage.evaluate(() => window.dociai.windows.openObs());
  await waitForJson(`http://127.0.0.1:${port}/json/list`);
  const withObs = await browser.pages();
  if (!withObs.some((page) => page.url().includes("obs.html"))) throw new Error("OBS window was not opened");
  await consolePage.evaluate(() => window.dociai.windows.closeObs());
  console.log(`PASS | Electron smoke | console + secure preload + CSP + OBS open/close${overlayUnavailableMode ? " + optional overlay failure isolation" : ""} (${checks.platform.value.platform}/${checks.platform.value.arch})`);
} catch (error) {
  const artifactDirectory = process.env.TEST_ARTIFACTS_DIR;
  if (artifactDirectory) {
    await writeFailureArtifact(artifactDirectory, "electron-failure.log", [error?.stack ?? error, "--- electron logs ---", logs.join("")].join("\n"));
    if (consolePage) await consolePage.screenshot({ path: path.join(artifactDirectory, "electron-console.png") }).catch(() => {});
    console.error(`INFO | Electron failure artifacts saved: ${artifactDirectory}`);
  }
  throw error;
} finally {
  if (browser) {
    try {
      await browser.close();
    } catch {
      browser.disconnect();
    }
  }
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => {
      child.once("exit", resolve);
      child.once("error", resolve);
    });
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await fs.rm(userDataDir, { recursive: true, force: true });
  if (unsafeOverlayTarget) await fs.rm(unsafeOverlayTarget, { recursive: true, force: true });
}
