// Sparkline geometry and text, shared by the server render and scripts/health.ts.
import type { ServiceStatus } from "./schema";

export type Point = [at: number, latencyMs: number | null, status: ServiceStatus];

export const SPARK_WIDTH = 96;
export const SPARK_HEIGHT = 24;

export interface SparklineShape {
  /** SVG path data for the latency line; separate segments where there's no data. */
  line: string;
  /** x positions of offline checks. */
  offline: number[];
}

/**
 * Lays the points out over `windowMs` ending at `now`. Gaps longer than
 * `gapMs` (no checks, e.g. the server was off) break the line.
 */
export function sparkline(points: Point[], now: number, windowMs: number, gapMs: number): SparklineShape {
  const start = now - windowMs;
  const visible = points.filter((p) => p[0] >= start);
  const latencies = visible.map((p) => p[1]).filter((l): l is number => l !== null);
  const max = Math.max(1, ...latencies);
  const x = (at: number) => Math.round(((at - start) / windowMs) * SPARK_WIDTH * 10) / 10;
  const y = (latency: number) => Math.round((SPARK_HEIGHT - 2 - (latency / max) * (SPARK_HEIGHT - 4)) * 10) / 10;

  let line = "";
  let previousAt: number | null = null;
  const offline: number[] = [];
  for (const [at, latency, status] of visible) {
    if (status === "offline" || latency === null) {
      offline.push(x(at));
      previousAt = null;
      continue;
    }
    line += `${previousAt === null || at - previousAt > gapMs ? "M" : "L"}${x(at)} ${y(latency)}`;
    previousAt = at;
  }
  return { line, offline };
}

/** "1 h" or "25 min": how much history there is, up to the window. */
export function spanText(spanMs: number, windowMs: number): string {
  const minutes = Math.max(1, Math.round(Math.min(spanMs, windowMs) / 60_000));
  return minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
}

export function uptimeText(percent: number): string {
  return percent === 100 ? "100%" : `${percent.toFixed(1)}%`;
}
