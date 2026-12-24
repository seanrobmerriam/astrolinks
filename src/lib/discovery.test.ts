import { describe, expect, it } from "vitest";
import { suggestionFor, suggestServices, traefikHost } from "./discovery";
import type { DashboardData } from "./schema";
import type { ContainerSummary } from "./stats-format";

const container = (name: string, labels: Record<string, string>): ContainerSummary => ({
  id: name,
  name,
  image: "img",
  state: "running",
  status: "Up",
  cpuPercent: null,
  memoryBytes: null,
  rxBytesPerSec: null,
  txBytesPerSec: null,
  labels,
});

const jellyfin = container("jellyfin", {
  "astrolinks.enable": "true",
  "astrolinks.name": "Jellyfin",
  "astrolinks.url": "https://jellyfin.home.lan",
  "astrolinks.description": "Movies",
  "astrolinks.icon": "di:jellyfin",
});

const empty: DashboardData = { services: [], bookmarkGroups: [] };

describe("suggestionFor", () => {
  it("maps labels to a service linked to the container", () => {
    expect(suggestionFor(jellyfin)).toEqual({
      container: "jellyfin",
      service: {
        name: "Jellyfin",
        url: "https://jellyfin.home.lan",
        description: "Movies",
        icon: "di:jellyfin",
        container: "jellyfin",
        check: true,
        status: "online",
      },
    });
  });

  it("needs astrolinks.enable=true", () => {
    expect(suggestionFor(container("x", { "astrolinks.url": "http://x.lan" }))).toBeNull();
    expect(suggestionFor(container("x", { "astrolinks.enable": "false", "astrolinks.url": "http://x.lan" }))).toBeNull();
  });

  it("uses the container name when there's no astrolinks.name", () => {
    expect(suggestionFor(container("gitea", { "astrolinks.enable": "true", "astrolinks.url": "http://git.lan" }))?.service.name).toBe("gitea");
  });

  it("rejects invalid label values", () => {
    expect(suggestionFor(container("x", { "astrolinks.enable": "true", "astrolinks.url": "javascript:alert(1)" }))).toBeNull();
    expect(suggestionFor(container("x", { "astrolinks.enable": "true", "astrolinks.url": "http://x.lan", "astrolinks.icon": "local:../etc" }))).toBeNull();
    expect(suggestionFor(container("x", { "astrolinks.enable": "true", "astrolinks.url": "http://x.lan", "astrolinks.name": "n".repeat(101) }))).toBeNull();
  });

  it("falls back to a single Traefik Host rule", () => {
    const labels = { "astrolinks.enable": "true", "traefik.http.routers.app.rule": "Host(`app.home.lan`) && PathPrefix(`/`)" };
    expect(suggestionFor(container("app", labels))?.service.url).toBe("https://app.home.lan");
    expect(suggestionFor(container("app", { "astrolinks.enable": "true" }))).toBeNull();
  });
});

describe("traefikHost", () => {
  it("refuses ambiguous rules", () => {
    expect(traefikHost({ "traefik.http.routers.a.rule": "Host(`a.lan`) || Host(`b.lan`)" })).toBeNull();
    expect(traefikHost({ "traefik.http.routers.a.rule": "Host(`a.lan`)", "traefik.http.routers.b.rule": "Host(`a.lan`)" })).toBe("a.lan");
    expect(traefikHost({ "traefik.http.routers.a.rule": "Host(`bad host/`)" })).toBeNull();
  });
});

describe("suggestServices", () => {
  it("skips containers already in the config or ignored", () => {
    const grafana = container("grafana", { "astrolinks.enable": "true", "astrolinks.url": "http://grafana.lan" });
    const sonarr = container("sonarr", { "astrolinks.enable": "true", "astrolinks.url": "http://sonarr.lan" });
    const dashboard: DashboardData = {
      ...empty,
      services: [
        { id: "j", name: "J", url: "http://other.lan", description: "", check: true, status: "online", container: "jellyfin" },
        { id: "g", name: "G", url: "http://grafana.lan/", description: "", check: true, status: "online" },
      ],
      ignoredContainers: ["sonarr"],
    };
    expect(suggestServices([jellyfin, grafana, sonarr], dashboard)).toEqual([]);
    expect(suggestServices([jellyfin, grafana, sonarr], empty).map((s) => s.container)).toEqual(["jellyfin", "grafana", "sonarr"]);
  });
});
