import { describe, expect, it } from "vitest";
import { formatBytes, formatUptime, statViews, type DockerStats } from "./stats-format";

const NBSP = "\u00a0";

describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [512, "512 B"],
    [1023, "1023 B"],
    [1024, "1.0 KB"],
    [1536, "1.5 KB"],
    [150 * 1024, "150 KB"],
    [5 * 1024 ** 3, "5.0 GB"],
    [3 * 1024 ** 5, "3072 TB"],
  ])("%d bytes is %s", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

describe("formatUptime", () => {
  it.each([
    [59, "0m"],
    [125, "2m"],
    [3_600 + 120, "1h 2m"],
    [3 * 86_400 + 5 * 3_600 + 59, "3d 5h"],
  ])("%d seconds is %s", (seconds, text) => {
    expect(formatUptime(seconds)).toBe(text);
  });
});

describe("statViews", () => {
  const stats: DockerStats = {
    containers: { running: 3, total: 4 },
    images: 12,
    cpuPercent: 4.25,
    memory: { usedBytes: 512 * 1024 ** 2, totalBytes: 2 * 1024 ** 3 },
    network: { rxBytesPerSec: 2048, txBytesPerSec: 100 },
    uptimeSeconds: 90_000,
  };

  it("formats every stat", () => {
    const views = statViews(stats);
    expect(views.running).toEqual({ value: "3", detail: " / 4", percent: 75 });
    expect(views.cpu).toEqual({ value: "4.3%", detail: "", percent: 4.25 });
    expect(views.memory).toEqual({ value: "512 MB", detail: " / 2.0 GB", percent: 25 });
    expect(views.network).toEqual({ value: `↓${NBSP}2.0${NBSP}KB/s`, detail: ` ↑${NBSP}100${NBSP}B/s` });
    expect(views.images).toEqual({ value: "12", detail: "" });
    expect(views.uptime).toEqual({ value: "1d 1h", detail: "" });
  });

  it("rounds CPU at 10% and above", () => {
    expect(statViews({ ...stats, cpuPercent: 42.6 }).cpu.value).toBe("43%");
  });

  it("shows placeholders for rates that aren't known yet", () => {
    const views = statViews({ ...stats, cpuPercent: null, network: { rxBytesPerSec: null, txBytesPerSec: null } });
    expect(views.cpu).toEqual({ value: "—", detail: "", percent: 0 });
    expect(views.network.value).toBe(`↓${NBSP}—`);
  });

  it("avoids dividing by zero", () => {
    const views = statViews({ ...stats, containers: { running: 0, total: 0 }, memory: { usedBytes: 0, totalBytes: 0 } });
    expect(views.running.percent).toBe(0);
    expect(views.memory.percent).toBe(0);
  });

  it("shows placeholders without stats", () => {
    const views = statViews(null);
    for (const view of Object.values(views)) expect(view.value).toBe("—");
  });
});
