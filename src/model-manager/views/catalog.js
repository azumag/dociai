// Catalog view (#80) — filter bar + model card 一覧 + compare panel。
import { createModelCard } from "../components/model-card.js";
import { createModelComparePanel } from "../components/model-compare.js";
import { filterModels, SIZE_BUCKET_KEYS } from "../model-manager-reducer.js";

const FIT_FILTER_OPTIONS = Object.freeze([
  ["all", "fit: すべて"],
  ["recommended", "推奨"],
  ["possible", "実行可能"],
  ["risky", "リスクあり"],
  ["unsupported", "非対応"],
]);
const SIZE_FILTER_LABELS = Object.freeze({ small: "1GB未満", medium: "1-2GB", large: "2-4GB", xlarge: "4GB以上" });
const CAPABILITY_OPTIONS = Object.freeze(["chat", "completion", "embedding", "vision", "tool-use"]);

function createFilterBar({ filters, actions }) {
  const bar = document.createElement("div");
  bar.className = "model-filter-bar";

  const text = document.createElement("input");
  text.type = "search";
  text.placeholder = "名前・説明で絞り込み";
  text.value = filters.text;
  text.setAttribute("aria-label", "モデルを検索");
  text.dataset.mmKey = "filter-text";
  text.addEventListener("input", () => actions.setFilter("text", text.value));
  bar.appendChild(text);

  const fit = document.createElement("select");
  fit.setAttribute("aria-label", "fitで絞り込み");
  fit.dataset.mmKey = "filter-fit";
  for (const [value, label] of FIT_FILTER_OPTIONS) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    fit.appendChild(option);
  }
  fit.value = filters.fit;
  fit.addEventListener("change", () => actions.setFilter("fit", fit.value));
  bar.appendChild(fit);

  const size = document.createElement("select");
  size.setAttribute("aria-label", "サイズで絞り込み");
  size.dataset.mmKey = "filter-size";
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = "サイズ: すべて";
  size.appendChild(allOption);
  for (const key of SIZE_BUCKET_KEYS) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = SIZE_FILTER_LABELS[key] ?? key;
    size.appendChild(option);
  }
  size.value = filters.size;
  size.addEventListener("change", () => actions.setFilter("size", size.value));
  bar.appendChild(size);

  const capability = document.createElement("select");
  capability.setAttribute("aria-label", "能力で絞り込み");
  capability.dataset.mmKey = "filter-capability";
  const capAll = document.createElement("option");
  capAll.value = "all";
  capAll.textContent = "能力: すべて";
  capability.appendChild(capAll);
  for (const key of CAPABILITY_OPTIONS) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = key;
    capability.appendChild(option);
  }
  capability.value = filters.capability;
  capability.addEventListener("change", () => actions.setFilter("capability", capability.value));
  bar.appendChild(capability);

  const clear = document.createElement("button");
  clear.type = "button";
  clear.textContent = "条件をクリア";
  clear.addEventListener("click", () => actions.clearFilters());
  bar.appendChild(clear);
  return bar;
}

export function renderCatalogView({ state, actions }) {
  const container = document.createElement("div");
  container.className = "model-manager-catalog";
  container.appendChild(createFilterBar({ filters: state.view.filters, actions }));

  const rows = filterModels(state.sync.models, state.view.filters);
  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted model-manager-empty";
    // loading/empty/error/unavailable の empty: snapshot は来ているがモデルが無い/条件に
    // 合わない。catalog 自体が空なのか filter 結果なのかを分けて表示する。
    empty.textContent = state.sync.models.length === 0
      ? "カタログにモデルがありません。"
      : "絞り込み条件に合うモデルがありません。";
    container.appendChild(empty);
  } else {
    const list = document.createElement("div");
    list.className = "model-card-list";
    for (const row of rows) {
      list.appendChild(createModelCard({
        row,
        selected: state.view.selectedModelId === row.id,
        comparing: state.view.compareIds.includes(row.id),
        actions,
      }));
    }
    container.appendChild(list);
  }

  const compareRows = state.view.compareIds
    .map((id) => state.sync.models.find((row) => row.id === id))
    .filter(Boolean);
  if (compareRows.length > 0) container.appendChild(createModelComparePanel({ rows: compareRows, actions }));
  return container;
}
