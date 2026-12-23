// Server-only: checks whether each service answers at its URL.
//
// A check is one GET request that is abandoned as soon as the response headers
// arrive. Any HTTP answer means the service is up, including 401/403 (behind a
// login) and 3xx (redirects aren't followed). Gateway errors from a reverse
// proxy (502/503/504) mean the app behind it is down. Certificate problems are
// ignored, because many homelab services use self-signed certificates; this is
// a reachability check, not a security check.
//
// A service can override the URL that is probed (checkUrl), which HTTP codes
// count as up (expectStatus) and how long to wait (timeoutMs).
//
// Results are cached per check (URL plus options). A scheduler started once
// per process refreshes them every ASTROLINKS_CHECK_INTERVAL seconds, whether
// or not anyone has the dashboard open, so pages and API calls never wait for
// checks except the very first time a URL is seen.
import http from "node:http";
import https from "node:https";
import { peekContainerStates } from "./docker";
import { parseStatusRanges, type Service, type ServiceStatus } from "./schema";

export const DEFAULT_TIMEOUT_MS = 5_000;
/** Answers slower than this count as degraded. */
const SLOW_MS = 2_000;
const MAX_PARALLEL_CHECKS = 8;
/** Consecutive failed checks needed before a service that was up is shown as offline. */
export const FAILURES_BEFORE_OFFLINE = 2;

/** How often checks run, from ASTROLINKS_CHECK_INTERVAL (seconds, at least 5). */
export function checkIntervalMs(): number {
  const seconds = Number(process.env.ASTROLINKS_CHECK_INTERVAL);
  return Number.isFinite(seconds) && seconds > 0 ? Math.max(5, seconds) * 1000 : 30_000;
}

export interface HealthResult {
  status: ServiceStatus;
  /** Time to the first byte of the response; null when there was no response. */
  latencyMs: number | null;
  /** Short explanation shown with the status, e.g. "HTTP 200 in 84 ms". */
  detail: string;
  checkedAt: number;
}

/** What to probe for one service. Services with the same spec share one check. */
export interface CheckSpec {
  url: string;
  /** Inclusive ranges of HTTP codes that count as up; null for the default rules. */
  expect: [number, number][] | null;
  timeoutMs: number;
}

export function specOf(service: Pick<Service, "url" | "checkUrl" | "expectStatus" | "timeoutMs">): CheckSpec {
  return {
    url: service.checkUrl || service.url,
    expect: service.expectStatus === undefined ? null : parseStatusRanges(service.expectStatus),
    timeoutMs: service.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

export const specKey = (spec: CheckSpec) => JSON.stringify([spec.url, spec.expect, spec.timeoutMs]);

function errorText(code: string | undefined, timeoutMs: number): string | undefined {
  switch (code) {
    case "ECONNREFUSED":
      return "connection refused";
    case "ECONNRESET":
      return "connection reset";
    case "ENOTFOUND":
      return "host not found";
    case "EAI_AGAIN":
      return "host name lookup failed";
    case "EHOSTUNREACH":
      return "host unreachable";
    case "ENETUNREACH":
      return "network unreachable";
    case "ETIMEDOUT":
      return `no answer within ${timeoutMs / 1000}s`;
  }
  return undefined;
}

const formatRanges = (ranges: [number, number][]) => ranges.map(([low, high]) => (low === high ? low : `${low}-${high}`)).join(", ");

/** Turns an HTTP answer into a status. Exported for tests. */
export function classify(code: number, latencyMs: number, expect: [number, number][] | null): Omit<HealthResult, "checkedAt"> {
  if (expect) {
    if (!expect.some(([low, high]) => code >= low && code <= high)) {
      return { status: "offline", latencyMs, detail: `HTTP ${code}, expected ${formatRanges(expect)}` };
    }
  } else if (code === 502 || code === 503 || code === 504) {
    return { status: "offline", latencyMs, detail: `HTTP ${code} from the server in front of it` };
  } else if (code >= 500) {
    return { status: "degraded", latencyMs, detail: `HTTP ${code} in ${latencyMs} ms` };
  }
  if (latencyMs > SLOW_MS) return { status: "degraded", latencyMs, detail: `slow: HTTP ${code} in ${latencyMs} ms` };
  return { status: "online", latencyMs, detail: `HTTP ${code} in ${latencyMs} ms` };
}

/** Runs one check. Never rejects. */
export function checkOnce(spec: CheckSpec): Promise<HealthResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    const finish = (result: Omit<HealthResult, "checkedAt">) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, checkedAt: Date.now() });
    };

    let target: URL;
    try {
      target = new URL(spec.url);
    } catch {
      return finish({ status: "offline", latencyMs: null, detail: "invalid URL" });
    }
    const client = target.protocol === "https:" ? https : http;
    const request = client.request(
      target,
      {
        method: "GET",
        headers: { "user-agent": "Astrolinks status check", accept: "*/*" },
        rejectUnauthorized: false,
      },
      (response) => {
        const latencyMs = Math.round(performance.now() - started);
        const code = response.statusCode ?? 0;
        response.destroy(); // Headers are all we need; don't download the page.
        finish(classify(code, latencyMs, spec.expect));
      },
    );
    request.setTimeout(spec.timeoutMs, () => request.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    request.on("error", (error: NodeJS.ErrnoException) => {
      const reason = errorText(error.code, spec.timeoutMs) || error.message || "request failed";
      finish({ status: "offline", latencyMs: null, detail: `no response: ${reason}` });
    });
    request.end();
  });
}

interface CheckState {
  /** What the dashboard shows; lags behind the latest check while a failure is being confirmed. */
  shown: HealthResult;
  /** Consecutive failed checks. */
  failures: number;
}

const states = new Map<string, CheckState>();
let running: Promise<void> | null = null;
let lastRunAt = 0;
/** Receives each round's undamped results by service id, plus each checked service's check key. */
export type RoundListener = (services: Service[], results: Record<string, HealthResult>, keys: Record<string, string>) => void;
const listeners = new Set<RoundListener>();

/** Called after every round of checks (used by the response-time history). */
export function onChecksDone(listener: RoundListener) {
  listeners.add(listener);
}

/** Applies flap damping: one failed check doesn't turn an up service offline. */
function record(key: string, result: HealthResult) {
  const previous = states.get(key);
  if (result.status !== "offline") {
    states.set(key, { shown: result, failures: 0 });
    return;
  }
  const failures = (previous?.failures ?? 0) + 1;
  if (previous && previous.shown.status !== "offline" && failures < FAILURES_BEFORE_OFFLINE) {
    const reason = result.detail.replace(/^no response: /, "");
    states.set(key, {
      shown: { ...previous.shown, detail: `last check failed (${reason}), checking again`, checkedAt: result.checkedAt },
      failures,
    });
    return;
  }
  states.set(key, { shown: result, failures });
}

/**
 * Services linked to a container that Docker reports as stopped are shown as
 * offline without probing. Null when there's no Docker data or no link.
 */
function containerStopped(service: Service, states: Map<string, string> | null): HealthResult | null {
  if (!service.container || !states) return null;
  const state = states.get(service.container);
  if (state === undefined || state === "running") return null;
  return { status: "offline", latencyMs: null, detail: `container ${service.container} is ${state}`, checkedAt: Date.now() };
}

/** Container states, only asked of Docker when some service is linked to a container. */
const containerStatesFor = (services: Service[]) => (services.some((s) => s.container) ? peekContainerStates() : null);

async function runChecks(services: Service[]) {
  const containerStates = containerStatesFor(services);
  const specs = new Map<string, CheckSpec>();
  for (const service of services) {
    if (service.check && !containerStopped(service, containerStates)) specs.set(specKey(specOf(service)), specOf(service));
  }
  const entries = [...specs];
  const raw = new Map<string, HealthResult>();
  let next = 0;
  const workers = Array.from({ length: Math.min(MAX_PARALLEL_CHECKS, entries.length) }, async () => {
    while (next < entries.length) {
      const [key, spec] = entries[next++];
      const result = await checkOnce(spec);
      raw.set(key, result);
      record(key, result);
    }
  });
  await Promise.all(workers);
  // Forget checks that are no longer in the config.
  for (const key of states.keys()) if (!specs.has(key)) states.delete(key);
  lastRunAt = Date.now();
  if (listeners.size > 0) {
    const results: Record<string, HealthResult> = {};
    const keys: Record<string, string> = {};
    for (const service of services) {
      if (!service.check) continue;
      const key = specKey(specOf(service));
      const result = containerStopped(service, containerStates) ?? raw.get(key);
      keys[service.id] = key;
      if (result) results[service.id] = result;
    }
    for (const listener of listeners) {
      try {
        listener(services, results, keys);
      } catch (error) {
        console.error("Astrolinks: a status listener failed:", error);
      }
    }
  }
}

function start(services: Service[]): Promise<void> {
  running ??= runChecks(services).finally(() => {
    running = null;
  });
  return running;
}

/**
 * Latest results for the services that have checks on, keyed by service id.
 * Starts a background refresh when results are older than the check interval
 * or a check hasn't run yet. With `waitForNew`, waits for that refresh when
 * some service has no result at all (e.g. one that was just added).
 */
export async function getServiceHealth(
  services: Service[],
  { waitForNew = false }: { waitForNew?: boolean } = {},
): Promise<Record<string, HealthResult>> {
  const checked = services.filter((s) => s.check);
  const keys = checked.map((s) => specKey(specOf(s)));
  const containerStatesNow = containerStatesFor(services);
  const isMissing = () => checked.some((service, i) => !states.has(keys[i]) && !containerStopped(service, containerStatesNow));

  if (keys.length > 0 && (isMissing() || Date.now() - lastRunAt > checkIntervalMs())) void start(services);
  // A run already in progress may have started before a service was added, so
  // wait for it and then for a run that includes the new one.
  for (let attempt = 0; waitForNew && isMissing() && attempt < 2; attempt++) {
    await (running ?? start(services));
  }

  const byId: Record<string, HealthResult> = {};
  const containerStates = containerStatesFor(services);
  checked.forEach((service, i) => {
    const stopped = containerStopped(service, containerStates);
    const state = states.get(keys[i]);
    if (stopped) byId[service.id] = stopped;
    else if (state) byId[service.id] = state.shown;
  });
  return byId;
}

let schedulerStarted = false;

/**
 * Runs checks every check interval for as long as the process lives, so
 * statuses (and their history) stay current when nobody is looking. Safe to
 * call on every request; only the first call starts the loop.
 */
export function startScheduler(loadServices: () => Promise<Service[]>) {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const tick = async () => {
    try {
      const services = await loadServices();
      // Skip the round if a page request already refreshed recently.
      if (Date.now() - lastRunAt >= checkIntervalMs() / 2) await start(services);
    } catch (error) {
      // A broken config is reported on the page; keep the loop alive.
      if (process.env.NODE_ENV !== "test") console.error("Astrolinks status checks:", error instanceof Error ? error.message : error);
    }
    setTimeout(tick, checkIntervalMs()).unref();
  };
  setTimeout(tick, 0).unref();
}

/** Runs one round of checks now and waits for it. For tests. */
export function runRoundForTests(services: Service[]): Promise<void> {
  return runChecks(services);
}

/** Clears all cached results. For tests. */
export function resetHealth() {
  states.clear();
  lastRunAt = 0;
  running = null;
}
