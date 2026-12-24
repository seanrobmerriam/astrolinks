// Keeps the Docker stats bar current by polling /api/docker, and the
// containers table and service cards' container lines by polling
// /api/docker/containers (only while the table is open or a card is linked).
import {
  containerCells,
  containerLine,
  statViews,
  type ContainerSummary,
  type DockerContainersResult,
  type DockerStatsResult,
  type StatKey,
} from "../lib/stats-format";

const REFRESH_MS = 5_000;

const section = document.querySelector<HTMLElement>("[data-docker-stats]");

function apply(result: DockerStatsResult) {
  if (!section) return;
  const grid = section.querySelector<HTMLElement>("[data-stats-grid]")!;
  const errorBox = section.querySelector<HTMLElement>("[data-stats-error]")!;

  if (!result.ok) {
    section.querySelector("[data-field='stats-error']")!.textContent = result.error;
    grid.hidden = true;
    errorBox.hidden = false;
    return;
  }

  const views = statViews(result.stats);
  for (const [stat, view] of Object.entries(views) as [StatKey, (typeof views)[StatKey]][]) {
    const item = grid.querySelector(`[data-stat="${stat}"]`);
    if (!item) continue;
    item.querySelector("[data-stat-value]")!.textContent = view.value;
    item.querySelector("[data-stat-detail]")!.textContent = view.detail;
    const meter = item.querySelector<HTMLElement>("[data-meter]");
    if (meter && view.percent !== undefined) meter.style.width = `${Math.min(100, Math.max(0, view.percent))}%`;
  }
  grid.hidden = false;
  errorBox.hidden = true;
}

// ---------------------------------------------------------------- containers

const details = document.querySelector<HTMLDetailsElement>("[data-containers]");
type SortKey = "name" | "state" | "cpu" | "memory" | "network";
let sortKey: SortKey = "cpu";
let sortDescending = true;
let lastContainers: ContainerSummary[] = [];

const sortValue = (c: ContainerSummary, key: SortKey): number | string => {
  switch (key) {
    case "name":
      return c.name.toLowerCase();
    case "state":
      return c.state;
    case "cpu":
      return c.cpuPercent ?? -1;
    case "memory":
      return c.memoryBytes ?? -1;
    case "network":
      return (c.rxBytesPerSec ?? -1) + (c.txBytesPerSec ?? 0);
  }
};

function renderTable() {
  if (!details) return;
  const rows = details.querySelector("[data-container-rows]")!;
  const template = details.querySelector<HTMLTemplateElement>("template[data-template='container-row']")!;
  const sorted = [...lastContainers].sort((a, b) => {
    const x = sortValue(a, sortKey);
    const y = sortValue(b, sortKey);
    const order = x < y ? -1 : x > y ? 1 : 0;
    return sortDescending ? -order : order;
  });
  rows.replaceChildren(
    ...sorted.map((container) => {
      const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
      const cells = containerCells(container);
      const set = (cell: string, text: string) => (row.querySelector(`[data-cell="${cell}"]`)!.textContent = text);
      set("name", container.name);
      row.querySelector<HTMLElement>("[data-cell='name']")!.title = container.image;
      set("state", container.status || container.state);
      set("cpu", cells.cpu);
      set("memory", cells.memory);
      set("network", cells.network);
      return row;
    }),
  );
  details.querySelector("[data-field='container-count']")!.textContent = lastContainers.length ? `(${lastContainers.length})` : "";
  for (const button of details.querySelectorAll<HTMLElement>("[data-sort]")) {
    const th = button.closest("th")!;
    th.setAttribute("aria-sort", button.dataset.sort === sortKey ? (sortDescending ? "descending" : "ascending") : "none");
  }
}

function applyContainers(result: DockerContainersResult) {
  lastContainers = result.ok ? result.containers : [];
  const byName = new Map(lastContainers.map((c) => [c.name, c]));
  for (const card of document.querySelectorAll<HTMLElement>("[data-service-list] li[data-container]")) {
    const line = card.querySelector<HTMLElement>("[data-field='container-stats']");
    const name = card.dataset.container;
    if (!line || !name) continue;
    line.hidden = false;
    line.textContent = result.ok ? containerLine(byName.get(name)) : `container ${name}`;
  }
  renderTable();
}

details?.addEventListener("click", (event) => {
  const key = (event.target as Element).closest<HTMLElement>("[data-sort]")?.dataset.sort as SortKey | undefined;
  if (!key) return;
  sortDescending = key === sortKey ? !sortDescending : key !== "name" && key !== "state";
  sortKey = key;
  renderTable();
});
details?.addEventListener("toggle", () => {
  if (details.open) void refresh();
});

const wantsContainers = () => Boolean(details?.open || document.querySelector("[data-service-list] li[data-container]"));

let timer: number | undefined;

async function refresh() {
  window.clearTimeout(timer);
  try {
    const [stats, containers] = await Promise.all([
      fetch("/api/docker", { cache: "no-store" }).then((r) => r.json() as Promise<DockerStatsResult>),
      wantsContainers() ? fetch("/api/docker/containers", { cache: "no-store" }).then((r) => r.json() as Promise<DockerContainersResult>) : null,
    ]);
    apply(stats);
    if (containers) applyContainers(containers);
  } catch {
    apply({ ok: false, error: "Lost the connection to the Astrolinks server." });
  }
  // Don't poll while the tab is in the background.
  if (!document.hidden) timer = window.setTimeout(refresh, REFRESH_MS);
}

if (section) {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) window.clearTimeout(timer);
    else void refresh();
  });
  void refresh();
}
