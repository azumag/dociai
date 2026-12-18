// Reference-checked, move-first model removal (#77). Invariants, in order:
//
// 1. previewRemoval() scans references freshly and issues a short-lived confirm token bound to
//    the exact reference fingerprint it showed. applyRemoval() re-scans and refuses to proceed
//    if the fingerprint changed — a stale preview can never silently remove a model that gained
//    references in the meantime.
// 2. An active-runtime model is never removed by a normal apply; with `force`, the runtime is
//    asked to cancel generation + unload first, and the file move then retries briefly because
//    Windows keeps an mmap'd GGUF locked until the unmap actually completes.
// 3. The file moves to quarantine BEFORE the registry is updated (move-first). If the registry
//    update then fails, the file is moved back (rollback) so registry and filesystem never
//    disagree about what is installed.
// 4. Nothing is ever hard-deleted here — permanent deletion is exclusively the quarantine
//    manager's purge path, gated behind operator action or retention expiry.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { resolveWithinModelsDir } from "./model-paths";
import { ModelReferenceIndex, fingerprintReferences } from "./model-reference-index";
import { QuarantineManager } from "./quarantine-manager";
import type { InstalledRegistry } from "./installed-registry";
import type {
  ModelRemovalReference,
  RemovalApplyInput,
  RemovalApplyResult,
  RemovalPreviewResult,
} from "../../../../shared/local-llm/model-contract";

const CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1000;
/** Windows file-lock release after an unload is not instantaneous: the runtime's mmap teardown
 * is async even after its unload promise resolves. Retry the move a few times with a short
 * backoff before declaring the removal blocked (spec's Windows mmap test case). */
const LOCK_RELEASE_RETRY_COUNT = 5;
const LOCK_RELEASE_RETRY_DELAY_MS = 400;

type ConfirmTokenRecord = { modelId: string; fingerprint: string; expiresAt: number };

export type ModelRemovalDeps = {
  /** force-removal path: cancel any in-flight generation and unload the model, resolving only
   * once the runtime no longer holds the file. Absent means no runtime is wired yet (#45/#48),
   * in which case runtimeActive can never be true anyway. */
  forceUnload?: (modelId: string) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ModelRemovalService {
  readonly #tokens = new Map<string, ConfirmTokenRecord>();

  constructor(
    private readonly modelsDir: string,
    private readonly registry: InstalledRegistry,
    private readonly references: ModelReferenceIndex,
    private readonly quarantine: QuarantineManager,
    private readonly deps: ModelRemovalDeps = {},
  ) {}

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  #issueToken(modelId: string, fingerprint: string): { token: string; expiresAt: string } {
    // Sweep expired tokens lazily — the map is bounded in practice by operator clicks, but a
    // long-running app should never grow it without limit.
    for (const [token, record] of this.#tokens) {
      if (record.expiresAt <= this.#now()) this.#tokens.delete(token);
    }
    const token = crypto.randomUUID();
    const expiresAt = this.#now() + CONFIRM_TOKEN_TTL_MS;
    this.#tokens.set(token, { modelId, fingerprint, expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  async previewRemoval(modelId: string): Promise<RemovalPreviewResult | { error: string }> {
    const entry = await this.registry.get(modelId);
    if (!entry) return { error: "model is not installed" };
    const { references, runtimeActive } = await this.references.scan(modelId);
    const { token, expiresAt } = this.#issueToken(modelId, fingerprintReferences(references, runtimeActive));
    return {
      modelId: entry.id,
      displayName: entry.displayName,
      sizeBytes: entry.sizeBytes,
      references,
      runtimeActive,
      confirmToken: token,
      confirmTokenExpiresAt: expiresAt,
    };
  }

  async applyRemoval(input: RemovalApplyInput): Promise<RemovalApplyResult> {
    const record = this.#tokens.get(input.confirmToken);
    if (!record || record.modelId !== input.modelId) {
      return { status: "rejected", reason: "confirm token is unknown or does not match this model — run the removal preview again", references: [] };
    }
    if (record.expiresAt <= this.#now()) {
      this.#tokens.delete(input.confirmToken);
      return { status: "rejected", reason: "confirm token has expired — run the removal preview again", references: [] };
    }
    const entry = await this.registry.get(input.modelId);
    if (!entry) {
      this.#tokens.delete(input.confirmToken);
      return { status: "rejected", reason: "model is no longer installed", references: [] };
    }

    const fresh = await this.references.scan(input.modelId);
    const freshFingerprint = fingerprintReferences(fresh.references, fresh.runtimeActive);
    if (freshFingerprint !== record.fingerprint) {
      // The reference set changed since the preview — the operator confirmed something that no
      // longer exists. Refuse, consume the token, and hand back the fresh references so the UI
      // can show exactly what changed.
      this.#tokens.delete(input.confirmToken);
      return { status: "rejected", reason: "references changed since the preview was generated — review the updated reference list and confirm again", references: fresh.references };
    }

    if (fresh.runtimeActive && !input.force) {
      return { status: "rejected", reason: "model is currently loaded in the inference runtime", references: fresh.references };
    }
    // The token is single-use from here on: even a failed apply must go through a fresh preview,
    // because a partial failure is exactly the situation where the operator should re-look.
    this.#tokens.delete(input.confirmToken);

    if (fresh.runtimeActive && input.force) {
      if (!this.deps.forceUnload) return { status: "failed", reason: "runtime force-unload is not available in this build", rollback: "not-needed" };
      try {
        await this.deps.forceUnload(input.modelId);
      } catch (error) {
        return { status: "failed", reason: `failed to unload the model first: ${error instanceof Error ? error.message : String(error)}`, rollback: "not-needed" };
      }
    }

    const absolutePath = resolveWithinModelsDir(this.modelsDir, entry.relativePath);
    // Move-first: file leaves `installed/` before the registry is touched, so a crash in between
    // leaves an orphaned-but-quarantined file (repairable) rather than a registry entry pointing
    // at nothing... which the repair scanner also knows how to drop, but only because we never
    // rely on it here.
    let quarantineEntry;
    try {
      quarantineEntry = await this.#moveWithLockRetry(absolutePath, { modelId: entry.id, originalRelativePath: entry.relativePath, reason: input.force ? "removal (force)" : "removal" });
    } catch (error) {
      return { status: "failed", reason: `failed to move the model file aside: ${error instanceof Error ? error.message : String(error)}`, rollback: "not-needed" };
    }

    try {
      await this.registry.remove(entry.id);
    } catch (error) {
      // Rollback: put the file back where the registry still says it is. If even that fails we
      // report it honestly — the file is safe in quarantine and the repair scanner can see it.
      let rollback: "restored" | "failed" = "restored";
      try {
        await this.quarantine.restore(quarantineEntry.id, this.modelsDir);
      } catch {
        rollback = "failed";
      }
      return { status: "failed", reason: `registry update failed: ${error instanceof Error ? error.message : String(error)}`, rollback };
    }

    return { status: "removed", modelId: entry.id, quarantineId: quarantineEntry.id };
  }

  async #moveWithLockRetry(absolutePath: string, meta: { modelId: string; originalRelativePath: string; reason: string }) {
    const sleep = this.deps.sleep ?? defaultSleep;
    let lastError: unknown;
    for (let attempt = 0; attempt < LOCK_RELEASE_RETRY_COUNT; attempt += 1) {
      try {
        return await this.quarantine.moveIn(absolutePath, meta);
      } catch (error) {
        lastError = error;
        // EBUSY/EPERM are the Windows mmap-lock signatures; anything else (ENOENT, EACCES on
        // POSIX, ...) is not going to heal by waiting, so fail immediately.
        if (!isErrno(error, "EBUSY") && !isErrno(error, "EPERM")) throw error;
        await sleep(LOCK_RELEASE_RETRY_DELAY_MS);
      }
    }
    throw lastError;
  }
}

// Re-exported for IPC/UI consumption without a second import hop.
export type { ModelRemovalReference };
