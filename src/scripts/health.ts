// Keeps service status badges, the "n of m services online" count and the
// response-time sparklines current by polling /api/status and /api/status/history. The editor script also uses applyHealth() after it
// redraws cards, and refreshHealth() after a save adds or changes a service.
import type { ServiceStatus } from "../lib/schema";
import { sparkline, spanText, SPARK_HEIGHT, uptimeText, type Point } from "../lib/sparkline";
import { displayStatus, statusBadgeBase, statusDotBase, statusStyles, type CheckResult } from "../lib/status";

interface HistoryResponse {
  history: Record<string, { points: Point[]; uptimePercent: number; averageLatencyMs: number | null; spanMs: number }>;
  now: number;
  windowMs: number;
  gapMs: number;
}

let history: HistoryResponse | null = null;
const SVG_NS = "http://www.w3.org/2000/svg";

/** Redraws each card's sparkline and uptime from the latest history. */
function applyHistory() {
  if (!history) return;
  const { now, windowMs, gapMs } = history;
  for (const item of document.querySelectorAll<HTMLElement>("[data-service-list] li[data-id]")) {
    const box = item.querySelector<HTMLElement>("[data-history]");
    if (!box) continue;
    const entry = item.dataset.check === "false" ? undefined : history.history[item.dataset.id ?? ""];
    box.hidden = !entry;
    if (!entry) continue;
    const shape = sparkline(entry.points, now, windowMs, gapMs);
    box.querySelector("[data-spark-line]")!.setAttribute("d", shape.line);
    box.querySelector("[data-spark-offline]")!.replaceChildren(
      ...shape.offline.map((x) => {
        const bar = document.createElementNS(SVG_NS, "rect");
        bar.setAttribute("x", String(x - 0.75));
        bar.setAttribute("y", "0");
        bar.setAttribute("width", "1.5");
        bar.setAttribute("height", String(SPARK_HEIGHT));
        bar.setAttribute("fill", "currentColor");
        return bar;
      }),
    );
    const span = spanText(entry.spanMs, windowMs);
    box.querySelector("[data-field='uptime']")!.textContent = `${uptimeText(entry.uptimePercent)} · ${span}`;
    box.querySelector("[data-field='history-summary']")!.textContent =
      `Up ${uptimeText(entry.uptimePercent)} of the last ${span}${entry.averageLatencyMs === null ? "" : `, ${entry.averageLatencyMs} ms on average`}`;
  }
}

const DEFAULT_INTERVAL_MS = 30_000;

let results: Record<string, CheckResult> = JSON.parse(document.getElementById("service-health")?.textContent || "{}");
let intervalMs = DEFAULT_INTERVAL_MS;
let timer: number | undefined;

/** Updates every service card's badge from its data-check / data-manual-status settings and the latest results. */
export function applyHealth() {
  const items = document.querySelectorAll<HTMLElement>("[data-service-list] li[data-id]");
  let online = 0;
  for (const item of items) {
    const shown = displayStatus(
      { check: item.dataset.check !== "false", status: (item.dataset.manualStatus ?? "online") as ServiceStatus },
      results[item.dataset.id ?? ""],
    );
    if (shown.status === "online") online++;
    item.dataset.shownStatus = shown.status;

    const style = statusStyles[shown.status];
    const badge = item.querySelector<HTMLElement>("[data-status]");
    if (!badge) continue;
    badge.className = `${statusBadgeBase} ${style.text}`;
    badge.title = shown.detail;
    badge.querySelector("[data-status-dot]")!.className = `${statusDotBase} ${style.dot}`;
    badge.querySelector("[data-field='status-label']")!.textContent = style.label;
    badge.querySelector("[data-field='status-detail']")!.textContent = `, ${shown.detail}`;
  }
  const onlineCount = document.querySelector("[data-field='online-count']");
  const totalCount = document.querySelector("[data-field='total-count']");
  if (onlineCount) onlineCount.textContent = String(online);
  if (totalCount) totalCount.textContent = String(items.length);
  applyHistory();
}

/** Fetches the latest results now, then keeps polling while the page is visible. */
export async function refreshHealth() {
  window.clearTimeout(timer);
  try {
    const [response, historyResponse] = await Promise.all([
      fetch("/api/status", { cache: "no-store" }),
      fetch("/api/status/history", { cache: "no-store" }).catch(() => null),
    ]);
    if (historyResponse?.ok) history = (await historyResponse.json()) as HistoryResponse;
    if (response.ok) {
      const body = (await response.json()) as { results: Record<string, CheckResult>; intervalMs?: number };
      results = body.results;
      intervalMs = body.intervalMs ?? DEFAULT_INTERVAL_MS;
      applyHealth();
    }
  } catch {
    // Keep showing the last known results; the next poll tries again.
  }
  if (!document.hidden) timer = window.setTimeout(refreshHealth, intervalMs);
}

if (document.querySelector("[data-service-list]")) {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) window.clearTimeout(timer);
    else void refreshHealth();
  });
  void refreshHealth();
}
