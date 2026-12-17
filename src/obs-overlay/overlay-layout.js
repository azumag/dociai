// Issue #202: pure layout math for the overlay stage. Everything here is a pure function so the
// geometry can be pinned by unit tests without a DOM. Coordinates in a cue are logical pixels on
// a 1920x1080 base canvas with x/y normalized 0..1; the stage scales them into the actual window
// size uniformly (aspect preserved — the stage never stretches the world non-uniformly).
//
// Anchor mapping is spec-fixed and must not drift:
//   top-left translate(0,0)        top translate(-50%,0)      top-right translate(-100%,0)
//   left translate(0,-50%)         center translate(-50%,-50%) right translate(-100%,-50%)
//   bottom-left translate(0,-100%) bottom translate(-50%,-100%) bottom-right translate(-100%,-100%)

export const BASE_CANVAS = Object.freeze({ width: 1920, height: 1080 });

export const ANCHOR_TRANSLATE = Object.freeze({
  "top-left": Object.freeze({ x: 0, y: 0 }),
  "top": Object.freeze({ x: -50, y: 0 }),
  "top-right": Object.freeze({ x: -100, y: 0 }),
  "left": Object.freeze({ x: 0, y: -50 }),
  "center": Object.freeze({ x: -50, y: -50 }),
  "right": Object.freeze({ x: -100, y: -50 }),
  "bottom-left": Object.freeze({ x: 0, y: -100 }),
  "bottom": Object.freeze({ x: -50, y: -100 }),
  "bottom-right": Object.freeze({ x: -100, y: -100 }),
});

/** Uniform scale factor fitting the base canvas into the actual stage size. Never upscale-
 * dependent on devicePixelRatio: CSS pixels are already the unit the compositor uses, so using
 * dpr here would double-scale. */
export function stageScale(stageWidth, stageHeight) {
  if (!Number.isFinite(stageWidth) || !Number.isFinite(stageHeight) || stageWidth <= 0 || stageHeight <= 0) return 1;
  return Math.min(stageWidth / BASE_CANVAS.width, stageHeight / BASE_CANVAS.height);
}

/** Resolves the pixel geometry of one visual cue on a stage of the given size.
 * Returns { left, top, width, height, translateX%, translateY% } in CSS pixels / percentages. */
export function layoutVisual(visual, { stageWidth, stageHeight }) {
  const scale = stageScale(stageWidth, stageHeight);
  const anchor = ANCHOR_TRANSLATE[visual.anchor] ?? ANCHOR_TRANSLATE.center;
  const width = Math.max(1, Math.round(visual.width * scale));
  const height = Math.max(1, Math.round(visual.height * scale));
  const centeringOffsetX = (stageWidth - BASE_CANVAS.width * scale) / 2;
  const centeringOffsetY = (stageHeight - BASE_CANVAS.height * scale) / 2;
  return Object.freeze({
    left: Math.round(centeringOffsetX + visual.x * BASE_CANVAS.width * scale),
    top: Math.round(centeringOffsetY + visual.y * BASE_CANVAS.height * scale),
    width,
    height,
    translateXPercent: anchor.x,
    translateYPercent: anchor.y,
  });
}

/** object-fit mapping — `natural` renders at the image's own resolution scaled only by the stage
 * factor (the resolver already pre-scales natural dimensions into the cue), contain/cover map to
 * the CSS values directly. */
export function objectFit(fit) {
  if (fit === "cover") return "cover";
  return "contain";
}
