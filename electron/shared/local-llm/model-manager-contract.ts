// Shared Main/Renderer contract for the Model Manager UI (#80) — the snapshot shape the renderer
// store/reducer synchronizes from, plus the event envelope that keeps it live. Pure data types
// only: no runtime/paths/process details (issue: "model binary/path等の内部情報を直接UIへ露出
// しない" — every path in here is the same relative-path shape the existing installed.list IPC
// already exposes, never an absolute one).
import type { CatalogGgufMetadata, CatalogModelEntry, DownloadJobRecord, InstalledModelEntry } from "./model-contract";
import type { RuntimePlan } from "./fit-contract";
import type { HardwareProfile } from "./hardware-contract";

export const MODEL_MANAGER_SNAPSHOT_SCHEMA_VERSION = 1;

/** One catalog/installed joined row. Exactly one of `catalog`/`installed` may be null, never
 * both: a catalog-only row is installable, an installed-only row is a local import (or a catalog
 * entry removed upstream), a row with both is an installed catalog model. */
export type ModelManagerModelEntry = {
  /** Stable row key: the catalog id when present, otherwise the installed id. */
  id: string;
  catalog: CatalogModelEntry | null;
  installed: InstalledModelEntry | null;
  /** GGUF architecture numbers the fit plan below was computed from — catalog snapshot first,
   * installed-file header second (see model-manager-snapshot-service.ts for the precedence and
   * why). Null when neither is available, in which case `plan` is null too. */
  gguf: CatalogGgufMetadata | null;
  /** #78's deterministic runtime plan for this hardware, or null when it cannot be computed
   * (missing metadata). The UI renders verdict/reasons/alternatives straight off this — it is
   * already free of absolute paths and process internals by construction. */
  plan: RuntimePlan | null;
  installState: "installed" | "downloading" | "not-installed";
};

/** Runtime summary for the snapshot. The inference service is not yet wired into the app
 * lifecycle (#48), so today this is always `{ available: false }` — the shape exists now so the
 * renderer store already understands "unavailable" as a first-class state instead of erroring
 * when the field appears later. */
export type ModelManagerRuntimeSummary =
  | { available: false }
  | {
      available: true;
      status: string;
      modelId: string | null;
      /** #49 idle countdown: armed deadline (epoch ms) and window length, or null when the
       * countdown is not armed / the wiring layer has no controller. The renderer renders the
       * ticking "あとN秒" locally off deadlineMs — snapshots do NOT republish every second. */
      idle?: { timeoutMs: number; deadlineMs: number | null } | null;
    };

export type ModelManagerSnapshot = {
  schemaVersion: typeof MODEL_MANAGER_SNAPSHOT_SCHEMA_VERSION;
  /** Publisher incarnation — bumps when the publisher restarts (app boot / service rebuild).
   * A renderer MUST drop any event whose generation is older than the newest it has seen: a
   * stale publisher reincarnation can never be distinguished from a live one by order alone. */
  generation: number;
  /** Strictly increasing within a generation — the renderer drops events with order <= the last
   * applied order, which makes duplicate and out-of-order deliveries no-ops. */
  order: number;
  at: string;
  hardware: HardwareProfile;
  models: ModelManagerModelEntry[];
  jobs: DownloadJobRecord[];
  runtime: ModelManagerRuntimeSummary;
  warnings: string[];
};

/** APP_EVENT type the snapshot publisher broadcasts on (see windows.ts's emitToConsole). The
 * payload is a full snapshot every time — snapshots are small (catalog-size bounded), and full
 * replacement keeps the renderer reducer trivially correct versus a diff protocol. */
export const MODEL_MANAGER_EVENT_TYPE = "localLlm:model-manager:snapshot";
