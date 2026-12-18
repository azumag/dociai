// Registry/filesystem consistency scanner + bounded repairer (#77). The two halves are strictly
// separated:
//
// - scan() is read-only. It classifies every inconsistency it finds into a RepairIssue with a
//   stable id and the action applyRepair() WOULD take, plus a confirm token. It never mutates
//   anything — "previewとapplyを分離" is a hard spec requirement, and hash verification of
//   multi-GB files is exactly the kind of expensive work an operator may want to inspect before
//   committing to its consequences.
// - applyRepair() re-validates each requested issue's on-disk precondition before acting
//   (skipped-stale when the situation no longer matches what the preview showed), and every
//   file-affecting action goes through the quarantine manager — repair NEVER hard-deletes model
//   bytes. The only hard delete anywhere in this subsystem is QuarantineManager.purge(), an
//   explicit operator action.
//
// What scan() looks for:
// - missing-file: registry entry whose file is gone → drop-registry-entry (the bytes are already
//   gone; the entry is pure noise)
// - size-mismatch / hash-mismatch: file present but not what the registry recorded →
//   quarantine-and-drop-entry (the file is untrustworthy as an installed model but preserved)
// - orphan-file: a .gguf inside installed/ that no registry entry points at → quarantine-file
// - abandoned-staging: a partial inside .staging/ not referenced by any non-terminal download
//   job → quarantine-file (a resumable job's partial is NEVER touched — job ownership is checked
//   against the job store, not guessed from names)
// - stale-quarantine: files inside .quarantine/ with no manifest entry (e.g. the install-time
//   bare-rename quarantine from model-installer.ts) → reported with action purge-quarantine but
//   automatic=false semantics left to the operator; applyRepair does not implement it (purge is
//   the quarantine manager's explicit operation).
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { MODEL_DIR_NAMES, modelsSubdir, resolveWithinModelsDir } from "./model-paths";
import { computeSha256 } from "./gguf-metadata-reader";
import type { InstalledRegistry } from "./installed-registry";
import type { QuarantineManager } from "./quarantine-manager";
import type { DownloadJobRecord, RepairApplyOutcome, RepairApplyResult, RepairIssue, RepairScanResult } from "../../../../shared/local-llm/model-contract";

const CONFIRM_TOKEN_TTL_MS = 10 * 60 * 1000;

type ScanTokenRecord = { issueIds: string[]; expiresAt: number };

export type RegistryRepairDeps = {
  listDownloadJobs: () => Promise<DownloadJobRecord[]>;
  /** Hash verification of every installed multi-GB file is expensive. Callers that only want
   * structural consistency (missing/orphan/staging) can pass verifyHashes=false; the IPC layer
   * exposes both so the UI can offer a quick scan and a deep scan. */
  now?: () => number;
};

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code);
}

function issueId(kind: string, relativePath: string): string {
  return crypto.createHash("sha256").update(`${kind}:${relativePath}`).digest("hex").slice(0, 16);
}

const TERMINAL_JOB_STATES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

export class RegistryRepairService {
  readonly #tokens = new Map<string, ScanTokenRecord>();

  constructor(
    private readonly modelsDir: string,
    private readonly registry: InstalledRegistry,
    private readonly quarantine: QuarantineManager,
    private readonly deps: RegistryRepairDeps,
  ) {}

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async scan(options: { verifyHashes?: boolean } = {}): Promise<RepairScanResult> {
    const verifyHashes = options.verifyHashes ?? true;
    const issues: RepairIssue[] = [];
    const installedDir = modelsSubdir(this.modelsDir, MODEL_DIR_NAMES.installed);
    const stagingDir = modelsSubdir(this.modelsDir, MODEL_DIR_NAMES.staging);

    const { models } = await this.registry.list();
    const registryPaths = new Set<string>();
    for (const entry of models) {
      const relativePath = entry.relativePath;
      registryPaths.add(relativePath.replace(/\\/g, "/"));
      const absolutePath = resolveWithinModelsDir(this.modelsDir, relativePath);
      let stat;
      try {
        stat = await fs.stat(absolutePath);
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          issues.push({
            id: issueId("missing-file", relativePath),
            kind: "missing-file",
            modelId: entry.id,
            relativePath,
            detail: `registry entry "${entry.displayName}" points at a file that no longer exists`,
            action: "drop-registry-entry",
          });
          continue;
        }
        throw error;
      }
      if (stat.size !== entry.sizeBytes) {
        issues.push({
          id: issueId("size-mismatch", relativePath),
          kind: "size-mismatch",
          modelId: entry.id,
          relativePath,
          detail: `file size ${stat.size} does not match the registry's recorded ${entry.sizeBytes}`,
          action: "quarantine-and-drop-entry",
        });
        continue;
      }
      if (verifyHashes) {
        let sha256: string | null = null;
        try {
          sha256 = await computeSha256(absolutePath);
        } catch {
          sha256 = null;
        }
        if (sha256 !== null && sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
          issues.push({
            id: issueId("hash-mismatch", relativePath),
            kind: "hash-mismatch",
            modelId: entry.id,
            relativePath,
            detail: `sha256 ${sha256} does not match the registry's recorded ${entry.sha256}`,
            action: "quarantine-and-drop-entry",
          });
        }
      }
    }

    // Orphan sweep: any .gguf under installed/ no entry claims. Non-recursive top-level plus one
    // level of nesting is the registry's own layout (installed/<id>/<file>.gguf), but walk the
    // whole tree defensively — a file we do not know about anywhere in there is still an orphan.
    const orphans = await this.#walkGguf(installedDir);
    for (const orphan of orphans) {
      const relative = path.relative(path.resolve(this.modelsDir), orphan).split(path.sep).join("/");
      if (registryPaths.has(relative)) continue;
      issues.push({
        id: issueId("orphan-file", relative),
        kind: "orphan-file",
        relativePath: relative,
        detail: "file exists in installed/ but no registry entry references it",
        action: "quarantine-file",
      });
    }

    // Abandoned staging: partial files no live job can still resume. Job ownership is decided
    // from the job store — never from file names.
    const jobs = await this.deps.listDownloadJobs().catch(() => [] as DownloadJobRecord[]);
    const livePartials = new Set(
      jobs
        .filter((job) => !TERMINAL_JOB_STATES.has(job.state) && typeof job.partialRelativePath === "string")
        .map((job) => (job.partialRelativePath as string).replace(/\\/g, "/")),
    );
    // Terminal jobs' partials are NOT live by definition — a failed/cancelled job that kept its
    // partial for inspection is exactly the "abandoned" case the operator wants surfaced.
    const stagingFiles = await this.#walkGguf(stagingDir, { includeAllFiles: true });
    for (const stagingFile of stagingFiles) {
      const relative = path.relative(path.resolve(this.modelsDir), stagingFile).split(path.sep).join("/");
      if (livePartials.has(relative)) continue;
      issues.push({
        id: issueId("abandoned-staging", relative),
        kind: "abandoned-staging",
        relativePath: relative,
        detail: "partial download file is not referenced by any active or resumable download job",
        action: "quarantine-file",
      });
    }

    // Manifest-less quarantine files (legacy install-time quarantine): report only. Purging is
    // the operator's explicit call through the quarantine manager — never part of apply.
    const quarantineEntries = await this.quarantine.list();
    const manifested = new Set(quarantineEntries.map((entry) => entry.quarantinedFileName));
    const quarantineDir = this.quarantine.directory;
    let quarantineFiles: string[] = [];
    try {
      quarantineFiles = (await fs.readdir(quarantineDir)).filter((name) => name !== "quarantine-manifest.json" && !name.includes(".tmp-"));
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
    for (const name of quarantineFiles) {
      if (manifested.has(name)) continue;
      const relative = path.relative(path.resolve(this.modelsDir), path.join(quarantineDir, name)).split(path.sep).join("/");
      issues.push({
        id: issueId("stale-quarantine", relative),
        kind: "stale-quarantine",
        relativePath: relative,
        detail: "file in quarantine has no manifest entry (pre-#77 install-time quarantine); review and purge manually",
        action: "purge-quarantine",
      });
    }

    for (const [token, record] of this.#tokens) {
      if (record.expiresAt <= this.#now()) this.#tokens.delete(token);
    }
    const token = crypto.randomUUID();
    const expiresAt = this.#now() + CONFIRM_TOKEN_TTL_MS;
    this.#tokens.set(token, { issueIds: issues.map((issue) => issue.id), expiresAt });
    return { scannedAt: new Date(this.#now()).toISOString(), issues, confirmToken: token, confirmTokenExpiresAt: new Date(expiresAt).toISOString() };
  }

  /** Applies a caller-chosen subset of a previously scanned issue set. Every issue is
   * re-validated against current on-disk state before acting: a file that reappeared, a registry
   * entry that changed underneath us, or an issue id that was never in the scan all come back as
   * skipped-stale instead of being blindly executed. */
  async applyRepair(input: { confirmToken: string; issueIds: string[] }): Promise<RepairApplyResult | { error: string }> {
    const record = this.#tokens.get(input.confirmToken);
    if (!record || record.expiresAt <= this.#now()) {
      if (record) this.#tokens.delete(input.confirmToken);
      return { error: "confirm token is unknown or expired — run the repair scan again" };
    }
    const requested = input.issueIds.filter((id) => record.issueIds.includes(id));
    const outcomes: RepairApplyOutcome[] = [];
    const { models } = await this.registry.list();

    for (const id of requested) {
      const outcome = await this.#applyOne(id, models);
      outcomes.push(outcome);
    }
    // Single-use: state has certainly changed after applying anything, so the next step must be
    // a fresh scan regardless of individual outcomes.
    this.#tokens.delete(input.confirmToken);
    return { outcomes };
  }

  async #applyOne(id: string, models: { id: string; relativePath: string }[]): Promise<RepairApplyOutcome> {
    // Re-derive the issue from current state rather than trusting the scan-time snapshot. The id
    // encodes kind+path, but cheaply re-checking the precondition is the actual safety property:
    // drop-registry-entry only fires when the file is still missing, quarantine actions only
    // when the file is still present at the exact path.
    const entry = models.find((model) => issueId("missing-file", model.relativePath) === id || issueId("size-mismatch", model.relativePath) === id || issueId("hash-mismatch", model.relativePath) === id);
    if (entry) {
      const absolutePath = resolveWithinModelsDir(this.modelsDir, entry.relativePath);
      const filePresent = await fs.stat(absolutePath).then(() => true, () => false);
      if (id === issueId("missing-file", entry.relativePath)) {
        if (filePresent) return { issueId: id, outcome: "skipped-stale", detail: "the file exists again" };
        const removed = await this.registry.remove(entry.id);
        return removed ? { issueId: id, outcome: "applied" } : { issueId: id, outcome: "skipped-stale", detail: "registry entry already gone" };
      }
      // size/hash mismatch: quarantine the file, then drop the entry.
      if (!filePresent) return { issueId: id, outcome: "skipped-stale", detail: "the file is now missing" };
      try {
        await this.quarantine.moveIn(absolutePath, { modelId: entry.id, originalRelativePath: entry.relativePath, reason: "repair: registry mismatch" });
        await this.registry.remove(entry.id);
        return { issueId: id, outcome: "applied" };
      } catch (error) {
        return { issueId: id, outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    }

    // orphan-file / abandoned-staging both resolve to quarantining the file at the encoded path.
    // The path itself is not recoverable from the truncated hash id, so apply re-scans the two
    // directories and matches by recomputed id — still cheap (metadata only, no re-hashing).
    const candidates = [
      ...(await this.#walkGguf(modelsSubdir(this.modelsDir, MODEL_DIR_NAMES.installed))),
      ...(await this.#walkGguf(modelsSubdir(this.modelsDir, MODEL_DIR_NAMES.staging), { includeAllFiles: true })),
    ];
    for (const candidate of candidates) {
      const relative = path.relative(path.resolve(this.modelsDir), candidate).split(path.sep).join("/");
      if (issueId("orphan-file", relative) !== id && issueId("abandoned-staging", relative) !== id) continue;
      try {
        await this.quarantine.moveIn(candidate, { originalRelativePath: relative, reason: "repair: orphan/abandoned file" });
        return { issueId: id, outcome: "applied" };
      } catch (error) {
        return { issueId: id, outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    }
    // stale-quarantine issues are deliberately NOT applicable here: permanent deletion is the
    // quarantine manager's explicit purge operation, never something a bulk repair apply may
    // trigger. Scan reports them so the operator knows they exist; acting on them is a
    // separate, per-file decision.
    return { issueId: id, outcome: "skipped-stale", detail: "nothing applicable at the issue's location — stale-quarantine entries require explicit per-file purge" };
  }

  async #walkGguf(dir: string, options: { includeAllFiles?: boolean } = {}): Promise<string[]> {
    const found: string[] = [];
    const walk = async (current: string, depth: number): Promise<void> => {
      if (depth > 8) return;
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (error) {
        if (isErrno(error, "ENOENT")) return;
        throw error;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile() && (options.includeAllFiles || entry.name.toLowerCase().endsWith(".gguf"))) found.push(full);
      }
    };
    await walk(dir, 0);
    return found;
  }
}
