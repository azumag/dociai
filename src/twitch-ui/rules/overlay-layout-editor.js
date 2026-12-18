// Issue #203: the 16:9 layout canvas for overlay-cue visual editing. Renders the cue's placement
// on a scaled 1920x1080 base canvas and supports pointer-drag repositioning (clamped to 0..1),
// a 9-point anchor selector, a safe-area guide toggle, and reset-to-center. The canvas element
// doubles as the preview playback stage (the action editor hands it to OverlayPreviewController),
// so what the operator drags is literally where the preview — and later the production render —
// plays. Numeric x/y/width/height inputs stay in the main field list; this module only reflects
// and mutates the same cue object, so keyboard-only operation retains full parity (a11y rule).
import { ANCHOR_TRANSLATE, BASE_CANVAS } from "../../obs-overlay/overlay-layout.js";

const SAFE_AREA_FRACTION = 0.9; // broadcast safe area convention: inner 90%

/** Pure geometry: where does the cue rect sit on a canvas of `canvasWidth x canvasHeight`, as
 * percentages of the canvas. Mirrors the renderer's layoutVisual math in relative units (the
 * canvas is 16:9 so letterboxing never applies here). */
export function placementRect(visual) {
  const anchor = ANCHOR_TRANSLATE[visual?.anchor] ?? ANCHOR_TRANSLATE.center;
  const widthPercent = ((visual?.width ?? 320) / BASE_CANVAS.width) * 100;
  const heightPercent = ((visual?.height ?? 180) / BASE_CANVAS.height) * 100;
  return Object.freeze({
    leftPercent: (visual?.x ?? 0.5) * 100,
    topPercent: (visual?.y ?? 0.5) * 100,
    widthPercent,
    heightPercent,
    translateXPercent: anchor.x,
    translateYPercent: anchor.y,
    estimated: visual?.width === undefined || visual?.height === undefined,
  });
}

function setStyle(element, property, value) {
  if (!element.style) element.style = {};
  element.style[property] = value;
}

export function renderOverlayLayoutEditor(container, cue, { document, onStructuralChange = () => {}, aspectLock = { enabled: false } } = {}) {
  const visual = cue.visual;
  if (!visual) return null;

  const wrap = document.createElement("div");
  wrap.className = "overlay-layout-editor";

  const canvas = document.createElement("div");
  canvas.className = "overlay-layout-canvas";
  canvas.dataset.configPath = "cue.visual";
  canvas.tabIndex = -1;

  const safeArea = document.createElement("div");
  safeArea.className = "overlay-layout-safe-area";
  setStyle(safeArea, "inset", `${(1 - SAFE_AREA_FRACTION) / 2 * 100}%`);
  safeArea.hidden = true;
  canvas.append(safeArea);

  const rect = document.createElement("div");
  rect.className = "overlay-layout-rect";
  rect.setAttribute("role", "presentation");
  canvas.append(rect);

  const applyRect = () => {
    const geometry = placementRect(visual);
    setStyle(rect, "left", `${geometry.leftPercent}%`);
    setStyle(rect, "top", `${geometry.topPercent}%`);
    setStyle(rect, "width", `${geometry.widthPercent}%`);
    setStyle(rect, "height", `${geometry.heightPercent}%`);
    setStyle(rect, "transform", `translate(${geometry.translateXPercent}%, ${geometry.translateYPercent}%)`);
    rect.dataset.estimated = geometry.estimated ? "true" : "false";
    rect.textContent = geometry.estimated ? "natural size (推定表示)" : "";
  };
  applyRect();

  // --- drag repositioning: the anchor point tracks the pointer, offset-preserving, clamped to
  // the canvas (spec: canvas外へ出た場合0..1へclamp). pointer capture keeps the drag alive
  // outside the element. keyboard parity is NOT needed here because the numeric x/y inputs in
  // the main editor mutate the same fields.
  let drag = null;
  rect.addEventListener("pointerdown", (event) => {
    const bounds = canvas.getBoundingClientRect();
    const anchor = ANCHOR_TRANSLATE[visual.anchor] ?? ANCHOR_TRANSLATE.center;
    const anchorX = (visual.x ?? 0.5) * bounds.width;
    const anchorY = (visual.y ?? 0.5) * bounds.height;
    drag = {
      pointerId: event.pointerId,
      offsetX: event.clientX - bounds.left - anchorX,
      offsetY: event.clientY - bounds.top - anchorY,
    };
    try { rect.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
  });
  rect.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const bounds = canvas.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const clamp = (value) => Math.min(1, Math.max(0, value));
    visual.x = Math.round(clamp((event.clientX - bounds.left - drag.offsetX) / bounds.width) * 1000) / 1000;
    visual.y = Math.round(clamp((event.clientY - bounds.top - drag.offsetY) / bounds.height) * 1000) / 1000;
    applyRect();
  });
  const endDrag = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag = null;
    // draft mutation only — the save pipeline stays the normal one (spec: config更新を過剰保存
    // せずdraftへ反映). structural change refreshes the numeric inputs so they echo the drag.
    onStructuralChange();
  };
  rect.addEventListener("pointerup", endDrag);
  rect.addEventListener("pointercancel", endDrag);

  // --- anchor selector: explicit 3x3 button grid (keyboard operable by construction — they are
  // plain buttons, satisfying the a11y requirement without a custom widget).
  const anchorGrid = document.createElement("div");
  anchorGrid.className = "overlay-anchor-grid";
  anchorGrid.setAttribute("role", "group");
  anchorGrid.setAttribute("aria-label", "anchor");
  for (const name of Object.keys(ANCHOR_TRANSLATE)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "overlay-anchor-cell";
    button.textContent = "•";
    button.title = name;
    button.dataset.anchor = name;
    button.setAttribute("aria-pressed", String((visual.anchor ?? "center") === name));
    button.addEventListener("click", () => {
      visual.anchor = name;
      for (const cell of anchorGrid.querySelectorAll(".overlay-anchor-cell")) cell.setAttribute("aria-pressed", String(cell === button));
      applyRect();
      onStructuralChange();
    });
    anchorGrid.append(button);
  }

  // --- controls row: safe area toggle, aspect lock, reset center.
  const controls = document.createElement("div");
  controls.className = "overlay-layout-controls";
  const safeLabel = document.createElement("label");
  safeLabel.className = "field-inline";
  const safeToggle = document.createElement("input");
  safeToggle.type = "checkbox";
  safeToggle.checked = !safeArea.hidden;
  safeToggle.addEventListener("change", () => { safeArea.hidden = !safeToggle.checked; });
  safeLabel.append(safeToggle, document.createTextNode(" safe area guide"));
  const lockLabel = document.createElement("label");
  lockLabel.className = "field-inline";
  const lockToggle = document.createElement("input");
  lockToggle.type = "checkbox";
  lockToggle.checked = aspectLock.enabled;
  lockToggle.addEventListener("change", () => { aspectLock.enabled = lockToggle.checked; });
  lockLabel.append(lockToggle, document.createTextNode(" aspect ratio lock"));
  const resetButton = document.createElement("button");
  resetButton.type = "button";
  resetButton.textContent = "centerにreset";
  resetButton.addEventListener("click", () => {
    visual.x = 0.5;
    visual.y = 0.5;
    visual.anchor = "center";
    applyRect();
    onStructuralChange();
  });
  controls.append(safeLabel, lockLabel, resetButton);

  wrap.append(canvas, controls, anchorGrid);
  container.append(wrap);
  return { canvas, refresh: applyRect };
}
