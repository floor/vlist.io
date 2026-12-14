// Data Table — Virtualized table with server-side sorting, filtering, and search
// Demonstrates table + async plugins backed by a real SQLite database (33K cities).
// All sorting and filtering happens server-side via /api/cities.
// Data loads lazily in chunks as the user scrolls — not all at once.

import {
  createVList,
  table,
  columnPin,
  columnReorder,
  selection,
  data as dataPlugin,
  groups,
  snapshots,
  scrollbar,
} from "vlist";
import { createStats } from "../stats.js";
import { createInfoUpdater } from "../info.js";
import { initControls } from "./controls.js";

// =============================================================================
// Constants
// =============================================================================

export const ROW_HEIGHT = 36;
export const HEADER_HEIGHT = 36;
export const CHUNK_SIZE = 100;
const STORAGE_KEY = "data-table-list";
const API_BASE =
  typeof location !== "undefined" ? location.origin : "http://localhost:3338";

// =============================================================================
// State — exported so controls.js can read/write
// =============================================================================

export let list = null;
export let totalCities = 0;
export let currentRowHeight = ROW_HEIGHT;
export let currentPreset = "full";
export let currentBorderMode = "both";
export let currentFillMode = "spacer";
export let currentPinMode = "none";
export let useColumnReorder = true;
export let currentSorts = [{ key: "population", direction: "desc" }];
export let sortKey = "population";
export let sortDirection = "desc";
export let searchQuery = "";
export let filterContinent = "";
export let loadRequests = 0;
export let loadedCount = 0;
export let useCustomScrollbar = true;
export let useGroups = true;

export function setUseGroups(v) {
  useGroups = v;
}
export function setCurrentRowHeight(v) {
  currentRowHeight = v;
}
export function setCurrentPreset(v) {
  currentPreset = v;
}
export function setCurrentBorderMode(v) {
  currentBorderMode = v;
}
export function setCurrentFillMode(v) {
  currentFillMode = v;
}
export function setCurrentPinMode(v) {
  currentPinMode = v;
}
export function setUseColumnReorder(v) {
  useColumnReorder = v;
}
export function setSearchQuery(v) {
  searchQuery = v;
}
export function setFilterContinent(v) {
  filterContinent = v;
}
export function setUseCustomScrollbar(v) {
  useCustomScrollbar = v;
}

// =============================================================================
// Adapter — fetches cities from the SQLite-backed API
// =============================================================================

/**
 * Build query params from the current filter/sort state.
 * Called by the adapter on every read so sorting/filtering
 * is always handled server-side.
 */
function buildParams(offset, limit, sorts = currentSorts) {
  const effective = sorts && sorts.length > 0 ? sorts : [{ key: "id", direction: "asc" }];
  const primary = effective[0];
  const params = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
    sort: primary.key,
    direction: primary.direction,
    sorts: effective.map((s) => `${s.key}:${s.direction}`).join(","),
  });

  if (searchQuery) params.set("search", searchQuery);
  if (filterContinent) params.set("continent", filterContinent);

  return params;
}

async function fetchCities(params, signal) {
  loadRequests++;
  updateContext();

  const res = await fetch(`${API_BASE}/api/cities?${params}`, { signal });
  if (!res.ok) throw new Error(`API error: ${res.status}`);
  const page = await res.json();
  signal?.throwIfAborted();
  return page;
}

let prefetchedFirstPage = null;
const citiesAdapter = {
  read: async ({ offset, limit, signal }) => {
    let page;
    if (offset === 0 && prefetchedFirstPage) {
      page = prefetchedFirstPage;
      prefetchedFirstPage = null;
    } else {
      page = await fetchCities(buildParams(offset, limit), signal);
    }

    totalCities = page.total;
    loadedCount += page.items.length;
    updateContext();
    return page;
  },
};

// =============================================================================
// Column Presets
// =============================================================================

/** Population cell — formatted with locale separators */
const populationCell = (item) => {
  const pop = item.population;
  if (pop == null) return "";
  if (pop >= 1_000_000) {
    return `<span class="table-pop table-pop--mega">${(pop / 1_000_000).toFixed(1)}M</span>`;
  }
  if (pop >= 100_000) {
    return `<span class="table-pop table-pop--large">${(pop / 1_000).toFixed(0)}K</span>`;
  }
  return `<span class="table-pop">${pop.toLocaleString()}</span>`;
};

/** Continent badge */
const CONTINENT_COLORS = {
  Africa: "#f4511e",
  Americas: "#7cb342",
  Asia: "#e53935",
  Europe: "#1e88e5",
  Oceania: "#00acc1",
  "Indian Ocean": "#8e24aa",
  Antarctica: "#546e7a",
};

const continentCell = (item) => {
  const name = item.continent;
  if (!name) return "";
  const color = CONTINENT_COLORS[name] || "#757575";
  return `<span class="ui-badge ui-badge--pill" style="background:${color};color:#fff">${name}</span>`;
};

/** City name cell with country code badge */
const nameCell = (item) => {
  const cc = item.country_code || "";
  const name = item.name || "";
  return `
    <div class="table-name">
      <span class="table-cc">${cc}</span>
      <span class="table-name__text">${name}</span>
    </div>
  `;
};

const COLUMN_PRESETS = {
  default: [
    {
      key: "name",
      label: "City",
      width: 220,
      minWidth: 140,
      sortable: true,
      cell: nameCell,
    },
    {
      key: "country_code",
      label: "Country",
      width: 100,
      minWidth: 70,
      align: "center",
      sortable: true,
    },
    {
      key: "population",
      label: "Population",
      width: 140,
      minWidth: 100,
      align: "right",
      sortable: true,
      cell: populationCell,
    },
    {
      key: "continent",
      label: "Continent",
      width: 130,
      minWidth: 100,
      sortable: true,
      cell: continentCell,
    },
  ],

  compact: [
    {
      key: "name",
      label: "City",
      width: 200,
      minWidth: 120,
      sortable: true,
      cell: nameCell,
    },
    {
      key: "population",
      label: "Pop.",
      width: 100,
      minWidth: 80,
      align: "right",
      sortable: true,
      cell: populationCell,
    },
    {
      key: "continent",
      label: "Continent",
      width: 120,
      minWidth: 80,
      sortable: true,
    },
  ],

  full: [
    {
      key: "id",
      label: "#",
      width: 60,
      minWidth: 50,
      maxWidth: 80,
      resizable: false,
      align: "right",
      sortable: true,
    },
    {
      key: "name",
      label: "City",
      width: 220,
      minWidth: 140,
      sortable: true,
      cell: nameCell,
    },
    {
      key: "country_code",
      label: "Country",
      width: 110,
      minWidth: 70,
      align: "center",
      sortable: true,
    },
    {
      key: "population",
      label: "Population",
      width: 140,
      minWidth: 100,
      align: "right",
      sortable: true,
      cell: populationCell,
    },
    {
      key: "continent",
      label: "Continent",
      width: 140,
      minWidth: 100,
      sortable: true,
      cell: continentCell,
    },
    {
      key: "lat",
      label: "Lat",
      width: 90,
      minWidth: 70,
      align: "right",
      sortable: true,
    },
    {
      key: "lng",
      label: "Lng",
      width: 90,
      minWidth: 70,
      align: "right",
      sortable: true,
    },
  ],
};

export function getColumns() {
  return COLUMN_PRESETS[currentPreset] || COLUMN_PRESETS.default;
}

// =============================================================================
// Sorting — keep the current rows until the server returns the first sorted page
// =============================================================================

let pendingSort = null;
let filterDebounce = null;

export async function applySort(nextSorts) {
  if (!list) return;
  clearTimeout(filterDebounce);
  pendingSort?.controller.abort();
  const normalized = (nextSorts || []).map(({ key, direction }) => ({
    key,
    direction: direction || "asc",
  }));
  const request = {
    sorts: normalized,
    controller: new AbortController(),
  };
  pendingSort = request;

  let page;
  try {
    const params = buildParams(0, CHUNK_SIZE, request.sorts);
    page = await fetchCities(params, request.controller.signal);
  } catch (error) {
    if (request.controller.signal.aborted) return;
    pendingSort = null;
    list.setSort(currentSorts);
    console.error("Could not sort cities:", error);
    return;
  }

  if (pendingSort !== request) return;
  pendingSort = null;
  currentSorts = request.sorts;
  sortKey = currentSorts[0]?.key ?? null;
  sortDirection = currentSorts[0]?.direction ?? "asc";
  loadedCount = 0;

  // Reload still resets the old cache and scroll position. Its first read
  // consumes the prefetched page without waiting on the network.
  prefetchedFirstPage = page;
  try {
    await list.reload();
  } finally {
    prefetchedFirstPage = null;
  }
  list.setSort(currentSorts);
  updateContext();
  updateSortDetail();
}

// =============================================================================
// Apply filters — triggers reload with new server-side params
// =============================================================================

export async function applyFilters() {
  clearTimeout(filterDebounce);
  pendingSort?.controller.abort();
  filterDebounce = setTimeout(async () => {
    if (pendingSort) {
      await applySort(pendingSort.sorts);
      return;
    }
    loadedCount = 0;
    if (list) {
      await list.reload();
    }
    updateContext();
    updateSortDetail();
  }, 150);
}

// =============================================================================
// Templates (fallback — cell templates are defined per column above)
// =============================================================================

const fallbackTemplate = () => "";

// =============================================================================
// Stats — shared info bar (progress, velocity, visible/total)
// =============================================================================

export const stats = createStats({
  getScrollPosition: () => list?.getScrollPosition() ?? 0,
  getTotal: () => totalCities,
  getItemSize: () => currentRowHeight,
  getContainerSize: () =>
    document.querySelector("#list-container")?.clientHeight ?? 0,
});

const updateInfo = createInfoUpdater(stats);

// =============================================================================
// Grouping — adaptive based on sort key
// =============================================================================

const GROUP_HEADER_HEIGHT = 36;

function getPopulationTier(pop) {
  if (pop >= 15_000_000) return "15M+";
  if (pop >= 10_000_000) return "10M+";
  if (pop >= 5_000_000) return "5M+";
  if (pop >= 2_000_000) return "2M+";
  if (pop >= 1_000_000) return "1M+";
  if (pop >= 500_000) return "500K+";
  if (pop >= 100_000) return "100K+";
  return "< 100K";
}

function getGroupKey(item) {
  if (!item || !item.name) return null;
  switch (sortKey) {
    case "population":
      return getPopulationTier(item.population || 0);
    case "name":
      return (item.name[0] || "?").toUpperCase();
    case "continent":
      return item.continent || "Unknown";
    case "country_code":
      return item.country_code || "??";
    default:
      return getPopulationTier(item.population || 0);
  }
}

function getGroupForItem(index, item) {
  return getGroupKey(item) || "…";
}

const groupHeaderTemplate = (key) => key;

// =============================================================================
// Create / Recreate list
// =============================================================================

export function createList() {
  if (list) {
    list.destroy();
    list = null;
  }

  const container = document.getElementById("list-container");
  container.innerHTML = "";

  // Reset load stats on recreate
  loadRequests = 0;
  loadedCount = 0;

  const columns = getColumns();
  const isStriped = currentBorderMode === "striped";
  const columnBorders = currentBorderMode === "both";
  const rowBorders = !isStriped && currentBorderMode !== "none";
  const firstKey = columns[0].key;
  const lastKey = columns[columns.length - 1].key;
  const pins =
    currentPinMode === "first"
      ? { [firstKey]: "left" }
      : currentPinMode === "both"
        ? { [firstKey]: "left", [lastKey]: "right" }
        : null;
  const features = [
    ...(pins ? [columnPin({ pins })] : []),
    ...(useColumnReorder ? [columnReorder()] : []),
  ];

  list = createVList(
    {
      container: "#list-container",
      ariaLabel: "World cities data table",
      item: {
        height: currentRowHeight,
        template: fallbackTemplate,
        striped: isStriped,
      },
    },
    [
      dataPlugin({
        adapter: citiesAdapter,
        autoLoad: true,
        storage: {
          chunkSize: CHUNK_SIZE,
          maxCachedItems: 10000,
        },
        loading: {
          cancelThreshold: 8,
          preloadThreshold: 2,
          preloadAhead: 50,
        },
      }),
      table({
        columns,
        rowHeight: currentRowHeight,
        headerHeight: HEADER_HEIGHT,
        resizable: true,
        columnBorders,
        rowBorders,
        minColumnWidth: 50,
        fillWidth: currentFillMode === "none" ? false : currentFillMode,
        multiSort: true,
        sort: currentSorts.length
          ? currentSorts.map(({ key, direction }) => ({ key, direction }))
          : undefined,
        features,
      }),
      ...(useGroups
        ? [
            groups({
              getGroupForIndex: getGroupForItem,
              header: {
                height: GROUP_HEADER_HEIGHT,
                template: groupHeaderTemplate,
              },
              sticky: true,
            }),
          ]
        : []),
      selection({ mode: "single", followFocus: true, focusOnClick: true }),
      snapshots({ autoSave: STORAGE_KEY }),
      ...(useCustomScrollbar ? [scrollbar()] : []),
    ],
  );

  // Wire events
  list.on("scroll", updateInfo);
  list.on("range:change", () => {
    updateInfo();
  });
  list.on("velocity:change", ({ velocity }) => {
    stats.onVelocity(velocity);
    updateInfo();
  });

  // Sort event — server-side multi-column sorting
  list.on("column:sort", ({ key, direction, sorts }) => {
    const next = Array.isArray(sorts)
      ? sorts
      : direction === null
        ? []
        : [{ key, direction }];
    return applySort(next);
  });

  // Selection event — show detail panel
  list.on("selection:change", ({ selected, items }) => {
    if (items.length > 0) {
      showCityDetail(items[0]);
    } else {
      clearCityDetail();
    }
  });

  // Track loaded items
  list.on("load:end", ({ items, total }) => {
    totalCities = total;
    updateInfo();
    updateContext();
  });

  updateInfo();
  updateContext();
}

// =============================================================================
// City detail (panel) — shows selected city
// =============================================================================

const detailEl = document.getElementById("row-detail");

function showCityDetail(city) {
  if (!detailEl) return;

  // Guard against placeholder items
  if (!city || !city.name || String(city.id).startsWith("__placeholder")) {
    return;
  }

  const popStr = city.population.toLocaleString();
  const lat = city.lat >= 0 ? `${city.lat}°N` : `${Math.abs(city.lat)}°S`;
  const lng = city.lng >= 0 ? `${city.lng}°E` : `${Math.abs(city.lng)}°W`;
  const color = CONTINENT_COLORS[city.continent] || "#757575";

  detailEl.innerHTML = `
    <div class="ui-detail__header">
      <div class="table-detail__cc">${city.country_code}</div>
      <div>
        <div class="ui-detail__name">${city.name}</div>
        <div class="table-detail__role">${city.continent}</div>
      </div>
    </div>
  `;
}

function clearCityDetail() {
  if (!detailEl) return;
  detailEl.innerHTML = `
    <span class="ui-detail__empty">Click a row to see details</span>
  `;
}

// =============================================================================
// Sort detail (panel) — shows current sort state
// =============================================================================

const sortDetailEl = document.getElementById("sort-detail");

function updateSortDetail() {
  if (!sortDetailEl) return;

  if (currentSorts.length === 0) {
    sortDetailEl.innerHTML = `
      <span class="ui-detail__empty">Click a column header to sort (Shift+click for multi-sort)</span>
    `;
  } else {
    const showPriority = currentSorts.length > 1;
    sortDetailEl.innerHTML = currentSorts
      .map(({ key, direction }, idx) => {
        const arrow = direction === "asc" ? "▲" : "▼";
        const label = direction === "asc" ? "Ascending" : "Descending";
        const badge = showPriority ? `${idx + 1}. ` : "";
        return `
      <div class="sort-info">
        <span class="sort-info__key">${badge}${key}</span>
        <span class="sort-info__dir">${arrow} ${label}</span>
      </div>`;
      })
      .join("");
  }
}

// =============================================================================
// Info bar — right side (contextual)
// =============================================================================

const infoColumns = document.getElementById("info-columns");
const infoSort = document.getElementById("info-sort");

export function updateContext() {
  if (infoColumns) infoColumns.textContent = getColumns().length;
  if (infoSort) {
    infoSort.textContent =
      currentSorts.length > 0
        ? currentSorts.map((s) => `${s.key} ${s.direction}`).join(", ")
        : "none";
  }

  // Update result count
  const infoResults = document.getElementById("info-results");
  if (infoResults) {
    infoResults.textContent = totalCities.toLocaleString();
  }

  // Update loaded count
  const infoLoaded = document.getElementById("info-loaded");
  if (infoLoaded) {
    infoLoaded.textContent = loadedCount.toLocaleString();
  }

  // Update request count
  const infoRequests = document.getElementById("info-requests");
  if (infoRequests) {
    infoRequests.textContent = loadRequests;
  }
}

// =============================================================================
// Initialise
// =============================================================================

initControls();
createList();
globalThis.__vlistRecreate = () => createList();
