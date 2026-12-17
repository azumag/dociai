// Issue #201: transport-level validation for the overlay cue/control/ack messages riding the
// versioned OBS protocol. This is deliberately SEPARATE from overlay-cue-validation.js: that
// module validates the persisted cue config (and rejects runtime-only fields), while the messages
// here carry the RESOLVED cue — which is exactly the shape the persisted schema forbids. What is
// validated:
//
//   - identifier shape/length for cueInstanceId/planId/eventId (same safe-identifier discipline
//     the runtime context already uses)
//   - finite integer/range checks for every numeric field, including issuedAt/expiresAt ordering
//   - assetHandle scheme allowlist — `dociai-asset:` ONLY. Absolute paths, file://, javascript:,
//     data: (any flavor) and generic URLs are rejected here so a hostile or corrupted publisher
//     can never turn the overlay into an arbitrary-content renderer (spec: "任意URLを画像/audio
//     sourceとして許可しない"; obs.html itself resolves handles through the asset protocol).
//   - enum membership for transition/easing/fit/anchor/policy mode (reusing the contract's own
//     frozen lists — never a re-typed copy)
//   - control character rejection on every string field
//   - reason strings length-capped
//
// `hasUnsafePayload` in obs-protocol.js already caps generic depth/size/secrets for every
// envelope; these validators add the overlay-specific semantics on top.
import {
  MAX_OVERLAY_DURATION_MS, MAX_OVERLAY_HEIGHT, MAX_OVERLAY_QUEUE, MAX_OVERLAY_WIDTH,
  MAX_OVERLAY_Z_INDEX, MIN_OVERLAY_Z_INDEX, OVERLAY_ANCHORS, OVERLAY_CUE_SCHEMA_VERSION,
  OVERLAY_EASINGS, OVERLAY_FITS, OVERLAY_POLICY_MODES, OVERLAY_TRANSITIONS, isPlainObject,
} from "../overlay/overlay-cue-contract.js";

export const OVERLAY_PROTOCOL_CAPABILITIES = Object.freeze(["overlay-cue-v1"]);
export const OVERLAY_MESSAGE_TYPES = Object.freeze(["overlay-cue", "overlay-control", "overlay-ack"]);
export const OVERLAY_ACK_STATUSES = Object.freeze(["accepted", "started", "completed", "stopped", "rejected"]);
export const OVERLAY_CONTROL_COMMANDS = Object.freeze(["stop-cue", "stop-channel", "clear-all"]);

const MAX_ID_LENGTH = 512;
const MAX_REASON_LENGTH = 200;
const MAX_MIME_LENGTH = 128;
const MAX_HANDLE_LENGTH = 1024;
const CONTROL_CHARACTER_TEST = /[\u0000-\u001f\u007f]/;
const SAFE_HANDLE_SCHEMES = Object.freeze(["dociai-asset:"]);

const fail = (path, code, message) => Object.freeze({ ok: false, issues: Object.freeze([Object.freeze({ path: Object.freeze(path), code, message })]) });
const ok = Object.freeze({ ok: true, issues: Object.freeze([]) });

function isPlain(value) {
  return isPlainObject(value);
}

function isSafeId(value, max = MAX_ID_LENGTH) {
  return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL_CHARACTER_TEST.test(value);
}

function isFiniteNumber(value, { min = -Infinity, max = Infinity, integer = false } = {}) {
  return typeof value === "number" && Number.isFinite(value) && (!integer || Number.isInteger(value)) && value >= min && value <= max;
}

function isCleanString(value, max) {
  return typeof value === "string" && value.length <= max && !CONTROL_CHARACTER_TEST.test(value);
}

function isAllowedHandle(value) {
  if (!isCleanString(value, MAX_HANDLE_LENGTH)) return false;
  if (!SAFE_HANDLE_SCHEMES.some((scheme) => value.startsWith(scheme))) return false;
  // defense in depth: the scheme allowlist already excludes these, but a scheme-shaped prefix
  // must never be followed by nested url-ish or path-ish payloads.
  return !/[<>\\]/.test(value);
}

function validateTiming(timing) {
  if (!isPlain(timing)) return "timing must be an object";
  for (const field of ["enterMs", "holdMs", "exitMs"]) {
    if (!isFiniteNumber(timing[field], { min: 0, max: MAX_OVERLAY_DURATION_MS, integer: true })) return `timing.${field} must be an integer within range`;
  }
  if (timing.enterMs + timing.holdMs + timing.exitMs > MAX_OVERLAY_DURATION_MS) return "timing total exceeds the maximum cue duration";
  return null;
}

function validateTransition(transition) {
  if (!isPlain(transition)) return "transition must be an object";
  if (!OVERLAY_TRANSITIONS.includes(transition.enter)) return "transition.enter must be a known transition";
  if (!OVERLAY_TRANSITIONS.includes(transition.exit)) return "transition.exit must be a known transition";
  if (!OVERLAY_EASINGS.includes(transition.easing)) return "transition.easing must be a known easing";
  return null;
}

function validatePolicy(policy) {
  if (!isPlain(policy)) return "policy must be an object";
  if (!isSafeId(policy.channel, 64)) return "policy.channel must be a safe identifier";
  if (!OVERLAY_POLICY_MODES.includes(policy.mode)) return "policy.mode must be a known mode";
  if (!isFiniteNumber(policy.maxQueue, { min: 1, max: MAX_OVERLAY_QUEUE, integer: true })) return "policy.maxQueue must be an integer within range";
  return null;
}

function validateVisual(visual) {
  if (!isPlain(visual)) return "visual must be an object";
  if (!isSafeId(visual.assetId, 128)) return "visual.assetId must be a safe identifier";
  if (!isAllowedHandle(visual.assetHandle)) return "visual.assetHandle scheme is not allowed";
  if (!isCleanString(visual.mimeType, MAX_MIME_LENGTH) || !visual.mimeType.startsWith("image/")) return "visual.mimeType must be an image MIME type";
  if (!isFiniteNumber(visual.x, { min: 0, max: 1 }) || !isFiniteNumber(visual.y, { min: 0, max: 1 })) return "visual x/y must be normalized";
  if (!isFiniteNumber(visual.width, { min: 1, max: MAX_OVERLAY_WIDTH, integer: true }) || !isFiniteNumber(visual.height, { min: 1, max: MAX_OVERLAY_HEIGHT, integer: true })) return "visual dimensions out of range";
  if (visual.anchor !== undefined && !OVERLAY_ANCHORS.includes(visual.anchor)) return "visual.anchor must be a known anchor";
  if (visual.fit !== undefined && !OVERLAY_FITS.includes(visual.fit)) return "visual.fit must be a known fit";
  if (visual.opacity !== undefined && !isFiniteNumber(visual.opacity, { min: 0, max: 1 })) return "visual.opacity out of range";
  if (visual.zIndex !== undefined && !isFiniteNumber(visual.zIndex, { min: MIN_OVERLAY_Z_INDEX, max: MAX_OVERLAY_Z_INDEX, integer: true })) return "visual.zIndex out of range";
  return null;
}

function validateAudio(audio) {
  if (!isPlain(audio)) return "audio must be an object";
  if (!isSafeId(audio.assetId, 128)) return "audio.assetId must be a safe identifier";
  if (!isAllowedHandle(audio.assetHandle)) return "audio.assetHandle scheme is not allowed";
  if (!isCleanString(audio.mimeType, MAX_MIME_LENGTH) || !audio.mimeType.startsWith("audio/")) return "audio.mimeType must be an audio MIME type";
  if (audio.volume !== undefined && !isFiniteNumber(audio.volume, { min: 0, max: 1 })) return "audio.volume out of range";
  for (const field of ["startDelayMs", "fadeInMs", "fadeOutMs"]) {
    if (audio[field] !== undefined && !isFiniteNumber(audio[field], { min: 0, max: MAX_OVERLAY_DURATION_MS, integer: true })) return `audio.${field} out of range`;
  }
  return null;
}

/** Validates the payload of an `overlay-cue` envelope: { cueInstanceId, planId, eventId,
 * issuedAt, expiresAt, cue }. Returns { ok, issues } — never throws on hostile input. */
export function validateOverlayCuePayload(payload) {
  if (!isPlain(payload)) return fail([], "type.object", "payload must be an object");
  for (const field of ["cueInstanceId", "planId", "eventId"]) {
    if (!isSafeId(payload[field])) return fail([field], "id.invalid", `${field} must be a safe identifier`);
  }
  if (!isFiniteNumber(payload.issuedAt, { min: 0 }) || !isFiniteNumber(payload.expiresAt, { min: 0 })) return fail(["issuedAt"], "time.invalid", "issuedAt/expiresAt must be finite non-negative timestamps");
  if (payload.expiresAt < payload.issuedAt) return fail(["expiresAt"], "time.order", "expiresAt must not precede issuedAt");
  if (payload.expiresAt - payload.issuedAt > MAX_OVERLAY_DURATION_MS + 60_000) return fail(["expiresAt"], "time.range", "cue lifetime window is unreasonably long");

  const cue = payload.cue;
  if (!isPlain(cue)) return fail(["cue"], "type.object", "cue must be an object");
  if (cue.schemaVersion !== OVERLAY_CUE_SCHEMA_VERSION) return fail(["cue", "schemaVersion"], "schema-version", "unsupported cue schema version");
  if (!cue.visual && !cue.audio) return fail(["cue"], "cue.empty", "cue requires visual or audio");
  if (cue.visual) {
    const error = validateVisual(cue.visual);
    if (error) return fail(["cue", "visual"], "visual.invalid", error);
  }
  if (cue.audio) {
    const error = validateAudio(cue.audio);
    if (error) return fail(["cue", "audio"], "audio.invalid", error);
  }
  for (const [section, validator] of [["timing", validateTiming], ["transition", validateTransition], ["policy", validatePolicy]]) {
    const error = validator(cue[section]);
    if (error) return fail(["cue", section], `${section}.invalid`, error);
  }
  return ok;
}

export function validateOverlayControlPayload(payload) {
  if (!isPlain(payload)) return fail([], "type.object", "payload must be an object");
  if (!OVERLAY_CONTROL_COMMANDS.includes(payload.command)) return fail(["command"], "command.unknown", "unknown overlay control command");
  if (payload.command === "stop-cue" && !isSafeId(payload.cueInstanceId)) return fail(["cueInstanceId"], "id.invalid", "stop-cue requires a safe cueInstanceId");
  if (payload.command === "stop-channel" && !isSafeId(payload.channel, 64)) return fail(["channel"], "id.invalid", "stop-channel requires a safe channel");
  if (payload.reason !== undefined && !isCleanString(payload.reason, MAX_REASON_LENGTH)) return fail(["reason"], "reason.invalid", "reason must be a short clean string");
  return ok;
}

export function validateOverlayAckPayload(payload) {
  if (!isPlain(payload)) return fail([], "type.object", "payload must be an object");
  if (!isSafeId(payload.clientId, 128)) return fail(["clientId"], "id.invalid", "clientId must be a safe identifier");
  if (!isSafeId(payload.cueInstanceId)) return fail(["cueInstanceId"], "id.invalid", "cueInstanceId must be a safe identifier");
  if (!OVERLAY_ACK_STATUSES.includes(payload.status)) return fail(["status"], "status.unknown", "unknown ack status");
  if (payload.reason !== undefined && !isCleanString(payload.reason, MAX_REASON_LENGTH)) return fail(["reason"], "reason.invalid", "reason must be a short clean string");
  if (!isFiniteNumber(payload.at, { min: 0 })) return fail(["at"], "time.invalid", "at must be a finite non-negative timestamp");
  return ok;
}

/** Client-side expiration gate (spec): a cue that is already expired, or whose full playback
 * cannot even start within its window, is rejected instead of queued. `issuedAt` far in the
 * future is rejected as skew abuse — same-terminal clock means anything beyond a small tolerance
 * is a corrupted or hostile publisher. */
export const CLOCK_SKEW_TOLERANCE_MS = 10_000;

export function evaluateCueExpiration(payload, now) {
  if (payload.expiresAt <= now) return { expired: true, reason: "cue-expired" };
  if (payload.issuedAt > now + CLOCK_SKEW_TOLERANCE_MS) return { expired: true, reason: "cue-skew" };
  return { expired: false };
}
