// Manifest-tracked quarantine for removed/repaired model files (#77). The install-time
// quarantine inside model-installer.ts is a bare rename with no metadata — fine for a failed
// download that will never be looked at again, but removal (#77) and repair need something the
// operator can inspect, restore, or purge later. Every file this manager accepts gets a manifest
// entry with its origin and reason, so "what is this file and can I delete it" is always
// answerable without guessing from file names.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { MODEL_DIR_NAMES, modelsSubdir, sanitizeIdSegment } from "./model-paths";
import type { QuarantineEntry } from "../../../../shared/local-llm/model-contract";

const MANIFEST_FILE_NAME = "quarantine-manifest.json";
/** Default retention for quarantined files: long enough that an operator who removed a model by
 * mistake notices and restores it, short enough that multi-GB files do not pile up forever. */
export const DEFAULT_QUARANTINE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

type QuarantineManifest = { schemaVersion: 1; entries: QuarantineEntry[] };

function emptyManifest(): QuarantineManifest {
  return { schemaVersion: 1, entries: [] };
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code);
}

export class QuarantineManager {
  readonly #quarantineDir: string;
  readonly #manifestFile: string;

  constructor(modelsDir: string) {
    this.#quarantineDir = modelsSubdir(modelsDir, MODEL_DIR_NAMES.quarantine);
    this.#manifestFile = path.join(this.#quarantineDir, MANIFEST_FILE_NAME);
  }

  get directory(): string {
    return this.#quarantineDir;
  }

  async #readManifest(): Promise<QuarantineManifest> {
    try {
      const raw = await fs.readFile(this.#manifestFile, "utf8");
      const parsed = JSON.parse(raw) as QuarantineManifest;
      if (!parsed || !Array.isArray(parsed.entries)) return emptyManifest();
      return parsed;
    } catch {
      // A corrupt or missing manifest must not strand the files: they still exist on disk and
      // are listed by the repair scanner as stale-quarantine candidates, so nothing is lost by
      // starting the manifest over here.
      return emptyManifest();
    }
  }

  async #writeManifest(manifest: QuarantineManifest): Promise<void> {
    await fs.mkdir(this.#quarantineDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.#manifestFile}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, this.#manifestFile);
  }

  /** Moves `absoluteFilePath` into the quarantine directory and records it in the manifest.
   * Same-filesystem rename throughout (quarantine lives inside the models dir), so the move is
   * atomic and can never half-copy a multi-GB file. Returns the manifest entry. */
  async moveIn(absoluteFilePath: string, meta: { modelId?: string; originalRelativePath?: string; reason: string }): Promise<QuarantineEntry> {
    const stat = await fs.stat(absoluteFilePath);
    const baseLabel = sanitizeIdSegment(meta.modelId ?? path.basename(absoluteFilePath).replace(/\.gguf$/i, "") ?? "model");
    const quarantinedFileName = `${baseLabel}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.gguf`;
    const destination = path.join(this.#quarantineDir, quarantinedFileName);
    await fs.mkdir(this.#quarantineDir, { recursive: true, mode: 0o700 });
    await fs.rename(absoluteFilePath, destination);
    const entry: QuarantineEntry = {
      id: crypto.randomUUID(),
      modelId: meta.modelId,
      originalRelativePath: meta.originalRelativePath,
      quarantinedFileName,
      quarantinedAt: new Date().toISOString(),
      reason: meta.reason,
      sizeBytes: stat.size,
    };
    const manifest = await this.#readManifest();
    manifest.entries.push(entry);
    await this.#writeManifest(manifest);
    return entry;
  }

  async list(): Promise<QuarantineEntry[]> {
    return (await this.#readManifest()).entries;
  }

  /** Moves a quarantined file back to its original registry-relative location. Only possible
   * when the entry recorded one and the destination is still absent — restore never overwrites. */
  async restore(quarantineId: string, modelsDir: string): Promise<{ restored: true; restoredTo: string } | { restored: false; reason: string }> {
    const manifest = await this.#readManifest();
    const entry = manifest.entries.find((candidate) => candidate.id === quarantineId);
    if (!entry) return { restored: false, reason: "quarantine entry not found" };
    if (!entry.originalRelativePath) return { restored: false, reason: "entry has no recorded origin" };
    const source = path.join(this.#quarantineDir, entry.quarantinedFileName);
    const destination = path.join(path.resolve(modelsDir), entry.originalRelativePath);
    try {
      await fs.stat(destination);
      return { restored: false, reason: "a file already exists at the original location" };
    } catch (error) {
      if (!isErrno(error, "ENOENT")) return { restored: false, reason: `cannot inspect destination: ${error instanceof Error ? error.message : String(error)}` };
    }
    try {
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.rename(source, destination);
    } catch (error) {
      return { restored: false, reason: `move failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    manifest.entries = manifest.entries.filter((candidate) => candidate.id !== quarantineId);
    await this.#writeManifest(manifest);
    return { restored: true, restoredTo: entry.originalRelativePath };
  }

  /** Permanently deletes a quarantined file. The only hard-delete in the whole removal/repair
   * flow — every other path goes through quarantine first. */
  async purge(quarantineId: string): Promise<{ purged: boolean; reason?: string }> {
    const manifest = await this.#readManifest();
    const entry = manifest.entries.find((candidate) => candidate.id === quarantineId);
    if (!entry) return { purged: false, reason: "quarantine entry not found" };
    await fs.rm(path.join(this.#quarantineDir, entry.quarantinedFileName), { force: true });
    manifest.entries = manifest.entries.filter((candidate) => candidate.id !== quarantineId);
    await this.#writeManifest(manifest);
    return { purged: true };
  }

  /** Deletes entries older than `retentionMs`. Called once at startup; never automatically
   * touches anything still within retention. Returns the number purged. */
  async purgeExpired(retentionMs: number = DEFAULT_QUARANTINE_RETENTION_MS, now: () => number = () => Date.now()): Promise<number> {
    const manifest = await this.#readManifest();
    const cutoff = now() - retentionMs;
    const expired = manifest.entries.filter((entry) => Date.parse(entry.quarantinedAt) < cutoff);
    for (const entry of expired) {
      await fs.rm(path.join(this.#quarantineDir, entry.quarantinedFileName), { force: true });
    }
    if (expired.length > 0) {
      manifest.entries = manifest.entries.filter((entry) => Date.parse(entry.quarantinedAt) >= cutoff);
      await this.#writeManifest(manifest);
    }
    return expired.length;
  }
}
