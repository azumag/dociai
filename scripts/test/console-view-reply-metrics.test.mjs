// #48: console-view の appendReply が usage metrics (tokens/tok-per-sec/backend) を描画することの検証。
// fake DOM は console-view-personas.test.mjs と同じ規約。
import assert from "node:assert/strict";
import test from "node:test";
import { ConsoleView } from "../../src/ui/console-view.js";

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.dataset = {};
    this.className = "";
    this.style = { setProperty() {} };
    this.textContent = "";
  }
  set innerHTML(html) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    for (const [, tag, className, text] of html.matchAll(/<(\w+)(?:\s+class="([^"]*)")?>([^<]*)<\/\1>/g)) {
      const child = new FakeElement(tag, this.ownerDocument);
      child.className = className ?? "";
      child.textContent = text;
      this.appendChild(child);
    }
  }
  get innerHTML() { return ""; }
  appendChild(node) {
    const child = typeof node === "string" ? Object.assign(new FakeElement("#text", this.ownerDocument), { textContent: node }) : node;
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  prepend(node) { this.children.unshift(node); node.parentNode = this; }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  descendants() { return this.children.flatMap((child) => [child, ...child.descendants()]); }
  matches(selector) {
    const [, tag, className] = /^([a-z]*)(?:\.([\w-]+))?$/i.exec(selector) ?? [];
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    if (className && !this.className.split(/\s+/).includes(className)) return false;
    return Boolean(tag || className);
  }
  querySelectorAll(selector) {
    let matched = [this];
    for (const part of selector.trim().split(/\s+/)) {
      matched = matched.flatMap((node) => node.descendants().filter((descendant) => descendant.matches(part)));
    }
    return matched;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function setup() {
  const document = {
    createElement: (tag) => new FakeElement(tag, document),
    querySelector: (selector) => document.byId.get(selector) ?? null,
    byId: new Map(),
  };
  for (const id of ["#reply-log", "#event-log"]) document.byId.set(id, new FakeElement("ul", document));
  return { document, view: new ConsoleView(document), replyLog: document.byId.get("#reply-log") };
}

function findMetrics(node) {
  return node.descendants().find((descendant) => descendant.className === "reply-metrics") ?? null;
}

test("appendReply renders tokens/tok-per-sec/backend metrics when usage carries them (local model)", () => {
  const { view, replyLog } = setup();
  view.appendReply({
    personaName: "P", color: "#fff", text: "応答", triggerId: "t1", time: "12:00:00",
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, tokensPerSecond: 8.42, backend: "cpu" },
  });
  const metrics = findMetrics(replyLog.children[0]);
  assert.ok(metrics, "metrics line rendered");
  assert.ok(metrics.textContent.includes("120 tokens"), metrics.textContent);
  assert.ok(metrics.textContent.includes("8.4 tok/s"), metrics.textContent);
  assert.ok(metrics.textContent.includes("backend: cpu"), metrics.textContent);
});

test("appendReply renders only totalTokens for remote providers without local metrics", () => {
  const { view, replyLog } = setup();
  view.appendReply({
    personaName: "P", color: "#fff", text: "応答", triggerId: "t1", time: "12:00:00",
    usage: { total_tokens: 42 },
  });
  const metrics = findMetrics(replyLog.children[0]);
  assert.ok(metrics, "snake_case remote usage also renders");
  assert.equal(metrics.textContent, "42 tokens");
});

test("appendReply renders totalTokens-only line when optional fields are absent", () => {
  const { view, replyLog } = setup();
  view.appendReply({
    personaName: "P", color: "#fff", text: "応答", triggerId: "t1", time: "12:00:00",
    usage: { promptTokens: 40, completionTokens: 2, totalTokens: 42 },
  });
  const metrics = findMetrics(replyLog.children[0]);
  assert.ok(metrics);
  assert.equal(metrics.textContent, "42 tokens");
});

test("appendReply renders no metrics line when usage is null or on error", () => {
  const { view, replyLog } = setup();
  view.appendReply({ personaName: "P", color: "#fff", text: "応答", triggerId: "t1", time: "12:00:00", usage: null });
  assert.equal(findMetrics(replyLog.children[0]), null);
  view.appendReply({ personaName: "P", color: "#fff", error: "失敗", triggerId: "t1", time: "12:00:00", usage: { totalTokens: 5 } });
  assert.equal(findMetrics(replyLog.children[0]), null, "error rows never show metrics");
});

test("partial reply upserts by key, settles on final/error, and stops in place on cancel (#48)", () => {
  const { view, replyLog } = setup();
  view.upsertPartialReply({ key: "r1", personaName: "P", color: "#fff", text: "途中", triggerId: "t1", time: "12:00:00" });
  assert.equal(replyLog.children.length, 1);
  assert.equal(replyLog.children[0].dataset.partialKey, "r1");
  assert.ok(replyLog.children[0].descendants().some((d) => d.textContent === "生成中…"), "generating indicator shown");

  // 同じ key の upsert は行を増やさず本文を更新する
  view.upsertPartialReply({ key: "r1", personaName: "P", color: "#fff", text: "途中まで生成", triggerId: "t1", time: "12:00:01" });
  assert.equal(replyLog.children.length, 1);
  const body = replyLog.children[0].descendants().find((d) => d.className === "reply-text");
  assert.equal(body.textContent, "途中まで生成");
  // 初回の時刻を保持する
  assert.equal(replyLog.children[0].dataset.partialTime, "12:00:00");

  // final settle は partial を除去する
  assert.equal(view.settlePartialReply("r1", "final"), true);
  assert.equal(replyLog.children.length, 0);
  assert.equal(view.settlePartialReply("r1", "final"), false, "settled twice is a no-op");
});

test("settlePartialReply stopped keeps the row and marks it 停止", () => {
  const { view, replyLog } = setup();
  view.upsertPartialReply({ key: "r2", personaName: "P", color: "#fff", text: "途中", triggerId: "t1", time: "12:00:00" });
  assert.equal(view.settlePartialReply("r2", "stopped"), true);
  assert.equal(replyLog.children.length, 1, "stopped row stays visible");
  assert.equal(replyLog.children[0].dataset.partialKey, undefined, "no longer a live partial");
  assert.ok(replyLog.children[0].descendants().some((d) => d.textContent === "停止"), "停止 indicator shown");
  // 後続の upsert は新しい行になる (stopped 行を更新しない)
  view.upsertPartialReply({ key: "r2", personaName: "P", color: "#fff", text: "x", triggerId: "t1", time: "12:00:01" });
  assert.equal(replyLog.children.length, 2);
});
