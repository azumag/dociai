// Enumerates every reference to an installed model outside the registry itself (#77). Two kinds:
//
// - config: any string value anywhere in the public config that exactly equals the model id.
//   Deliberately generic (same whole-config walk as the overlay asset reference scan in
//   electron/main/index.ts) rather than hard-coding connector/persona key shapes: the local-gguf
//   connector contract (#48) is still being built, and a generic exact-match scan stays correct
//   regardless of which config section ends up holding the reference. Model ids are unique,
//   long, collision-resistant strings, so exact equality is not prone to false positives the way
//   a substring match would be.
// - runtime: whether the inference runtime currently has the model loaded or in flight. The
//   runtime (#45) is not yet wired into the app lifecycle, so this is an injected inspector
//   callback; when absent, there is no runtime usage by definition.
import type { ModelRemovalReference } from "../../../../shared/local-llm/model-contract";

export type RuntimeInspection = { active: boolean; state: string };

export type ModelReferenceIndexDeps = {
  getPublicConfig: () => Promise<Record<string, unknown>>;
  inspectRuntime?: (modelId: string) => Promise<RuntimeInspection>;
};

const MAX_CONFIG_DEPTH = 24;
const MAX_CONFIG_NODES = 20_000;

function collectReferences(config: unknown, modelId: string): ModelRemovalReference[] {
  const found: ModelRemovalReference[] = [];
  let visited = 0;
  const visit = (value: unknown, parts: string[], depth: number): void => {
    if (visited >= MAX_CONFIG_NODES || depth > MAX_CONFIG_DEPTH) return;
    visited += 1;
    if (typeof value === "string") {
      if (value === modelId) found.push({ kind: "config", path: parts.join(".") });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, [...parts, String(index)], depth + 1));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      visit(nested, [...parts, key], depth + 1);
    }
  };
  visit(config, [], 0);
  return found;
}

export class ModelReferenceIndex {
  constructor(private readonly deps: ModelReferenceIndexDeps) {}

  /** Fresh scan, every time — the removal service depends on this never being cached, because
   * the whole point of the confirm-token dance is noticing references that appeared between
   * preview and apply. */
  async scan(modelId: string): Promise<{ references: ModelRemovalReference[]; runtimeActive: boolean }> {
    const config = await this.deps.getPublicConfig();
    const references = collectReferences(config, modelId);
    let runtimeActive = false;
    if (this.deps.inspectRuntime) {
      const inspection = await this.deps.inspectRuntime(modelId);
      runtimeActive = inspection.active;
      if (inspection.active) references.push({ kind: "runtime", state: inspection.state });
    }
    return { references, runtimeActive };
  }
}

/** Stable fingerprint of a reference scan, used to bind removal confirm tokens to the exact
 * reference set shown in the preview (#77: prevents preview-content swapping). Order-independent
 * since the config walk order is not semantically meaningful. */
export function fingerprintReferences(references: ModelRemovalReference[], runtimeActive: boolean): string {
  const parts = references
    .map((reference) => (reference.kind === "config" ? `config:${reference.path}` : `runtime:${reference.state}`))
    .sort();
  parts.push(`active:${runtimeActive ? 1 : 0}`);
  return parts.join("|");
}
