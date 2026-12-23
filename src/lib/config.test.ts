import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultDashboard } from "../data/defaults";
import { ConfigError, ConflictError, configPath, readConfig, readVersionedConfig, versionOf, writeConfig } from "./config";

// Lets a test make the rename step of an atomic write fail.
const fsControl = vi.hoisted(() => ({ failRename: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (fsControl.failRename) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return actual.rename(from, to);
    },
  };
});

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-config-"));
  file = path.join(dir, "astrolinks.yaml");
  process.env.ASTROLINKS_CONFIG = file;
  fsControl.failRename = false;
});

afterEach(async () => {
  await chmod(dir, 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
  delete process.env.ASTROLINKS_CONFIG;
});

const read = () => readFile(file, "utf8");
const tempFiles = async () => (await readdir(dir)).filter((name) => name.endsWith(".tmp"));

const HAND_WRITTEN = `# My dashboard
services:
  # The media server
  - name: Jellyfin # inline note
    url: http://jellyfin.lan
    description: Movies
  # Home automation
  - name: Home Assistant
    url: http://ha.lan
  # Git
  - id: gitea
    name: Gitea
    url: http://git.lan
bookmarkGroups:
  # Work stuff
  - title: Dev
    links:
      - label: Docs # the docs
        url: https://docs.dev
`;

describe("configPath", () => {
  it("follows ASTROLINKS_CONFIG", () => {
    expect(configPath()).toBe(file);
    process.env.ASTROLINKS_CONFIG = "relative/x.yaml";
    expect(configPath()).toBe(path.resolve("relative/x.yaml"));
  });
});

describe("readConfig", () => {
  it("writes the starter dashboard with its header comment on first run", async () => {
    const data = await readConfig();
    expect(data).toEqual(defaultDashboard());
    const text = await read();
    expect(text.startsWith("# Astrolinks dashboard config.")).toBe(true);
    expect(text).toContain("services:");
    expect(await readConfig()).toEqual(data);
  });

  it("reports invalid YAML and invalid values with the file name", async () => {
    await writeFile(file, "services: [unclosed\n");
    await expect(readConfig()).rejects.toThrow(`${file} is not valid YAML`);
    await writeFile(file, "services:\n  - name: X\n    url: javascript:alert(1)\n");
    await expect(readConfig()).rejects.toThrow(`${file} has invalid values:\nservices[0].url`);
  });
});

describe("writeConfig", () => {
  it("keeps comments and key order, and stamps derived ids", async () => {
    await writeFile(file, HAND_WRITTEN);
    const data = await readConfig();
    data.services[0].description = "Movies and shows";
    await writeConfig(data);

    const text = await read();
    expect(text).toContain("# My dashboard");
    expect(text).toContain("# The media server");
    expect(text).toContain("# inline note");
    expect(text).toContain("# Home automation");
    expect(text).toContain("# Work stuff");
    expect(text).toContain("# the docs");
    expect(text).toContain("description: Movies and shows");
    // Derived ids are written into entries that had none, ahead of the other keys.
    expect(text).toMatch(/- id: jellyfin\n\s+name: Jellyfin # inline note\n\s+url: http:\/\/jellyfin.lan/);
    expect(text).toMatch(/- id: home-assistant\n\s+name: Home Assistant/);
    expect(text).toMatch(/- id: docs\n\s+label: Docs/);
    expect(await readConfig()).toEqual(data);
  });

  it("keeps the comments of remaining items when items are reordered or removed", async () => {
    await writeFile(file, HAND_WRITTEN);
    const data = await readConfig();
    // Gitea first, Jellyfin removed.
    data.services = [data.services[2], data.services[1]];
    await writeConfig(data);

    const text = await read();
    expect(text).not.toContain("Jellyfin");
    expect(text).not.toContain("# The media server");
    expect(text.indexOf("# Git\n")).toBeGreaterThan(-1);
    expect(text.indexOf("# Git\n")).toBeLessThan(text.indexOf("# Home automation"));
    expect(text.indexOf("name: Gitea")).toBeLessThan(text.indexOf("name: Home Assistant"));
  });

  it("adds new items and removes deleted keys", async () => {
    await writeFile(file, HAND_WRITTEN);
    const data = await readConfig();
    data.services.push({ id: "grafana", name: "Grafana", url: "http://grafana.lan", description: "", check: false, status: "offline" });
    data.bookmarkGroups[0].links = [];
    await writeConfig(data);
    const stored = await readConfig();
    expect(stored.services.map((s) => s.id)).toEqual(["jellyfin", "home-assistant", "gitea", "grafana"]);
    expect(stored.services[3].status).toBe("offline");
    expect(stored.bookmarkGroups[0].links).toEqual([]);
  });

  it("returns the data as stored, with ids filled in", async () => {
    const { data: stored } = await writeConfig({ services: [{ name: "New One", url: "http://new.lan" }] });
    expect(stored.services[0]).toMatchObject({ id: "new-one", description: "", status: "online" });
  });

  it("rejects invalid input without touching the file", async () => {
    await writeFile(file, HAND_WRITTEN);
    await expect(writeConfig({ services: [{ name: "X", url: "data:text/html,hi" }] })).rejects.toBeInstanceOf(ConfigError);
    expect(await read()).toBe(HAND_WRITTEN);
  });

  it("refuses to overwrite a file that was broken by hand", async () => {
    const broken = "services:\n  - name: [oops\n";
    await writeFile(file, broken);
    await expect(writeConfig(defaultDashboard())).rejects.toThrow(/is not valid YAML/);
    expect(await read()).toBe(broken);
    expect(await tempFiles()).toEqual([]);
  });

  it("runs queued saves in order", async () => {
    await readConfig();
    const saves = ["A", "B", "C"].map((name) =>
      writeConfig({ services: [{ id: "x", name, url: "http://x.lan" }], bookmarkGroups: [] }),
    );
    await Promise.all(saves);
    expect((await readConfig()).services[0].name).toBe("C");
  });

  it("leaves no temp files behind, including after a failed write", async () => {
    await writeConfig(defaultDashboard());
    expect(await tempFiles()).toEqual([]);

    const before = await read();
    fsControl.failRename = true;
    await expect(writeConfig({ services: [] })).rejects.toThrow("disk full");
    fsControl.failRename = false;
    expect(await tempFiles()).toEqual([]);
    expect(await read()).toBe(before);
    // The queue keeps working after a failure.
    await writeConfig({ services: [] });
    expect((await readConfig()).services).toEqual([]);
  });

  // Root ignores file permissions, so this can only be checked as a normal user (as in CI).
  it.skipIf(process.getuid?.() === 0)("gives the chown hint when the folder is read-only", async () => {
    const sub = path.join(dir, "data");
    await mkdir(sub);
    process.env.ASTROLINKS_CONFIG = path.join(sub, "astrolinks.yaml");
    await chmod(sub, 0o555);
    try {
      await expect(readConfig()).rejects.toThrow(/can't write .*\(EACCES\)[\s\S]*chown 1000:1000/);
    } finally {
      await chmod(sub, 0o755);
    }
  });
});

describe("versions", () => {
  it("are a hash of the file, or none before the first write", async () => {
    expect(versionOf(null)).toBe("none");
    const { version } = await readVersionedConfig();
    expect(version).toBe(versionOf(await read()));
    expect(version).toMatch(/^[0-9a-f]{16}$/);
  });

  it("accept a save based on the current version and return the next one", async () => {
    const { data, version } = await readVersionedConfig();
    data.services = data.services.slice(0, 1);
    const saved = await writeConfig(data, version);
    expect(saved.version).not.toBe(version);
    expect(saved.version).toBe(versionOf(await read()));
  });

  it("refuse a save based on an older version, with the current data", async () => {
    const { data, version } = await readVersionedConfig();
    const first = await writeConfig({ ...data, services: data.services.slice(0, 2) }, version);
    const stale = writeConfig({ ...data, services: [] }, version);
    await expect(stale).rejects.toBeInstanceOf(ConflictError);
    const error = (await stale.catch((e) => e)) as ConflictError;
    expect(error.current).toEqual(first);
    expect((await readConfig()).services).toHaveLength(2);
  });

  it("change when the file is edited by hand, even in comments only", async () => {
    const { data, version } = await readVersionedConfig();
    await writeFile(file, `# a new comment\n${await read()}`);
    await expect(writeConfig(data, version)).rejects.toBeInstanceOf(ConflictError);
  });

  it("chain across quick saves", async () => {
    let { data, version } = await readVersionedConfig();
    for (const name of ["A", "B", "C"]) {
      ({ data, version } = await writeConfig({ ...data, services: [{ id: "x", name, url: "http://x.lan" }] }, version));
    }
    expect((await readConfig()).services[0].name).toBe("C");
  });

  it("leave an unchanged file alone", async () => {
    const { data, version } = await readVersionedConfig();
    const saved = await writeConfig(data, version);
    expect(saved.version).toBe(version);
  });
});
