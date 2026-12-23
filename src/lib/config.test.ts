import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultDashboard } from "../data/defaults";
import { ConfigError, ConflictError, configPath, listBackups, readConfig, readVersionedConfig, restoreBackup, versionOf, writeConfig } from "./config";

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

describe("backups", () => {
  const backupsDir = () => path.join(dir, "backups");
  const backupFiles = async () => (await readdir(backupsDir()).catch(() => [])).sort();

  afterEach(() => {
    delete process.env.ASTROLINKS_BACKUPS;
  });

  it("are not made on first run", async () => {
    await readConfig();
    expect(await backupFiles()).toEqual([]);
  });

  it("keep the previous contents on each save that changes the file", async () => {
    let { data, version } = await readVersionedConfig();
    const original = await read();
    ({ data, version } = await writeConfig({ ...data, services: [] }, version));
    const files = await backupFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^astrolinks\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.yaml$/);
    expect(await readFile(path.join(backupsDir(), files[0]), "utf8")).toBe(original);
    // An unchanged save leaves none.
    await writeConfig(data, version);
    expect(await backupFiles()).toHaveLength(1);
  });

  it("keep only the newest ASTROLINKS_BACKUPS copies", async () => {
    process.env.ASTROLINKS_BACKUPS = "3";
    await readConfig();
    for (let i = 0; i < 6; i++) await writeConfig({ services: [{ id: "x", name: `N${i}`, url: "http://x.lan" }] });
    const backups = await listBackups();
    expect(backups).toHaveLength(3);
    // The newest backup holds the second-to-last save.
    expect(await readFile(path.join(backupsDir(), backups[0].name), "utf8")).toContain("name: N4");
  });

  it("are turned off by ASTROLINKS_BACKUPS=0", async () => {
    process.env.ASTROLINKS_BACKUPS = "0";
    await readConfig();
    await writeConfig({ services: [] });
    expect(await backupFiles()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("stop the save when the backup can't be written", async () => {
    await readConfig();
    await mkdir(backupsDir());
    await chmod(backupsDir(), 0o555);
    const before = await read();
    try {
      await expect(writeConfig({ services: [] })).rejects.toThrow(/can't write a backup to .*backups/);
      expect(await read()).toBe(before);
    } finally {
      await chmod(backupsDir(), 0o755);
    }
  });

  it("can be listed and restored, backing up the current file first", async () => {
    await writeFile(file, HAND_WRITTEN);
    await writeConfig({ services: [] });
    const [backup] = await listBackups();
    expect(backup.sizeBytes).toBe(Buffer.byteLength(HAND_WRITTEN));
    expect(Number.isNaN(Date.parse(backup.takenAt))).toBe(false);

    const restored = await restoreBackup(backup.name);
    expect(await read()).toBe(HAND_WRITTEN);
    expect(restored.data.services.map((s) => s.name)).toEqual(["Jellyfin", "Home Assistant", "Gitea"]);
    expect(restored.version).toBe(versionOf(HAND_WRITTEN));
    expect(await listBackups()).toHaveLength(2);
  });

  it("refuse names that aren't in the list, and broken backups", async () => {
    await readConfig();
    await expect(restoreBackup("../astrolinks.yaml")).rejects.toThrow("There is no backup called ../astrolinks.yaml.");
    await mkdir(backupsDir(), { recursive: true });
    await writeFile(path.join(backupsDir(), "astrolinks.2020-01-01T00-00-00.000Z.yaml"), "services: [broken\n");
    await expect(restoreBackup("astrolinks.2020-01-01T00-00-00.000Z.yaml")).rejects.toThrow(/is not valid YAML/);
  });
});

describe("first run", () => {
  it("copes with several requests creating the file at once", async () => {
    const results = await Promise.all([readVersionedConfig(), readVersionedConfig(), readVersionedConfig()]);
    expect(new Set(results.map((r) => r.version)).size).toBe(1);
    expect(results[0].version).toBe(versionOf(await read()));
  });
});

describe("reordering", () => {
  const TWO_GROUPS = `bookmarkGroups:
  # First group
  - id: a
    title: A
    links:
      # docs comment
      - id: docs
        label: Docs
        url: https://docs.dev
      # news comment
      - id: news
        label: News
        url: https://news.dev
  # Second group
  - id: b
    title: B
    links: []
`;

  it("keeps comments when groups and bookmarks are reordered", async () => {
    await writeFile(file, TWO_GROUPS);
    const data = await readConfig();
    data.bookmarkGroups.reverse();
    data.bookmarkGroups[1].links.reverse();
    await writeConfig(data);
    const text = await read();
    expect(text.indexOf("# Second group")).toBeLessThan(text.indexOf("# First group"));
    expect(text.indexOf("# news comment")).toBeLessThan(text.indexOf("# docs comment"));
    expect(text).toMatch(/# news comment\n\s+- id: news/);
  });

  it("moves a bookmark to another group, without its comment", async () => {
    await writeFile(file, TWO_GROUPS);
    const data = await readConfig();
    const [docs] = data.bookmarkGroups[0].links.splice(0, 1);
    data.bookmarkGroups[1].links.push(docs);
    await writeConfig(data);
    const stored = await readConfig();
    expect(stored.bookmarkGroups[1].links.map((l) => l.id)).toEqual(["docs"]);
    // The comment belonged to the entry in the first group; the moved entry is a new one.
    expect(await read()).not.toContain("# docs comment");
  });
});
