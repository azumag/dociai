// Issue #202: pure keyframe generation for the transition presets. The renderer NEVER accepts
// arbitrary keyframes from transport input — transitions are generated from these fixed preset
// shapes with only duration/easing/opacity parameterized, and every value has already been range-
// validated by overlay-protocol.js before it reaches here.
//
// Layout positioning and animation transforms are deliberately kept off the same property: the
// layout wrapper owns translate() positioning, and these keyframes animate the INNER element, so
// an animation can never fight the anchor transform (spec rule).

export const ENTER_PRESETS = Object.freeze({
  none: (opacity) => [{ opacity }, { opacity }],
  fade: (opacity) => [{ opacity: 0 }, { opacity }],
  "slide-up": (opacity) => [{ opacity: 0, transform: "translateY(10%)" }, { opacity, transform: "translateY(0)" }],
  "slide-down": (opacity) => [{ opacity: 0, transform: "translateY(-10%)" }, { opacity, transform: "translateY(0)" }],
  scale: (opacity) => [{ opacity: 0, transform: "scale(.85)" }, { opacity, transform: "scale(1)" }],
});

export const EXIT_PRESETS = Object.freeze({
  none: (opacity) => [{ opacity }, { opacity }],
  fade: (opacity) => [{ opacity }, { opacity: 0 }],
  "slide-up": (opacity) => [{ opacity, transform: "translateY(0)" }, { opacity: 0, transform: "translateY(-10%)" }],
  "slide-down": (opacity) => [{ opacity, transform: "translateY(0)" }, { opacity: 0, transform: "translateY(10%)" }],
  scale: (opacity) => [{ opacity, transform: "scale(1)" }, { opacity: 0, transform: "scale(.85)" }],
});

const EASINGS = new Set(["linear", "ease", "ease-in", "ease-out", "ease-in-out"]);

function easingOrDefault(easing) {
  return EASINGS.has(easing) ? easing : "ease";
}

/** Builds the enter keyframe effect for a cue. Duration 0 means "apply instantly" — the caller
 * treats that as a synchronous state transition rather than a zero-length animation (some
 * implementations never finish a 0ms animation in throttled tabs). */
export function enterKeyframes(transition, opacity) {
  const preset = ENTER_PRESETS[transition?.enter] ?? ENTER_PRESETS.fade;
  return Object.freeze({
    keyframes: Object.freeze(preset(opacity)),
    duration: 0, // caller substitutes timing.enterMs — kept here for shape clarity
    easing: easingOrDefault(transition?.easing),
  });
}

export function exitKeyframes(transition, opacity) {
  const preset = EXIT_PRESETS[transition?.exit] ?? EXIT_PRESETS.fade;
  return Object.freeze({
    keyframes: Object.freeze(preset(opacity)),
    duration: 0,
    easing: easingOrDefault(transition?.easing),
  });
}

/** Forced-exit duration policy (spec): `replace` clamps the configured exit to at most this many
 * ms so a replaced cue gets out of the way quickly; clear/generation/disconnect remove instantly
 * instead (handled by the renderer, which skips animation entirely for those reasons). */
export const REPLACE_EXIT_CLAMP_MS = 200;

export function forcedExitDuration(reason, configuredExitMs) {
  if (reason === "replaced") return Math.min(configuredExitMs, REPLACE_EXIT_CLAMP_MS);
  return 0;
}
