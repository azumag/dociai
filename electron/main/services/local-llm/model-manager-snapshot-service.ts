// Builds and publishes the Model Manager snapshot (#80). One service owns both halves of the
// synchronization contract in model-manager-contract.ts:
//
//  - buildSnapshot(): the initial-sync answer the renderer fetches once per window open.
//  - publish()/notifyChanged(): the live event stream. Every mutation path in the app funnels
//    through ModelRepository's facade methods, so the repository's onDidChange hook (wired in
//    index.ts) plus the already-existing download-progress callback together cover every
//    user-visible state change. Progress events are high-frequency per-chunk signals, so they
//    are coalesced here: at most one publish per PROGRESS_PUBLISH_MS, latest-wins.
//
// Why a full snapshot per event rather than a diff stream: the joined model list is bounded by
// catalog size (single digits today, tens even after catalog growth), and full replacement makes
// the renderer reducer trivially correct — no per-entity version vectors, no partial-order merge
// bugs. The generation/order envelope exists only to make duplicate, out-of-order, and
// stale-publisher deliveries no-ops, which is all the correctness the store needs.
import type { CatalogGgufMetadata, DownloadJobRecord, InstalledModelEntry } from "../../../shared/local-llm/model-contract";
import type { FitModelInput, InstalledModelCandidate } from "../../../shared/local-llm/fit-contract";
import type { HardwareProfile } from "../../../shared/local-llm/hardware-contract";
import { MODEL_MANAGER_EVENT_TYPE, MODEL_MANAGER_SNAPSHOT_SCHEMA_VERSION } from "../../../shared/local-llm/model-manager-contract";
import type { ModelManagerModelEntry, ModelManagerRuntimeSummary, ModelManagerSnapshot } from "../../../shared/local-llm/model-manager-contract";
import { planRuntime } from "./planning/runtime-planner";
import { readGgufHeader } from "./models/gguf-metadata-reader";
import type { HardwareProfileService } from "./planning/hardware-profile-service";
import type { ModelRepository } from "./models/model-repository";

const SERVICE_ID = "local-llm:model-manager";

/** Progress publishes are latest-wins coalesced to this interval; discrete mutations (install
 * completion, removal, repair) bypass the throttle because a stale "downloading" state lingering
 * after completion would read as a bug to the user. */
const PROGRESS_PUBLISH_MS = 500;

/** Active-job states that map a catalog row to installState "downloading" — terminal states
 * (completed/failed/cancelled) never do, even before the registry row lands. */
const ACTIVE_JOB_STATES: ReadonlySet<DownloadJobRecord["state"]> = new Set(["queued", "downloading", "verifying", "installing", "paused"]);

export type ModelManagerSnapshotServiceDeps = {
  modelRepository: ModelRepository;
  hardwareProfileService: HardwareProfileService;
  /** Delivers one published snapshot to subscribers (index.ts wires this to
   * WindowController.emitToConsole with MODEL_MANAGER_EVENT_TYPE). */
  emit: (type: string, event: ModelManagerSnapshot) => void;
  /** Runtime summary provider — the inference runtime is not wired into the app lifecycle yet
   * (#48), so index.ts omits this and every snapshot carries `{ available: false }`. The seam
   * exists so wiring it later is a one-line injection rather than a contract change. */
  getRuntimeSummary?: () => Promise<ModelManagerRuntimeSummary>;
  now?: () => number;
};

export class ModelManagerSnapshotService {
  readonly #deps: ModelManagerSnapshotServiceDeps;
  readonly #now: () => number;
  /** Monotonic per-process generation. Starts at 1 because 0 is the renderer store's "nothing
   * applied yet" sentinel — a first publish must never compare equal to it. */
  #generation = 0;
  #order = 0;
  #publishInFlight: Promise<void> | null = null;
  #publishDirty = false;
  #lastProgressPublishAt = 0;

  constructor(deps: ModelManagerSnapshotServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#generation += 1;
  }

  /** GGUF metadata for the fit plan: the catalog's verified pre-download snapshot wins when both
   * exist — reading multi-GB local files on every publish is wasted I/O when the catalog already
   * carries the same numbers. The installed-file header is the fallback for local imports, which
   * by definition have no catalog entry. A partial header read (best-effort scan limits in
   * gguf-metadata-reader.ts) degrades to "no metadata" rather than a wrong plan. */
  async #resolveGguf(catalogGguf: CatalogGgufMetadata | undefined, installed: InstalledModelEntry | null): Promise<CatalogGgufMetadata | null> {
    if (catalogGguf) return catalogGguf;
    if (!installed) return null;
    try {
      const absolute = await this.#deps.modelRepository.resolveInstalledModelPath(installed.id);
      const header = await readGgufHeader(absolute);
      if (!header.valid) return null;
      const { contextLength, blockCount, embeddingLength, attentionHeadCount, attentionHeadCountKv } = header;
      if (!contextLength || !blockCount || !embeddingLength || !attentionHeadCount) return null;
      return {
        trainContextSize: contextLength,
        blockCount,
        embeddingLength,
        attentionHeadCount,
        ...(attentionHeadCountKv ? { attentionHeadCountKv } : {}),
      };
    } catch {
      return null; // missing/unreadable file — the repair flow owns that complaint, not the fit display
    }
  }

  async buildSnapshot(): Promise<ModelManagerSnapshot> {
    const [hardware, catalog, installed, jobs] = await Promise.all([
      this.#deps.hardwareProfileService.getProfile(),
      this.#deps.modelRepository.listCatalog(),
      this.#deps.modelRepository.listInstalled(),
      this.#deps.modelRepository.listDownloads(),
    ]);
    const warnings: string[] = [...catalog.warnings];
    const installedById = new Map(installed.models.map((entry) => [entry.id, entry]));
    const activeDownloadIds = new Set(
      jobs.filter((job) => job.catalogModelId && ACTIVE_JOB_STATES.has(job.state)).map((job) => job.catalogModelId as string),
    );
    const installedCandidates: InstalledModelCandidate[] = installed.models.map((entry) => ({
      modelId: entry.id,
      displayName: entry.displayName,
      sizeBytes: entry.sizeBytes,
    }));

    const rows = new Map<string, ModelManagerModelEntry>();
    const buildRow = async (id: string, catalogEntry: ModelManagerModelEntry["catalog"], installedEntry: InstalledModelEntry | null): Promise<ModelManagerModelEntry> => {
      const gguf = await this.#resolveGguf(catalogEntry?.gguf, installedEntry);
      let plan: ModelManagerModelEntry["plan"] = null;
      if (gguf) {
        const model: FitModelInput = {
          modelId: id,
          displayName: catalogEntry?.name ?? installedEntry?.displayName ?? id,
          sizeBytes: catalogEntry?.sizeBytes ?? installedEntry?.sizeBytes ?? 0,
          trainContextSize: gguf.trainContextSize,
          blockCount: gguf.blockCount,
          embeddingLength: gguf.embeddingLength,
          attentionHeadCount: gguf.attentionHeadCount,
          ...(gguf.attentionHeadCountKv !== undefined ? { attentionHeadCountKv: gguf.attentionHeadCountKv } : {}),
        };
        try {
          plan = planRuntime({ model, hardware, installedModels: installedCandidates });
        } catch {
          warnings.push(`fit plan could not be computed for ${id}`); // malformed metadata must not blank the whole snapshot
        }
      }
      return {
        id,
        catalog: catalogEntry,
        installed: installedEntry,
        gguf,
        plan,
        installState: installedEntry ? "installed" : activeDownloadIds.has(id) ? "downloading" : "not-installed",
      };
    };

    for (const catalogEntry of catalog.models) {
      rows.set(catalogEntry.id, await buildRow(catalogEntry.id, catalogEntry, installedById.get(catalogEntry.id) ?? null));
    }
    for (const installedEntry of installed.models) {
      if (!rows.has(installedEntry.id)) rows.set(installedEntry.id, await buildRow(installedEntry.id, null, installedEntry));
    }

    const runtime: ModelManagerRuntimeSummary = this.#deps.getRuntimeSummary ? await this.#deps.getRuntimeSummary() : { available: false };
    return {
      schemaVersion: MODEL_MANAGER_SNAPSHOT_SCHEMA_VERSION,
      generation: this.#generation,
      order: this.#order, // buildSnapshot is the initial-sync answer; order is stamped at publish time for events
      at: new Date().toISOString(),
      hardware,
      models: [...rows.values()],
      jobs,
      runtime,
      warnings,
    };
  }

  /** Publishes a fresh snapshot with the next order stamp. Concurrent invocations coalesce:
   * exactly one build runs at a time, and a dirty flag triggers one trailing rebuild so no
   * mutation is ever lost to a race between two publishers. */
  async publish(): Promise<void> {
    if (this.#publishInFlight) {
      this.#publishDirty = true;
      return this.#publishInFlight;
    }
    const run = (async () => {
      do {
        this.#publishDirty = false;
        this.#order += 1;
        const snapshot = await this.buildSnapshot();
        snapshot.order = this.#order;
        this.#deps.emit(MODEL_MANAGER_EVENT_TYPE, snapshot);
      } while (this.#publishDirty);
    })();
    this.#publishInFlight = run;
    try {
      await run;
    } finally {
      this.#publishInFlight = null;
    }
  }

  /** Mutation notification entry point. Discrete changes publish immediately; high-frequency
   * progress signals are coalesced (fire-and-forget — event publishing must never block or fail
   * the mutation that triggered it). */
  notifyChanged(kind: "discrete" | "progress"): void {
    if (kind === "progress") {
      const now = this.#now();
      if (now - this.#lastProgressPublishAt < PROGRESS_PUBLISH_MS) return;
      this.#lastProgressPublishAt = now;
    }
    void this.publish().catch(() => {
      // A failed publish (e.g. transient registry read error mid-mutation) must not surface as an
      // unhandled rejection; the next mutation republishes anyway, and the renderer's initial
      // snapshot fetch is independent of the event stream.
      void SERVICE_ID;
    });
  }
}
