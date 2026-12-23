import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkIntervalMs, checkOnce, classify, getServiceHealth, resetHealth, runRoundForTests, specOf, specKey, startScheduler } from "./health";
import { parseStatusRanges, type Service } from "./schema";

let server: http.Server;
let base: string;
let hits: Record<string, number> = {};
/** Status code the /flaky path answers with; 0 drops the connection. */
let flaky = 200;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const path = request.url ?? "/";
    hits[path] = (hits[path] ?? 0) + 1;
    if (path === "/flaky") {
      if (flaky === 0) return request.socket.destroy();
      return response.writeHead(flaky).end();
    }
    if (path === "/hang") return; // never answers
    const code = Number(path.slice(1)) || 200;
    response.writeHead(code).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  resetHealth();
  hits = {};
  flaky = 200;
});

const service = (overrides: Partial<Service>): Service => ({
  id: "svc",
  name: "Svc",
  url: `${base}/200`,
  description: "",
  check: true,
  status: "online",
  ...overrides,
});

describe("parseStatusRanges", () => {
  it("accepts numbers, lists and range strings", () => {
    expect(parseStatusRanges(200)).toEqual([[200, 200]]);
    expect(parseStatusRanges([200, 204])).toEqual([
      [200, 200],
      [204, 204],
    ]);
    expect(parseStatusRanges("200-299, 401")).toEqual([
      [200, 299],
      [401, 401],
    ]);
  });

  it.each(["", "abc", "299-200", "99", "600", "200-", [2000]])("rejects %j", (value) => {
    expect(parseStatusRanges(value as string)).toBeNull();
  });
});

describe("classify", () => {
  it("applies the default rules", () => {
    expect(classify(200, 50, null).status).toBe("online");
    expect(classify(401, 50, null).status).toBe("online");
    expect(classify(302, 50, null).status).toBe("online");
    expect(classify(500, 50, null).status).toBe("degraded");
    expect(classify(503, 50, null)).toMatchObject({ status: "offline", detail: "HTTP 503 from the server in front of it" });
    expect(classify(200, 2_500, null)).toMatchObject({ status: "degraded", detail: "slow: HTTP 200 in 2500 ms" });
  });

  it("uses expectStatus when set", () => {
    const expect204 = parseStatusRanges("200-204");
    expect(classify(204, 10, expect204).status).toBe("online");
    expect(classify(401, 10, expect204)).toMatchObject({ status: "offline", detail: "HTTP 401, expected 200-204" });
    // An expected 503 counts as up.
    expect(classify(503, 10, parseStatusRanges(503)).status).toBe("online");
  });
});

describe("checkOnce", () => {
  it("reports an answer with its latency", async () => {
    const result = await checkOnce(specOf(service({})));
    expect(result).toMatchObject({ status: "online" });
    expect(result.detail).toMatch(/^HTTP 200 in \d+ ms$/);
  });

  it("probes checkUrl instead of url when set", async () => {
    await checkOnce(specOf(service({ url: `${base}/404`, checkUrl: `${base}/204` })));
    expect(hits).toEqual({ "/204": 1 });
  });

  it("gives up after timeoutMs", async () => {
    const started = Date.now();
    const result = await checkOnce(specOf(service({ url: `${base}/hang`, timeoutMs: 500 })));
    expect(result).toMatchObject({ status: "offline", detail: "no response: no answer within 0.5s" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("explains a refused connection", async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const result = await checkOnce(specOf(service({ url: `http://127.0.0.1:${port}/` })));
    expect(result).toMatchObject({ status: "offline", latencyMs: null, detail: "no response: connection refused" });
  });
});

describe("specOf", () => {
  it("leaves the defaults alone when no options are set", () => {
    expect(specOf(service({}))).toEqual({ url: `${base}/200`, expect: null, timeoutMs: 5_000 });
  });

  it("gives services with different options different keys", () => {
    expect(specKey(specOf(service({})))).not.toBe(specKey(specOf(service({ timeoutMs: 1_000 }))));
  });
});

describe("getServiceHealth", () => {
  it("checks a URL shared by two services once", async () => {
    const services = [service({ id: "a" }), service({ id: "b" })];
    const results = await getServiceHealth(services, { waitForNew: true });
    expect(Object.keys(results)).toEqual(["a", "b"]);
    expect(hits["/200"]).toBe(1);
  });

  it("skips services with check: false", async () => {
    const results = await getServiceHealth([service({ check: false })], { waitForNew: true });
    expect(results).toEqual({});
    expect(hits).toEqual({});
  });

  it("needs two failed checks in a row before showing offline", async () => {
    const services = [service({ url: `${base}/flaky` })];
    expect((await getServiceHealth(services, { waitForNew: true })).svc.status).toBe("online");

    flaky = 0;
    let result = (await refresh(services)).svc;
    expect(result.status).toBe("online");
    expect(result.detail).toMatch(/^last check failed \(.+\), checking again$/);

    result = (await refresh(services)).svc;
    expect(result.status).toBe("offline");

    // Recovery shows straight away.
    flaky = 200;
    expect((await refresh(services)).svc.status).toBe("online");
  });

  it("shows offline straight away for a service that was never up", async () => {
    flaky = 0;
    const results = await getServiceHealth([service({ url: `${base}/flaky` })], { waitForNew: true });
    expect(results.svc.status).toBe("offline");
  });
});

/** Runs a new round of checks, then reads the results. */
async function refresh(services: Service[]) {
  await runRoundForTests(services);
  return getServiceHealth(services);
}

describe("startScheduler", () => {
  it("keeps running checks on an interval with nobody looking", async () => {
    vi.useFakeTimers();
    try {
      let loads = 0;
      startScheduler(async () => {
        loads++;
        return [];
      });
      startScheduler(async () => {
        throw new Error("a second call must not start another loop");
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(loads).toBe(1);
      await vi.advanceTimersByTimeAsync(checkIntervalMs());
      expect(loads).toBe(2);
      await vi.advanceTimersByTimeAsync(checkIntervalMs() * 3);
      expect(loads).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the interval from ASTROLINKS_CHECK_INTERVAL", () => {
    expect(checkIntervalMs()).toBe(30_000);
    process.env.ASTROLINKS_CHECK_INTERVAL = "60";
    expect(checkIntervalMs()).toBe(60_000);
    process.env.ASTROLINKS_CHECK_INTERVAL = "1";
    expect(checkIntervalMs()).toBe(5_000);
    delete process.env.ASTROLINKS_CHECK_INTERVAL;
  });
});

describe("Docker-aware status", () => {
  it("shows a service whose container has stopped as offline without probing it", async () => {
    const docker = await import("./docker");
    const spy = vi.spyOn(docker, "peekContainerStates").mockReturnValue(new Map([["jelly", "exited"]]));
    try {
      const results = await getServiceHealth([service({ container: "jelly", url: `${base}/flaky` })], { waitForNew: true });
      expect(results.svc).toMatchObject({ status: "offline", detail: "container jelly is exited" });
      expect(hits).toEqual({});
    } finally {
      spy.mockRestore();
    }
  });
});
