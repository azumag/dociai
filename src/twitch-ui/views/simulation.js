// Issue #96: the Simulation tab — "本番eventなしで全ルールを安全にsimulationできる". Runs #93's REAL
// `simulateStreamEvent()` against the CURRENT config's `eventTriggers` (the exact same source of
// truth views/event-rules.js's own "test this rule" button reads from), records every run into the
// SAME shared `EventHistoryStore` the Event History tab renders (see views/overview.js — one store,
// two views, so a simulation run is never a dead end nor a second, disconnected history), and gates
// `productionEquivalent: true` behind an explicit, hard-to-misclick confirmation step
// (simulation-form.js's `renderProductionConfirmDialog`) before ever passing it to the simulator.
//
// `actionRunner` is an OPTIONAL injected dependency (default `null`), mirroring
// views/event-rules.js's own `client = null` pattern: no Main-process/Renderer-wide `ActionRunner`
// (real AI/speech/OBS execution) is wired into this app's boot sequence yet anywhere (see
// rule-editor.js's own `renderTestResult()` doc comment: "ActionRunner has no wiring into this
// Renderer-side runtime yet anywhere in this app") — wiring one for real is out of this issue's own
// file list (`src/twitch-ui/simulation/*` only) and scope. With `actionRunner: null`,
// `simulateStreamEvent()` still runs the REAL matcher/planner end to end and returns REAL
// `matches`/`skipped`/`plans` — only the final execution step (`results`) is empty, which
// simulation-result.js/trigger-trace-drawer.js both render as an explicit "not executed" state, never
// silently as "nothing happened". When a future issue wires a real `ActionRunner` in, injecting it
// here is the only change needed for this view to actually execute plans.
import { SIMULATION_FIXTURE_KINDS, buildFixtureEvent } from "../simulation/fixture-registry.js";
import { simulateStreamEvent } from "../../simulation/stream-event-simulator.js";
import { buildOverridesFromDraft, renderSimulationForm } from "../simulation/simulation-form.js";
import { renderSimulationResult } from "../simulation/simulation-result.js";
import { OverlayPreviewController } from "../../overlay-preview/overlay-preview-controller.js";

/** Real `EventTriggerConfig[]`, from the CURRENT config's `eventTriggers` map — never a hardcoded/
 * separate rule list, so a simulation run exercises exactly what the operator has actually
 * configured (same principle as views/event-rules.js's own `#runTest()`). */
function triggersFromConfig(getConfig) {
  const eventTriggers = getConfig?.()?.eventTriggers ?? {};
  return Object.entries(eventTriggers).map(([id, rule]) => ({ ...rule, id }));
}

export class SimulationView {
  constructor({ document = globalThis.document, getConfig = () => null, historyStore, actionRunner = null, onOpenTrace = () => {}, log = () => {} } = {}) {
    this.document = document;
    this.getConfig = getConfig;
    this.historyStore = historyStore;
    this.actionRunner = actionRunner;
    this.onOpenTrace = onOpenTrace;
    this.log = log;
    this.fixtureKind = SIMULATION_FIXTURE_KINDS[0];
    this.draft = { data: {} };
    this.confirmingProduction = false;
    this.productionAcknowledged = false;
    this.running = false;
    this.lastEntry = null;
    this.root = null;
    // issue #203: opt-in overlay preview. default OFF — simulation stays non-visual unless the
    // operator explicitly asks, and even then playback goes ONLY to the local preview surface
    // (structurally incapable of reaching production OBS — see overlay-preview-transport.js).
    this.overlayPreviewEnabled = false;
    this.previewController = null;
    this.previewStatus = "";
  }

  /** Public (not `#private`) so a test can `await` a run's full outcome directly — mirrors
   * views/event-rules.js's own public `save()` for the identical reason. `productionEquivalent`
   * defaults `false`; the ONLY caller allowed to pass `true` is `#confirmProductionRun()` below,
   * which only runs after the operator has both opened AND explicitly acknowledged the confirmation
   * dialog — this is the entire "誤操作しにくいconfirmation" guarantee, enforced structurally (no
   * other code path in this class ever sets `productionEquivalent: true`). */
  async run({ productionEquivalent = false } = {}) {
    this.running = true;
    this.render(this.root);
    try {
      const overrides = buildOverridesFromDraft(this.fixtureKind, this.draft);
      const event = buildFixtureEvent(this.fixtureKind, overrides);
      const triggers = triggersFromConfig(this.getConfig);
      const result = await simulateStreamEvent({
        event,
        triggers,
        actionRunner: this.actionRunner ?? undefined,
        options: productionEquivalent ? { productionEquivalent: true } : {},
        generation: 0,
      });
      this.lastEntry = this.historyStore.recordSimulation({ event: result.event ?? event, result });
      this.log(`simulation実行: fixture=${this.fixtureKind} productionEquivalent=${productionEquivalent}`, "info");
      if (this.overlayPreviewEnabled) void this.#playOverlayPreview(result);
      return this.lastEntry;
    } finally {
      this.running = false;
      this.confirmingProduction = false;
      this.productionAcknowledged = false;
      this.render(this.root);
    }
  }

  #confirmProductionRun() {
    if (!this.productionAcknowledged) return;
    void this.run({ productionEquivalent: true });
  }

  render(root) {
    if (!root || !this.document?.createElement) return;
    this.root = root;
    const document = this.document;
    root.replaceChildren();

    const heading = document.createElement("h2");
    heading.textContent = "Simulation";
    const intro = document.createElement("p");
    intro.className = "muted";
    intro.textContent = "本番のTwitchイベントなしでEvent Ruleを安全にテストします。既定では音声/OBSは実行されず、AIはmockが使われます。";
    root.append(heading, intro);

    const formRoot = document.createElement("div");
    renderSimulationForm(formRoot, {
      fixtureKind: this.fixtureKind,
      draft: this.draft,
      confirmingProduction: this.confirmingProduction,
      productionAcknowledged: this.productionAcknowledged,
      running: this.running,
    }, {
      onFixtureKindChange: (kind) => { this.fixtureKind = kind; this.draft = { data: {} }; this.render(root); },
      onFieldChange: (key, value) => { this.draft = { ...this.draft, data: { ...this.draft.data, [key]: value } }; },
      onActorFieldChange: (key, value) => { this.draft = { ...this.draft, [key]: value }; },
      onRun: () => { void this.run({ productionEquivalent: false }); },
      onRequestProductionRun: () => { this.confirmingProduction = true; this.productionAcknowledged = false; this.render(root); },
      onAcknowledgeProduction: (checked) => { this.productionAcknowledged = checked; },
      onConfirmProductionRun: () => this.#confirmProductionRun(),
      onCancelProductionRun: () => { this.confirmingProduction = false; this.productionAcknowledged = false; this.render(root); },
    }, document);
    root.append(formRoot);

    const resultRoot = document.createElement("div");
    renderSimulationResult(resultRoot, this.lastEntry, { getConfig: this.getConfig, onOpenTrace: (id) => this.onOpenTrace(id) }, document);
    root.append(resultRoot);

    // issue #203: overlay preview opt-in. the toggle is explicit and the surface only appears
    // while enabled; Browser mode (no Main asset service) disables it with the reason visible.
    const previewSection = document.createElement("div");
    previewSection.className = "simulation-overlay-preview";
    const toggleLabel = document.createElement("label");
    toggleLabel.className = "field-inline";
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = this.overlayPreviewEnabled;
    const assetsApi = globalThis.window?.dociai?.overlayAssets;
    if (!assetsApi?.getPlaybackHandle) toggle.disabled = true;
    toggle.addEventListener("change", () => {
      this.overlayPreviewEnabled = toggle.checked;
      if (!toggle.checked) this.#disposePreview();
      this.render(root);
    });
    toggleLabel.append(toggle, document.createTextNode(" OBS演出をpreview（local preview surfaceのみ・本番OBSへは送りません）"));
    previewSection.append(toggleLabel);
    if (!assetsApi?.getPlaybackHandle) {
      const note = document.createElement("p");
      note.className = "muted";
      note.textContent = "Electron版のみ利用可能（asset serviceがありません）";
      previewSection.append(note);
    }
    if (this.overlayPreviewEnabled) {
      const stage = document.createElement("div");
      stage.className = "overlay-layout-canvas simulation-preview-stage";
      previewSection.append(stage);
      this.previewStageElement = stage;
      if (this.previewStatus) {
        const status = document.createElement("p");
        status.className = "muted";
        status.setAttribute("role", "status");
        status.textContent = this.previewStatus;
        previewSection.append(status);
      }
    } else {
      this.previewStageElement = null;
    }
    root.append(previewSection);
  }

  #ensurePreviewController() {
    if (!this.previewStageElement) return null;
    if (this.previewController && !this.previewController.disposed && this.previewController.stage === this.previewStageElement) return this.previewController;
    this.previewController?.dispose?.();
    this.previewController = new OverlayPreviewController({
      stage: this.previewStageElement,
      document: this.document,
      overlayAssetsApi: globalThis.window?.dociai?.overlayAssets ?? null,
    });
    return this.previewController;
  }

  #disposePreview() {
    this.previewController?.dispose?.();
    this.previewController = null;
    this.previewStatus = "";
  }

  async #playOverlayPreview(result) {
    const plans = result?.trace?.plans ?? result?.plans ?? [];
    const overlayPlans = plans.filter((plan) => plan?.action?.kind === "overlay-cue" || plan?.kind === "overlay-cue");
    if (overlayPlans.length === 0) {
      this.previewStatus = "overlay-cueのplanはありませんでした";
      if (this.root) this.render(this.root);
      return;
    }
    const controller = this.#ensurePreviewController();
    if (!controller) return;
    if (!controller.available) {
      this.previewStatus = "asset serviceがないためpreviewできません";
      if (this.root) this.render(this.root);
      return;
    }
    let played = 0;
    for (const plan of overlayPlans) {
      const cueConfig = plan.action?.cue ?? plan.cue;
      if (!cueConfig) continue;
      const outcome = await controller.preview(cueConfig);
      if (outcome?.status === "executed" || outcome?.status === "queued") played++;
    }
    this.previewStatus = `overlay preview: ${played}/${overlayPlans.length}件を再生`;
    // do NOT re-render here — re-rendering would replace the stage element mid-playback and
    // detach the very cues being previewed. the status text updates on the next natural render.
  }
}
