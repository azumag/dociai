// Issue #305: standalone OBS演出アセット管理 panel. Deliberately factored out of the monolithic
// settings-ui.js so the rendering logic is unit-testable in node (fake DOM + fake asset API).
//
// Display invariants (spec):
//   - absolute paths NEVER appear — the preload API only exposes displayName/kind/dimensions/
//     duration/size, and this panel renders nothing else
//   - referenced assets cannot be deleted: the Main service itself rejects with ASSET_REFERENCED
//     (defense in depth — even if this UI miscounts usage, deletion is still blocked server-side);
//     this panel additionally SHOWS the referencing rule names so the operator knows what to edit
//   - storage usage comes from the service's own totalBytes (physical managed bytes, not registry
//     sums) — the operator sees what the disk actually holds

/** Scans event trigger rules for overlay-cue actions referencing the given asset ids.
 * returns Map<assetId, string[]> of referencing rule names (falling back to ids). */
export function collectAssetUsage(eventTriggers = {}) {
  const usage = new Map();
  for (const [ruleId, rule] of Object.entries(eventTriggers ?? {})) {
    if (!Array.isArray(rule?.actions)) continue;
    for (const action of rule.actions) {
      if (action?.kind !== "overlay-cue") continue;
      for (const assetId of [action.cue?.visual?.assetId, action.cue?.audio?.assetId]) {
        if (!assetId) continue;
        const list = usage.get(assetId) ?? [];
        const label = rule.name || ruleId;
        if (!list.includes(label)) list.push(label);
        usage.set(assetId, list);
      }
    }
  }
  return usage;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function describeAsset(asset) {
  const parts = [];
  if (asset.kind === "image") {
    if (asset.image?.width && asset.image?.height) parts.push(`${asset.image.width}x${asset.image.height}`);
    if (asset.image?.animated) parts.push("animated");
  } else if (asset.audio?.durationMs != null) {
    parts.push(`${(asset.audio.durationMs / 1000).toFixed(1)}秒`);
  }
  if (asset.byteLength != null) parts.push(formatBytes(asset.byteLength));
  parts.push(asset.mimeType ?? "");
  return parts.filter(Boolean).join(" / ");
}

/** Renders the asset manager into `container`.
 * options: { document, api (overlayAssets preload surface or null), eventTriggers, onNavigateHint }
 * The panel loads asynchronously after render; reload() is exposed for tests and for the
 * import/delete flows. Returns { reload, dispose }. */
export function renderOverlayAssetsPanel(container, { document: doc, api = null, eventTriggers = {}, statusLog = null } = {}) {
  let disposed = false;
  let filter = "all";
  let snapshot = null;

  const status = doc.createElement("p");
  status.className = "muted";
  status.setAttribute("role", "status");

  const usageHint = doc.createElement("p");
  usageHint.className = "muted settings-note";

  const storageLine = doc.createElement("p");
  storageLine.className = "muted";

  const filterRow = doc.createElement("div");
  filterRow.className = "button-row overlay-asset-filter";
  const listContainer = doc.createElement("div");
  listContainer.className = "overlay-asset-list";

  const importRow = doc.createElement("div");
  importRow.className = "button-row";

  for (const [value, label] of [["all", "すべて"], ["image", "画像"], ["audio", "音声"]]) {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.dataset.filter = value;
    button.setAttribute("aria-pressed", String(value === filter));
    button.addEventListener("click", () => {
      filter = value;
      for (const other of filterRow.querySelectorAll?.("button") ?? []) other.setAttribute?.("aria-pressed", String(other.dataset.filter === filter));
      renderList();
    });
    filterRow.append(button);
  }

  for (const kind of ["image", "audio"]) {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = kind === "image" ? "画像を登録" : "効果音を登録";
    button.disabled = !api;
    button.addEventListener("click", async () => {
      button.disabled = true;
      status.textContent = "native dialogを開いています…";
      try {
        const result = await api.import(kind);
        if (!result?.ok) { status.textContent = result?.error?.message ?? "importに失敗しました"; return; }
        if (result.value?.cancelled) { status.textContent = "importをキャンセルしました"; return; }
        status.textContent = "登録しました";
        await reload();
      } finally {
        button.disabled = false;
      }
    });
    importRow.append(button);
  }

  container.append(storageLine, filterRow, listContainer, importRow, usageHint, status);

  function renderList() {
    listContainer.replaceChildren();
    if (!api) {
      const note = doc.createElement("p");
      note.className = "muted";
      note.textContent = "managed asset API を利用できません（Electron 版のみ利用可能です）";
      listContainer.append(note);
      return;
    }
    if (!snapshot) {
      const loading = doc.createElement("p");
      loading.className = "muted";
      loading.textContent = "assetを読込中…";
      listContainer.append(loading);
      return;
    }
    const usage = collectAssetUsage(eventTriggers);
    const assets = (snapshot.assets ?? []).filter((asset) => filter === "all" || asset.kind === filter);
    if (!assets.length) {
      const empty = doc.createElement("p");
      empty.className = "muted";
      empty.textContent = filter === "all" ? "登録済みassetはありません" : "この種類のassetはありません";
      listContainer.append(empty);
      return;
    }
    for (const asset of assets) {
      const row = doc.createElement("div");
      row.className = "overlay-asset-row";
      row.dataset.assetId = asset.id;

      const name = doc.createElement("span");
      name.className = "overlay-asset-name";
      name.textContent = `${asset.missing ? "⚠ " : ""}${asset.displayName}`;
      row.append(name);

      const detail = doc.createElement("span");
      detail.className = "muted overlay-asset-detail";
      detail.textContent = describeAsset(asset);
      row.append(detail);

      const referencing = usage.get(asset.id) ?? [];
      const usageBadge = doc.createElement("span");
      usageBadge.className = "muted overlay-asset-usage";
      usageBadge.textContent = referencing.length ? `使用中: ${referencing.length}件のrule（${referencing.join("、")}）` : "未使用";
      row.append(usageBadge);

      const removeButton = doc.createElement("button");
      removeButton.type = "button";
      removeButton.textContent = "削除";
      removeButton.addEventListener("click", async () => {
        removeButton.disabled = true;
        status.textContent = "";
        try {
          const result = await api.remove({ assetId: asset.id });
          if (!result?.ok) {
            // ASSET_REFERENCED 等の service 側メッセージには参照 rule 名が含まれる。
            // UI 側の usage 表示と併せて「何を外せば削除できるか」が自明になる。
            status.textContent = result?.error?.message ?? "削除できません";
            removeButton.disabled = false;
            return;
          }
          status.textContent = `「${asset.displayName}」を削除しました`;
          await reload();
        } catch {
          removeButton.disabled = false;
          status.textContent = "削除できません";
        }
      });
      row.append(removeButton);
      listContainer.append(row);
    }
  }

  async function reload() {
    if (!api || disposed) return;
    let result = null;
    try {
      result = await api.list();
    } catch {
      // IPC 側の予期しない throw（service crash 等）で unhandled rejection を出さない。
      // 通常の失敗は {ok:false} で返る契約だが、preload 変換が落ちる経路もある。
      if (!disposed) status.textContent = "asset一覧を取得できません";
      return;
    }
    if (disposed) return;
    if (!result?.ok) {
      status.textContent = result?.error?.message ?? "asset一覧を取得できません";
      return;
    }
    snapshot = result.value;
    const warnings = (snapshot.warnings ?? []).filter(Boolean);
    const repairCount = (snapshot.repairCandidates ?? []).length;
    storageLine.textContent = `storage使用量: ${formatBytes(snapshot.totalBytes)}${warnings.length ? ` — ${warnings.join(" / ")}` : ""}${repairCount ? ` — 要修復 ${repairCount}件` : ""}`;
    usageHint.textContent = "参照中のassetは削除できません。削除するには Twitch連携の Event Rule 側で参照を外してください。ファイルの保管場所はアプリ管理領域で、直接編集は非推奨です。";
    renderList();
  }

  renderList();
  void reload();
  statusLog?.("overlay assets panel rendered");

  return {
    reload,
    dispose() { disposed = true; },
  };
}
