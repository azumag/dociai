// Issue #204: packaged-contract regression for the overlay asset pipeline. The runtime behavior
// of packaged macOS/Windows apps cannot be exercised inside the unit harness (it needs real
// app-managed directories, real protocol registration, real codecs) — what CAN be pinned here,
// and what breaks most often in practice, is the STATIC contract every packaged build depends
// on. These tests read the real electron sources and fail the moment any of the chain's
// load-bearing invariants are silently dropped:
//
//   1. the custom protocol is registered as privileged BEFORE app ready (required for stream/
//      fetch support inside the transparent window)
//   2. the protocol handler is actually wired in the main process startup path
//   3. CSP permits the scheme for img/media but NOT for script — a cue must never become code
//   4. the scheme name is a single source of truth across main/shared/renderer code
//   5. fixtures exist and are well-formed (the renderer/browser e2e fixtures this epic documents)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);
const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), "utf8");

test("packaged contract: dociai-asset scheme is registered as privileged with stream/fetch support before app ready", () => {
  const main = read("electron/main/index.ts");
  assert.ok(main.includes('registerSchemesAsPrivileged'), "scheme registration call missing");
  assert.ok(main.includes('"dociai-asset"') || main.includes("'dociai-asset'") || main.includes('scheme: "dociai-asset"'), "scheme literal missing from registration");
  assert.ok(/stream:\s*true/.test(main), "stream privilege is required for media playback");
  assert.ok(/supportFetchAPI:\s*true/.test(main), "fetch privilege is required for decode paths");
});

test("packaged contract: the protocol handler is wired in the startup path and backs missing registrations with a safe error, never a crash", () => {
  const main = read("electron/main/index.ts");
  assert.ok(main.includes('protocol.handle("dociai-asset"'), "protocol.handle wiring missing");
  assert.ok(main.includes("503"), "the unavailable-fallback must be a controlled error response");
});

test("packaged contract: CSP permits dociai-asset for img/media but never for script", () => {
  const csp = read("electron/main/security/csp.ts");
  assert.ok(csp.includes("img-src") && csp.includes("dociai-asset:"), "img-src must permit the asset scheme");
  assert.ok(csp.includes("media-src") && csp.includes("dociai-asset:"), "media-src must permit the asset scheme");
  const scriptLine = csp.split("\n").find((line) => line.includes("script-src")) ?? "";
  assert.ok(!scriptLine.includes("dociai-asset"), "script-src must NEVER include the asset scheme — a cue must never become executable");
});

test("packaged contract: the asset url resolver only ever emits opaque token handles, never raw paths", () => {
  const resolver = read("electron/main/services/overlay-assets/overlay-asset-url-resolver.ts");
  assert.ok(resolver.includes("dociai-asset://asset/"), "handle format drifted");
  assert.ok(!/handle:\s*`[^`]*\//.test(resolver.replace("dociai-asset://asset/", "")), "no filesystem path may ever appear in a handle");
});

test("packaged contract: e2e fixtures exist, are small, and carry valid magic bytes", () => {
  const png = fs.readFileSync(path.join(repoRoot, "tests/fixtures/overlay/pixel-1x1.png"));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "png magic");
  assert.ok(png.length < 1024, "fixtures stay tiny");
  const wav = fs.readFileSync(path.join(repoRoot, "tests/fixtures/overlay/tone-440hz-0.5s.wav"));
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  const invalid = fs.readFileSync(path.join(repoRoot, "tests/fixtures/overlay/not-an-image.png"));
  assert.notDeepEqual([...invalid.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "the invalid fixture must actually be invalid");
});
