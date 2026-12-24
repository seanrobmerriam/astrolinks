import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HealthResult } from "./health";
import { flushHistory, getHistory, MAX_POINTS, record, resetHistory, summarizeHistory } from "./history";
import type { Service } from "./schema";
import { sparkline, spanText, uptimeText } from "./sparkline";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-history-"));
  process.env.ASTROLINKS_CONFIG = path.join(dir, "astrolinks.yaml");
  resetHistory();
});

afterEach(async () => {
  delete process.env.ASTROLINKS_CONFIG;
  await rm(dir, { recursive: true, force: true });
});

const service = (id: string, overrides: Partial<Service> = {}): Service => ({
  id,
  name: id,
  url: `http://${id}.lan`,
  description: "",
  check: true,
  status: "online",
  ...overrides,
});

const result = (at: number, latencyMs: number | null, status: HealthResult["status"] = "online"): HealthResult => ({
  status,
  latencyMs,
  detail: "",
  checkedAt: at,
});

describe("history", () => {
  it("keeps the last points per service and summarizes them", async () => {
    const services = [service("a")];
    for (let i = 0; i < MAX_POINTS + 5; i++) {
      await record(services, { a: result(i * 1000, i % 10 === 0 ? null : 100, i % 10 === 0 ? "offline" : "online") }, { a: "k" }, i * 1000);
    }
    const { a } = await getHistory(services, (MAX_POINTS + 5) * 1000);
    expect(a.points).toHaveLength(MAX_POINTS);
    expect(a.averageLatencyMs).toBe(100);
    expect(a.uptimePercent).toBeCloseTo(90);
  });

  it("starts over when the check changes, and drops removed services", async () => {
    await record([service("a"), service("b")], { a: result(1, 10), b: result(1, 20) }, { a: "k1", b: "k" });
    await record([service("a")], { a: result(2, 30) }, { a: "k2" });
    const history = await getHistory([service("a"), service("b")]);
    expect(history.a.points).toEqual([[2, 30, "online"]]);
    expect(history.b).toBeUndefined();
  });

  it("hides history for services with check: false", async () => {
    await record([service("a")], { a: result(1, 10) }, { a: "k" });
    expect(await getHistory([service("a", { check: false })])).toEqual({});
  });

  it("survives a restart", async () => {
    await record([service("a")], { a: result(5, 42) }, { a: "k" });
    await flushHistory();
    const stored = JSON.parse(await readFile(path.join(dir, "history.json"), "utf8"));
    expect(stored.a.points).toEqual([[5, 42, "online"]]);
    resetHistory();
    expect((await getHistory([service("a")])).a.points).toEqual([[5, 42, "online"]]);
  });

  it("summarizes nothing as null", () => {
    expect(summarizeHistory([])).toBeNull();
  });
});

describe("sparkline", () => {
  it("draws latency, marks offline checks and breaks the line at gaps", () => {
    const shape = sparkline(
      [
        [0, 100, "online"],
        [10, 50, "online"],
        [20, null, "offline"],
        [30, 100, "online"],
        [100, 100, "online"],
      ],
      100,
      100,
      25,
    );
    expect(shape.line.match(/M/g)).toHaveLength(3); // start, after the offline check, after the gap
    expect(shape.offline).toEqual([19.2]);
  });
  it("formats the uptime and span", () => {
    expect(uptimeText(100)).toBe("100%");
    expect(uptimeText(99.234)).toBe("99.2%");
    expect(spanText(3_600_000, 3_600_000)).toBe("1 h");
    expect(spanText(25 * 60_000, 3_600_000)).toBe("25 min");
    expect(spanText(5 * 3_600_000, 3_600_000)).toBe("1 h");
  });
});
