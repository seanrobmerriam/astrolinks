import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerGet, summarize, summarizeContainers, type ContainerSample, type Sample, type Target } from "./docker";

const info = { Containers: 5, ContainersRunning: 2, Images: 7, MemTotal: 8 * 1024 ** 3 };

function container(overrides: Partial<ContainerSample> = {}): ContainerSample {
  return { cpu: 0, system: 0, rx: 0, tx: 0, hasNetwork: true, memory: 0, ...overrides };
}

function sample(at: number, containers: Record<string, ContainerSample>): Sample {
  return {
    at,
    info,
    containers: new Map(Object.entries(containers)),
    list: Object.keys(containers).map((id) => ({ Id: id, Names: [`/${id}-name`], Image: `${id}:latest`, State: "running", Status: "Up 1 hour" })),
  };
}

describe("summarize", () => {
  it("computes CPU and network rates from two samples", () => {
    const before = sample(0, {
      a: container({ cpu: 1_000, system: 10_000, rx: 1_000, tx: 500, memory: 100 }),
      b: container({ cpu: 2_000, system: 10_000, rx: 0, tx: 0, memory: 200 }),
    });
    const now = sample(2_000, {
      a: container({ cpu: 1_500, system: 20_000, rx: 5_000, tx: 1_500, memory: 300 }),
      b: container({ cpu: 3_000, system: 20_000, rx: 2_000, tx: 0, memory: 400 }),
    });
    const stats = summarize(now, before);
    // a used 500 / 10 000 and b 1 000 / 10 000 of the host's CPU time.
    expect(stats.cpuPercent).toBeCloseTo(15);
    expect(stats.network.rxBytesPerSec).toBe((4_000 + 2_000) / 2);
    expect(stats.network.txBytesPerSec).toBe(1_000 / 2);
    expect(stats.memory).toEqual({ usedBytes: 700, totalBytes: info.MemTotal });
    expect(stats.containers).toEqual({ running: 2, total: 5 });
    expect(stats.images).toBe(7);
  });

  it("has no rates without a previous sample", () => {
    const stats = summarize(sample(1_000, { a: container({ memory: 50 }) }), null);
    expect(stats.cpuPercent).toBeNull();
    expect(stats.network).toEqual({ rxBytesPerSec: null, txBytesPerSec: null });
    expect(stats.memory.usedBytes).toBe(50);
  });

  it("ignores counters that went backwards after a restart", () => {
    const before = sample(0, { a: container({ cpu: 5_000, system: 100, rx: 9_000, tx: 9_000 }) });
    const now = sample(1_000, { a: container({ cpu: 10, system: 200, rx: 100, tx: 100 }) });
    const stats = summarize(now, before);
    expect(stats.cpuPercent).toBe(0);
    expect(stats.network).toEqual({ rxBytesPerSec: 0, txBytesPerSec: 0 });
  });

  it("has no rates when no container appears in both samples", () => {
    const stats = summarize(sample(1_000, { b: container() }), sample(0, { a: container() }));
    expect(stats.cpuPercent).toBeNull();
  });

  it("reports zero rates for a host with no running containers", () => {
    const stats = summarize(sample(1_000, {}), sample(0, {}));
    expect(stats.cpuPercent).toBe(0);
    expect(stats.network).toEqual({ rxBytesPerSec: 0, txBytesPerSec: 0 });
  });

  it("caps CPU at 100%", () => {
    const before = sample(0, { a: container({ cpu: 0, system: 0 }), b: container({ cpu: 0, system: 0 }) });
    const now = sample(1_000, { a: container({ cpu: 900, system: 1_000 }), b: container({ cpu: 900, system: 1_000 }) });
    expect(summarize(now, before).cpuPercent).toBe(100);
  });
});

describe("summarizeContainers", () => {
  it("gives each container its own rates from the same two samples", () => {
    const before = sample(0, { a: container({ cpu: 1_000, system: 10_000, rx: 0, tx: 0, memory: 5 }) });
    const now = sample(2_000, { a: container({ cpu: 2_000, system: 20_000, rx: 4_000, tx: 2_000, memory: 412 }) });
    now.list.push({ Id: "b", Names: ["/old"], Image: "old:1", State: "exited", Status: "Exited (0) 2 days ago" });
    const [a, b] = summarizeContainers(now, before);
    expect(a).toMatchObject({ name: "a-name", image: "a:latest", state: "running", memoryBytes: 412, rxBytesPerSec: 2_000, txBytesPerSec: 1_000 });
    expect(a.cpuPercent).toBeCloseTo(10);
    expect(b).toMatchObject({ name: "old", state: "exited", status: "Exited (0) 2 days ago", cpuPercent: null, memoryBytes: null });
  });

  it("has no rates without a previous sample", () => {
    const [a] = summarizeContainers(sample(0, { a: container({ memory: 9 }) }), null);
    expect(a).toMatchObject({ cpuPercent: null, memoryBytes: 9, rxBytesPerSec: null });
  });
});

describe("dockerGet", () => {
  let server: http.Server;
  let target: Target;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const send = (status: number, body: string) => response.writeHead(status, { "content-type": "application/json" }).end(body);
      switch (request.url?.split("?")[0]) {
        case "/info":
          return send(200, JSON.stringify(info));
        case "/forbidden":
          return send(403, "");
        case "/missing":
          return send(404, JSON.stringify({ message: "no such container" }));
        case "/plain-error":
          return send(500, "boom");
        case "/garbage":
          return send(200, "{not json");
        case "/slow":
          return; // never answers
      }
      send(404, "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    target = { label: `127.0.0.1:${port}`, options: { host: "127.0.0.1", port } };
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("parses a JSON answer", async () => {
    await expect(dockerGet(target, "/info")).resolves.toEqual(info);
  });

  it("explains a 403 from a socket proxy", async () => {
    await expect(dockerGet(target, "/forbidden?x=1")).rejects.toThrow(
      "Docker refused /forbidden (403). If you use a socket proxy, enable INFO=1 and CONTAINERS=1.",
    );
  });

  it("passes on Docker's own error message", async () => {
    await expect(dockerGet(target, "/missing")).rejects.toThrow("Docker answered 404 for /missing: no such container");
    await expect(dockerGet(target, "/plain-error")).rejects.toThrow("Docker answered 500 for /plain-error: boom");
  });

  it("rejects an unreadable answer", async () => {
    await expect(dockerGet(target, "/garbage")).rejects.toThrow("Docker sent an unreadable answer for /garbage.");
  });

  it("explains a refused connection", async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    await expect(dockerGet({ label: `127.0.0.1:${port}`, options: { host: "127.0.0.1", port } }, "/info")).rejects.toThrow(
      `Nothing is accepting connections at 127.0.0.1:${port}.`,
    );
  });

  it("explains a missing socket", async () => {
    const socketPath = "/nonexistent/docker.sock";
    await expect(dockerGet({ label: socketPath, options: { socketPath } }, "/info")).rejects.toThrow(
      `No Docker socket at ${socketPath}.`,
    );
  });
});
