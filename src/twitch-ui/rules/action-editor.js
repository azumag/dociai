// Issue #95: "AI persona/template/speech/OBS actionを編集" — one editor per ActionConfig #93 already
// defines (src/actions/action-schema.js's `validateActionConfig`/`ACTION_KINDS`), attached to a rule
// as `trigger.actions` (the exact array action-planner.js's `planActions()` already reads — see
// src/simulation/stream-event-simulator.js's own `trigger.actions` read for the same shape).
//
// `speak`/`notifyObs` are NOT part of #93's own ActionConfig contract (action-runner.js's execute()
// currently receives those as CALLER-supplied execution overrides, not persisted config — there is no
// production wiring yet that reads a per-action config value for them, same "no eventTriggers ->
// runtime wiring exists yet" gap this whole rule editor is authoring config ahead of). They are kept
// here anyway, using the exact same field names action-runner.js's `execute(plan, { speak, notifyObs
// })` already accepts, so a future wiring issue has an obvious, ready-to-consume per-action source for
// them instead of inventing its own field names later.
import { ACTION_KINDS, DEFAULT_ACTION_PRIORITY } from "../../actions/action-schema.js";
import { PLACEHOLDER_KEYS } from "../../actions/template-speech-action.js";
import {
  MAX_OVERLAY_DURATION_MS, MAX_OVERLAY_HEIGHT, MAX_OVERLAY_QUEUE, MAX_OVERLAY_WIDTH,
  MAX_OVERLAY_Z_INDEX, MIN_OVERLAY_Z_INDEX, OVERLAY_ANCHORS, OVERLAY_EASINGS, OVERLAY_FITS,
  OVERLAY_POLICY_MODES, OVERLAY_TRANSITIONS,
} from "../../overlay/overlay-cue-contract.js";
import {
  DEFAULT_OVERLAY_AUDIO, DEFAULT_OVERLAY_POLICY, DEFAULT_OVERLAY_TIMING,
  DEFAULT_OVERLAY_TRANSITION, DEFAULT_OVERLAY_VISUAL,
} from "../../overlay/overlay-cue-defaults.js";
import { validateOverlayCueConfig } from "../../overlay/overlay-cue-validation.js";
import { renderOverlayLayoutEditor } from "./overlay-layout-editor.js";
import { OverlayPreviewController } from "../../overlay-preview/overlay-preview-controller.js";

const KIND_LABEL = { "ai-response": "AI応答", "template-speech": "テンプレ発話", "overlay-cue": "オーバーレイcue" };

function cssEscape(value) {
  // globalThis.CSS is browser-only; the node test harness has none. config paths here are
  // alphanumeric+dot+underscore, for which escaping is identity — the fallback is exact.
  return globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/"/g, '\"');
}

function pathJoin(...parts) {
  return parts.filter((part) => part !== undefined && part !== null && part !== "").join(".");
}

let idSeq = 0;
function freshActionId() {
  idSeq += 1;
  return `action-${Date.now().toString(36)}-${idSeq}`;
}

// NOTE: `maxChars`/`timeoutMs` are deliberately OMITTED (not set to `null`) when unset —
// action-schema.js's `validateActionConfig` treats `undefined` as "not present" (fine) but `null`
// as "present but wrong type" (a validation ERROR) — see numberField()'s onChange below, which
// `delete`s the property instead of setting it to `null` when a field is cleared, for the same
// reason.
export function defaultAction(kind = "template-speech") {
  const base = { id: freshActionId(), kind, priority: DEFAULT_ACTION_PRIORITY };
  if (kind === "overlay-cue") return { ...base, cue: { visual: { assetId: "overlay-image" } } };
  const speechBase = { ...base, speak: true, notifyObs: true };
  return kind === "ai-response" ? { ...speechBase, personaId: "" } : { ...speechBase, template: "" };
}

function numberField(document, { label, value, path, onChange, min, max, step }) {
  const wrap = document.createElement("label");
  wrap.className = "field-inline";
  wrap.append(document.createTextNode(`${label}: `));
  const input = document.createElement("input");
  input.type = "number";
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);
  if (step !== undefined) input.step = String(step);
  input.value = value ?? "";
  input.dataset.configPath = path;
  input.addEventListener("input", () => onChange(input.value === "" ? null : Number(input.value)));
  wrap.append(input);
  return wrap;
}

function textField(document, { label, value, path, onChange }) {
  const wrap = document.createElement("label");
  wrap.className = "field-inline";
  wrap.append(document.createTextNode(`${label}: `));
  const input = document.createElement("input");
  input.type = "text";
  input.value = value ?? "";
  input.dataset.configPath = path;
  input.addEventListener("input", () => onChange(input.value));
  wrap.append(input);
  return wrap;
}

function selectField(document, { label, value, options, path, onChange }) {
  const wrap = document.createElement("label");
  wrap.className = "field-inline";
  wrap.append(document.createTextNode(`${label}: `));
  const select = document.createElement("select");
  select.dataset.configPath = path;
  for (const entry of options) {
    const option = document.createElement("option");
    option.value = entry;
    option.textContent = entry;
    option.selected = entry === value;
    select.append(option);
  }
  select.addEventListener("change", () => onChange(select.value));
  wrap.append(select);
  return wrap;
}

// preview controllers are keyed by the ACTION object — the one thing stable across the editor's
// wholesale re-renders. a controller is created lazily on the first preview click (never at
// render time), at most one per action, and replaced whenever the stage element changed, so a
// re-render never strands playback in a detached canvas. an idle controller costs one empty
// dispatcher tick interval; playback resources are all inside the renderer's per-cue tracking.
const previewControllers = new WeakMap();

// per-editor ephemeral UI state (aspect lock toggle, current preview stage). module-level because
// the editor re-renders wholesale; keyed objects would need the same lifetime management anyway.
const overlayEditorState = { aspectLock: { enabled: false }, previewStage: null };

function renderOverlayCueEditor(body, action, { path, onStructuralChange, overlayAssetsApi }, document) {
  overlayEditorState.previewStage = null;
  const cue = action.cue && typeof action.cue === "object" && !Array.isArray(action.cue) ? action.cue : (action.cue = { visual: { assetId: "overlay-image" } });
  // live side-effects WITHOUT a full structural re-render: a wholesale re-render on every
  // keystroke would destroy the input being typed into (focus loss), which is exactly why the
  // editor's `set()` historically only mutates the draft. the canvas rectangle and validation
  // panel are instead patched in place — keyboard input and drag stay visually equivalent.
  const live = { layout: null, validationPanel: null };
  const refreshValidation = () => {
    if (!live.validationPanel) return;
    const result = validateOverlayCueConfig(cue);
    live.validationPanel.replaceChildren();
    if (result.issues.length === 0) {
      live.validationPanel.textContent = "validation: OK";
      live.validationPanel.dataset.state = "ok";
      return;
    }
    live.validationPanel.dataset.state = "error";
    const list = document.createElement("ul");
    for (const issue of result.issues) {
      const item = document.createElement("li");
      const link = document.createElement("button");
      link.type = "button";
      link.className = "overlay-validation-link";
      const fieldPath = pathJoin(path, "cue", ...(issue.path ?? []));
      link.textContent = `${issue.severity === "warning" ? "警告" : "エラー"}: ${issue.message} (${fieldPath || "cue"})`;
      link.addEventListener("click", () => {
        const target = body.querySelector(`[data-config-path="${cssEscape(fieldPath)}"]`) ?? body.querySelector(`[data-config-path^="${cssEscape(pathJoin(path, "cue"))}"]`);
        if (target) {
          target.scrollIntoView?.({ block: "center" });
          target.focus?.();
        }
      });
      item.append(link);
      list.append(item);
    }
    live.validationPanel.append(list);
  };
  const set = (section, field, value) => {
    cue[section] ??= {};
    const previousValue = cue[section][field];
    if (value === null) delete cue[section][field];
    else cue[section][field] = value;
    // aspect ratio lock: width/height edits scale the sibling dimension proportionally to the
    // ratio the pair had just BEFORE this edit. a missing previous or sibling dimension means
    // there is no ratio to preserve yet, so the lock is a no-op until both exist.
    if (section === "visual" && overlayEditorState.aspectLock.enabled && (field === "width" || field === "height") && typeof value === "number" && value > 0) {
      const sibling = field === "width" ? "height" : "width";
      const siblingValue = cue.visual?.[sibling];
      if (typeof previousValue === "number" && previousValue > 0 && typeof siblingValue === "number" && siblingValue > 0) {
        cue.visual[sibling] = Math.max(1, Math.round(value * (siblingValue / previousValue)));
        // patch the sibling input in place — a full re-render here would yank focus away from
        // the field being typed into, the same reason `set()` never re-renders wholesale.
        const siblingInput = body.querySelector?.(`[data-config-path="${cssEscape(pathJoin(path, `cue.visual.${sibling}`))}"]`);
        if (siblingInput && siblingInput.tagName === "INPUT") siblingInput.value = String(cue.visual[sibling]);
      }
    }
    live.layout?.refresh?.();
    refreshValidation();
  };
  const sectionTitle = (title) => {
    const heading = document.createElement("h4");
    heading.textContent = title;
    body.append(heading);
  };
  const assetPicker = (section, kind) => {
    const container = document.createElement("div"); container.className = "overlay-asset-picker";
    const label = document.createElement("label"); label.className = "field-inline"; label.append(document.createTextNode("登録済みasset: "));
    const select = document.createElement("select"); select.dataset.configPath = pathJoin(path, `cue.${section}.assetId`); label.append(select); container.append(label);
    const status = document.createElement("span"); status.className = "muted overlay-asset-status"; status.setAttribute("role", "status"); container.append(status);
    const actions = document.createElement("div"); actions.className = "rule-action-add-row";
    const importButton = document.createElement("button"); importButton.type = "button"; importButton.textContent = kind === "image" ? "画像を登録" : "効果音を登録";
    const removeButton = document.createElement("button"); removeButton.type = "button"; removeButton.textContent = "選択assetを削除"; actions.append(importButton, removeButton); container.append(actions);
    const help = document.createElement("p"); help.className = "muted"; help.textContent = kind === "image" ? "PNG / JPEG / WebP / GIF（SVG・HTMLは非対応）" : "WAV / MP3 / OGG Vorbis（M4A / AACは非対応）"; container.append(help);
    const api = overlayAssetsApi ?? globalThis.window?.dociai?.overlayAssets;
    const load = async () => {
      const selected = cue[section]?.assetId ?? ""; select.replaceChildren();
      const placeholder = document.createElement("option"); placeholder.value = ""; placeholder.textContent = api ? "-- assetを選択 --" : "Electronでassetを登録してください"; select.append(placeholder);
      if (!api) { select.disabled = true; importButton.disabled = true; removeButton.disabled = true; status.textContent = "managed asset APIを利用できません"; return; }
      status.textContent = "assetを読込中…"; const result = await api.list();
      if (!result?.ok) { status.textContent = result?.error?.message ?? "asset一覧を取得できません"; return; }
      for (const asset of result.value.assets.filter((entry) => entry.kind === kind)) { const option = document.createElement("option"); option.value = asset.id; option.textContent = `${asset.missing ? "⚠ " : ""}${asset.displayName}`; option.selected = asset.id === selected; select.append(option); }
      if (selected && !result.value.assets.some((entry) => entry.id === selected && entry.kind === kind)) { const known = result.value.assets.find((entry) => entry.id === selected); const stale = document.createElement("option"); stale.value = selected; stale.textContent = known ? `⚠ ${known.displayName} (種類不一致)` : `⚠ ${selected} (未登録)`; stale.selected = true; select.append(stale); }
      status.textContent = result.value.warnings.join(" / "); removeButton.disabled = !select.value;
    };
    select.addEventListener("change", () => { set(section, "assetId", select.value); removeButton.disabled = !select.value; });
    importButton.addEventListener("click", async () => { importButton.disabled = true; status.textContent = "native dialogを開いています…"; const result = await api?.import(kind); importButton.disabled = false; if (!result?.ok) { status.textContent = result?.error?.message ?? "importに失敗しました"; return; } if (result.value.cancelled) { status.textContent = "importをキャンセルしました"; return; } if (result.value.asset) set(section, "assetId", result.value.asset.id); await load(); });
    removeButton.addEventListener("click", async () => { const assetId = select.value; if (!assetId) return; removeButton.disabled = true; const result = await api?.remove({ assetId }); if (!result?.ok) { status.textContent = result?.error?.message ?? "削除できません"; removeButton.disabled = false; return; } if (cue[section]?.assetId === assetId) set(section, "assetId", ""); await load(); });
    void load(); body.append(container);
  };
  const toggle = (section, label, defaultValue) => {
    const wrap = document.createElement("label");
    wrap.className = "field-inline";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(cue[section]);
    input.dataset.configPath = pathJoin(path, "cue", section);
    input.addEventListener("change", () => {
      if (input.checked) cue[section] = structuredClone(defaultValue);
      else if (section === "visual" && !cue.audio) input.checked = true;
      else if (section === "audio" && !cue.visual) input.checked = true;
      else delete cue[section];
      onStructuralChange();
    });
    wrap.append(input, document.createTextNode(` ${label}`));
    body.append(wrap);
  };

  toggle("visual", "画像を表示", { assetId: "overlay-image" });
  toggle("audio", "音声を再生", { assetId: "overlay-audio" });
  if (cue.visual) {
    sectionTitle("Visual");
    assetPicker("visual", "image");
    for (const [field, min, max, fallback, step] of [["x", 0, 1, DEFAULT_OVERLAY_VISUAL.x, 0.01], ["y", 0, 1, DEFAULT_OVERLAY_VISUAL.y, 0.01], ["width", 1, MAX_OVERLAY_WIDTH, undefined, 1], ["height", 1, MAX_OVERLAY_HEIGHT, undefined, 1], ["opacity", 0, 1, DEFAULT_OVERLAY_VISUAL.opacity, 0.01], ["zIndex", MIN_OVERLAY_Z_INDEX, MAX_OVERLAY_Z_INDEX, DEFAULT_OVERLAY_VISUAL.zIndex, 1]]) {
      body.append(numberField(document, { label: field, value: cue.visual[field] ?? fallback, path: pathJoin(path, `cue.visual.${field}`), min, max, step, onChange: (value) => set("visual", field, value) }));
    }
    body.append(selectField(document, { label: "anchor", value: cue.visual.anchor ?? DEFAULT_OVERLAY_VISUAL.anchor, options: OVERLAY_ANCHORS, path: pathJoin(path, "cue.visual.anchor"), onChange: (value) => set("visual", "anchor", value) }));
    body.append(selectField(document, { label: "fit", value: cue.visual.fit ?? DEFAULT_OVERLAY_VISUAL.fit, options: OVERLAY_FITS, path: pathJoin(path, "cue.visual.fit"), onChange: (value) => set("visual", "fit", value) }));
  }
  if (cue.audio) {
    sectionTitle("Audio");
    assetPicker("audio", "audio");
    for (const [field, min, max, fallback, step] of [["volume", 0, 1, DEFAULT_OVERLAY_AUDIO.volume, 0.01], ["startDelayMs", 0, MAX_OVERLAY_DURATION_MS, DEFAULT_OVERLAY_AUDIO.startDelayMs, 1], ["fadeInMs", 0, MAX_OVERLAY_DURATION_MS, DEFAULT_OVERLAY_AUDIO.fadeInMs, 1], ["fadeOutMs", 0, MAX_OVERLAY_DURATION_MS, DEFAULT_OVERLAY_AUDIO.fadeOutMs, 1]]) {
      body.append(numberField(document, { label: field, value: cue.audio[field] ?? fallback, path: pathJoin(path, `cue.audio.${field}`), min, max, step, onChange: (value) => set("audio", field, value) }));
    }
  }
  sectionTitle("Timing / transition / policy");
  for (const field of ["enterMs", "holdMs", "exitMs"]) body.append(numberField(document, { label: field, value: cue.timing?.[field] ?? DEFAULT_OVERLAY_TIMING[field], path: pathJoin(path, `cue.timing.${field}`), min: 0, max: MAX_OVERLAY_DURATION_MS, step: 1, onChange: (value) => set("timing", field, value) }));
  body.append(selectField(document, { label: "enter", value: cue.transition?.enter ?? DEFAULT_OVERLAY_TRANSITION.enter, options: OVERLAY_TRANSITIONS, path: pathJoin(path, "cue.transition.enter"), onChange: (value) => set("transition", "enter", value) }));
  body.append(selectField(document, { label: "exit", value: cue.transition?.exit ?? DEFAULT_OVERLAY_TRANSITION.exit, options: OVERLAY_TRANSITIONS, path: pathJoin(path, "cue.transition.exit"), onChange: (value) => set("transition", "exit", value) }));
  body.append(selectField(document, { label: "easing", value: cue.transition?.easing ?? DEFAULT_OVERLAY_TRANSITION.easing, options: OVERLAY_EASINGS, path: pathJoin(path, "cue.transition.easing"), onChange: (value) => set("transition", "easing", value) }));
  body.append(textField(document, { label: "channel", value: cue.policy?.channel ?? DEFAULT_OVERLAY_POLICY.channel, path: pathJoin(path, "cue.policy.channel"), onChange: (value) => set("policy", "channel", value) }));
  body.append(selectField(document, { label: "mode", value: cue.policy?.mode ?? DEFAULT_OVERLAY_POLICY.mode, options: OVERLAY_POLICY_MODES, path: pathJoin(path, "cue.policy.mode"), onChange: (value) => set("policy", "mode", value) }));
  body.append(numberField(document, { label: "maxQueue", value: cue.policy?.maxQueue ?? DEFAULT_OVERLAY_POLICY.maxQueue, path: pathJoin(path, "cue.policy.maxQueue"), min: 1, max: MAX_OVERLAY_QUEUE, step: 1, onChange: (value) => set("policy", "maxQueue", value) }));

  // issue #203 — 16:9 layout canvas + validation panel + preview controls. The canvas doubles
  // as the preview stage so the operator edits and previews in the same coordinate space.
  if (cue.visual) {
    sectionTitle("位置・サイズ (16:9 canvas)");
    const layoutHost = document.createElement("div");
    body.append(layoutHost);
    const layout = renderOverlayLayoutEditor(layoutHost, cue, { document, onStructuralChange, aspectLock: overlayEditorState.aspectLock });
    live.layout = layout;
    if (layout?.canvas) overlayEditorState.previewStage = layout.canvas;
  }

  // validation: the same validator the save pipeline uses, rendered with focus navigation —
  // clicking an issue scrolls/focuses the owning field instead of leaving the operator hunting.
  // the panel is live: `set()` re-renders it in place on every edit (see refreshValidation).
  const issuePanel = document.createElement("div");
  issuePanel.className = "overlay-validation-panel";
  issuePanel.setAttribute("role", "status");
  live.validationPanel = issuePanel;
  refreshValidation();
  body.append(issuePanel);

  // preview controls — explicit user gesture starts playback (the autoplay answer for preview,
  // per spec). disabled with an explicit reason in Browser mode where the asset service is absent.
  sectionTitle("プレビュー");
  const previewRow = document.createElement("div");
  previewRow.className = "overlay-preview-controls";
  const previewButton = document.createElement("button");
  previewButton.type = "button";
  previewButton.textContent = "この演出をプレビュー";
  const burstButton = document.createElement("button");
  burstButton.type = "button";
  burstButton.textContent = "バースト preview (3件)";
  const stopButton = document.createElement("button");
  stopButton.type = "button";
  stopButton.textContent = "停止";
  const previewStatus = document.createElement("span");
  previewStatus.className = "muted overlay-preview-status";
  previewStatus.setAttribute("role", "status");
  previewRow.append(previewButton, burstButton, stopButton, previewStatus);
  body.append(previewRow);

  const ensureController = () => {
    if (!overlayEditorState.previewStage) return null;
    const existing = previewControllers.get(action);
    if (existing && existing.stage === overlayEditorState.previewStage && !existing.disposed) return existing;
    existing?.dispose?.();
    const controller = new OverlayPreviewController({
      stage: overlayEditorState.previewStage,
      document,
      overlayAssetsApi: overlayAssetsApi ?? globalThis.window?.dociai?.overlayAssets ?? null,
    });
    previewControllers.set(action, controller);
    return controller;
  };
  const controllerProbe = overlayAssetsApi ?? globalThis.window?.dociai?.overlayAssets;
  if (!controllerProbe?.getPlaybackHandle) {
    previewButton.disabled = true;
    burstButton.disabled = true;
    stopButton.disabled = true;
    previewStatus.textContent = "Electron版のみ利用可能（asset serviceがありません）";
  } else if (!overlayEditorState.previewStage) {
    previewButton.disabled = true;
    burstButton.disabled = true;
    previewStatus.textContent = "音声のみのcueはcanvas preview対象外です";
  }
  previewButton.addEventListener("click", async () => {
    const controller = ensureController();
    if (!controller) return;
    previewButton.disabled = true;
    previewStatus.textContent = "preview実行中…";
    try {
      const outcome = await controller.preview(cue);
      previewStatus.textContent = outcome?.status === "executed" || outcome?.status === "queued" ? `preview: ${outcome.status}` : `preview不可: ${outcome?.reason ?? "unknown"}`;
    } finally {
      previewButton.disabled = false;
    }
  });
  burstButton.addEventListener("click", async () => {
    const controller = ensureController();
    if (!controller) return;
    burstButton.disabled = true;
    previewStatus.textContent = "バーストpreview実行中…";
    try {
      const outcomes = await controller.burst(cue, 3);
      const summary = outcomes.map((entry) => entry?.status ?? "?").join("/");
      previewStatus.textContent = `バースト: ${summary}`;
    } finally {
      burstButton.disabled = false;
    }
  });
  stopButton.addEventListener("click", () => {
    previewControllers.get(action)?.stopAll();
    previewStatus.textContent = "停止しました";
  });
}

/** Renders ONE action's editor into `root`. `ctx`: `{ path, personaOptions, onStructuralChange,
 * onRemove }` — `personaOptions`: `[{ value: personaId, label: personaName }]` from
 * `config.personas`, matching settings-ui.js's own `#arrSelect("connector", connectorIds, ...)`
 * pattern of sourcing select options straight from sibling config sections. */
export function renderActionEditor(root, action, ctx, document = root?.ownerDocument ?? globalThis.document) {
  if (!root || !document?.createElement) return;
  const { path, personaOptions = [], onStructuralChange, onRemove } = ctx;
  root.replaceChildren();

  // "card"/"card-head"/"card-body" reuse the SAME container vocabulary Settings' connector/persona
  // cards already use (styles/main.css's `.card`/`.card-head`/`.card-body`) — this box's shape
  // (a head row + a body of fields) matches that pattern exactly, so it gets the established
  // bordered-panel chrome and title treatment for free instead of a parallel, one-off CSS block.
  const card = document.createElement("div");
  card.className = "rule-action-card card";

  const head = document.createElement("div");
  head.className = "rule-action-head card-head";
  const kindSelect = document.createElement("select");
  kindSelect.dataset.configPath = pathJoin(path, "kind");
  for (const kind of ACTION_KINDS) {
    const option = document.createElement("option");
    option.value = kind;
    option.textContent = KIND_LABEL[kind] ?? kind;
    option.selected = kind === action.kind;
    kindSelect.append(option);
  }
  kindSelect.addEventListener("change", () => {
    const fresh = defaultAction(kindSelect.value);
    for (const key of Object.keys(action)) delete action[key];
    Object.assign(action, fresh);
    onStructuralChange();
  });
  head.append(kindSelect);
  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.className = "btn-remove";
  removeButton.textContent = "actionを削除";
  removeButton.addEventListener("click", onRemove);
  head.append(removeButton);
  card.append(head);

  const body = document.createElement("div");
  body.className = "rule-action-body card-body";

  if (action.kind === "ai-response") {
    const personaSelect = document.createElement("select");
    personaSelect.dataset.configPath = pathJoin(path, "personaId");
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "-- personaを選択 --";
    placeholder.selected = !action.personaId;
    personaSelect.append(placeholder);
    for (const persona of personaOptions) {
      const option = document.createElement("option");
      option.value = persona.value;
      option.textContent = persona.label;
      option.selected = persona.value === action.personaId;
      personaSelect.append(option);
    }
    if (action.personaId && !personaOptions.some((persona) => persona.value === action.personaId)) {
      const stale = document.createElement("option");
      stale.value = action.personaId;
      stale.textContent = `⚠ ${action.personaId} (personasに存在しません)`;
      stale.selected = true;
      personaSelect.append(stale);
    }
    personaSelect.addEventListener("change", () => { action.personaId = personaSelect.value; });
    const personaLabel = document.createElement("label");
    personaLabel.className = "field-inline";
    personaLabel.append(document.createTextNode("persona: "), personaSelect);
    body.append(personaLabel);
    body.append(numberField(document, { label: "timeoutMs", value: action.timeoutMs, path: pathJoin(path, "timeoutMs"), min: 0, onChange: (value) => { if (value === null) delete action.timeoutMs; else action.timeoutMs = value; } }));
  } else if (action.kind === "template-speech") {
    const templateLabel = document.createElement("label");
    templateLabel.className = "field";
    templateLabel.append(document.createTextNode("template"));
    const templateInput = document.createElement("textarea");
    templateInput.rows = 2;
    templateInput.dataset.configPath = pathJoin(path, "template");
    templateInput.value = action.template ?? "";
    templateInput.addEventListener("input", () => { action.template = templateInput.value; });
    templateLabel.append(templateInput);
    body.append(templateLabel);
    const hint = document.createElement("p");
    hint.className = "muted rule-action-template-hint";
    hint.textContent = `利用可能なplaceholder: ${PLACEHOLDER_KEYS.map((key) => `{{${key}}}`).join(" / ")}`;
    body.append(hint);
  } else if (action.kind === "overlay-cue") {
    renderOverlayCueEditor(body, action, { path, onStructuralChange, overlayAssetsApi: ctx.overlayAssetsApi }, document);
  }

  body.append(numberField(document, { label: "priority", value: action.priority, path: pathJoin(path, "priority"), onChange: (value) => { action.priority = value ?? DEFAULT_ACTION_PRIORITY; } }));
  if (action.kind !== "overlay-cue") {
  body.append(numberField(document, { label: "maxChars", value: action.maxChars, path: pathJoin(path, "maxChars"), min: 1, onChange: (value) => { if (value === null) delete action.maxChars; else action.maxChars = value; } }));

  const toggles = document.createElement("div");
  toggles.className = "rule-action-toggles";
  const speakLabel = document.createElement("label");
  speakLabel.className = "field-inline";
  const speakInput = document.createElement("input");
  speakInput.type = "checkbox";
  speakInput.checked = action.speak !== false;
  speakInput.dataset.configPath = pathJoin(path, "speak");
  speakInput.addEventListener("change", () => { action.speak = speakInput.checked; });
  speakLabel.append(speakInput, document.createTextNode(" 読み上げる"));
  const obsLabel = document.createElement("label");
  obsLabel.className = "field-inline";
  const obsInput = document.createElement("input");
  obsInput.type = "checkbox";
  obsInput.checked = action.notifyObs !== false;
  obsInput.dataset.configPath = pathJoin(path, "notifyObs");
  obsInput.addEventListener("change", () => { action.notifyObs = obsInput.checked; });
  obsLabel.append(obsInput, document.createTextNode(" OBSへ表示"));
  toggles.append(speakLabel, obsLabel);
  body.append(toggles);
  }

  card.append(body);
  root.append(card);
}

/** Renders the WHOLE `trigger.actions` array (live draft array, mutated in place) — add/remove +
 * per-action `renderActionEditor` above. `ctx`: `{ path, personaOptions, onStructuralChange }`. */
export function renderActionList(root, actions, ctx, document = root?.ownerDocument ?? globalThis.document) {
  if (!root || !document?.createElement) return;
  root.replaceChildren();
  root.className = "rule-action-list";
  const { path, personaOptions = [], onStructuralChange, overlayAssetsApi } = ctx;

  if (actions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "actionがありません。追加してください";
    root.append(empty);
  }
  actions.forEach((action, index) => {
    const itemRoot = document.createElement("div");
    renderActionEditor(itemRoot, action, {
      path: pathJoin(path, index),
      personaOptions,
      overlayAssetsApi,
      onStructuralChange,
      onRemove: () => { actions.splice(index, 1); onStructuralChange(); },
    }, document);
    root.append(itemRoot);
  });

  const addRow = document.createElement("div");
  addRow.className = "rule-action-add-row";
  const addTemplate = document.createElement("button");
  addTemplate.type = "button";
  addTemplate.textContent = "＋ テンプレ発話actionを追加";
  addTemplate.addEventListener("click", () => { actions.push(defaultAction("template-speech")); onStructuralChange(); });
  const addAi = document.createElement("button");
  addAi.type = "button";
  addAi.textContent = "＋ AI応答actionを追加";
  addAi.addEventListener("click", () => { actions.push(defaultAction("ai-response")); onStructuralChange(); });
  const addOverlay = document.createElement("button");
  addOverlay.type = "button";
  addOverlay.textContent = "＋ オーバーレイcueを追加";
  addOverlay.addEventListener("click", () => { actions.push(defaultAction("overlay-cue")); onStructuralChange(); });
  addRow.append(addTemplate, addAi, addOverlay);
  root.append(addRow);
}
