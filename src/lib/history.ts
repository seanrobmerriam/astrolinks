// Server-only: recent check results per service, for the sparkline and uptime on cards.
//
// The last MAX_POINTS results per service are kept in memory (an hour at the
// default 30 s interval) and saved to history.json next to the config at most
// once a minute, atomically, so a restart keeps them. A service whose check
// changes (a new URL, checkUrl, …) starts a fresh history; services that no
// longer exist are dropped.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { configPath } from "./config";
import { checkIntervalMs, onChecksDone, type HealthResult } from "./health";
import type { Service, ServiceStatus } from "./schema";

export const MAX_POINTS = 120;
const SAVE_EVERY_MS = 60_000;

/** One check: [time (ms), latency (ms) or null, status]. Arrays keep the file and API small. */
export type HistoryPoint = [at: number, latencyMs: number | null, status: ServiceStatus];

interface ServiceHistory {
  /** The check this history belongs to; a different key starts over. */
  key: string;
  points: HistoryPoint[];
}

let histories = new Map<string, ServiceHistory>();
let loadedFrom: string | null = null;
let dirty = false;
let lastSavedAt = 0;
let saving: Promise<void> | null = null;

const historyFile = () => path.join(path.dirname(configPath()), "history.json");

async function load() {
  const file = historyFile();
  if (loadedFrom === file) return;
  loadedFrom = file;
  histories = new Map();
  try {
    const stored = JSON.parse(await readFile(file, "utf8")) as Record<string, ServiceHistory>;
    for (const [id, history] of Object.entries(stored)) {
      if (typeof history?.key === "string" && Array.isArray(history.points)) {
        histories.set(id, { key: history.key, points: history.points.filter((p) => Array.isArray(p) && p.length === 3).slice(-MAX_POINTS) });
      }
    }
  } catch {
    // No history yet, or an unreadable file: start empty.
  }
}

async function save(now = Date.now()) {
  if (!dirty || saving) return saving ?? undefined;
  dirty = false;
  lastSavedAt = now;
  const file = historyFile();
  saving = (async () => {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify(Object.fromEntries(histories)));
      await rename(temp, file);
    } catch (error) {
      dirty = true;
      console.error("Astrolinks: couldn't save the status history:", error instanceof Error ? error.message : error);
    }
  })().finally(() => {
    saving = null;
  });
  return saving;
}

/** Adds one round of results. Exported for tests; the health checks call it after every round. */
export async function record(services: Service[], results: Record<string, HealthResult>, keys: Record<string, string>, now = Date.now()) {
  await load();
  const ids = new Set(services.map((s) => s.id));
  for (const id of histories.keys()) if (!ids.has(id) || !keys[id]) histories.delete(id);
  for (const [id, result] of Object.entries(results)) {
    const key = keys[id];
    let history = histories.get(id);
    if (!history || history.key !== key) {
      history = { key, points: [] };
      histories.set(id, history);
    }
    history.points.push([result.checkedAt, result.latencyMs, result.status]);
    if (history.points.length > MAX_POINTS) history.points.splice(0, history.points.length - MAX_POINTS);
  }
  dirty = true;
  if (now - lastSavedAt >= SAVE_EVERY_MS) await save(now);
}

/** The time a sparkline covers, and the gap that breaks its line. */
export function historyWindow() {
  const interval = checkIntervalMs();
  return { windowMs: interval * MAX_POINTS, gapMs: interval * 2.5 };
}

export interface HistorySummary {
  points: HistoryPoint[];
  /** Share of checks that weren't offline, 0–100. */
  uptimePercent: number;
  /** Average latency of the checks that answered, or null. */
  averageLatencyMs: number | null;
  /** From the first point to now, in ms. */
  spanMs: number;
}

export function summarizeHistory(points: HistoryPoint[], now = Date.now()): HistorySummary | null {
  if (points.length === 0) return null;
  const up = points.filter((p) => p[2] !== "offline").length;
  const latencies = points.map((p) => p[1]).filter((l): l is number => l !== null);
  return {
    points,
    uptimePercent: (up / points.length) * 100,
    averageLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    spanMs: Math.max(0, now - points[0][0]),
  };
}

/** History for each service that has some, keyed by service id. */
export async function getHistory(services: Service[], now = Date.now()): Promise<Record<string, HistorySummary>> {
  await load();
  const out: Record<string, HistorySummary> = {};
  for (const service of services) {
    if (!service.check) continue;
    const summary = summarizeHistory(histories.get(service.id)?.points ?? [], now);
    if (summary) out[service.id] = summary;
  }
  return out;
}

/** Writes pending history now (on shutdown, and in tests). */
export function flushHistory() {
  return save();
}

/** For tests. */
export function resetHistory() {
  histories = new Map();
  loadedFrom = null;
  dirty = false;
  lastSavedAt = 0;
}

let started = false;

/** Starts recording every round of checks. Safe to call more than once. */
export function startHistory() {
  if (started) return;
  started = true;
  onChecksDone((services, results, keys) => void record(services, results, keys));
  const flushAndExit = () => {
    void save().finally(() => process.exit(0));
  };
  process.once("SIGTERM", flushAndExit);
  process.once("SIGINT", flushAndExit);
}
