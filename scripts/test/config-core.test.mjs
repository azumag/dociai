import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { CURRENT_SCHEMA_VERSION, issue } from "../../src/config/config-contract.js";
import { CONFIG_REGISTRY, registryIds } from "../../src/config/config-registry.js";
import { CURRENT_CONFIG_SCHEMA } from "../../src/config/config-schema.js";
import { CONFIG_UI_METADATA } from "../../src/config/config-ui-metadata.js";
import { validateConfigStructure } from "../../src/config/config-validation.js";
import { applyConfigDefaults, commentReaderDefaults } from "../../src/config/config-defaults.js";
import { normalizeConfig } from "../../src/config/config-normalize.js";

test("current example validates with the shared pure schema", async () => {
  const config = JSON.parse(await fs.readFile(new URL("../../config.local.example.json", import.meta.url), "utf8"));
  const result = validateConfigStructure(config);
  assert.equal(result.ok, true);
  assert.equal(config.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(CURRENT_CONFIG_SCHEMA.version, CURRENT_SCHEMA_VERSION);
});

test("news random persona defaults preserve legacy behavior and candidate IDs normalize deterministically", () => {
  const defaulted = applyConfigDefaults({ personas: [], news: { persona: "fixed" } });
  assert.equal(defaulted.news.randomPersona, false);
  assert.deepEqual(defaulted.news.personas, []);
  assert.equal(defaulted.news.persona, "fixed");
  const normalized = normalizeConfig({ personas: [], news: { personas: [" b ", "a", "b", ""] } });
  assert.deepEqual(normalized.news.personas, ["a", "b"]);
});

test("structured issues carry path, code, severity, source, and immutable metadata", () => {
  const value = issue(["connectors", "main", "provider"], "enum", "bad", { meta: { options: ["mock"] } });
  assert.deepEqual(value.path, ["connectors", "main", "provider"]);
  assert.equal(value.severity, "error"); assert.equal(value.source, "schema");
  assert.ok(Object.isFrozen(value)); assert.ok(Object.isFrozen(value.meta));
});

test("registry, schema enums, UI options, and security unknown policy stay aligned", () => {
  const invalid = validateConfigStructure({ schemaVersion: 1, connectors: { x: { provider: "bad" } }, personas: [], triggers: {}, apiSecretBackup: "x", harmless: true });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.issues.some((entry) => entry.code === "enum" && entry.path.join(".") === "connectors.x.provider"));
  assert.ok(invalid.issues.some((entry) => entry.code === "unknown.security-sensitive" && entry.severity === "error"));
  assert.ok(invalid.issues.some((entry) => entry.code === "unknown" && entry.severity === "warning"));
  assert.deepEqual(CONFIG_UI_METADATA["connectors.*.provider"].options.map((entry) => entry.value), registryIds("providers"));
  assert.ok(CONFIG_REGISTRY.topicSourceTypes[0].secretFields.includes("token"));
});

test("OpenCode session opt-in is a boolean connector setting", () => {
  const base = { schemaVersion: CURRENT_SCHEMA_VERSION, connectors: { opencode: { provider: "openai-compatible", model: "glm-5.2", opencodeSession: true } }, personas: [], triggers: {} };
  assert.equal(validateConfigStructure(base).ok, true);
  const invalid = validateConfigStructure({ ...base, connectors: { opencode: { ...base.connectors.opencode, opencodeSession: "true" } } });
  assert.ok(invalid.issues.some((entry) => entry.path.join(".") === "connectors.opencode.opencodeSession" && entry.code === "type.boolean"));
});

// issue #257 (PR #269 review指摘): settings-ui.js#pathFieldはCONFIG_UI_METADATAのmin/maxを
// 呼び出し側のattrsより後にspreadして上書きする (settings-ui.js:511) — inline attrsだけ
// config-validation.jsのrangeへ合わせても、ここのmetadataが古い値のままだと入力欄のmaxが
// 静かに古い値へ巻き戻り、config-validation.js側では既に有効な範囲が入力できなくなる。
test("commentReader.translation.timeoutMs UI metadata's max matches config-validation.js's actual accepted range (not the inline attrs.max settings-ui.js sets, which this metadata silently overrides)", () => {
  const metadata = CONFIG_UI_METADATA["commentReader.translation.timeoutMs"];
  assert.equal(metadata.max, 30000);
  assert.equal(metadata.min, 500);
  const commentReader = commentReaderDefaults({ enabled: true, translation: { enabled: true, timeoutMs: metadata.max } });
  const result = validateConfigStructure({ schemaVersion: CURRENT_SCHEMA_VERSION, connectors: {}, personas: [], triggers: {}, commentReader });
  assert.equal(result.ok, true, "the metadata's own max must actually be accepted by validation, not just declared");
});

test("Web research requires an existing connector and bounded result count when enabled", () => {
  const base = { schemaVersion: CURRENT_SCHEMA_VERSION, connectors: { minimax: { provider: "minimax", model: "MiniMax-M3" } }, personas: [], triggers: {} };
  assert.equal(validateConfigStructure({ ...base, research: { enabled: true, connector: "minimax", maxResults: 5 } }).ok, true);
  const invalid = validateConfigStructure({ ...base, research: { enabled: true, connector: "missing", maxResults: 11 } });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.issues.some((entry) => entry.path.join(".") === "research.connector"));
  assert.ok(invalid.issues.some((entry) => entry.path.join(".") === "research.maxResults"));
  const unsupported = validateConfigStructure({ ...base, connectors: { openai: { provider: "openai", model: "gpt" } }, research: { enabled: true, connector: "openai", maxResults: 5 } });
  assert.equal(unsupported.ok, false);
  assert.ok(unsupported.issues.some((entry) => entry.code === "capability" && entry.path.join(".") === "research.connector"));
  const compatible = validateConfigStructure({ ...base, connectors: { minimax: { provider: "openai-compatible", model: "MiniMax-M3", baseUrl: "https://api.minimax.io/v1" } }, research: { enabled: true, connector: "minimax", maxResults: 5 } });
  assert.equal(compatible.ok, true);
  const mockOnOfficialHost = validateConfigStructure({ ...base, connectors: { minimax: { provider: "mock", model: "mock-1", baseUrl: "https://api.minimax.io/v1" } }, research: { enabled: true, connector: "minimax", maxResults: 5 } });
  assert.equal(mockOnOfficialHost.ok, false);
  assert.ok(mockOnOfficialHost.issues.some((entry) => entry.code === "capability" && entry.path.join(".") === "research.connector"));
});

test("commentReader.translation validation only applies while commentReader itself is enabled, matching what settings-ui.js actually renders", () => {
  const base = { schemaVersion: CURRENT_SCHEMA_VERSION, connectors: {}, personas: [], triggers: {} };
  const invalidTranslation = commentReaderDefaults({ enabled: true });
  invalidTranslation.translation = { ...invalidTranslation.translation, enabled: true, sourceLanguages: [] };

  // with commentReader enabled (the translation card is actually visible), the empty
  // sourceLanguages selection is correctly flagged.
  const visible = validateConfigStructure({ ...base, commentReader: invalidTranslation });
  assert.equal(visible.ok, false);
  assert.ok(visible.issues.some((entry) => entry.path.join(".") === "commentReader.translation.sourceLanguages"));

  // the same invalid translation config, but with commentReader.enabled: false — settings-ui.js's
  // #renderCommentReader() never renders the translation card at all in this state, so the user
  // has no way to fix a flagged field they can't see. Without the commentReader.enabled gate this
  // used to permanently block saving; it must validate cleanly instead (PR review regression).
  const hidden = validateConfigStructure({ ...base, commentReader: { ...invalidTranslation, enabled: false } });
  assert.equal(hidden.ok, true, `expected no issues while the translation card is hidden, got: ${JSON.stringify(hidden.issues)}`);
});

test("commentReader.bypassMicHoldForShortComments validates shortCommentMaxChars range (issue #286)", () => {
  const base = { schemaVersion: CURRENT_SCHEMA_VERSION, connectors: {}, personas: [], triggers: {} };
  const valid = validateConfigStructure({ ...base, commentReader: commentReaderDefaults({ enabled: true, bypassMicHoldForShortComments: true, shortCommentMaxChars: 12 }) });
  assert.equal(valid.issues.filter((entry) => entry.path.join(".") === "commentReader.shortCommentMaxChars").length, 0);

  const invalid = validateConfigStructure({ ...base, commentReader: commentReaderDefaults({ enabled: true, bypassMicHoldForShortComments: true, shortCommentMaxChars: 0 }) });
  assert.ok(invalid.issues.some((entry) => entry.path.join(".") === "commentReader.shortCommentMaxChars"));
});

test("legacy commentReader voice fields migrate only into their selected engine settings", () => {
  const migrated = commentReaderDefaults({ enabled: true, engine: "voicevox", name: "Kyoko", rate: 1.2, pitch: 0.1, speaker: 7, speed: 125, voice: 3, tone: 90, volume: 0.8 });
  assert.deepEqual(migrated.webspeech, { name: "default", rate: 1, pitch: 1 });
  assert.deepEqual(migrated.voicevox, { speaker: 7, speed: 1.2, pitch: 0.1, intonation: 1, volume: 0.8 });
  assert.deepEqual(migrated.bouyomi, {});
  assert.equal("rate" in migrated, false);
  assert.equal("pitch" in migrated, false);

  const nested = commentReaderDefaults({ rate: 1.2, webspeech: { rate: 0.8 }, voicevox: { pitch: -0.05 }, bouyomi: { speed: 150 } });
  assert.equal(nested.webspeech.rate, 0.8);
  assert.equal(nested.voicevox.pitch, -0.05);
  assert.equal(nested.bouyomi.speed, 150);

  const defaults = commentReaderDefaults({ enabled: true, engine: "bouyomi" });
  assert.deepEqual(defaults.bouyomi, {}, "未指定の棒読みちゃん値は共通bouyomi設定へフォールバックさせる");
  assert.equal("speaker" in defaults.voicevox, false, "未指定speakerはvoicevox.defaultSpeakerへフォールバックさせる");
  assert.equal(defaults.collapseConsecutiveEmoji, false);
  assert.equal(commentReaderDefaults({ collapseConsecutiveEmoji: true }).collapseConsecutiveEmoji, true);
  assert.equal(defaults.intervalSeconds, 0, "既定は間隔なし");
  assert.equal(commentReaderDefaults({ intervalSeconds: 5 }).intervalSeconds, 5);
  assert.equal(defaults.excludeAfterMarker, "", "既定は空文字 (機能無効)");
  assert.equal(commentReaderDefaults({ excludeAfterMarker: "ここまで" }).excludeAfterMarker, "ここまで");
});

// ---- issue #194: news.pipeline rollout config ----
test("news pipeline defaults: version 2 / enabled true, preserving explicit user values", async () => {
  const { applyConfigDefaults } = await import("../../src/config/config-defaults.js");
  const blank = applyConfigDefaults({});
  assert.equal(blank.news.pipeline.version, 2);
  assert.equal(blank.news.pipeline.enabled, true);
  const explicit = applyConfigDefaults({ news: { pipeline: { enabled: false } } });
  assert.equal(explicit.news.pipeline.enabled, false, "explicit opt-out must survive defaults");
  assert.equal(explicit.news.pipeline.version, 2);
});

test("news pipeline validation: version 1 warns (not error), unknown version errors, non-boolean enabled errors", () => {
  const v1 = validateConfigStructure({ news: { pipeline: { version: 1 } } });
  const v1issue = v1.issues.find((entry) => entry.path.join(".") === "news.pipeline.version");
  assert.ok(v1issue, "deprecation issue expected");
  assert.equal(v1issue.severity, "warning", "v1 must not block startup — spec requires legacy configs keep working");
  const unknown = validateConfigStructure({ news: { pipeline: { version: 3 } } });
  assert.ok(unknown.issues.some((entry) => entry.path.join(".") === "news.pipeline.version" && entry.severity !== "warning"), "unknown version must be an error");
  const badType = validateConfigStructure({ news: { pipeline: { enabled: "yes" } } });
  assert.ok(badType.issues.some((entry) => entry.path.join(".") === "news.pipeline.enabled"));
  const v2 = validateConfigStructure({ news: { pipeline: { version: 2, enabled: true } } });
  assert.ok(!v2.issues.some((entry) => entry.path.join(".") === "news.pipeline.version"), "version 2 is clean");
});
