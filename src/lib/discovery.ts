// Server-only: suggests services from Docker container labels.
//
//   labels:
//     astrolinks.enable: "true"
//     astrolinks.name: "Jellyfin"
//     astrolinks.url: "https://jellyfin.home.lan"
//     astrolinks.description: "Movies, shows and music"
//     astrolinks.icon: "di:jellyfin"
//
// Only containers with astrolinks.enable=true are considered. Without
// astrolinks.url, a Traefik router rule with a single Host(`…`) is used.
// Discovery only suggests: the editor adds a suggestion through the normal
// save, so it never fights hand edits. Label values are untrusted and go
// through the same schema as the config.
import { parseDashboard, type DashboardData, type Service } from "./schema";
import type { ContainerSummary } from "./stats-format";

export interface Suggestion {
  /** The container's name; an added service links to it. */
  container: string;
  service: Omit<Service, "id">;
}

/** Host of a Traefik router rule like Host(`app.home.lan`), when there is exactly one. */
export function traefikHost(labels: Record<string, string>): string | null {
  const hosts = new Set<string>();
  for (const [key, value] of Object.entries(labels)) {
    if (!/^traefik\.http\.routers\.[^.]+\.rule$/.test(key)) continue;
    for (const match of value.matchAll(/Host\(\s*`([^`]+)`\s*\)/g)) hosts.add(match[1]);
  }
  if (hosts.size !== 1) return null;
  const [host] = hosts;
  return /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? host : null;
}

/** A candidate service from one container's labels, or null when it isn't enabled or isn't valid. */
export function suggestionFor(container: ContainerSummary): Suggestion | null {
  const labels = container.labels;
  if (labels["astrolinks.enable"]?.trim().toLowerCase() !== "true") return null;
  let url = labels["astrolinks.url"]?.trim();
  if (!url) {
    const host = traefikHost(labels);
    if (!host) return null;
    url = `https://${host}`;
  }
  const candidate = {
    name: labels["astrolinks.name"]?.trim() || container.name,
    url,
    description: labels["astrolinks.description"]?.trim() ?? "",
    ...(labels["astrolinks.icon"]?.trim() ? { icon: labels["astrolinks.icon"].trim() } : {}),
    container: container.name,
  };
  const parsed = parseDashboard({ services: [candidate] });
  if (!parsed.ok) return null;
  const { id: _id, ...service } = parsed.data.services[0];
  return { container: container.name, service };
}

const sameUrl = (a: string, b: string) => a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

/** Suggestions for labelled containers that aren't in the config or ignored yet. */
export function suggestServices(containers: ContainerSummary[], dashboard: DashboardData): Suggestion[] {
  const ignored = new Set(dashboard.ignoredContainers ?? []);
  return containers
    .map(suggestionFor)
    .filter((s): s is Suggestion => s !== null)
    .filter(
      (s) =>
        !ignored.has(s.container) &&
        !dashboard.services.some((service) => service.container === s.container || sameUrl(service.url, s.service.url)),
    );
}
