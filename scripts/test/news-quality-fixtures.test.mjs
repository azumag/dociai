// Issue #194: 品質評価fixtureのdeterministic harness。specの12カテゴリを src/news/fixtures/*.json
// に固定し、「promptが長い」ではなく再現可能なfixtureで品質劣化を検出できるようにする。
// 実モデルは一切介さない — spam gate のheuristic段・runNewsQualityGate・topicKey正規化・
// attribution構築はすべてdeterministicなので、fixtureの期待値は厳密判定できる。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { runNewsQualityGate } from "../../src/news/quality/news-quality-gate.js";
import { createSpamGate } from "../../src/news/selection/spam-gate.js";
import { normalizeTopicKey } from "../../src/news/selection/topic-key.js";
import { resolveModePolicy } from "../../src/news/mode-policy.js";
import { buildAttributions, hasUnattributableRequiredSource } from "../../src/news/delivery/news-attribution.js";

const fixturesDir = path.resolve(new URL("../../src/news/fixtures", import.meta.url).pathname);
const fixtures = fs.readdirSync(fixturesDir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(fs.readFileSync(path.join(fixturesDir, name), "utf8")));

test("fixture catalog covers the spec's 12 quality categories", () => {
  assert.equal(fixtures.length, 12, `expected 12 fixtures, found ${fixtures.length}`);
  for (const fixture of fixtures) {
    assert.ok(fixture.id && fixture.category && fixture.expected, `fixture ${fixture.id} is missing required fields`);
    assert.ok(fixture.candidate, `fixture ${fixture.id} needs a candidate`);
  }
});

for (const fixture of fixtures) {
  test(`fixture ${fixture.id}: deterministic expectations hold`, async () => {
    // spam verdict (classifierなし=heuristic段のみ。specの「PR/affiliate/SEO spam」は
    // markerベースでdeterministicに検出できることを確認する)
    if (fixture.expected.spam !== undefined) {
      const gate = createSpamGate();
      const decision = await gate.classify(fixture.candidate);
      assert.equal(decision.verdict === "spam", fixture.expected.spam, `${fixture.id}: spam verdict mismatch (${decision.verdict}, ${decision.reasonCode})`);
    }

    // 同一topicの別見出し — topicKey正規化で同一topicと判定されること
    if (fixture.sameTopicAs) {
      const a = normalizeTopicKey(fixture.candidate.title);
      const b = normalizeTopicKey(fixture.sameTopicAs.title);
      assert.equal(a, b, `${fixture.id}: topic keys should match (got "${a}" vs "${b}")`);
    }

    // quality gate — modelOutputs[0] を実gateに通し、期待するcodeがすべて検出されること。
    // qualityCodes: [] のfixtureは「rewrite級のfailureが無い」(passed) であること。
    if (fixture.modelOutputs?.length) {
      const policy = resolveModePolicy(fixture.mode ?? "simple");
      const result = runNewsQualityGate({ rawText: fixture.modelOutputs[0], policy, research: fixture.research ?? null });
      const produced = new Set(result.failures.map((failure) => failure.code));
      for (const expectedCode of fixture.expected.qualityCodes ?? []) {
        assert.ok(produced.has(expectedCode), `${fixture.id}: expected quality code "${expectedCode}" not produced (got: ${[...produced].join(", ") || "none"})`);
      }
      if ((fixture.expected.qualityCodes ?? []).length === 0) {
        assert.ok(result.passed, `${fixture.id}: expected a clean pass but got rewrite failures: ${result.failures.filter((f) => f.severity === "rewrite").map((f) => f.code).join(", ")}`);
      }
    }

    // attribution — required CC fixtureは出典entryが期待件数構築されること
    if (fixture.expected.attributionCount != null) {
      const attributions = buildAttributions(fixture.research ?? {}, fixture.candidate);
      assert.equal(attributions.length, fixture.expected.attributionCount, `${fixture.id}: attribution count mismatch`);
    }
  });
}

// harness自身のsanity: 検出されるべきcodeの語彙がfixture期待値とdriftしていないことを、
// gateが実際に発生させうるcodeと照合して検査する (存在しないcodeを期待するfixtureは
// 永久に失敗するため、ここで早期に検出する)。
test("fixture expected quality codes exist in the validator vocabulary", () => {
  const KNOWN_CODES = new Set(["ungrounded_number", "ungrounded_entity", "low_japanese_ratio", "kanji_only_sentence", "long_english_segment", "sentence_repetition", "chunk_repetition", "too_short", "too_long", "simple_mode_opinion", "current_mode_single_viewpoint", "topic_mode_padding", "banned_phrase", "cheap_incitement", "self_deprecating_tone", "internal_leak_apology", "internal_leak_error", "internal_leak_prompt", "internal_leak_tool"]);
  for (const fixture of fixtures) {
    for (const code of fixture.expected.qualityCodes ?? []) {
      assert.ok(KNOWN_CODES.has(code), `${fixture.id}: unknown quality code "${code}" — fix the fixture or extend the vocabulary`);
    }
  }
});
