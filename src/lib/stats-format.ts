// Docker stats types and display formatting. Shared by the server render and
// the browser script that refreshes the stats bar, so both show the same text.

export interface DockerStats {
  containers: { running: number; total: number };
  images: number;
  /** Share of total host CPU used by running containers, 0–100. Null until two samples exist. */
  cpuPercent: number | null;
  memory: { usedBytes: number; totalBytes: number };
  /** Combined container network traffic. Null until two samples exist. */
  network: { rxBytesPerSec: number | null; txBytesPerSec: number | null };
  /** Host uptime in seconds. */
  uptimeSeconds: number;
}

export type DockerStatsResult = { ok: true; stats: DockerStats } | { ok: false; error: string };

/** One container, from the same samples as the totals. */
export interface ContainerSummary {
  id: string;
  /** Name without Docker's leading "/". */
  name: string;
  image: string;
  /** running, exited, paused, restarting, … */
  state: string;
  /** Docker's own text, e.g. "Up 3 hours" or "Exited (0) 2 days ago". */
  status: string;
  /** Share of total host CPU, 0–100; null for stopped containers or before two samples. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  labels: Record<string, string>;
}

export type DockerContainersResult = { ok: true; containers: ContainerSummary[] } | { ok: false; error: string };

const cpuText = (percent: number) => `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;

/** Compact line for a service card, e.g. "CPU 3.1% · 412 MB", or "exited" for a stopped container. */
export function containerLine(container: ContainerSummary | undefined): string {
  if (!container) return "container not found";
  if (container.state !== "running") return `container ${container.state}`;
  const cpu = container.cpuPercent === null ? PLACEHOLDER : cpuText(container.cpuPercent);
  const memory = container.memoryBytes === null ? PLACEHOLDER : formatBytes(container.memoryBytes);
  return `CPU ${cpu} · ${memory}`;
}

/** Text for one row of the containers table. */
export function containerCells(container: ContainerSummary) {
  return {
    cpu: container.cpuPercent === null ? PLACEHOLDER : cpuText(container.cpuPercent),
    memory: container.memoryBytes === null ? PLACEHOLDER : formatBytes(container.memoryBytes),
    network:
      container.rxBytesPerSec === null ? PLACEHOLDER : nowrap(`↓ ${rate(container.rxBytesPerSec)} ↑ ${rate(container.txBytesPerSec)}`),
  };
}

export type StatKey = "running" | "cpu" | "memory" | "network" | "images" | "uptime";

export interface StatView {
  value: string;
  detail: string;
  /** Meter fill, 0–100; undefined for stats without a meter. */
  percent?: number;
}

const PLACEHOLDER = "—";
const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = value >= 100 || unit === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

// Non-breaking spaces keep "↑ 340 KB/s" together when the column wraps.
const nowrap = (text: string) => text.replaceAll(" ", " ");
const rate = (bytesPerSec: number | null) => (bytesPerSec === null ? PLACEHOLDER : `${formatBytes(bytesPerSec)}/s`);
const percentOf = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

/** Text and meter values for each stat; `null` stats give placeholders. */
export function statViews(stats: DockerStats | null): Record<StatKey, StatView> {
  if (!stats) {
    return {
      running: { value: PLACEHOLDER, detail: "", percent: 0 },
      cpu: { value: PLACEHOLDER, detail: "", percent: 0 },
      memory: { value: PLACEHOLDER, detail: "", percent: 0 },
      network: { value: PLACEHOLDER, detail: "" },
      images: { value: PLACEHOLDER, detail: "" },
      uptime: { value: PLACEHOLDER, detail: "" },
    };
  }
  const { containers, cpuPercent, memory, network } = stats;
  return {
    running: {
      value: String(containers.running),
      detail: ` / ${containers.total}`,
      percent: percentOf(containers.running, containers.total),
    },
    cpu: {
      value: cpuPercent === null ? PLACEHOLDER : cpuText(cpuPercent),
      detail: "",
      percent: cpuPercent ?? 0,
    },
    memory: {
      value: formatBytes(memory.usedBytes),
      detail: ` / ${formatBytes(memory.totalBytes)}`,
      percent: percentOf(memory.usedBytes, memory.totalBytes),
    },
    network: {
      value: nowrap(`↓ ${rate(network.rxBytesPerSec)}`),
      detail: ` ${nowrap(`↑ ${rate(network.txBytesPerSec)}`)}`,
    },
    images: { value: String(stats.images), detail: "" },
    uptime: { value: formatUptime(stats.uptimeSeconds), detail: "" },
  };
}
